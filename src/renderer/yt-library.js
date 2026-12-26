// Library views: Library opens on dedicated category boxes
// (History / Watch later / Playlists / Liked videos / Your videos,
// VertexTV channel-box geometry); a box opens that section's own
// page, which pages through its backend continuation on scroll
// instead of loading everything at once. Playlists are dedicated
// boxes too (cover, title, count); a playlist page pages the same
// way. History is its own page: dated groups, search over the
// loaded entries, remove when YouTube gave a feedback token, and
// the same infinite scroll. Subscriptions/Shorts mounts live below;
// downloads in yt-downloads.js (re-exported for existing callers).

import {
  escapeHtml, isIncognito, saveLocalSubscriptions, saveLocalPlaylists, bestThumbnail,
} from "./yt-state.js";
import { readDiskCache, LIBRARY_DISK_KEY, SUBSCRIPTIONS_DISK_KEY } from "./yt-cache.js";
import { offlineBannerHtml, applyDeArrow } from "./yt-home.js";
import { renderVideoRow } from "./yt-search.js";
import { renderVideoCard, renderShortCard, wireHoverPreview } from "./yt-home.js";
import {
  skeletonShorts,
  emptyState,
  errorState,
  wireStateActions,
  getPosition,
  isOfflineError,
  paintPage,
  toast,
} from "./yt-shell.js";
import { icon } from "./icons.js";
export { renderDownloadItem, renderDownloadsPage, mountDownloads } from "./yt-downloads.js";

/** A small video row (thumb, title, channel, duration). */
export function renderVideoLine(video) {
  return renderVideoRow(video);
}

/** The five library sections, in box order. `tint` is the VertexTV
    category-box hue (--box-tint) for that box. */
export const LIBRARY_SECTIONS = [
  { key: "history", label: "History", hint: "Videos you watched", iconName: "clock", tint: 212 },
  { key: "watchLater", label: "Watch later", hint: "Saved for later", iconName: "bookmark", tint: 262 },
  { key: "playlists", label: "Playlists", hint: "Created and saved playlists", iconName: "listView", tint: 152 },
  { key: "liked", label: "Liked videos", hint: "Videos you liked", iconName: "thumbUp", tint: 348 },
  { key: "yourVideos", label: "Your videos", hint: "Videos from your channel", iconName: "film", tint: 32 },
];
export const LIBRARY_TABS = LIBRARY_SECTIONS.map(({ key, label }) => ({ key, label }));
export const sectionMeta = (key) => LIBRARY_SECTIONS.find((s) => s.key === key) || null;

const TAB_EMPTY = {
  history: ["No watch history yet", "Videos you watch while signed in will show up here."],
  playlists: ["No playlists yet", "Playlists you create or save will show up here."],
  liked: ["No liked videos yet", "Videos you like will show up here."],
  watchLater: ["Nothing saved for later", "Save videos to Watch later and they will show up here."],
  yourVideos: ["No videos of your own", "Videos from your channel will show up here."],
};

const countLabel = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** Cover thumb for a section box: its first video/playlist cover. */
function sectionCover(library, key) {
  const lib = library || {};
  const first = key === "playlists" ? (lib.playlists || [])[0] : (lib[key] || [])[0];
  return first ? bestThumbnail(first.thumbnails, 480) || first.thumb || "" : "";
}
function sectionCount(library, key) {
  const lib = library || {};
  const list = key === "playlists" ? lib.playlists : lib[key];
  return Array.isArray(list) ? list.length : 0;
}

/** One category box (VertexTV cat-box: cover disc, name, sub, chevron). */
export function renderLibraryBox(library, section) {
  const s = typeof section === "string" ? sectionMeta(section) : section;
  if (!s) return "";
  const cover = sectionCover(library, s.key);
  const n = sectionCount(library, s.key);
  const noun = s.key === "playlists" ? "playlist" : "video";
  return (
    `<a class="yt-cat-box" style="--box-tint:${s.tint}" href="#/library?tab=${s.key}" data-library-section="${s.key}">` +
    (cover
      ? `<span class="yt-cat-box-cover"><img src="${escapeHtml(cover)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-cover-icon="${s.iconName}" /><span class="yt-cat-box-badge">${icon(s.iconName, 14)}</span></span>`
      : `<span class="yt-cat-box-cover yt-cat-box-icon">${icon(s.iconName, 26)}</span>`) +
    `<span class="yt-cat-box-main"><span class="yt-cat-box-name">${escapeHtml(s.label)}</span>` +
    `<span class="yt-cat-box-sub">${escapeHtml(countLabel(n, noun))} · ${escapeHtml(s.hint)}</span></span>` +
    `<span class="yt-cat-box-arrow">${icon("chevronRight", 18)}</span></a>`
  );
}

/** The Library landing: the five category boxes. */
export function renderLibraryBoxes(library) {
  return (
    `<div class="yt-page yt-library">` +
    `<h1 class="yt-page-title">Library</h1>` +
    `<div class="yt-cat-box-grid">${LIBRARY_SECTIONS.map((s) => renderLibraryBox(library, s)).join("")}</div>` +
    `</div>`
  );
}

/** One playlist as a dedicated box: stacked cover, count, title. */
export function renderPlaylistBox(playlist) {
  const p = playlist || {};
  const thumb = bestThumbnail(p.thumbnails, 720) || p.thumb || "";
  const n = Number(p.videoCount) || 0;
  const sub = [p.author || "", n ? countLabel(n, "video") : ""].filter(Boolean).join(" · ");
  return (
    `<a class="yt-playlist-box" href="#/playlist/${escapeHtml(p.id)}" data-playlist-id="${escapeHtml(p.id)}">` +
    `<span class="yt-playlist-cover">` +
    (thumb
      ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-cover-empty="1" />`
      : `<span class="yt-card-thumb-empty"></span>`) +
    `<span class="yt-playlist-count">${icon("listView", 14)} ${n ? escapeHtml(countLabel(n, "video")) : "Playlist"}</span>` +
    `</span>` +
    `<span class="yt-playlist-box-title">${escapeHtml(p.title || "Playlist")}</span>` +
    (sub ? `<span class="yt-playlist-box-sub">${escapeHtml(sub)}</span>` : "") +
    `</a>`
  );
}
export const renderPlaylistBoxes = (playlists) =>
  (Array.isArray(playlists) ? playlists : []).map(renderPlaylistBox).join("");

/** One library section's body from an all-sections library object. */
export function renderLibraryTab(library, tab) {
  const lib = library || {};
  const active = sectionMeta(tab) ? tab : "history";
  if (active === "playlists") {
    const lists = Array.isArray(lib.playlists) ? lib.playlists : [];
    return lists.length
      ? `<div class="yt-grid" id="yt-section-grid">${renderPlaylistBoxes(lists)}</div>`
      : emptyState({ iconName: "listView", title: TAB_EMPTY.playlists[0], sub: TAB_EMPTY.playlists[1] });
  }
  const videos = Array.isArray(lib[active]) ? lib[active] : [];
  return videos.length
    ? `<div class="yt-grid" id="yt-section-grid">${videos.map((v, i) => renderVideoCard(v, { eager: i < 4, href: active === "history" ? historyResumeHref(v) : undefined })).join("")}</div>`
    : emptyState({ iconName: sectionMeta(active).iconName, title: TAB_EMPTY[active][0], sub: TAB_EMPTY[active][1] });
}

/** Section page shell: back to the boxes, title, body, scroll sentinel. */
export function renderLibrarySectionPage(sectionKey, bodyHtml, opts = {}) {
  const s = sectionMeta(sectionKey) || LIBRARY_SECTIONS[0];
  return (
    `<div class="yt-page yt-library yt-library-section-page">` +
    `<div class="yt-section-head"><a class="yt-back-link" href="#/library">${icon("arrowLeft", 16)} Library</a>` +
    `<h1 class="yt-page-title">${escapeHtml(s.label)}</h1>` +
    `<div class="yt-section-hint">${escapeHtml(s.hint)}</div></div>` +
    `<div id="yt-library-body">${bodyHtml}</div>` +
    (opts.continuation
      ? `<div class="yt-feed-sentinel" id="yt-section-sentinel"></div>` +
        `<div class="yt-feed-status" id="yt-section-status"></div>` +
        `<button type="button" class="yt-more" id="yt-section-more">Load more</button>`
      : "") +
    `</div>`
  );
}

/** Library page: no tab = category boxes; a tab = that section page. */
export function renderLibraryPage(library, tab = "") {
  if (!sectionMeta(tab)) return renderLibraryBoxes(library);
  return renderLibrarySectionPage(tab, renderLibraryTab(library, tab));
}

/** A section with a heading and a grid of videos (kept for callers). */
export function renderVideoSection(title, videos, emptyText = "Nothing here yet.") {
  const list = Array.isArray(videos) ? videos : [];
  const body = list.length
    ? `<div class="yt-grid">${list.map((v, i) => renderVideoCard(v, { eager: i < 4 })).join("")}</div>`
    : `<div class="yt-empty-small">${escapeHtml(emptyText)}</div>`;
  return `<section class="yt-library-section"><h2 class="yt-shelf-title">${escapeHtml(title)}</h2>${body}</section>`;
}

/* ------------------------------- history ------------------------------ */

/** Groups from a section page (or a flat video list as one group). */
export function historyGroupsOf(page) {
  if (Array.isArray(page)) return page.length ? [{ title: "", videos: page }] : [];
  const groups = Array.isArray(page?.groups) ? page.groups.filter((g) => (g.videos || []).length) : [];
  if (groups.length) return groups;
  const videos = Array.isArray(page?.videos) ? page.videos : [];
  return videos.length ? [{ title: "", videos }] : [];
}

/** Merge a continuation page's groups into the loaded ones: same
    heading merges, videos dedupe by id. Pure. */
export function mergeHistoryGroups(existing, next) {
  const out = (existing || []).map((g) => ({ title: g.title || "", videos: [...(g.videos || [])] }));
  const seen = new Set(out.flatMap((g) => g.videos.map((v) => v.id)));
  for (const group of next || []) {
    const fresh = (group.videos || []).filter((v) => v?.id && !seen.has(v.id) && seen.add(v.id));
    if (!fresh.length) continue;
    const last = out[out.length - 1];
    if (last && last.title === (group.title || "")) last.videos.push(...fresh);
    else out.push({ title: group.title || "", videos: fresh });
  }
  return out;
}

/** Search filter over loaded history groups (title + channel). Pure. */
export function filterHistoryGroups(groups, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return groups || [];
  return (groups || [])
    .map((g) => ({
      title: g.title,
      videos: (g.videos || []).filter((v) =>
        `${v.title || ""} ${v.channelName || ""}`.toLowerCase().includes(q)
      ),
    }))
    .filter((g) => g.videos.length);
}

/** History intent resumes: local saved position wins, else the
 *  account resumeProgress. Near-finished/unknown starts at 0.
 *  Feed/search/up-next cards never carry ?t= (fresh click). */
export function historyResumeHref(video, localT) {
  const v = video || {};
  const local = Number(localT ?? getPosition(v.id)?.t) || 0;
  const p = typeof v.resumeProgress === "number" ? v.resumeProgress : 0;
  const t = local > 0 ? Math.floor(local)
    : p > 0.02 && p < 0.95 && v.durationSecs ? Math.floor(p * v.durationSecs) : 0;
  return `#/watch/${escapeHtml(v.id || "")}${t > 0 ? `?t=${t}` : ""}`;
}

function renderHistoryItem(video, removeTokens, eager) {
  const token = removeTokens?.[video.id];
  const search = `${video.title || ""} ${video.channelName || ""}`.toLowerCase();
  return (
    `<div class="yt-history-item" data-history-id="${escapeHtml(video.id)}" data-search="${escapeHtml(search)}">` +
    renderVideoCard(video, { eager, href: historyResumeHref(video) }) +
    (token
      ? `<button type="button" class="yt-history-remove" data-remove-history="${escapeHtml(video.id)}" data-feedback-token="${escapeHtml(token)}" aria-label="Remove from watch history" title="Remove from watch history">${icon("close", 15)}</button>`
      : "") +
    `</div>`
  );
}

export function renderHistoryGroups(groups, removeTokens = {}) {
  let i = 0;
  return (groups || [])
    .map(
      (g) =>
        `<section class="yt-history-group" data-history-group="${escapeHtml(g.title || "")}">` +
        (g.title ? `<h2 class="yt-history-group-title">${escapeHtml(g.title)}</h2>` : "") +
        `<div class="yt-grid">${(g.videos || []).map((v) => renderHistoryItem(v, removeTokens, i++ < 4)).join("")}</div>` +
        `</section>`
    )
    .join("");
}

/** The History page: search over loaded entries + dated groups. */
export function renderHistoryPage(page, opts = {}) {
  const groups = historyGroupsOf(page);
  const removeTokens = opts.removeTokens || page?.removeTokens || {};
  const total = groups.reduce((n, g) => n + g.videos.length, 0);
  return (
    `<div class="yt-page yt-history">` +
    `<div class="yt-section-head"><h1 class="yt-page-title">History</h1>` +
    `<div class="yt-section-hint">Videos you watched${total ? ` · ${countLabel(total, "video")} loaded` : ""}</div></div>` +
    (total
      ? `<label class="yt-history-search">${icon("search", 16)}` +
        `<input type="search" id="yt-history-search" placeholder="Search loaded history" autocomplete="off" /></label>` +
        `<div id="yt-history-groups">${renderHistoryGroups(groups, removeTokens)}</div>` +
        `<div class="yt-empty-small" id="yt-history-noresults" hidden>No loaded history matches that search. Scroll to load more, then search again.</div>`
      : emptyState({ iconName: "clock", title: "No watch history yet", sub: "Videos you watch while signed in will show up here." })) +
    (opts.continuation ?? page?.continuation
      ? `<div class="yt-feed-sentinel" id="yt-section-sentinel"></div>` +
        `<div class="yt-feed-status" id="yt-section-status"></div>` +
        `<button type="button" class="yt-more" id="yt-section-more">Load more</button>`
      : "") +
    `</div>`
  );
}

/* ------------------------------ playlist ------------------------------ */

/** A playlist page: cover, title, count, Play all, numbered rows. */
export function renderPlaylistPage(page) {
  const p = page || {};
  const pl = p.playlist || {};
  const videos = Array.isArray(p.videos) ? p.videos : [];
  const first = videos[0];
  const cover = bestThumbnail(pl.thumbnails, 720) || (first ? bestThumbnail(first.thumbnails, 720) || first.thumb || "" : "");
  const total = Number(pl.videoCount) || videos.length;
  return (
    `<div class="yt-page yt-playlist-page">` +
    `<a class="yt-back-link" href="#/library?tab=playlists">${icon("arrowLeft", 16)} Playlists</a>` +
    `<div class="yt-playlist-head">` +
    (cover
      ? `<span class="yt-playlist-cover yt-playlist-cover-lg"><img src="${escapeHtml(cover)}" alt="" decoding="async" referrerpolicy="no-referrer" data-cover-empty="1" />` +
        `<span class="yt-playlist-count">${icon("listView", 14)} ${escapeHtml(countLabel(total, "video"))}</span></span>`
      : "") +
    `<div class="yt-playlist-info"><h1 class="yt-page-title">${escapeHtml(pl.title || "Playlist")}</h1>` +
    (pl.author ? `<div class="yt-watch-meta">${escapeHtml(pl.author)}</div>` : "") +
    `<div class="yt-watch-meta">${escapeHtml(countLabel(total, "video"))}</div>` +
    (first
      ? `<div class="btns yt-playlist-actions"><a class="btn primary" href="#/watch/${escapeHtml(first.id)}?list=${escapeHtml(pl.id || "")}">${icon("play", 16)} Play all</a></div>`
      : "") +
    `</div></div>` +
    (videos.length
      ? `<div class="yt-search-results">${videos
          .map(
            (v, i) =>
              `<div class="yt-playlist-row"><span class="yt-playlist-num">${i + 1}</span>${renderVideoRow(v, { eager: i < 3 })}</div>`
          )
          .join("")}</div>`
      : emptyState({ iconName: "listView", title: "This playlist is empty", sub: "Videos added to this playlist will show up here." })) +
    (p.continuation
      ? `<div class="yt-feed-sentinel" id="yt-section-sentinel"></div>` +
        `<div class="yt-feed-status" id="yt-section-status"></div>` +
        `<button type="button" class="yt-more" id="yt-playlist-more">Load more</button>`
      : "") +
    `</div>`
  );
}

/* --------------------------- infinite paging -------------------------- */

/** Continuation pager: dedupes by id, stops on a repeated/empty
    page, keeps the token after a failed fetch so retry works. Pure
    state machine; `fetchPage(continuation)` resolves the raw page,
    `itemsOf(page)` extracts its items. */
export function createPager({ continuation = null, seenIds = [], fetchPage, itemsOf }) {
  const seen = new Set(seenIds);
  let token = continuation || null;
  let loading = false;
  return {
    get continuation() { return token; },
    get hasMore() { return !!token; },
    get loading() { return loading; },
    async loadNext() {
      if (!token || loading) return { items: [], page: null, done: !token };
      loading = true;
      const used = token;
      try {
        const page = await fetchPage(used);
        const raw = itemsOf(page) || [];
        const items = raw.filter((it) => it?.id && !seen.has(it.id) && seen.add(it.id));
        token = page?.continuation && page.continuation !== used ? page.continuation : null;
        if (!raw.length) token = null;
        return { items, page, done: !token };
      } finally {
        loading = false;
      }
    },
  };
}

/** Wire sentinel + Load more button to a pager. `append(items, page)`
    paints the new items. Errors keep the button as Try again. */
export function wireInfinite(root, pager, append) {
  const sentinel = root.querySelector("#yt-section-sentinel");
  const status = root.querySelector("#yt-section-status");
  const more = root.querySelector("#yt-section-more, #yt-playlist-more");
  if (!pager.hasMore) {
    more?.remove();
    return null;
  }
  let observer = null;
  const finish = () => {
    observer?.disconnect();
    sentinel?.remove();
    more?.remove();
    if (status) status.textContent = "";
  };
  const load = async () => {
    if (pager.loading || !pager.hasMore) return;
    if (more) { more.disabled = true; more.textContent = "Loading…"; }
    if (status) status.textContent = "Loading more…";
    try {
      const { items, page, done } = await pager.loadNext();
      if (items.length || page) append(items, page);
      if (done) finish();
      else {
        if (status) status.textContent = "";
        if (more) { more.disabled = false; more.textContent = "Load more"; }
      }
    } catch (e) {
      if (status) status.textContent = e?.message || "Could not load more.";
      if (more) { more.disabled = false; more.textContent = "Try again"; }
    }
  };
  more?.addEventListener("click", load);
  if (sentinel && typeof IntersectionObserver !== "undefined") {
    observer = new IntersectionObserver(
      (entries) => { if (entries.some((en) => en.isIntersecting)) load(); },
      { root: root.closest?.("#view") || null, rootMargin: "900px 0px" }
    );
    observer.observe(sentinel);
  }
  return { load, disconnect: () => observer?.disconnect() };
}

/** The subscriptions feed. */
export function renderSubscriptionsPage(videos) {
  const list = Array.isArray(videos) ? videos : [];
  return (
    `<div class="yt-page yt-subscriptions">` +
    `<h1 class="yt-page-title">Subscriptions</h1>` +
    (list.length
      ? `<div class="yt-grid">${list.map((v, i) => renderVideoCard(v, { eager: i < 4 })).join("")}</div>`
      : emptyState({ iconName: "users", title: "No subscriptions yet", sub: "Latest videos from channels you subscribe to will show up here." })) +
    `</div>`
  );
}

/** Shorts portrait grid (7 across at desktop width, first two rows eager); a short opens in the watch player. */
export function renderShortsPage(shorts) {
  const list = Array.isArray(shorts) ? shorts : [];
  return (
    `<div class="yt-page yt-shorts">` +
    `<h1 class="yt-page-title">Shorts</h1>` +
    (list.length
      ? `<div class="yt-shorts-grid">${list.map((v, i) => renderShortCard(v, { eager: i < 14 })).join("")}</div>`
      : emptyState({ iconName: "bolt", title: "No shorts right now", sub: "Shorts from your feed will show up here." })) +
    `</div>`
  );
}



/* ----------------------------- skeletons ---------------------------- */
// Exact-geometry page skeletons (audit 2026-12-26): the shared
// skeletonGridPage thumb renders 277x82 (styles-auth fixed height
// beats yt.css aspect-ratio) vs the real 277x156, and a grid of
// cards is the wrong shape for the category boxes / history head
// anyway, so every page jumped when content landed. Inline
// geometry keeps title / boxes / search / first row in place; the
// grey-alpha shimmer reads in both themes.
const SK_BG = "background:linear-gradient(100deg,rgb(128 128 128/.16) 30%,rgb(128 128 128/.30) 50%,rgb(128 128 128/.16) 70%);background-size:200% 100%";
const skLine = (w, h = 12, mt = 8) =>
  `<div class="sk-line" style="width:${w};height:${h}px;margin-top:${mt}px;${SK_BG}"></div>`;
const skCard = () =>
  `<div class="yt-card sk" aria-hidden="true">` +
  `<div class="sk-thumb" style="width:100%;height:auto;aspect-ratio:16/9;border-radius:12px;${SK_BG}"></div>` +
  `<div style="display:flex;gap:10px;min-height:85px">` +
  `<div style="width:36px;height:36px;flex:none;border-radius:50%;${SK_BG}"></div>` +
  `<div style="flex:1;min-width:0">${skLine("92%", 14, 2)}${skLine("70%", 14, 7)}${skLine("45%", 12, 10)}${skLine("55%", 12, 7)}</div>` +
  `</div></div>`;
const skGrid = (n = 12) => `<div class="yt-grid">${Array.from({ length: n }, skCard).join("")}</div>`;

/** Library landing skeleton: the five category boxes (90px each). */
export function skeletonLibraryBoxes() {
  const box = () =>
    `<div class="yt-cat-box sk" aria-hidden="true">` +
    `<span class="yt-cat-box-cover" style="${SK_BG}"></span>` +
    `<span class="yt-cat-box-main">${skLine("42%", 15, 0)}${skLine("68%", 13, 8)}</span></div>`;
  return (
    `<div class="yt-page yt-library" aria-busy="true">` +
    `<h1 class="yt-page-title">Library</h1>` +
    `<div class="yt-cat-box-grid">${Array.from({ length: 5 }, box).join("")}</div></div>`
  );
}

/** Section skeleton: back link, title, hint, card grid. */
export function skeletonLibrarySection(sectionKey) {
  const s = sectionMeta(sectionKey) || LIBRARY_SECTIONS[0];
  return (
    `<div class="yt-page yt-library yt-library-section-page" aria-busy="true">` +
    `<div class="yt-section-head"><a class="yt-back-link" href="#/library">${icon("arrowLeft", 16)} Library</a>` +
    `<h1 class="yt-page-title">${escapeHtml(s.label)}</h1>` +
    `<div class="yt-section-hint">${escapeHtml(s.hint)}</div></div>` +
    skGrid() +
    `</div>`
  );
}

/** History skeleton: title, hint, search pill, group title, grid. */
export function skeletonHistoryPage() {
  return (
    `<div class="yt-page yt-history" aria-busy="true">` +
    `<div class="yt-section-head"><h1 class="yt-page-title">History</h1>` +
    `<div class="yt-section-hint">Videos you watched</div></div>` +
    `<div class="yt-history-search" aria-hidden="true">${icon("search", 16)}${skLine("180px", 12, 0)}</div>` +
    `<h2 class="yt-history-group-title" aria-hidden="true">${skLine("90px", 21, 0)}</h2>` +
    skGrid(8) +
    `</div>`
  );
}

/** Playlist skeleton: back link, 320px cover head, numbered rows. */
export function skeletonPlaylistPage() {
  const row = (i) =>
    `<div class="yt-playlist-row sk" aria-hidden="true"><span class="yt-playlist-num">${i + 1}</span>` +
    `<div class="yt-row-item" style="flex:1;min-width:0">` +
    `<div class="sk-thumb sk-row-thumb" style="height:auto;${SK_BG}"></div>` +
    `<div class="yt-row-info" style="flex:1;min-width:0">${skLine("62%", 15, 2)}${skLine("38%", 12, 9)}${skLine("48%", 12, 8)}</div>` +
    `</div></div>`;
  return (
    `<div class="yt-page yt-playlist-page" aria-busy="true">` +
    `<a class="yt-back-link" href="#/library?tab=playlists">${icon("arrowLeft", 16)} Playlists</a>` +
    `<div class="yt-playlist-head">` +
    `<span class="yt-playlist-cover yt-playlist-cover-lg"><span class="yt-card-thumb-empty" style="display:block;${SK_BG}"></span></span>` +
    `<div class="yt-playlist-info">${skLine("280px", 26, 0)}${skLine("160px", 13, 12)}${skLine("90px", 13, 9)}</div></div>` +
    `<div class="yt-search-results">${Array.from({ length: 6 }, (_, i) => row(i)).join("")}</div></div>`
  );
}

/** A served cover URL can still 404: swap it for the section icon
 *  (category box) or the empty-thumb plate (playlist), never a
 *  blank disc/box. Inline onerror is CSP-blocked; mounts wire it. */
export function wireCoverFallback(root) {
  root?.querySelectorAll?.("img[data-cover-icon]:not([data-cover-wired]), img[data-cover-empty]:not([data-cover-wired])")
    .forEach((img) => {
      img.dataset.coverWired = "1";
      const swap = () => {
        if (img.dataset.coverIcon) {
          const holder = document.createElement("span");
          holder.innerHTML = icon(img.dataset.coverIcon, 26);
          img.replaceWith(holder.firstElementChild);
        } else {
          const empty = document.createElement("span");
          empty.className = "yt-card-thumb-empty";
          img.replaceWith(empty);
        }
      };
      if (img.complete && img.naturalWidth === 0 && img.src) swap();
      else img.addEventListener("error", swap, { once: true });
    });
}

/* ------------------------------- mounts ----------------------------- */

function diskStore() {
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; }
}
const isOfflineNow = () => typeof navigator !== "undefined" && navigator.onLine === false;

function incognitoGate(root, title) {
  root.innerHTML = `<div class="yt-page">${emptyState({
    iconName: "shield",
    title,
    sub: "Incognito is on, so history is not shown or recorded. Turn it off in Profile or Settings to see it again.",
  })}</div>`;
}

/** Paints the disk copy with the offline banner; true when painted.
    No tab = boxes, a tab = that section, "history-page" = History. */
function paintLibraryOffline(root, tab) {
  const lib = readDiskCache(diskStore(), LIBRARY_DISK_KEY);
  if (!lib) return false;
  if (tab === "history-page") {
    root.innerHTML = offlineBannerHtml() + renderHistoryPage({ videos: lib.history || [] });
  } else {
    root.innerHTML = offlineBannerHtml() + renderLibraryPage(lib, tab || "");
  }
  paintPage(root);
  wireCoverFallback(root);
  return true;
}
/** Cache-first paint from the disk library copy (no skeleton flash
 *  on revisit). Boxes and section pages only: history's cached
 *  copy has no dated groups, so its geometry would shift. */
function paintLibraryCached(root, section) {
  if (isIncognito()) return false;
  const lib = readDiskCache(diskStore(), LIBRARY_DISK_KEY);
  if (!lib) return false;
  root.innerHTML = section
    ? renderLibrarySectionPage(section, renderLibraryTab(lib, section))
    : renderLibraryBoxes(lib);
  paintPage(root);
  wireCoverFallback(root);
  return true;
}
function paintSubscriptionsOffline(root) {
  const videos = readDiskCache(diskStore(), SUBSCRIPTIONS_DISK_KEY);
  if (!Array.isArray(videos) || !videos.length) return false;
  root.innerHTML = offlineBannerHtml() + renderSubscriptionsPage(videos);
  paintPage(root);
  return true;
}

function signInGate(root, title, deps) {
  root.innerHTML = `<div class="yt-page">${emptyState({
    iconName: "user",
    title,
    sub: "Sign in with Google to see your feed, subscriptions, likes and history.",
    actionLabel: "Sign in with Google",
  })}</div>`;
  wireStateActions(root, { onAction: () => deps.onSignIn?.() });
}

function mountError(root, e, retry) {
  root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "", offline: isOfflineError(e) })}</div>`;
  wireStateActions(root, { onRetry: retry });
}
const isNotSignedIn = (e) => (e?.message || String(e)).startsWith("not_signed_in:") ||
  (e?.message || String(e)).startsWith("sign_in_required:");

/** One section page from the backend; older bridges without
    librarySection fall back to the all-sections fetch (first page
    only, no continuation — honest, not faked). */
async function fetchSection(api, tab, continuation = null) {
  if (typeof api.librarySection === "function") return api.librarySection(tab, continuation);
  if (continuation) throw new Error("Loading more needs the updated backend.");
  const lib = await api.library();
  return {
    section: tab,
    videos: tab === "playlists" ? [] : lib?.[tab] || [],
    playlists: tab === "playlists" ? lib?.playlists || [] : [],
    groups: [],
    removeTokens: {},
    continuation: null,
  };
}

function sectionBody(tab, page) {
  if (tab === "playlists") {
    const lists = page.playlists || [];
    return lists.length
      ? `<div class="yt-grid" id="yt-section-grid">${renderPlaylistBoxes(lists)}</div>`
      : emptyState({ iconName: "listView", title: TAB_EMPTY.playlists[0], sub: TAB_EMPTY.playlists[1] });
  }
  const videos = page.videos || [];
  return videos.length
    ? `<div class="yt-grid" id="yt-section-grid">${videos.map((v, i) => renderVideoCard(v, { eager: i < 4, href: tab === "history" ? historyResumeHref(v) : undefined })).join("")}</div>`
    : emptyState({ iconName: sectionMeta(tab).iconName, title: TAB_EMPTY[tab][0], sub: TAB_EMPTY[tab][1] });
}

/** Mounts Library: no tab = category boxes; a tab = that section's
    page with infinite scroll through its continuation. */
export async function mountLibrary(root, deps = {}, tab = "") {
  const api = deps.youtube || window.youtube;
  const section = sectionMeta(tab) ? tab : "";
  if (isIncognito() && section === "history") {
    incognitoGate(root, "History is hidden in incognito");
    return;
  }
  if (isOfflineNow() && paintLibraryOffline(root, section)) {
    wireHoverPreview(root, { api, onSave: deps.onSave });
    return;
  }
  const cachedPainted = paintLibraryCached(root, section);
  if (cachedPainted) wireHoverPreview(root, { api, onSave: deps.onSave });
  else root.innerHTML = section ? skeletonLibrarySection(section) : skeletonLibraryBoxes();
  try {
    if (!section) {
      const lib = await api.library();
      if (Array.isArray(lib?.playlists)) saveLocalPlaylists(lib.playlists);
      root.innerHTML = renderLibraryBoxes(lib);
      if (cachedPainted && root.firstElementChild) root.firstElementChild.dataset.pageEntered = "1";
      paintPage(root);
      wireCoverFallback(root);
      return;
    }
    const page = await fetchSection(api, section);
    if (section === "playlists" && Array.isArray(page.playlists)) saveLocalPlaylists(page.playlists);
    root.innerHTML = renderLibrarySectionPage(section, sectionBody(section, page), { continuation: page.continuation });
    if (cachedPainted && root.firstElementChild) root.firstElementChild.dataset.pageEntered = "1";
    paintPage(root);
    wireCoverFallback(root);
    wireHoverPreview(root, { api, onSave: deps.onSave });
    applyDeArrow(root);
    const firstItems = section === "playlists" ? page.playlists || [] : page.videos || [];
    const pager = createPager({
      continuation: page.continuation,
      seenIds: firstItems.map((it) => it.id),
      fetchPage: (token) => fetchSection(api, section, token),
      itemsOf: (p) => (section === "playlists" ? p.playlists : p.videos) || [],
    });
    wireInfinite(root, pager, (items) => {
      const grid = root.querySelector("#yt-section-grid");
      if (!grid || !items.length) return;
      grid.insertAdjacentHTML(
        "beforeend",
        section === "playlists" ? renderPlaylistBoxes(items) : items.map((v) => renderVideoCard(v)).join("")
      );
      paintPage(root);
      wireCoverFallback(root);
      wireHoverPreview(root, { api, onSave: deps.onSave });
      applyDeArrow(root);
    });
  } catch (e) {
    if (isNotSignedIn(e)) signInGate(root, "Sign in to see your library", deps);
    else if (cachedPainted) toast("Library could not refresh");
    else if (isOfflineError(e) && paintLibraryOffline(root, section)) {
      wireHoverPreview(root, { api, onSave: deps.onSave });
    } else mountError(root, e, () => mountLibrary(root, deps, tab));
  }
}

/** Mounts the History page: dated groups, search over loaded
    entries, remove (only with a backend feedback token), infinite
    scroll through the history continuation. */
export async function mountHistory(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  if (isIncognito()) {
    incognitoGate(root, "History is hidden in incognito");
    return;
  }
  if (isOfflineNow() && paintLibraryOffline(root, "history-page")) {
    wireHoverPreview(root, { api, onSave: deps.onSave });
    return;
  }
  root.innerHTML = skeletonHistoryPage();
  try {
    const page = await fetchSection(api, "history");
    let groups = historyGroupsOf(page);
    let removeTokens = { ...(page.removeTokens || {}) };
    root.innerHTML = renderHistoryPage(page, { removeTokens });
    paintPage(root);
    wireHoverPreview(root, { api, onSave: deps.onSave });
    applyDeArrow(root);

    const applySearch = () => {
      const q = (root.querySelector("#yt-history-search")?.value || "").trim().toLowerCase();
      let visible = 0;
      root.querySelectorAll(".yt-history-group").forEach((groupEl) => {
        let groupVisible = 0;
        groupEl.querySelectorAll(".yt-history-item").forEach((item) => {
          const show = !q || (item.dataset.search || "").includes(q);
          item.hidden = !show;
          if (show) groupVisible++;
        });
        groupEl.hidden = groupVisible === 0;
        visible += groupVisible;
      });
      const none = root.querySelector("#yt-history-noresults");
      if (none) none.hidden = visible !== 0;
    };
    root.querySelector("#yt-history-search")?.addEventListener("input", applySearch);

    const wireRemove = () => {
      root.querySelectorAll("[data-remove-history]:not([data-wired])").forEach((btn) => {
        btn.dataset.wired = "1";
        btn.addEventListener("click", async (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (typeof api.removeFromHistory !== "function") {
            toast("Removing history needs the updated backend.");
            return;
          }
          btn.disabled = true;
          try {
            await api.removeFromHistory(btn.dataset.feedbackToken);
            const item = btn.closest(".yt-history-item");
            const groupEl = btn.closest(".yt-history-group");
            item?.remove();
            if (groupEl && !groupEl.querySelector(".yt-history-item")) groupEl.remove();
            if (!root.querySelector(".yt-history-item")) {
              const holder = root.querySelector("#yt-history-groups");
              if (holder) holder.innerHTML = emptyState({ iconName: "clock", title: "No watch history yet", sub: "Videos you watch while signed in will show up here." });
              root.querySelector(".yt-history-search")?.remove();
            }
            toast("Removed from watch history");
          } catch (e) {
            btn.disabled = false;
            toast(e?.message || "Could not remove that video from history");
          }
        });
      });
    };
    wireRemove();

    const pager = createPager({
      continuation: page.continuation,
      seenIds: groups.flatMap((g) => g.videos.map((v) => v.id)),
      fetchPage: (token) => fetchSection(api, "history", token),
      itemsOf: (p) => historyGroupsOf(p).flatMap((g) => g.videos),
    });
    wireInfinite(root, pager, (_items, nextPage) => {
      removeTokens = { ...removeTokens, ...(nextPage?.removeTokens || {}) };
      groups = mergeHistoryGroups(groups, historyGroupsOf(nextPage));
      // Append-only: re-rendering every group replaced every
      // thumbnail img on each page (flicker + reload). New videos
      // join their existing group grid; new groups append whole.
      const holder = root.querySelector("#yt-history-groups");
      if (holder) {
        const present = new Set([...holder.querySelectorAll("[data-history-id]")].map((el) => el.dataset.historyId));
        for (const group of historyGroupsOf(nextPage)) {
          const fresh = (group.videos || []).filter((v) => v?.id && !present.has(v.id));
          if (!fresh.length) continue;
          fresh.forEach((v) => present.add(v.id));
          const section = [...holder.querySelectorAll(".yt-history-group")]
            .find((el) => el.dataset.historyGroup === (group.title || ""));
          if (section) {
            section.querySelector(".yt-grid")?.insertAdjacentHTML(
              "beforeend", fresh.map((v) => renderHistoryItem(v, removeTokens, false)).join(""));
          } else {
            holder.insertAdjacentHTML("beforeend", renderHistoryGroups([{ ...group, videos: fresh }], removeTokens));
          }
        }
        const total = groups.reduce((n, g) => n + g.videos.length, 0);
        const hint = root.querySelector(".yt-section-hint");
        if (hint) hint.textContent = `Videos you watched · ${countLabel(total, "video")} loaded`;
      }
      paintPage(root);
      wireHoverPreview(root, { api, onSave: deps.onSave });
      applyDeArrow(root);
      wireRemove();
      applySearch();
    });
  } catch (e) {
    if (isNotSignedIn(e)) signInGate(root, "Sign in to see your history", deps);
    else if (isOfflineError(e) && paintLibraryOffline(root, "history-page")) {
      wireHoverPreview(root, { api, onSave: deps.onSave });
    } else mountError(root, e, () => mountHistory(root, deps));
  }
}

/** Mounts a playlist page with infinite scroll through its items. */
export async function mountPlaylist(root, playlistId, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonPlaylistPage();
  try {
    const page = await api.playlist(playlistId);
    root.innerHTML = renderPlaylistPage(page);
    paintPage(root);
    wireCoverFallback(root);
    let count = (page.videos || []).length;
    const pager = createPager({
      continuation: page.continuation,
      seenIds: (page.videos || []).map((v) => v.id),
      fetchPage: (token) => api.playlist(playlistId, token),
      itemsOf: (p) => p.videos || [],
    });
    wireInfinite(root, pager, (items) => {
      const list = root.querySelector(".yt-search-results");
      if (!list || !items.length) return;
      list.insertAdjacentHTML(
        "beforeend",
        items.map((v) => `<div class="yt-playlist-row"><span class="yt-playlist-num">${++count}</span>${renderVideoRow(v)}</div>`).join("")
      );
      paintPage(root);
    });
  } catch (e) {
    mountError(root, e, () => mountPlaylist(root, playlistId, deps));
  }
}

/** Mounts the subscriptions feed. */
export async function mountSubscriptions(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  if (isOfflineNow() && paintSubscriptionsOffline(root)) {
    wireHoverPreview(root, { api, onSave: deps.onSave });
    return;
  }
  root.innerHTML = skeletonLibrarySection("history").replace("History", "Subscriptions");
  try {
    const videos = await api.subscriptions();
    // Local channel list for data export (deduped by channel id).
    const channels = new Map();
    for (const v of Array.isArray(videos) ? videos : []) {
      if (v?.channelId && !channels.has(v.channelId)) {
        channels.set(v.channelId, { id: v.channelId, title: v.channelName || "", thumbnails: v.channelThumbnails });
      }
    }
    if (channels.size) saveLocalSubscriptions([...channels.values()]);
    root.innerHTML = renderSubscriptionsPage(videos);
    paintPage(root);
    wireHoverPreview(root, { api, onSave: deps.onSave });
    applyDeArrow(root);
  } catch (e) {
    const msg = e?.message || String(e);
    if (msg.startsWith("not_signed_in:")) signInGate(root, "Sign in to see your subscriptions", deps);
    else if (isOfflineError(e) && paintSubscriptionsOffline(root)) {
      wireHoverPreview(root, { api, onSave: deps.onSave });
    } else mountError(root, e, () => mountSubscriptions(root, deps));
  }
}

/** Mounts Shorts: shorts from the home feed, portrait grid. */
export async function mountShorts(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonShorts();
  try {
    const page = await api.home();
    const shorts = [];
    const collect = (shelves) => {
      for (const shelf of shelves || []) {
        for (const v of shelf.videos || []) {
          if ((v.isShort || shelf.kind === "shorts") && !shorts.find((x) => x.id === v.id)) shorts.push(v);
        }
      }
    };
    collect(page.shelves);
    // One continuation page more when the first feed page is thin.
    if (shorts.length < 15 && page.continuation) {
      try {
        const next = await api.homeContinue(page.continuation);
        collect(next?.shelves);
      } catch { /* first page shorts still show */ }
    }
    root.innerHTML = renderShortsPage(shorts);
    paintPage(root);
    wireHoverPreview(root, { api, onSave: deps.onSave });
  } catch (e) {
    mountError(root, e, () => mountShorts(root, deps));
  }
}

/** A "your views" helper used by tests: count of videos in a library page. */
export function libraryVideoCount(library) {
  const lib = library || {};
  return ["history", "liked", "watchLater", "yourVideos"].reduce((n, k) => n + (Array.isArray(lib[k]) ? lib[k].length : 0), 0);
}
