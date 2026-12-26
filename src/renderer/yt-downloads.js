// Downloads page + modal + offline playback (round 7): AniFam's
// downloads shape (dl-card / dl-ep rows, dl-options modal, size in
// one place) rebound to the YouTube backend.
//
// What the backend actually supports (yt_commands.rs +
// youtube/downloads.rs): start (quality cap), list, remove, and
// progress/done/error events; cancel through the core's cancel flag
// (yt_download_cancel) and open-folder (yt_download_reveal). There
// is no pause/resume — the file download has no Range resume — so
// no Pause/Resume buttons are shown. Audio comes with the video as
// the downloaded pair; subtitles are not downloaded, so the modal
// offers no audio/subtitle choices. Stream choices carry no byte
// size, so the modal says the size is unknown until the download
// starts (one size line, never duplicated).
//
// Offline playback plays the downloaded video+audio pair in the
// AniFam player chrome (yt-chrome session), with next/previous and
// auto-next walking the downloads queue.

import { escapeHtml, formatDuration, bestThumbnail, state } from "./yt-state.js";
import { icon } from "./icons.js";
import { formatBytes } from "./yt-player.js";
import {
  skeletonRowsPage,
  emptyState,
  errorState,
  wireStateActions,
  isOfflineError,
  paintPage,
  toast,
  confirmModal,
  openModal,
} from "./yt-shell.js";
import { openSession, closeSession, enterMini, hasSession, currentVideoId, bindMediaSession } from "./yt-chrome.js";

/* --------------------------- active registry ------------------------ */
// Downloads started this session, keyed by video id, so the page can
// show live progress even when the download was started from the
// watch page. Events are wired once at app start (yt-app).

const active = new Map();
const listeners = new Set();

export function listActiveDownloads() {
  return [...active.values()];
}

function notifyActive() {
  for (const fn of [...listeners]) {
    try { fn(listActiveDownloads()); } catch { /* listener gone */ }
  }
}

export function onActiveDownloadsChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Registers a download the user just started (title/channel/thumb). */
export function registerActiveDownload(info) {
  if (!info?.id) return;
  active.set(info.id, {
    id: info.id,
    title: info.title || "Downloading",
    channel: info.channel || "",
    thumb: info.thumb || "",
    done: 0,
    total: 0,
    state: "downloading",
  });
  notifyActive();
}

export function noteDownloadProgress(p) {
  if (!p?.videoId) return;
  const cur = active.get(p.videoId) || {
    id: p.videoId, title: "Downloading", channel: "", thumb: "", state: "downloading",
  };
  cur.done = Number(p.done) || 0;
  cur.total = Number(p.total) || 0;
  cur.state = "downloading";
  active.set(p.videoId, cur);
  notifyActive();
}

export function noteDownloadDone(item) {
  if (item?.id) active.delete(item.id);
  notifyActive();
}

export function noteDownloadError(e) {
  if (e?.videoId) active.delete(e.videoId);
  notifyActive();
}

/** Test hook: clears the registry. */
export function clearActiveDownloads() {
  active.clear();
  notifyActive();
}

/* ------------------------------ pure bits --------------------------- */

export function progressPct(p) {
  const total = Number(p?.total) || 0;
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, ((Number(p.done) || 0) / total) * 100));
}

/** One-line status under an active card. */
export function progressMeta(p) {
  const done = Number(p?.done) || 0;
  const total = Number(p?.total) || 0;
  if (total > 0) return `Downloading · ${Math.round(progressPct(p))}% · ${formatBytes(done)} of ${formatBytes(total)}`;
  if (done > 0) return `Downloading · ${formatBytes(done)}`;
  return "Downloading…";
}

/** Completed downloads grouped by channel, channels in first-seen order. */
export function groupCompleted(items) {
  const groups = new Map();
  for (const item of items || []) {
    if (!item?.id) continue;
    const key = item.channel || "Downloaded videos";
    if (!groups.has(key)) groups.set(key, { channel: key, items: [], bytes: 0 });
    const g = groups.get(key);
    g.items.push(item);
    g.bytes += Number(item.bytes) || 0;
  }
  return [...groups.values()];
}

/** Downloadable quality heights from the watch streams, best first. */
export function downloadQualityChoices(streams) {
  const seen = new Set();
  const out = [];
  for (const s of streams || []) {
    if ((s.kind === "dash_pair" || s.kind === "progressive") && s.height && !seen.has(s.height)) {
      seen.add(s.height);
      out.push({ height: s.height, label: s.label || `${s.height}p` });
    }
  }
  return out.sort((a, b) => b.height - a.height);
}

/** Default modal quality: highest choice at or under the cap. */
export function defaultDownloadHeight(choices, cap) {
  const list = choices || [];
  if (!list.length) return cap || 1080;
  const under = list.filter((c) => c.height <= (cap || 1080));
  return (under[0] || list[list.length - 1]).height;
}

/**
 * The one size line for the modal. Stream choices carry no byte
 * size, so this stays honest instead of inventing a number; if a
 * future backend adds `bytes`, it is shown here and nowhere else.
 */
export function downloadSizeLine(streams, height) {
  const s = (streams || []).find(
    (x) => (x.kind === "dash_pair" || x.kind === "progressive") && x.height === height
  );
  const bytes = Number(s?.bytes || s?.sizeBytes || 0);
  if (bytes > 0) return `About ${formatBytes(bytes)} · audio included with the video.`;
  return "Size is not known until the download starts · audio is included with the video.";
}

/** Local file path -> playable URL (Tauri asset protocol when present). */
export function fileUrl(path) {
  const p = String(path || "");
  if (!p) return "";
  if (/^(https?:|blob:|data:|asset:)/.test(p)) return p;
  const convert = window.__TAURI__?.core?.convertFileSrc;
  if (typeof convert === "function") {
    try { return convert(p); } catch { /* fall through */ }
  }
  return p;
}

/* ------------------------------ rendering --------------------------- */

function thumbHtml(src, iconName = "download") {
  return src
    ? `<img class="dl-thumb yt-dl-thumb" src="${escapeHtml(src)}" alt="" loading="lazy" />`
    : `<div class="dl-thumb yt-dl-thumb placeholder">${icon(iconName, 20)}</div>`;
}

/** One in-flight download card (AniFam dl-card busy). */
export function renderActiveCard(p) {
  const pct = progressPct(p);
  return (
    `<div class="dl-card busy downloading yt-download-active" data-download-id="${escapeHtml(p.id)}">` +
    thumbHtml(p.thumb) +
    `<div class="dl-body"><div class="dl-title">${escapeHtml(p.title || "Downloading")}</div>` +
    (p.channel ? `<div class="dl-sub">${escapeHtml(p.channel)}</div>` : "") +
    `<div class="bar" role="progressbar" aria-valuenow="${Math.round(pct)}" aria-valuemin="0" aria-valuemax="100"><i class="dl-fill" style="width:${pct.toFixed(1)}%"></i></div>` +
    `<div class="dl-meta dl-progress-meta">${escapeHtml(progressMeta(p))}</div></div>` +
    `<div class="dl-actions"><button type="button" class="btn small danger yt-download-cancel" data-download-id="${escapeHtml(p.id)}">Cancel</button></div>` +
    `</div>`
  );
}

/** One completed download row (AniFam dl-ep). */
export function renderDownloadItem(item) {
  const d = item || {};
  const meta = [
    d.channel || "",
    d.durationSecs ? formatDuration(d.durationSecs) : "",
    d.bytes ? formatBytes(d.bytes) : "",
    d.audioPath ? "Video + audio" : "",
    d.complete === false ? "Incomplete" : "",
  ].filter(Boolean).join(" · ");
  const thumb = d.thumbnailPath ? fileUrl(d.thumbnailPath) : d.thumb || "";
  return (
    `<div class="dl-ep yt-download-item" data-download-id="${escapeHtml(d.id)}">` +
    thumbHtml(thumb, "play") +
    `<div class="dl-body"><div class="dl-ep-title">${escapeHtml(d.title || d.id || "")}</div>` +
    (meta ? `<div class="dl-meta">${escapeHtml(meta)}</div>` : "") +
    `</div>` +
    `<div class="dl-actions">` +
    `<a class="btn small yt-download-play" href="#/downloads/play/${escapeHtml(d.id)}">${icon("play", 12)} Play</a>` +
    `<button type="button" class="btn small danger yt-download-remove" data-download-id="${escapeHtml(d.id)}">Delete</button>` +
    `</div></div>`
  );
}

/**
 * The downloads page: active cards first, completed grouped by
 * channel. `activeList` defaults to the live registry.
 */
export function renderDownloadsPage(items, activeList = listActiveDownloads()) {
  const list = Array.isArray(items) ? items : [];
  const act = Array.isArray(activeList) ? activeList : [];
  const groups = groupCompleted(list);
  const totalBytes = list.reduce((n, d) => n + (Number(d.bytes) || 0), 0);
  let body = "";
  if (act.length) {
    body += `<div class="yt-dl-group-head">Downloading</div>` + act.map(renderActiveCard).join("");
  }
  for (const g of groups) {
    body +=
      `<div class="yt-dl-group-head">${escapeHtml(g.channel)}` +
      `<span>${g.items.length} video${g.items.length === 1 ? "" : "s"}${g.bytes ? ` · ${formatBytes(g.bytes)}` : ""}</span></div>` +
      g.items.map(renderDownloadItem).join("");
  }
  if (!act.length && !list.length) {
    body = emptyState({
      iconName: "download",
      title: "No downloads yet",
      sub: "Use the Download button on a video and it will show up here.",
    });
  }
  return (
    `<div class="yt-page yt-downloads">` +
    `<div class="yt-dl-head"><h1 class="yt-page-title">Downloads</h1>` +
    (list.length ? `<span class="yt-dl-total">${list.length} saved · ${formatBytes(totalBytes)}</span>` : "") +
    `<span class="grow"></span>` +
    `<button type="button" class="btn small" id="yt-dl-open-folder">${icon("download", 14)} Open folder</button></div>` +
    `<div class="dl-list yt-dl-list">${body}</div>` +
    `</div>`
  );
}

/* ------------------------------- modal ------------------------------ */

/**
 * AniFam download-options modal: quality pills, one size line,
 * Download/Cancel. Starts the download through the backend and
 * registers it as active. Returns the close function.
 */
export function openDownloadModal({ api, videoId, details = {}, streams = [], onStarted } = {}) {
  const choices = downloadQualityChoices(streams);
  let height = defaultDownloadHeight(choices, state.maxHeight);
  const pills = choices.length
    ? choices
        .map(
          (c) =>
            `<button type="button" class="opt-pill${c.height === height ? " on" : ""}" data-dl-height="${c.height}">${escapeHtml(c.label)}</button>`
        )
        .join("")
    : `<span class="opt-hint">Best available quality</span>`;
  const close = openModal({
    title: "Download video",
    bodyHtml:
      `<p class="m-sub">${escapeHtml(details.title || "")}</p>` +
      `<div class="opt-field"><div class="opt-label">Quality</div><div class="opt-pills" id="yt-dl-pills">${pills}</div></div>` +
      `<div class="dl-size-line" id="yt-dl-size">${escapeHtml(downloadSizeLine(streams, height))}</div>` +
      `<p class="opt-hint">Subtitles are not downloaded. The video plays offline from Downloads.</p>`,
    actions: [
      { label: "Cancel" },
      {
        label: "Download",
        primary: true,
        onClick: () => {
          registerActiveDownload({
            id: videoId,
            title: details.title || "Downloading",
            channel: details.channelName || "",
            thumb: bestThumbnail(details.thumbnails, 360),
          });
          Promise.resolve(api.downloadStart(videoId, height))
            .then(() => {
              toast("Download started");
              onStarted?.(height);
            })
            .catch((e) => {
              noteDownloadError({ videoId });
              toast("Download failed: " + (e?.message || e));
            });
        },
      },
    ],
  });
  document.querySelectorAll("#yt-dl-pills [data-dl-height]").forEach((btn) => {
    btn.addEventListener("click", () => {
      height = Number(btn.dataset.dlHeight) || height;
      document.querySelectorAll("#yt-dl-pills .opt-pill").forEach((b) =>
        b.classList.toggle("on", b === btn)
      );
      const size = document.getElementById("yt-dl-size");
      if (size) size.textContent = downloadSizeLine(streams, height);
    });
  });
  return close;
}

/* ------------------------------- mounts ----------------------------- */

function mountError(root, e, retry) {
  root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "", offline: isOfflineError(e) })}</div>`;
  wireStateActions(root, { onRetry: retry });
}

/** Mounts the downloads page with live active cards. */
export async function mountDownloads(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonRowsPage("Downloads");
  let items = [];
  try {
    items = await api.downloadList();
  } catch (e) {
    mountError(root, e, () => mountDownloads(root, deps));
    return;
  }
  let disposed = false;
  const paint = () => {
    if (disposed || !root.isConnected) return;
    root.innerHTML = renderDownloadsPage(items);
    paintPage(root);
    wire();
  };
  const wire = () => {
    root.querySelector("#yt-dl-open-folder")?.addEventListener("click", async () => {
      try {
        if (typeof api.downloadReveal !== "function") throw new Error("unavailable");
        await api.downloadReveal();
      } catch {
        toast("Could not open the downloads folder");
      }
    });
    root.querySelectorAll(".yt-download-cancel").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-download-id");
        btn.disabled = true;
        try {
          await api.downloadCancel(id);
          toast("Cancelling download…");
        } catch {
          btn.disabled = false;
          toast("Could not cancel the download");
        }
      });
    });
    root.querySelectorAll(".yt-download-remove").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-download-id");
        const ok = await confirmModal({
          title: "Delete download?",
          body: "The downloaded files for this video will be deleted.",
          confirmLabel: "Delete",
          danger: true,
        });
        if (!ok) return;
        btn.disabled = true;
        try {
          await api.downloadRemove(id);
          items = items.filter((d) => d.id !== id);
          toast("Download deleted");
          paint();
        } catch {
          btn.disabled = false;
          toast("Could not delete the download");
        }
      });
    });
  };
  paint();
  // Live progress: update the card in place; structural changes
  // (a download finishing) re-list from the backend.
  const off = onActiveDownloadsChange(async (act) => {
    if (disposed || !root.isConnected) return;
    const cards = root.querySelectorAll(".yt-download-active");
    const sameSet =
      cards.length === act.length &&
      act.every((p) => root.querySelector(`.yt-download-active[data-download-id="${CSS.escape(p.id)}"]`));
    if (sameSet && act.length) {
      for (const p of act) {
        const card = root.querySelector(`.yt-download-active[data-download-id="${CSS.escape(p.id)}"]`);
        const fill = card?.querySelector(".dl-fill");
        if (fill) fill.style.width = `${progressPct(p).toFixed(1)}%`;
        const meta = card?.querySelector(".dl-progress-meta");
        if (meta) meta.textContent = progressMeta(p);
      }
      return;
    }
    try {
      items = await api.downloadList();
    } catch { /* keep the last list */ }
    paint();
  });
  return () => {
    disposed = true;
    off();
  };
}

/**
 * Offline watch page: the downloaded pair in the AniFam player
 * chrome, queue = every completed download (next/previous and
 * auto-next walk it). Returns { stop({mini}) } like mountWatch.
 */
export async function mountOfflineWatch(root, videoId, deps = {}) {
  const api = deps.youtube || window.youtube;
  const sameSession = hasSession() && currentVideoId() === videoId;
  if (!sameSession) root.innerHTML = skeletonRowsPage("Downloads");
  let items = [];
  try {
    items = await api.downloadList();
  } catch (e) {
    mountError(root, e, () => mountOfflineWatch(root, videoId, deps));
    return { stop() {} };
  }
  const item = items.find((d) => d.id === videoId);
  if (!item) {
    root.innerHTML =
      `<div class="yt-page">` +
      emptyState({
        iconName: "download",
        title: "This download is gone",
        sub: "It may have been deleted. Your other downloads are still saved.",
        actionLabel: "Back to Downloads",
      }) +
      `</div>`;
    wireStateActions(root, { onAction: () => { location.hash = "#/downloads"; } });
    return { stop() {} };
  }
  const details = {
    id: item.id,
    title: item.title || item.id,
    channelName: item.channel || "",
    durationSecs: item.durationSecs || 0,
  };
  const thumb = item.thumbnailPath ? fileUrl(item.thumbnailPath) : "";
  const queue = items.map((d) => ({ id: d.id, title: d.title || d.id }));
  const meta = [
    item.channel || "",
    item.durationSecs ? formatDuration(item.durationSecs) : "",
    item.bytes ? formatBytes(item.bytes) : "",
    "Downloaded",
  ].filter(Boolean).join(" · ");
  root.innerHTML =
    `<div class="wp yt-watch yt-offline-watch">` +
    `<div class="wp-main">` +
    `<div class="wp-slot" id="yt-player-slot">` +
    `<div class="wp-mini-placeholder" id="yt-mini-placeholder" hidden>` +
    (thumb ? `<div class="wp-mini-poster" style="background-image:url(&quot;${escapeHtml(thumb)}&quot;)"></div>` : "") +
    `<div class="wp-mini-copy"><strong>${escapeHtml(details.title)}</strong>` +
    `<span>Playing in the mini player</span>` +
    `<button type="button" class="wp-pill on" id="yt-mini-restore">Back to player</button></div></div>` +
    `</div>` +
    `<h1 class="wp-title">${escapeHtml(details.title)}</h1>` +
    `<div class="wp-meta">${escapeHtml(meta)}</div>` +
    `<div class="wp-actions yt-watch-actions">` +
    `<a class="wp-pill" href="#/downloads"><span class="wp-pill-ico">${icon("download", 16)}</span><span class="wp-pill-label">All downloads</span></a>` +
    `<button type="button" class="wp-pill" id="yt-offline-folder"><span class="wp-pill-ico">${icon("download", 16)}</span><span class="wp-pill-label">Open folder</span></button>` +
    `<button type="button" class="wp-pill" id="yt-offline-delete"><span class="wp-pill-ico">${icon("trash", 16)}</span><span class="wp-pill-label">Delete</span></button>` +
    `</div></div>` +
    `<aside class="wp-side">` +
    `<div class="wp-panel-head yt-upnext-head"><h2>Downloaded videos</h2></div>` +
    items
      .map((d) => {
        const t = d.thumbnailPath ? fileUrl(d.thumbnailPath) : "";
        const m = [d.channel || "", d.durationSecs ? formatDuration(d.durationSecs) : ""].filter(Boolean).join(" · ");
        return (
          `<a class="wp-rec${d.id === videoId ? " on" : ""}" href="#/downloads/play/${escapeHtml(d.id)}">` +
          `<span class="wp-rec-thumb">${t ? `<img src="${escapeHtml(t)}" alt="" loading="lazy" />` : ""}` +
          (d.durationSecs ? `<span class="yt-card-dur">${escapeHtml(formatDuration(d.durationSecs))}</span>` : "") +
          `</span><span class="wp-rec-body"><span class="wp-rec-title">${escapeHtml(d.title || d.id)}</span>` +
          (m ? `<span class="wp-rec-meta">${escapeHtml(m)}</span>` : "") +
          `</span></a>`
        );
      })
      .join("") +
    `</aside></div>`;

  const slot = root.querySelector("#yt-player-slot");
  const placeholder = root.querySelector("#yt-mini-placeholder");
  const setPlaceholder = (mini) => { if (placeholder) placeholder.hidden = !mini; };
  root.querySelector("#yt-mini-restore")?.addEventListener("click", () => {
    location.hash = `#/downloads/play/${videoId}`;
    mountOfflineWatch(root, videoId, deps);
  });
  root.querySelector("#yt-offline-folder")?.addEventListener("click", async () => {
    try { await api.downloadReveal(); } catch { toast("Could not open the downloads folder"); }
  });
  root.querySelector("#yt-offline-delete")?.addEventListener("click", async () => {
    const ok = await confirmModal({
      title: "Delete download?",
      body: "The downloaded files for this video will be deleted.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.downloadRemove(videoId);
      toast("Download deleted");
      location.hash = "#/downloads";
    } catch {
      toast("Could not delete the download");
    }
  });

  let autoplay = true;
  try { autoplay = !["off", "0"].includes(localStorage.getItem("yt.autoplay-next")); } catch { /* ignore */ }
  const session = {
    videoId,
    details,
    thumb,
    streams: [{
      kind: item.audioPath ? "dash_pair" : "progressive",
      url: fileUrl(item.path),
      audioUrl: item.audioPath ? fileUrl(item.audioPath) : null,
      label: "Downloaded",
      height: 0,
      mime: "video/mp4",
    }],
    subtitles: [],
    sponsorSegments: [],
    queue,
    autoplayNext: autoplay,
    startAt: 0,
    youtube: api,
    onNavigate: (id) => { location.hash = `#/downloads/play/${id}`; },
    onExpand: (id) => { location.hash = `#/downloads/play/${id}`; },
    onBack: () => { location.hash = "#/downloads"; },
    onDownload: () => toast("Already downloaded"),
    onMiniChange: (mini) => setPlaceholder(mini),
  };
  await openSession(session, slot);
  setPlaceholder(false);
  bindMediaSession(details, thumb);
  deps.onTitle?.(details);
  return {
    stop(opts = {}) {
      if (opts.mini && hasSession() && currentVideoId() === videoId) enterMini();
      else if (!opts.keepSession) closeSession();
    },
  };
}
