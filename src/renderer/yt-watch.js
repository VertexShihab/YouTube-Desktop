// The watch page (round 4): AniFam watch layout exact — player slot
// left (16:9, radius), 392px sticky Up next column right, stacking at
// <=1240px (styles-watch.css .wp). Title/meta/action pills, channel
// row + Subscribe, description with links/timestamps, comments in
// AniFam's look, Up next with autoplay toggle. Playback itself is the
// AniFam chrome in yt-chrome.js over the YouTube engine.
//
// Loading paints the real shell immediately — poster + spinner in
// the player slot, title/channel from whatever metadata is already
// known (caller, resolved prefetch, bridge video-meta registry,
// queue, disk home cache), reserved geometry for the action pills,
// description and comments, skeleton rows only inside the Up next
// column — then the single yt_watch call fills that same shell in
// place when it lands: no whole-page re-render, no visible poster
// src swap, one backdrop call. That call chains serial backend
// fallbacks, so it carries a stage deadline: on timeout or failure
// the slot shows an error card with Retry, never a stuck skeleton.
//
// `renderWatchHeader`, `renderWatchDescription`, `renderRelatedVideo`,
// `linkifyDescription` and the loading-shell renders are pure and
// unit tested with Node.

import { escapeHtml, formatDuration, formatViews, bestThumbnail, state, youtubeQueue, isIncognito } from "./yt-state.js";
import { icon } from "./icons.js";
import { qualityOptions, normalizeChapters, chapterAt } from "./yt-player.js";
import { mountComments } from "./yt-comments.js";
import { savePosition, toast as shellToast, initialDisc, prewarmStream } from "./yt-shell.js";
import { openSession, closeSession, enterMini, hasSession, currentVideoId, bindMediaSession, playerVideo, queueStep } from "./yt-chrome.js";
import { openDownloadModal } from "./yt-downloads.js";
import {
  watchCache, videoMeta, promiseWithTimeout, createVideoMetaRegistry,
  readDiskCache, HOME_DISK_KEY, LIBRARY_DISK_KEY, SUBSCRIPTIONS_DISK_KEY,
} from "./yt-cache.js";

export { qualityOptions };
export { youtubeQueue };

/** Incognito now: state flag, with the sessionStorage flag as the
 *  source of truth if the app toggle raced this mount. */
export function incognitoNow() {
  try {
    if (typeof sessionStorage !== "undefined" &&
        sessionStorage.getItem("yt.incognito") === "on") return true;
  } catch { /* ignore */ }
  return isIncognito();
}

const pill = (id, iconName, label, extra = "") =>
  `<button type="button" class="wp-pill" id="${id}" ${extra}>` +
  `<span class="wp-pill-ico">${icon(iconName, 16)}</span><span class="wp-pill-label">${label}</span></button>`;

/** Subscribe + action pills (the part of the header that only
 *  exists once details land; the shell reserves its geometry). */
export function renderWatchActions(details) {
  const d = details || {};
  // "Like" label with the compact count beside it ("Like 342K");
  // unknown count (null) shows no number, never an invented one.
  const likeKnown = d.likeCount !== null && d.likeCount !== undefined && Number.isFinite(Number(d.likeCount));
  const likeCountText = likeKnown ? formatViews(d.likeCount) : "";
  const on = (v) => (v ? ` class="wp-pill on"` : ` class="wp-pill"`);
  return (
    `<button type="button" class="wp-pill yt-subscribe-pill${d.isSubscribed ? " on" : ""}" id="yt-subscribe" data-channel-id="${escapeHtml(d.channelId || "")}" aria-pressed="${!!d.isSubscribed}">${d.isSubscribed ? "Subscribed" : "Subscribe"}</button>` +
    `<div class="wp-actions yt-watch-actions">` +
    `<button type="button"${on(d.isLiked)} id="yt-like" data-video-id="${escapeHtml(d.id || "")}" data-like-count="${likeKnown ? Number(d.likeCount) : ""}" title="Like" aria-pressed="${!!d.isLiked}"><span class="wp-pill-ico">${icon("thumbUp", 16)}</span><span class="wp-pill-label">Like</span><span class="yt-like-count"${likeKnown ? "" : " hidden"}>${likeCountText}</span></button>` +
    `<button type="button"${on(d.isDisliked)} id="yt-dislike" title="Dislike" aria-pressed="${!!d.isDisliked}"><span class="wp-pill-ico">${icon("thumbDown", 16)}</span><span class="wp-pill-label">Dislike</span></button>` +
    pill("yt-share", "share", "Share", `title="Copy link"`) +
    pill("yt-save", "bookmark", "Save", `data-video-id="${escapeHtml(d.id || "")}" title="Save to playlist" aria-haspopup="dialog"`) +
    pill("yt-download", "download", "Download", `data-video-id="${escapeHtml(d.id || "")}"`) +
    `</div>`
  );
}

/** The watch page header: title, meta, channel row, action pills. */
export function renderWatchHeader(details) {
  const d = details || {};
  const avatar = bestThumbnail(d.channelThumbnails, 110);
  return (
    `<h1 class="wp-title">${escapeHtml(d.title || "")}</h1>` +
    `<div class="wp-meta">${escapeHtml(watchMetaLine(d))}</div>` +
    `<div class="yt-watch-channel-row">` +
    `<a class="yt-channel-link" href="#/channel/${escapeHtml(d.channelId || "")}">` +
    (avatar
      ? `<span class="yt-avatar yt-avatar-sm"><img src="${escapeHtml(avatar)}" alt="" loading="lazy" /></span>`
      : initialDisc(d.channelName || "?", "yt-initial")) +
    `<span class="yt-channel-text"><span class="yt-channel-name">${escapeHtml(d.channelName || "")}</span>` +
    `<span class="yt-channel-subs">${escapeHtml(d.subscriberCount || "")}</span>` +
    `</span></a>` +
    renderWatchActions(d) +
    `</div>` +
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
      if (watch) {
        const tParam = (url.match(/[?&]t=([0-9hms]+)/) || [])[1] || "";
        const tSecs = /^\d+$/.test(tParam)
          ? Number(tParam)
          : (Number((tParam.match(/(\d+)h/) || [])[1]) || 0) * 3600 +
            (Number((tParam.match(/(\d+)m/) || [])[1]) || 0) * 60 +
            (Number((tParam.match(/(\d+)s/) || [])[1]) || 0);
        out += `<a class="yt-desc-link" href="#/watch/${escapeHtml(watch[1])}${tSecs > 0 ? `?t=${tSecs}` : ""}">${escapeHtml(url)}</a>`;
      }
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

/**
 * Description text with playlist boilerplate lines dropped: a bare
 * "Playlist" / "Playlist..." header, or a "Playlist: <url>" line
 * (optionally bulleted, "Full playlist:" counts too) is upload
 * boilerplate, not description. A line that says anything more
 * ("Playlist of my favourites: ...") is the creator's and stays.
 * Blank runs left behind collapse to one.
 */
export function cleanDescription(description) {
  const junk = /^\s*[▶►•·\-–—*]*\s*(?:(?:full\s+)?playlist|(?:my\s+)?(?:another|second|other)\s+channel|check\s+out\s+my\s+(?:another|second|other)?\s*channel)\s*(?:\.\.\.|…)?\s*[:\-–—]?\s*(?:https?:\/\/\S+)?\s*\.?\s*$/i;
  return String(description || "")
    .split(/\r?\n/)
    .filter((line) => !junk.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The description panel (AniFam wp-panel, expandable). */
export function renderWatchDescription(description) {
  const text = cleanDescription(description);
  if (!text) return "";
  return (
    `<div class="wp-panel yt-description" id="yt-description">` +
    // dir=auto: an Arabic/Urdu/Hebrew description reads RTL, a
    // Bengali/Hindi one LTR, decided by its own first characters.
    `<div class="yt-description-text" dir="auto">${linkifyDescription(text)}</div>` +
    `<button type="button" class="yt-description-toggle" id="yt-description-toggle" aria-expanded="false">…more</button>` +
    `</div>`
  );
}

/** One Up next row (AniFam .wp-rec: 168x94 thumb, title, meta).
 *  The first rows are on screen in the sticky column, so their
 *  thumbs load eagerly — lazy left blank thumb boxes popping in
 *  one by one after the skeleton swapped out. */
export function renderRelatedVideo(video, index = 99) {
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 360);
  const live = !!v.isLive || /\bwatching\b/i.test(String(v.publishedTime || ""));
  const dur = live ? "LIVE" : v.durationSecs ? formatDuration(v.durationSecs) : "";
  const meta = [v.channelName || "", v.viewCount ? `${formatViews(v.viewCount)} views` : "", v.publishedTime || ""]
    .filter(Boolean).join(" · ");
  const eager = Number(index) < 6;
  return (
    `<a class="wp-rec" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}">` +
    `<span class="wp-rec-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="${eager ? "eager" : "lazy"}" decoding="async" />` : "") +
    (dur ? `<span class="yt-card-dur${live ? " live" : ""}">${escapeHtml(dur)}</span>` : "") +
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

/** The Up next / queue id autoplay would play after `videoId`, or null. */
export function nextPrefetchId(queue, videoId) {
  const next = queueStep(queue, videoId, 1);
  return next && next.id && next.id !== videoId ? next.id : null;
}

/**
 * Prefetch one watch page through the bridge contract
 * `prefetchWatch(videoId, maxHeight, sponsorBlock)` (research item
 * 8), at most once per id in `seen`. A bridge without the method,
 * a repeat id, or a failing prefetch is a quiet no-op: prefetch
 * must never disturb the video that is playing. Returns whether a
 * prefetch was actually started.
 */
export function prefetchNextVideo(api, videoId, { maxHeight, sponsorBlock, seen } = {}) {
  if (!videoId || !api || typeof api.prefetchWatch !== "function") return false;
  if (seen) {
    if (seen.has(videoId)) return false;
    seen.add(videoId);
  }
  try {
    const p = api.prefetchWatch(videoId, maxHeight, sponsorBlock);
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {
    return false;
  }
  return true;
}


/* ---------------- queue (Feature 6, UI part) ----------------
   The canonical queue is yt-state's window.youtubeQueue (item
   {id,title,channelName,channelId,thumb,durationSecs,isShort},
   state {items,currentId,currentIndex,repeat,shuffle}, API
   list/add/playNext/remove/clear/move/next/previous/setRepeat/
   toggleShuffle/subscribe). This module only renders it in the
   Up next column and folds it into the session queue autoplay
   walks. Repeat-one/shuffle-next need chrome's ended handler to
   consult youtubeQueue.next() (integration note); repeat-all is
   covered by the effective queue appending the queue again. */

/**
 * The session queue autoplay walks, from the canonical queue
 * state: current, then queued items after the current one (or all
 * queued items when the current video is not queued), then
 * related. Repeat-all appends the whole queue once more.
 */
export function effectiveQueue(current, queueState, related) {
  const q = queueState || { items: [], currentIndex: -1, repeat: "off" };
  const items = Array.isArray(q.items) ? q.items : [];
  const at = items.findIndex((v) => v && current && v.id === current.id);
  const upcoming = at >= 0 ? items.slice(at + 1) : items;
  const seen = new Set();
  const out = [];
  const push = (v) => {
    if (!v || !v.id || seen.has(v.id)) return;
    seen.add(v.id);
    out.push(v);
  };
  push(current);
  upcoming.forEach(push);
  (related || []).forEach(push);
  if (q.repeat === "all") {
    items.forEach((v) => { if (v && v.id && v.id !== current?.id) out.push(v); });
  }
  return out;
}

/** Queue panel for the Up next column (empty string when no queue). */
export function renderQueuePanel(queue) {
  const q = queue || { items: [], repeat: "off", shuffle: false, currentId: null };
  if (!q.items.length) return "";
  const repeatLabel = q.repeat === "all" ? "Repeat all" : q.repeat === "one" ? "Repeat one" : "Repeat off";
  const rows = q.items.map((v, i) => {
    const thumb = v.thumb || bestThumbnail(v.thumbnails, 360);
    const isCurrent = q.currentId && v.id === q.currentId;
    return (
      `<div class="yt-queue-row${isCurrent ? " on" : ""}" data-queue-id="${escapeHtml(v.id)}" data-queue-index="${i}">` +
      `<a class="yt-queue-main" href="#/watch/${escapeHtml(v.id)}">` +
      `<span class="yt-queue-no">${i + 1}</span>` +
      (thumb ? `<span class="yt-queue-thumb"><img src="${escapeHtml(thumb)}" alt="" loading="lazy" /></span>` : "") +
      `<span class="yt-queue-text"><span class="yt-queue-title">${escapeHtml(v.title || v.id)}</span>` +
      (v.channelName ? `<span class="yt-queue-meta">${escapeHtml(v.channelName)}${isCurrent ? " · Now playing" : ""}</span>` : "") +
      `</span></a>` +
      `<span class="yt-queue-acts">` +
      `<button type="button" class="yt-queue-btn" data-queue-move="-1" title="Move up" aria-label="Move up" ${i === 0 ? "disabled" : ""}>${icon("chevronUp", 14)}</button>` +
      `<button type="button" class="yt-queue-btn" data-queue-move="1" title="Move down" aria-label="Move down" ${i === q.items.length - 1 ? "disabled" : ""}>${icon("chevronDown", 14)}</button>` +
      `<button type="button" class="yt-queue-btn" data-queue-remove title="Remove from queue" aria-label="Remove from queue">${icon("close", 14)}</button>` +
      `</span></div>`
    );
  }).join("");
  return (
    `<section class="yt-queue-panel" aria-label="Queue">` +
    `<div class="wp-panel-head yt-queue-head"><h2>Queue</h2><span class="yt-queue-count">${q.items.length}</span>` +
    `<span class="grow"></span>` +
    `<button type="button" class="yt-queue-toggle${q.shuffle ? " on" : ""}" id="yt-queue-shuffle" aria-pressed="${!!q.shuffle}" title="Shuffle queue">Shuffle</button>` +
    `<button type="button" class="yt-queue-toggle${q.repeat !== "off" ? " on" : ""}" id="yt-queue-repeat" title="Repeat mode">${repeatLabel}</button>` +
    `<button type="button" class="yt-queue-toggle" id="yt-queue-clear" title="Clear queue">Clear</button>` +
    `</div>${rows}</section>`
  );
}

/* ---------------- save to playlist (Feature 8) ---------------- */

/**
 * Normalises a playlist list payload (array, {playlists:[...]},
 * library page, ...) into [{id, title, videoCount, contains}]
 * for `videoId`. Watch later (WL) is always present first.
 */
export function normalizePlaylists(payload, videoId) {
  let raw = payload;
  if (raw && !Array.isArray(raw)) raw = raw.playlists || raw.items || raw.lists || [];
  const out = [];
  const seen = new Set();
  for (const p of Array.isArray(raw) ? raw : []) {
    if (!p || typeof p !== "object") continue;
    const id = String(p.id ?? p.playlistId ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const videos = p.videos || p.items || null;
    const contains = !!(p.containsVideo ?? p.hasVideo ?? p.checked ?? p.selected ?? p.isSaved ??
      (Array.isArray(videos) && videoId && videos.some((v) => v && v.id === videoId)));
    out.push({
      id,
      title: String(p.title ?? p.name ?? (id === "WL" ? "Watch later" : "Playlist")),
      videoCount: p.videoCount ?? p.count ?? (Array.isArray(videos) ? videos.length : null),
      contains,
    });
  }
  if (!seen.has("WL")) out.unshift({ id: "WL", title: "Watch later", videoCount: null, contains: false });
  else out.sort((a, b) => (a.id === "WL" ? -1 : b.id === "WL" ? 1 : 0));
  return out;
}

/** The save-to-playlist picker body. */
export function renderSavePicker(playlists, { note = "", creating = true } = {}) {
  const rows = (playlists || []).map((p) =>
    `<button type="button" class="yt-save-row${p.contains ? " on" : ""}" data-playlist-id="${escapeHtml(p.id)}" aria-pressed="${!!p.contains}">` +
    `<span class="yt-save-check">${p.contains ? icon("check", 14) : ""}</span>` +
    `<span class="yt-save-name">${escapeHtml(p.title)}</span>` +
    (p.videoCount != null ? `<span class="yt-save-count">${escapeHtml(String(p.videoCount))}</span>` : "") +
    `</button>`
  ).join("");
  return (
    `<div class="yt-save-head"><strong>Save to playlist</strong>` +
    `<button type="button" class="yt-save-close" aria-label="Close">${icon("close", 14)}</button></div>` +
    (note ? `<div class="yt-save-note">${escapeHtml(note)}</div>` : "") +
    `<div class="yt-save-list">${rows}</div>` +
    (creating
      ? `<div class="yt-save-create"><input type="text" class="yt-save-new-name" placeholder="New playlist name" maxlength="150" aria-label="New playlist name" />` +
        `<button type="button" class="wp-pill yt-save-create-btn">Create</button></div>`
      : "")
  );
}

/* ---------------- chapters panel (Speed 20) ---------------- */

/** Chapter list panel (AniFam panel geometry), click to seek. */
export function renderChapterList(chapters, activeStart) {
  const list = Array.isArray(chapters) ? chapters : [];
  if (!list.length) return "";
  const rows = list.map((c) =>
    `<button type="button" class="yt-chapter-row${activeStart === c.start ? " on" : ""}" data-chapter-start="${c.start}">` +
    `<span class="yt-chapter-time">${escapeHtml(formatDuration(c.start))}</span>` +
    `<span class="yt-chapter-title">${escapeHtml(c.title)}</span></button>`
  ).join("");
  return (
    `<section class="wp-panel yt-chapters" aria-label="Chapters">` +
    `<div class="wp-panel-head"><h2>Chapters</h2></div>${rows}</section>`
  );
}

/* ---------------- loading shell (instant paint) ---------------- */

/** Stage deadline for the yt_watch round trip. The bridge applies
 *  its own 50s deadline; the page gives up slightly sooner so the
 *  error card + Retry is what the user sees, not a frozen shell. */
export const WATCH_LOAD_TIMEOUT_MS = 45000;
/** Deadline for attaching the player once streams are in. */
export const WATCH_OPEN_TIMEOUT_MS = 25000;

/** Stage label for the loading overlay, by elapsed load time. */
export function watchLoadStage(elapsedMs) {
  if (elapsedMs >= 18000) return "Taking longer than usual — still trying…";
  if (elapsedMs >= 6000) return "Still loading — resolving streams…";
  return "Loading video…";
}

const META_MERGE_FIELDS = [
  "title", "channelId", "channelName", "subscriberCount",
  "durationSecs", "viewCount", "publishedTime", "isLive", "isShort",
  "thumbnails", "channelThumbnails", "thumb",
];

/**
 * Merges metadata candidates for `videoId` in priority order:
 * the first non-empty value of each field wins, so a caller/card
 * title is never blanked by a thinner queue entry. Candidates for
 * a different video are ignored.
 */
export function pickWatchMeta(videoId, candidates) {
  const meta = { id: videoId };
  for (const raw of candidates || []) {
    if (!raw || typeof raw !== "object") continue;
    if (raw.id && String(raw.id) !== String(videoId)) continue;
    for (const field of META_MERGE_FIELDS) {
      const value = raw[field];
      if (meta[field] !== undefined && meta[field] !== "" && meta[field] !== 0 &&
          !(Array.isArray(meta[field]) && !meta[field].length)) continue;
      if (value === undefined || value === null || value === "" || value === 0) continue;
      if (Array.isArray(value) && !value.length) continue;
      meta[field] = value;
    }
  }
  return meta;
}

/**
 * Poster for the loading slot: known thumbnail first, else the
 * standard ytimg poster for the id (hqdefault exists for every
 * video; CSP img-src already allows *.ytimg.com).
 */
export function posterForMeta(meta, videoId) {
  const known = bestThumbnail(meta?.thumbnails, 1280) || meta?.thumb || "";
  if (known) return known;
  return /^[\w-]{4,}$/.test(String(videoId || ""))
    ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`
    : "";
}

/**
 * Poster + spinner + stage label filling the player slot. With
 * `stage: null` the overlay is poster only: once the full page is
 * painted the player chrome attaches over the slot with its own
 * loading title card (spinner + "LOADING VIDEO…"), and a second
 * spinner/stage here doubled the indicator.
 */
export function renderWatchLoadOverlay(meta, videoId, stage = "loading") {
  // Single loading stage: poster + spinner, no stage text. The
  // title is already in the header below; a second "Loading
  // video" label here plus the chrome title card was the
  // double-stage flicker. stage=null is the attach phase:
  // poster only, the chrome spinner is the one indicator then.
  const poster = posterForMeta(meta, videoId);
  return (
    `<div class="yt-watch-load" id="yt-watch-loading" role="status" aria-label="Loading video">` +
    // img-fade+loaded pre-applied: paintPage (yt-shell) tags every
    // img it finds with img-fade (opacity 0 until load); the poster
    // must never be faded by that pass.
    (poster ? `<img class="yt-watch-load-poster img-fade loaded" src="${escapeHtml(poster)}" alt="" fetchpriority="high" decoding="async" />` : "") +
    `<div class="yt-watch-load-shade"></div>` +
    (stage
      ? `<div class="yt-watch-load-center">` +
        `<span class="yt-watch-spinner" aria-hidden="true"></span>` +
        `</div>`
      : "") +
    `</div>`
  );
}

/** Views/date/category line under the title (shell and full). */
export function watchMetaLine(d) {
  const m = d || {};
  const views = formatViews(m.viewCount);
  return [views ? `${views} views` : "", m.publishedTime || "", m.category || ""]
    .filter(Boolean).join(" · ");
}

const reservePill = (iconName, label) =>
  `<span class="wp-pill yt-reserve" aria-hidden="true">` +
  `<span class="wp-pill-ico">${icon(iconName, 16)}</span><span class="wp-pill-label">${label}</span></span>`;

/** Invisible subscribe+actions with the real pills' geometry, so
 *  the channel row (including its wrap at narrow widths) is the
 *  same height before and after details land. Spans, not buttons:
 *  nothing dead to click or tab to during load. */
export function renderWatchActionsReserve() {
  return (
    `<span class="wp-pill yt-subscribe-pill yt-reserve" aria-hidden="true">Subscribe</span>` +
    `<div class="wp-actions yt-watch-actions yt-reserve" aria-hidden="true">` +
    // Like reserve carries a count-width placeholder so the row
    // does not widen when "Like 342K" replaces it.
    `<span class="wp-pill yt-reserve" aria-hidden="true"><span class="wp-pill-ico">${icon("thumbUp", 16)}</span><span class="wp-pill-label">Like</span><span class="yt-like-count">342K</span></span>` +
    reservePill("thumbDown", "Dislike") +
    reservePill("share", "Share") + reservePill("bookmark", "Save") +
    reservePill("download", "Download") +
    `</div>`
  );
}

/** Title/channel block for the shell, from known metadata only.
 *  Same nodes the full header uses, with reserved geometry for
 *  everything details will add (meta line, subscribe, actions):
 *  fillWatchShell updates these nodes in place, so nothing below
 *  the player moves when data lands. */
export function renderWatchLoadingHeader(meta, { reserve = true } = {}) {
  const m = meta || {};
  const avatar = bestThumbnail(m.channelThumbnails, 110);
  const channelInner =
    (avatar
      ? `<span class="yt-avatar yt-avatar-sm"><img src="${escapeHtml(avatar)}" alt="" loading="lazy" /></span>`
      : initialDisc(m.channelName || "?", "yt-initial")) +
    `<span class="yt-channel-text"><span class="yt-channel-name">${escapeHtml(m.channelName || "")}</span>` +
    `<span class="yt-channel-subs">${escapeHtml(m.subscriberCount || "")}</span>` +
    `</span>`;
  return (
    (m.title
      ? `<h1 class="wp-title">${escapeHtml(m.title)}</h1>`
      : reserve
        ? `<h1 class="wp-title yt-title-reserve" aria-hidden="true"><span class="sk-line wide"></span></h1>`
        : "") +
    `<div class="wp-meta">${escapeHtml(watchMetaLine(m))}</div>` +
    `<div class="yt-watch-channel-row">` +
    (m.channelId
      ? `<a class="yt-channel-link" href="#/channel/${escapeHtml(m.channelId)}">${channelInner}</a>`
      : `<span class="yt-channel-link">${channelInner}</span>`) +
    (reserve ? renderWatchActionsReserve() : "") +
    `</div>` +
    `<span class="yt-dl-progress" id="yt-dl-progress"></span>`
  );
}

/** Skeleton rows for the Up next column only — the one place a
 *  skeleton still belongs while related videos load. */
export function renderUpNextSkeleton(rows = 5) {
  const row =
    `<div class="yt-upnext-sk-row"><div class="yt-upnext-sk-thumb"></div>` +
    `<div class="yt-upnext-sk-lines"><div class="sk-line"></div><div class="sk-line short"></div></div></div>`;
  return `<div class="yt-upnext-skeleton" aria-hidden="true">${row.repeat(rows)}</div>`;
}

/**
 * The instant watch shell: real layout, poster + spinner in the
 * slot, known title/channel, queue panel when there is one, and
 * skeleton rows only in the Up next column.
 */
export function renderWatchLoadingShell({ videoId, meta, autoplay = true, queueState = null } = {}) {
  return (
    `<div class="wp yt-watch yt-watch-loading" aria-busy="true">` +
    `<div class="wp-main">` +
    `<div class="wp-slot" id="yt-player-slot">${renderWatchLoadOverlay(meta, videoId)}</div>` +
    renderWatchLoadingHeader(meta) +
    // Reserved description + comments geometry: the hosts keep
    // their min-height after the fill, so late data grows the
    // page below the fold instead of pushing visible blocks.
    `<div class="yt-desc-host" id="yt-description-host">` +
    `<div class="wp-panel yt-description yt-description-reserve" aria-hidden="true">` +
    `<div class="sk-line wide"></div><div class="sk-line"></div><div class="sk-line short"></div>` +
    `</div></div>` +
    `<div id="yt-chapters-host"></div>` +
    `<div id="yt-comments-root" class="yt-comments-root" aria-hidden="true">` +
    `<div class="yt-comments-reserve"><div class="sk-line short"></div>` +
    `<div class="sk-line wide"></div><div class="sk-line"></div></div></div>` +
    `</div>` +
    `<aside class="wp-side">` +
    `<div id="yt-queue-host">${queueState ? renderQueuePanel(queueState) : ""}</div>` +
    renderUpNextHead(autoplay) +
    `<div id="yt-upnext-host">${renderUpNextSkeleton()}</div>` +
    `</aside></div>`
  );
}

/**
 * Load-failure shell: same layout and known metadata, an error
 * card with Retry in the player slot, quiet Up next note. A failed
 * or timed-out load never leaves skeleton blocks behind.
 */
export function renderWatchErrorShell({ videoId, meta, message, retryLabel = "Retry", autoplay = true, queueState = null } = {}) {
  const poster = posterForMeta(meta, videoId);
  return (
    `<div class="wp yt-watch yt-watch-load-error">` +
    `<div class="wp-main">` +
    `<div class="wp-slot" id="yt-player-slot">` +
    `<div class="yt-watch-load yt-watch-load-failed" role="alert">` +
    (poster ? `<img class="yt-watch-load-poster img-fade loaded" src="${escapeHtml(poster)}" alt="" decoding="async" />` : "") +
    `<div class="yt-watch-load-shade"></div>` +
    `<div class="yt-watch-error-card">` +
    `<strong>Couldn't load this video</strong>` +
    `<span>${escapeHtml(message || "This page couldn't load. Check your connection and try again.")}</span>` +
    `<button type="button" class="wp-pill on" id="yt-watch-retry">${escapeHtml(retryLabel)}</button>` +
    `</div></div></div>` +
    renderWatchLoadingHeader(meta, { reserve: false }) +
    `</div>` +
    `<aside class="wp-side">` +
    `<div id="yt-queue-host">${queueState ? renderQueuePanel(queueState) : ""}</div>` +
    renderUpNextHead(autoplay) +
    `<div class="yt-upnext-empty">Up next loads with the video. Retry to try again.</div>` +
    `</aside></div>`
  );
}

/**
 * Known metadata for the shell, in priority order: caller-supplied
 * card data, a resolved prefetch's details, the bridge-fed
 * video-meta registry (home/search/library cards), the queue, the
 * previous watch payload, then the disk paint caches. All sync —
 * the shell paints before any await.
 */
export function collectWatchMeta(videoId, deps = {}) {
  const candidates = [
    deps.meta, deps.video, deps.cardVideo, deps.preview,
  ];
  try {
    const prefetched = watchCache.peekVideo(videoId);
    if (prefetched?.details) candidates.push(prefetched.details);
  } catch { /* cache is best-effort */ }
  try { candidates.push(videoMeta.get(videoId)); } catch { /* ignore */ }
  try {
    candidates.push(youtubeQueue.list().find((v) => v && v.id === videoId) || null);
  } catch { /* ignore */ }
  if (state.watch?.details?.id === videoId) candidates.push(state.watch.details);
  if (!incognitoNow()) {
    try {
      const store = typeof localStorage !== "undefined" ? localStorage : null;
      if (store) {
        const tmp = createVideoMetaRegistry();
        for (const key of [HOME_DISK_KEY, LIBRARY_DISK_KEY, SUBSCRIPTIONS_DISK_KEY]) {
          const data = readDiskCache(store, key);
          if (data) tmp.rememberPayload(data);
          const hit = tmp.get(videoId);
          if (hit?.title) { candidates.push(hit); break; }
        }
      }
    } catch { /* disk paint cache is best-effort */ }
  }
  return pickWatchMeta(videoId, candidates);
}

/** Drops any hung/failed watch entry so Retry refetches for real. */
export function invalidateWatchEntry(api, videoId) {
  try { watchCache.invalidate(`watch:${videoId}|`); } catch { /* ignore */ }
  try {
    const p = api?.invalidateWatch?.(videoId);
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch { /* ignore */ }
}

/** Autoplay toggle on the loading/error shell: persists the pref
 *  the full page re-reads when it paints. */
function wireShellAutoplay(root) {
  const btn = root.querySelector("#yt-autoplay");
  btn?.addEventListener("click", () => {
    const on = !btn.classList.contains("on");
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-checked", String(on));
    try { localStorage.setItem("yt.autoplay-next", on ? "on" : "off"); } catch { /* ignore */ }
  });
}

/**
 * Upgrades the overlay poster to a fresher URL only after the new
 * image has decoded off-DOM. Swapping a visible <img> src blanks
 * it until the new bytes arrive — the shell poster (card thumb)
 * almost always differs from the details poster (maxres), so the
 * old swap painted a black slot for the whole fetch (fix5 harness:
 * 12 black samples / ~600ms on a 600ms poster; the PC video shows
 * the same black frame). A failed or late decode keeps the shell
 * poster; a fading/gone overlay is never touched.
 */
export function upgradePosterWhenDecoded(overlay, url, { createImage } = {}) {
  if (!overlay || !url) return Promise.resolve(false);
  const img = overlay.querySelector?.(".yt-watch-load-poster") || null;
  if (img && img.getAttribute("src") === url) return Promise.resolve(false);
  const make = createImage || (() => new Image());
  let probe;
  try { probe = make(); } catch { return Promise.resolve(false); }
  probe.src = url;
  const decoded = typeof probe.decode === "function"
    ? probe.decode()
    : new Promise((resolve, reject) => {
        probe.onload = resolve;
        probe.onerror = reject;
      });
  return Promise.resolve(decoded).then(() => {
    if (overlay.isConnected === false) return false;
    if (overlay.classList?.contains("yt-watch-load-out")) return false;
    const current = overlay.querySelector?.(".yt-watch-load-poster") || null;
    if (current) {
      if (current.getAttribute("src") === url) return false;
      current.src = url; // decoded already: paints in the same frame
      return true;
    }
    // No poster in the shell (none known at click): insert the
    // decoded one ahead of the shade, never a blank img.
    const doc = overlay.ownerDocument;
    if (!doc?.createElement) return false;
    const el = doc.createElement("img");
    el.className = "yt-watch-load-poster img-fade loaded";
    el.alt = "";
    el.src = url;
    const shade = overlay.querySelector?.(".yt-watch-load-shade");
    if (shade?.before) shade.before(el);
    else overlay.prepend?.(el);
    return true;
  }).catch(() => false);
}

/**
 * Single loading stage, end to end: the shell's poster + spinner
 * overlay stays over the slot through the in-place fill and the
 * player attach (chrome loads underneath it, invisible), and only
 * crossfades out when a video frame has actually been presented
 * (requestVideoFrameCallback after readyState >= 2). canplay /
 * loadeddata alone are not enough: they fire while play() is
 * still pending and the element still paints black — fading then
 * was the poster -> black + chrome spinner -> video flicker.
 * A short fallback after the ready event covers webviews where
 * rVFC never fires for an occluded/paused element, and a bounded
 * timeout fades it anyway so the poster can never trap the
 * player (error stage, autoplay blocked with no frame).
 * On fade, one synthetic mousemove wakes the chrome so its idle
 * timer starts at the reveal: chrome appears once, with the
 * video, instead of having idled away under the poster.
 */
export function fadeWatchOverlayOnFirstFrame(overlay, video, { timeoutMs = 8000, fallbackMs = 700 } = {}) {
  if (!overlay) return () => {};
  let done = false;
  let ready = !!(video && video.readyState >= 2);
  let rvfcArmed = false;
  const timers = [];
  const fade = () => {
    if (done) return;
    done = true;
    cleanup();
    overlay.classList.add("yt-watch-load-out");
    try {
      const rootEl = overlay.parentElement?.querySelector?.("#player-root");
      rootEl?.dispatchEvent?.(new MouseEvent("mousemove", { bubbles: true }));
    } catch { /* wake is best-effort */ }
    timers.push(setTimeout(() => overlay.remove(), 280));
  };
  const armRvfc = () => {
    if (rvfcArmed || !video || typeof video.requestVideoFrameCallback !== "function") return;
    rvfcArmed = true;
    video.requestVideoFrameCallback(() => {
      rvfcArmed = false;
      if (done) return;
      // A presented frame only counts once the new stream has
      // data; before that rVFC can report the previous video.
      if (ready && video.readyState >= 2) fade();
      else armRvfc();
    });
  };
  const onReady = () => {
    if (done) return;
    ready = true;
    if (video && typeof video.requestVideoFrameCallback === "function") {
      armRvfc();
      timers.push(setTimeout(fade, fallbackMs));
    } else {
      fade();
    }
  };
  const cleanup = () => {
    for (const t of timers) clearTimeout(t);
    if (video?.removeEventListener) {
      for (const ev of ["playing", "canplay", "loadeddata"]) {
        video.removeEventListener(ev, onReady);
      }
    }
  };
  if (video?.addEventListener) {
    for (const ev of ["playing", "canplay", "loadeddata"]) {
      video.addEventListener(ev, onReady);
    }
    timers.push(setTimeout(fade, timeoutMs));
    if (ready) onReady();
  } else {
    timers.push(setTimeout(fade, 0));
  }
  return () => { done = true; cleanup(); };
}

/**
 * Play-intent watchdog for a fresh watch mount (autoplay next
 * included): attachPlayer's tryPlay rides loadedmetadata and
 * chrome plays once after attach, but a play() interrupted by
 * the seek-to-start / a re-source can still land the new video
 * paused at 0:00 behind the poster (audit 2026-12-26: ended ->
 * next sat paused at 0.03 in 1 of 4 live runs). For the first
 * seconds, if the element is paused with data ready and the
 * user has not touched the player, play again. Any pointer or
 * key interaction cancels the watchdog, so a deliberate early
 * pause is never fought. Returns a cancel function.
 */
export function armWatchPlayIntent(video, { windowMs = 6000, isCurrent = () => true } = {}) {
  if (!video?.addEventListener) return () => {};
  let done = false;
  const timers = [];
  const cleanup = () => {
    for (const t of timers) clearTimeout(t);
    video.removeEventListener?.("canplay", retry);
    video.removeEventListener?.("pause", retrySoon);
    if (typeof document !== "undefined") {
      document.removeEventListener?.("pointerdown", cancel, true);
      document.removeEventListener?.("keydown", cancel, true);
    }
  };
  const cancel = () => { if (!done) { done = true; cleanup(); } };
  const retry = () => {
    if (done || !isCurrent()) return;
    if (video.paused && !video.ended && (video.readyState || 0) >= 2) {
      try { video.play()?.catch?.(() => {}); } catch { /* ignore */ }
    }
  };
  const retrySoon = () => { timers.push(setTimeout(retry, 250)); };
  video.addEventListener("canplay", retry);
  video.addEventListener("pause", retrySoon);
  if (typeof document !== "undefined") {
    document.addEventListener?.("pointerdown", cancel, true);
    document.addEventListener?.("keydown", cancel, true);
  }
  timers.push(setTimeout(retry, 1500));
  timers.push(setTimeout(retry, 3500));
  timers.push(setTimeout(cancel, windowMs));
  retry();
  return cancel;
}

/**
 * Fills the loading shell in place when watch data lands: same
 * page/slot/title/meta/channel/up-next-head nodes, text updated
 * only where it changed, reserved placeholders swapped for the
 * real pills, description/comments/up-next filled into their
 * reserved hosts. The old flow replaced root.innerHTML wholesale,
 * which recreated every node (avatar/poster imgs blanked and
 * repainted, channel row grew 40px -> 92px as actions wrapped,
 * description/comments popped in) — the visible flicker.
 * Returns false when there is no shell to fill (same-session
 * re-mount, error shell), leaving the caller to paint fresh.
 */
export function fillWatchShell(root, { videoId, details, related, userQueue, chapters, thumb } = {}) {
  const page = root.querySelector?.(".wp.yt-watch-loading");
  if (!page) return false;
  const d = details || {};
  page.classList.remove("yt-watch-loading");
  page.removeAttribute("aria-busy");
  // Watch never plays the page-enter rise: paintPage would add it
  // after mountWatch resolves, sliding the playing video 18px.
  page.dataset.pageEntered = "1";

  const slot = root.querySelector("#yt-player-slot");
  if (slot && !slot.querySelector("#yt-mini-placeholder")) {
    slot.insertAdjacentHTML("afterbegin",
      `<div class="wp-mini-placeholder" id="yt-mini-placeholder" hidden>` +
      (thumb ? `<div class="wp-mini-poster" style="background-image:url(&quot;${escapeHtml(thumb)}&quot;)"></div>` : "") +
      `<div class="wp-mini-copy"><strong>${escapeHtml(d.title || "")}</strong>` +
      `<span>Playing in the mini player</span>` +
      `<button type="button" class="wp-pill on" id="yt-mini-restore">Back to player</button></div></div>`);
  }
  // Fresher poster only once decoded; the shell poster never blanks.
  const overlay = root.querySelector("#yt-watch-loading");
  if (overlay) upgradePosterWhenDecoded(overlay, posterForMeta(d, videoId));

  const titleEl = root.querySelector(".wp-title");
  if (titleEl && d.title && titleEl.textContent !== d.title) {
    titleEl.textContent = d.title;
    titleEl.removeAttribute("aria-hidden");
    // yt-title-reserve stays: its min-height is the geometry the
    // page already painted with.
  }
  const metaEl = root.querySelector(".wp-meta");
  if (metaEl) {
    const line = watchMetaLine(d);
    if (metaEl.textContent !== line) metaEl.textContent = line;
  }
  const row = root.querySelector(".yt-watch-channel-row");
  if (row) {
    const nameEl = row.querySelector(".yt-channel-name");
    if (nameEl && d.channelName && nameEl.textContent !== d.channelName) {
      nameEl.textContent = d.channelName;
    }
    const textEl = row.querySelector(".yt-channel-text");
    let subsEl = row.querySelector(".yt-channel-subs");
    if (d.subscriberCount && textEl) {
      if (!subsEl) {
        subsEl = root.ownerDocument.createElement("span");
        subsEl.className = "yt-channel-subs";
        textEl.append(subsEl);
      }
      if (subsEl.textContent !== d.subscriberCount) subsEl.textContent = d.subscriberCount;
    }
    const link = row.querySelector(".yt-channel-link");
    if (link && d.channelId) {
      const href = `#/channel/${d.channelId}`;
      if (link.tagName === "A") {
        if (link.getAttribute("href") !== href) link.setAttribute("href", href);
      } else {
        const a = root.ownerDocument.createElement("a");
        a.className = "yt-channel-link";
        a.setAttribute("href", href);
        while (link.firstChild) a.append(link.firstChild);
        link.replaceWith(a);
      }
    }
    // Avatar: decode-swap, never a blank disc. An initial disc is
    // replaced only once the avatar image has decoded.
    const avatar = bestThumbnail(d.channelThumbnails, 110);
    if (avatar) {
      const img = row.querySelector(".yt-avatar img");
      if (img) {
        if (img.getAttribute("src") !== avatar) {
          const probe = new Image();
          probe.src = avatar;
          probe.decode?.()?.then(() => { img.src = avatar; }).catch(() => {});
        }
      } else {
        const disc = row.querySelector(".yt-initial");
        if (disc) {
          const probe = new Image();
          probe.src = avatar;
          probe.decode?.()?.then(() => {
            if (!disc.isConnected) return;
            const span = root.ownerDocument.createElement("span");
            span.className = "yt-avatar yt-avatar-sm";
            const el = root.ownerDocument.createElement("img");
            el.alt = "";
            el.src = avatar;
            span.append(el);
            disc.replaceWith(span);
          }).catch(() => {});
        }
      }
    }
    // Reserved placeholders out, real subscribe + actions in:
    // same geometry, one paint.
    if (!row.querySelector("#yt-like")) {
      row.querySelectorAll(".yt-reserve").forEach((el) => el.remove());
      row.insertAdjacentHTML("beforeend", renderWatchActions(d));
    }
  }
  const descHost = root.querySelector("#yt-description-host");
  if (descHost) {
    const descHtml = renderWatchDescription(d.description);
    descHost.innerHTML = descHtml;
    descHost.classList.toggle("yt-desc-empty", !descHtml);
  }
  const chaptersHost = root.querySelector("#yt-chapters-host");
  if (chaptersHost) {
    chaptersHost.innerHTML = chapters?.length ? renderChapterList(chapters) : "";
  }
  const commentsRoot = root.querySelector("#yt-comments-root");
  if (commentsRoot) commentsRoot.removeAttribute("aria-hidden");
  const queueHost = root.querySelector("#yt-queue-host");
  if (queueHost) {
    const queueHtml = renderQueuePanel(userQueue);
    if (queueHost.innerHTML !== queueHtml) queueHost.innerHTML = queueHtml;
  }
  const upNextHost = root.querySelector("#yt-upnext-host");
  if (upNextHost) {
    upNextHost.innerHTML = related?.length
      ? related.map((v, i) => renderRelatedVideo(v, i)).join("")
      : `<div class="yt-upnext-empty">No related videos came back for this video. Autoplay has nothing to play next.</div>`;
  }
  // Fresh autoplay button: drops the shell's persist-only listener
  // so the full wiring (session state) is the one listener.
  const autoBtn = root.querySelector("#yt-autoplay");
  if (autoBtn) {
    const fresh = autoBtn.cloneNode(true);
    autoBtn.replaceWith(fresh);
  }
  return true;
}

// Monotonic mount generation: a slow mount that finishes after a
// newer navigation must not paint over it or close its session.
let watchMountGeneration = 0;

/**
 * Mounts the watch page for `videoId` into `root`.
 * deps: { youtube, startAt, listId, onTitle(details), onBackdrop(v),
 *         meta/video/cardVideo (known card metadata for the shell),
 *         watchTimeoutMs, openTimeoutMs }
 * Returns { stop({mini}) } — with mini:true the session drops into
 * the mini card instead of stopping (navigate-away rule).
 */
export async function mountWatch(root, videoId, deps = {}) {
  const api = deps.youtube || window.youtube;
  const generation = ++watchMountGeneration;
  const isCurrent = () => generation === watchMountGeneration;
  const sameSession = hasSession() && currentVideoId() === videoId;
  state.videoId = videoId;

  // Paint the shell NOW, before any await: poster + spinner in the
  // slot, known title/channel, skeleton only in the Up next column.
  // The yt_watch call below is the slow part (streams, /next +
  // comments, SponsorBlock, serial client fallbacks); it must fill
  // this shell in, never gate it.
  const meta = collectWatchMeta(videoId, deps);
  // Backdrop + title fire once per mount: a second onBackdrop with
  // the details poster re-crossfades the whole page backdrop and
  // re-samples the tint (fallback colour, then sampled palette)
  // right as the video starts — a page-wide flicker.
  let backdropSent = false;
  let titleSent = "";
  const parkPlayerRoot = (host) => {
    const parkedPlayer = host.querySelector("#player-root");
    if (parkedPlayer && typeof document !== "undefined" && document.body) {
      parkedPlayer.hidden = true;
      document.body.append(parkedPlayer);
    }
  };
  if (!sameSession) {
    // Park the player chrome before replacing the page: on a
    // watch -> watch mount (autoplay next, up-next click) the
    // #player-root still sits in the old slot, and root.innerHTML
    // would detach it — chrome's getElementById lookups (p-menu,
    // p-title, …) then return null and openSession dies with
    // "Cannot set properties of null (setting 'hidden')", leaving
    // the next video on an error card. yt-app's teardown normally
    // parks it via closeSession first; this keeps mountWatch safe
    // on its own (audit 2026-12-26, ended -> next first frame).
    parkPlayerRoot(root);
    root.innerHTML = renderWatchLoadingShell({
      videoId,
      meta,
      autoplay: autoplayPref(),
      queueState: youtubeQueue.getState(),
    });
    const page = root.querySelector(".wp");
    if (page) page.dataset.pageEntered = "1";
    if (meta.title) { titleSent = meta.title; deps.onTitle && deps.onTitle(meta); }
    const poster = posterForMeta(meta, videoId);
    if (poster) {
      backdropSent = true;
      deps.onBackdrop && deps.onBackdrop({ title: meta.title || "", thumbnail: poster });
    }
    wireShellAutoplay(root);
  }
  const stageTimers = []; // single spinner stage, no text timers

  // Playlist order loads in parallel with the watch page, never in
  // series before paint; if it lands after paint it still becomes
  // the session queue (see below).
  let playlistVideos = null;
  const playlistPromise = deps.listId && typeof api.playlist === "function"
    ? promiseWithTimeout(
        Promise.resolve().then(() => api.playlist(deps.listId)),
        15000, "Loading playlist")
        .then((pl) => {
          const videos = pl?.videos || pl?.items || [];
          if (videos.some((v) => v && v.id === videoId)) playlistVideos = videos;
          return playlistVideos;
        })
        .catch(() => null)
    : null;

  let watch;
  try {
    watch = await promiseWithTimeout(
      Promise.resolve().then(() => api.watch(videoId, state.maxHeight, state.sponsorBlock)),
      deps.watchTimeoutMs ?? WATCH_LOAD_TIMEOUT_MS,
      "Loading this video"
    );
  } catch (e) {
    stageTimers.forEach(clearTimeout);
    if (!isCurrent()) return { stop() {} };
    // A timed-out/hung entry must not be re-joined by Retry.
    invalidateWatchEntry(api, videoId);
    const rawMsg = e && e.message ? e.message : String(e);
    const signIn = rawMsg.startsWith("sign_in_required:");
    const msg = signIn ? rawMsg.slice("sign_in_required:".length).trim() : rawMsg;
    parkPlayerRoot(root);
    root.innerHTML = renderWatchErrorShell({
      videoId,
      meta,
      message: msg,
      retryLabel: signIn ? "Sign in with Google" : "Retry",
      autoplay: autoplayPref(),
      queueState: youtubeQueue.getState(),
    });
    const page = root.querySelector(".wp");
    if (page) page.dataset.pageEntered = "1";
    wireShellAutoplay(root);
    root.querySelector("#yt-watch-retry")?.addEventListener("click", async (ev) => {
      ev.currentTarget.disabled = true;
      if (signIn) { try { await api.loginStart(); } catch { /* retry below */ } }
      mountWatch(root, videoId, deps);
    });
    return { stop() {} };
  }
  stageTimers.forEach(clearTimeout);
  if (!isCurrent()) return { stop() {} };
  state.watch = watch;
  // Incognito: no session history entry for this video.
  if (!incognitoNow() && state.watchHistory[state.watchHistory.length - 1] !== videoId) {
    state.watchHistory.push(videoId);
  }
  // Incognito: never resume from a stored position.
  const startAt = incognitoNow() ? 0 : deps.startAt || 0;

  const details = watch.details || {};
  if (details.title && details.title !== titleSent) {
    titleSent = details.title;
    deps.onTitle && deps.onTitle(details);
  }
  const thumb = bestThumbnail(details.thumbnails, 1280);
  if (!backdropSent && thumb) {
    backdropSent = true;
    deps.onBackdrop && deps.onBackdrop({ title: details.title, thumbnail: thumb });
  }
  const related = (Array.isArray(watch.related) ? watch.related : []).filter(
    (v, i, a) => v?.id && v.id !== videoId && a.findIndex((x) => x.id === v.id) === i
  );
  // Next click's shell paints from this (bridge also remembers;
  // direct/mock api paths land here).
  try {
    videoMeta.remember(details);
    for (const v of related) videoMeta.remember(v);
  } catch { /* ignore */ }

  // Queue: playlist order when playing from a playlist (already
  // loading in parallel; used now only if it beat the watch page,
  // otherwise folded into the session when it lands), else
  // [previous history..., current, ...related] so prev/next and
  // auto-next walk the Up next list.
  let queue = playlistVideos;
  // Canonical queue: if this video is queued, it is the current one.
  if (youtubeQueue.list().some((v) => v.id === videoId)) youtubeQueue.setCurrent(videoId);
  const userQueue = youtubeQueue.getState();
  if (!queue) {
    const hist = incognitoNow() ? []
      : state.watchHistory.slice(0, -1).slice(-1).map((id) => ({ id, title: "Previous video" }));
    queue = [
      ...hist.filter((v) => v.id !== videoId),
      ...effectiveQueue({ id: videoId, title: details.title || "" }, userQueue, related),
    ];
  }
  const chapters = normalizeChapters(
    watch.chapters || details.chapters, details.durationSecs || 0);
  // Warm proxy + upstream for the start stream while the page
  // paints and the chrome attaches (no-op if hover prefetch did).
  prewarmStream(api, watch.streams);

  let autoplay = autoplayPref();
  // Fill the shell in place (same nodes, reserved geometry). Only
  // a mount with no shell — same-session re-mount from mini — paints
  // fresh, and then a live frame is never covered by a poster
  // overlay again.
  const filled = fillWatchShell(root, {
    videoId, details, related, userQueue, chapters, thumb,
  });
  if (!filled) {
    let liveFrame = false;
    try { liveFrame = sameSession && playerVideo().readyState >= 2; } catch { /* no player */ }
    root.innerHTML =
      `<div class="wp yt-watch">` +
      `<div class="wp-main">` +
      `<div class="wp-slot" id="yt-player-slot">` +
      `<div class="wp-mini-placeholder" id="yt-mini-placeholder" hidden>` +
      (thumb ? `<div class="wp-mini-poster" style="background-image:url(&quot;${escapeHtml(thumb)}&quot;)"></div>` : "") +
      `<div class="wp-mini-copy"><strong>${escapeHtml(details.title || "")}</strong>` +
      `<span>Playing in the mini player</span>` +
      `<button type="button" class="wp-pill on" id="yt-mini-restore">Back to player</button></div></div>` +
      (liveFrame ? "" : renderWatchLoadOverlay(details, videoId)) +
      `</div>` +
      renderWatchHeader(details) +
      `<div class="yt-desc-host${renderWatchDescription(details.description) ? "" : " yt-desc-empty"}" id="yt-description-host">${renderWatchDescription(details.description)}</div>` +
      `<div id="yt-chapters-host">${chapters.length ? renderChapterList(chapters) : ""}</div>` +
      `<div id="yt-comments-root" class="yt-comments-root"></div>` +
      `</div>` +
      `<aside class="wp-side">` +
      `<div id="yt-queue-host">${renderQueuePanel(userQueue)}</div>` +
      renderUpNextHead(autoplay) +
      `<div id="yt-upnext-host">` +
      (related.length
        ? related.map((v, i) => renderRelatedVideo(v, i)).join("")
        : `<div class="yt-upnext-empty">No related videos came back for this video. Autoplay has nothing to play next.</div>`) +
      `</div></aside></div>`;
    const page = root.querySelector(".wp");
    if (page) page.dataset.pageEntered = "1";
  }
  const slot = root.querySelector("#yt-player-slot");
  const placeholder = root.querySelector("#yt-mini-placeholder");
  const setPlaceholder = (mini) => { if (placeholder) placeholder.hidden = !mini; };
  root.querySelector("#yt-mini-restore")?.addEventListener("click", () => {
    // Re-mounting the same watch route re-slots the live session.
    location.hash = `#/watch/${videoId}`;
    mountWatch(root, videoId, { ...deps, keepPosition: true });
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
    audioTracks: Array.isArray(watch.audioTracks) ? watch.audioTracks : [],
    storyboard: watch.storyboard || watch.storyboardSpec || null,
    chapters,
    heatmap: watch.heatmap || watch.mostReplayed || null,
    queue,
    autoplayNext: autoplay,
    startAt,
    keepPosition: !!deps.keepPosition,
    youtube: api,
    onNavigate: navigate,
    onExpand: (id, opts = {}) => {
      const t = opts.startAt > 0 ? `?t=${Math.floor(opts.startAt)}` : "";
      const target = `#/watch/${id}${t}`;
      // Same hash would not remount (mini over its own watch
      // page): re-mount explicitly at the mini position.
      if (location.hash === target || location.hash === `#/watch/${id}`) {
        mountWatch(root, id, { ...deps, startAt: opts.startAt || 0, keepPosition: true });
      } else {
        location.hash = target;
      }
    },
    onBack: () => history.back(),
    onDownload: () => root.querySelector("#yt-download")?.click(),
    onMiniChange: (mini) => setPlaceholder(mini),
    onEnded: () => saveNow(),
  };
  // Playlist order that lost the race with the watch page still
  // becomes the autoplay queue when it lands.
  if (playlistPromise && !playlistVideos) {
    playlistPromise.then((videos) => {
      if (videos && isCurrent()) session.queue = videos;
    });
  }
  // Actions/comments/queue fill in while the player attaches —
  // none of them wait on stream resolution.
  wireActions(root, { api, details, videoId, streams: session.streams });
  const commentsRoot = root.querySelector("#yt-comments-root");
  if (commentsRoot) {
    mountComments(commentsRoot, watch.commentsContinuation, {
      youtube: api,
      videoId,
      signedIn: state.signedIn,
      account: state.account,
      toast: shellToast,
      commentCount: watch.commentsTitle || "",
      sortContinuations: {
        top: watch.commentsContinuationTop || watch.commentsTopContinuation || null,
        newest: watch.commentsContinuationNewest || watch.commentsNewestContinuation || null,
      },
    });
  }
  wireQueuePanel(root, session, related, videoId, details);

  // Attach the AniFam player chrome. A hang/failure here swaps the
  // slot overlay for an error card with Retry — title, up next and
  // comments stay painted around it.
  let openError = null;
  try {
    await promiseWithTimeout(
      Promise.resolve().then(() => openSession(session, slot)),
      deps.openTimeoutMs ?? WATCH_OPEN_TIMEOUT_MS,
      "Starting the player"
    );
  } catch (e) {
    openError = e;
  }
  if (!isCurrent()) return { stop() {} };
  const loadOverlay = root.querySelector("#yt-watch-loading");
  if (openError) {
    if (loadOverlay) {
      loadOverlay.classList.add("yt-watch-load-failed");
      loadOverlay.removeAttribute("aria-hidden");
      loadOverlay.setAttribute("role", "alert");
      const card =
        `<div class="yt-watch-error-card"><strong>Couldn't start the player</strong>` +
        `<span>${escapeHtml(openError.message || String(openError))}</span>` +
        `<button type="button" class="wp-pill on" id="yt-watch-retry">Retry</button></div>`;
      const center = loadOverlay.querySelector(".yt-watch-load-center");
      if (center) center.outerHTML = card;
      else loadOverlay.insertAdjacentHTML("beforeend", card);
      root.querySelector("#yt-watch-retry")?.addEventListener("click", (ev) => {
        ev.currentTarget.disabled = true;
        invalidateWatchEntry(api, videoId);
        mountWatch(root, videoId, deps);
      });
    }
  } else if (loadOverlay) {
    // Poster + spinner stay until the first frame presents, then
    // crossfade to video + chrome in one step. No black stage.
    fadeWatchOverlayOnFirstFrame(loadOverlay, playerVideo());
  }
  setPlaceholder(false);
  bindMediaSession(details, thumb);
  const cancelPlayIntent = !openError && deps.resumePlay !== false
    ? armWatchPlayIntent(playerVideo(), { isCurrent })
    : () => {};

  const videoEl = playerVideo();
  const positionVideo = {
    id: videoId,
    title: details.title || "",
    channelName: details.channelName || "",
    channelId: details.channelId || "",
    channelThumbnails: Array.isArray(details.channelThumbnails) ? details.channelThumbnails : [],
    durationSecs: details.durationSecs || 0,
    thumb: bestThumbnail(details.thumbnails, 480),
  };
  const saveNow = () => {
    if (incognitoNow()) return; // no resume/history writes in incognito
    if (currentVideoId() !== videoId) return; // session moved on: element time is another video's
    savePosition(positionVideo, videoEl.currentTime || 0);
  };
  const positionTimer = setInterval(saveNow, 5000);
  videoEl.addEventListener("pause", saveNow);

  // Next-video prefetch (research item 8): once the current video
  // is playing stably, warm the autoplay-next watch page in idle
  // time so auto-next is a swap, not a round trip. Hovering an
  // Up next row (150 ms intent) prefetches that row instead.
  // Once per id; a bridge without prefetchWatch is a no-op.
  const prefetched = new Set();
  const prefetchTimers = new Set();
  let prefetchStopped = false;
  const runPrefetch = (id) => prefetchNextVideo(api, id, {
    maxHeight: state.maxHeight,
    sponsorBlock: state.sponsorBlock,
    seen: prefetched,
  });
  const scheduleNextPrefetch = () => {
    const timer = setTimeout(() => {
      prefetchTimers.delete(timer);
      if (prefetchStopped || !autoplay) return;
      const idle = typeof requestIdleCallback === "function"
        ? (fn) => requestIdleCallback(fn, { timeout: 3000 })
        : (fn) => setTimeout(fn, 0);
      idle(() => {
        if (prefetchStopped || !autoplay) return;
        const id = nextPrefetchId(queue, videoId);
        if (id) runPrefetch(id);
      });
    }, 4000);
    prefetchTimers.add(timer);
  };
  const onFirstPlaying = () => scheduleNextPrefetch();
  if (!videoEl.paused && videoEl.readyState >= 3) scheduleNextPrefetch();
  else videoEl.addEventListener("playing", onFirstPlaying, { once: true });
  for (const row of root.querySelectorAll(".wp-rec[data-video-id]")) {
    let hoverTimer = null;
    row.addEventListener("mouseenter", () => {
      hoverTimer = setTimeout(() => {
        prefetchTimers.delete(hoverTimer);
        if (!prefetchStopped) runPrefetch(row.dataset.videoId);
      }, 150);
      prefetchTimers.add(hoverTimer);
    });
    row.addEventListener("mouseleave", () => {
      if (hoverTimer) { clearTimeout(hoverTimer); prefetchTimers.delete(hoverTimer); hoverTimer = null; }
    });
  }

  // Autoplay toggle (persisted; the live session reads it at ended).
  const autoBtn = root.querySelector("#yt-autoplay");
  autoBtn?.addEventListener("click", () => {
    autoplay = !autoplay;
    session.autoplayNext = autoplay;
    autoBtn.classList.toggle("on", autoplay);
    autoBtn.setAttribute("aria-checked", String(autoplay));
    try { localStorage.setItem("yt.autoplay-next", autoplay ? "on" : "off"); } catch { /* ignore */ }
    // Turning autoplay on mid-video earns the same next prefetch.
    if (autoplay && !videoEl.paused) scheduleNextPrefetch();
  });

  // Description expand + timestamp seeks.
  const desc = root.querySelector("#yt-description");
  const descToggle = root.querySelector("#yt-description-toggle");
  if (desc && descToggle) {
    const text = desc.querySelector(".yt-description-text");
    // The toggle follows measured overflow, not character count:
    // a 150-char description in short lines clamps past 3 lines
    // (old <220 rule hid the only way to read the rest), and a
    // 400-char one-liner fits without a toggle.
    const paintDescToggle = () => {
      const open = desc.classList.contains("open");
      const overflowing = text.scrollHeight > text.clientHeight + 1;
      descToggle.hidden = !open && !overflowing;
      descToggle.textContent = open ? "Show less" : "…more";
      descToggle.setAttribute("aria-expanded", String(open));
      desc.classList.toggle("clamped", !open && overflowing);
    };
    requestAnimationFrame(paintDescToggle);
    descToggle.addEventListener("click", () => {
      desc.classList.toggle("open");
      paintDescToggle();
    });
    // youtube.com: clicking the collapsed panel expands it too
    // (links/timestamps keep their own behaviour).
    desc.addEventListener("click", (e) => {
      if (desc.classList.contains("open") || descToggle.hidden) return;
      if (e.target.closest?.("a, button")) return;
      desc.classList.add("open");
      paintDescToggle();
    });
    text.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-seek]");
      if (!btn) return;
      videoEl.currentTime = Number(btn.dataset.seek) || 0;
      videoEl.play().catch(() => {});
      slot.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }

  wireChapters(root, chapters, videoEl);

  return {
    stop(opts = {}) {
      cancelPlayIntent();
      if (root._ytQueueUnsub) { root._ytQueueUnsub(); root._ytQueueUnsub = null; }
      clearInterval(positionTimer);
      prefetchStopped = true;
      for (const timer of prefetchTimers) clearTimeout(timer);
      prefetchTimers.clear();
      videoEl.removeEventListener("playing", onFirstPlaying);
      videoEl.removeEventListener("pause", saveNow);
      saveNow();
      if (opts.mini && hasSession() && currentVideoId() === videoId) enterMini();
      else if (!opts.keepSession) closeSession();
    },
  };
}

/** Like/dislike/subscribe/share/save/download with real toggle state. */
export function wireActions(root, { api, details, videoId, streams = [] }) {
  const likeBtn = root.querySelector("#yt-like");
  const dislikeBtn = root.querySelector("#yt-dislike");
  const subBtn = root.querySelector("#yt-subscribe");
  const saveBtn = root.querySelector("#yt-save");
  let liked = !!details.isLiked, disliked = !!details.isDisliked;
  let subscribed = !!details.isSubscribed, saved = false;
  // null = YouTube did not serve a count; toggling must not
  // invent "1" for a video whose real count is unknown.
  let likeCount = details.likeCount === null || details.likeCount === undefined ||
    !Number.isFinite(Number(details.likeCount)) ? null : Number(details.likeCount);
  const paint = (btn, on, label) => {
    if (!btn) return;
    btn.classList.toggle("on", on);
    btn.setAttribute("aria-pressed", String(!!on));
    const l = btn.querySelector(".wp-pill-label");
    if (l && label) l.textContent = label;
  };
  const paintLikeCount = () => {
    paint(likeBtn, liked);
    const countEl = likeBtn?.querySelector(".yt-like-count");
    if (countEl) {
      countEl.hidden = likeCount === null;
      countEl.textContent = likeCount === null ? "" : formatViews(likeCount);
    }
    if (likeBtn?.dataset) likeBtn.dataset.likeCount = likeCount === null ? "" : String(likeCount);
  };
  // YouTube-style pop: icon scales with a spring, a few glass dots
  // burst out, the count ticks. Pure CSS classes, removed on end.
  const pop = (btn) => {
    if (!btn) return;
    btn.classList.remove("yt-pop");
    void btn.offsetWidth; // restart the animation on rapid clicks
    btn.classList.add("yt-pop");
    const burst = document.createElement("span");
    burst.className = "yt-burst";
    burst.setAttribute("aria-hidden", "true");
    for (let i = 0; i < 6; i++) {
      const dot = document.createElement("i");
      dot.style.setProperty("--a", `${i * 60}deg`);
      burst.appendChild(dot);
    }
    btn.appendChild(burst);
    setTimeout(() => { btn.classList.remove("yt-pop"); burst.remove(); }, 650);
  };
  const setLikeState = (nextLiked, nextDisliked) => {
    if (likeCount !== null && nextLiked && !liked) likeCount += 1;
    if (likeCount !== null && !nextLiked && liked && likeCount > 0) likeCount -= 1;
    liked = nextLiked;
    disliked = nextDisliked;
    paintLikeCount();
    paint(dislikeBtn, disliked);
  };
  likeBtn?.addEventListener("click", async () => {
    const prev = { liked, disliked };
    setLikeState(!liked, false);
    if (liked) pop(likeBtn);
    try {
      await api.action({ kind: liked ? "like" : "removeLike", videoId });
    } catch {
      setLikeState(prev.liked, prev.disliked);
      shellToast("Sign in to like videos");
    }
  });
  dislikeBtn?.addEventListener("click", async () => {
    const prev = { liked, disliked };
    // Backend has dislike + removeLike; removing a dislike is the
    // same removelike endpoint in InnerTube. YouTube serves no
    // dislike count, so the pill keeps its label.
    setLikeState(false, !disliked);
    if (disliked) pop(dislikeBtn);
    try {
      await api.action({ kind: disliked ? "dislike" : "removeLike", videoId });
    } catch {
      setLikeState(prev.liked, prev.disliked);
      shellToast("Sign in to dislike videos");
    }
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
  saveBtn?.addEventListener("click", () => {
    if (root.querySelector(".yt-save-picker")) {
      root.querySelector(".yt-save-picker").remove();
      return;
    }
    openSavePicker(root, saveBtn, {
      api,
      videoId,
      onSaved: (anySaved) => {
        saved = anySaved;
        paint(saveBtn, saved, saved ? "Saved" : "Save");
      },
    });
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

/** Queue panel wiring: reorder/remove/clear/repeat/shuffle, and
 *  keeping the live session queue in step with window.youtubeQueue. */
function wireQueuePanel(root, session, related, videoId, details) {
  const host = root.querySelector("#yt-queue-host");
  if (!host) return;
  const repaint = () => {
    const q = youtubeQueue.getState();
    host.innerHTML = renderQueuePanel(q);
    // Autoplay walks the session queue: refold it in place so a
    // queue edit mid-video changes what plays next.
    session.queue = effectiveQueue(
      { id: videoId, title: details.title || "" }, q, related);
  };
  if (root._ytQueueUnsub) root._ytQueueUnsub();
  root._ytQueueUnsub = youtubeQueue.subscribe(repaint);
  host.addEventListener("click", (e) => {
    if (e.target.closest?.("#yt-queue-shuffle")) { youtubeQueue.toggleShuffle(); return; }
    if (e.target.closest?.("#yt-queue-repeat")) { youtubeQueue.cycleRepeat(); return; }
    if (e.target.closest?.("#yt-queue-clear")) { youtubeQueue.clear(); return; }
    const row = e.target.closest?.(".yt-queue-row");
    if (!row) return;
    const index = Number(row.dataset.queueIndex);
    if (e.target.closest?.("[data-queue-remove]")) {
      e.preventDefault();
      youtubeQueue.remove(index);
      return;
    }
    const moveBtn = e.target.closest?.("[data-queue-move]");
    if (moveBtn && !moveBtn.disabled) {
      e.preventDefault();
      youtubeQueue.move(index, index + Number(moveBtn.dataset.queueMove));
    }
  });
}

/** Chapter list: click seeks; the playing chapter stays marked. */
function wireChapters(root, chapters, videoEl) {
  const host = root.querySelector("#yt-chapters-host");
  if (!host || !chapters.length) return;
  host.addEventListener("click", (e) => {
    const row = e.target.closest?.("[data-chapter-start]");
    if (!row) return;
    videoEl.currentTime = Number(row.dataset.chapterStart) + 0.01;
    videoEl.play().catch(() => {});
    root.querySelector("#yt-player-slot")?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  });
  let activeStart = null;
  if (videoEl._ytChapterHandler) videoEl.removeEventListener("timeupdate", videoEl._ytChapterHandler);
  videoEl._ytChapterHandler = () => {
    const active = chapterAt(chapters, videoEl.currentTime || 0);
    const start = active ? active.start : null;
    if (start === activeStart) return;
    activeStart = start;
    host.querySelectorAll(".yt-chapter-row").forEach((row) => {
      row.classList.toggle("on", Number(row.dataset.chapterStart) === start);
    });
  };
  videoEl.addEventListener("timeupdate", videoEl._ytChapterHandler);
}

/* ---------------- save-to-playlist picker wiring ---------------- */

async function fetchPlaylists(api, videoId) {
  // Backend playlist-list command is landing; try its likely names,
  // then the library page that already carries playlists.
  for (const name of ["playlists", "playlistList", "listPlaylists", "savePlaylists"]) {
    if (typeof api[name] === "function") {
      return { playlists: normalizePlaylists(await api[name](videoId), videoId), note: "" };
    }
  }
  if (typeof api.library === "function") {
    const lib = await api.library();
    const lists = normalizePlaylists(lib, videoId);
    if (lists.length > 1) return { playlists: lists, note: "" };
    return { playlists: lists, note: "No playlists came back yet. Watch later still works." };
  }
  return {
    playlists: normalizePlaylists([], videoId),
    note: "Playlists are not available from the backend yet. Watch later still works.",
  };
}

async function setPlaylistMembership(api, playlist, videoId, add) {
  if (playlist.id === "WL") {
    return api.action({ kind: add ? "addToWatchLater" : "removeFromWatchLater", videoId });
  }
  if (add && typeof api.addToPlaylist === "function") return api.addToPlaylist(videoId, playlist.id);
  if (!add && typeof api.removeFromPlaylist === "function") return api.removeFromPlaylist(videoId, playlist.id);
  return api.action({
    kind: add ? "addToPlaylist" : "removeFromPlaylist",
    videoId,
    playlistId: playlist.id,
  });
}

async function createPlaylistVia(api, name, videoId) {
  if (typeof api.createPlaylist === "function") return api.createPlaylist(name, videoId);
  if (typeof api.playlistCreate === "function") return api.playlistCreate(name, videoId);
  if (typeof api.action === "function") {
    return api.action({ kind: "createPlaylist", title: name, name, videoId });
  }
  throw new Error("Creating playlists is not available in this build yet");
}

/** Opens the picker anchored under the Save pill. */
function openSavePicker(root, saveBtn, { api, videoId, onSaved }) {
  root.querySelector(".yt-save-picker")?.remove();
  const picker = document.createElement("div");
  picker.className = "yt-save-picker";
  picker.setAttribute("role", "dialog");
  picker.setAttribute("aria-label", "Save to playlist");
  picker.innerHTML = `<div class="yt-save-note">Loading playlists…</div>`;
  saveBtn.parentElement.appendChild(picker);
  const close = () => {
    picker.remove();
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
  };
  const onOutside = (e) => {
    if (!picker.contains(e.target) && e.target !== saveBtn && !saveBtn.contains(e.target)) close();
  };
  const onKey = (e) => { if (e.code === "Escape") { e.preventDefault(); close(); } };
  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onKey, true);

  let playlists = normalizePlaylists([], videoId);
  const paint = (note = "") => {
    picker.innerHTML = renderSavePicker(playlists, { note });
    picker.querySelector(".yt-save-close")?.addEventListener("click", close);
    picker.querySelectorAll(".yt-save-row").forEach((row) => {
      row.addEventListener("click", async () => {
        const playlist = playlists.find((p) => p.id === row.dataset.playlistId);
        if (!playlist || row.disabled) return;
        row.disabled = true;
        try {
          await setPlaylistMembership(api, playlist, videoId, !playlist.contains);
          playlist.contains = !playlist.contains;
          shellToast(playlist.contains
            ? `Saved to ${playlist.title}`
            : `Removed from ${playlist.title}`);
          if (onSaved) onSaved(playlists.some((p) => p.contains));
          paint();
        } catch (e) {
          row.disabled = false;
          shellToast(`Could not update ${playlist.title}: ${e && e.message ? e.message : "sign in first"}`);
        }
      });
    });
    const createBtn = picker.querySelector(".yt-save-create-btn");
    const nameInput = picker.querySelector(".yt-save-new-name");
    const create = async () => {
      const name = nameInput.value.trim();
      if (!name) { nameInput.focus(); return; }
      createBtn.disabled = true;
      createBtn.textContent = "Creating…";
      try {
        const result = await createPlaylistVia(api, name, videoId);
        const created = normalizePlaylists(
          [result && typeof result === "object" ? result : { id: result, title: name }], videoId
        ).find((p) => p.id !== "WL");
        if (created) {
          // A create that did not also add the video: add it now,
          // unless the backend already reports it contained.
          if (!created.contains) {
            try {
              await setPlaylistMembership(api, created, videoId, true);
              created.contains = true;
            } catch { /* listed unchecked; user can tap it */ }
          }
          playlists = [...playlists, created];
          shellToast(`Created playlist "${created.title}"`);
          if (onSaved) onSaved(playlists.some((p) => p.contains));
        } else {
          shellToast(`Created playlist "${name}"`);
        }
        paint();
      } catch (e) {
        createBtn.disabled = false;
        createBtn.textContent = "Create";
        shellToast(`Could not create playlist: ${e && e.message ? e.message : String(e)}`);
      }
    };
    createBtn?.addEventListener("click", create);
    nameInput?.addEventListener("keydown", (e) => {
      if (e.code === "Enter") { e.preventDefault(); create(); }
      e.stopPropagation(); // player keys must not fire while typing
    });
  };
  paint();
  fetchPlaylists(api, videoId)
    .then(({ playlists: fetched, note }) => {
      if (!picker.isConnected) return;
      // Keep any membership toggled while the list was loading.
      for (const p of fetched) {
        const local = playlists.find((x) => x.id === p.id);
        if (local && local.contains) p.contains = true;
      }
      playlists = fetched;
      paint(note);
    })
    .catch((e) => {
      if (!picker.isConnected) return;
      paint(`Playlists could not be loaded (${e && e.message ? e.message : "error"}). Watch later still works.`);
    });
  return picker;
}
