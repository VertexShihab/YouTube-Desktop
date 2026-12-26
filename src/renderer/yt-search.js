// Search results view (round 3): videos, channels, playlists,
// corrections, type filter over the loaded results, "load more".
// The backend search takes no filter params, so the filter chips
// narrow what is already loaded instead of pretending to re-query.

import { escapeHtml, formatDuration, formatViews, bestThumbnail } from "./yt-state.js";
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
    `<div class="yt-avatar">` + (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : initialDisc(c.title, "yt-initial yt-initial-lg")) + `</div>` +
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
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : `<div class="yt-card-thumb-empty"></div>`) +
    `<span class="yt-card-dur">${escapeHtml(String(p.videoCount || 0))} videos</span>` +
    `</div>` +
    `<div class="yt-card-body">${initialDisc(p.author)}<div class="yt-card-text">` +
    `<div class="yt-card-title">${escapeHtml(p.title || "")}</div>` +
    (p.author ? `<div class="yt-card-channel">${escapeHtml(p.author)}</div>` : "") +
    `</div></div></a>`
  );
}

/** A compact video row (used for search results). */
export function renderVideoRow(video) {
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 480);
  const dur = v.isLive ? "LIVE" : v.durationSecs ? formatDuration(v.durationSecs) : "";
  const views = formatViews(v.viewCount);
  const meta = [views ? `${views} views` : "", v.publishedTime || ""].filter(Boolean).join(" · ");
  return (
    `<a class="yt-row-item" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}" data-result-kind="videos">` +
    `<div class="yt-card-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : `<div class="yt-card-thumb-empty"></div>`) +
    (dur ? `<span class="yt-card-dur${v.isLive ? " live" : ""}">${escapeHtml(dur)}</span>` : "") +
    `</div>` +
    `<div class="yt-row-info">` +
    `<div class="yt-card-title">${escapeHtml(v.title || "")}</div>` +
    (meta ? `<div class="yt-card-meta">${escapeHtml(meta)}</div>` : "") +
    (v.channelName
      ? `<div class="yt-row-channel">${initialDisc(v.channelName, "yt-initial yt-initial-sm")}<span>${escapeHtml(v.channelName)}</span></div>`
      : "") +
    (v.description ? `<div class="yt-card-meta yt-clamp-2">${escapeHtml(v.description)}</div>` : "") +
    `</div></a>`
  );
}

export const SEARCH_FILTERS = [
  { key: "all", label: "All" },
  { key: "videos", label: "Videos" },
  { key: "channels", label: "Channels" },
  { key: "playlists", label: "Playlists" },
];

/** The whole search results page. */
export function renderSearchPage(page, query) {
  const p = page || {};
  const corrections = Array.isArray(p.corrections) ? p.corrections : [];
  const videos = Array.isArray(p.videos) ? p.videos : [];
  const channels = Array.isArray(p.channels) ? p.channels : [];
  const playlists = Array.isArray(p.playlists) ? p.playlists : [];
  const correctionHtml = corrections.length
    ? `<div class="yt-correction">Showing results for: <strong>${escapeHtml(corrections[0])}</strong></div>`
    : "";
  const results = []
    .concat(channels.map(renderChannelCard))
    .concat(videos.map(renderVideoRow))
    .concat(playlists.map(renderPlaylistCard))
    .join("");
  const counts = { all: videos.length + channels.length + playlists.length, videos: videos.length, channels: channels.length, playlists: playlists.length };
  const filters = results
    ? `<div class="yt-chips" role="tablist">${SEARCH_FILTERS.filter((f) => f.key === "all" || counts[f.key] > 0)
        .map((f) => `<button type="button" class="yt-chip${f.key === "all" ? " active" : ""}" data-search-filter="${f.key}">${f.label}</button>`)
        .join("")}</div>`
    : "";
  const empty = results
    ? ""
    : emptyState({ iconName: "search", title: `No results for “${query || ""}”`, sub: "Try different keywords or check your spelling." });
  const more = p.continuation ? `<button type="button" class="yt-more" id="yt-search-more">Load more</button>` : "";
  return (
    `<div class="yt-page yt-search-page">` +
    `<h1 class="yt-page-title">Results for “${escapeHtml(query || "")}”</h1>` +
    correctionHtml +
    filters +
    `<div class="yt-search-results">${results}</div>` +
    empty +
    more +
    `</div>`
  );
}

/** Mounts search results for `query` into `root`. */
export async function mountSearch(root, query, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonRowsPage(query ? `Results for “${query}”` : "Search");
  let page;
  try {
    page = await api.search(query);
  } catch (e) {
    root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "", offline: isOfflineError(e) })}</div>`;
    wireStateActions(root, { onRetry: () => mountSearch(root, query, deps) });
    return;
  }
  root.innerHTML = renderSearchPage(page, query);
  paintPage(root);

  let activeFilter = "all";
  const applyFilter = () => {
    root.querySelectorAll("[data-result-kind]").forEach((el) => {
      el.style.display = activeFilter === "all" || el.dataset.resultKind === activeFilter ? "" : "none";
    });
  };
  root.querySelectorAll("[data-search-filter]").forEach((chip) => {
    chip.addEventListener("click", () => {
      activeFilter = chip.dataset.searchFilter;
      root.querySelectorAll("[data-search-filter]").forEach((c) => c.classList.toggle("active", c === chip));
      applyFilter();
    });
  });

  let continuation = page.continuation || null;
  const moreBtn = root.querySelector("#yt-search-more");
  moreBtn?.addEventListener("click", async () => {
    if (!continuation) return;
    moreBtn.disabled = true;
    moreBtn.textContent = "Loading…";
    try {
      const next = await api.search(query, continuation);
      const list = root.querySelector(".yt-search-results");
      list?.insertAdjacentHTML(
        "beforeend",
        (next.channels || []).map(renderChannelCard).join("") +
          (next.videos || []).map(renderVideoRow).join("") +
          (next.playlists || []).map(renderPlaylistCard).join("")
      );
      paintPage(root);
      applyFilter();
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
