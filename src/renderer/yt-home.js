// Home feed view: AniFam hero (max 8 slides, 7s, dots and arrows)
// over a YouTube-style feed — compact filter chips, Continue
// watching (one row + See more) from the signed-in account
// history merged with local resume positions, a 4-across video
// grid in a fixed rhythm: 3-4 rows of normal videos, then exactly
// one row of Shorts (9 across at 1920, 8 at 1800), repeating.
// Backend shelves are pooled into that rhythm (planFeedBlocks);
// unlimited scroll through the feed continuation (each chip keeps
// its own continuation and rhythm state). Hovering a card plays a muted inline
// preview inside the thumbnail, like youtube.com; there is no
// floating preview cover.
//
// Pure render functions return HTML strings and are unit tested
// with Node; mountHome renders into the given root and wires
// behaviour. The hero source is the first shelf of the feed.

import {
  escapeHtml, formatDuration, formatViews, bestThumbnail, state,
  youtubeQueue, isIncognito, fetchDeArrow,
} from "./yt-state.js";
import {
  createPrefetchGate,
  getCacheEpoch,
  readDiskCache,
  HOME_DISK_KEY,
} from "./yt-cache.js";
import {
  heroSlides,
  initialDisc,
  listContinue,
  emptyState,
  errorState,
  wireStateActions,
  isOfflineError,
  paintPage,
  openMenu,
  toast,
  prewarmStream,
  rememberChannelAvatar,
  cachedChannelAvatar,
  avatarSizedVariant,
} from "./yt-shell.js";
import { icon } from "./icons.js";

export { heroSlides };

/** Channel avatar image: the backend's own, else the channel's
    cached avatar from another surface (history/continue items
    often carry none while feed cards of the same channel do),
    else the initial disc. A broken avatar retries the sized
    googleusercontent variant once, then swaps to the disc —
    never a broken img (wireThumbFallbacks handles both). */
export function channelAvatar(video, cls = "", { eager = false } = {}) {
  const own = bestThumbnail(video?.channelThumbnails, 88);
  if (own) rememberChannelAvatar(video, own);
  const url = own || cachedChannelAvatar(video);
  if (!url) return initialDisc(video?.channelName, cls ? `yt-initial ${cls}` : undefined);
  const retry = avatarSizedVariant(url, 88);
  return (
    `<img class="yt-chan-ava ${cls}" src="${escapeHtml(url)}" alt=""` +
    (retry && retry !== url ? ` data-avatar-retry="${escapeHtml(retry)}"` : "") +
    ` data-avatar-name="${escapeHtml(video?.channelName || "")}"` +
    ` loading="${eager ? "eager" : "lazy"}" decoding="async" referrerpolicy="no-referrer" />`
  );
}

/* Thumbnail right-size: the card slot is ~340px (4 across, stepping
   down with the container), so a 720w file for every card wastes
   bandwidth and decode. srcset carries the backend's real variants
   (plus ytimg's 320w mqdefault for landscape cards, which exists
   for effectively every video) and sizes mirrors the grid
   breakpoints, so the browser picks slot x DPR. The featured hero
   keeps its verified maxres chain (heroThumbCandidates). */
export const CARD_THUMB_SIZES =
  "(max-width: 820px) 92vw, (max-width: 1180px) 44vw, (max-width: 1540px) 30vw, 340px";
/* Shorts slot by viewport (container breakpoints in yt.css: 7 across
   at desktop widths, then 6/5/4/3/2 stepping down; cards land
   ~165-225px, ~224px in a 1920 window and ~207px at 1800 with the
   sidebar open. The sidebar+gutter offset is folded into these
   viewport widths). */
export const SHORT_THUMB_SIZES =
  "(max-width: 760px) 34vw, (max-width: 1000px) 24vw, (max-width: 1300px) 17vw, (max-width: 1600px) 15vw, 240px";
/** Shorts cards rendered per home shelf: one full row at the widest
 *  grid (7 across); yt.css hides the overflow past one row at every
 *  narrower breakpoint, so the shelf is exactly one row anywhere. */
export const SHORTS_ROW_MAX = 7;

/** Bare video id: strips the shortsLockup entityId prefixes older
 *  cached feeds may still carry (`shortsshelfitem<id>`). */
export function normalizeVideoId(id) {
  const raw = String(id || "");
  for (const prefix of ["shorts-shelf-item-", "shortsshelfitem"]) {
    if (raw.startsWith(prefix) && raw.length > prefix.length) return raw.slice(prefix.length);
  }
  return raw;
}

/**
 * Derived ytimg thumbnails for a video, best first, used when the
 * backend thumb is missing or fails. Portrait (Shorts): the vertical
 * cover is `sardefault` on recent Shorts and `oardefault` on older
 * ones — each 404s when the other exists (verified live) — then the
 * landscape `hq720`/`hqdefault` every video has. Landscape:
 * `hqdefault`, then `mqdefault`. Empty for a non-video id.
 */
export function thumbFallbackUrls(video, { portrait = false } = {}) {
  const id = normalizeVideoId(video?.id);
  if (!/^[\w-]{6,20}$/.test(id)) return [];
  const names = portrait
    ? ["sardefault", "oardefault", "hq720", "hqdefault"]
    : ["hqdefault", "mqdefault"];
  return names.map((name) => `https://i.ytimg.com/vi/${id}/${name}.jpg`);
}

export function thumbnailSrcset(video, { portrait = false } = {}) {
  const v = video || {};
  const byWidth = new Map(); // width -> {url, height}
  let hasYtimg = false;
  for (const t of Array.isArray(v.thumbnails) ? v.thumbnails : []) {
    const url = t?.url || "";
    const width = Number(t?.width) || 0;
    const height = Number(t?.height) || 0;
    if (/i\.ytimg\.com\//.test(url)) hasYtimg = true;
    if (!url || width < 120 || /[\s,]/.test(url)) continue;
    // Duplicate widths are real (Shorts sources: 405x720 and 405x608);
    // keep the tallest variant per width, drop the rest.
    const prev = byWidth.get(width);
    if (!prev || height > prev.height) byWidth.set(width, { url, height });
  }
  const id = normalizeVideoId(v.id);
  if (!portrait && hasYtimg && /^[\w-]{6,20}$/.test(id) && !byWidth.has(320)) {
    byWidth.set(320, { url: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, height: 180 });
  }
  if (byWidth.size < 2) return "";
  return [...byWidth.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([width, t]) => `${escapeHtml(t.url)} ${width}w`)
    .join(", ");
}

/**
 * Card thumbnail <img>: backend thumb first, derived ytimg chain in
 * data-thumb-fallback for the delegated error handler below (CSP
 * blocks inline onerror). No backend thumb still renders the first
 * derived URL instead of an empty black box.
 */
export function thumbImg(video, thumb, { portrait = false, eager = false, priority = false } = {}) {
  // Drop the derived variant the backend already gave us (same file
  // name, signed or not) so a broken backend thumb does not retry it.
  const backendFile = (String(thumb || "").match(/\/([\w-]+)\.jpg(?:\?|$)/) || [])[1] || "";
  const fallbacks = thumbFallbackUrls(video, { portrait }).filter(
    (u) => u !== thumb && !u.endsWith(`/${backendFile}.jpg`)
  );
  const src = thumb || fallbacks.shift() || "";
  if (!src) return "";
  const srcset = thumb ? thumbnailSrcset(video, { portrait }) : "";
  const sizes = portrait ? SHORT_THUMB_SIZES : CARD_THUMB_SIZES;
  return (
    `<img src="${escapeHtml(src)}"` +
    (srcset ? ` srcset="${srcset}" sizes="${sizes}"` : "") +
    (fallbacks.length ? ` data-thumb-fallback="${escapeHtml(fallbacks.join("|"))}"` : "") +
    ` alt="" loading="${eager || priority ? "eager" : "lazy"}"` +
    (priority ? ` fetchpriority="high"` : "") +
    ` decoding="async" referrerpolicy="no-referrer" />`
  );
}

/* Thumbnail fallback chain, delegated once for the whole app (cards
   are rendered by home/search/library/channel). On error — or on a
   120x90 load, which is ytimg's placeholder body for a missing
   variant (it answers 404 with that image) — advance to the next
   derived URL; the chain shrinks each step, so it cannot loop. */
let thumbFallbackWired = false;
export function wireThumbFallbacks(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.addEventListener !== "function" || thumbFallbackWired) return;
  thumbFallbackWired = true;
  const advance = (img) => {
    const chain = (img.dataset.thumbFallback || "").split("|").filter(Boolean);
    const next = chain.shift();
    if (!next) {
      delete img.dataset.thumbFallback;
      return;
    }
    if (chain.length) img.dataset.thumbFallback = chain.join("|");
    else delete img.dataset.thumbFallback;
    img.removeAttribute("srcset");
    img.removeAttribute("sizes");
    img.src = next;
  };
  doc.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (img?.tagName !== "IMG") return;
      if (img.dataset?.thumbFallback) {
        advance(img);
        return;
      }
      // Channel avatar: one sized-variant retry, then the initial
      // disc in the same slot. Never a broken img.
      if (img.classList?.contains("yt-chan-ava")) {
        const retry = img.dataset.avatarRetry;
        if (retry) {
          delete img.dataset.avatarRetry;
          img.src = retry;
          return;
        }
        const tmp = doc.createElement("div");
        tmp.innerHTML = initialDisc(img.dataset.avatarName || "");
        const disc = tmp.firstElementChild;
        if (disc) {
          disc.classList.add("loaded");
          img.replaceWith(disc);
        }
      }
    },
    true
  );
  doc.addEventListener(
    "load",
    (e) => {
      const img = e.target;
      // 120x90 is ytimg's missing-variant placeholder; with srcset
      // the reported natural size is density-corrected (113x85 at a
      // 340px slot), so accept the whole placeholder range. Real
      // variants in the chain are >=320px wide.
      if (
        img?.tagName === "IMG" &&
        img.dataset?.thumbFallback &&
        img.naturalWidth > 0 &&
        img.naturalWidth <= 160 &&
        img.naturalHeight <= 120
      ) {
        advance(img);
      }
    },
    true
  );
}
wireThumbFallbacks();

/* Card registry: the last rendered copy of each video, so the
   card menu / queue / DeArrow can act on full data without the
   feed model. Bounded; oldest entries drop first. */
const cardRegistry = new Map();
export function registerCardVideo(video) {
  if (!video?.id) return;
  cardRegistry.delete(video.id);
  cardRegistry.set(video.id, video);
  while (cardRegistry.size > 1000) cardRegistry.delete(cardRegistry.keys().next().value);
}
export function getCardVideo(id) {
  return cardRegistry.get(id) || null;
}
const cardMenuButton = (id) =>
  `<button type="button" class="yt-card-menu" data-card-menu="${escapeHtml(id)}" aria-label="More actions" aria-haspopup="menu">${icon("more", 18)}</button>`;

/** Live right now: backend flag, or the watching-now text real
 *  lockups carry when the badge parse missed the LIVE badge. */
export function isLiveVideo(video) {
  const v = video || {};
  return !!v.isLive || /\bwatching\b/i.test(String(v.publishedTime || "")) ||
    /^live$/i.test(String(v.viewCountText || "").trim());
}

/** One video card (a link to the watch page). */
export function renderVideoCard(video, opts = {}) {
  registerCardVideo(video);
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 720) || v.thumb || "";
  const live = isLiveVideo(v);
  const dur = live ? "LIVE" : v.durationSecs ? formatDuration(v.durationSecs) : "";
  const views = formatViews(v.viewCount);
  const meta =
    opts.meta ??
    [views ? `${views} views` : "", v.publishedTime || ""].filter(Boolean).join(" · ");
  const href = opts.href || `#/watch/${escapeHtml(v.id)}`;
  const progress = opts.progress ?? v.resumeProgress ?? 0;
  const bar =
    progress > 0.005 && progress < 0.995
      ? `<span class="yt-card-progress"><i style="width:${Math.round(progress * 100)}%"></i></span>`
      : "";
  return (
    `<a class="yt-card" href="${href}" data-video-id="${escapeHtml(v.id)}" data-hover-preview>` +
    `<div class="yt-card-thumb">` +
    (thumbImg(v, thumb, { eager: !!opts.eager, priority: opts.priority ?? !!opts.eager }) || `<div class="yt-card-thumb-empty"></div>`) +
    (dur ? `<span class="yt-card-dur${live ? " live" : ""}">${escapeHtml(dur)}</span>` : "") +
    bar +
    `</div>` +
    `<div class="yt-card-body">` +
    channelAvatar(v, "", { eager: !!opts.eager || !!opts.avatarEager }) +
    `<div class="yt-card-text">` +
    `<div class="yt-card-title">${escapeHtml(v.title || "")}</div>` +
    (v.channelName ? `<div class="yt-card-channel">${escapeHtml(v.channelName)}</div>` : "") +
    (meta ? `<div class="yt-card-meta">${escapeHtml(meta)}</div>` : "") +
    `</div>` + cardMenuButton(v.id) + `</div></a>`
  );
}

/** Views label for a card: numeric viewCount in YouTube short
 *  format, else a backend viewCountText ("1.2M views") verbatim.
 *  The current backend model carries only viewCount (Option<u64>,
 *  parsed from viewCountText/secondaryText); the text fallback
 *  covers older disk-cache copies and any future text-only shape.
 *  Returns "" only when neither is present (0 views still shows). */
export function viewsLabel(video) {
  const v = video || {};
  const views = formatViews(v.viewCount);
  if (views) return `${views} views`;
  const text = String(v.viewCountText || "").trim();
  if (!text || /^no views$/i.test(text)) return text ? "0 views" : "";
  return /views?$/i.test(text) ? text : `${text} views`;
}

/** One Shorts card: portrait thumb, title (2 lines), views below. */
export function renderShortCard(video, opts = {}) {
  registerCardVideo(video);
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 480) || v.thumb || "";
  const views = viewsLabel(v);
  return (
    `<a class="yt-short-card" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}" data-hover-preview>` +
    `<div class="yt-short-thumb">` +
    (thumbImg(v, thumb, { portrait: true, eager: !!opts.eager, priority: opts.priority ?? !!opts.eager }) || `<div class="yt-card-thumb-empty"></div>`) +
    `</div>` +
    `<div class="yt-short-title">${escapeHtml(v.title || "")}</div>` +
    (views ? `<div class="yt-short-views yt-card-meta">${escapeHtml(views)}</div>` : "") +
    cardMenuButton(v.id) +
    `</a>`
  );
}

export function isShortsShelf(shelf) {
  const s = shelf || {};
  if (s.kind === "shorts") return true;
  const videos = Array.isArray(s.videos) ? s.videos : [];
  return videos.length > 0 && videos.every((v) => v?.isShort);
}

/** A feed section: normal videos in the 4-across grid, Shorts in
 *  their portrait shelf — exactly one row (SHORTS_ROW_MAX cards,
 *  CSS hides past the row at narrower widths). opts.eagerFirstRow
 *  marks the first two rows eager (the first viewport under the
 *  hero: lazy thumbs there decode-pop after the paint) with the
 *  first row fetchpriority high; opts.eagerAll (feed appends,
 *  painted 2400px ahead of the scroll) makes the whole block
 *  eager so it is decoded before it scrolls into view. */
export function renderShelf(shelf, index = 0, opts = {}) {
  const s = shelf || {};
  const videos = Array.isArray(s.videos) ? s.videos : [];
  if (videos.length === 0) return "";
  if (isShortsShelf(s)) {
    return (
      `<section class="section yt-shelf yt-shorts-shelf">` +
      `<div class="yt-shelf-head"><span class="yt-shorts-mark">${icon("bolt", 16)}</span><h2>Shorts</h2></div>` +
      `<div class="yt-shorts-grid">${videos
        .slice(0, SHORTS_ROW_MAX)
        .map((v, i) => renderShortCard(v, { eager: !!opts.eagerAll || (!!opts.eagerFirstRow && i < SHORTS_ROW_MAX), priority: !!opts.eagerFirstRow && i < 4 }))
        .join("")}</div>` +
      `</section>`
    );
  }
  const title = s.title || "";
  return (
    `<section class="section yt-shelf">` +
    (title ? `<div class="yt-shelf-head"><h2>${escapeHtml(title)}</h2></div>` : "") +
    `<div class="yt-feed-grid">${videos
      .map((v, i) => renderVideoCard(v, { eager: !!opts.eagerAll || (!!opts.eagerFirstRow && i < 8), priority: !!opts.eagerFirstRow && i < 4 }))
      .join("")}</div>` +
    `</section>`
  );
}

/**
 * Continue Watching entries, newest first: local positions first
 * (listContinue is recency-sorted, and an in-app watch is by
 * definition the most recent thing watched — account history has
 * no timestamps to order against), then account-history videos
 * with a resume point that are not already there. Local time wins
 * for the same video. Pure; unit tested.
 * (Before: history first, local appended — with 4+ history items
 * a just-watched video never reached the visible row, so Continue
 * Watching looked frozen while History updated.)
 * history: backend Video[] (resumeProgress 0..1 when known).
 * local: listContinue() entries {id,title,channelName,thumb,t,durationSecs,progress}.
 */
export function mergeContinue(history, local, cap = 12) {
  const hist = Array.isArray(history) ? history.filter((v) => v?.id) : [];
  const loc = Array.isArray(local) ? local.filter((e) => e?.id) : [];
  const localById = new Map(loc.map((e) => [e.id, e]));
  const anyProgress = hist.some((v) => typeof v.resumeProgress === "number");
  const picked = anyProgress
    ? hist.filter((v) => v.resumeProgress >= 0.01 && v.resumeProgress < 0.95)
    : hist.slice(0, 8);
  const out = [];
  const seen = new Set();
  // Local first, newest first (see header). History metadata still
  // enriches a local entry when both know the video.
  const histById = new Map(picked.map((v) => [v.id, v]));
  for (const e of loc) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    const h = histById.get(e.id);
    out.push({
      video: {
        id: e.id,
        title: e.title || h?.title || "",
        channelId: e.channelId || h?.channelId || "",
        channelName: e.channelName || h?.channelName || "",
        channelThumbnails: Array.isArray(e.channelThumbnails) && e.channelThumbnails.length
          ? e.channelThumbnails
          : Array.isArray(h?.channelThumbnails) ? h.channelThumbnails : [],
        thumbnails: e.thumb ? [{ url: e.thumb, width: 480, height: 270 }]
          : Array.isArray(h?.thumbnails) ? h.thumbnails : [],
        durationSecs: e.durationSecs || h?.durationSecs || 0,
      },
      progress: e.progress || 0,
      t: Math.floor(e.t || 0),
      durationSecs: e.durationSecs || h?.durationSecs || 0,
    });
    if (out.length >= cap) return out;
  }
  for (const v of picked) {
    if (seen.has(v.id)) continue;
    seen.add(v.id);
    const l = localById.get(v.id);
    // History items often carry no channel avatar; the local
    // resume entry for the same video may. Borrow it.
    const video =
      (!Array.isArray(v.channelThumbnails) || !v.channelThumbnails.length) &&
      Array.isArray(l?.channelThumbnails) && l.channelThumbnails.length
        ? { ...v, channelId: v.channelId || l.channelId || "", channelThumbnails: l.channelThumbnails }
        : v;
    const durationSecs = v.durationSecs || l?.durationSecs || 0;
    const progress = l?.progress > 0 ? l.progress : v.resumeProgress || 0;
    const t = l?.t > 0 ? Math.floor(l.t) : progress > 0 && durationSecs ? Math.floor(progress * durationSecs) : 0;
    out.push({ video, progress, t, durationSecs });
    if (out.length >= cap) return out;
  }
  return out;
}

/**
 * Home-return merge: fresh local positions (newest first) in front,
 * then whatever the session/disk row already held. Returning Home
 * after watching must show the just-watched video first — reusing
 * the session row as-is (or stable-appending behind it) froze the
 * row at whatever it held when Home was left. Pure.
 */
export function mergeContinueRecency(existing, local, cap = 12) {
  const out = mergeContinue([], local, cap);
  // Local resume entries carry no channel avatar (watch positions
  // never stored one), so a just-watched card shadowed the disk /
  // session copy that had it and painted the initial disc instead
  // (home audit 2026-12-26: Continue c0/c1 initial discs while the
  // disk copy held avatars). Borrow the missing display fields
  // from the existing entry for the same video; the fresh local
  // position/progress still wins.
  const existingById = new Map(
    (Array.isArray(existing) ? existing : [])
      .map((e) => [e?.video?.id || e?.id, e?.video || e])
      .filter(([id]) => id),
  );
  for (const e of out) {
    const prev = existingById.get(e.video.id);
    if (!prev) continue;
    if (!e.video.channelThumbnails?.length && prev.channelThumbnails?.length) {
      e.video.channelThumbnails = prev.channelThumbnails;
    }
    if (!e.video.channelId && prev.channelId) e.video.channelId = prev.channelId;
    if (!e.video.channelName && prev.channelName) e.video.channelName = prev.channelName;
    if (!e.video.thumbnails?.length && prev.thumbnails?.length) e.video.thumbnails = prev.thumbnails;
    if (!e.video.title && prev.title) e.video.title = prev.title;
  }
  const seen = new Set(out.map((e) => e.video.id));
  for (const e of Array.isArray(existing) ? existing : []) {
    const id = e?.video?.id || e?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(e.video ? e : mergeContinue([], [e], 1)[0]);
    if (out.length >= cap) break;
  }
  return out;
}

/** Continue Watching section from mergeContinue entries: a single
 *  row only (4 across at desktop width; yt.css hides past the row
 *  at narrower breakpoints) with AniFam's sec-link "See more" on
 *  the right of the head, opening the full History list. */
/**
 * Refresh merge for Continue Watching that never swaps what is
 * already on screen: existing entries keep their order (progress /
 * resume point / title refreshed from the newest source), history
 * and local entries that are new append after them. The old
 * history-first merge reordered the row when account history
 * landed ~600ms after first paint (fix4 harness: [500,501] became
 * [900,901,500,902] with a node replace + page jump). Pure.
 */
export function mergeContinueStable(existing, history, local, cap = 12) {
  const fresh = mergeContinue(history, local, cap);
  const freshById = new Map(fresh.map((e) => [e.video.id, e]));
  const out = [];
  const seen = new Set();
  for (const e of Array.isArray(existing) ? existing : []) {
    const id = e?.video?.id || e?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(freshById.get(id) || e);
    if (out.length >= cap) return out;
  }
  for (const e of fresh) {
    if (seen.has(e.video.id)) continue;
    seen.add(e.video.id);
    out.push(e);
    if (out.length >= cap) break;
  }
  return out;
}

/* Continue Watching disk copy: the row as last painted, so a cold
   start paints the final row (same items, same order) instead of
   local-only items that history then swaps. Epoch-stamped like the
   home session; incognito never reads or writes it. */
export const CONTINUE_DISK_KEY = "youtube.continue-disk.v1";
export function readContinueDisk(store, epoch) {
  try {
    const raw = store?.getItem(CONTINUE_DISK_KEY);
    const data = raw ? JSON.parse(raw) : null;
    if (!data || data.epoch !== epoch || !Array.isArray(data.entries)) return [];
    return data.entries.filter((e) => e?.video?.id);
  } catch {
    return [];
  }
}
export function writeContinueDisk(store, epoch, entries) {
  try {
    const trimmed = (Array.isArray(entries) ? entries : []).slice(0, 12).map((e) => ({
      video: {
        id: e.video.id, title: e.video.title || "",
        channelId: e.video.channelId || "",
        channelName: e.video.channelName || "",
        channelThumbnails: (e.video.channelThumbnails || []).slice(0, 2),
        thumbnails: (e.video.thumbnails || []).slice(0, 2),
        durationSecs: e.video.durationSecs || 0,
      },
      progress: e.progress || 0, t: Math.floor(e.t || 0),
      durationSecs: e.durationSecs || 0,
    }));
    store?.setItem(CONTINUE_DISK_KEY, JSON.stringify({ epoch, entries: trimmed }));
  } catch { /* disk copy is best-effort */ }
}

export const CONTINUE_ROW_MAX = 4;
export function renderContinueShelf(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return "";
  // Accept both mergeContinue entries and plain local entries.
  const norm = list.map((e) =>
    e.video ? e : { video: { id: e.id, title: e.title, channelId: e.channelId || "", channelName: e.channelName, channelThumbnails: Array.isArray(e.channelThumbnails) ? e.channelThumbnails : [], thumbnails: e.thumb ? [{ url: e.thumb, width: 480, height: 270 }] : [], durationSecs: e.durationSecs }, progress: e.progress || 0, t: Math.floor(e.t || 0) }
  );
  const cards = norm
    .slice(0, CONTINUE_ROW_MAX)
    .map((e) =>
      renderVideoCard(e.video, {
        href: `#/watch/${escapeHtml(e.video.id)}${e.t > 0 ? `?t=${e.t}` : ""}`,
        progress: e.progress,
        eager: true,
        priority: true,
        avatarEager: true,
      })
    )
    .join("");
  return (
    `<section class="section yt-shelf yt-continue">` +
    `<div class="yt-shelf-head"><h2>Continue watching</h2>` +
    `<a class="sec-link" href="#/history">See more</a></div>` +
    `<div class="yt-feed-grid">${cards}</div></section>`
  );
}

/* --------------------- first-paint skeleton ----------------------- */
// One home-shaped skeleton at the final geometry, shared by the
// boot splash (index.html, same markup), the cold no-cache paint
// and the Continue Watching placeholder: hero / chips / continue
// / feed at their settled tops and card heights (card body with
// the 36px avatar disc + reserved text block), so content
// replaces it in place instead of shifting the page. The old
// skeletonHome (yt-shell) had no chips or continue row at all:
// boot splash -> skeleton -> home moved everything twice.
const skCard = () =>
  `<div class="yt-card sk"><div class="sk-thumb yt-sk-card-thumb"></div>` +
  `<div class="yt-card-body"><div class="yt-sk-ava"></div>` +
  `<div class="yt-card-text"><div class="sk-line"></div><div class="sk-line short"></div></div></div></div>`;

/** Continue Watching placeholder shelf: final head + card geometry,
 *  replaced in place when account history lands (or removed when
 *  it settles empty). Carries .yt-continue so paintContinue finds
 *  and replaces it like a painted row. */
export function renderContinuePlaceholder() {
  return (
    `<section class="section yt-shelf yt-continue yt-continue-placeholder" aria-hidden="true">` +
    `<div class="yt-shelf-head"><h2>Continue watching</h2><span class="sec-link">See more</span></div>` +
    `<div class="yt-feed-grid">${skCard().repeat(CONTINUE_ROW_MAX)}</div></section>`
  );
}

/**
 * Reserve the Continue Watching row on the first paint? Known
 * entries paint for real; with none known yet, reserve only
 * while account history is still in flight for a signed-in user
 * (it usually brings the row). Signed out / incognito / history
 * settled: no reserve, so no shelf paints and vanishes. boot.js
 * makes the same call pre-paint for the boot splash from the
 * disk copies. Pure.
 */
export function shouldReserveContinue({ signedIn = false, incognito = false, knownCount = 0, historyPending = false } = {}) {
  if (incognito || knownCount > 0) return false;
  return !!signedIn && !!historyPending;
}

/** Cold home skeleton (no disk/session paint): the boot splash
 *  geometry, continue row only when it will exist. */
export function renderHomeSkeleton({ reserveContinue = false } = {}) {
  return (
    `<div class="yt-home">` +
    `<div class="hero sk"><div class="hero-info"><div class="sk-line wide"></div><div class="sk-line"></div><div class="sk-line short"></div></div></div>` +
    `<div class="yt-chips-wrap"><div class="yt-chips">${`<span class="sk-chip"></span>`.repeat(6)}</div></div>` +
    `<div id="yt-home-feed">` +
    (reserveContinue ? renderContinuePlaceholder() : "") +
    `<section class="section yt-shelf"><div class="yt-feed-grid">${skCard().repeat(4)}</div></section>` +
    `</div></div>`
  );
}

/** The quick first-paint thumb (widest backend variant up to 720,
 *  same pick as bestThumbnail) with its declared size, so the focal
 *  crop can be set before the natural size is known. */
export function heroQuickThumb(video) {
  const thumbs = (Array.isArray(video?.thumbnails) ? video.thumbnails : []).filter((t) => t?.url);
  if (!thumbs.length) return null;
  const under = thumbs.filter((t) => (t.width || 0) <= 720);
  const pick = under.length
    ? under.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a))
    : thumbs[thumbs.length - 1];
  return { url: pick.url, width: Number(pick.width) || 0, height: Number(pick.height) || 0 };
}

/** Hero markup for the slides; mountHome drives rotation. */
export function renderHero(slides) {
  const list = Array.isArray(slides) ? slides : [];
  if (!list.length) return "";
  const first = list[0];
  // First backdrop inline: the hero paints with its art in the same
  // frame as its title, not empty-then-fade when wireHero runs.
  // Crop position comes from the declared size (heroThumbCrop), so
  // a 4:3 letterboxed thumb is not framed like a 16:9 one.
  const quick = heroQuickThumb(first);
  const crop = heroThumbCrop(quick?.width, quick?.height);
  return (
    `<section class="hero" id="yt-hero" aria-label="Featured">` +
    `<div class="hero-bg on"${quick ? ` style="background-image:url(&quot;${escapeHtml(quick.url)}&quot;);background-size:cover;background-position:${crop.backgroundPosition}"` : ""}></div><div class="hero-bg"></div>` +
    // Readability shade (inline: hero CSS lives in styles.css /
    // yt.css, owned elsewhere). The stylesheet ::after already
    // darkens from the left; this adds the bottom band the title,
    // meta and buttons sit in, plus a soft top edge for the dots,
    // so bright thumbs stay readable without hiding the art.
    `<div class="hero-shade" aria-hidden="true" style="position:absolute;inset:0;pointer-events:none;background:linear-gradient(0deg,rgba(8,6,10,0.62) 0%,rgba(8,6,10,0.28) 34%,transparent 58%),linear-gradient(180deg,rgba(8,6,10,0.22) 0%,transparent 22%)"></div>` +
    `<div class="hero-info"><div id="yt-hero-info" style="text-shadow:0 1px 14px rgba(0,0,0,0.55),0 1px 3px rgba(0,0,0,0.65)">${renderHeroInfo(first)}</div></div>` +
    (list.length > 1
      ? `<div class="hero-ctrl">` +
        `<button type="button" class="hero-nav" id="yt-hero-prev" aria-label="Previous featured">${icon("chevronLeft", 18)}</button>` +
        `<button type="button" class="hero-nav" id="yt-hero-next" aria-label="Next featured">${icon("chevronRight", 18)}</button>` +
        `<div class="hero-dots">${list
          .map((_, i) => `<button type="button" class="hero-dot${i === 0 ? " on" : ""}" data-hero-dot="${i}" aria-label="Featured ${i + 1}"></button>`)
          .join("")}</div></div>`
      : "") +
    `</section>`
  );
}

export function renderHeroInfo(video) {
  const v = video || {};
  const views = formatViews(v.viewCount);
  const meta = [v.channelName || "", views ? `${views} views` : "", v.publishedTime || ""]
    .filter(Boolean)
    .join(" · ");
  const dur = v.durationSecs ? formatDuration(v.durationSecs) : "";
  return (
    `<div class="meta"><span class="pill accent">Featured</span>` +
    (dur ? `<span class="pill">${escapeHtml(dur)}</span>` : "") +
    (v.isLive ? `<span class="pill">Live</span>` : "") +
    `</div>` +
    `<h1>${escapeHtml(v.title || "")}</h1>` +
    (meta ? `<p>${escapeHtml(meta)}</p>` : "") +
    `<div class="btns"><a class="btn primary" href="#/watch/${escapeHtml(v.id)}">${icon("play", 16)} Watch now</a>` +
    (v.channelId ? `<a class="btn" href="#/channel/${escapeHtml(v.channelId)}">Channel</a>` : "") +
    `</div>`
  );
}

/**
 * Featured backdrop plan, best first. The feed only carries small
 * thumbnails (360px), which stretch badly over the hero (AniFam
 * geometry: full content width x clamp(300px,46vh,420px), so the
 * backdrop is scaled to ~1600px+ wide); ytimg serves the same
 * frame larger by video id. Rung order is by real picture width:
 *   maxresdefault 1280x720  16:9
 *   hq720          720x404  16:9
 *   sddefault      640x480  4:3, 16:9 picture letterboxed inside
 *   hqdefault      480x360  4:3, letterboxed the same way
 *   mqdefault      320x180  16:9
 * hq720 outranks sddefault (wider, and no black bars to crop
 * around) — the old chain had them swapped and accepted the first
 * >=640px answer, so sd won whenever maxres was missing. The
 * widest backend variant (uncapped: a 1920 variant beats maxres)
 * is interleaved at its declared width, ahead of a same-width
 * letterboxed rung. Pure; the loader verifies natural sizes
 * (ytimg answers a 120x90 placeholder for a missing rung).
 */
export const HERO_THUMB_RUNGS = [
  { name: "maxresdefault", width: 1280, height: 720 },
  { name: "hq720", width: 720, height: 404 },
  { name: "sddefault", width: 640, height: 480 },
  { name: "hqdefault", width: 480, height: 360 },
  { name: "mqdefault", width: 320, height: 180 },
];

export function heroThumbPlan(video) {
  const v = video || {};
  const id = normalizeVideoId(v.id);
  const plan = /^[\w-]{6,20}$/.test(id)
    ? HERO_THUMB_RUNGS.map((r) => ({ url: `https://i.ytimg.com/vi/${id}/${r.name}.jpg`, width: r.width, height: r.height, source: r.name }))
    : [];
  const thumbs = (Array.isArray(v.thumbnails) ? v.thumbnails : []).filter((t) => t?.url);
  if (thumbs.length) {
    const widest = thumbs.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a));
    // A backend URL that is just a rung again (sqp params aside)
    // adds no probe worth making.
    const bare = (u) => String(u).split("?")[0];
    if (!plan.some((p) => bare(p.url) === bare(widest.url))) {
      const entry = {
        url: widest.url,
        width: Number(widest.width) || 0,
        height: Number(widest.height) || 0,
        source: "backend",
      };
      // Insert by declared width; unknown width goes last. On a
      // tie the backend (usually true 16:9) precedes the rung.
      const at = entry.width > 0 ? plan.findIndex((p) => p.width <= entry.width) : -1;
      if (at === -1) plan.push(entry);
      else plan.splice(at, 0, entry);
    }
  }
  return plan;
}

/** Candidate URLs only, best first (heroThumbPlan without sizes). */
export function heroThumbCandidates(video) {
  return heroThumbPlan(video).map((p) => p.url);
}

/**
 * Focal crop for a backdrop of the given natural size in the hero
 * box. background-size:cover never stretches; it scales to the
 * hero width and crops vertically, so position-y decides which
 * slice shows. AniFam frames its (16:9) banners at center 25%.
 * A 4:3 sd/hq thumb carries the 16:9 picture letterboxed between
 * black bars, so the same picture slice sits lower in the file
 * and needs a larger position-y or the top bar and a cut title
 * band show. Solved directly: place the picture's focal line
 * (32% down the picture, faces/title text territory; 22% for
 * portrait) at 42% of the hero height. heroAspect is the hero
 * box width/height (~3.6 at desktop, ~2 in a narrow window).
 * Blur-fill was rejected: the two stacked layers are the
 * crossfade pair and a background layer cannot be blurred alone,
 * so cover-crop is the honest fill at every rung. Pure.
 */
export function heroThumbCrop(width, height, heroAspect = 3.6) {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (!w || !h) return { backgroundSize: "cover", backgroundPosition: "50% 25%", letterboxed: false };
  const aspect = w / h;
  const letterboxed = aspect > 1.2 && aspect < 1.45;
  let focal = aspect < 1 ? 0.22 : 0.32;
  if (letterboxed) {
    const pictureFrac = Math.min(1, (w * 9) / 16 / h); // 16:9 picture inside the 4:3 file
    focal = (1 - pictureFrac) / 2 + 0.32 * pictureFrac;
  }
  const r = heroAspect / aspect; // scaled image height / hero height under cover
  // r near or below 1: almost no vertical crop, position barely
  // matters and the solve is unstable — keep AniFam's 25%.
  const y = r <= 1.08 ? 0.25 : Math.min(0.45, Math.max(0.12, (0.42 - focal * r) / (1 - r)));
  return {
    backgroundSize: "cover",
    backgroundPosition: `50% ${Math.round(y * 100)}%`,
    letterboxed,
  };
}

/**
 * Pick the winner from probed natural sizes: widest real picture
 * wins (cover scales by width, so width is sharpness), aspect
 * closeness to 16:9 breaks ties (a true 640x360 beats letterboxed
 * 640x480). ytimg's 120x90 placeholder for a missing rung is
 * rejected outright — painting it is the low-res flash. Pure.
 */
export function pickHeroThumb(probes) {
  const real = (Array.isArray(probes) ? probes : []).filter((p) => p && p.width > 120 && p.height > 0);
  if (!real.length) return null;
  const aspectGap = (p) => Math.abs(p.width / p.height - 16 / 9);
  return real.reduce((best, p) =>
    p.width > best.width || (p.width === best.width && aspectGap(p) < aspectGap(best)) ? p : best
  );
}

/**
 * Probe a plan best-first with probe(entry) -> {width,height}|null
 * (natural size), stopping as soon as nothing later can beat the
 * best real answer on width — typically 1 probe (maxres hit) or 2
 * (placeholder, then hq720). A downgraded answer (natural below
 * its rung) does not stop the walk, so the widest natural wins.
 */
export async function resolveHeroThumb(plan, probe) {
  const list = Array.isArray(plan) ? plan : [];
  const seen = [];
  for (let i = 0; i < list.length; i++) {
    const natural = await probe(list[i]).catch(() => null);
    if (natural?.width > 120) seen.push({ ...list[i], width: natural.width, height: natural.height });
    const best = pickHeroThumb(seen);
    const nextWidth = list[i + 1]?.width || 0;
    if (best && best.width >= nextWidth) return best;
  }
  return pickHeroThumb(seen);
}

const heroThumbCache = new Map(); // key -> Promise<entry|null>
const heroThumbResolved = new Map(); // key -> entry|null, once settled
const heroThumbKey = (video) => normalizeVideoId(video?.id) || heroQuickThumb(video)?.url || "";

/** Probe one URL and wait for decode, so a crossfade to it never
 *  starts on an undecoded (blank/blurry) layer. */
function probeHeroImage(entry) {
  return new Promise((resolve) => {
    const img = new Image();
    img.decoding = "async";
    const timer = setTimeout(() => resolve(null), 6000);
    img.onload = async () => {
      try { await img.decode?.(); } catch { /* loaded is enough */ }
      clearTimeout(timer);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => { clearTimeout(timer); resolve(null); };
    img.src = entry.url;
  });
}

/**
 * Resolves the best real backdrop for a slide as
 * {url,width,height,source} (natural size), or null when every
 * rung is a placeholder/error (caller keeps the quick thumb).
 * Cached per video; preload and paint share the one walk.
 */
export function loadHeroThumbBest(video) {
  const key = heroThumbKey(video);
  if (heroThumbCache.has(key)) return heroThumbCache.get(key);
  const promise = resolveHeroThumb(heroThumbPlan(video), probeHeroImage)
    .then((best) => { heroThumbResolved.set(key, best); return best; })
    .catch(() => { heroThumbResolved.set(key, null); return null; });
  heroThumbCache.set(key, promise);
  return promise;
}

/** Settled best backdrop if already known, else undefined. Lets a
 *  slide paint straight at best res with no quick-then-upgrade. */
export function peekHeroThumb(video) {
  const key = heroThumbKey(video);
  return heroThumbResolved.has(key) ? heroThumbResolved.get(key) : undefined;
}

/** Best backdrop URL only ("" when none is real). */
export function loadHeroThumb(video) {
  return loadHeroThumbBest(video).then((best) => best?.url || "");
}

/** Which chip is selected for the plain home feed: "All" when the
 *  backend lists it (Custom feed sits before it on youtube.com but
 *  is not the feed being shown), else the first chip. */
export function defaultChipIndex(chips) {
  const list = Array.isArray(chips) ? chips : [];
  const all = list.findIndex((c) => /^all$/i.test((c.label || "").trim()));
  return all >= 0 ? all : 0;
}

/** Chip row; chips carry backend continuation tokens. */
export function renderChips(chips, activeIndex = defaultChipIndex(chips)) {
  const list = Array.isArray(chips) ? chips : [];
  if (!list.length) return "";
  return (
    `<div class="yt-chips-wrap">` +
    `<div class="yt-chips" role="tablist" aria-label="Feed filters">` +
    list
      .map((c, i) => {
        const label = c.label || "";
        const plus = /custom feed/i.test(label) ? `<span class="yt-chip-plus">${icon("plus", 14)}</span>` : "";
        return `<button type="button" class="yt-chip${i === activeIndex ? " active" : ""}" role="tab" aria-selected="${i === activeIndex}" data-chip-index="${i}" data-chip-params="${escapeHtml(c.params || "")}">${plus}<span>${escapeHtml(label)}</span></button>`;
      })
      .join("") +
    `</div>` +
    `<button type="button" class="yt-chips-next" id="yt-chips-next" aria-label="More filters" hidden>${icon("chevronRight", 18)}</button>` +
    `</div>`
  );
}

/* ------------------------- feed rhythm ---------------------------- */
// Home rhythm: 3-4 rows of normal videos (12 then 16 cards at the
// 4-across grid, alternating), then exactly one row of Shorts
// (SHORTS_ROW_MAX cards, CSS trims to the row at narrower widths),
// repeating. Backend shelves arrive in YouTube's order with Shorts
// shelves wherever YouTube put them, so videos are pooled by type
// and emitted in rhythm order instead: normal videos keep their
// relative order, Shorts keep theirs, surplus Shorts wait for the
// next row (never two rows at once), and a partial video block or
// partial Shorts row waits in the buffer for the next continuation
// page instead of leaving a gap row. The gap is counted in normal
// CARDS since the last Shorts row (sinceShorts), not in blocks: a
// titled shelf or a partial flush of a few videos must not unlock
// a Shorts row, which is how back-to-back Shorts sections used to
// appear (flush emitted every buffered Shorts row in a row, and
// any video block, however small, reset the gate). Titled shelves
// (topic rows from YouTube) keep their title and place: pending
// loose videos flush ahead of them and their cards count toward
// the gap. State lives per chip (mountHome), so infinite scroll,
// chip switches and session restore continue the pattern
// mid-stream; flush=true (end of feed, or a failed page) emits
// the buffered normals and at most ONE Shorts row after them —
// surplus Shorts that would need a second consecutive row are
// skipped, never stacked. Pure; tested.
export const FEED_VIDEO_BLOCKS = [12, 16]; // 3 rows, then 4 rows, at 4 across
/** Minimum normal cards (3 rows) between two Shorts rows. */
export const MIN_NORMALS_BETWEEN_SHORTS = FEED_VIDEO_BLOCKS[0];

/** Dedupe key for a video id: bare id, so a Short cached under a
 *  prefixed entityId and later served bare is still one video. */
export function seenKey(id) {
  return normalizeVideoId(id);
}

export function createFeedRhythm() {
  return {
    normals: [], shorts: [], block: 0,
    sinceShorts: 0, // normal cards emitted since the last Shorts row
    shortsRows: 0, // Shorts rows emitted in this chip session
    seen: new Set(),
  };
}

/** Mark ids as already shown (Continue Watching, restored feed)
 *  in a rhythm and/or chip state, and purge them from the rhythm
 *  buffers so a buffered copy cannot paint later either. */
export function markSeen(rhythm, state, ids) {
  const keys = new Set([...(ids || [])].filter(Boolean).map(seenKey));
  if (!keys.size) return;
  for (const key of keys) {
    rhythm?.seen?.add(key);
    state?.seen?.add(key);
  }
  if (rhythm) {
    rhythm.normals = rhythm.normals.filter((v) => !keys.has(seenKey(v.id)));
    rhythm.shorts = rhythm.shorts.filter((v) => !keys.has(seenKey(v.id)));
  }
}

/* Persistent seen registry, per auth epoch + chip. The chip
 * state's seen set used to be rebuilt on every repaint / session
 * restore / disk adopt, and a restore that dropped the model
 * HTML (size cap) restarted from page 1 with page 2's token —
 * the same sets then painted again 4-5 times on the real feed
 * while mock tests (single mount, no restore) stayed green.
 * The registry object IS the state's seen set, so every merge
 * updates it and no repaint can lose it. Bounded. */
/** Stable seen-registry key: auth epoch + chip label only. The
 *  chip INDEX used to be in the key, so the All chip moving index
 *  between a disk paint and the fresh page (or a label pad) reset
 *  the registry and the top set painted again after scroll. */
export function homeSeenKey(epoch, label) {
  return `${epoch}:${String(label || "").trim().toLowerCase()}`;
}
const homeSeenRegistry = new Map();
export function persistentSeenFor(key) {
  const k = String(key || "default");
  if (!homeSeenRegistry.has(k)) homeSeenRegistry.set(k, new Set());
  const set = homeSeenRegistry.get(k);
  while (set.size > 6000) set.delete(set.values().next().value);
  return set;
}
export function clearHomeSeenRegistry() { homeSeenRegistry.clear(); }

export function planFeedBlocks(shelves, rhythm, { flush = false } = {}) {
  const r = rhythm || createFeedRhythm();
  r.shortsRows = r.shortsRows || 0;
  const blocks = [];
  const emitVideos = (videos, title = "") => {
    if (!videos.length) return;
    blocks.push({ kind: "videos", title, videos });
    r.sinceShorts += videos.length;
  };
  const emitShorts = (videos) => {
    if (!videos.length) return;
    blocks.push({ kind: "shorts", title: "Shorts", videos });
    r.sinceShorts = 0;
    r.shortsRows++;
  };
  const shortsReady = () =>
    r.shorts.length >= SHORTS_ROW_MAX && r.sinceShorts >= MIN_NORMALS_BETWEEN_SHORTS;
  const drain = () => {
    for (;;) {
      // An eligible Shorts row goes before the next video block,
      // so the gap stays 12/16 instead of growing by another block.
      if (shortsReady()) {
        emitShorts(r.shorts.splice(0, SHORTS_ROW_MAX));
        continue;
      }
      // A titled/partial segment already emitted part of the gap:
      // top it up to exactly 3 rows from the pool, then the waiting
      // Shorts row, instead of a full block making the gap 5+ rows.
      if (
        r.shorts.length >= SHORTS_ROW_MAX &&
        r.sinceShorts > 0 &&
        r.sinceShorts < MIN_NORMALS_BETWEEN_SHORTS &&
        r.normals.length >= MIN_NORMALS_BETWEEN_SHORTS - r.sinceShorts
      ) {
        emitVideos(r.normals.splice(0, MIN_NORMALS_BETWEEN_SHORTS - r.sinceShorts));
        r.block++;
        continue;
      }
      const size = FEED_VIDEO_BLOCKS[r.block % FEED_VIDEO_BLOCKS.length];
      // Release normal rows immediately, Shorts supply or not.
      // Holding a full block for a Shorts row that lags a page
      // behind left a half-screen blank at the scroll bottom for
      // seconds on the real feed (v1.3.1 video); the Shorts row
      // inserts at the next eligible point instead, so the gap
      // can exceed 4 rows but the feed never stalls or blanks.
      if (r.normals.length >= size) {
        emitVideos(r.normals.splice(0, size));
        r.block++;
        continue;
      }
      // Partial pool: release whole rows now rather than holding
      // them for the next page (same blank-bottom stall). The
      // remainder (< one row) waits; sinceShorts counts cards,
      // so the Shorts gate is unaffected.
      const rows = Math.floor(r.normals.length / 4) * 4;
      if (rows >= 4 && r.sinceShorts >= MIN_NORMALS_BETWEEN_SHORTS) {
        emitVideos(r.normals.splice(0, rows));
        continue;
      }
      // Shorts lagging the other way: a near-full Shorts row with
      // the gap already met paints instead of waiting for 7.
      if (r.shorts.length >= 4 && r.sinceShorts >= MIN_NORMALS_BETWEEN_SHORTS && r.normals.length < 4) {
        emitShorts(r.shorts.splice(0, SHORTS_ROW_MAX));
        continue;
      }
      return;
    }
  };
  for (const shelf of Array.isArray(shelves) ? shelves : []) {
    const s = shelf || {};
    const videos = (Array.isArray(s.videos) ? s.videos : []).filter(
      (v) => v?.id && !r.seen.has(seenKey(v.id)) && r.seen.add(seenKey(v.id))
    );
    if (!videos.length) continue;
    const title = String(s.title || "").trim();
    if (isShortsShelf(s) || /^shorts$/i.test(title)) {
      r.shorts.push(...videos);
    } else if (title) {
      // Titled row keeps its place: loose videos ahead of it flush
      // as their own (possibly partial) block, Shorts inside it
      // join the pool, the titled normals emit as one block (capped
      // at 4 rows; the rest rejoins the pool so one huge titled
      // shelf cannot stretch the gap between Shorts rows). Their
      // cards count toward the gap like any other normals.
      drain();
      emitVideos(r.normals.splice(0));
      if (shortsReady()) emitShorts(r.shorts.splice(0, SHORTS_ROW_MAX));
      r.shorts.push(...videos.filter((v) => v.isShort));
      const titled = videos.filter((v) => !v.isShort);
      emitVideos(titled.slice(0, FEED_VIDEO_BLOCKS[1]), title);
      if (titled.length > FEED_VIDEO_BLOCKS[1]) {
        r.normals.unshift(...titled.slice(FEED_VIDEO_BLOCKS[1]));
      }
    } else {
      for (const v of videos) (v.isShort ? r.shorts : r.normals).push(v);
    }
    // No drain per shelf: the whole batch pools first, so a Shorts
    // shelf late in the page still lands between the video blocks
    // ahead of it. Titled shelves drain their segment (above).
  }
  drain();
  if (flush) {
    // End of feed: normals all emit in rhythm chunks, one Shorts
    // row between chunks once the 3-row gap is met. After the last
    // normals, at most one final Shorts row (full or partial) —
    // and only when some normals precede it since the last row, or
    // no Shorts row has shown yet. Surplus Shorts that would stack
    // a second consecutive row are skipped (merged away), which is
    // the back-to-back sections fix at flush/end-of-feed.
    while (r.normals.length) {
      if (shortsReady()) {
        emitShorts(r.shorts.splice(0, SHORTS_ROW_MAX));
        continue;
      }
      const size = FEED_VIDEO_BLOCKS[r.block % FEED_VIDEO_BLOCKS.length];
      emitVideos(r.normals.splice(0, size));
      r.block++;
    }
    if (r.shorts.length && (r.sinceShorts > 0 || r.shortsRows === 0)) {
      emitShorts(r.shorts.splice(0, SHORTS_ROW_MAX));
    }
    r.shorts.length = 0; // skipped: no normals left to separate rows
  }
  return blocks;
}

/** Rhythm blocks as section HTML. Only the first block's first row
 *  is eager, and only when the caller says this paint is the top
 *  of the page (appended pages stay lazy). */
export function renderFeedBlocks(blocks, opts = {}) {
  return (Array.isArray(blocks) ? blocks : [])
    .map((b, i) =>
      renderShelf(
        { title: b.title, kind: b.kind === "shorts" ? "shorts" : undefined, videos: b.videos },
        i,
        { eagerFirstRow: !!opts.eagerFirstShelf && i === 0, eagerAll: !!opts.eagerAll }
      )
    )
    .filter(Boolean)
    .join("");
}

/** Feed sections HTML in home rhythm. Pass opts.rhythm (per chip)
 *  to continue the pattern across continuation pages; without one
 *  the shelves render standalone and flush, so nothing is held. */
export function renderFeedShelves(shelves, opts = {}) {
  const rhythm = opts.rhythm || createFeedRhythm();
  const blocks = planFeedBlocks(shelves, rhythm, { flush: opts.flush ?? !opts.rhythm });
  return renderFeedBlocks(blocks, opts);
}

/** The whole home page. opts.rhythm/flush thread the rhythm state
 *  mountHome keeps for continuation pages. opts.feedHtml (session
 *  restore) is the stored model HTML: the page shelves are NOT
 *  re-ingested into a throwaway rhythm and re-rendered only to be
 *  replaced, which also kept scroll-restore height/paint timing
 *  at the mercy of a second, discarded layout. */
export function renderHomePage(page, continueEntries = [], opts = {}) {
  const p = page || {};
  const shelves = Array.isArray(p.shelves) ? p.shelves : [];
  const slides = heroSlides(p);
  const rendered = opts.feedHtml != null
    ? stripPaintClasses(opts.feedHtml)
    : renderFeedShelves(shelves, {
        eagerFirstShelf: true,
        rhythm: opts.rhythm,
        flush: opts.flush,
      });
  // Shelves that only buffered (e.g. a Shorts row waiting for its
  // video block) are not an empty feed: the sentinel/loadMore
  // chain fills the rhythm from the continuation.
  const hasVideos = shelves.some((s) => (s?.videos || []).length);
  const body =
    rendered ||
    (hasVideos
      ? ""
      : emptyState({ iconName: "compass", title: "No videos to show", sub: "The feed came back empty. Try again in a moment." }));
  return (
    `<div class="yt-home">` +
    renderHero(slides) +
    renderChips(p.chips) +
    `<div id="yt-home-feed">${renderContinueShelf(continueEntries) || (opts.continuePlaceholder ? renderContinuePlaceholder() : "")}${body}</div>` +
    `<div id="yt-home-sentinel" class="yt-feed-sentinel" aria-hidden="true"></div>` +
    `<div id="yt-home-status" class="yt-feed-status" role="status"></div>` +
    `</div>`
  );
}

/* --------------------------- hover preview -------------------------- */
// Resting on a card plays a muted preview inside its thumbnail,
// youtube.com style: a short delay, one preview at a time, stops
// the moment the pointer leaves, no layout shift (the video is
// absolutely positioned over the thumbnail). The stream is the
// cheapest the backend resolves (yt_preview, <=360p, video-only
// when adaptive); if it cannot load the thumbnail simply stays.

const PREVIEW_DELAY_MS = 650;
const previewCache = new Map(); // videoId -> Promise<url|null>

function previewUrl(api, videoId) {
  if (!previewCache.has(videoId)) {
    if (previewCache.size > 60) previewCache.clear();
    previewCache.set(
      videoId,
      (async () => {
        try {
          const stream = await api.preview(videoId);
          if (!stream?.url) return null;
          const proxied = await api.streamProxy(stream);
          return proxied?.videoUrl || proxied?.hlsUrl || stream.url;
        } catch {
          return null;
        }
      })()
    );
  }
  return previewCache.get(videoId);
}

/* Hover intent, two stages on the same card:
   - 150ms rest: prefetch the watch data (metadata + streams) so
     the click shares that one request instead of starting it.
     Max 2 concurrent through the gate; leaving before the rest
     cancels the intent, leaving after it started lets it finish
     into the watch cache. Keyboard focus prefetches too.
   - 650ms rest: the muted inline preview, as before.
   Wiring is pointerover/pointerout delegation on the root, once
   per root, so cards added by infinite scroll / chip switches /
   other pages (library, channel import this) need no re-wiring.
   One preview at a time across the whole app. */
const PREFETCH_DELAY_MS = 150;
const prefetchGate = createPrefetchGate({ maxConcurrent: 2, delayMs: PREFETCH_DELAY_MS });
const hoverWiredRoots = new WeakSet();
const hoverBackends = new WeakMap();

let previewTimer = null;
let previewActive = null; // {card, video}
let previewGeneration = 0;

function stopPreview() {
  previewGeneration++;
  clearTimeout(previewTimer);
  previewTimer = null;
  if (previewActive) {
    previewActive.video.pause();
    previewActive.video.removeAttribute("src");
    previewActive.video.load();
    previewActive.video.remove();
    previewActive.card.classList.remove("previewing");
    previewActive = null;
  }
}

async function startPreview(card, backend) {
  const gen = ++previewGeneration;
  const videoId = card.dataset.videoId;
  const thumbBox = card.querySelector(".yt-card-thumb, .yt-short-thumb");
  if (!videoId || !thumbBox || !backend?.preview) return;
  const url = await previewUrl(backend, videoId);
  if (!url || gen !== previewGeneration || !card.isConnected || !card.matches(":hover")) return;
  stopPreview();
  previewGeneration = gen;
  const video = document.createElement("video");
  video.className = "yt-preview-video";
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.preload = "auto";
  video.src = url;
  thumbBox.append(video);
  previewActive = { card, video };
  video.addEventListener(
    "playing",
    () => {
      if (previewActive?.video === video) card.classList.add("previewing");
    },
    { once: true }
  );
  video.addEventListener("error", () => {
    // A cached preview URL can expire; drop it so the next
    // hover mints a fresh stream instead of failing forever.
    previewCache.delete(videoId);
    if (previewActive?.video === video) stopPreview();
  });
  try {
    await video.play();
  } catch {
    previewCache.delete(videoId);
    if (previewActive?.video === video) stopPreview();
  }
}

function prefetchIntent(card, backend, immediate = false) {
  const videoId = card?.dataset?.videoId;
  if (!videoId || !backend?.prefetchWatch) return;
  // Same arguments mountWatch passes, so the click hits this entry.
  // When the watch payload lands, warm the proxy + upstream for the
  // start stream too, so the click's first frame does not pay the
  // register + TLS + first-range round trips serially.
  const run = () =>
    Promise.resolve(backend.prefetchWatch(videoId, state.maxHeight, state.sponsorBlock))
      .then((watch) => { if (watch?.streams) prewarmStream(backend, watch.streams); })
      .catch(() => {});
  if (immediate) run();
  else prefetchGate.intent(videoId, run);
}

function onCardEnter(card, backend) {
  prefetchIntent(card, backend);
  if (document.body.classList.contains("reduce-motion")) return;
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => startPreview(card, backend), PREVIEW_DELAY_MS);
}

function onCardLeave(card) {
  prefetchGate.cancel(card.dataset.videoId);
  clearTimeout(previewTimer);
  previewTimer = null;
  if (previewActive?.card === card) stopPreview();
  else previewGeneration++;
}

export function wireHoverPreview(root, { api, onSave } = {}) {
  wireCardMenus(root, { api, onSave });
  const backend = api || (typeof window !== "undefined" ? window.youtube : null);
  if (!root || !backend || (!backend.preview && !backend.prefetchWatch)) return () => {};
  hoverBackends.set(root, backend);
  if (!hoverWiredRoots.has(root)) {
    hoverWiredRoots.add(root);
    const cardOf = (e) => {
      const card = e.target?.closest?.("[data-hover-preview]");
      return card && root.contains(card) ? card : null;
    };
    root.addEventListener("pointerover", (e) => {
      const card = cardOf(e);
      if (!card || card.contains(e.relatedTarget)) return;
      onCardEnter(card, hoverBackends.get(root));
    });
    root.addEventListener("pointerout", (e) => {
      const card = cardOf(e);
      if (!card || card.contains(e.relatedTarget)) return;
      onCardLeave(card);
    });
    root.addEventListener("focusin", (e) => {
      const card = cardOf(e);
      if (card) prefetchIntent(card, hoverBackends.get(root));
    });
    root.addEventListener("pointerdown", (e) => {
      const card = cardOf(e);
      if (card) prefetchIntent(card, hoverBackends.get(root), true);
    });
  }
  return stopPreview;
}

/**
 * Removes paintPage's fade classes from stored model HTML. Captured
 * after paintPage, the HTML carries `img-fade` without `loaded`;
 * restored verbatim, paintPage skips those imgs and loaded thumbs
 * stay at opacity 0 — black cards with titles. Pure.
 */
export function stripPaintClasses(html) {
  return String(html || "")
    .replace(/class="img-fade loaded"/g, 'class=""')
    .replace(/class="img-fade"/g, 'class=""')
    .replace(/ img-fade loaded"/g, '"')
    .replace(/ img-fade"/g, '"')
    .replace(/class="([^"]*?) loaded"/g, 'class="$1"');
}


/* --------------------- continuation chain (pure) -------------------- */
// The feed must never silently end while YouTube still hands out a
// continuation token. Three dead ends used to break that: the disk
// paint carries no token (tokens are never persisted) and a fresh
// page arriving after the user scrolled was dropped by the repaint
// guard, token and all; a short append left the sentinel inside
// the observer margin, which never re-fires without a crossing;
// and an all-duplicate page recursed with no cap. The pure pieces
// below are what mountHome drives, so the chain is testable.

export const MAX_EMPTY_PAGES = 12;
export const MAX_CHAIN_PAGES = 20;

/** Merge one continuation page into a chip state: dedupe against
 *  everything already shown, rotate the token. A backend handing
 *  back the token just used would loop forever, so that reads as
 *  sameToken (caller offers a manual retry instead of ending
 *  silently). Mutates state.seen / state.continuation. Pure-ish. */
export function mergeHomePage(state, next, usedToken) {
  if (usedToken) (state.usedTokens ||= new Set()).add(usedToken);
  // Add to seen as we filter: a video repeated across shelves of
  // the SAME page (or under a prefixed Shorts entityId) must not
  // pass twice just because neither copy was seen before the page.
  let added = 0;
  const shelves = (next?.shelves || [])
    .map((sh) => ({
      ...sh,
      videos: (sh.videos || []).filter((v) => {
        if (!v?.id || state.seen.has(seenKey(v.id))) return false;
        state.seen.add(seenKey(v.id));
        added++;
        return true;
      }),
    }))
    .filter((sh) => sh.videos.length);
  const token = next?.continuation || null;
  const sameToken = !!token && token === usedToken;
  state.continuation = token && !sameToken ? token : null;
  return { shelves, added, sameToken, continuation: state.continuation };
}

/** A fresh first page landing behind a paint that has no token
 *  (disk copy, or a session whose token was consumed): adopt its
 *  continuation and hand back the fresh shelves the paint does not
 *  already show, so scrolling continues instead of dead-ending at
 *  the cached copy. No-op when the state already has a token. */
export function adoptFreshHome(state, fresh) {
  if (!state || state.continuation || !fresh?.continuation) {
    return { adopted: false, shelves: [] };
  }
  const shelves = (fresh.shelves || [])
    .map((sh) => ({
      ...sh,
      videos: (sh.videos || []).filter((v) => {
        if (!v?.id || state.seen.has(seenKey(v.id))) return false;
        state.seen.add(seenKey(v.id));
        return true;
      }),
    }))
    .filter((sh) => sh.videos.length);
  state.continuation = fresh.continuation;
  return { adopted: true, shelves };
}

/** Consecutive fresh-seed reseeds that painted nothing before a
 *  manual button replaces the auto chain (never a silent end). */
export const MAX_RESEED_STREAK = 3;

/** Consecutive fresh seeds suppressed whole because every seed
 *  id is still in the DOM (never repaint a visible duplicate).
 *  Anti-starvation is another fresh-seed fetch — a new browse
 *  usually rotates the top set / token — not a repaint, so this
 *  budget is wider than MAX_RESEED_STREAK; a user scroll or a
 *  paint resets it, and the button ends it (never silence). */
export const MAX_SUPPRESSED_RESEEDS = 6;

/** After an append: chain the next page while the sentinel is
 *  still near (observer will not re-fire) or nothing painted, but
 *  cap consecutive empty pages and offer a manual button instead
 *  of burning tokens in a silent loop. A dead continuation is
 *  not the end of the feed (youtube.com never ends): "reseed"
 *  re-requests a fresh home browse / chip page for a new token,
 *  capped by reseedStreak so a broken backend ends in a button,
 *  never silence. Painted + sentinel far waits for the scroll;
 *  loadMore reseeds when the sentinel fires. */
export function nextLoadAction({ painted, continuation, emptyStreak, sentinelNear, chainStreak = 0, reseedStreak = 0, suppressedStreak = 0 }) {
  if (!continuation) {
    if (suppressedStreak > 0) {
      // Whole seed still in the DOM: fetch a fresh seed again
      // instead of repainting duplicates, up to the budget.
      if (suppressedStreak >= MAX_SUPPRESSED_RESEEDS) return "button";
      return !painted || sentinelNear ? "reseed" : "idle";
    }
    if (reseedStreak >= MAX_RESEED_STREAK) return "button";
    return !painted || sentinelNear ? "reseed" : "idle";
  }
  if (!painted && emptyStreak >= MAX_EMPTY_PAGES) return "button";
  if ((!painted || sentinelNear) && chainStreak >= MAX_CHAIN_PAGES) return "button";
  if (!painted || sentinelNear) return "chain";
  return "idle";
}

/** A real user scroll (wheel/touch/pointer/key, never a
 *  programmatic anchor restore) earns a fresh chain budget:
 *  the chain cap exists to stop a silent token-burning loop,
 *  not to stall a user actively scrolling at the bottom behind
 *  a "Load more" flash. Resets chainStreak; when the cap had
 *  already stalled the feed (chainCapped, button showing) it
 *  also clears the empty/reseed/suppressed streaks like the
 *  button click does and returns true so the caller can
 *  auto-continue when the sentinel is near. Pure. */
export function noteUserScroll(state) {
  if (!state) return false;
  const capped = !!state.chainCapped;
  state.chainStreak = 0;
  if (capped) {
    state.chainCapped = false;
    state.emptyStreak = 0;
    state.reseedStreak = 0;
    state.suppressedStreak = 0;
  }
  return capped;
}

/** Merge a fresh-seed page (token exhausted: re-requested home
 *  browse or chip params) into a chip state. The fresh page
 *  usually repeats the top set: dedupe eats it and the chain
 *  continues on its new token. Only when the seed is ALL
 *  duplicates AND brings no new token (none, or one already
 *  used) is seen relaxed for the fresh seed alone — a new
 *  dedupe epoch, so the seed paints once and later pages
 *  dedupe inside the epoch instead of starving forever.
 *
 *  `domIds` are the ids still in the DOM (materialised cards,
 *  virtual spacers, Continue Watching, hero). The relaxed epoch
 *  is seeded with them, so a seed card the user can still see
 *  is NEVER repainted as a duplicate further down (the audit
 *  found 39). When the whole seed is still in the DOM nothing
 *  paints and seen/rhythm/usedTokens stay untouched: the
 *  result carries needsFreshSeed so the caller fetches a fresh
 *  seed again (anti-starvation by fetch, not by repaint),
 *  bounded by MAX_SUPPRESSED_RESEEDS in nextLoadAction. */
export function mergeReseedPage(state, fresh, domIds = null) {
  state.usedTokens ||= new Set();
  const token = fresh?.continuation || null;
  const tokenReused = !!token && state.usedTokens.has(token);
  const domKeys = new Set([...(domIds || [])].filter(Boolean).map(seenKey));
  // A card in the DOM but somehow not in seen (hero/continue)
  // must not repeat in the grid either.
  for (const key of domKeys) state.seen.add(key);
  const seedIds = [];
  for (const sh of fresh?.shelves || []) {
    for (const v of sh.videos || []) if (v?.id) seedIds.push(v.id);
  }
  const suppressedDom = new Set(seedIds.map(seenKey).filter((k) => domKeys.has(k))).size;
  const take = () => {
    let added = 0;
    const shelves = (fresh?.shelves || [])
      .map((sh) => ({
        ...sh,
        videos: (sh.videos || []).filter((v) => {
          if (!v?.id || domKeys.has(seenKey(v.id)) || state.seen.has(seenKey(v.id))) return false;
          state.seen.add(seenKey(v.id));
          added++;
          return true;
        }),
      }))
      .filter((sh) => sh.videos.length);
    return { shelves, added };
  };
  let { shelves, added } = take();
  let relaxed = false;
  if (!added && (!token || tokenReused)) {
    // Relax only what can actually paint: seed ids no longer
    // in the DOM. Whole seed still visible -> no repaint, no
    // epoch reset; the caller fetches a fresh seed instead.
    const paintable = new Set(seedIds.map(seenKey).filter((k) => !domKeys.has(k)));
    if (!paintable.size) {
      state.continuation = null;
      return {
        shelves: [], added: 0, relaxed: false, suppressedDom,
        needsFreshSeed: true, continuation: null,
      };
    }
    relaxed = true;
    state.seen.clear();
    for (const key of domKeys) state.seen.add(key);
    state.usedTokens.clear();
    if (state.rhythm) {
      state.rhythm.seen?.clear();
      for (const key of domKeys) state.rhythm.seen?.add(key);
      state.rhythm.normals = [];
      state.rhythm.shorts = [];
    }
    ({ shelves, added } = take());
  }
  // A reused token with new videos painted would cycle the
  // chain through duplicate pages; drop it and reseed again.
  state.continuation = token && (!tokenReused || relaxed) ? token : null;
  return {
    shelves, added, relaxed, suppressedDom,
    needsFreshSeed: false, continuation: state.continuation,
  };
}

/** Shorts supply: backend home shelves may carry no Shorts for
 *  pages at a time, so the rhythm starves and no Shorts row
 *  paints on a long scroll. The seedless Shorts feed
 *  (yt_shorts_feed) supplies the pool instead: items map to
 *  short cards, dedupe against everything shown/buffered, and
 *  wait in the rhythm buffer for the next eligible row. Pure
 *  merge; mountHome drives the fetch behind the paint. */
export function ingestShortsSupply(state, feed) {
  const supply = (state.shortsSupply ||= { continuation: null, exhausted: false, fetching: false, dupStreak: 0 });
  supply.continuation = feed?.continuation || null;
  if (!supply.continuation) supply.exhausted = true;
  const rhythm = (state.rhythm ||= createFeedRhythm());
  let added = 0;
  for (const item of Array.isArray(feed?.items) ? feed.items : []) {
    if (!item?.id) continue;
    const key = seenKey(item.id);
    if (state.seen.has(key) || rhythm.seen.has(key)) continue;
    state.seen.add(key);
    rhythm.seen.add(key);
    rhythm.shorts.push({
      id: normalizeVideoId(item.id),
      title: item.title || "",
      channelId: item.channelId || "",
      channelName: item.channelName || "",
      thumbnails: item.thumbnails || [],
      channelThumbnails: item.channelThumbnails || [],
      viewCount: item.viewCount ?? null,
      isShort: true,
    });
    added++;
  }
  supply.dupStreak = added ? 0 : (supply.dupStreak || 0) + 1;
  return added;
}

/* ------------------------------- mount ------------------------------ */

function skeletonFeedOnly() {
  // Final card geometry (skCard), so the append skeleton occupies
  // exactly the height the arriving cards will: no scroll jump
  // when it is swapped out at the feed bottom.
  return `<section class="section yt-feed-skeleton"><div class="yt-feed-grid">${skCard().repeat(8)}</div></section>`;
}

/* ------------------- in-place repaint (no flicker) ------------------ */
// A repaint (explicit reload, online retry, session restore over a
// painted home, chip return) used to replace root.innerHTML
// wholesale: every thumbnail <img> was recreated, so even
// HTTP-cached thumbs decode-flashed and the feed blanked for a
// frame. Instead the new tree is built detached and every card
// whose video id is already painted is transplanted into it —
// same node, same img element — with text/badge/progress updated
// and the thumb src touched only when it actually changed. New
// cards paint fresh; vanished cards drop with the old tree.

/** Which old card each new card reuses, by kind+id, in order.
 *  Pure: keys are "cont:<id>" / "feed:<id>" / "short:<id>". */
export function planCardReuse(oldKeys, newKeys) {
  const queues = new Map();
  (oldKeys || []).forEach((key, i) => {
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(i);
  });
  return (newKeys || []).map((key) => {
    const queue = queues.get(key);
    return queue && queue.length ? queue.shift() : -1;
  });
}

const cardKind = (el) =>
  el.closest?.(".yt-continue") ? "cont" : el.classList?.contains("yt-short-card") ? "short" : "feed";
const cardKey = (el) => `${cardKind(el)}:${el.dataset.videoId}`;

function syncImg(oldImg, newImg) {
  if (!oldImg || !newImg) return;
  let srcChanged = false;
  for (const attr of ["src", "srcset", "sizes", "data-thumb-fallback", "loading", "fetchpriority"]) {
    const next = newImg.getAttribute(attr);
    if (oldImg.getAttribute(attr) === next) continue;
    if (attr === "src") srcChanged = true;
    if (next == null) oldImg.removeAttribute(attr);
    else oldImg.setAttribute(attr, next);
  }
  // A changed src must re-run the fade wiring (the old load
  // listener was once-only); an unchanged src keeps its loaded
  // state, so no opacity restart.
  if (srcChanged) oldImg.classList.remove("img-fade", "loaded");
}

function updateCardInPlace(oldCard, newCard) {
  if (oldCard.tagName === "A" && newCard.tagName === "A") {
    const href = newCard.getAttribute("href");
    if (href && oldCard.getAttribute("href") !== href) oldCard.setAttribute("href", href);
  }
  const previewing = oldCard.classList.contains("previewing");
  oldCard.className = newCard.className + (previewing ? " previewing" : "");
  // Text block: replace only when its structure changed (channel
  // or meta line appeared/vanished); otherwise update in place.
  const oldText = oldCard.querySelector(".yt-card-text");
  const newText = newCard.querySelector(".yt-card-text");
  if (oldText && newText) {
    const shape = (el) => [...el.children].map((c) => c.className).join("|");
    if (shape(oldText) !== shape(newText)) oldText.innerHTML = newText.innerHTML;
    else [...oldText.children].forEach((el, i) => {
      if (el.textContent !== newText.children[i].textContent) el.textContent = newText.children[i].textContent;
    });
  }
  for (const sel of [".yt-short-title", ".yt-short-views"]) {
    const a = oldCard.querySelector(sel), b = newCard.querySelector(sel);
    if (a && b && a.textContent !== b.textContent) a.textContent = b.textContent;
  }
  // Thumbnail img: reuse the element; swap the whole thumb box
  // content only when an img appears where there was none (or
  // the reverse), keeping any live preview video.
  const oldThumb = oldCard.querySelector(".yt-card-thumb, .yt-short-thumb");
  const newThumb = newCard.querySelector(".yt-card-thumb, .yt-short-thumb");
  if (oldThumb && newThumb) {
    const oldImg = oldThumb.querySelector("img");
    const newImg = newThumb.querySelector("img");
    if (oldImg && newImg) syncImg(oldImg, newImg);
    else if (newImg && !oldImg) oldThumb.prepend(newImg);
    else if (oldImg && !newImg) oldImg.remove();
    // Duration badge + progress bar follow the new card.
    for (const sel of [".yt-card-dur", ".yt-card-progress"]) {
      const a = oldThumb.querySelector(sel), b = newThumb.querySelector(sel);
      if (a && b) { a.className = b.className; a.innerHTML = b.innerHTML; }
      else if (b) oldThumb.append(b);
      else if (a) a.remove();
    }
  }
  // Channel avatar: same-kind update, else swap the node.
  const oldAva = oldCard.querySelector(".yt-chan-ava, .yt-initial");
  const newAva = newCard.querySelector(".yt-chan-ava, .yt-initial");
  if (oldAva && newAva) {
    if (oldAva.tagName === "IMG" && newAva.tagName === "IMG") syncImg(oldAva, newAva);
    else if (oldAva.outerHTML !== newAva.outerHTML) oldAva.replaceWith(newAva);
  }
  return oldCard;
}

/**
 * Transplant painted cards (and the hero backdrop layers, when
 * the slide is the same) from oldRoot into the detached newRoot.
 * Returns { reused, total } card counts.
 */
export function transplantHomeCards(oldRoot, newRoot) {
  if (!oldRoot?.querySelectorAll || !newRoot?.querySelectorAll) return { reused: 0, total: 0 };
  const oldCards = [...oldRoot.querySelectorAll(".yt-card[data-video-id], .yt-short-card[data-video-id]")];
  const newCards = [...newRoot.querySelectorAll(".yt-card[data-video-id], .yt-short-card[data-video-id]")];
  const plan = planCardReuse(oldCards.map(cardKey), newCards.map(cardKey));
  let reused = 0;
  newCards.forEach((newCard, i) => {
    const oldCard = plan[i] >= 0 ? oldCards[plan[i]] : null;
    if (!oldCard) return;
    updateCardInPlace(oldCard, newCard);
    newCard.replaceWith(oldCard);
    reused++;
  });
  // Hero backdrop: same slide -> keep the painted layers (the
  // hi-res upgrade already landed there); a new slide paints its
  // own inline backdrop as before.
  const oldHero = oldRoot.querySelector("#yt-hero");
  const newHero = newRoot.querySelector("#yt-hero");
  const slideHref = (hero) => hero?.querySelector(".hero-info .btn.primary")?.getAttribute("href") || "";
  if (oldHero && newHero && slideHref(oldHero) && slideHref(oldHero) === slideHref(newHero)) {
    const oldBgs = [...oldHero.querySelectorAll(".hero-bg")];
    const newBgs = [...newHero.querySelectorAll(".hero-bg")];
    oldBgs.forEach((bg, i) => { if (newBgs[i]) newBgs[i].replaceWith(bg); });
  }
  return { reused, total: newCards.length };
}

/** paintPage's img-fade wiring, scoped to a subtree: appends used
 *  to call paintPage(root), rescanning every img in the feed on
 *  every page (a long frame that grew with the feed). */
export function fadeNewImgs(scope) {
  if (!scope?.querySelectorAll) return;
  scope.querySelectorAll("img:not(.img-fade)").forEach((img) => {
    img.classList.add("img-fade");
    const done = () => img.classList.add("loaded");
    if (img.complete) done();
    else {
      img.addEventListener("load", done, { once: true });
      img.addEventListener("error", () => { img.classList.add("img-broken"); done(); }, { once: true });
    }
  });
}

/** Append section HTML to the feed, returning the new nodes so
 *  fade/DeArrow work scopes to them instead of the whole feed. */
function appendFeedHtml(feed, html) {
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  const nodes = [...tmp.children];
  feed.append(...nodes);
  nodes.forEach((node) => fadeNewImgs(node));
  return nodes;
}

/* Home session: leaving Home and coming back within the session
   restores the exact feed — active chip, every chip's loaded
   pages and continuation, Continue Watching — with no skeleton
   and no refetch paint. The router restores the scroll position
   on back/forward. A background refresh still runs (bridge SWR);
   it repaints only when the user is at the top of the default
   chip and has not interacted, so a restored place is never
   yanked away. Stamped with the auth epoch: sign-in/out/switch
   drops it. Cold start paints the disk copy instead (yt-cache). */
let homeSession = null;
const HOME_SESSION_MAX_HTML = 2000000;

export function clearHomeSession() {
  homeSession = null;
}

function diskStore() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Mounts the home view into `root`. Returns a cleanup function. */
export async function mountHome(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  const epoch = getCacheEpoch();
  if (homeSession && homeSession.epoch !== epoch) homeSession = null;
  const session = homeSession;
  const isCurrent = () => !disposed && (deps.isCurrent ? deps.isCurrent() : true);

  let continueEntries = isIncognito()
    ? [] // incognito: no account or local Continue Watching
    : mergeContinueRecency(
        session?.continueEntries?.length
          ? session.continueEntries
          : readContinueDisk(diskStore(), epoch),
        listContinue());
  let page = session?.page || readDiskCache(diskStore(), HOME_DISK_KEY) || null;
  let paintedFromDisk = !session && !!page;
  let disposed = false;
  let interacted = false; // chip switch / load-more since this mount
  let loading = false;
  let activeChip = 0;
  let defaultIndex = 0;
  let states = new Map(); // chip index -> {html, continuation, seen, rhythm}
  let renderCleanups = [];
  let virtual = null; // bounded DOM window over #yt-home-feed
  // Scroll anchor for session restore: the first card at/under the
  // viewport top plus its offset, captured on unmount. A raw
  // scrollTop does not survive restore — model HTML re-materialises
  // every card, content-visibility estimates (320/470px) replace
  // the exact spacer heights, and Continue Watching may insert
  // above — so the same pixel lands on a different card. The
  // anchor re-aligns the same card to the same offset instead.
  // Only back/forward (or same-hash preserve) restores the place;
  // a fresh Home click starts at the top of the restored feed.
  let historyPending = !isIncognito() && !!api.history;
  const reserveContinue = () => shouldReserveContinue({
    signedIn: !!deps.signedIn, incognito: isIncognito(),
    knownCount: continueEntries.length, historyPending,
  });
  let restoreAnchor = deps.restoreScroll === false ? null : session?.anchor || null;
  let anchorApplied = false;
  let userScrolled = false; // wheel/touch/key since mount: stop re-aligning

  const feedEl = () => root.querySelector("#yt-home-feed");
  const statusEl = () => root.querySelector("#yt-home-status");
  const seenOf = (shelves) => {
    const seen = new Set();
    for (const s of shelves || []) for (const v of s.videos || []) if (v?.id) seen.add(seenKey(v.id));
    return seen;
  };
  // Continue Watching ids actually rendered (one row): seeded into
  // the feed's seen sets so the same video does not repeat in the
  // grid below, on this paint or any continuation page.
  const continueIds = () =>
    continueEntries.slice(0, CONTINUE_ROW_MAX).map((e) => e.video?.id || e.id).filter(Boolean);
  const seenKeyFor = (index) =>
    homeSeenKey(epoch, page?.chips?.[index]?.label || `chip${index}`);
  const heroIds = () => heroSlides(page).map((v) => v.id).filter(Boolean);

  function captureAnchor() {
    try {
      const view = root.closest("#view");
      const feed = feedEl();
      if (!view || !feed || !(view.scrollTop > 0)) return null;
      const viewTop = view.getBoundingClientRect().top;
      // Binary search: card tops are monotonic in DOM order, and a
      // linear scan forced a rect read on every card above the
      // viewport on each append (a long frame deep in the feed).
      const cards = [...feed.querySelectorAll("[data-video-id]")]
        .filter((el) => !el.closest(".yt-continue"));
      let lo = 0, hi = cards.length - 1, found = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const rect = cards[mid].getBoundingClientRect();
        if (rect.height && rect.bottom > viewTop) { found = { el: cards[mid], rect }; hi = mid - 1; }
        else lo = mid + 1;
      }
      if (found) {
        return { videoId: found.el.dataset.videoId, offset: Math.round(found.rect.top - viewTop), scrollTop: view.scrollTop };
      }
      return { videoId: null, offset: 0, scrollTop: view.scrollTop };
    } catch {
      return null;
    }
  }

  function applyAnchor() {
    if (!restoreAnchor || userScrolled || disposed) return false;
    try {
      const view = root.closest("#view");
      const feed = feedEl();
      if (!view || !feed) return false;
      const el = restoreAnchor.videoId
        ? feed.querySelector(`[data-video-id="${String(restoreAnchor.videoId).replace(/["\\]/g, "\\$&")}"]`)
        : null;
      if (el) {
        const delta = el.getBoundingClientRect().top - view.getBoundingClientRect().top - restoreAnchor.offset;
        if (Math.abs(delta) > 1) view.scrollTop += delta;
      } else if (restoreAnchor.scrollTop) {
        view.scrollTop = restoreAnchor.scrollTop;
      }
      anchorApplied = true;
      return true;
    } catch {
      return false;
    }
  }
  // Append/virtual-refresh anchor: heights above the viewport can
  // change when content-visibility estimates resolve or cards
  // dematerialise, which made the scroll jump on append. Capture
  // the first visible card before, re-align it after.
  function restoreToAnchor(anchor) {
    if (!anchor?.videoId || disposed) return;
    try {
      const view = root.closest("#view");
      const feed = feedEl();
      if (!view || !feed) return;
      const el = feed.querySelector(`[data-video-id="${String(anchor.videoId).replace(/["\\]/g, "\\$&")}"]`);
      if (!el) return;
      const delta = el.getBoundingClientRect().top - view.getBoundingClientRect().top - anchor.offset;
      if (Math.abs(delta) > 1) view.scrollTop += delta;
    } catch { /* anchor is best-effort */ }
  }
  const setStatus = (html) => {
    const el = statusEl();
    if (el) el.innerHTML = html || "";
  };

  // Sentinel within the observer's 2400px margin (~2 rows early) of the scroller's
  // bottom edge (or no layout at all, e.g. tests: assume near).
  const sentinelNear = () => {
    const el = root.querySelector("#yt-home-sentinel");
    if (!el?.getBoundingClientRect) return true;
    const view = root.closest("#view");
    const bottom = view?.getBoundingClientRect ? view.getBoundingClientRect().bottom : window.innerHeight;
    return el.getBoundingClientRect().top <= bottom + 2400;
  };

  function paintContinue() {
    if (isIncognito() || activeChip !== defaultIndex) return;
    const anchorBefore = captureAnchor();
    const feed = feedEl();
    if (!feed) return;
    const hero = new Set(heroIds().map(seenKey));
    // History can land with videos already painted in the feed
    // grid. Removing those visible cards (the old dedupe) made
    // the grid reflow under the user — the cache-paint swap.
    // Instead a history entry whose card is on screen in the
    // feed stays only in the feed for this paint (it is marked
    // seen below, and the continue disk copy keeps it for the
    // next cold paint, where the feed excludes it from the
    // start). Off-screen duplicates are still removed.
    const view = root.closest("#view");
    const vr = view?.getBoundingClientRect?.();
    const visibleFeedIds = new Set();
    if (vr) {
      for (const el of feed.querySelectorAll("[data-video-id]")) {
        if (el.closest(".yt-continue")) continue;
        const r = el.getBoundingClientRect();
        if (r.top >= vr.bottom) break; // DOM order: past the viewport
        if (r.height && r.bottom > vr.top) visibleFeedIds.add(seenKey(el.dataset.videoId));
      }
    }
    const inRow = new Set(
      [...(feed.querySelector(".yt-continue")?.querySelectorAll("[data-video-id]") || [])]
        .map((el) => seenKey(el.dataset.videoId)));
    const entries = continueEntries.filter((e) => {
      const key = seenKey(e.video?.id || e.id);
      return !hero.has(key) && !(visibleFeedIds.has(key) && !inRow.has(key));
    });
    const old = feed.querySelector(".yt-continue");
    const html = renderContinueShelf(entries);
    // Stable paint: when the visible ids/order already match, keep
    // the nodes (refresh progress + resume href in place); when the
    // row only grew, append the new cards. Replacing the section
    // re-faded every thumb and shifted the feed below it.
    const visibleIds = entries.slice(0, CONTINUE_ROW_MAX).map((e) => e.video?.id || e.id);
    const domCards = old ? [...old.querySelectorAll("[data-video-id]")] : [];
    const domIds = domCards.map((el) => el.dataset.videoId);
    const sameOrder = domIds.length === visibleIds.length &&
      domIds.every((id, i) => id === visibleIds[i]);
    const prefixOrder = domIds.length > 0 && domIds.length < visibleIds.length &&
      domIds.every((id, i) => id === visibleIds[i]);
    if (old && html && (sameOrder || prefixOrder)) {
      entries.slice(0, domCards.length).forEach((e, i) => {
        const card = domCards[i];
        const t = Math.floor(e.t || 0);
        if (card.tagName === "A") {
          card.setAttribute("href", `#/watch/${e.video?.id || e.id}${t > 0 ? `?t=${t}` : ""}`);
        }
        const bar = card.querySelector(".yt-card-progress i");
        if (bar && e.progress > 0) bar.style.width = `${Math.round(e.progress * 100)}%`;
      });
      if (prefixOrder) {
        const grid = old.querySelector(".yt-feed-grid");
        const extra = renderContinueShelf(entries.slice(domCards.length, CONTINUE_ROW_MAX));
        const tmp = document.createElement("div");
        tmp.innerHTML = extra;
        tmp.querySelectorAll(".yt-card").forEach((c) => grid?.append(c));
      }
    } else if (old && html) {
      // Order changed (or placeholder -> real row): transplant
      // the painted cards into the new section instead of
      // recreating their imgs.
      const tmp = document.createElement("div");
      tmp.innerHTML = html;
      transplantHomeCards(old, tmp);
      old.replaceWith(tmp.firstElementChild);
    } else if (old) {
      // A reserved placeholder stays while history is in flight:
      // render() calls paintContinue right after painting it, and
      // removing it there un-reserved the row (feed jumped up,
      // then back down when history landed).
      if (!(old.classList.contains("yt-continue-placeholder") && historyPending)) old.remove();
    }
    else if (html) feed.insertAdjacentHTML("afterbegin", html);
    if (!isIncognito()) writeContinueDisk(diskStore(), epoch, continueEntries);
    // Account history lands after the feed paint: its videos may
    // already be in the grid/buffers. Mark them seen for every
    // later page and remove the painted duplicates (cards and
    // virtual spacers alike); model HTML is re-purged here on
    // every restore/chip return, so a stored copy cannot resurface.
    const ids = [...continueIds(), ...heroIds()];
    if (ids.length) {
      const st = states.get(defaultIndex);
      if (st) {
        st.rhythm = st.rhythm || createFeedRhythm();
        markSeen(st.rhythm, st, ids);
      }
      const keys = new Set(ids.map(seenKey));
      feed.querySelectorAll("[data-video-id]").forEach((el) => {
        if (el.closest(".yt-continue") || !keys.has(seenKey(el.dataset.videoId))) return;
        if (visibleFeedIds.has(seenKey(el.dataset.videoId))) return; // on screen: never yank
        el.remove();
      });
    }
    fadeNewImgs(feed.querySelector(".yt-continue"));
    // Inserting/replacing Continue Watching shifts everything
    // below it; put the visible card back where it was.
    if (anchorApplied) applyAnchor();
    else restoreToAnchor(anchorBefore);
  }

  // Shorts supply fetch, behind the paint: when the rhythm pool
  // runs low on the default chip, pull the seedless Shorts feed
  // (continuation-chained) so a Shorts row can paint even when
  // backend shelves carry none. One in flight; all-duplicate
  // batches chain a few deep; failure cools down and retries on
  // a later scroll. Never awaited by loadMore: no stall.
  function ensureShortsSupply(chipIndex = activeChip) {
    const st = states.get(chipIndex);
    if (!st || chipIndex !== defaultIndex || disposed || isIncognito()) return;
    if (typeof api.shortsFeed !== "function") return;
    st.rhythm = st.rhythm || createFeedRhythm();
    const supply = (st.shortsSupply ||= { continuation: null, exhausted: false, fetching: false, dupStreak: 0 });
    if (supply.fetching || supply.exhausted) return;
    if (supply.retryAfter && Date.now() < supply.retryAfter) return;
    if (st.rhythm.shorts.length >= SHORTS_ROW_MAX * 2) return;
    supply.fetching = true;
    Promise.resolve()
      .then(() => api.shortsFeed(null, supply.continuation))
      .then((feed) => {
        supply.fetching = false;
        if (disposed) return;
        const added = ingestShortsSupply(st, feed);
        if (added) {
          const html = renderFeedShelves([], { rhythm: st.rhythm, flush: false, eagerAll: true });
          if (html) {
            st.html = (st.html || "") + html;
            if (activeChip === chipIndex && feedEl()) {
              const anchorBefore = captureAnchor();
              const nodes = appendFeedHtml(feedEl(), html);
              virtual?.refresh(true);
              restoreToAnchor(anchorBefore);
              nodes.forEach((node) => applyDeArrow(node));
            }
          }
        }
        // All-duplicate batch: walk the sequence a few deep
        // before resting; a painted row may also have drained
        // the pool below the refill line.
        if (!supply.exhausted && (added || supply.dupStreak < 3)) ensureShortsSupply(chipIndex);
      })
      .catch(() => {
        supply.fetching = false;
        supply.retryAfter = Date.now() + 30000;
      });
  }

  async function loadMore() {
    const chipIndex = activeChip;
    const st = states.get(chipIndex);
    if (!st || loading || disposed) return;
    // Token exhausted is not the end: reseed from a fresh home
    // browse (default chip) or the chip's own params, below.
    const reseeding = !st.continuation;
    if (reseeding && chipIndex !== defaultIndex && !st.params) return;
    interacted = true;
    loading = true;
    setStatus(`<span class="yt-feed-loading">Loading more videos…</span>`);
    // Skeleton row at the feed bottom while the page loads: the
    // scroll bottom must never be a half-screen blank.
    if (feedEl() && !feedEl().querySelector(".yt-feed-skeleton")) {
      feedEl().insertAdjacentHTML("beforeend", skeletonFeedOnly());
    }
    try {
      const usedToken = st.continuation;
      const next = reseeding
        ? chipIndex === defaultIndex
          ? await api.home({ force: true })
          : await api.homeContinue(st.params)
        : await api.homeContinue(usedToken);
      if (disposed) return;
      // Ids still in the DOM (cards, virtual spacers, Continue
      // Watching) plus hero/continue ids: a relaxed reseed must
      // never repaint any of them as a visible duplicate.
      const domIds = reseeding
        ? [
            ...root.querySelectorAll("[data-video-id]"),
          ].map((el) => el.dataset.videoId).concat(heroIds(), continueIds())
        : null;
      const merged = reseeding
        ? mergeReseedPage(st, next, domIds)
        : mergeHomePage(st, next, usedToken);
      const shelves = merged.shelves;
      // Rhythm state carries across pages; at the end of the feed
      // the buffers flush so no video stays held back.
      st.rhythm = st.rhythm || createFeedRhythm();
      const html = renderFeedShelves(shelves, { rhythm: st.rhythm, flush: !st.continuation && !reseeding, eagerAll: true });
      if (html) st.html = (st.html || "") + html; // model HTML, never read back from the bounded DOM
      if (activeChip === chipIndex && feedEl()) {
        if (html) {
          const anchorBefore = captureAnchor();
          feedEl().querySelector(".yt-feed-skeleton")?.remove();
          const nodes = appendFeedHtml(feedEl(), html);
          virtual?.refresh(true);
          restoreToAnchor(anchorBefore);
          nodes.forEach((node) => applyDeArrow(node));
        } else {
          feedEl().querySelector(".yt-feed-skeleton")?.remove();
        }
      }
      for (const k of st.rhythm.seen) st.seen.add(k);
      setStatus("");
      // Keep going while nothing painted (all buffered/deduped)
      // or the sentinel is still within the observer margin: the
      // observer only fires on a crossing, so a short append at
      // the bottom would otherwise stall with a token in hand.
      // Consecutive empty pages are capped; past the cap a manual
      // button continues instead of a silent token-burning loop.
      st.emptyStreak = html ? 0 : (st.emptyStreak || 0) + 1;
      // Whole seed suppressed (still in DOM): the fresh-seed
      // fetch budget governs, not the generic reseed cap.
      if (merged.needsFreshSeed) {
        st.suppressedStreak = (st.suppressedStreak || 0) + 1;
      } else if (html) {
        st.suppressedStreak = 0;
      }
      if (reseeding && !merged.needsFreshSeed) {
        st.reseedStreak = html ? 0 : (st.reseedStreak || 0) + 1;
      }
      if (merged.sameToken) st.continuation = null; // dead token: reseed, never loop it
      ensureShortsSupply(chipIndex);
      const action = nextLoadAction({
        painted: !!html,
        continuation: st.continuation,
        emptyStreak: st.emptyStreak,
        sentinelNear: activeChip === chipIndex && sentinelNear(),
        chainStreak: st.chainStreak || 0,
        reseedStreak: st.reseedStreak || 0,
        suppressedStreak: st.suppressedStreak || 0,
      });
      if (action === "chain" || action === "reseed") {
        st.chainCapped = false;
        st.chainStreak = (st.chainStreak || 0) + 1;
        loading = false;
        if (activeChip === chipIndex) return loadMore();
        return;
      }
      // Remember a chain-cap stall before resetting the streak:
      // the next user scroll auto-continues instead of leaving
      // the "Load more" button sitting at the bottom.
      st.chainCapped = action === "button" && (st.chainStreak || 0) >= MAX_CHAIN_PAGES;
      st.chainStreak = 0;
      if (action === "button" && activeChip === chipIndex) {
        setStatus(`<button type="button" class="yt-more" id="yt-home-retry">Load more videos</button>`);
        statusEl()?.querySelector("#yt-home-retry")?.addEventListener("click", () => {
          st.emptyStreak = 0;
          st.chainStreak = 0;
          st.reseedStreak = 0;
          st.suppressedStreak = 0;
          st.chainCapped = false;
          loadMore();
        });
      }
    } catch (e) {
      if (!disposed) {
        // A failed page must not hide buffered videos: flush the
        // rhythm buffers into the feed, retry continues after them.
        const st2 = states.get(chipIndex);
        const flushed = st2?.rhythm
          ? renderFeedShelves([], { rhythm: st2.rhythm, flush: true })
          : "";
        if (flushed) st2.html = (st2.html || "") + flushed;
        if (activeChip === chipIndex && feedEl()) {
          feedEl().querySelector(".yt-feed-skeleton")?.remove();
          if (flushed) {
            appendFeedHtml(feedEl(), flushed);
            virtual?.refresh(true);
          }
        }
        setStatus(`<button type="button" class="yt-more" id="yt-home-retry">Couldn't load more. Try again</button>`);
        statusEl()?.querySelector("#yt-home-retry")?.addEventListener("click", () => loadMore());
        deps.onError?.(e);
      }
    } finally {
      loading = false;
    }
  }

  // First paint buffered everything (no complete rhythm block
  // yet): pull the next page now instead of waiting for a scroll
  // that has nothing to scroll.
  function maybeFillFeed() {
    const st = states.get(activeChip);
    if (!st || loading || disposed) return;
    if (feedEl()?.querySelector(".yt-shelf:not(.yt-continue) .yt-card, .yt-short-card")) return;
    loadMore();
  }

  function wireChips() {
    root.querySelectorAll("[data-chip-index]").forEach((chip) => {
      chip.addEventListener("click", async () => {
        const index = Number(chip.dataset.chipIndex);
        if (index === activeChip || loading) return;
        interacted = true;
        restoreAnchor = null; // a chosen chip starts at its own top
        // The outgoing chip's model HTML is already kept in its
        // state (the live DOM is a bounded window, not the record).
        activeChip = index;
        root.querySelectorAll("[data-chip-index]").forEach((c) => {
          const on = c === chip;
          c.classList.toggle("active", on);
          c.setAttribute("aria-selected", String(on));
        });
        const feed = feedEl();
        if (!feed) return;
        const cached = states.get(index);
        if (cached) {
          const tmp = document.createElement("div");
          tmp.innerHTML = stripPaintClasses(cached.html) || skeletonFeedOnly();
          transplantHomeCards(feed, tmp);
          feed.replaceChildren(...tmp.children);
          fadeNewImgs(feed);
          paintContinue();
          virtual?.refresh(true);
          applyDeArrow(feed);
          setStatus("");
          ensureShortsSupply(index);
          maybeFillFeed();
          return;
        }
        const params = chip.dataset.chipParams;
        if (!params && paintedFromDisk) {
          // Disk-painted chips carry labels only (tokens are never
          // persisted). Refresh once for the real params, repaint,
          // then take the click the user just made.
          // Keep the disk paint on screen while the real chip
          // params load: blanking to a skeleton and back was a
          // full-feed flicker for one click.
          setStatus(`<span class="yt-feed-loading">Loading…</span>`);
          try {
            const fresh = await api.home({ force: true });
            if (!isCurrent()) return;
            paintedFromDisk = false;
            interacted = false;
            render(fresh);
            paintContinue();
            root.querySelector(`[data-chip-index="${index}"]`)?.click();
          } catch (e) {
            if (!isCurrent()) return;
            setStatus(`<span class="yt-feed-loading">Couldn't load that filter. Try again.</span>`);
            deps.onError?.(e);
          }
          return;
        }
        if (!params) {
          feed.innerHTML = emptyState({ iconName: "compass", title: "Nothing here yet", sub: "This topic has no videos right now." });
          states.set(index, { html: feed.innerHTML, continuation: null, seen: persistentSeenFor(seenKeyFor(index)) });
          return;
        }
        loading = true;
        feed.innerHTML = skeletonFeedOnly();
        setStatus("");
        try {
          const next = await api.homeContinue(params);
          if (disposed || activeChip !== index) return;
          const shelves = next?.shelves || [];
          const rhythm = createFeedRhythm();
          const chipSeen = persistentSeenFor(seenKeyFor(index));
          markSeen(rhythm, null, [...chipSeen]);
          const continuation = next?.continuation || null;
          const html = renderFeedShelves(shelves, {
            eagerFirstShelf: true,
            rhythm,
            flush: !continuation,
          });
          const hasVideos = shelves.some((s) => (s?.videos || []).length);
          // Buffered-only first page: keep the skeleton and let
          // loadMore fill the first rhythm block; model HTML stays
          // empty until real cards land.
          feed.innerHTML =
            html ||
            (hasVideos
              ? skeletonFeedOnly()
              : emptyState({ iconName: "compass", title: "Nothing here yet", sub: "This topic has no videos right now." }));
          for (const k of seenOf(shelves)) chipSeen.add(k);
          for (const k of rhythm.seen) chipSeen.add(k);
          states.set(index, {
            html: html || (hasVideos ? "" : feed.innerHTML),
            continuation,
            seen: chipSeen,
            rhythm,
            params,
          });
          fadeNewImgs(feed);
          loading = false; // let maybeFillFeed pull the next page
          maybeFillFeed();
        } catch (e) {
          if (disposed || activeChip !== index) return;
          feed.innerHTML = errorState({ message: e?.message || "", offline: isOfflineError(e) });
          wireStateActions(feed, { onRetry: () => { states.delete(index); activeChip = -1; chip.click(); } });
        } finally {
          loading = false;
        }
      });
    });
  }

  function render(nextPage, restore = null) {
    renderCleanups.forEach((fn) => fn?.());
    renderCleanups = [];
    page = nextPage;
    defaultIndex = defaultChipIndex(page.chips);
    // Session restore repaints stored model HTML + rhythm states,
    // so the page shelves must not be re-ingested into a rhythm;
    // a fresh paint starts one and flushes only at end of feed.
    // Continue Watching ids are seen from the start, so they never
    // repeat in the grid below (disk-cache paint included).
    const rhythm = restore?.states ? null : createFeedRhythm();
    const defaultSeen = persistentSeenFor(seenKeyFor(defaultIndex));
    // Explicit reload paints a fresh top set: new dedupe
    // generation, or the persistent seen filters the whole
    // fresh page out and the feed starts mid-list.
    if (rhythm && deps.forceRefresh) defaultSeen.clear();
    if (rhythm) markSeen(rhythm, null, [...defaultSeen, ...continueIds(), ...heroSlides(nextPage).map((v) => v.id)]);
    const restoreChip = restore?.states && (restore.activeChip ?? defaultIndex) !== defaultIndex;
    const tmp = document.createElement("div");
    tmp.innerHTML = renderHomePage(
      page,
      restoreChip ? [] : continueEntries,
      {
        rhythm: rhythm || undefined,
        flush: rhythm ? !page.continuation : undefined,
        feedHtml: restore?.states ? restore.feedHtml ?? "" : undefined,
        continuePlaceholder: !restoreChip && reserveContinue(),
      }
    );
    // Merge in place over a painted home (reload / online retry /
    // session restore): painted cards and the hero backdrop are
    // transplanted by video id, so thumbs never reload-flash.
    // Over the boot splash there is nothing to transplant and
    // the skeleton geometry already matches.
    transplantHomeCards(root, tmp);
    root.replaceChildren(tmp.firstElementChild);
    // Home replaces the boot splash / disk paint at the same
    // geometry: the page-enter translate would move every rect
    // for 320ms (the first-load flicker), so home paints still.
    if (root.firstElementChild) root.firstElementChild.dataset.pageEntered = "1";
    paintPage(root);
    // Model HTML excludes Continue Watching (painted separately),
    // so chip/session restore never duplicates or loses it.
    const modelHtml = (() => {
      const feed = feedEl();
      if (!feed) return "";
      const cont = feed.querySelector(".yt-continue");
      const html = cont ? feed.innerHTML.replace(cont.outerHTML, "") : feed.innerHTML;
      return stripPaintClasses(html);
    })();
    if (rhythm) {
      for (const k of seenOf(page.shelves)) defaultSeen.add(k);
      for (const k of continueIds().map(seenKey)) defaultSeen.add(k);
      for (const k of heroIds().map(seenKey)) defaultSeen.add(k);
      for (const k of rhythm.seen) defaultSeen.add(k);
    }
    states =
      restore?.states ||
      new Map([
        [
          defaultIndex,
          {
            html: modelHtml,
            continuation: page.continuation || null,
            seen: defaultSeen,
            rhythm,
            params: page.chips?.[defaultIndex]?.params || "",
          },
        ],
      ]);
    activeChip = restore?.activeChip ?? defaultIndex;
    if (activeChip !== defaultIndex) {
      root.querySelectorAll("[data-chip-index]").forEach((c) => {
        const on = Number(c.dataset.chipIndex) === activeChip;
        c.classList.toggle("active", on);
        c.setAttribute("aria-selected", String(on));
      });
    }
    if (restore?.chipsScrollLeft) {
      const row = root.querySelector(".yt-chips");
      if (row) row.scrollLeft = restore.chipsScrollLeft;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      root.querySelector(".yt-home")?.insertAdjacentHTML("afterbegin", offlineBannerHtml());
    }
    virtual?.destroy();
    virtual = boundFeedDom(feedEl(), { scroller: root.closest("#view") || null, onMaterialize: () => applyDeArrow(feedEl()) });
    renderCleanups.push(() => virtual?.destroy());
    paintContinue();
    // Restore order matters: align the anchor card first, let the
    // virtual window materialise around that position (spacers
    // above/below), then align again — dematerialising changes
    // total height, so a single pre-refresh alignment drifts.
    // One more alignment next frame covers async paint (thumbs,
    // hero, Continue Watching) settling after this synchronous one.
    if (restoreAnchor) {
      applyAnchor();
      virtual?.refresh(true);
      applyAnchor();
      requestAnimationFrame(() => {
        if (disposed) return;
        virtual?.refresh(true);
        applyAnchor();
      });
    } else {
      requestAnimationFrame(() => virtual?.refresh(true));
    }
    const view = root.closest("#view");
    if (view?.addEventListener) {
      const onUserScroll = () => {
        userScrolled = true;
        // Active scrolling earns a fresh chain budget; a feed
        // already stalled at the chain cap auto-continues here
        // instead of flashing "Load more" at the bottom.
        const st = states.get(activeChip);
        if (noteUserScroll(st) && sentinelNear()) {
          setStatus("");
          loadMore();
        }
      };
      const onUserKey = (e) => {
        if (["ArrowDown", "ArrowUp", "PageDown", "PageUp", "End", "Home", " "].includes(e.key)) {
          onUserScroll();
        }
      };
      for (const type of ["wheel", "touchstart", "pointerdown"]) {
        view.addEventListener(type, onUserScroll, { passive: true });
      }
      view.addEventListener("keydown", onUserKey);
      renderCleanups.push(() => {
        for (const type of ["wheel", "touchstart", "pointerdown"]) {
          view.removeEventListener?.(type, onUserScroll);
        }
        view.removeEventListener?.("keydown", onUserKey);
      });
    }
    applyDeArrow(feedEl());
    const slides = heroSlides(page);
    if (slides.length) renderCleanups.push(wireHero(root, slides, deps));
    renderCleanups.push(wireHoverPreview(root, { api, onSave: deps.onSave }));
    renderCleanups.push(wireChipsScroll(root));
    const sentinel = root.querySelector("#yt-home-sentinel");
    if (sentinel && typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver(
        (entries) => {
          if (!entries.some((en) => en.isIntersecting)) return;
          // A fresh crossing means the user scrolled the sentinel
          // back into range: fresh chain budget, then load.
          noteUserScroll(states.get(activeChip));
          loadMore();
        },
        { root: root.closest("#view") || null, rootMargin: "2400px 0px" }
      );
      observer.observe(sentinel);
      renderCleanups.push(() => observer.disconnect());
    }
    wireChips();
    ensureShortsSupply(defaultIndex);
    maybeFillFeed();
  }

  function maybeRepaint(fresh) {
    if (!fresh || fresh === page || !isCurrent()) return;
    const view = root.closest("#view");
    const scrollTop = view ? view.scrollTop : 0;
    // Never yank a restored place, a chosen chip, or loaded pages.
    // The fresh page is in the bridge cache for the next top visit.
    // An explicit reload (forceRefresh) does repaint, keeping the
    // scroll position it had.
    if (!deps.forceRefresh && (interacted || activeChip !== defaultIndex || scrollTop > 80 || states.get(defaultIndex)?.html)) {
      // Repainting would yank the user's place, but dropping the
      // fresh page whole also drops its continuation: a disk paint
      // (no token persisted) then dead-ends at the cached copy.
      // Adopt the token and append only what the paint lacks.
      const st = states.get(defaultIndex);
      if (st) {
        const { adopted, shelves } = adoptFreshHome(st, fresh);
        if (adopted) {
          paintedFromDisk = false;
          page = fresh;
          // Chip params were label-only on the disk paint too.
          root.querySelectorAll("[data-chip-index]").forEach((c) => {
            const chip = (fresh.chips || [])[Number(c.dataset.chipIndex)];
            if (chip?.params) c.dataset.chipParams = chip.params;
          });
          st.rhythm = st.rhythm || createFeedRhythm();
          // Seen must cover Continue Watching too, whichever chip
          // is showing when the fresh page lands.
          markSeen(st.rhythm, st, continueIds());
          const html = renderFeedShelves(shelves, { rhythm: st.rhythm, flush: false, eagerAll: true });
          if (html) {
            st.html = (st.html || "") + html;
            if (activeChip === defaultIndex && feedEl()) {
              const nodes = appendFeedHtml(feedEl(), html);
              virtual?.refresh(true);
              nodes.forEach((node) => applyDeArrow(node));
            }
          }
          ensureShortsSupply(defaultIndex);
          if (activeChip === defaultIndex && sentinelNear()) loadMore();
        }
      }
      return;
    }
    paintedFromDisk = false;
    render(fresh);
    paintContinue();
    if (view && scrollTop > 0) view.scrollTop = scrollTop;
  }

  function saveSession() {
    if (getCacheEpoch() !== epoch || !page) return;
    let htmlChars = 0;
    for (const st of states.values()) htmlChars += st.html?.length || 0;
    const keepPages = htmlChars <= HOME_SESSION_MAX_HTML;
    homeSession = {
      epoch,
      page,
      continueEntries: isIncognito() ? [] : continueEntries,
      activeChip: keepPages ? activeChip : defaultIndex,
      states: keepPages ? states : null,
      feedHtml: keepPages ? states.get(activeChip)?.html || null : null,
      chipsScrollLeft: root.querySelector(".yt-chips")?.scrollLeft || 0,
      anchor: captureAnchor(),
    };
  }

  // Continue watching: account history when signed in, merged with
  // local positions; local only when signed out or history fails.
  // Always ask: sign-in state may not have resolved when Home
  // mounts at boot, and the backend simply errors when signed out.
  const historyPromise =
    api.history && !isIncognito()
      ? api.history().catch(() => null)
      : Promise.resolve(null);
  historyPromise.then((history) => {
    historyPending = false;
    if (!isCurrent() || !root.isConnected) return;
    if (Array.isArray(history)) {
      continueEntries = mergeContinueStable(continueEntries, history, listContinue());
    }
    // Paint even when history failed/empty: a reserved continue
    // placeholder must settle (fill or remove), never stick.
    paintContinue();
  });

  const refresh = api.home({
    force: !!deps.forceRefresh,
    onRefresh: (fresh) => maybeRepaint(fresh),
  });

  if (page) {
    // Session or disk paint: instant, refresh lands behind.
    render(
      page,
      session
        ? {
            states: session.states,
            activeChip: session.activeChip,
            feedHtml: session.feedHtml,
            chipsScrollLeft: session.chipsScrollLeft,
          }
        : null
    );
    refresh
      .then((fresh) => maybeRepaint(fresh))
      .catch(() => {
        // Stale paint stays (offline cache-first), but a disk paint
        // has no continuation: offer the retry instead of a feed
        // that silently ends at the cached copy.
        if (!isCurrent() || states.get(defaultIndex)?.continuation) return;
        const offerRetry = () => {
          setStatus(`<button type="button" class="yt-more" id="yt-home-retry">Couldn't load more. Try again</button>`);
          statusEl()?.querySelector("#yt-home-retry")?.addEventListener("click", () => {
            setStatus(`<span class="yt-feed-loading">Loading more videos…</span>`);
            api.home({ force: true })
              .then((fresh) => { setStatus(""); maybeRepaint(fresh); })
              .catch(offerRetry);
          });
        };
        offerRetry();
      });
  } else {
    // Cold, no cache: keep the boot splash when it is already on
    // screen (first install) — replacing it with a second
    // skeleton was a whole extra paint at different geometry.
    // In-app arrivals get the same skeleton from renderHomeSkeleton.
    if (!root.querySelector(".yt-boot-splash")) {
      root.innerHTML = renderHomeSkeleton({ reserveContinue: reserveContinue() });
    }
    try {
      page = await refresh;
    } catch (e) {
      if (!isCurrent()) return () => {};
      root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "", offline: isOfflineError(e) })}</div>`;
      wireStateActions(root, { onRetry: () => mountHome(root, deps) });
      deps.onError?.(e);
      return () => {};
    }
    if (!isCurrent()) return () => {};
    paintedFromDisk = false;
    render(page);
  }

  const cleanup = () => {
    disposed = true;
    saveSession();
    renderCleanups.forEach((fn) => fn?.());
    renderCleanups = [];
  };
  // yt-app: the anchor already restored the exact card; do not
  // overwrite it with the pixel position from the scroll store.
  cleanup.scrollRestored = anchorApplied;
  return cleanup;
}

/** Chips row scroll affordance: edge fade + next arrow. */
function wireChipsScroll(root) {
  const row = root.querySelector(".yt-chips");
  const wrap = root.querySelector(".yt-chips-wrap");
  const next = root.querySelector("#yt-chips-next");
  if (!row || !wrap) return () => {};
  const update = () => {
    const max = row.scrollWidth - row.clientWidth;
    wrap.classList.toggle("fade-r", max > 4 && row.scrollLeft < max - 4);
    wrap.classList.toggle("fade-l", row.scrollLeft > 4);
    if (next) next.hidden = !(max > 4 && row.scrollLeft < max - 4);
  };
  const onScroll = () => update();
  row.addEventListener("scroll", onScroll, { passive: true });
  next?.addEventListener("click", () => row.scrollBy({ left: row.clientWidth * 0.6, behavior: "smooth" }));
  const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
  ro?.observe(row);
  update();
  return () => {
    row.removeEventListener("scroll", onScroll);
    ro?.disconnect();
  };
}

/** Hero rotation: 7s auto, arrows/dots, backdrop follows the slide.
 *  The backdrop upgrades to the highest real ytimg size. */
function wireHero(root, slides, deps) {
  const hero = root.querySelector("#yt-hero");
  if (!hero) return () => {};
  const bgs = hero.querySelectorAll(".hero-bg");
  const info = hero.querySelector("#yt-hero-info");
  let index = 0;
  // A transplanted hero (repaint merge) may have either layer in
  // front; start from the painted state, not an assumed 0.
  let front = bgs[1]?.classList.contains("on") && !bgs[0]?.classList.contains("on") ? 1 : 0;
  let timer = null;
  let disposed = false;
  const reduced = document.body.classList.contains("reduce-motion");

  // Paint a decoded backdrop on the back layer and fade it up.
  // Callers only pass thumbs that have loaded+decoded (probe or
  // quick decode below), so the layer never fades in empty and
  // the upgrade is a crossfade, not a same-layer sharpen pop.
  const crossfadeTo = (thumb) => {
    if (!thumb?.url || disposed) return;
    const back = bgs[1 - front];
    if (!back) return;
    const aspect = hero.clientHeight > 0 ? hero.clientWidth / hero.clientHeight : 3.6;
    const crop = heroThumbCrop(thumb.width, thumb.height, aspect);
    back.style.backgroundImage = `url("${thumb.url.replace(/"/g, "%22")}")`;
    back.style.backgroundSize = crop.backgroundSize;
    back.style.backgroundPosition = crop.backgroundPosition;
    back.classList.add("on");
    bgs[front]?.classList.remove("on");
    front = 1 - front;
  };
  // One accent callback per slide, with the best thumb that
  // resolves promptly: calling it for the quick thumb and again
  // for the hi-res one recoloured the whole page twice per slide
  // (fallback tint, then sampled tint, then again for hi-res).
  const accentOnce = (video, quickUrl) => {
    let called = false;
    const call = (thumb) => {
      if (called || disposed || slides[index] !== video) return;
      called = true;
      deps.onHeroSlide?.(video, thumb || quickUrl);
    };
    const cap = setTimeout(() => call(quickUrl), 700);
    loadHeroThumb(video)
      .then((hi) => { clearTimeout(cap); call(hi || quickUrl); })
      .catch(() => { clearTimeout(cap); call(quickUrl); });
  };
  // Warm the next slide at best res (probe walks the chain and
  // decodes), then the previous one — AniFam warms both, in that
  // order so the auto-advance target wins the bandwidth.
  const preloadNeighbours = () => {
    if (slides.length < 2) return;
    const nextSlide = slides[(index + 1) % slides.length];
    const prevSlide = slides[(index - 1 + slides.length) % slides.length];
    loadHeroThumbBest(nextSlide)
      .then(() => { if (!disposed && prevSlide !== nextSlide) return loadHeroThumbBest(prevSlide); })
      .catch(() => {});
  };

  let firstShow = true;
  let generation = 0;
  const show = (next) => {
    index = (next + slides.length) % slides.length;
    const video = slides[index];
    const quick = heroQuickThumb(video);
    const gen = ++generation;
    const current = () => !disposed && gen === generation && slides[index] === video;
    // First show: renderHero already painted this slide (backdrop
    // inline + info). Only crossfade the backdrop up to best res
    // when it lands — no info re-paint, no hero-in restart.
    if (firstShow && index === 0) {
      firstShow = false;
      accentOnce(video, quick?.url || "");
      loadHeroThumbBest(video).then((best) => {
        if (current() && best && best.url !== quick?.url) crossfadeTo(best);
      }).catch(() => {});
      preloadNeighbours();
      return;
    }
    firstShow = false;
    accentOnce(video, quick?.url || "");
    preloadNeighbours();
    // Paint info + dots + backdrop together, once the backdrop is
    // decoded. Straight to best res when the preload already
    // settled it; otherwise hold the current slide (AniFam holds
    // its crossfade the same way) rather than flash the low-res
    // quick thumb, with one escape: if best res is still walking
    // after 900ms and the quick thumb has decoded, paint quick
    // and crossfade up to best when it lands.
    let painted = false;
    const paint = (thumb) => {
      if (!current() || painted) return;
      painted = true;
      crossfadeTo(thumb);
      if (info) {
        info.innerHTML = renderHeroInfo(video);
        info.classList.remove("hero-in");
        void info.offsetWidth;
        info.classList.add("hero-in");
      }
      hero.querySelectorAll("[data-hero-dot]").forEach((d, i) => d.classList.toggle("on", i === index));
    };
    const settled = peekHeroThumb(video);
    if (settled !== undefined) {
      paint(settled || quick);
      return;
    }
    loadHeroThumbBest(video).then((best) => {
      if (!current()) return;
      if (!painted) paint(best || quick);
      else if (best && best.url !== quick?.url) crossfadeTo(best);
    }).catch(() => paint(quick));
    if (quick) {
      const cap = setTimeout(() => {
        if (!current() || painted) return;
        const img = new Image();
        img.onload = async () => {
          try { await img.decode?.(); } catch { /* loaded is enough */ }
          paint({ ...quick, width: img.naturalWidth || quick.width, height: img.naturalHeight || quick.height });
        };
        img.onerror = () => paint(quick);
        img.src = quick.url;
      }, 900);
      // The best-res paint above makes the cap moot; clear it via
      // the generation check when it fires (painted/current).
      void cap;
    }
  };
  const restart = () => {
    clearInterval(timer);
    if (slides.length > 1 && !reduced) timer = setInterval(() => show(index + 1), 7000);
  };
  show(0);
  restart();
  hero.querySelector("#yt-hero-prev")?.addEventListener("click", () => { show(index - 1); restart(); });
  hero.querySelector("#yt-hero-next")?.addEventListener("click", () => { show(index + 1); restart(); });
  hero.querySelectorAll("[data-hero-dot]").forEach((dot) =>
    dot.addEventListener("click", () => { show(Number(dot.dataset.heroDot)); restart(); })
  );
  hero.addEventListener("mouseenter", () => clearInterval(timer));
  hero.addEventListener("mouseleave", restart);
  return () => {
    disposed = true;
    clearInterval(timer);
  };
}

/* ------------------------- virtual feed window -------------------- */
// Speed 9: the infinite home grid keeps a bounded DOM window.
// Cards far from the viewport are swapped for same-height spacer
// placeholders (the card node itself is kept in a Map and
// re-attached on the way back — node recycling), so document node
// count stays bounded no matter how many continuation pages load,
// while scroll height, chip cache (HTML strings, kept separately
// from the live DOM), back scroll restore (placeholder heights),
// hover preview/prefetch (delegation, materialised cards only)
// all keep working. content-visibility on cards (yt.css) covers
// the materialised-but-offscreen remainder.

export const VIRTUAL_MAX_CARDS = 480;
export const VIRTUAL_MARGIN_PX = 2200;

/**
 * Which item indices stay materialised: those within marginPx of
 * the viewport, capped at maxCards nearest the viewport centre.
 * rects: [{top, bottom}] in viewport coordinates. Pure.
 */
export function planCardWindow(rects, viewportHeight, { maxCards = VIRTUAL_MAX_CARDS, marginPx = VIRTUAL_MARGIN_PX } = {}) {
  const list = Array.isArray(rects) ? rects : [];
  if (list.length <= maxCards) return new Set(list.map((_, i) => i));
  const centre = viewportHeight / 2;
  const near = list
    .map((r, i) => ({ i, d: Math.abs((r.top + r.bottom) / 2 - centre), inMargin: r.bottom >= -marginPx && r.top <= viewportHeight + marginPx }))
    .filter((x) => x.inMargin)
    .sort((a, b) => a.d - b.d)
    .slice(0, maxCards);
  return new Set(near.map((x) => x.i));
}

const CARD_SELECTOR = ".yt-card[data-video-id], .yt-short-card[data-video-id], .yt-card-spacer";

/**
 * Bounds the card DOM inside `feed`. Returns
 * { refresh(), materializeAll(), counts(), destroy() }.
 * opts: { scroller, maxCards, marginPx, viewportHeight() }
 */
export function boundFeedDom(feed, opts = {}) {
  const maxCards = opts.maxCards || VIRTUAL_MAX_CARDS;
  const marginPx = opts.marginPx || VIRTUAL_MARGIN_PX;
  const detached = new Map(); // spacer element -> card element
  let destroyed = false;
  let raf = 0;
  let lastScrollTop = -1;

  const items = () =>
    feed && typeof feed.querySelectorAll === "function"
      ? [...feed.querySelectorAll(CARD_SELECTOR)]
      : [];
  const viewportHeight = () =>
    opts.viewportHeight?.() ||
    opts.scroller?.clientHeight ||
    (typeof window !== "undefined" ? window.innerHeight : 900);

  function refresh(force = false) {
    if (destroyed || !feed) return counts();
    const list = items();
    if (list.length <= maxCards) return counts();
    // Anchor: dematerialising above the viewport changes total
    // height when spacer estimates differ from rendered cards;
    // re-align the first visible card afterwards (scroll jump).
    const scrollerEl = opts.scroller || null;
    let anchorEl = null, anchorOffset = 0;
    if (scrollerEl?.getBoundingClientRect) {
      const viewTop = scrollerEl.getBoundingClientRect().top;
      for (const el of list) {
        const r = el.getBoundingClientRect();
        if (r.height && r.bottom > viewTop) { anchorEl = el; anchorOffset = r.top - viewTop; break; }
      }
    }
    const rects = list.map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height };
    });
    const keep = planCardWindow(rects, viewportHeight(), { maxCards, marginPx });
    // Dematerialise first (frees nodes), then materialise.
    list.forEach((el, i) => {
      if (keep.has(i) || el.classList.contains("yt-card-spacer")) return;
      // CSS-hidden overflow cards (past one Shorts/Continue row at
      // this width) have no box; a spacer would take a grid cell
      // and shift the layout, so they stay materialised.
      if (!rects[i].height) return;
      if (el.classList.contains("previewing") || el.matches?.(":hover, :focus-within")) return;
      const spacer = document.createElement("div");
      spacer.className = "yt-card-spacer";
      spacer.dataset.videoId = el.dataset.videoId || "";
      spacer.setAttribute("aria-hidden", "true");
      const h = Math.max(1, Math.round(rects[i].height || el.offsetHeight || 1));
      spacer.style.height = `${h}px`;
      spacer.style.minHeight = `${h}px`;
      detached.set(spacer, el);
      el.replaceWith(spacer);
    });
    items().forEach((el, i) => {
      if (!el.classList.contains("yt-card-spacer")) return;
      // Recompute membership by position: spacers near the viewport
      // come back. Index drift after dematerialising is handled by
      // checking the spacer's own rect directly.
      const r = el.getBoundingClientRect();
      const vh = viewportHeight();
      if (r.bottom < -marginPx || r.top > vh + marginPx) return;
      const card = detached.get(el);
      if (!card) return;
      detached.delete(el);
      el.replaceWith(card);
    });
    if (anchorEl && scrollerEl) {
      const now = anchorEl.isConnected ? anchorEl
        : [...detached.entries()].find(([, card]) => card === anchorEl)?.[0];
      if (now?.getBoundingClientRect) {
        const delta = now.getBoundingClientRect().top -
          scrollerEl.getBoundingClientRect().top - anchorOffset;
        if (Math.abs(delta) > 1) scrollerEl.scrollTop += delta;
      }
    }
    opts.onMaterialize?.();
    return counts();
  }

  function counts() {
    const list = items();
    const materialized = list.filter((el) => !el.classList.contains("yt-card-spacer")).length;
    return { total: list.length, materialized, spacers: list.length - materialized };
  }

  function materializeAll() {
    for (const [spacer, card] of [...detached]) {
      detached.delete(spacer);
      spacer.replaceWith(card);
    }
    return counts();
  }

  const scroller = opts.scroller || null;
  const onScroll = () => {
    const top = scroller?.scrollTop ?? 0;
    if (Math.abs(top - lastScrollTop) < 300) return;
    lastScrollTop = top;
    if (raf) return;
    const run = () => {
      raf = 0;
      refresh();
    };
    raf = typeof requestAnimationFrame !== "undefined" ? requestAnimationFrame(run) : setTimeout(run, 16);
  };
  scroller?.addEventListener?.("scroll", onScroll, { passive: true });
  const onResize = () => refresh(true);
  if (typeof window !== "undefined") window.addEventListener("resize", onResize);

  return {
    refresh,
    materializeAll,
    counts,
    destroy() {
      destroyed = true;
      scroller?.removeEventListener?.("scroll", onScroll);
      if (typeof window !== "undefined") window.removeEventListener("resize", onResize);
      if (raf && typeof cancelAnimationFrame !== "undefined") cancelAnimationFrame(raf);
    },
  };
}

/* ----------------------------- card menu -------------------------- */
// Play next / Add to queue / Save / Download / Share on every card
// (home, library, search rows, channel). Delegated once per root.

const menuWiredRoots = new WeakSet();
const menuBackends = new WeakMap();

export function cardMenuItems(video, { api, onSave } = {}) {
  const v = video || {};
  const queueState = youtubeQueue.getState();
  return [
    {
      label: "Play next",
      icon: "next",
      onClick: () => {
        youtubeQueue.playNext(v);
        toast("Playing next");
      },
    },
    {
      label: "Add to queue",
      icon: "listView",
      onClick: () => {
        youtubeQueue.add(v);
        toast(`Added to queue (${youtubeQueue.length})`);
      },
    },
    {
      label: "Save to Watch later",
      icon: "bookmark",
      onClick: async () => {
        if (onSave) return onSave(v.id);
        try {
          await api?.action({ kind: "addToWatchLater", videoId: v.id });
          toast("Saved to Watch later");
        } catch {
          toast("Sign in to save videos");
        }
      },
    },
    {
      label: "Download",
      icon: "download",
      onClick: async () => {
        try {
          await api?.downloadStart(v.id, state.maxHeight);
          toast("Download started");
        } catch {
          toast("Download could not start");
        }
      },
    },
    {
      label: "Share",
      icon: "share",
      onClick: async () => {
        const url = `https://www.youtube.com/watch?v=${v.id}`;
        try {
          await navigator.clipboard.writeText(url);
          toast("Link copied");
        } catch {
          toast(url);
        }
      },
    },
    { divider: true },
    {
      label: `Repeat: ${queueState.repeat}`,
      icon: "refresh",
      hint: "Queue",
      onClick: () => toast(`Repeat ${youtubeQueue.cycleRepeat()}`),
    },
    {
      label: queueState.shuffle ? "Shuffle: on" : "Shuffle: off",
      icon: "sort",
      hint: "Queue",
      onClick: () => toast(youtubeQueue.toggleShuffle() ? "Shuffle on" : "Shuffle off"),
    },
    ...(queueState.items.length
      ? [
          {
            label: `Clear queue (${queueState.items.length})`,
            icon: "trash",
            danger: true,
            onClick: () => {
              youtubeQueue.clear();
              toast("Queue cleared");
            },
          },
        ]
      : []),
  ];
}

export function wireCardMenus(root, { api, onSave } = {}) {
  if (!root) return;
  menuBackends.set(root, { api: api || (typeof window !== "undefined" ? window.youtube : null), onSave });
  if (menuWiredRoots.has(root)) return;
  menuWiredRoots.add(root);
  const openFor = (anchor, videoId) => {
    const video = getCardVideo(videoId) || { id: videoId };
    const deps = menuBackends.get(root) || {};
    openMenu(anchor, cardMenuItems(video, deps), { width: 260 });
  };
  root.addEventListener("click", (e) => {
    const btn = e.target?.closest?.("[data-card-menu]");
    if (!btn || !root.contains(btn)) return;
    e.preventDefault();
    e.stopPropagation();
    openFor(btn, btn.dataset.cardMenu);
  });
  root.addEventListener("contextmenu", (e) => {
    const card = e.target?.closest?.("[data-video-id]");
    if (!card || !root.contains(card) || e.target.closest?.("[data-card-menu]")) return;
    e.preventDefault();
    openFor(card, card.dataset.videoId);
  });
}

/* ------------------------------ DeArrow --------------------------- */
// Applies DeArrow titles/thumbnails to materialised cards when the
// opt-in is on. Bounded batch, failures keep the original card.

export function applyDeArrow(root, { fetchFn } = {}) {
  if (!root || !state.dearrow || typeof root.querySelectorAll !== "function") return;
  const cards = [...root.querySelectorAll("[data-video-id]")]
    .filter((el) => !el.classList.contains("yt-card-spacer") && !el.dataset.dearrowDone)
    .slice(0, 40);
  for (const card of cards) {
    card.dataset.dearrowDone = "1";
    const id = card.dataset.videoId;
    fetchDeArrow(id, { fetchFn }).then((branding) => {
      if (!branding || !card.isConnected) return;
      if (branding.title) {
        const titleEl = card.querySelector(".yt-card-title, .yt-short-title");
        if (titleEl) titleEl.textContent = branding.title;
      }
      if (branding.thumbnail) {
        const img = card.querySelector(".yt-card-thumb img, .yt-short-thumb img");
        if (img) {
          // A broken DeArrow thumb falls back to the original card
          // thumb, then the derived chain — never a black box.
          const original = img.currentSrc || img.src;
          const chain = [original, ...(img.dataset.thumbFallback || "").split("|")]
            .filter((u) => u && u !== branding.thumbnail);
          if (chain.length) img.dataset.thumbFallback = chain.join("|");
          img.removeAttribute("srcset");
          img.removeAttribute("sizes");
          img.src = branding.thumbnail;
        }
      }
    }).catch(() => { /* original card stays */ });
  }
}

/** Offline banner shown over cached paint (Speed 30). */
export function offlineBannerHtml() {
  return (
    `<div class="yt-offline-banner" role="status">` +
    `<span>You're offline. Showing saved videos.</span>` +
    `<a class="btn small" href="#/downloads">Downloads</a></div>`
  );
}
