// Channel pages (round 3): AniFam detail-hero shape header (avatar,
// name, handle, subscribers, Subscribe pill), tabs Videos / Shorts /
// Playlists / About (About only when the backend sent a description),
// grids in AniFam shapes, Load more wired to the continuation.

import { escapeHtml, bestThumbnail } from "./yt-state.js";
import { renderPlaylistCard } from "./yt-search.js";
import { renderVideoCard, wireHoverPreview } from "./yt-home.js";
import {
  initialDisc,
  skeletonGridPage,
  emptyState,
  errorState,
  wireStateActions,
  isOfflineError,
  paintPage,
  toast,
} from "./yt-shell.js";

/** The channel header: avatar, name, handle, subscribers, subscribe. */
export function renderChannelHeader(channel) {
  const c = channel || {};
  const avatar = bestThumbnail(c.thumbnails, 176);
  return (
    `<div class="yt-channel-header">` +
    `<div class="yt-avatar yt-avatar-lg">` + (avatar ? `<img src="${escapeHtml(avatar)}" alt="" loading="lazy" />` : initialDisc(c.title, "yt-initial yt-initial-xl")) + `</div>` +
    `<div class="yt-channel-info">` +
    `<h1 class="yt-page-title">${escapeHtml(c.title || "")}</h1>` +
    (c.handle ? `<div class="yt-channel-handle">${escapeHtml(c.handle)}</div>` : "") +
    (c.subscribers ? `<div class="yt-watch-meta">${escapeHtml(c.subscribers)}</div>` : "") +
    `</div>` +
    `<button type="button" class="yt-btn yt-subscribe" id="yt-channel-subscribe" data-channel-id="${escapeHtml(c.id || "")}">Subscribe</button>` +
    `</div>`
  );
}

export function channelTabs(channel) {
  const tabs = [
    { key: "videos", label: "Videos" },
    { key: "shorts", label: "Shorts" },
    { key: "playlists", label: "Playlists" },
  ];
  if ((channel || {}).description) tabs.push({ key: "about", label: "About" });
  return tabs;
}

/** The whole channel page. `tab` is videos/shorts/playlists/about. */
export function renderChannelPage(page, tab) {
  const p = page || {};
  const channel = p.channel || {};
  const tabs = channelTabs(channel);
  const active = tabs.some((t) => t.key === tab) ? tab : "videos";
  const tabLink = (t) =>
    `<a class="yt-tab${active === t.key ? " active" : ""}" href="#/channel/${escapeHtml(channel.id || "")}?tab=${t.key}">${escapeHtml(t.label)}</a>`;
  let body = "";
  if (active === "about") {
    body =
      `<div class="yt-channel-about">` +
      (channel.description ? `<p class="yt-channel-desc">${escapeHtml(channel.description)}</p>` : "") +
      `<div class="yt-about-rows">` +
      (channel.handle ? `<div class="yt-about-row"><span>Handle</span><b>${escapeHtml(channel.handle)}</b></div>` : "") +
      (channel.subscribers ? `<div class="yt-about-row"><span>Subscribers</span><b>${escapeHtml(channel.subscribers)}</b></div>` : "") +
      `</div></div>`;
  } else if (active === "shorts") {
    const shorts = Array.isArray(p.shorts) ? p.shorts : [];
    body = shorts.length
      ? `<div class="yt-shorts-grid">${shorts
          .map((v) => {
            const thumb = (v.thumbnails || [])[v.thumbnails.length - 1]?.url || "";
            return `<a class="yt-short-card" href="#/watch/${escapeHtml(v.id)}"><div class="yt-short-thumb">${thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : ""}</div><div class="yt-card-title">${escapeHtml(v.title || "")}</div></a>`;
          })
          .join("")}</div>`
      : emptyState({ iconName: "bolt", title: "No shorts", sub: "This channel has not posted any shorts." });
  } else if (active === "playlists") {
    const lists = Array.isArray(p.playlists) ? p.playlists : [];
    body = lists.length
      ? `<div class="yt-grid">${lists.map(renderPlaylistCard).join("")}</div>`
      : emptyState({ iconName: "listView", title: "No playlists", sub: "This channel has no public playlists." });
  } else {
    const videos = Array.isArray(p.videos) ? p.videos : [];
    body = videos.length
      ? `<div class="yt-grid">${videos.map((v) => renderVideoCard(v)).join("")}</div>`
      : emptyState({ iconName: "film", title: "No videos", sub: "This channel has not posted any videos." });
  }
  return (
    `<div class="yt-page yt-channel-page">` +
    renderChannelHeader(channel) +
    `<div class="yt-tabs" role="tablist">${tabs.map(tabLink).join("")}</div>` +
    body +
    (p.continuation && active !== "about" ? `<button type="button" class="yt-more" id="yt-channel-more">Load more</button>` : "") +
    `</div>`
  );
}

/** Mounts a channel page. */
export async function mountChannel(root, channelId, tab, deps = {}) {
  const api = deps.youtube || window.youtube;
  const activeTab = tab || "videos";
  root.innerHTML = skeletonGridPage("");
  let page;
  try {
    // About is description data from the videos tab response; the
    // backend has no separate about tab, so fetch videos for it.
    page = await api.channel(channelId, activeTab === "about" ? "videos" : activeTab);
  } catch (e) {
    root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "", offline: isOfflineError(e) })}</div>`;
    wireStateActions(root, { onRetry: () => mountChannel(root, channelId, tab, deps) });
    return;
  }
  root.innerHTML = renderChannelPage(page, activeTab);
  paintPage(root);
  wireHoverPreview(root, { onSave: deps.onSave });

  const sub = root.querySelector("#yt-channel-subscribe");
  sub?.addEventListener("click", async () => {
    try {
      await api.action({ kind: "subscribe", channelId });
      sub.textContent = "Subscribed";
      sub.disabled = true;
      toast("Subscribed");
    } catch {
      toast("Sign in to subscribe");
    }
  });

  let continuation = page.continuation || null;
  const more = root.querySelector("#yt-channel-more");
  more?.addEventListener("click", async () => {
    if (!continuation) return;
    more.disabled = true;
    more.textContent = "Loading…";
    try {
      const next = await api.channel(channelId, activeTab, continuation);
      const grid = root.querySelector(".yt-grid, .yt-shorts-grid");
      if (grid) {
        const items =
          activeTab === "playlists"
            ? (next.playlists || []).map(renderPlaylistCard).join("")
            : activeTab === "shorts"
              ? (next.shorts || [])
                  .map((v) => {
                    const thumb = (v.thumbnails || [])[v.thumbnails.length - 1]?.url || "";
                    return `<a class="yt-short-card" href="#/watch/${escapeHtml(v.id)}"><div class="yt-short-thumb">${thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : ""}</div><div class="yt-card-title">${escapeHtml(v.title || "")}</div></a>`;
                  })
                  .join("")
              : (next.videos || []).map((v) => renderVideoCard(v)).join("");
        grid.insertAdjacentHTML("beforeend", items);
        paintPage(root);
        wireHoverPreview(grid, { onSave: deps.onSave });
      }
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
