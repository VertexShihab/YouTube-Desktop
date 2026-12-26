// Shorts player (round 2): the youtube.com vertical snap feed.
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
// are muted and never claim. Every slide paints its poster above
// the (black until first frame) video with a spinner until the
// `playing` event, so open/scroll is never a black stage.

import { escapeHtml, bestThumbnail, formatViews } from "./yt-state.js";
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
    if (under.length ? h !== bh : h !== bh) return under.length ? (h > bh ? s : best) : h < bh ? s : best;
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

/** Keyboard navigation: the index a key moves to, or null. */
export function indexForKey(key, current, count) {
  if (!count) return null;
  if (key === "ArrowDown" || key === "PageDown" || key === "j") return Math.min(current + 1, count - 1);
  if (key === "ArrowUp" || key === "PageUp" || key === "k") return Math.max(current - 1, 0);
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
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

/** Advance a poster img through its candidate chain on error or
 *  on ytimg's 120x90 missing-variant placeholder load. */
function wirePosterFallback(img, id) {
  if (!img || !id) return;
  const advance = () => {
    const chain = (img.dataset.posterChain || "").split("|").filter(Boolean);
    const next = chain.shift();
    if (!next) { img.style.visibility = "hidden"; return; }
    img.dataset.posterChain = chain.join("|");
    img.src = next;
  };
  img.addEventListener("error", advance);
  img.addEventListener("load", () => {
    if (img.naturalWidth > 0 && img.naturalWidth <= 160 && img.naturalHeight <= 120) advance();
  });
}

/** Baked letterbox bands (blurred red/black bars inside a 9:16
 *  frame): given per-row luminance variance top-to-bottom, find
 *  the low-detail band at each edge. Returns the transform scale
 *  that crops both bands, or 1 when there are none. Pure. */
export function cropScaleFromRowVariance(variances) {
  const rows = Array.isArray(variances) ? variances : [];
  if (rows.length < 16) return 1;
  const mid = rows.slice(Math.floor(rows.length * 0.35), Math.ceil(rows.length * 0.65));
  const midVar = mid.reduce((a, b) => a + b, 0) / Math.max(1, mid.length);
  if (!(midVar > 0)) return 1;
  const low = (v) => v < midVar * 0.18;
  let top = 0;
  while (top < rows.length * 0.3 && low(rows[top])) top++;
  let bottom = 0;
  while (bottom < rows.length * 0.3 && low(rows[rows.length - 1 - bottom])) bottom++;
  const topFrac = top / rows.length;
  const bottomFrac = bottom / rows.length;
  if (topFrac < 0.06 && bottomFrac < 0.06) return 1;
  const keep = 1 - topFrac - bottomFrac;
  if (keep < 0.55) return 1;
  return Math.min(1.65, 1 / keep);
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
 *  fill title/channel/counts in place without touching the video. */
export function renderShortSlide(item, { active = false, eager = active } = {}) {
  const it = normalizeShort(item);
  const chip = searchChipFor(it);
  const handle = it.channelHandle || it.channelName || "";
  return (
    `<section class="yt-short-slide loading${active ? " active" : ""}" data-short-id="${escapeHtml(it.id)}" aria-label="${escapeHtml(it.title || "Short")}">` +
    `<div class="yt-short-stage">` +
    (posterUrl(it)
      ? `<img class="yt-short-poster" src="${escapeHtml(posterUrl(it))}" data-poster-chain="${escapeHtml(posterCandidates(it).slice(1).join("|"))}" alt="" referrerpolicy="no-referrer" decoding="async" loading="${eager ? "eager" : "lazy"}"${eager ? ' fetchpriority="high"' : ""} />`
      : "") +
    `<video class="yt-short-video" playsinline loop preload="none" ${posterUrl(it) ? `poster="${escapeHtml(posterUrl(it))}"` : ""}></video>` +
    `<div class="yt-short-spinner" role="status" aria-label="Loading Short"></div>` +
    `<audio class="yt-short-audio" loop preload="none"></audio>` +
    `<button type="button" class="yt-short-mute" data-short-action="mute" aria-label="Mute or unmute" title="Mute (M)">${icon("volume", 20)}</button>` +
    `<div class="yt-short-flash" aria-hidden="true"></div>` +
    `<div class="yt-short-status" hidden></div>` +
    `<div class="yt-short-bottom">` +
    (chip
      ? `<button type="button" class="yt-short-chip" data-short-action="search" data-query="${escapeHtml(chip.query)}">${icon("search", 15)}<span>${escapeHtml(chip.label)}</span></button>`
      : `<button type="button" class="yt-short-chip" data-short-action="search" data-query="" hidden>${icon("search", 15)}<span></span></button>`) +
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

/** The player shell: snap feed + up/down + comments panel. */
export function renderShortsPlayer(items) {
  const list = (items || []).map(normalizeShort).filter((x) => x.id);
  return (
    `<div class="yt-shorts-player">` +
    `<div class="yt-shorts-main">` +
    `<div class="yt-shorts-feed" tabindex="0" aria-label="Shorts feed">` +
    list.map((item, i) => renderShortSlide(item, { active: i === 0, eager: i <= 1 })).join("") +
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

/* ------------------------------ mount ----------------------------- */

const MUTE_KEY = "yt.shorts-muted";

export async function mountShortsPlayer(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  const seedId = deps.seedId || "";
  let items = [];
  let continuation = null;
  let homeToken = null;
  let homeTried = false;
  let activeIndex = 0;
  let destroyed = false;
  let loadingMore = false;
  let commentsOpen = false;
  let muted = false;
  try { muted = localStorage.getItem(MUTE_KEY) === "1"; } catch { /* default sound on */ }

  const liked = new Map(); // id -> "like" | "dislike" | null
  const saved = new Set();
  const watchPromises = new Map();
  const detailPromises = new Map();
  const attached = new Set();

  // Single audio source: the mini/watch/PiP session pauses the
  // moment Shorts opens, before the feed even resolves.
  pauseSessionAudio();
  claimAudio("shorts");

  const seedPoster = seedId ? posterUrl(normalizeShort({ id: seedId })) : "";
  root.innerHTML =
    `<div class="yt-shorts-player yt-shorts-loading"><div class="yt-short-stage">` +
    (seedPoster
      ? `<img class="yt-short-poster" src="${escapeHtml(seedPoster)}" data-poster-chain="${escapeHtml(posterCandidates({ id: seedId }).slice(1).join("|"))}" alt="" referrerpolicy="no-referrer" fetchpriority="high" />`
      : "") +
    `<div class="yt-short-spinner" role="status" aria-label="Loading Shorts"></div></div></div>`;
  wirePosterFallback(root.querySelector(".yt-short-poster"), seedId);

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

  try {
    let feed = null;
    if (typeof api.shortsFeed === "function") {
      try {
        feed = await api.shortsFeed(seedId || null, null);
      } catch (e) {
        if (!seedId) throw e;
        feed = { items: [{ id: seedId }], continuation: null };
      }
    }
    if (feed?.items?.length) {
      items = dedupeAppend([], feed.items);
      continuation = feed.continuation || null;
    }
    if (seedId && !items.some((x) => x.id === seedId)) {
      items = [{ ...normalizeShort({ id: seedId }) }, ...items];
    }
    if (!items.length) {
      items = dedupeAppend([], await homeShorts());
      if (seedId && !items.some((x) => x.id === seedId)) {
        items = [normalizeShort({ id: seedId }), ...items];
      }
    }
  } catch (e) {
    if (destroyed) return () => {};
    root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "Shorts could not load" })}</div>`;
    wireStateActions(root, { onRetry: () => mountShortsPlayer(root, deps) });
    return () => { destroyed = true; };
  }
  if (destroyed) return () => {};
  if (!items.length) {
    root.innerHTML = `<div class="yt-page">${emptyState({ iconName: "bolt", title: "No Shorts right now", sub: "Shorts from your feed will show up here." })}</div>`;
    return () => { destroyed = true; };
  }

  root.innerHTML = renderShortsPlayer(items);
  const playerEl = root.querySelector(".yt-shorts-player");
  const feedEl = root.querySelector(".yt-shorts-feed");
  const commentsEl = root.querySelector(".yt-shorts-comments");
  const commentsBody = root.querySelector(".yt-shorts-comments-body");
  const endEl = root.querySelector(".yt-shorts-end");
  playerEl.dataset.activeIndex = "0";
  playerEl.dataset.activeId = items[0].id;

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
      chip.hidden = !chipData;
      if (chipData) {
        chip.dataset.query = chipData.query;
        chip.querySelector("span").textContent = chipData.label;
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
    const poster = slide.querySelector(".yt-short-poster");
    const url = posterUrl(item);
    if (poster && url && poster.getAttribute("src") !== url) {
      poster.style.visibility = "";
      poster.dataset.posterChain = posterCandidates(item).slice(1).join("|");
      poster.src = url;
      const vid = slide.querySelector(".yt-short-video");
      if (vid) vid.poster = url;
    }
  }

  function ensureWatch(item) {
    if (!watchPromises.has(item.id)) {
      const p = (async () => {
        if (typeof api.prefetchWatch === "function" && item.id !== items[activeIndex]?.id) {
          // Next-Short preload rides the consume-once prefetch cache.
          try { return await api.prefetchWatch(item.id, 1280, false); } catch { /* watch below */ }
        }
        return api.watch(item.id, 1280, false);
      })();
      watchPromises.set(item.id, p);
      p.catch(() => watchPromises.delete(item.id));
    }
    return watchPromises.get(item.id);
  }

  function ensureDetail(item) {
    if (typeof api.shortsItem !== "function") return Promise.resolve(null);
    if (!detailPromises.has(item.id)) {
      const p = api.shortsItem(item.id).catch(() => null);
      detailPromises.set(item.id, p);
    }
    return detailPromises.get(item.id);
  }

  async function attach(i, { preloadOnly = false } = {}) {
    const item = items[i];
    const slide = slideAt(i);
    if (!item || !slide || attached.has(item.id)) return;
    attached.add(item.id);
    const video = slide.querySelector(".yt-short-video");
    const audio = slide.querySelector(".yt-short-audio");
    const status = slide.querySelector(".yt-short-status");
    try {
      const [watch, detail] = await Promise.all([ensureWatch(item), ensureDetail(item)]);
      if (destroyed) return;
      items[i] = mergeShortDetail(item, detail, watch);
      paintSlideMeta(i);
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
      if (destroyed) return;
      video.dataset.directSrc = stream.url;
      video.src = videoUrl;
      video.muted = muted;
      video.preload = "auto";
      if (audioUrl && stream.kind === "dash_pair") {
        audio.dataset.directSrc = stream.audioUrl || "";
        audio.src = audioUrl;
        audio.muted = muted;
        audio.preload = "auto";
      } else {
        audio.removeAttribute("src");
      }
      if (status) status.hidden = true;
      // Became active while the payload resolved (fast scroll onto
      // a preloading slide): play now — the preloadOnly flag from
      // the first call must not leave it paused on its poster.
      if (i === activeIndex) playSlide(i);
      else { video.pause(); audio.pause(); }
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

  async function loadMore() {
    if (loadingMore || destroyed) return;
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
        endEl.insertAdjacentHTML("beforebegin", added.map((item, k) => renderShortSlide(item, { eager: firstNew + k <= activeIndex + 1 })).join(""));
        paintMute();
        for (let i = firstNew; i < items.length; i++) paintSlideMeta(i);
      } else if (!continuation) {
        // Sequence exhausted: one home-feed sweep, then the end.
        if (!homeTried || homeToken) {
          const more = dedupeAppend(items, await homeShorts());
          if (more.length) {
            items = [...items, ...more];
            endEl.insertAdjacentHTML("beforebegin", more.map((item) => renderShortSlide(item, { eager: true })).join(""));
            paintMute();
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
    playerEl.dataset.activeId = items[next].id;
    if (scroll) {
      const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
      feedEl.scrollTo({ top: next * feedEl.clientHeight, behavior: reduce ? "auto" : "smooth" });
    }
    try {
      history.replaceState(null, "", `#/shorts/${items[next].id}`);
    } catch { /* harness without history */ }
    paintNav();
    const incoming = slideAt(next)?.querySelector(".yt-short-video");
    slideAt(next)?.classList.toggle(
      "loading",
      !(incoming?.getAttribute("src") && incoming.readyState >= 3)
    );
    attach(next);
    playSlide(next);
    // Preload the next Short: payload + stream buffered (preload=
    // auto in attach) + poster eager, so scroll-to-next paints a
    // poster/spinner instantly and usually plays from buffer.
    for (const k of [next + 1, next + 2]) {
      if (!items[k]) continue;
      const nextPoster = slideAt(k)?.querySelector(".yt-short-poster");
      if (nextPoster) { nextPoster.loading = "eager"; nextPoster.fetchPriority = "high"; }
      attach(k, { preloadOnly: true });
    }
    if (next >= items.length - 3) loadMore();
    if (commentsOpen && changed) openComments();
  }

  const goTo = (i) => setActive(i, { scroll: true });

  /* ---------------------------- comments --------------------------- */
  async function openComments() {
    commentsOpen = true;
    commentsEl.hidden = false;
    playerEl.classList.add("comments-open");
    const item = items[activeIndex];
    commentsBody.innerHTML = `<div class="cmt-loading"><span class="spinner"></span>Loading comments…</div>`;
    // Detail/watch may still be landing; wait for the token.
    const [watch, detail] = await Promise.all([
      ensureWatch(item).catch(() => null),
      ensureDetail(item),
    ]);
    if (destroyed || !commentsOpen || items[activeIndex]?.id !== item.id) return;
    items[activeIndex] = mergeShortDetail(item, detail, watch);
    paintSlideMeta(activeIndex);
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
    if (action === "retry") {
      slide.classList.add("loading");
      api.invalidateWatch?.(item.id);
      watchPromises.delete(item.id);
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

  // Baked letterbox bands: sample one frame's row variance and
  // scale the stage media to crop low-detail top/bottom bands.
  // Tainted canvas (direct googlevideo) just keeps scale 1.
  const bandChecked = new Set();
  function applyBandCrop(slide, video) {
    const id = slide?.dataset.shortId || "";
    if (!id || bandChecked.has(id) || !video.videoWidth) return;
    bandChecked.add(id);
    try {
      const c = document.createElement("canvas");
      c.width = 36; c.height = 64;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, 36, 64);
      const data = ctx.getImageData(0, 0, 36, 64).data;
      const variances = [];
      for (let y = 0; y < 64; y++) {
        let sum = 0, sq = 0;
        for (let x = 0; x < 36; x++) {
          const i = (y * 36 + x) * 4;
          const lum = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
          sum += lum; sq += lum * lum;
        }
        const mean = sum / 36;
        variances.push(sq / 36 - mean * mean);
      }
      const scale = cropScaleFromRowVariance(variances);
      if (scale > 1.02) slide.style.setProperty("--short-crop", String(scale));
    } catch { /* keep uncropped */ }
  }

  // Poster/spinner state: poster covers the black video element
  // until the first `playing`, spinner shows while loading or
  // stalled (waiting), never over a deliberate pause.
  const onMediaState = (e) => {
    const video = e.target;
    if (!video.classList?.contains("yt-short-video")) return;
    const slide = video.closest(".yt-short-slide");
    if (!slide) return;
    if (e.type === "playing") {
      slide.classList.add("has-frame");
      slide.classList.remove("loading");
      applyBandCrop(slide, video);
    } else if (e.type === "waiting" || e.type === "stalled") {
      if (slide.classList.contains("active") && !video.paused) slide.classList.add("loading");
    } else if (e.type === "pause") {
      slide.classList.remove("loading");
    }
  };
  for (const type of ["playing", "waiting", "stalled", "pause"]) {
    feedEl.addEventListener(type, onMediaState, true);
  }

  // Progress + audio drift + direct-URL fallback, delegated.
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
  feedEl.addEventListener(
    "load",
    (e) => {
      const el = e.target;
      if (!el.classList?.contains("yt-short-poster")) return;
      if (!(el.naturalWidth > 0 && el.naturalWidth <= 160 && el.naturalHeight <= 120)) return;
      const chain = (el.dataset.posterChain || "").split("|").filter(Boolean);
      const next = chain.shift();
      if (next) {
        el.dataset.posterChain = chain.join("|");
        el.src = next;
        const video = el.closest(".yt-short-slide")?.querySelector(".yt-short-video");
        if (video) video.poster = next;
      } else {
        el.style.visibility = "hidden";
      }
    },
    true
  );
  feedEl.addEventListener(
    "error",
    (e) => {
      const el = e.target;
      if (el.classList?.contains("yt-short-poster")) {
        const chain = (el.dataset.posterChain || "").split("|").filter(Boolean);
        const next = chain.shift();
        if (next) {
          el.dataset.posterChain = chain.join("|");
          el.src = next;
          const video = el.closest(".yt-short-slide")?.querySelector(".yt-short-video");
          if (video) video.poster = next;
        } else {
          el.style.visibility = "hidden";
        }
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
      const direct = el.dataset.directSrc;
      if (direct && el.getAttribute("src") !== direct) {
        el.src = direct;
        const slide = el.closest(".yt-short-slide");
        if (slide?.classList.contains("active")) playSlide(slides().indexOf(slide));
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

  paintMute();
  items.forEach((_, i) => paintSlideMeta(i));
  setActive(0);
  feedEl.focus?.({ preventScroll: true });

  return () => {
    destroyed = true;
    window.removeEventListener("keydown", onKey);
    window.removeEventListener(AUDIO_OWNER_EVENT, onAudioOwner);
    observer?.disconnect();
    mutation?.disconnect();
    clearTimeout(scrollTimer);
    slides().forEach((slide) => {
      pauseSlide(slide);
      slide.querySelectorAll("video, audio").forEach((el) => {
        el.removeAttribute("src");
        el.load?.();
      });
    });
  };
}
