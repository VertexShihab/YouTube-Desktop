// Search results view: videos, channels, playlists, corrections, "load more".

import { escapeHtml, formatDuration, formatViews, bestThumbnail } from "./yt-state.js";

/** A channel result row. */
export function renderChannelCard(channel) {
  const c = channel || {};
  const thumb = bestThumbnail(c.thumbnails, 200);
  return (
    `<a class="yt-channel-card" href="#/channel/${escapeHtml(c.id)}" data-channel-id="${escapeHtml(c.id)}">` +
    `<div class="yt-avatar">` + (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : "") + `</div>` +
    `<div class="yt-channel-info">` +
    `<div class="yt-card-title">${escapeHtml(c.title || "")}</div>` +
    `<div class="yt-card-meta">${escapeHtml(c.handle || "")}${c.subscribers ? ` · ${escapeHtml(c.subscribers)}` : ""}</div>` +
    `</div></a>`
  );
}

/** A playlist result row. */
export function renderPlaylistCard(playlist) {
  const p = playlist || {};
  const thumb = bestThumbnail(p.thumbnails, 480);
  return (
    `<a class="yt-playlist-card" href="#/playlist/${escapeHtml(p.id)}" data-playlist-id="${escapeHtml(p.id)}">` +
    `<div class="yt-card-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : `<div class="yt-card-thumb-empty"></div>`) +
    `<span class="yt-card-dur">${escapeHtml(String(p.videoCount || 0))} videos</span>` +
    `</div>` +
    `<div class="yt-card-title">${escapeHtml(p.title || "")}</div>` +
    `<div class="yt-card-channel">${escapeHtml(p.author || "")}</div>` +
    `</a>`
  );
}

/** A compact video row (used for search results). */
export function renderVideoRow(video) {
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 480);
  const dur = v.durationSecs ? formatDuration(v.durationSecs) : "";
  const views = formatViews(v.viewCount);
  const meta = [views ? `${views} views` : "", v.publishedTime || ""].filter(Boolean).join(" · ");
  return (
    `<a class="yt-row-item" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}">` +
    `<div class="yt-card-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : `<div class="yt-card-thumb-empty"></div>`) +
    (dur ? `<span class="yt-card-dur">${escapeHtml(dur)}</span>` : "") +
    `</div>` +
    `<div class="yt-row-info">` +
    `<div class="yt-card-title">${escapeHtml(v.title || "")}</div>` +
    `<div class="yt-card-channel">${escapeHtml(v.channelName || "")}</div>` +
    (meta ? `<div class="yt-card-meta">${escapeHtml(meta)}</div>` : "") +
    `</div></a>`
  );
}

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
  const empty = results ? "" : `<div class="yt-empty">No results for “${escapeHtml(query || "")}”.</div>`;
  const more = p.continuation ? `<button class="yt-more" id="yt-search-more">Load more</button>` : "";
  return (
    `<div class="yt-page yt-search-page">` +
    `<h1 class="yt-page-title">Results for “${escapeHtml(query || "")}”</h1>` +
    correctionHtml +
    `<div class="yt-search-results">${results}</div>` +
    empty +
    more +
    `</div>`
  );
}

/** Mounts search results for `query` into `root`. */
export async function mountSearch(root, query, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = `<div class="yt-page"><div class="loader">Searching…</div></div>`;
  try {
    const page = await api.search(query);
    root.innerHTML = renderSearchPage(page, query);
    let continuation = page.continuation || null;
    const moreBtn = root.querySelector("#yt-search-more");
    if (moreBtn) {
      moreBtn.addEventListener("click", async () => {
        if (!continuation) return;
        moreBtn.disabled = true;
        moreBtn.textContent = "Loading…";
        try {
          const next = await api.search(query, continuation);
          const list = root.querySelector(".yt-search-results");
          if (list) {
            const tmp = document.createElement("div");
            tmp.innerHTML =
              (next.channels || []).map(renderChannelCard).join("") +
              (next.videos || []).map(renderVideoRow).join("") +
              (next.playlists || []).map(renderPlaylistCard).join("");
            while (tmp.firstChild) list.appendChild(tmp.firstChild);
          }
          continuation = next.continuation || null;
          if (!continuation) moreBtn.remove();
          else {
            moreBtn.disabled = false;
            moreBtn.textContent = "Load more";
          }
        } catch (e) {
          moreBtn.disabled = false;
          moreBtn.textContent = "Try again";
          deps.onError && deps.onError(e);
        }
      });
    }
  } catch (e) {
    root.innerHTML = `<div class="yt-page"><div class="yt-error">${escapeHtml(e && e.message ? e.message : String(e))}</div></div>`;
  }
}
