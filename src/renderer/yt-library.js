// Library views (round 3): Library with working tabs (History /
// Playlists / Liked / Watch later / Your videos), History page,
// playlist page with Play all, Subscriptions grid, Shorts portrait
// grid. Downloads live in yt-downloads.js (round 7) and are
// re-exported here for existing callers/tests.

import { escapeHtml } from "./yt-state.js";
import { renderPlaylistCard, renderVideoRow } from "./yt-search.js";
import { renderVideoCard, wireHoverPreview } from "./yt-home.js";
import {
  skeletonGridPage,
  skeletonRowsPage,
  skeletonShorts,
  emptyState,
  errorState,
  wireStateActions,
  isOfflineError,
  paintPage,
} from "./yt-shell.js";
import { icon } from "./icons.js";
export { renderDownloadItem, renderDownloadsPage, mountDownloads } from "./yt-downloads.js";

/** A small video row (thumb, title, channel, duration). */
export function renderVideoLine(video) {
  return renderVideoRow(video);
}

export const LIBRARY_TABS = [
  { key: "history", label: "History" },
  { key: "playlists", label: "Playlists" },
  { key: "liked", label: "Liked videos" },
  { key: "watchLater", label: "Watch later" },
  { key: "yourVideos", label: "Your videos" },
];

const TAB_EMPTY = {
  history: ["No watch history yet", "Videos you watch while signed in will show up here."],
  playlists: ["No playlists yet", "Playlists you create or save will show up here."],
  liked: ["No liked videos yet", "Videos you like will show up here."],
  watchLater: ["Nothing saved for later", "Save videos to Watch later and they will show up here."],
  yourVideos: ["No videos of your own", "Videos from your channel will show up here."],
};

/** One library tab's body. */
export function renderLibraryTab(library, tab) {
  const lib = library || {};
  const active = LIBRARY_TABS.some((t) => t.key === tab) ? tab : "history";
  if (active === "playlists") {
    const lists = Array.isArray(lib.playlists) ? lib.playlists : [];
    return lists.length
      ? `<div class="yt-grid">${lists.map(renderPlaylistCard).join("")}</div>`
      : emptyState({ iconName: "listView", title: TAB_EMPTY.playlists[0], sub: TAB_EMPTY.playlists[1] });
  }
  const videos = Array.isArray(lib[active]) ? lib[active] : [];
  return videos.length
    ? `<div class="yt-grid">${videos.map((v) => renderVideoCard(v)).join("")}</div>`
    : emptyState({ iconName: "clock", title: TAB_EMPTY[active][0], sub: TAB_EMPTY[active][1] });
}

/** The library page with its tab row. `tab` picks the open tab. */
export function renderLibraryPage(library, tab = "history") {
  const active = LIBRARY_TABS.some((t) => t.key === tab) ? tab : "history";
  return (
    `<div class="yt-page yt-library">` +
    `<h1 class="yt-page-title">Library</h1>` +
    `<div class="yt-tabs" role="tablist">${LIBRARY_TABS.map(
      (t) => `<a class="yt-tab${t.key === active ? " active" : ""}" href="#/library?tab=${t.key}" data-library-tab="${t.key}">${escapeHtml(t.label)}</a>`
    ).join("")}</div>` +
    `<div id="yt-library-body">${renderLibraryTab(library, active)}</div>` +
    `</div>`
  );
}

/** A section with a heading and a grid of videos (kept for callers). */
export function renderVideoSection(title, videos, emptyText = "Nothing here yet.") {
  const list = Array.isArray(videos) ? videos : [];
  const body = list.length
    ? `<div class="yt-grid">${list.map((v) => renderVideoCard(v)).join("")}</div>`
    : `<div class="yt-empty-small">${escapeHtml(emptyText)}</div>`;
  return `<section class="yt-library-section"><h2 class="yt-shelf-title">${escapeHtml(title)}</h2>${body}</section>`;
}

/** A playlist page: header, Play all, numbered rows. */
export function renderPlaylistPage(page) {
  const p = page || {};
  const pl = p.playlist || {};
  const videos = Array.isArray(p.videos) ? p.videos : [];
  const first = videos[0];
  return (
    `<div class="yt-page yt-playlist-page">` +
    `<div class="yt-playlist-head">` +
    `<div class="yt-playlist-info"><h1 class="yt-page-title">${escapeHtml(pl.title || "Playlist")}</h1>` +
    (pl.author ? `<div class="yt-watch-meta">${escapeHtml(pl.author)}</div>` : "") +
    `<div class="yt-watch-meta">${videos.length} video${videos.length === 1 ? "" : "s"}</div>` +
    (first
      ? `<div class="btns yt-playlist-actions"><a class="btn primary" href="#/watch/${escapeHtml(first.id)}?list=${escapeHtml(pl.id || "")}">${icon("play", 16)} Play all</a></div>`
      : "") +
    `</div></div>` +
    (videos.length
      ? `<div class="yt-search-results">${videos
          .map(
            (v, i) =>
              `<div class="yt-playlist-row"><span class="yt-playlist-num">${i + 1}</span>${renderVideoRow(v)}</div>`
          )
          .join("")}</div>`
      : emptyState({ iconName: "listView", title: "This playlist is empty", sub: "Videos added to this playlist will show up here." })) +
    (p.continuation ? `<button type="button" class="yt-more" id="yt-playlist-more">Load more</button>` : "") +
    `</div>`
  );
}

/** The subscriptions feed. */
export function renderSubscriptionsPage(videos) {
  const list = Array.isArray(videos) ? videos : [];
  return (
    `<div class="yt-page yt-subscriptions">` +
    `<h1 class="yt-page-title">Subscriptions</h1>` +
    (list.length
      ? `<div class="yt-grid">${list.map((v) => renderVideoCard(v)).join("")}</div>`
      : emptyState({ iconName: "users", title: "No subscriptions yet", sub: "Latest videos from channels you subscribe to will show up here." })) +
    `</div>`
  );
}

/** Shorts portrait grid; a short opens in the watch player. */
export function renderShortsPage(shorts) {
  const list = Array.isArray(shorts) ? shorts : [];
  return (
    `<div class="yt-page yt-shorts">` +
    `<h1 class="yt-page-title">Shorts</h1>` +
    (list.length
      ? `<div class="yt-shorts-grid">${list
          .map((v) => {
            const thumb = (v.thumbnails || [])[v.thumbnails.length - 1]?.url || "";
            const views = v.viewCount ? `${Number(v.viewCount).toLocaleString("en-US")} views` : "";
            return (
              `<a class="yt-short-card" href="#/watch/${escapeHtml(v.id)}">` +
              `<div class="yt-short-thumb">${thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : ""}</div>` +
              `<div class="yt-card-title">${escapeHtml(v.title || "")}</div>` +
              (views ? `<div class="yt-card-meta">${escapeHtml(views)}</div>` : "") +
              `</a>`
            );
          })
          .join("")}</div>`
      : emptyState({ iconName: "bolt", title: "No shorts right now", sub: "Shorts from your feed will show up here." })) +
    `</div>`
  );
}

/* ------------------------------- mounts ----------------------------- */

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

/** Mounts the library view on `tab`. Handles the not-signed-in state. */
export async function mountLibrary(root, deps = {}, tab = "history") {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonGridPage("Library");
  try {
    const lib = await api.library();
    root.innerHTML = renderLibraryPage(lib, tab);
    paintPage(root);
    wireHoverPreview(root, { onSave: deps.onSave });
  } catch (e) {
    const msg = e?.message || String(e);
    if (msg.startsWith("not_signed_in:")) signInGate(root, "Sign in to see your library", deps);
    else mountError(root, e, () => mountLibrary(root, deps, tab));
  }
}

/** Mounts the History page (library history tab in its own route). */
export async function mountHistory(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonGridPage("History");
  try {
    const lib = await api.library();
    const videos = Array.isArray(lib.history) ? lib.history : [];
    root.innerHTML =
      `<div class="yt-page yt-history"><h1 class="yt-page-title">History</h1>` +
      (videos.length
        ? `<div class="yt-grid">${videos.map((v) => renderVideoCard(v)).join("")}</div>`
        : emptyState({ iconName: "clock", title: "No watch history yet", sub: "Videos you watch while signed in will show up here." })) +
      `</div>`;
    paintPage(root);
    wireHoverPreview(root, { onSave: deps.onSave });
  } catch (e) {
    const msg = e?.message || String(e);
    if (msg.startsWith("not_signed_in:")) signInGate(root, "Sign in to see your history", deps);
    else mountError(root, e, () => mountHistory(root, deps));
  }
}

/** Mounts a playlist page. */
export async function mountPlaylist(root, playlistId, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonRowsPage("Playlist");
  try {
    const page = await api.playlist(playlistId);
    root.innerHTML = renderPlaylistPage(page);
    paintPage(root);
    let continuation = page.continuation || null;
    let count = (page.videos || []).length;
    const more = root.querySelector("#yt-playlist-more");
    more?.addEventListener("click", async () => {
      if (!continuation) return;
      more.disabled = true;
      more.textContent = "Loading…";
      try {
        const next = await api.playlist(playlistId, continuation);
        const list = root.querySelector(".yt-search-results");
        list?.insertAdjacentHTML(
          "beforeend",
          (next.videos || [])
            .map((v) => `<div class="yt-playlist-row"><span class="yt-playlist-num">${++count}</span>${renderVideoRow(v)}</div>`)
            .join("")
        );
        paintPage(root);
        continuation = next.continuation || null;
        if (!continuation) more.remove();
        else {
          more.disabled = false;
          more.textContent = "Load more";
        }
      } catch {
        more.disabled = false;
        more.textContent = "Try again";
      }
    });
  } catch (e) {
    mountError(root, e, () => mountPlaylist(root, playlistId, deps));
  }
}

/** Mounts the subscriptions feed. */
export async function mountSubscriptions(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonGridPage("Subscriptions");
  try {
    const videos = await api.subscriptions();
    root.innerHTML = renderSubscriptionsPage(videos);
    paintPage(root);
    wireHoverPreview(root, { onSave: deps.onSave });
  } catch (e) {
    const msg = e?.message || String(e);
    if (msg.startsWith("not_signed_in:")) signInGate(root, "Sign in to see your subscriptions", deps);
    else mountError(root, e, () => mountSubscriptions(root, deps));
  }
}

/** Mounts Shorts: shorts from the home feed, portrait grid. */
export async function mountShorts(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonShorts();
  try {
    const page = await api.home();
    const shorts = [];
    for (const shelf of page.shelves || []) {
      for (const v of shelf.videos || []) {
        if (v.isShort && !shorts.find((x) => x.id === v.id)) shorts.push(v);
      }
    }
    root.innerHTML = renderShortsPage(shorts);
    paintPage(root);
  } catch (e) {
    mountError(root, e, () => mountShorts(root, deps));
  }
}

/** A "your views" helper used by tests: count of videos in a library page. */
export function libraryVideoCount(library) {
  const lib = library || {};
  return ["history", "liked", "watchLater", "yourVideos"].reduce((n, k) => n + (Array.isArray(lib[k]) ? lib[k].length : 0), 0);
}
