// Library views: the signed-in library (history, playlists, liked, watch later,
// your videos), playlist pages, subscriptions and offline downloads.

import { escapeHtml, formatDuration } from "./yt-state.js";
import { renderPlaylistCard } from "./yt-search.js";

/** A small video row (title + channel + duration). */
export function renderVideoLine(video) {
  const v = video || {};
  const dur = v.durationSecs ? formatDuration(v.durationSecs) : "";
  return (
    `<a class="yt-video-line" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}">` +
    `<span class="yt-video-line-title">${escapeHtml(v.title || "")}</span>` +
    `<span class="yt-video-line-channel">${escapeHtml(v.channelName || "")}</span>` +
    (dur ? `<span class="yt-video-line-dur">${escapeHtml(dur)}</span>` : "") +
    `</a>`
  );
}

/** A section with a heading and a list of videos, or an empty note. */
export function renderVideoSection(title, videos, emptyText = "Nothing here yet.") {
  const list = Array.isArray(videos) ? videos : [];
  const body = list.length
    ? `<div class="yt-video-lines">${list.map(renderVideoLine).join("")}</div>`
    : `<div class="yt-empty-small">${escapeHtml(emptyText)}</div>`;
  return `<section class="yt-library-section"><h2 class="yt-shelf-title">${escapeHtml(title)}</h2>${body}</section>`;
}

/** The library page: tabs History / Playlists / Liked / Watch later / Your videos. */
export function renderLibraryPage(library) {
  const lib = library || {};
  const tabs = [
    { key: "history", label: "History" },
    { key: "playlists", label: "Playlists" },
    { key: "liked", label: "Liked videos" },
    { key: "watchLater", label: "Watch later" },
    { key: "yourVideos", label: "Your videos" },
  ];
  const sections = [
    renderVideoSection("History", lib.history, "No watch history yet."),
    `<section class="yt-library-section"><h2 class="yt-shelf-title">Playlists</h2>` +
      (Array.isArray(lib.playlists) && lib.playlists.length
        ? `<div class="yt-row">${lib.playlists.map(renderPlaylistCard).join("")}</div>`
        : `<div class="yt-empty-small">No playlists yet.</div>`) +
      `</section>`,
    renderVideoSection("Liked videos", lib.liked, "No liked videos yet."),
    renderVideoSection("Watch later", lib.watchLater, "Nothing saved for later."),
    renderVideoSection("Your videos", lib.yourVideos, "No videos of your own."),
  ].join("");
  return (
    `<div class="yt-page yt-library">` +
    `<div class="yt-tabs">${tabs.map((t, i) => `<a class="yt-tab${i === 0 ? " active" : ""}" href="#/library#${t.key}">${escapeHtml(t.label)}</a>`).join("")}</div>` +
    sections +
    `</div>`
  );
}

/** A playlist page. */
export function renderPlaylistPage(page) {
  const p = page || {};
  const pl = p.playlist || {};
  const videos = Array.isArray(p.videos) ? p.videos : [];
  return (
    `<div class="yt-page yt-playlist-page">` +
    `<h1 class="yt-page-title">${escapeHtml(pl.title || "Playlist")}</h1>` +
    (pl.author ? `<div class="yt-watch-meta">${escapeHtml(pl.author)}</div>` : "") +
    `<div class="yt-video-lines">${videos.map(renderVideoLine).join("")}</div>` +
    (videos.length === 0 ? `<div class="yt-empty">This playlist is empty.</div>` : "") +
    (p.continuation ? `<button class="yt-more" id="yt-playlist-more">Load more</button>` : "") +
    `</div>`
  );
}

/** The subscriptions feed. */
export function renderSubscriptionsPage(videos) {
  const list = Array.isArray(videos) ? videos : [];
  return (
    `<div class="yt-page yt-subscriptions">` +
    `<h1 class="yt-page-title">Subscriptions</h1>` +
    (list.length ? `<div class="yt-video-lines">${list.map(renderVideoLine).join("")}</div>` : `<div class="yt-empty">No subscriptions yet.</div>`) +
    `</div>`
  );
}

/** One offline download row. */
export function renderDownloadItem(item) {
  const d = item || {};
  const dur = d.durationSecs ? formatDuration(d.durationSecs) : "";
  return (
    `<div class="yt-download-item" data-download-id="${escapeHtml(d.id)}">` +
    `<div class="yt-download-info">` +
    `<div class="yt-card-title">${escapeHtml(d.title || d.id || "")}</div>` +
    `<div class="yt-card-channel">${escapeHtml(d.channel || "")}${dur ? " · " + escapeHtml(dur) : ""}</div>` +
    `</div>` +
    `<div class="yt-download-actions">` +
    `<button class="yt-btn yt-download-remove" data-download-id="${escapeHtml(d.id)}">Remove</button>` +
    `</div></div>`
  );
}

/** The downloads list. */
export function renderDownloadsPage(items) {
  const list = Array.isArray(items) ? items : [];
  return (
    `<div class="yt-page yt-downloads">` +
    `<h1 class="yt-page-title">Downloads</h1>` +
    (list.length ? list.map(renderDownloadItem).join("") : `<div class="yt-empty">No downloads yet. Use the Download button on a video.</div>`) +
    `</div>`
  );
}

/** Mounts the library view. Handles the not-signed-in state. */
export async function mountLibrary(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = `<div class="yt-page"><div class="loader">Loading…</div></div>`;
  try {
    const lib = await api.library();
    root.innerHTML = renderLibraryPage(lib);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (msg.startsWith("not_signed_in:")) {
      root.innerHTML =
        `<div class="yt-page yt-library"><div class="yt-empty">Sign in to see your library.</div>` +
        `<button class="yt-btn" id="yt-signin-here">Sign in with Google</button></div>`;
      const btn = root.querySelector("#yt-signin-here");
      if (btn) btn.addEventListener("click", () => deps.onSignIn && deps.onSignIn());
    } else {
      root.innerHTML = `<div class="yt-page"><div class="yt-error">${escapeHtml(msg)}</div></div>`;
    }
  }
}

/** Mounts a playlist page. */
export async function mountPlaylist(root, playlistId, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = `<div class="yt-page"><div class="loader">Loading…</div></div>`;
  try {
    const page = await api.playlist(playlistId);
    root.innerHTML = renderPlaylistPage(page);
    let continuation = page.continuation || null;
    const more = root.querySelector("#yt-playlist-more");
    if (more) {
      more.addEventListener("click", async () => {
        if (!continuation) return;
        more.disabled = true;
        more.textContent = "Loading…";
        try {
          const next = await api.playlist(playlistId, continuation);
          const lines = root.querySelector(".yt-video-lines");
          if (lines) lines.insertAdjacentHTML("beforeend", (next.videos || []).map(renderVideoLine).join(""));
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
    }
  } catch (e) {
    root.innerHTML = `<div class="yt-page"><div class="yt-error">${escapeHtml(e && e.message ? e.message : String(e))}</div></div>`;
  }
}

/** Mounts the subscriptions feed. */
export async function mountSubscriptions(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = `<div class="yt-page"><div class="loader">Loading…</div></div>`;
  try {
    const videos = await api.subscriptions();
    root.innerHTML = renderSubscriptionsPage(videos);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (msg.startsWith("not_signed_in:")) {
      root.innerHTML =
        `<div class="yt-page"><div class="yt-empty">Sign in to see your subscriptions.</div>` +
        `<button class="yt-btn" id="yt-signin-here">Sign in with Google</button></div>`;
      const btn = root.querySelector("#yt-signin-here");
      if (btn) btn.addEventListener("click", () => deps.onSignIn && deps.onSignIn());
    } else {
      root.innerHTML = `<div class="yt-page"><div class="yt-error">${escapeHtml(msg)}</div></div>`;
    }
  }
}

/** Mounts the downloads list. */
export async function mountDownloads(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = `<div class="yt-page"><div class="loader">Loading…</div></div>`;
  try {
    const items = await api.downloadList();
    root.innerHTML = renderDownloadsPage(items);
    root.querySelectorAll(".yt-download-remove").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-download-id");
        btn.disabled = true;
        try {
          await api.downloadRemove(id);
          const row = root.querySelector(`.yt-download-item[data-download-id="${CSS.escape(id)}"]`);
          if (row) row.remove();
          if (!root.querySelector(".yt-download-item")) {
            const page = root.querySelector(".yt-downloads");
            if (page) page.insertAdjacentHTML("beforeend", `<div class="yt-empty">No downloads yet. Use the Download button on a video.</div>`);
          }
        } catch {
          btn.disabled = false;
        }
      });
    });
  } catch (e) {
    root.innerHTML = `<div class="yt-page"><div class="yt-error">${escapeHtml(e && e.message ? e.message : String(e))}</div></div>`;
  }
}

/** A "your views" helper used by tests: count of videos in a library page. */
export function libraryVideoCount(library) {
  const lib = library || {};
  return ["history", "liked", "watchLater", "yourVideos"].reduce((n, k) => n + (Array.isArray(lib[k]) ? lib[k].length : 0), 0);
}
