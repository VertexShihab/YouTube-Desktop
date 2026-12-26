// Shorts player: the youtube.com vertical snap feed.
//
// Sidebar Shorts and any Short card open this directly — portrait
// stage centred, right rail (like / dislike / comments / save /
// share with counts), channel + Subscribe + title at the bottom,
// suggested-search chip, mute, progress. Wheel / scroll / arrow
// keys snap one Short at a time; the sequence continuation loads
// more without limit (backend `yt_shorts_feed`, reel sequence).
// The current Short loops, the next is prefetched and attached
// muted, offscreen Shorts pause.
//
// Open path (fix4): the first paint is the real player geometry —
// stage, rail, bottom overlay and nav at their final boxes — with
// the clicked card's own thumbnail as poster (captured on
// pointerdown/click, already in the browser cache), or the cached
// feed's first poster. Feed, watch payload and overlay detail then
// resolve in parallel and merge into that same DOM in place: no
// skeleton-to-loaded move, no poster swap, no black stage. At idle
// (module warm) and on sidebar hover/press the seedless reel feed,
// its first posters and the first stream are prefetched, so a
// sidebar open usually paints a poster and plays from cache. The
// feed, resolved streams, crop results and like/save state live in
// a session cache: reopening Shorts resumes the same Short with no
// feed/watch reload while the cache is fresh. Across app launches
// the seedless feed is rotated once (see launch rotation below):
// the feed order YouTube serves is near-deterministic, so always
// starting at index 0 showed the same first reel every launch.
//
// Baked letterbox bands (blurred red/black bars inside a 9:16
// frame) are detected from the poster, not the video: i.ytimg.com
// serves Access-Control-Allow-Origin:*, so a crossOrigin poster
// canvas is readable where a direct googlevideo frame taints. The
// crop is a CSS transform scale (with origin for asymmetric
// bands) applied to poster and video alike, so the crossfade
// keeps one box. Loopback-proxy video URLs also get
// crossOrigin="anonymous" (the proxy sends ACAO:*), which makes
// the video-frame check a working second path; direct URLs never
// get it, since googlevideo has no CORS and would refuse to load.
//
// Playback is this module's own lightweight path (the watch player
// is a separate module): watch payload for streams/details, the
// loopback proxy first with a direct-URL fallback, dash_pair audio
// on a synced <audio>. Overlay detail (handle, counts, subscribe
// state, search chip, comments token) merges in from
// `yt_shorts_item` when YouTube serves it; nothing is invented when
// it does not — counts stay blank, Subscribe stays an action.
//
// Audio is single-source app-wide (yt-chrome's claimAudio): opening
// Shorts pauses the watch/mini/PiP session, a Short starting pauses
// it again, and the mini resuming pauses the Short. Hover previews
// are muted and never claim. Prefetch never claims audio.

import { escapeHtml, bestThumbnail, formatViews, isIncognito } from "./yt-state.js";
import { icon } from "./icons.js";
import { toast, confirmModal, emptyState, errorState, wireStateActions, initialDisc } from "./yt-shell.js";
import { mountComments } from "./yt-comments.js";
import { claimAudio, pauseSessionAudio, AUDIO_OWNER_EVENT } from "./yt-chrome.js";

/* ------------------------------ pure ------------------------------ */

/** Normalises a feed/detail item to the slide shape. */
export function normalizeShort(raw) {
  const r = raw || {};
  return {
    id: String(r.id || r.videoId || ""),
    title: r.title || "",
    channelId: r.channelId || "",
    channelName: r.channelName || "",
    channelHandle: r.channelHandle || r.handle || "",
    thumbnails: Array.isArray(r.thumbnails) ? r.thumbnails : [],
    channelThumbnails: Array.isArray(r.channelThumbnails) ? r.channelThumbnails : [],
    viewCount: r.viewCount ?? null,
    likeCount: r.likeCount ?? "",
    commentCount: r.commentCount ?? "",
    subscribed: typeof r.subscribed === "boolean" ? r.subscribed : null,
    searchQuery: r.searchQuery || "",
    commentsContinuation: r.commentsContinuation || null,
    cropScale: Number(r.cropScale) > 1 ? Number(r.cropScale) : 1,
    cropOriginY: Number.isFinite(Number(r.cropOriginY)) && r.cropOriginY != null ? Number(r.cropOriginY) : 50,
  };
}

/** Merges overlay detail + watch payload over a feed item. Later
 *  sources only fill/refresh fields they actually carry. */
export function mergeShortDetail(item, detail, watch) {
  const out = { ...normalizeShort(item) };
  const d = detail ? normalizeShort(detail) : null;
  if (d) {
    for (const key of ["title", "channelId", "channelName", "channelHandle", "likeCount", "commentCount", "searchQuery", "commentsContinuation"]) {
      if (d[key]) out[key] = d[key];
    }
    if (d.thumbnails.length) out.thumbnails = d.thumbnails;
    if (d.channelThumbnails.length) out.channelThumbnails = d.channelThumbnails;
    if (d.viewCount != null) out.viewCount = d.viewCount;
    if (d.subscribed !== null) out.subscribed = d.subscribed;
    if (d.cropScale > 1) { out.cropScale = d.cropScale; out.cropOriginY = d.cropOriginY; }
  }
  const details = watch?.details;
  if (details) {
    if (details.title) out.title = details.title;
    if (details.channelId) out.channelId = details.channelId;
    if (details.channelName) out.channelName = details.channelName;
    if (Array.isArray(details.channelThumbnails) && details.channelThumbnails.length) {
      out.channelThumbnails = details.channelThumbnails;
    }
    if (Array.isArray(details.thumbnails) && details.thumbnails.length && !out.thumbnails.length) {
      out.thumbnails = details.thumbnails;
    }
    if (details.viewCount) out.viewCount = details.viewCount;
    if (details.likeCount != null && !out.likeCount) out.likeCount = details.likeCount;
  }
  if (watch?.commentsContinuation && !out.commentsContinuation) {
    out.commentsContinuation = watch.commentsContinuation;
  }
  return out;
}

/** Count label like youtube.com's rail: 1,086 stays grouped,
 *  342000 becomes 342K, served text passes through. */
export function formatCountLabel(value) {
  if (value === null || value === undefined || value === "") return "";
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return value.trim();
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  // Rail counts stay grouped under 10K (youtube.com), independent
  // of formatViews' compact card format.
  if (n < 10000) return Math.floor(n).toLocaleString("en-US");
  const units = [[1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (const [base, suffix] of units) {
    if (n >= base) {
      const scaled = n / base;
      const text = scaled >= 100 ? String(Math.round(scaled)) : scaled.toFixed(1).replace(/\.0$/, "");
      return text + suffix;
    }
  }
  return formatViews(n);
}

/** The suggested-search chip: YouTube's served query when there is
 *  one, else a plain title search (labelled the same, it is a
 *  search either way). Empty when there is nothing to search. */
export function searchChipFor(item) {
  const served = String(item?.searchQuery || "").trim();
  if (served) return { query: served, label: `Search "${served}"`, served: true };
  const title = String(item?.title || "")
    .replace(/#\S+/g, " ")
    .replace(/["“”]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) return null;
  const query = title.split(" ").slice(0, 7).join(" ");
  return { query, label: `Search "${query}"`, served: false };
}

/** Best Short stream: portrait heights, target 1280 (720p), never
 *  above it when a lower rendition exists; progressive wins ties
 *  (one file loops cleanly), dash_pair next, HLS last. */
export function pickShortStream(streams, targetHeight = 1280) {
  const list = (Array.isArray(streams) ? streams : []).filter((s) => s && s.url);
  if (!list.length) return null;
  const rank = (s) => (s.kind === "progressive" ? 0 : s.kind === "dash_pair" ? 1 : 2);
  const nonHls = list.filter((s) => s.kind !== "hls");
  const pool = nonHls.length ? nonHls : list;
  const under = pool.filter((s) => (s.height || 0) <= targetHeight);
  const candidates = under.length ? under : pool;
  return candidates.reduce((best, s) => {
    if (!best) return s;
    const h = s.height || 0;
    const bh = best.height || 0;
    if (h !== bh) return under.length ? (h > bh ? s : best) : h < bh ? s : best;
    return rank(s) < rank(best) ? s : best;
  }, null);
}

/** Appends incoming items, dropping ids already in the feed.
 *  Returns the items actually added. */
export function dedupeAppend(existing, incoming) {
  const seen = new Set((existing || []).map((x) => x.id));
  const added = [];
  for (const raw of incoming || []) {
    const item = normalizeShort(raw);
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    added.push(item);
  }
  return added;
}

/* ------------------------- launch rotation ------------------------ */
/* A fresh app launch must not open Shorts on the same first reel
 * as the last launch. The seedless reel feed comes back in a
 * near-identical order every time and the player always started
 * at index 0, so the first reel never changed. Fix: rotate the
 * whole seedless feed by a random offset inside its head (first
 * SHORTS_ROTATE_WINDOW items, so the opener stays a top-ranked
 * Short) exactly once per launch, remembering the recent first
 * ids in localStorage so consecutive launches never repeat — and
 * with a head wider than the memory, the last several launches
 * all open differently. Rotating the whole list also means the
 * next-scroll sequence is not last session's sequence replayed.
 * Same-session reopens never re-rotate: they resume the session
 * cache at the active Short. A seeded open (clicked card) is
 * never rotated — that Short leads because the user picked it. */

export const SHORTS_LAUNCH_KEY = "yt.shorts-launch.v1";
export const SHORTS_ROTATE_WINDOW = 12;
const SHORTS_LAUNCH_MEMORY = 6;

export function normalizeShortsLaunchState(raw) {
  const recent = (Array.isArray(raw?.recentFirstIds) ? raw.recentFirstIds : [])
    .map((id) => String(id || ""))
    .filter(Boolean)
    .filter((id, i, all) => all.indexOf(id) === i)
    .slice(0, SHORTS_LAUNCH_MEMORY);
  const lastFirstId = String(raw?.lastFirstId || "");
  if (lastFirstId && !recent.includes(lastFirstId)) recent.unshift(lastFirstId);
  return {
    count: Math.max(0, Math.floor(Number(raw?.count) || 0)),
    recentFirstIds: recent.slice(0, SHORTS_LAUNCH_MEMORY),
    lastFirstId: recent[0] || "",
  };
}

/** Rotates `items` for a fresh launch. `launchState` is the
 *  persisted state from previous launches, or null when there is
 *  no memory to consult (incognito). With empty memory (first
 *  launch with this fix, or incognito) the offset is still
 *  non-zero: index 0 is the reel every previous launch opened
 *  on, so keeping it once more would repeat the complaint.
 *  Pure: returns {items, offset, firstId, state} with the state
 *  to persist. Item objects are preserved, only order changes. */
export function rotateShortsForLaunch(items, launchState, random = Math.random) {
  const list = Array.isArray(items) ? items.slice() : [];
  const state = normalizeShortsLaunchState(launchState);
  if (!list.length) return { items: list, offset: 0, firstId: "", state };
  const windowSize = Math.min(list.length, SHORTS_ROTATE_WINDOW);
  const recent = new Set(state.recentFirstIds);
  let offset = 0;
  if (list.length > 1) {
    let candidates = [];
    for (let i = 0; i < windowSize; i++) {
      if (recent.has(list[i]?.id)) continue;
      if (!recent.size && i === 0) continue; // no memory: skip the stale head
      candidates.push(i);
    }
    if (!candidates.length) {
      // Head is all recent firsts (tiny feed): at least never
      // repeat the immediately previous opener.
      for (let i = 0; i < windowSize; i++) {
        if (list[i]?.id !== state.lastFirstId) candidates.push(i);
      }
    }
    if (!candidates.length) candidates = [0];
    const roll = Math.min(0.999999, Math.max(0, Number(random()) || 0));
    offset = candidates[Math.floor(roll * candidates.length)];
  }
  const rotated = offset ? [...list.slice(offset), ...list.slice(0, offset)] : list;
  const firstId = rotated[0]?.id || "";
  return {
    items: rotated,
    offset,
    firstId,
    state: {
      count: state.count + 1,
      recentFirstIds: [firstId, ...state.recentFirstIds.filter((id) => id !== firstId)]
        .filter(Boolean)
        .slice(0, SHORTS_LAUNCH_MEMORY),
      lastFirstId: firstId,
    },
  };
}

function launchStore(store) {
  if (store) return store;
  try { return globalThis.localStorage || null; } catch { return null; }
}
export function readShortsLaunchState(store) {
  try {
    const raw = launchStore(store)?.getItem(SHORTS_LAUNCH_KEY);
    return normalizeShortsLaunchState(raw ? JSON.parse(raw) : null);
  } catch {
    return normalizeShortsLaunchState(null);
  }
}
export function writeShortsLaunchState(state, store) {
  try {
    launchStore(store)?.setItem(SHORTS_LAUNCH_KEY, JSON.stringify(normalizeShortsLaunchState(state)));
    return true;
  } catch {
    return false;
  }
}

/** Once-per-launch rotation gate. The module holds one instance
 *  for the app session; the first seedless feed of the launch is
 *  rotated + recorded, every later call (stale refresh, reopen)
 *  returns its input untouched so the session position is kept.
 *  Incognito rotates from no memory and persists nothing. */
export function createShortsLaunchRotation({ store = null, random = Math.random, incognito = isIncognito } = {}) {
  let consumed = false;
  let lastResult = null;
  return {
    get consumed() { return consumed; },
    get lastResult() { return lastResult; },
    /** Mark the launch's opener as already decided (a feed was
     *  opened this session before any seedless fetch landed). */
    consume() { consumed = true; },
    rotate(items) {
      if (consumed || !Array.isArray(items) || !items.length) return items;
      consumed = true;
      const priv = (() => { try { return !!incognito(); } catch { return false; } })();
      lastResult = rotateShortsForLaunch(
        items,
        priv ? null : readShortsLaunchState(store),
        random
      );
      if (!priv) writeShortsLaunchState(lastResult.state, store);
      return lastResult.items;
    },
  };
}

/** Keyboard navigation: the index a key moves to, or null. */
export function indexForKey(key, current, count) {
  if (!count) return null;
  if (key === "ArrowDown" || key === "PageDown" || key === "j") return Math.min(current + 1, count - 1);
  if (key === "ArrowUp" || key === "PageUp" || key === "k") return Math.max(current - 1, 0);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

/** True for loopback media-proxy URLs (127.0.0.1:<port>/media|/hls).
 *  Only these may carry crossOrigin="anonymous": the proxy sends
 *  ACAO:*, direct googlevideo does not and would refuse to load. */
export function isProxyMediaUrl(url) {
  try {
    const u = new URL(String(url || ""));
    return (u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "::1")
      && (u.pathname.startsWith("/media") || u.pathname.startsWith("/hls"));
  } catch {
    return false;
  }
}

/* ----------------------------- render ----------------------------- */

/** Poster candidates, best first: a real portrait backend thumb,
 *  else the derived portrait ytimg chain (sardefault on recent
 *  Shorts, oardefault on older — each 404s when the other exists),
 *  then landscape. A landscape backend thumb must not win over
 *  the portrait chain: cover-cropping it was the blurred-bars /
 *  black-stage look, and a 404 placeholder left the stage black
 *  for seconds because only oardefault had a fallback. */
export function posterCandidates(item) {
  const it = normalizeShort(item);
  const out = [];
  const push = (u) => { if (u && !out.includes(u)) out.push(u); };
  const portrait = (it.thumbnails || [])
    .filter((t) => t?.url && (t.height || 0) > (t.width || 0))
    .sort((a, b) => (b.height || 0) - (a.height || 0));
  for (const t of portrait) push(t.url);
  if (/^[\w-]{1,20}$/.test(it.id)) {
    for (const name of ["sardefault", "oardefault", "hq720", "hqdefault"]) {
      push(`https://i.ytimg.com/vi/${it.id}/${name}.jpg`);
    }
  }
  push(bestThumbnail(it.thumbnails, 720));
  return out;
}

export function posterUrl(item) {
  return posterCandidates(item)[0] || "";
}

/** Baked letterbox bands (blurred red/black bars inside a 9:16
 *  frame): given per-row stats top-to-bottom, find the low-detail
 *  band at each edge. Rows are {variance, gradient, r, g, b} mean
 *  colour, or plain variance numbers. A band row has low detail
 *  (blur kills horizontal gradient first) and is saturated, dark,
 *  or near-flat — a smooth sky row alone does not qualify.
 *  Returns {scale, originY, topFrac, bottomFrac}: the CSS
 *  transform that crops both bands, originY (%) shifted for
 *  asymmetric bands so the kept region maps onto the stage.
 *  scale is 1 when there are no bands. Pure. */
export function cropFromRows(rowsInput) {
  const rows = (Array.isArray(rowsInput) ? rowsInput : []).map((row) => {
    if (row && typeof row === "object") {
      const variance = Number(row.variance) || 0;
      const gradient = Number(row.gradient) || 0;
      const r = Number(row.r) || 0, g = Number(row.g) || 0, b = Number(row.b) || 0;
      return { detail: gradient + Math.sqrt(variance) * 0.15, r, g, b, hasColour: row.r != null };
    }
    return { detail: Math.sqrt(Number(row) || 0) * 0.15, r: 0, g: 0, b: 0, hasColour: false };
  });
  const none = { scale: 1, originY: 50, topFrac: 0, bottomFrac: 0 };
  if (rows.length < 16) return none;
  const mid = rows.slice(Math.floor(rows.length * 0.35), Math.ceil(rows.length * 0.65))
    .map((r) => r.detail).sort((a, b) => a - b);
  const midDetail = mid[Math.floor(mid.length / 2)] || 0;
  if (!(midDetail > 0)) return none;
  const isBand = (row) => {
    // 0.30 of mid detail: blur transition rows at the band edge
    // carry some detail but far less than real content rows.
    if (row.detail >= midDetail * 0.30) return false;
    if (!row.hasColour) return true;
    const max = Math.max(row.r, row.g, row.b);
    const min = Math.min(row.r, row.g, row.b);
    const mean = (row.r + row.g + row.b) / 3;
    // Strongly saturated (red/blurred-scene bars), dark (black
    // bars) or near-flat. A blue sky row is none of these.
    return (max - min > 64 && max > min * 1.7) || mean < 44 || row.detail < midDetail * 0.085;
  };
  let top = 0;
  while (top < rows.length * 0.34 && isBand(rows[top])) top++;
  let bottom = 0;
  while (bottom < rows.length * 0.34 && isBand(rows[rows.length - 1 - bottom])) bottom++;
  let topFrac = top / rows.length;
  let bottomFrac = bottom / rows.length;
  if (topFrac < 0.055 && bottomFrac < 0.055) return none;
  if (topFrac + bottomFrac < 0.085) return none;
  // Safety margin: the transition row at each band edge is mixed
  // content/bar; crop a touch past it so no red line survives.
  if (topFrac >= 0.055) topFrac += 0.008;
  if (bottomFrac >= 0.055) bottomFrac += 0.008;
  const keep = 1 - topFrac - bottomFrac;
  if (keep < 0.5) return none;
  const scale = Math.min(1.85, 1 / keep);
  // Transform about origin o maps kept [topFrac, 1-bottomFrac] to
  // [0, 1] when o = topFrac*scale/(scale-1); symmetric bands -> 50%.
  const originY = scale > 1.001
    ? Math.max(0, Math.min(100, (topFrac * scale) / (scale - 1) * 100))
    : 50;
  return { scale, originY, topFrac, bottomFrac };
}

/** Scale-only wrapper kept for older callers/tests. */
export function cropScaleFromRowVariance(variances) {
  return cropFromRows(variances).scale;
}

export function avatarHtml(item, cls = "yt-short-ava") {
  const url = bestThumbnail(item.channelThumbnails, 88);
  if (url) return `<img class="${cls}" src="${escapeHtml(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`;
  const name = String(item.channelName || item.channelHandle || "").replace(/^@/, "").trim();
  return initialDisc(name || "YouTube", `${cls} yt-initial`);
}

function railButton(action, iconName, label, count = "") {
  return (
    `<div class="yt-short-rail-item">` +
    `<button type="button" class="yt-short-rail-btn" data-short-action="${action}" aria-label="${escapeHtml(label)}" title="${escapeHtml(label)}">${icon(iconName, 22)}</button>` +
    `<span class="yt-short-rail-count" data-count="${action}">${escapeHtml(count)}</span></div>`
  );
}

/** One snap slide. Metadata nodes carry data hooks so the mount can
 *  fill title/channel/counts in place without touching the video.
 *  An id-less item is the seedless skeleton: same geometry, shimmer
 *  stage and placeholder bars, replaced in place when the feed
 *  lands. A known crop rides as inline CSS vars from first paint. */
export function renderShortSlide(item, { active = false, eager = active } = {}) {
  const it = normalizeShort(item);
  const chip = searchChipFor(it);
  const handle = it.channelHandle || it.channelName || "";
  const poster = posterUrl(it);
  const cropStyle = it.cropScale > 1.02
    ? ` style="--short-crop:${it.cropScale.toFixed(4)};--short-crop-origin:${it.cropOriginY.toFixed(1)}%"`
    : "";
  return (
    `<section class="yt-short-slide loading${active ? " active" : ""}${it.id ? "" : " is-skeleton"}${poster ? "" : " no-poster"}" data-short-id="${escapeHtml(it.id)}" aria-label="${escapeHtml(it.title || "Short")}"${cropStyle}>` +
    `<div class="yt-short-stage">` +
    (poster
      ? `<img class="yt-short-poster" src="${escapeHtml(poster)}" data-poster-chain="${escapeHtml(posterCandidates(it).slice(1).join("|"))}" alt="" referrerpolicy="no-referrer" decoding="${active ? "sync" : "async"}" loading="${eager ? "eager" : "lazy"}"${eager ? ' fetchpriority="high"' : ""} />`
      : "") +
    `<video class="yt-short-video" playsinline loop preload="none" ${poster ? `poster="${escapeHtml(poster)}"` : ""}></video>` +
    `<div class="yt-short-spinner" role="status" aria-label="Loading Short"></div>` +
    `<audio class="yt-short-audio" loop preload="none"></audio>` +
    `<button type="button" class="yt-short-mute" data-short-action="mute" aria-label="Mute or unmute" title="Mute (M)">${icon("volume", 20)}</button>` +
    `<div class="yt-short-flash" aria-hidden="true"></div>` +
    `<div class="yt-short-status" hidden></div>` +
    `<div class="yt-short-bottom">` +
    // Chip slot is always in the layout (global [hidden] is
    // display:none !important, so an empty chip uses a class).
    `<button type="button" class="yt-short-chip${chip ? "" : " chip-empty"}" data-short-action="search" data-query="${escapeHtml(chip?.query || "")}"${chip ? "" : ' aria-hidden="true" tabindex="-1"'}>${icon("search", 15)}<span>${escapeHtml(chip?.label || "")}</span></button>` +
    `<div class="yt-short-channel">` +
    `<a class="yt-short-channel-link" data-short-channel href="${it.channelId ? `#/channel/${escapeHtml(it.channelId)}` : "#/shorts"}">` +
    `<span data-short-avatar>${avatarHtml(it)}</span>` +
    `<span class="yt-short-handle" data-short-handle>${escapeHtml(handle)}</span></a>` +
    `<button type="button" class="yt-short-subscribe${it.subscribed ? " subscribed" : ""}" data-short-action="subscribe">${it.subscribed ? "Subscribed" : "Subscribe"}</button>` +
    `</div>` +
    `<div class="yt-short-title" data-short-title>${escapeHtml(it.title)}</div>` +
    `</div>` +
    `<div class="yt-short-progress" data-short-progress role="slider" aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>` +
    `</div>` +
    `<div class="yt-short-rail">` +
    railButton("like", "thumbUp", "Like", formatCountLabel(it.likeCount)) +
    railButton("dislike", "thumbDown", "Dislike") +
    railButton("comments", "comment", "Comments", formatCountLabel(it.commentCount)) +
    railButton("save", "bookmark", "Save to Watch later", "Save") +
    railButton("share", "share", "Share", "Share") +
    `</div>` +
    `</section>`
  );
}

/** The player shell: snap feed + up/down + comments panel. The
 *  skeleton paint uses this same shell, so geometry never moves. */
export function renderShortsPlayer(items, { startIndex = 0 } = {}) {
  const list = (items || []).map(normalizeShort);
  const start = Math.max(0, Math.min(startIndex, Math.max(0, list.length - 1)));
  return (
    `<div class="yt-shorts-player">` +
    `<div class="yt-shorts-main">` +
    `<div class="yt-shorts-feed" tabindex="0" aria-label="Shorts feed">` +
    list.map((item, i) => renderShortSlide(item, { active: i === start, eager: Math.abs(i - start) <= 1 })).join("") +
    `<div class="yt-shorts-end" hidden></div>` +
    `</div>` +
    `<div class="yt-shorts-nav">` +
    `<button type="button" class="yt-shorts-nav-btn" data-shorts-nav="prev" aria-label="Previous Short" title="Previous (Up)">${icon("chevronUp", 22)}</button>` +
    `<button type="button" class="yt-shorts-nav-btn" data-shorts-nav="next" aria-label="Next Short" title="Next (Down)">${icon("chevronDown", 22)}</button>` +
    `</div></div>` +
    `<aside class="yt-shorts-comments" hidden>` +
    `<div class="yt-shorts-comments-head"><strong>Comments</strong><span class="grow"></span>` +
    `<button type="button" class="yt-shorts-comments-close" aria-label="Close comments">${icon("close", 18)}</button></div>` +
    `<div class="yt-shorts-comments-body"></div></aside>` +
    `</div>`
  );
}

/* ------------------------- session cache ------------------------- */
/* Feed, streams, crops and rail state survive leaving Shorts, so
 * reopening resumes the same Short instantly. Fresh feed (5 min):
 * no reload at all. Stale feed: paint cache, refresh append-only
 * in the background — the active Short never reloads. Resolved
 * streams keep 45 min (proxy URLs are session-scoped, googlevideo
 * URLs outlive that); a stream error invalidates and re-resolves. */

const FEED_FRESH_MS = 5 * 60 * 1000;
const STREAM_FRESH_MS = 45 * 60 * 1000;
const SEED_FRESH_MS = 60 * 1000;

const session = {
  feed: null, // { key, items, continuation, activeId, at }
  feedPromises: new Map(), // seedKey -> Promise<{items, continuation}>
  streams: new Map(), // id -> {watch, detail, kind, videoUrl, audioUrl, directSrc, directAudioSrc, at}
  streamPromises: new Map(),
  watchPromises: new Map(),
  detailPromises: new Map(),
  crops: new Map(), // id -> {scale, originY, conclusive, at}
  cropPromises: new Map(),
  posters: new Map(), // url -> Promise<boolean loaded>
  liked: new Map(),
  saved: new Set(),
  seed: null, // {id, poster, title, at} from the clicked card
  warmed: new Map(), // id -> detached <video> buffered at frame 0 (or stashed on leave)
  prefetch: { status: "idle", at: 0, promise: null },
};

// One per app launch (module lifetime): rotates the first
// seedless feed so this launch opens on a different reel.
const launchRotation = createShortsLaunchRotation();

const nowMs = () => Date.now();
const fresh = (at, ttl) => at && nowMs() - at < ttl;

function storeFeed(key, items, continuation, activeId) {
  session.feed = {
    key: key || "",
    items: (items || []).slice(),
    continuation: continuation || null,
    activeId: activeId || session.feed?.activeId || items?.[0]?.id || "",
    at: nowMs(),
  };
}

/** Cached feed for this open, or null. A seeded open reuses any
 *  cached feed containing the seed (starting at the seed); a
 *  seedless open resumes the last active Short. */
function lookupFeed(seedId) {
  const feed = session.feed;
  if (!feed || !feed.items.length) return null;
  let startIndex = -1;
  if (seedId) startIndex = feed.items.findIndex((x) => x.id === seedId);
  else startIndex = feed.items.findIndex((x) => x.id === feed.activeId);
  if (seedId && startIndex < 0) return null;
  if (startIndex < 0) startIndex = 0;
  return {
    items: feed.items.slice(),
    continuation: feed.continuation,
    startIndex,
    fresh: fresh(feed.at, FEED_FRESH_MS),
  };
}

/** Remember the clicked Short card (poster + title) so the player
 *  first paint is that exact thumbnail, already browser-cached. */
export function rememberShortSeed(seed) {
  if (!seed?.id) return;
  session.seed = {
    id: String(seed.id),
    poster: seed.poster || "",
    title: seed.title || "",
    at: nowMs(),
  };
}

function seedItemFor(seedId, deps = {}) {
  if (deps.seedItem?.id === seedId) return normalizeShort(deps.seedItem);
  if (deps.seedPoster) {
    return normalizeShort({
      id: seedId,
      title: deps.seedTitle || "",
      thumbnails: [{ url: deps.seedPoster, width: 405, height: 720 }],
    });
  }
  const seed = session.seed;
  if (seed && seed.id === seedId && fresh(seed.at, SEED_FRESH_MS)) {
    return normalizeShort({
      id: seedId,
      title: seed.title,
      thumbnails: seed.poster ? [{ url: seed.poster, width: 405, height: 720 }] : [],
    });
  }
  return normalizeShort({ id: seedId });
}

/* --------------------------- poster warm -------------------------- */

function warmPoster(url, priority = "low") {
  if (!url || typeof Image === "undefined") return Promise.resolve(false);
  if (!session.posters.has(url)) {
    const p = new Promise((resolve) => {
      const img = new Image();
      img.decoding = "async";
      try { img.fetchPriority = priority; } catch { /* older webview */ }
      img.onload = () => resolve(img.naturalWidth > 160);
      img.onerror = () => resolve(false);
      img.src = url;
    });
    session.posters.set(url, p);
    if (session.posters.size > 80) {
      const oldest = session.posters.keys().next().value;
      session.posters.delete(oldest);
    }
  }
  return session.posters.get(url);
}

/* ------------------------- band detection ------------------------- */

const ANALYSIS_W = 54;
const ANALYSIS_H = 96;

function rowStats(ctx) {
  const data = ctx.getImageData(0, 0, ANALYSIS_W, ANALYSIS_H).data;
  const rows = [];
  for (let y = 0; y < ANALYSIS_H; y++) {
    let sum = 0, sq = 0, grad = 0, prev = null, sr = 0, sg = 0, sb = 0;
    for (let x = 0; x < ANALYSIS_W; x++) {
      const i = (y * ANALYSIS_W + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sum += lum; sq += lum * lum;
      if (prev !== null) grad += Math.abs(lum - prev);
      prev = lum;
      sr += r; sg += g; sb += b;
    }
    const mean = sum / ANALYSIS_W;
    rows.push({
      variance: sq / ANALYSIS_W - mean * mean,
      gradient: grad / (ANALYSIS_W - 1),
      r: sr / ANALYSIS_W, g: sg / ANALYSIS_W, b: sb / ANALYSIS_W,
    });
  }
  return rows;
}

/** Draw a source into the analysis canvas with object-fit:cover
 *  geometry, so row fractions match what the stage shows. */
function coverDraw(ctx, source, sw, sh) {
  const scale = Math.max(ANALYSIS_W / sw, ANALYSIS_H / sh);
  const w = sw * scale, h = sh * scale;
  ctx.drawImage(source, (ANALYSIS_W - w) / 2, (ANALYSIS_H - h) / 2, w, h);
}

function analyzeCanvas(source, sw, sh) {
  const canvas = document.createElement("canvas");
  canvas.width = ANALYSIS_W;
  canvas.height = ANALYSIS_H;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  coverDraw(ctx, source, sw, sh);
  return cropFromRows(rowStats(ctx)); // throws when tainted
}

function loadAnalysisImage(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous"; // ytimg sends ACAO:*
    img.referrerPolicy = "no-referrer";
    const timer = setTimeout(() => resolve(null), 3500);
    img.onload = () => {
      clearTimeout(timer);
      // ytimg missing-variant placeholder is 120x90: not conclusive.
      resolve(img.naturalWidth > 160 && img.naturalHeight > 120 ? img : null);
    };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = url;
  });
}

/** Detect baked bands for one Short from its poster (CORS-readable
 *  on ytimg). Cached per id; conclusive results (band or clean)
 *  are kept, failures stay retryable via the video-frame path. */
export function analyzeShortCrop(item) {
  const it = normalizeShort(item);
  if (!it.id) return Promise.resolve(null);
  const cached = session.crops.get(it.id);
  if (cached?.conclusive) return Promise.resolve(cached);
  if (session.cropPromises.has(it.id)) return session.cropPromises.get(it.id);
  const p = (async () => {
    for (const url of posterCandidates(it).slice(0, 4)) {
      const img = await loadAnalysisImage(url);
      if (!img) continue;
      try {
        const crop = analyzeCanvas(img, img.naturalWidth, img.naturalHeight);
        const entry = { ...crop, conclusive: true, at: nowMs(), source: "poster" };
        session.crops.set(it.id, entry);
        return entry;
      } catch { /* tainted host: try the next candidate */ }
    }
    return null;
  })();
  session.cropPromises.set(it.id, p);
  p.finally(() => session.cropPromises.delete(it.id));
  return p;
}

/** Second path: the video frame itself. Readable only through the
 *  loopback proxy with crossOrigin set; direct streams taint and
 *  this quietly does nothing (poster path already ran). */
function analyzeVideoCrop(item, video) {
  const it = normalizeShort(item);
  if (!it.id || !video?.videoWidth) return null;
  if (session.crops.get(it.id)?.conclusive) return session.crops.get(it.id);
  try {
    const crop = analyzeCanvas(video, video.videoWidth, video.videoHeight);
    const entry = { ...crop, conclusive: true, at: nowMs(), source: "video" };
    session.crops.set(it.id, entry);
    return entry;
  } catch {
    return null; // tainted: keep whatever the poster said
  }
}

function applyCrop(slide, item, crop) {
  if (!slide || !crop) return;
  if (item) { item.cropScale = crop.scale; item.cropOriginY = crop.originY; }
  if (crop.scale > 1.02) {
    slide.style.setProperty("--short-crop", crop.scale.toFixed(4));
    slide.style.setProperty("--short-crop-origin", `${crop.originY.toFixed(1)}%`);
  } else {
    slide.style.removeProperty("--short-crop");
    slide.style.removeProperty("--short-crop-origin");
  }
  slide.dataset.cropScale = crop.scale.toFixed(3);
}

/* ------------------------ stream resolution ----------------------- */

function ensureWatch(api, item, { prefetch = false } = {}) {
  if (!session.watchPromises.has(item.id)) {
    const p = (async () => {
      if (prefetch && typeof api.prefetchWatch === "function") {
        try { return await api.prefetchWatch(item.id, 1280, false); } catch { /* watch below */ }
      }
      return api.watch(item.id, 1280, false);
    })();
    session.watchPromises.set(item.id, p);
    p.catch(() => session.watchPromises.delete(item.id));
  }
  return session.watchPromises.get(item.id);
}

function ensureDetail(api, item) {
  if (typeof api.shortsItem !== "function") return Promise.resolve(null);
  if (!session.detailPromises.has(item.id)) {
    const p = api.shortsItem(item.id).catch(() => null);
    session.detailPromises.set(item.id, p);
  }
  return session.detailPromises.get(item.id);
}

/** Watch + detail + proxy resolved once per Short and cached, so
 *  prefetch, attach and reopen all share one resolution and a
 *  reopen sets the stream URL with no network round trip. */
function resolveStream(api, item, { prefetch = false } = {}) {
  const cached = session.streams.get(item.id);
  if (cached && fresh(cached.at, STREAM_FRESH_MS)) return Promise.resolve(cached);
  if (session.streamPromises.has(item.id)) return session.streamPromises.get(item.id);
  const p = (async () => {
    const [watch, detail] = await Promise.all([
      ensureWatch(api, item, { prefetch }),
      ensureDetail(api, item),
    ]);
    const stream = pickShortStream(watch?.streams);
    if (!stream) throw new Error("No playable stream for this Short");
    let videoUrl = stream.url;
    let audioUrl = stream.audioUrl || null;
    if (typeof api.streamProxy === "function") {
      try {
        const proxy = await api.streamProxy(stream);
        videoUrl = (stream.kind === "hls" ? proxy.hlsUrl || proxy.videoUrl : proxy.videoUrl) || videoUrl;
        audioUrl = proxy.audioUrl || audioUrl;
      } catch { /* direct URLs below */ }
    }
    const entry = {
      watch, detail, kind: stream.kind,
      videoUrl, audioUrl,
      directSrc: stream.url, directAudioSrc: stream.audioUrl || "",
      at: nowMs(),
    };
    session.streams.set(item.id, entry);
    return entry;
  })();
  session.streamPromises.set(item.id, p);
  p.then(
    () => session.streamPromises.delete(item.id),
    () => session.streamPromises.delete(item.id)
  );
  return p;
}

function invalidateStream(api, id) {
  session.streams.delete(id);
  session.streamPromises.delete(id);
  session.watchPromises.delete(id);
  session.detailPromises.delete(id);
  try { api?.invalidateWatch?.(id); } catch { /* ignore */ }
}

/* ----------------------------- prefetch --------------------------- */

/** Applies the once-per-launch rotation to a seedless feed and
 *  warms the rotated opener's poster (plus the next two) at once,
 *  so the instant first paint shows the rotated reel's poster,
 *  never the un-rotated feed head's. Returns the input untouched
 *  when this launch already decided its opener. */
function rotateSeedlessFeed(items) {
  const rotated = launchRotation.rotate(items);
  if (rotated !== items) {
    rotated.slice(0, 3).forEach((item, i) => {
      warmPoster(posterUrl(item), i === 0 ? "high" : "low");
    });
  }
  return rotated;
}

async function fetchFeedShared(api, seedId) {
  const key = seedId || "";
  if (!session.feedPromises.has(key)) {
    const p = (async () => {
      const feed = await api.shortsFeed(seedId || null, null);
      let items = dedupeAppend([], feed?.items || []);
      if (!seedId && items.length) {
        // Seedless feed: rotate once per launch so a fresh app
        // launch opens on a different reel. If a feed is already
        // cached this session (seeded open, earlier prefetch),
        // this fetch is a refresh/reopen — the opener is already
        // decided and the active position must not move.
        if (session.feed) launchRotation.consume();
        else items = rotateSeedlessFeed(items);
      }
      return {
        items,
        continuation: feed?.continuation || null,
      };
    })();
    session.feedPromises.set(key, p);
    p.then(
      () => session.feedPromises.delete(key),
      () => session.feedPromises.delete(key)
    );
  }
  return session.feedPromises.get(key);
}

function stashWarmed(id, video) {
  if (!id || !video) return;
  session.warmed.delete(id);
  session.warmed.set(id, video);
  while (session.warmed.size > 3) {
    const [oldId, oldVideo] = session.warmed.entries().next().value;
    session.warmed.delete(oldId);
    try { oldVideo.pause(); oldVideo.removeAttribute("src"); oldVideo.load?.(); } catch { /* ignore */ }
  }
}

function warmStreamBytes(entry, itemId) {
  // Buffer the Short's opening in a detached muted element and
  // KEEP it: attach() adopts the element itself, so first frame
  // does not wait on a fresh element's metadata/decode pass.
  if (!entry?.videoUrl || !itemId || typeof document === "undefined") return;
  if (session.warmed.get(itemId)?.getAttribute("src") === entry.videoUrl) return;
  try {
    const video = document.createElement("video");
    video.muted = true;
    video.loop = true;
    video.preload = "auto";
    video.playsInline = true;
    if (isProxyMediaUrl(entry.videoUrl)) video.crossOrigin = "anonymous";
    const fail = () => {
      if (session.warmed.get(itemId) === video) session.warmed.delete(itemId);
      video.removeAttribute("src");
      video.load?.();
    };
    video.addEventListener("canplay", () => { video.pause(); stashWarmed(itemId, video); }, { once: true });
    video.addEventListener("error", fail, { once: true });
    setTimeout(() => { if (video.readyState < 3) fail(); }, 10000);
    video.src = entry.videoUrl;
  } catch { /* warming is best-effort */ }
}

/** Idle/hover prefetch: seedless reel feed (launch-rotated, so
 *  items[0] is this launch's opener) + first posters + first
 *  stream (resolved and byte-warmed) + first crop. Never claims
 *  audio, never runs on the Shorts page itself, respects data
 *  saver. A click during prefetch joins the same feed promise. */
export function prefetchShortsIdle(api) {
  const backend = api || (typeof window !== "undefined" ? window.youtube : null);
  if (!backend || typeof backend.shortsFeed !== "function") return Promise.resolve(false);
  if (session.feed && fresh(session.feed.at, FEED_FRESH_MS)) return Promise.resolve(true);
  if (session.prefetch.status === "running") return session.prefetch.promise;
  if (session.prefetch.status === "failed" && nowMs() - session.prefetch.at < 30000) {
    return Promise.resolve(false);
  }
  if (typeof document !== "undefined" && document.hidden) return Promise.resolve(false);
  const conn = typeof navigator !== "undefined" ? navigator.connection : null;
  if (conn?.saveData || /(^|-)2g$/.test(conn?.effectiveType || "")) return Promise.resolve(false);
  session.prefetch.status = "running";
  const p = (async () => {
    try {
      const { items, continuation } = await fetchFeedShared(backend, "");
      if (!items.length) throw new Error("empty shorts feed");
      if (!session.feed || !fresh(session.feed.at, FEED_FRESH_MS)) {
        storeFeed("", items, continuation, items[0].id);
      }
      for (const [i, item] of items.slice(0, 4).entries()) {
        warmPoster(posterUrl(item), i === 0 ? "high" : "low");
      }
      analyzeShortCrop(items[0]).then((crop) => {
        if (crop) { items[0].cropScale = crop.scale; items[0].cropOriginY = crop.originY; }
      });
      const entry = await resolveStream(backend, items[0], { prefetch: true });
      warmStreamBytes(entry, items[0].id);
      if (items[1]) {
        resolveStream(backend, items[1], { prefetch: true })
          .then((next) => warmStreamBytes(next, items[1].id))
          .catch(() => {});
      }
      session.prefetch.status = "done";
      session.prefetch.at = nowMs();
      return true;
    } catch {
      session.prefetch.status = "failed";
      session.prefetch.at = nowMs();
      return false;
    }
  })();
  session.prefetch.promise = p;
  return p;
}

/** Seed intent (card press / sidebar press): start feed + stream
 *  resolution before the route even mounts. */
function prefetchSeed(seedId) {
  const backend = typeof window !== "undefined" ? window.youtube : null;
  if (!backend || !seedId) return;
  if (typeof backend.shortsFeed === "function" && !lookupFeed(seedId)?.fresh) {
    fetchFeedShared(backend, seedId).catch(() => {});
  }
  const item = seedItemFor(seedId);
  warmPoster(posterUrl(item), "high");
  analyzeShortCrop(item);
  resolveStream(backend, item, { prefetch: true })
    .then((entry) => warmStreamBytes(entry, seedId))
    .catch(() => {});
}

let intentInstalled = false;
function installShortsIntent() {
  if (intentInstalled) return;
  if (typeof document === "undefined" || typeof document.addEventListener !== "function") return;
  intentInstalled = true;
  const onIntent = (e) => {
    const card = e.target?.closest?.("a.yt-short-card");
    if (card?.dataset?.videoId) {
      const img = card.querySelector("img");
      rememberShortSeed({
        id: card.dataset.videoId,
        poster: img?.currentSrc || img?.src || "",
        title: card.querySelector(".yt-short-title")?.textContent?.trim() || "",
      });
      prefetchSeed(card.dataset.videoId);
      return;
    }
    const nav = e.target?.closest?.('a[data-nav="#/shorts"], a[href="#/shorts"]');
    if (nav) prefetchShortsIdle();
  };
  // Capture: seed is remembered before yt-app's click routing runs.
  document.addEventListener("pointerdown", onIntent, true);
  document.addEventListener("click", onIntent, true);
  document.addEventListener("pointerover", (e) => {
    if (e.target?.closest?.('a[data-nav="#/shorts"], a[href="#/shorts"]')) prefetchShortsIdle();
  }, true);
  document.addEventListener("focusin", (e) => {
    if (e.target?.closest?.('a[data-nav="#/shorts"], a[href="#/shorts"]')) prefetchShortsIdle();
  }, true);
  // Module is warmed at idle by yt-app; prefetch the reel feed in
  // the same idle window so the first sidebar open is instant.
  const schedule = () => {
    if (typeof location !== "undefined" && location.hash.startsWith("#/shorts")) return;
    prefetchShortsIdle();
  };
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(schedule, { timeout: 4000 });
  } else if (typeof setTimeout === "function") {
    setTimeout(schedule, 1800);
  }
}
installShortsIntent();

/** Cache snapshot for diagnostics/harness. */
export function shortsCacheStats() {
  return {
    feedItems: session.feed?.items.length || 0,
    feedAgeMs: session.feed ? nowMs() - session.feed.at : null,
    feedActiveId: session.feed?.activeId || null,
    streams: session.streams.size,
    crops: session.crops.size,
    prefetch: session.prefetch.status,
    launchRotated: launchRotation.consumed,
    launchFirstId: launchRotation.lastResult?.firstId || null,
    launchOffset: launchRotation.lastResult?.offset ?? null,
  };
}

/* ------------------------------ mount ----------------------------- */

const MUTE_KEY = "yt.shorts-muted";

export async function mountShortsPlayer(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  const seedId = deps.seedId || "";
  let continuation = null;
  let homeToken = null;
  let homeTried = false;
  let activeIndex = 0;
  let destroyed = false;
  let tornDown = false;
  let loadingMore = false;
  let commentsOpen = false;
  let muted = false;
  try { muted = localStorage.getItem(MUTE_KEY) === "1"; } catch { /* default sound on */ }

  const liked = session.liked;
  const saved = session.saved;
  const attached = new Set();

  // Single audio source: the mini/watch/PiP session pauses the
  // moment Shorts opens, before anything resolves.
  pauseSessionAudio();
  claimAudio("shorts");

  /* First paint, synchronously: cached feed if we have one, else
   * the seed Short (clicked card poster/title), else an id-less
   * skeleton slide — all in the real player geometry. Feed, watch
   * and detail resolve in parallel afterwards and merge in place. */
  const cached = lookupFeed(seedId);
  let items;
  let feedPending = true;
  if (cached) {
    items = cached.items;
    continuation = cached.continuation;
    activeIndex = cached.startIndex;
    feedPending = !cached.fresh;
    if (seedId) {
      // The clicked card poster wins for the seed slide: it is the
      // image the user just saw, already decoded in cache.
      const seed = seedItemFor(seedId, deps);
      const at = items.findIndex((x) => x.id === seedId);
      if (at >= 0 && seed.thumbnails.length) {
        items[at] = { ...items[at], thumbnails: seed.thumbnails };
      }
    }
  } else if (seedId) {
    items = [seedItemFor(seedId, deps)];
  } else {
    items = [normalizeShort({})]; // skeleton placeholder
  }
  // Known crops ride into first paint.
  for (const item of items) {
    const crop = session.crops.get(item.id);
    if (crop?.conclusive) { item.cropScale = crop.scale; item.cropOriginY = crop.originY; }
  }

  root.innerHTML = renderShortsPlayer(items, { startIndex: activeIndex });
  const playerEl = root.querySelector(".yt-shorts-player");
  const feedEl = root.querySelector(".yt-shorts-feed");
  const commentsEl = root.querySelector(".yt-shorts-comments");
  const commentsBody = root.querySelector(".yt-shorts-comments-body");
  const endEl = root.querySelector(".yt-shorts-end");
  playerEl.dataset.activeIndex = String(activeIndex);
  playerEl.dataset.activeId = items[activeIndex]?.id || "";
  if (feedPending) playerEl.classList.add("yt-shorts-feed-pending");
  if (activeIndex > 0 && feedEl.clientHeight) {
    feedEl.scrollTop = activeIndex * feedEl.clientHeight;
  }

  const slides = () => [...feedEl.querySelectorAll(".yt-short-slide")];
  const slideAt = (i) => slides()[i] || null;

  function paintMute() {
    root.querySelectorAll(".yt-short-mute").forEach((btn) => {
      btn.innerHTML = icon(muted ? "volumeOff" : "volume", 20);
      btn.setAttribute("aria-pressed", String(muted));
    });
    slides().forEach((slide) => {
      const video = slide.querySelector(".yt-short-video");
      const audio = slide.querySelector(".yt-short-audio");
      if (video) video.muted = muted;
      if (audio) audio.muted = muted;
    });
  }

  function paintNav() {
    const prev = root.querySelector('[data-shorts-nav="prev"]');
    const next = root.querySelector('[data-shorts-nav="next"]');
    if (prev) prev.disabled = activeIndex <= 0;
    if (next) next.disabled = activeIndex >= items.length - 1 && !continuation && !homeToken;
  }

  function paintSlideMeta(i) {
    const slide = slideAt(i);
    const item = items[i];
    if (!slide || !item) return;
    slide.dataset.shortId = item.id;
    slide.classList.toggle("is-skeleton", !item.id);
    slide.setAttribute("aria-label", item.title || "Short");
    const title = slide.querySelector("[data-short-title]");
    if (title) title.textContent = item.title || "";
    const handle = slide.querySelector("[data-short-handle]");
    if (handle) handle.textContent = item.channelHandle || item.channelName || "";
    const avatar = slide.querySelector("[data-short-avatar]");
    if (avatar) avatar.innerHTML = avatarHtml(item);
    const link = slide.querySelector("[data-short-channel]");
    if (link && item.channelId) link.href = `#/channel/${item.channelId}`;
    const chip = slide.querySelector(".yt-short-chip");
    const chipData = searchChipFor(item);
    if (chip) {
      chip.classList.toggle("chip-empty", !chipData);
      if (chipData) {
        chip.removeAttribute("aria-hidden");
        chip.removeAttribute("tabindex");
        chip.dataset.query = chipData.query;
        chip.querySelector("span").textContent = chipData.label;
      } else {
        chip.setAttribute("aria-hidden", "true");
        chip.tabIndex = -1;
      }
    }
    const likeCount = slide.querySelector('[data-count="like"]');
    if (likeCount) likeCount.textContent = formatCountLabel(item.likeCount);
    const commentCount = slide.querySelector('[data-count="comments"]');
    if (commentCount) commentCount.textContent = formatCountLabel(item.commentCount);
    const sub = slide.querySelector('[data-short-action="subscribe"]');
    if (sub) {
      sub.textContent = item.subscribed ? "Subscribed" : "Subscribe";
      sub.classList.toggle("subscribed", !!item.subscribed);
    }
    paintRailState(slide, item);
    // Poster: create when the skeleton gains an item; swap only
    // when the current one is missing/placeholder — a loaded poster
    // (clicked card, cached feed) never flickers to another URL.
    const url = posterUrl(item);
    let poster = slide.querySelector(".yt-short-poster");
    if (!poster && url) {
      poster = document.createElement("img");
      poster.className = "yt-short-poster";
      poster.alt = "";
      poster.referrerPolicy = "no-referrer";
      poster.decoding = "async";
      poster.loading = "eager";
      try { poster.fetchPriority = "high"; } catch { /* ignore */ }
      poster.dataset.posterChain = posterCandidates(item).slice(1).join("|");
      poster.src = url;
      const stage = slide.querySelector(".yt-short-stage");
      stage.insertBefore(poster, stage.firstChild);
      const vid = slide.querySelector(".yt-short-video");
      if (vid && !vid.poster) vid.poster = url;
    } else if (poster && url && poster.getAttribute("src") !== url) {
      const loaded = poster.complete && poster.naturalWidth > 160;
      if (!loaded) {
        poster.style.visibility = "";
        poster.dataset.posterChain = posterCandidates(item).slice(1).join("|");
        poster.src = url;
        const vid = slide.querySelector(".yt-short-video");
        if (vid) vid.poster = url;
      }
    }
    slide.classList.toggle("no-poster", !slide.querySelector(".yt-short-poster"));
    const crop = session.crops.get(item.id);
    if (crop?.conclusive) applyCrop(slide, item, crop);
  }

  // Stamp the cache only when new feed data merged in; a plain
  // reopen/scroll must not extend the fresh TTL forever.
  function syncFeedCache() {
    storeFeed(seedId, items, continuation, items[activeIndex]?.id || "");
  }

  function appendSlides(newItems, firstIndex) {
    if (!newItems.length) return;
    endEl.insertAdjacentHTML(
      "beforebegin",
      newItems.map((item, k) => renderShortSlide(item, { eager: Math.abs(firstIndex + k - activeIndex) <= 1 })).join("")
    );
    paintMute();
    for (let i = firstIndex; i < firstIndex + newItems.length; i++) paintSlideMeta(i);
  }

  async function attach(i, { preloadOnly = false } = {}) {
    const item = items[i];
    const slide = slideAt(i);
    if (!item?.id || !slide || attached.has(item.id)) return;
    attached.add(item.id);
    const video = slide.querySelector(".yt-short-video");
    const audio = slide.querySelector(".yt-short-audio");
    const status = slide.querySelector(".yt-short-status");
    try {
      const entry = await resolveStream(api, item, { prefetch: preloadOnly });
      if (destroyed) return;
      // Item may have been replaced by a feed merge meanwhile.
      const at = items.findIndex((x) => x.id === item.id);
      if (at < 0) return;
      const seedThumbs = items[at].thumbnails;
      items[at] = mergeShortDetail(items[at], entry.detail, entry.watch);
      // Keep the clicked-card poster first when we have one.
      if (seedThumbs?.length && items[at].id === seedId) items[at].thumbnails = seedThumbs;
      paintSlideMeta(at);
      const targetSlide = slideAt(at);
      let targetVideo = targetSlide.querySelector(".yt-short-video");
      const targetAudio = targetSlide.querySelector(".yt-short-audio");
      // Adopt the prefetched/stashed element when it already holds
      // this stream buffered: first frame is already decoded.
      const warmed = session.warmed.get(item.id);
      if (warmed && warmed !== targetVideo
          && warmed.getAttribute("src") === entry.videoUrl
          && warmed.readyState >= 2) {
        warmed.className = "yt-short-video";
        warmed.loop = true;
        warmed.playsInline = true;
        const poster = posterUrl(items[at]);
        if (poster) warmed.poster = poster;
        targetVideo.replaceWith(warmed);
        session.warmed.delete(item.id);
        targetVideo = warmed;
        targetSlide.classList.add("has-frame");
        targetSlide.classList.remove("loading");
      }
      targetVideo.dataset.directSrc = entry.directSrc;
      // crossOrigin only for the loopback proxy (ACAO:*): makes
      // the frame readable for band detection. Direct googlevideo
      // must not carry it — no CORS there, load would be refused.
      if (isProxyMediaUrl(entry.videoUrl)) targetVideo.crossOrigin = "anonymous";
      else targetVideo.removeAttribute("crossorigin");
      targetVideo.preload = "auto";
      if (targetVideo.getAttribute("src") !== entry.videoUrl) targetVideo.src = entry.videoUrl;
      targetVideo.muted = muted;
      if (entry.audioUrl && entry.kind === "dash_pair") {
        targetAudio.dataset.directSrc = entry.directAudioSrc;
        if (targetAudio.getAttribute("src") !== entry.audioUrl) targetAudio.src = entry.audioUrl;
        targetAudio.muted = muted;
        targetAudio.preload = "auto";
      } else {
        targetAudio.removeAttribute("src");
      }
      const targetStatus = targetSlide.querySelector(".yt-short-status");
      if (targetStatus) targetStatus.hidden = true;
      watchFirstFrame(targetSlide, targetVideo, item.id);
      // Became active while the payload resolved (fast scroll onto
      // a preloading slide): play now — the preloadOnly flag from
      // the first call must not leave it paused on its poster.
      if (at === activeIndex) playSlide(at);
      else { targetVideo.pause(); targetAudio.pause(); }
    } catch (e) {
      attached.delete(item.id);
      slide.classList.remove("loading");
      if (destroyed || i !== activeIndex) return;
      if (status) {
        status.hidden = false;
        status.innerHTML =
          `<span>${escapeHtml(e?.message || "This Short could not play")}</span>` +
          `<button type="button" class="yt-short-retry" data-short-action="retry">Retry</button>`;
      }
    }
  }

  /** Crossfade poster -> video on the first presented frame, same
   *  box, same crop transform. rVFC where available, else the
   *  `playing` handler below. */
  function watchFirstFrame(slide, video, id) {
    if (typeof video.requestVideoFrameCallback !== "function") return;
    video.requestVideoFrameCallback(() => {
      if (destroyed || slide.dataset.shortId !== id) return;
      slide.classList.add("has-frame");
      slide.classList.remove("loading");
      const item = items.find((x) => x.id === id);
      const crop = analyzeVideoCrop(item, video);
      if (crop) applyCrop(slide, item, crop);
    });
  }

  function pauseSlide(slide) {
    slide?.querySelector(".yt-short-video")?.pause();
    slide?.querySelector(".yt-short-audio")?.pause();
  }

  async function playSlide(i) {
    const slide = slideAt(i);
    const video = slide?.querySelector(".yt-short-video");
    const audio = slide?.querySelector(".yt-short-audio");
    if (!video || !video.getAttribute("src")) return;
    claimAudio("shorts");
    if (video.readyState < 3) slide.classList.add("loading");
    video.muted = muted;
    if (audio?.getAttribute("src")) {
      audio.muted = muted;
      if (Math.abs((audio.currentTime || 0) - (video.currentTime || 0)) > 0.35) {
        audio.currentTime = video.currentTime || 0;
      }
      audio.play().catch(() => {});
    }
    try {
      await video.play();
    } catch {
      // Autoplay with sound refused: mute and retry, like
      // youtube.com does in a fresh tab.
      if (!muted) {
        muted = true;
        paintMute();
        try {
          await video.play();
          audio?.play().catch(() => {});
        } catch {
          slide.classList.remove("loading");
        }
      } else {
        slide.classList.remove("loading");
      }
    }
  }

  function analyzeAround(i) {
    for (const k of [i, i + 1]) {
      const item = items[k];
      if (!item?.id) continue;
      const known = session.crops.get(item.id);
      if (known?.conclusive) {
        const slide = slideAt(k);
        if (slide) applyCrop(slide, item, known);
        continue;
      }
      analyzeShortCrop(item).then((crop) => {
        if (destroyed || !crop) return;
        const at = items.findIndex((x) => x.id === item.id);
        const slide = at >= 0 ? slideAt(at) : null;
        if (slide && slide.dataset.shortId === item.id) applyCrop(slide, items[at], crop);
      });
    }
  }

  function preloadAround(i) {
    for (const k of [i + 1, i + 2]) {
      if (!items[k]?.id) continue;
      const nextPoster = slideAt(k)?.querySelector(".yt-short-poster");
      if (nextPoster) { nextPoster.loading = "eager"; nextPoster.fetchPriority = "high"; }
      warmPoster(posterUrl(items[k]), "high");
      attach(k, { preloadOnly: true });
    }
    analyzeAround(i);
  }

  async function homeShorts() {
    // Fallback only (reel sequence unavailable): Shorts shelves from
    // the home feed + its continuation, the old grid's source.
    const page = homeTried && homeToken ? await api.homeContinue(homeToken) : await api.home();
    homeTried = true;
    homeToken = page?.continuation || null;
    const out = [];
    for (const shelf of page?.shelves || []) {
      for (const v of shelf.videos || []) {
        if (v.isShort || shelf.kind === "shorts") out.push(v);
      }
    }
    return out;
  }

  async function loadMore() {
    if (loadingMore || destroyed || feedPending) return;
    if (!continuation && !homeToken && homeTried) {
      if (endEl) {
        endEl.hidden = false;
        endEl.textContent = "You are all caught up";
      }
      paintNav();
      return;
    }
    loadingMore = true;
    try {
      let incoming = [];
      if (continuation && typeof api.shortsFeed === "function") {
        const page = await api.shortsFeed(null, continuation);
        incoming = page?.items || [];
        continuation = page?.continuation || null;
        if (!incoming.length) continuation = null;
      } else {
        incoming = await homeShorts();
      }
      const added = dedupeAppend(items, incoming);
      if (added.length) {
        const firstNew = items.length;
        items = [...items, ...added];
        appendSlides(added, firstNew);
        syncFeedCache();
      } else if (!continuation) {
        // Sequence exhausted: one home-feed sweep, then the end.
        if (!homeTried || homeToken) {
          const more = dedupeAppend(items, await homeShorts());
          if (more.length) {
            const firstNew = items.length;
            items = [...items, ...more];
            appendSlides(more, firstNew);
            syncFeedCache();
          }
        }
      }
    } catch {
      // Keep the token: scrolling again retries. Say so once here.
      toast("More Shorts could not load — scroll to retry");
    } finally {
      loadingMore = false;
      paintNav();
    }
  }

  function setActive(i, { scroll = false } = {}) {
    const next = Math.max(0, Math.min(i, items.length - 1));
    const changed = next !== activeIndex;
    activeIndex = next;
    slides().forEach((slide, idx) => {
      slide.classList.toggle("active", idx === next);
      if (idx !== next) pauseSlide(slide);
    });
    playerEl.dataset.activeIndex = String(next);
    playerEl.dataset.activeId = items[next]?.id || "";
    if (session.feed && items[next]?.id) session.feed.activeId = items[next].id;
    if (scroll) {
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      feedEl.scrollTo({ top: next * feedEl.clientHeight, behavior: reduce ? "auto" : "smooth" });
    }
    if (items[next]?.id) {
      try {
        history.replaceState(null, "", `#/shorts/${items[next].id}`);
      } catch { /* harness without history */ }
    }
    paintNav();
    const incoming = slideAt(next)?.querySelector(".yt-short-video");
    slideAt(next)?.classList.toggle(
      "loading",
      !(incoming?.getAttribute("src") && incoming.readyState >= 3)
    );
    attach(next);
    playSlide(next);
    preloadAround(next);
    if (!feedPending && next >= items.length - 3) loadMore();
    if (commentsOpen && changed) openComments();
  }

  const goTo = (i) => setActive(i, { scroll: true });

  /* ------------------------- feed resolution ----------------------- */
  /* Runs beside attach(), never before first paint. Merges into
   * the painted DOM: skeleton slide becomes the first Short in
   * place, seed slide stays put, cached slides only gain appends. */
  async function resolveFeed() {
    let feedItems = [];
    let feedContinuation = null;
    let feedError = null;
    if (typeof api.shortsFeed === "function") {
      try {
        // A seedless prefetch already in flight may contain the
        // seed: join it instead of starting a second seeded fetch.
        if (seedId && session.feedPromises.has("") && !session.feedPromises.has(seedId)) {
          const prefetched = await session.feedPromises.get("").catch(() => null);
          if (prefetched?.items?.some((x) => x.id === seedId)) {
            feedItems = prefetched.items;
            feedContinuation = prefetched.continuation;
          }
        }
        if (!feedItems.length) {
          const feed = await fetchFeedShared(api, seedId);
          feedItems = feed.items;
          feedContinuation = feed.continuation;
        }
      } catch (e) {
        feedError = e;
      }
    }
    if (destroyed) return;
    if (!feedItems.length && !cached) {
      // Reel sequence empty/unavailable: home shelves fallback,
      // unless a seed is already playing on its own.
      try {
        feedItems = dedupeAppend([], await homeShorts());
        // Seedless fallback opener rotates like the reel feed;
        // a seeded open keeps the clicked Short first.
        if (!seedId) feedItems = rotateSeedlessFeed(feedItems);
      } catch (e) {
        feedError = feedError || e;
      }
      if (destroyed) return;
    }
    feedPending = false;
    playerEl.classList.remove("yt-shorts-feed-pending");

    if (!feedItems.length) {
      if (items.some((x) => x.id)) {
        // Seed/cache keeps playing; sequence just has no tail.
        // Cache the seed-only feed, but do not restamp a stale
        // cache whose refresh came back empty.
        continuation = continuation || null;
        if (!cached) syncFeedCache();
        paintNav();
        preloadAround(activeIndex);
        return;
      }
      teardown();
      if (feedError) {
        root.innerHTML = `<div class="yt-page">${errorState({ message: feedError?.message || "Shorts could not load" })}</div>`;
        wireStateActions(root, { onRetry: () => mountShortsPlayer(root, deps) });
      } else {
        root.innerHTML = `<div class="yt-page">${emptyState({ iconName: "bolt", title: "No Shorts right now", sub: "Shorts from your feed will show up here." })}</div>`;
      }
      return;
    }

    continuation = feedContinuation || continuation;
    if (!items[0]?.id) {
      // Skeleton placeholder becomes the first Short in place:
      // same stage/rail/bottom boxes, poster inserted, stream
      // attach starts now (prefetch may already have resolved it).
      items[0] = feedItems[0];
      paintSlideMeta(0);
      const added = dedupeAppend(items, feedItems.slice(1));
      if (added.length) {
        items = [...items, ...added];
        appendSlides(added, 1);
      }
      syncFeedCache();
      setActive(0);
      return;
    }
    // Seed or cached paint: refresh the seed's metadata from the
    // feed copy, append only what is new, never touch the active
    // slide's poster/stream.
    const seedAt = seedId ? items.findIndex((x) => x.id === seedId) : -1;
    const feedSeed = seedId ? feedItems.find((x) => x.id === seedId) : null;
    if (seedAt >= 0 && feedSeed) {
      const thumbs = items[seedAt].thumbnails;
      items[seedAt] = mergeShortDetail(items[seedAt], feedSeed, null);
      if (thumbs?.length) items[seedAt].thumbnails = thumbs;
      paintSlideMeta(seedAt);
    }
    const added = dedupeAppend(items, feedItems);
    if (added.length) {
      const firstNew = items.length;
      items = [...items, ...added];
      appendSlides(added, firstNew);
    }
    syncFeedCache();
    paintNav();
    preloadAround(activeIndex);
    if (activeIndex >= items.length - 3) loadMore();
  }

  /* ---------------------------- comments --------------------------- */
  async function openComments() {
    const item = items[activeIndex];
    if (!item?.id) return;
    commentsOpen = true;
    commentsEl.hidden = false;
    playerEl.classList.add("comments-open");
    commentsBody.innerHTML = `<div class="cmt-loading"><span class="spinner"></span>Loading comments…</div>`;
    // Detail/watch may still be landing; wait for the token.
    const entry = await resolveStream(api, item).catch(() => null);
    if (destroyed || !commentsOpen || items[activeIndex]?.id !== item.id) return;
    if (entry) {
      items[activeIndex] = mergeShortDetail(item, entry.detail, entry.watch);
      paintSlideMeta(activeIndex);
    }
    const token = items[activeIndex].commentsContinuation;
    if (!token) {
      commentsBody.innerHTML = `<div class="cmt"><div class="cmt-empty">Comments are turned off or unavailable for this Short.</div></div>`;
      return;
    }
    await mountComments(commentsBody, token, {
      youtube: api,
      videoId: item.id,
      toast,
      commentCount: items[activeIndex].commentCount
        ? `${formatCountLabel(items[activeIndex].commentCount)} Comments`
        : "Comments",
    });
  }
  function closeComments() {
    commentsOpen = false;
    commentsEl.hidden = true;
    playerEl.classList.remove("comments-open");
  }
  commentsEl.querySelector(".yt-shorts-comments-close")?.addEventListener("click", closeComments);

  /* ----------------------------- actions ---------------------------- */
  async function act(kind, payload, okMessage) {
    try {
      await api.action({ kind, ...payload });
      if (okMessage) toast(okMessage);
      return true;
    } catch (e) {
      toast(e?.message?.startsWith("not_signed_in") ? "Sign in to do that" : e?.message || "That did not work");
      return false;
    }
  }

  function paintRailState(slide, item) {
    if (!slide || !item) return;
    const stateFor = liked.get(item.id) || null;
    slide.querySelector('[data-short-action="like"]')?.classList.toggle("on", stateFor === "like");
    slide.querySelector('[data-short-action="dislike"]')?.classList.toggle("on", stateFor === "dislike");
    const saveBtn = slide.querySelector('[data-short-action="save"]');
    saveBtn?.classList.toggle("on", saved.has(item.id));
    const saveCount = slide.querySelector('[data-count="save"]');
    if (saveCount) saveCount.textContent = saved.has(item.id) ? "Saved" : "Save";
  }

  async function onAction(action, slide, btn) {
    const i = slides().indexOf(slide);
    const item = items[i];
    if (!item) return;
    if (action === "mute") {
      muted = !muted;
      try { localStorage.setItem(MUTE_KEY, muted ? "1" : "0"); } catch { /* ignore */ }
      paintMute();
      return;
    }
    if (!item.id) return; // skeleton: nothing to act on yet
    if (action === "retry") {
      slide.classList.add("loading");
      const status = slide.querySelector(".yt-short-status");
      if (status) status.hidden = true;
      delete slide.dataset.streamRetried;
      invalidateStream(api, item.id);
      attached.delete(item.id);
      attach(i);
      return;
    }
    if (action === "search") {
      const query = btn.dataset.query;
      if (query) location.hash = `#/search/${encodeURIComponent(query)}`;
      return;
    }
    if (action === "comments") {
      if (commentsOpen) closeComments();
      else openComments();
      return;
    }
    if (action === "share") {
      const url = `https://www.youtube.com/shorts/${item.id}`;
      try {
        await navigator.clipboard.writeText(url);
        toast("Link copied");
      } catch {
        toast(url);
      }
      return;
    }
    if (action === "like" || action === "dislike") {
      const current = liked.get(item.id) || null;
      const next = current === action ? null : action;
      const kind = next === null ? "removeLike" : next;
      if (await act(kind, { videoId: item.id })) {
        liked.set(item.id, next);
        paintRailState(slide, item);
      }
      return;
    }
    if (action === "save") {
      const isSaved = saved.has(item.id);
      const ok = await act(
        isSaved ? "removeFromWatchLater" : "addToWatchLater",
        { videoId: item.id },
        isSaved ? "Removed from Watch later" : "Saved to Watch later"
      );
      if (ok) {
        if (isSaved) saved.delete(item.id);
        else saved.add(item.id);
        paintRailState(slide, item);
      }
      return;
    }
    if (action === "subscribe") {
      if (!item.channelId) {
        toast("Channel is still loading");
        return;
      }
      if (item.subscribed) {
        const ok = await confirmModal({
          title: `Unsubscribe from ${item.channelName || item.channelHandle || "this channel"}?`,
          confirmLabel: "Unsubscribe",
          danger: true,
        });
        if (!ok) return;
        if (await act("unsubscribe", { channelId: item.channelId }, "Unsubscribed")) {
          item.subscribed = false;
          paintSlideMeta(i);
        }
      } else if (await act("subscribe", { channelId: item.channelId }, "Subscribed")) {
        item.subscribed = true;
        paintSlideMeta(i);
      }
    }
  }

  feedEl.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-short-action]");
    const slide = e.target.closest(".yt-short-slide");
    if (btn && slide) {
      e.preventDefault();
      onAction(btn.dataset.shortAction, slide, btn);
      return;
    }
    const progress = e.target.closest("[data-short-progress]");
    if (progress && slide) {
      const video = slide.querySelector(".yt-short-video");
      const audio = slide.querySelector(".yt-short-audio");
      if (video?.duration) {
        const rect = progress.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        video.currentTime = ratio * video.duration;
        if (audio?.getAttribute("src")) audio.currentTime = video.currentTime;
      }
      return;
    }
    // Stage click toggles play/pause (not on links/buttons/bottom).
    if (slide && e.target.closest(".yt-short-stage") && !e.target.closest(".yt-short-bottom, a, button")) {
      const i = slides().indexOf(slide);
      if (i !== activeIndex) {
        goTo(i);
        return;
      }
      const video = slide.querySelector(".yt-short-video");
      const flash = slide.querySelector(".yt-short-flash");
      if (video?.paused) {
        playSlide(i);
        if (flash) flash.innerHTML = icon("play", 54);
      } else {
        pauseSlide(slide);
        if (flash) flash.innerHTML = icon("pause", 54);
      }
      flash?.classList.remove("show");
      void flash?.offsetWidth;
      flash?.classList.add("show");
    }
  });

  // Poster/spinner state: poster covers the video element until
  // the first presented frame crossfades over it in the same box;
  // spinner shows while loading or stalled (delayed in CSS so a
  // cached open never flashes it), never over a deliberate pause.
  const onMediaState = (e) => {
    const video = e.target;
    if (!video.classList?.contains("yt-short-video")) return;
    const slide = video.closest(".yt-short-slide");
    if (!slide) return;
    if (e.type === "playing") {
      slide.classList.add("has-frame");
      slide.classList.remove("loading");
      const item = items[slides().indexOf(slide)];
      const crop = analyzeVideoCrop(item, video);
      if (crop) applyCrop(slide, item, crop);
    } else if (e.type === "waiting" || e.type === "stalled") {
      if (slide.classList.contains("active") && !video.paused) slide.classList.add("loading");
    } else if (e.type === "pause") {
      slide.classList.remove("loading");
    }
  };
  for (const type of ["playing", "waiting", "stalled", "pause"]) {
    feedEl.addEventListener(type, onMediaState, true);
  }

  // Progress + audio drift, delegated.
  feedEl.addEventListener(
    "timeupdate",
    (e) => {
      const video = e.target;
      if (!video.classList?.contains("yt-short-video")) return;
      const slide = video.closest(".yt-short-slide");
      const bar = slide?.querySelector("[data-short-progress] i");
      const progress = slide?.querySelector("[data-short-progress]");
      if (bar && video.duration) {
        const pct = Math.min(100, (video.currentTime / video.duration) * 100);
        bar.style.width = `${pct}%`;
        progress?.setAttribute("aria-valuenow", String(Math.round(pct)));
      }
      const audio = slide?.querySelector(".yt-short-audio");
      if (audio?.getAttribute("src") && !video.paused && Math.abs(audio.currentTime - video.currentTime) > 0.4) {
        audio.currentTime = video.currentTime;
        if (audio.paused) audio.play().catch(() => {});
      }
    },
    true
  );
  const advancePoster = (el) => {
    const chain = (el.dataset.posterChain || "").split("|").filter(Boolean);
    const next = chain.shift();
    if (next) {
      el.dataset.posterChain = chain.join("|");
      el.src = next;
      const video = el.closest(".yt-short-slide")?.querySelector(".yt-short-video");
      if (video) video.poster = next;
    } else {
      el.style.visibility = "hidden";
      el.closest(".yt-short-slide")?.classList.add("no-poster");
    }
  };
  feedEl.addEventListener(
    "load",
    (e) => {
      const el = e.target;
      if (!el.classList?.contains("yt-short-poster")) return;
      if (el.naturalWidth > 0 && el.naturalWidth <= 160 && el.naturalHeight <= 120) advancePoster(el);
    },
    true
  );
  feedEl.addEventListener(
    "error",
    (e) => {
      const el = e.target;
      if (el.classList?.contains("yt-short-poster")) {
        advancePoster(el);
        return;
      }
      if (el.classList?.contains("yt-short-ava")) {
        // Broken channel avatar: initial disc, never a broken img.
        const slide = el.closest(".yt-short-slide");
        const item = items[slides().indexOf(slide)];
        if (item) el.outerHTML = avatarHtml({ ...item, channelThumbnails: [] });
        return;
      }
      if (!el.classList?.contains("yt-short-video") && !el.classList?.contains("yt-short-audio")) return;
      const slide = el.closest(".yt-short-slide");
      const item = items[slides().indexOf(slide)];
      const direct = el.dataset.directSrc;
      if (direct && el.getAttribute("src") !== direct) {
        // Proxy URL failed: direct URL, and direct must not carry
        // crossOrigin (googlevideo has no CORS).
        el.removeAttribute("crossorigin");
        el.src = direct;
        if (slide?.classList.contains("active")) playSlide(slides().indexOf(slide));
        return;
      }
      // Direct (or cached) URL failed too: drop the cached
      // resolution and re-resolve once — an expired stream URL
      // must not wedge the Short until manual retry.
      if (item?.id && slide && !slide.dataset.streamRetried) {
        slide.dataset.streamRetried = "1";
        invalidateStream(api, item.id);
        attached.delete(item.id);
        attach(slides().indexOf(slide));
      }
    },
    true
  );

  root.querySelectorAll("[data-shorts-nav]").forEach((btn) => {
    btn.addEventListener("click", () => goTo(activeIndex + (btn.dataset.shortsNav === "next" ? 1 : -1)));
  });

  /* ------------------------- snap navigation ------------------------ */
  let wheelCooldownUntil = 0;
  const onWheel = (e) => {
    if (e.target.closest(".yt-shorts-comments")) return;
    if (Math.abs(e.deltaY) < 24) return;
    e.preventDefault();
    const now = Date.now();
    if (now < wheelCooldownUntil) return;
    wheelCooldownUntil = now + 450;
    goTo(activeIndex + (e.deltaY > 0 ? 1 : -1));
  };
  feedEl.addEventListener("wheel", onWheel, { passive: false });

  let scrollTimer = null;
  const onScroll = () => {
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      if (destroyed || !feedEl.clientHeight) return;
      const i = Math.round(feedEl.scrollTop / feedEl.clientHeight);
      if (i !== activeIndex && i >= 0 && i < items.length) setActive(i);
    }, 90);
  };
  feedEl.addEventListener("scroll", onScroll, { passive: true });

  const observer =
    typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting && entry.intersectionRatio >= 0.6) {
                const i = slides().indexOf(entry.target);
                if (i >= 0 && i !== activeIndex) setActive(i);
              }
            }
          },
          { root: feedEl, threshold: [0.6] }
        )
      : null;
  const observeSlides = () => slides().forEach((s) => observer?.observe(s));
  observeSlides();
  const mutation =
    typeof MutationObserver !== "undefined" ? new MutationObserver(observeSlides) : null;
  mutation?.observe(feedEl, { childList: true });

  const onKey = (e) => {
    const target = e.target;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
    const i = indexForKey(e.key, activeIndex, items.length);
    if (i !== null) {
      e.preventDefault();
      goTo(i);
    } else if (e.key === " " && !target.closest?.("button, a")) {
      e.preventDefault();
      const slide = slideAt(activeIndex);
      const video = slide?.querySelector(".yt-short-video");
      if (video?.paused) playSlide(activeIndex);
      else pauseSlide(slide);
    } else if (e.key === "m" || e.key === "M") {
      muted = !muted;
      paintMute();
    }
  };
  window.addEventListener("keydown", onKey);

  const onAudioOwner = (e) => {
    if (destroyed || !e.detail?.owner || e.detail.owner === "shorts") return;
    slides().forEach(pauseSlide);
  };
  window.addEventListener(AUDIO_OWNER_EVENT, onAudioOwner);

  function teardown() {
    if (tornDown) return;
    tornDown = true;
    destroyed = true;
    window.removeEventListener("keydown", onKey);
    window.removeEventListener(AUDIO_OWNER_EVENT, onAudioOwner);
    observer?.disconnect();
    mutation?.disconnect();
    clearTimeout(scrollTimer);
    // Keep the session cache (feed/streams/crops) for reopen; only
    // this mount's media elements stop. Remember where we were.
    if (session.feed && items[activeIndex]?.id) {
      session.feed.activeId = items[activeIndex].id;
      session.feed.items = items.slice();
      session.feed.continuation = continuation;
    }
    slides().forEach((slide, idx) => {
      pauseSlide(slide);
      const video = slide.querySelector(".yt-short-video");
      const item = items[idx];
      // Stash the active (and next) element with its buffer and
      // position: reopening resumes the same Short with no reload.
      if (item?.id && video?.getAttribute("src") && video.readyState >= 2
          && Math.abs(idx - activeIndex) <= 1) {
        stashWarmed(item.id, video);
      } else if (video) {
        video.removeAttribute("src");
        video.load?.();
      }
      const audio = slide.querySelector(".yt-short-audio");
      if (audio) {
        audio.removeAttribute("src");
        audio.load?.();
      }
    });
  }

  paintMute();
  items.forEach((_, i) => paintSlideMeta(i));
  setActive(activeIndex);
  feedEl.focus?.({ preventScroll: true });
  if (feedPending) resolveFeed();

  return teardown;
}
