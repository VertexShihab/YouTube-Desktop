// The watch page (round 4): AniFam watch layout exact — player slot
// left (16:9, radius), 392px sticky Up next column right, stacking at
// <=1240px (styles-watch.css .wp). Title/meta/action pills, channel
// row + Subscribe, description with links/timestamps, comments in
// AniFam's look, Up next with autoplay toggle. Playback itself is the
// AniFam chrome in yt-chrome.js over the YouTube engine.
//
// `renderWatchHeader`, `renderWatchDescription`, `renderRelatedVideo`
// and `linkifyDescription` are pure and unit tested with Node.

import { escapeHtml, formatDuration, formatViews, bestThumbnail, state } from "./yt-state.js";
import { icon } from "./icons.js";
import { qualityOptions } from "./yt-player.js";
import { mountComments } from "./yt-comments.js";
import { skeletonWatch, errorState, wireStateActions, isOfflineError, savePosition, toast as shellToast, initialDisc } from "./yt-shell.js";
import { openSession, closeSession, enterMini, hasSession, currentVideoId, bindMediaSession, playerVideo } from "./yt-chrome.js";
import { openDownloadModal } from "./yt-downloads.js";

export { qualityOptions };

const pill = (id, iconName, label, extra = "") =>
  `<button type="button" class="wp-pill" id="${id}" ${extra}>` +
  `<span class="wp-pill-ico">${icon(iconName, 16)}</span><span class="wp-pill-label">${label}</span></button>`;

/** The watch page header: title, meta, channel row, action pills. */
export function renderWatchHeader(details) {
  const d = details || {};
  const avatar = bestThumbnail(d.channelThumbnails, 110);
  const views = formatViews(d.viewCount);
  const meta = [views ? `${views} views` : "", d.publishedTime || "", d.category || ""]
    .filter(Boolean).join(" · ");
  const likeLabel = d.likeCount ? formatViews(d.likeCount) : "Like";
  return (
    `<h1 class="wp-title">${escapeHtml(d.title || "")}</h1>` +
    (meta ? `<div class="wp-meta">${escapeHtml(meta)}</div>` : "") +
    `<div class="yt-watch-channel-row">` +
    `<a class="yt-channel-link" href="#/channel/${escapeHtml(d.channelId || "")}">` +
    (avatar
      ? `<span class="yt-avatar yt-avatar-sm"><img src="${escapeHtml(avatar)}" alt="" loading="lazy" /></span>`
      : initialDisc(d.channelName || "?", "yt-initial")) +
    `<span class="yt-channel-text"><span class="yt-channel-name">${escapeHtml(d.channelName || "")}</span>` +
    (d.subscriberCount ? `<span class="yt-channel-subs">${escapeHtml(d.subscriberCount)}</span>` : "") +
    `</span></a>` +
    `<button type="button" class="wp-pill yt-subscribe-pill" id="yt-subscribe" data-channel-id="${escapeHtml(d.channelId || "")}">Subscribe</button>` +
    `<div class="wp-actions yt-watch-actions">` +
    pill("yt-like", "thumbUp", likeLabel, `data-video-id="${escapeHtml(d.id || "")}" title="Like"`) +
    pill("yt-dislike", "thumbDown", "Dislike", `title="Dislike"`) +
    pill("yt-share", "share", "Share", `title="Copy link"`) +
    pill("yt-save", "bookmark", "Save", `data-video-id="${escapeHtml(d.id || "")}" title="Save to Watch later"`) +
    pill("yt-download", "download", "Download", `data-video-id="${escapeHtml(d.id || "")}"`) +
    `</div></div>` +
    `<span class="yt-dl-progress" id="yt-dl-progress"></span>`
  );
}

/** Seconds for a "1:23" / "1:02:03" timestamp, or null. */
export function timestampSeconds(text) {
  const m = String(text || "").match(/^(?:(\d+):)?([0-5]?\d):([0-5]\d)$/);
  if (!m) return null;
  return (Number(m[1]) || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/**
 * Description text as safe HTML: URLs become external links,
 * timestamps become seek buttons, YouTube watch/channel links stay
 * in-app. Everything else is escaped first.
 */
export function linkifyDescription(text) {
  const raw = String(text || "");
  const token = /(https?:\/\/[^\s<>"')\]]+)|(?<![\w:])(?:\d+:)?[0-5]?\d:[0-5]\d(?![\w:])/g;
  let out = "";
  let last = 0;
  for (const m of raw.matchAll(token)) {
    out += escapeHtml(raw.slice(last, m.index));
    const hit = m[0];
    if (m[1]) {
      const url = hit.replace(/[.,;:!?]+$/, "");
      const trail = hit.slice(url.length);
      const watch = url.match(/(?:youtube\.com\/watch\?v=|youtu\.be\/)([\w-]{6,})/);
      const channel = url.match(/youtube\.com\/channel\/([\w-]+)/);
      if (watch) out += `<a class="yt-desc-link" href="#/watch/${escapeHtml(watch[1])}">${escapeHtml(url)}</a>`;
      else if (channel) out += `<a class="yt-desc-link" href="#/channel/${escapeHtml(channel[1])}">${escapeHtml(url)}</a>`;
      else out += `<a class="yt-desc-link" href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(url)}</a>`;
      out += escapeHtml(trail);
    } else {
      const secs = timestampSeconds(hit);
      out += secs == null
        ? escapeHtml(hit)
        : `<button type="button" class="yt-desc-ts" data-seek="${secs}">${escapeHtml(hit)}</button>`;
    }
    last = m.index + hit.length;
  }
  out += escapeHtml(raw.slice(last));
  return out;
}

/** The description panel (AniFam wp-panel, expandable). */
export function renderWatchDescription(description) {
  const text = description || "";
  if (!text) return "";
  return (
    `<div class="wp-panel yt-description" id="yt-description">` +
    `<div class="yt-description-text">${linkifyDescription(text)}</div>` +
    `<button type="button" class="yt-description-toggle" id="yt-description-toggle">Show more</button>` +
    `</div>`
  );
}

/** One Up next row (AniFam .wp-rec: 168x94 thumb, title, meta). */
export function renderRelatedVideo(video) {
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 360);
  const dur = v.durationSecs ? formatDuration(v.durationSecs) : "";
  const meta = [v.channelName || "", v.viewCount ? `${formatViews(v.viewCount)} views` : "", v.publishedTime || ""]
    .filter(Boolean).join(" · ");
  return (
    `<a class="wp-rec" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}">` +
    `<span class="wp-rec-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : "") +
    (dur ? `<span class="yt-card-dur">${escapeHtml(dur)}</span>` : "") +
    `</span><span class="wp-rec-body">` +
    `<span class="wp-rec-title">${escapeHtml(v.title || "")}</span>` +
    (meta ? `<span class="wp-rec-meta">${escapeHtml(meta)}</span>` : "") +
    `</span></a>`
  );
}

/** Up next column head with the autoplay toggle. */
export function renderUpNextHead(autoplay) {
  return (
    `<div class="wp-panel-head yt-upnext-head"><h2>Up next</h2>` +
    `<label class="yt-autoplay"><span>Autoplay</span>` +
    `<button type="button" id="yt-autoplay" class="yt-switch${autoplay ? " on" : ""}" role="switch" aria-checked="${!!autoplay}" aria-label="Autoplay next video"><i></i></button>` +
    `</label></div>`
  );
}

function autoplayPref() {
  try { return localStorage.getItem("yt.autoplay-next") !== "off"; } catch { return true; }
}

/**
 * Mounts the watch page for `videoId` into `root`.
 * deps: { youtube, startAt, listId, onTitle(details), onBackdrop(v) }
 * Returns { stop({mini}) } — with mini:true the session drops into
 * the mini card instead of stopping (navigate-away rule).
 */
export async function mountWatch(root, videoId, deps = {}) {
  const api = deps.youtube || window.youtube;
  const sameSession = hasSession() && currentVideoId() === videoId;
  state.videoId = videoId;
  if (!sameSession) root.innerHTML = skeletonWatch();
  let watch;
  try {
    watch = await api.watch(videoId, state.maxHeight, state.sponsorBlock);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    const signIn = msg.startsWith("sign_in_required:");
    root.innerHTML =
      `<div class="yt-page">` +
      errorState({ message: msg, offline: isOfflineError(e), retryLabel: signIn ? "Sign in with Google" : "Retry" }) +
      `</div>`;
    wireStateActions(root, {
      onRetry: async () => {
        if (signIn) { try { await api.loginStart(); } catch { /* retry below */ } }
        return mountWatch(root, videoId, deps);
      },
    });
    return { stop() {} };
  }
  state.watch = watch;
  if (state.watchHistory[state.watchHistory.length - 1] !== videoId) state.watchHistory.push(videoId);

  const details = watch.details || {};
  deps.onTitle && deps.onTitle(details);
  const thumb = bestThumbnail(details.thumbnails, 1280);
  deps.onBackdrop && deps.onBackdrop({ title: details.title, thumbnail: thumb });
  const related = Array.isArray(watch.related) ? watch.related : [];

  // Queue: playlist order when playing from a playlist, else
  // [previous history..., current, ...related] so prev/next and
  // auto-next walk the Up next list.
  let queue = null;
  if (deps.listId) {
    try {
      const pl = await api.playlist(deps.listId);
      const videos = pl.videos || pl.items || [];
      if (videos.some((v) => v.id === videoId)) queue = videos;
    } catch { /* related queue below */ }
  }
  if (!queue) {
    const hist = state.watchHistory.slice(0, -1).slice(-1).map((id) => ({ id, title: "Previous video" }));
    queue = [...hist, { id: videoId, title: details.title || "" }, ...related];
  }

  let autoplay = autoplayPref();
  root.innerHTML =
    `<div class="wp yt-watch">` +
    `<div class="wp-main">` +
    `<div class="wp-slot" id="yt-player-slot">` +
    `<div class="wp-mini-placeholder" id="yt-mini-placeholder" hidden>` +
    (thumb ? `<div class="wp-mini-poster" style="background-image:url(&quot;${escapeHtml(thumb)}&quot;)"></div>` : "") +
    `<div class="wp-mini-copy"><strong>${escapeHtml(details.title || "")}</strong>` +
    `<span>Playing in the mini player</span>` +
    `<button type="button" class="wp-pill on" id="yt-mini-restore">Back to player</button></div></div>` +
    `</div>` +
    renderWatchHeader(details) +
    renderWatchDescription(details.description) +
    `<div id="yt-comments-root" class="yt-comments-root"></div>` +
    `</div>` +
    `<aside class="wp-side">` +
    renderUpNextHead(autoplay) +
    related.map(renderRelatedVideo).join("") +
    `</aside></div>`;

  const slot = root.querySelector("#yt-player-slot");
  const placeholder = root.querySelector("#yt-mini-placeholder");
  const setPlaceholder = (mini) => { if (placeholder) placeholder.hidden = !mini; };
  root.querySelector("#yt-mini-restore")?.addEventListener("click", () => {
    // Re-mounting the same watch route re-slots the live session.
    location.hash = `#/watch/${videoId}`;
    mountWatch(root, videoId, deps);
  });

  const navigate = (id, _session, opts = {}) => {
    const t = opts.startAt ? `?t=${Math.floor(opts.startAt)}` : deps.listId ? `?list=${encodeURIComponent(deps.listId)}` : "";
    location.hash = `#/watch/${id}${t}`;
  };

  const session = {
    videoId,
    details,
    thumb,
    streams: Array.isArray(watch.streams) ? watch.streams : [],
    subtitles: Array.isArray(watch.subtitles) ? watch.subtitles : [],
    sponsorSegments: Array.isArray(watch.sponsorSegments) ? watch.sponsorSegments : [],
    queue,
    autoplayNext: autoplay,
    startAt: deps.startAt || 0,
    youtube: api,
    onNavigate: navigate,
    onExpand: (id) => { location.hash = `#/watch/${id}`; },
    onBack: () => history.back(),
    onDownload: () => root.querySelector("#yt-download")?.click(),
    onMiniChange: (mini) => setPlaceholder(mini),
    onEnded: () => saveNow(),
  };
  await openSession(session, slot);
  setPlaceholder(false);
  bindMediaSession(details, thumb);

  const videoEl = playerVideo();
  const positionVideo = {
    id: videoId,
    title: details.title || "",
    channelName: details.channelName || "",
    channelId: details.channelId || "",
    durationSecs: details.durationSecs || 0,
    thumb: bestThumbnail(details.thumbnails, 480),
  };
  const saveNow = () => savePosition(positionVideo, videoEl.currentTime || 0);
  const positionTimer = setInterval(saveNow, 5000);
  videoEl.addEventListener("pause", saveNow);

  // Autoplay toggle (persisted; the live session reads it at ended).
  const autoBtn = root.querySelector("#yt-autoplay");
  autoBtn?.addEventListener("click", () => {
    autoplay = !autoplay;
    session.autoplayNext = autoplay;
    autoBtn.classList.toggle("on", autoplay);
    autoBtn.setAttribute("aria-checked", String(autoplay));
    try { localStorage.setItem("yt.autoplay-next", autoplay ? "on" : "off"); } catch { /* ignore */ }
  });

  // Description expand + timestamp seeks.
  const desc = root.querySelector("#yt-description");
  const descToggle = root.querySelector("#yt-description-toggle");
  if (desc && descToggle) {
    const text = desc.querySelector(".yt-description-text");
    if ((details.description || "").length < 220) descToggle.hidden = true;
    descToggle.addEventListener("click", () => {
      const open = desc.classList.toggle("open");
      descToggle.textContent = open ? "Show less" : "Show more";
    });
    text.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-seek]");
      if (!btn) return;
      videoEl.currentTime = Number(btn.dataset.seek) || 0;
      videoEl.play().catch(() => {});
      slot.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }

  wireActions(root, { api, details, videoId, streams: session.streams });
  const commentsRoot = root.querySelector("#yt-comments-root");
  if (commentsRoot) mountComments(commentsRoot, watch.commentsContinuation, { youtube: api });

  return {
    stop(opts = {}) {
      clearInterval(positionTimer);
      videoEl.removeEventListener("pause", saveNow);
      saveNow();
      if (opts.mini && hasSession() && currentVideoId() === videoId) enterMini();
      else if (!opts.keepSession) closeSession();
    },
  };
}

/** Like/dislike/subscribe/share/save/download with real toggle state. */
function wireActions(root, { api, details, videoId, streams = [] }) {
  const likeBtn = root.querySelector("#yt-like");
  const dislikeBtn = root.querySelector("#yt-dislike");
  const subBtn = root.querySelector("#yt-subscribe");
  const saveBtn = root.querySelector("#yt-save");
  let liked = false, disliked = false, subscribed = false, saved = false;
  const paint = (btn, on, label) => {
    if (!btn) return;
    btn.classList.toggle("on", on);
    const l = btn.querySelector(".wp-pill-label");
    if (l && label) l.textContent = label;
  };
  likeBtn?.addEventListener("click", async () => {
    try {
      await api.action({ kind: liked ? "removeLike" : "like", videoId });
      liked = !liked;
      if (liked) disliked = false;
      paint(likeBtn, liked);
      paint(dislikeBtn, disliked);
    } catch { shellToast("Sign in to like videos"); }
  });
  dislikeBtn?.addEventListener("click", async () => {
    try {
      // Backend has dislike + removeLike; removing a dislike is the
      // same removelike endpoint in InnerTube.
      await api.action({ kind: disliked ? "removeLike" : "dislike", videoId });
      disliked = !disliked;
      if (disliked) liked = false;
      paint(dislikeBtn, disliked);
      paint(likeBtn, liked);
    } catch { shellToast("Sign in to dislike videos"); }
  });
  subBtn?.addEventListener("click", async () => {
    try {
      await api.action({ kind: subscribed ? "unsubscribe" : "subscribe", channelId: details.channelId });
      subscribed = !subscribed;
      subBtn.textContent = subscribed ? "Subscribed" : "Subscribe";
      subBtn.classList.toggle("on", subscribed);
      shellToast(subscribed ? `Subscribed to ${details.channelName || "channel"}` : "Unsubscribed");
    } catch { shellToast("Sign in to subscribe"); }
  });
  root.querySelector("#yt-share")?.addEventListener("click", async () => {
    const url = `https://www.youtube.com/watch?v=${videoId}`;
    try {
      await navigator.clipboard.writeText(url);
      shellToast("Link copied");
    } catch { shellToast(url); }
  });
  saveBtn?.addEventListener("click", async () => {
    if (saved) { shellToast("Already in Watch later"); return; }
    try {
      await api.action({ kind: "addToWatchLater", videoId });
      saved = true;
      paint(saveBtn, true, "Saved");
      shellToast("Saved to Watch later");
    } catch { shellToast("Sign in to save videos"); }
  });
  const dlBtn = root.querySelector("#yt-download");
  dlBtn?.addEventListener("click", () => {
    // Round 7: the pill opens the AniFam download modal (quality
    // choice, size in one place) instead of starting directly.
    openDownloadModal({
      api,
      videoId,
      details,
      streams,
      onStarted: () => paint(dlBtn, true, "Downloading…"),
    });
  });
}
