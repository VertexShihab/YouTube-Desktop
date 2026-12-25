// Channel pages: header, tabs (Videos / Shorts / Playlists) and subscription.

import { escapeHtml, bestThumbnail } from "./yt-state.js";
import { renderVideoRow, renderPlaylistCard } from "./yt-search.js";

/** The channel header: avatar, name, handle, subscribers, description. */
export function renderChannelHeader(channel) {
  const c = channel || {};
  const avatar = bestThumbnail(c.thumbnails, 176);
  return (
    `<div class="yt-channel-header">` +
    `<div class="yt-avatar yt-avatar-lg">` + (avatar ? `<img src="${escapeHtml(avatar)}" alt="" loading="lazy" />` : "") + `</div>` +
    `<div class="yt-channel-info">` +
    `<h1 class="yt-page-title">${escapeHtml(c.title || "")}</h1>` +
    (c.handle ? `<div class="yt-channel-handle">${escapeHtml(c.handle)}</div>` : "") +
    (c.subscribers ? `<div class="yt-watch-meta">${escapeHtml(c.subscribers)}</div>` : "") +
    (c.description ? `<div class="yt-channel-desc">${escapeHtml(c.description)}</div>` : "") +
    `</div>` +
    `<button class="yt-btn yt-subscribe" id="yt-channel-subscribe" data-channel-id="${escapeHtml(c.id || "")}">Subscribe</button>` +
    `</div>`
  );
}

/** The whole channel page. `tab` is "videos", "shorts" or "playlists". */
export function renderChannelPage(page, tab) {
  const p = page || {};
  const active = tab || "videos";
  const tabLink = (key, label) => `<a class="yt-tab${active === key ? " active" : ""}" href="#/channel/${escapeHtml((p.channel || {}).id || "")}?tab=${key}">${escapeHtml(label)}</a>`;
  let body = "";
  if (active === "shorts") {
    const shorts = Array.isArray(p.shorts) ? p.shorts : [];
    body = shorts.length ? `<div class="yt-row">${shorts.map(renderVideoRow).join("")}</div>` : `<div class="yt-empty">No shorts.</div>`;
  } else if (active === "playlists") {
    const lists = Array.isArray(p.playlists) ? p.playlists : [];
    body = lists.length ? `<div class="yt-row">${lists.map(renderPlaylistCard).join("")}</div>` : `<div class="yt-empty">No playlists.</div>`;
  } else {
    const videos = Array.isArray(p.videos) ? p.videos : [];
    body = videos.length ? `<div class="yt-search-results">${videos.map(renderVideoRow).join("")}</div>` : `<div class="yt-empty">No videos.</div>`;
  }
  return (
    `<div class="yt-page yt-channel-page">` +
    renderChannelHeader(p.channel) +
    `<div class="yt-tabs">${tabLink("videos", "Videos")}${tabLink("shorts", "Shorts")}${tabLink("playlists", "Playlists")}</div>` +
    body +
    (p.continuation ? `<button class="yt-more" id="yt-channel-more">Load more</button>` : "") +
    `</div>`
  );
}

/** Mounts a channel page. */
export async function mountChannel(root, channelId, tab, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = `<div class="yt-page"><div class="loader">Loading…</div></div>`;
  try {
    const page = await api.channel(channelId, tab || "videos");
    root.innerHTML = renderChannelPage(page, tab || "videos");
    const sub = root.querySelector("#yt-channel-subscribe");
    if (sub) {
      sub.addEventListener("click", async () => {
        try {
          await api.action({ kind: "subscribe", channelId });
          sub.textContent = "Subscribed";
          sub.disabled = true;
        } catch {
          sub.textContent = "Sign in to subscribe";
        }
      });
    }
  } catch (e) {
    root.innerHTML = `<div class="yt-page"><div class="yt-error">${escapeHtml(e && e.message ? e.message : String(e))}</div></div>`;
  }
}
