// Search results view (round 3): videos, channels, playlists,
// corrections, type filter over the loaded results, "load more".
// The backend search takes no filter params, so the filter chips
// narrow what is already loaded instead of pretending to re-query.

import { escapeHtml, formatDuration, formatViews, bestThumbnail } from "./yt-state.js";
import { registerCardVideo, wireCardMenus, applyDeArrow, thumbImg, isLiveVideo } from "./yt-home.js";
import { icon } from "./icons.js";
import {
  initialDisc,
  skeletonRowsPage,
  emptyState,
  errorState,
  wireStateActions,
  isOfflineError,
  paintPage,
} from "./yt-shell.js";

/** A channel result row. */
export function renderChannelCard(channel) {
  const c = channel || {};
  const thumb = bestThumbnail(c.thumbnails, 200);
  return (
    `<a class="yt-channel-card" href="#/channel/${escapeHtml(c.id)}" data-channel-id="${escapeHtml(c.id)}" data-result-kind="channels">` +
    `<div class="yt-avatar">` + (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : initialDisc(c.title, "yt-initial yt-initial-lg")) + `</div>` +
    `<div class="yt-channel-info">` +
    `<div class="yt-card-title">${escapeHtml(c.title || "")}</div>` +
    `<div class="yt-card-meta">${escapeHtml(c.handle || "")}${c.subscribers ? ` · ${escapeHtml(c.subscribers)}` : ""}</div>` +
    (c.description ? `<div class="yt-card-meta yt-clamp-2">${escapeHtml(c.description)}</div>` : "") +
    `</div></a>`
  );
}

/** A playlist result card. */
export function renderPlaylistCard(playlist) {
  const p = playlist || {};
  const thumb = bestThumbnail(p.thumbnails, 480);
  return (
    `<a class="yt-playlist-card" href="#/playlist/${escapeHtml(p.id)}" data-playlist-id="${escapeHtml(p.id)}" data-result-kind="playlists">` +
    `<div class="yt-card-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` : `<div class="yt-card-thumb-empty"></div>`) +
    `<span class="yt-card-dur">${escapeHtml(String(p.videoCount || 0))} videos</span>` +
    `</div>` +
    `<div class="yt-card-body">${initialDisc(p.author)}<div class="yt-card-text">` +
    `<div class="yt-card-title">${escapeHtml(p.title || "")}</div>` +
    (p.author ? `<div class="yt-card-channel">${escapeHtml(p.author)}</div>` : "") +
    `</div></div></a>`
  );
}

/** A compact video row (used for search results). */
export function renderVideoRow(video, opts = {}) {
  registerCardVideo(video);
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 480) || v.thumb || "";
  const live = isLiveVideo(v);
  const dur = live ? "LIVE" : v.durationSecs ? formatDuration(v.durationSecs) : "";
  const views = formatViews(v.viewCount);
  const meta = [views ? `${views} views` : "", v.publishedTime || ""].filter(Boolean).join(" · ");
  return (
    `<a class="yt-row-item" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}" data-result-kind="videos">` +
    `<div class="yt-card-thumb">` +
    (thumbImg(v, thumb, { portrait: !!v.isShort, eager: !!opts.eager }) || `<div class="yt-card-thumb-empty"></div>`) +
    (dur ? `<span class="yt-card-dur${live ? " live" : ""}">${escapeHtml(dur)}</span>` : "") +
    `</div>` +
    `<div class="yt-row-info">` +
    `<div class="yt-card-title">${escapeHtml(v.title || "")}</div>` +
    (meta ? `<div class="yt-card-meta">${escapeHtml(meta)}</div>` : "") +
    (v.channelName
      ? `<div class="yt-row-channel">${initialDisc(v.channelName, "yt-initial yt-initial-sm")}<span>${escapeHtml(v.channelName)}</span></div>`
      : "") +
    (v.description ? `<div class="yt-card-meta yt-clamp-2">${escapeHtml(v.description)}</div>` : "") +
    `</div><button type="button" class="yt-card-menu yt-row-menu" data-card-menu="${escapeHtml(v.id)}" aria-label="More actions" aria-haspopup="menu">${icon("more", 18)}</button></a>`
  );
}

export const SEARCH_FILTERS = [
  { key: "all", label: "All" },
  { key: "videos", label: "Videos" },
  { key: "channels", label: "Channels" },
  { key: "playlists", label: "Playlists" },
];

/* --------------------------- search filters ----------------------- */
// Feature 11: date / duration / type / sort filter sheet in AniFam
// geometry (chip groups in a card panel). Values are sent to the
// bridge as opts.filters {date, duration, type, sort} for the
// backend to turn into Innertube search params; applySearchFilters
// also narrows/sorts client-side so the UI stays honest when a
// backend without filter support answers unfiltered.

export const SEARCH_FILTER_GROUPS = [
  {
    key: "date",
    label: "Upload date",
    options: [
      { value: "", label: "Any time" },
      { value: "hour", label: "Last hour" },
      { value: "today", label: "Today" },
      { value: "week", label: "This week" },
      { value: "month", label: "This month" },
      { value: "year", label: "This year" },
    ],
  },
  {
    key: "duration",
    label: "Duration",
    options: [
      { value: "", label: "Any length" },
      { value: "short", label: "Under 4 minutes" },
      { value: "medium", label: "4-20 minutes" },
      { value: "long", label: "Over 20 minutes" },
    ],
  },
  {
    key: "type",
    label: "Type",
    options: [
      { value: "", label: "All" },
      { value: "video", label: "Videos" },
      { value: "channel", label: "Channels" },
      { value: "playlist", label: "Playlists" },
      { value: "live", label: "Live" },
    ],
  },
  {
    key: "sort",
    label: "Sort by",
    options: [
      { value: "", label: "Relevance" },
      { value: "date", label: "Upload date" },
      { value: "views", label: "View count" },
      { value: "rating", label: "Rating" },
    ],
  },
];

export function normalizeSearchFilters(raw) {
  const out = { date: "", duration: "", type: "", sort: "" };
  for (const group of SEARCH_FILTER_GROUPS) {
    const value = String(raw?.[group.key] || "");
    if (group.options.some((o) => o.value === value)) out[group.key] = value;
  }
  return out;
}
export function hasSearchFilters(filters) {
  const f = normalizeSearchFilters(filters);
  return !!(f.date || f.duration || f.type || f.sort);
}
export function searchFilterSummary(filters) {
  const f = normalizeSearchFilters(filters);
  return SEARCH_FILTER_GROUPS
    .filter((g) => f[g.key])
    .map((g) => g.options.find((o) => o.value === f[g.key])?.label || f[g.key]);
}

/** Approx age in days from "3 days ago" style text, else null. */
export function publishedAgeDays(text) {
  const m = String(text || "").match(/(\d+)\s*(minute|hour|day|week|month|year)/i);
  if (!m) return /streamed|premiered/i.test(String(text || "")) ? null : null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  return n * { minute: 1 / 1440, hour: 1 / 24, day: 1, week: 7, month: 30, year: 365 }[unit];
}

const DATE_LIMIT_DAYS = { hour: 1 / 24, today: 1, week: 7, month: 31, year: 366 };

/** Client-side narrowing/sorting fallback. Pure; returns a page. */
export function applySearchFilters(page, rawFilters) {
  const f = normalizeSearchFilters(rawFilters);
  const p = page || {};
  let videos = Array.isArray(p.videos) ? [...p.videos] : [];
  let channels = Array.isArray(p.channels) ? [...p.channels] : [];
  let playlists = Array.isArray(p.playlists) ? [...p.playlists] : [];
  if (f.type === "video" || f.type === "live") { channels = []; playlists = []; }
  if (f.type === "channel") { videos = []; playlists = []; }
  if (f.type === "playlist") { videos = []; channels = []; }
  if (f.type === "live") videos = videos.filter((v) => v?.isLive);
  if (f.duration) {
    videos = videos.filter((v) => {
      const d = Number(v?.durationSecs) || 0;
      if (!d) return false;
      if (f.duration === "short") return d < 240;
      if (f.duration === "medium") return d >= 240 && d <= 1200;
      return d > 1200;
    });
  }
  if (f.date && DATE_LIMIT_DAYS[f.date]) {
    videos = videos.filter((v) => {
      const age = publishedAgeDays(v?.publishedTime);
      return age === null || age <= DATE_LIMIT_DAYS[f.date];
    });
  }
  if (f.sort === "views") videos.sort((a, b) => (b.viewCount || 0) - (a.viewCount || 0));
  if (f.sort === "date") {
    videos.sort((a, b) => (publishedAgeDays(a.publishedTime) ?? 1e9) - (publishedAgeDays(b.publishedTime) ?? 1e9));
  }
  return { ...p, videos, channels, playlists };
}

/** Filter bar + sheet markup. */
export function renderSearchFilters(filters, open = false) {
  const f = normalizeSearchFilters(filters);
  const summary = searchFilterSummary(f);
  const groups = SEARCH_FILTER_GROUPS.map(
    (g) =>
      `<div class="yt-filter-group"><div class="yt-filter-label">${escapeHtml(g.label)}</div>` +
      `<div class="yt-filter-chips" role="radiogroup" aria-label="${escapeHtml(g.label)}">` +
      g.options
        .map(
          (o) =>
            `<button type="button" class="yt-chip${f[g.key] === o.value ? " active" : ""}" data-filter-group="${g.key}" data-filter-value="${o.value}" aria-pressed="${f[g.key] === o.value}">${escapeHtml(o.label)}</button>`
        )
        .join("") +
      `</div></div>`
  ).join("");
  return (
    `<div class="yt-filter-bar">` +
    `<button type="button" class="yt-chip yt-filter-toggle${summary.length ? " active" : ""}" id="yt-search-filter-toggle" aria-expanded="${open}">${icon("filter", 15)}<span>Filters${summary.length ? ` (${summary.length})` : ""}</span></button>` +
    summary.map((label) => `<span class="yt-chip yt-filter-active">${escapeHtml(label)}</span>`).join("") +
    (summary.length
      ? `<button type="button" class="yt-chip" id="yt-search-filter-clear">Clear</button>`
      : "") +
    `</div>` +
    `<div class="yt-filter-sheet" id="yt-search-filter-sheet"${open ? "" : " hidden"}>` +
    groups +
    `<div class="yt-filter-actions">` +
    `<button type="button" class="btn" id="yt-search-filter-reset">Reset</button>` +
    `<button type="button" class="btn primary" id="yt-search-filter-apply">Apply filters</button>` +
    `</div></div>`
  );
}

/** The whole search results page. */
export function renderSearchPage(page, query, filters = {}) {
  const p = applySearchFilters(page, filters);
  const corrections = Array.isArray(p.corrections) ? p.corrections : [];
  const videos = Array.isArray(p.videos) ? p.videos : [];
  const channels = Array.isArray(p.channels) ? p.channels : [];
  const playlists = Array.isArray(p.playlists) ? p.playlists : [];
  const correctionHtml = corrections.length
    ? `<div class="yt-correction">Showing results for: <strong>${escapeHtml(corrections[0])}</strong></div>`
    : "";
  const results = []
    .concat(channels.map(renderChannelCard))
    .concat(videos.map((v, i) => renderVideoRow(v, { eager: i < 3 })))
    .concat(playlists.map((pl) => renderPlaylistCard(pl)))
    .join("");
  const counts = { all: videos.length + channels.length + playlists.length, videos: videos.length, channels: channels.length, playlists: playlists.length };
  const quick = `<div class="yt-chips" role="tablist">${SEARCH_FILTERS.filter((x) => x.key === "all" || counts[x.key] > 0)
    .map((x) => `<button type="button" class="yt-chip${x.key === "all" ? " active" : ""}" data-search-filter="${x.key}">${x.label}</button>`)
    .join("")}</div>`;
  const empty = results
    ? ""
    : emptyState({
        iconName: "search",
        title: `No results for “${query || ""}”`,
        sub: hasSearchFilters(filters)
          ? "No results match these filters. Try clearing a filter."
          : "Try different keywords or check your spelling.",
      });
  const more = p.continuation ? `<button type="button" class="yt-more" id="yt-search-more">Load more</button>` : "";
  return (
    `<div class="yt-page yt-search-page">` +
    `<h1 class="yt-page-title">Results for “${escapeHtml(query || "")}”</h1>` +
    correctionHtml +
    renderSearchFilters(filters) +
    quick +
    `<div class="yt-search-results">${results}</div>` +
    empty +
    more +
    `</div>`
  );
}

/** Mounts search results for `query` into `root`. */
export async function mountSearch(root, query, deps = {}) {
  const api = deps.youtube || window.youtube;
  let filters = normalizeSearchFilters(deps.filters);
  let draft = { ...filters };
  let sheetOpen = false;

  async function load(continuation = null) {
    return api.search(query, continuation, { filters });
  }

  async function render() {
    root.innerHTML = skeletonRowsPage(query ? `Results for “${query}”` : "Search");
    let page;
    try {
      page = await load();
    } catch (e) {
      root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "", offline: isOfflineError(e) })}</div>`;
      wireStateActions(root, { onRetry: () => render() });
      return;
    }
    root.innerHTML = renderSearchPage(page, query, filters);
    if (sheetOpen) {
      const sheet = root.querySelector("#yt-search-filter-sheet");
      if (sheet) sheet.hidden = false;
    }
    paintPage(root);
    wireCardMenus(root, { api, onSave: deps.onSave });
    applyDeArrow(root);
    wire(page);
  }

  function wire(page) {
    let activeFilter = "all";
    const applyQuick = () => {
      root.querySelectorAll("[data-result-kind]").forEach((el) => {
        el.style.display = activeFilter === "all" || el.dataset.resultKind === activeFilter ? "" : "none";
      });
    };
    root.querySelectorAll("[data-search-filter]").forEach((chip) => {
      chip.addEventListener("click", () => {
        activeFilter = chip.dataset.searchFilter;
        root.querySelectorAll("[data-search-filter]").forEach((c) => c.classList.toggle("active", c === chip));
        applyQuick();
      });
    });

    const sheet = root.querySelector("#yt-search-filter-sheet");
    root.querySelector("#yt-search-filter-toggle")?.addEventListener("click", () => {
      sheetOpen = !sheetOpen;
      if (sheet) sheet.hidden = !sheetOpen;
      root.querySelector("#yt-search-filter-toggle")?.setAttribute("aria-expanded", String(sheetOpen));
    });
    root.querySelectorAll("[data-filter-group]").forEach((chip) => {
      chip.addEventListener("click", () => {
        draft[chip.dataset.filterGroup] = chip.dataset.filterValue;
        root
          .querySelectorAll(`[data-filter-group="${chip.dataset.filterGroup}"]`)
          .forEach((c) => {
            const on = c === chip;
            c.classList.toggle("active", on);
            c.setAttribute("aria-pressed", String(on));
          });
      });
    });
    root.querySelector("#yt-search-filter-apply")?.addEventListener("click", () => {
      filters = normalizeSearchFilters(draft);
      sheetOpen = false;
      deps.onFiltersChange?.(filters);
      render();
    });
    const clear = () => {
      filters = normalizeSearchFilters({});
      draft = { ...filters };
      sheetOpen = false;
      deps.onFiltersChange?.(filters);
      render();
    };
    root.querySelector("#yt-search-filter-clear")?.addEventListener("click", clear);
    root.querySelector("#yt-search-filter-reset")?.addEventListener("click", clear);

    let continuation = page.continuation || null;
    const moreBtn = root.querySelector("#yt-search-more");
    moreBtn?.addEventListener("click", async () => {
      if (!continuation) return;
      moreBtn.disabled = true;
      moreBtn.textContent = "Loading…";
      try {
        const next = applySearchFilters(await load(continuation), filters);
        const list = root.querySelector(".yt-search-results");
        list?.insertAdjacentHTML(
          "beforeend",
          (next.channels || []).map(renderChannelCard).join("") +
            (next.videos || []).map((v) => renderVideoRow(v)).join("") +
            (next.playlists || []).map((pl) => renderPlaylistCard(pl)).join("")
        );
        paintPage(root);
        applyDeArrow(root);
        applyQuick();
        continuation = next.continuation || null;
        if (!continuation) moreBtn.remove();
        else {
          moreBtn.disabled = false;
          moreBtn.textContent = "Load more";
        }
      } catch (e) {
        moreBtn.disabled = false;
        moreBtn.textContent = "Try again";
        deps.onError?.(e);
      }
    });
  }

  await render();
}
