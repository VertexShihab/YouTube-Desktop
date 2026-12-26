// Subscriptions page (round 2): one horizontal row of subscribed
// channels (avatar + name) with See all, then the subscription
// videos feed with infinite scroll — youtube.com's layout on the
// AniFam shell. See all opens every channel as a grid/list page.
// Each channel's 3-dot menu sets the bell level (All /
// Personalized / None, using the params YouTube served for that
// channel — never built here) and unsubscribes, both through the
// backend with honest errors. Channel click opens the channel page.

import { escapeHtml, bestThumbnail, saveLocalSubscriptions, listLocalSubscriptions, isIncognito } from "./yt-state.js";
import { readDiskCache, SUBSCRIPTIONS_DISK_KEY } from "./yt-cache.js";
import { renderVideoCard, wireHoverPreview, applyDeArrow, offlineBannerHtml } from "./yt-home.js";
import {
  emptyState, errorState, wireStateActions, isOfflineError,
  paintPage, openMenu, confirmModal, toast, initialDisc,
} from "./yt-shell.js";
import { icon } from "./icons.js";

export const BELL_LEVELS = [
  { key: "all", label: "All", icon: "bellRing" },
  { key: "personalized", label: "Personalized", icon: "bell" },
  { key: "none", label: "None", icon: "bellOff" },
];

export function bellLabel(level) {
  return BELL_LEVELS.find((l) => l.key === level)?.label || "";
}

export function normalizeChannel(raw) {
  const r = raw || {};
  const params = r.notificationParams || {};
  return {
    id: String(r.id || r.channelId || ""),
    title: r.title || r.channelName || "",
    handle: r.handle || "",
    thumbnails: Array.isArray(r.thumbnails) ? r.thumbnails : r.channelThumbnails || [],
    subscribers: r.subscribers || "",
    notificationLevel: BELL_LEVELS.some((l) => l.key === r.notificationLevel) ? r.notificationLevel : null,
    notificationParams: {
      all: params.all || "",
      personalized: params.personalized || "",
      none: params.none || "",
    },
  };
}

/** Appends channels, dropping ids already listed. Returns added. */
export function dedupeAppendChannels(existing, incoming) {
  const seen = new Set((existing || []).map((c) => c.id));
  const added = [];
  for (const raw of incoming || []) {
    const channel = normalizeChannel(raw);
    if (!channel.id || seen.has(channel.id)) continue;
    seen.add(channel.id);
    added.push(channel);
  }
  return added;
}

/** Channels derived from feed videos (offline / fallback paint). */
export function channelsFromVideos(videos) {
  const byId = new Map();
  for (const v of videos || []) {
    if (v?.channelId && !byId.has(v.channelId)) {
      byId.set(v.channelId, normalizeChannel({
        id: v.channelId, title: v.channelName || "", thumbnails: v.channelThumbnails || [],
      }));
    }
  }
  return [...byId.values()];
}

/** The 3-dot menu, described purely so tests can pin it: bell
 *  levels with the current one marked, a level disabled when
 *  YouTube served no params for it, then Visit / Unsubscribe. */
export function describeChannelMenu(channel) {
  const c = normalizeChannel(channel);
  const items = BELL_LEVELS.map((level) => ({
    action: "bell",
    level: level.key,
    label: level.label,
    icon: level.icon,
    selected: c.notificationLevel === level.key,
    disabled: !c.notificationParams[level.key],
    hint: c.notificationLevel === level.key
      ? "Current"
      : !c.notificationParams[level.key]
        ? "Unavailable"
        : "",
  }));
  items.push({ action: "visit", label: "Visit channel", icon: "user" });
  items.push({ action: "unsubscribe", label: "Unsubscribe", icon: "users", danger: true });
  return items;
}

function channelAvatar(channel, cls) {
  const url = bestThumbnail(channel.thumbnails, 160);
  if (url) return `<img class="${cls}" src="${escapeHtml(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-ava-name="${escapeHtml(channel.title || "?")}" />`;
  return initialDisc(channel.title || "?", `${cls} yt-initial`);
}

/** A served avatar URL can still 404 (expired yt3 link): swap the
 *  broken img for the initial disc instead of a blank circle.
 *  Inline onerror is CSP-blocked, so mounts wire this. */
export function wireAvatarFallback(root) {
  root?.querySelectorAll?.("img[data-ava-name]:not([data-ava-wired])").forEach((img) => {
    img.dataset.avaWired = "1";
    const swap = () => {
      const holder = document.createElement("span");
      holder.innerHTML = initialDisc(img.dataset.avaName || "?", `${img.className.replace(/\bimg-fade\b|\bloaded\b|\bimg-broken\b/g, "").trim()} yt-initial`);
      img.replaceWith(holder.firstElementChild);
    };
    if (img.complete && img.naturalWidth === 0 && img.src) swap();
    else img.addEventListener("error", swap, { once: true });
  });
}

function bellBadge(channel) {
  if (!channel.notificationLevel) return "";
  const level = BELL_LEVELS.find((l) => l.key === channel.notificationLevel);
  return `<span class="yt-sub-bell" data-bell-badge title="Notifications: ${escapeHtml(level.label)}">${icon(level.icon, 13)}</span>`;
}

/** One channel in the top row: avatar + name, 3-dot menu. */
export function renderChannelChip(channel) {
  const c = normalizeChannel(channel);
  return (
    `<div class="yt-sub-chip" data-channel-id="${escapeHtml(c.id)}">` +
    `<a class="yt-sub-chip-link" href="#/channel/${escapeHtml(c.id)}" title="${escapeHtml(c.title)}">` +
    `<span class="yt-sub-chip-ava-wrap">${channelAvatar(c, "yt-sub-chip-ava")}${bellBadge(c)}</span>` +
    `<span class="yt-sub-chip-name">${escapeHtml(c.title)}</span></a>` +
    `<button type="button" class="yt-sub-menu-btn" data-channel-menu="${escapeHtml(c.id)}" aria-label="More actions for ${escapeHtml(c.title)}" aria-haspopup="menu">${icon("more", 16)}</button>` +
    `</div>`
  );
}

/** The top channel row (one row, horizontal scroll) + See all. */
export function renderChannelRow(channels) {
  const list = (channels || []).map(normalizeChannel).filter((c) => c.id);
  if (!list.length) return "";
  return (
    `<section class="yt-sub-channels" aria-label="Subscribed channels">` +
    `<div class="yt-sub-channels-head"><h2 class="yt-shelf-title">Channels</h2><span class="grow"></span>` +
    `<a class="yt-sub-see-all" href="#/subscriptions/channels">See all</a></div>` +
    `<div class="yt-sub-row-wrap">` +
    `<button type="button" class="yt-sub-row-nav" data-row-nav="prev" aria-label="Scroll channels back">${icon("chevronLeft", 18)}</button>` +
    `<div class="yt-sub-row">${list.map(renderChannelChip).join("")}` +
    `<a class="yt-sub-chip yt-sub-chip-all" href="#/subscriptions/channels"><span class="yt-sub-chip-ava yt-sub-chip-all-ava">${icon("users", 22)}</span><span class="yt-sub-chip-name">See all</span></a>` +
    `</div>` +
    `<button type="button" class="yt-sub-row-nav" data-row-nav="next" aria-label="Scroll channels forward">${icon("chevronRight", 18)}</button>` +
    `</div></section>`
  );
}

function videoCard(video, eager) {
  // Shorts in the feed open the Shorts player, not watch.
  return video?.isShort
    ? renderVideoCard(video, { eager, href: `#/shorts/${escapeHtml(video.id)}` })
    : renderVideoCard(video, { eager });
}

/** The subscriptions page: channel row, then the videos feed. */
export function renderSubscriptionsPage({ channels = [], videos = [], continuation = null } = {}) {
  const list = Array.isArray(videos) ? videos : [];
  return (
    `<div class="yt-page yt-subscriptions">` +
    `<h1 class="yt-page-title">Subscriptions</h1>` +
    renderChannelRow(channels) +
    (list.length
      ? `<div class="yt-grid" data-subs-videos>${list.map((v, i) => videoCard(v, i < 4)).join("")}</div>`
      : emptyState({
          iconName: "users",
          title: "No subscription videos yet",
          sub: "Latest videos from channels you subscribe to will show up here.",
        })) +
    (continuation ? `<div class="yt-subs-sentinel" data-subs-sentinel><span class="spinner"></span></div>` : "") +
    `</div>`
  );
}

/** One channel card on the See-all page (grid and list share it). */
export function renderChannelCard(channel) {
  const c = normalizeChannel(channel);
  const meta = [c.handle, c.subscribers].filter(Boolean).join(" · ");
  return (
    `<div class="yt-sub-card" data-channel-id="${escapeHtml(c.id)}">` +
    `<a class="yt-sub-card-link" href="#/channel/${escapeHtml(c.id)}">` +
    channelAvatar(c, "yt-sub-card-ava") +
    `<span class="yt-sub-card-text"><span class="yt-sub-card-name">${escapeHtml(c.title)}</span>` +
    (meta ? `<span class="yt-sub-card-meta">${escapeHtml(meta)}</span>` : "") +
    (c.notificationLevel
      ? `<span class="yt-sub-card-bell" data-bell-badge>${icon(BELL_LEVELS.find((l) => l.key === c.notificationLevel).icon, 13)} Notifications: ${escapeHtml(bellLabel(c.notificationLevel))}</span>`
      : "") +
    `</span></a>` +
    `<button type="button" class="yt-sub-menu-btn" data-channel-menu="${escapeHtml(c.id)}" aria-label="More actions for ${escapeHtml(c.title)}" aria-haspopup="menu">${icon("more", 18)}</button>` +
    `</div>`
  );
}

/** The See-all channels page. `view` is "grid" or "list". */
export function renderAllChannelsPage(channels, { view = "grid", continuation = null } = {}) {
  const list = (channels || []).map(normalizeChannel).filter((c) => c.id);
  return (
    `<div class="yt-page yt-subscriptions-all">` +
    `<div class="yt-sub-all-head"><a class="yt-sub-back" href="#/subscriptions" aria-label="Back to Subscriptions">${icon("arrowLeft", 18)}</a>` +
    `<h1 class="yt-page-title">All channels</h1><span class="yt-sub-all-count" data-channel-count>${list.length}</span><span class="grow"></span>` +
    `<input class="yt-sub-filter" type="search" placeholder="Filter channels" aria-label="Filter channels" />` +
    `<div class="yt-sub-view-toggle" role="group" aria-label="Channel layout">` +
    `<button type="button" data-channel-view="grid" class="${view === "grid" ? "on" : ""}" aria-label="Grid view" title="Grid">${icon("gridView", 17)}</button>` +
    `<button type="button" data-channel-view="list" class="${view === "list" ? "on" : ""}" aria-label="List view" title="List">${icon("listView", 17)}</button>` +
    `</div></div>` +
    (list.length
      ? `<div class="yt-sub-cards ${view === "list" ? "list" : "grid"}" data-channel-cards>${list.map(renderChannelCard).join("")}</div>`
      : emptyState({ iconName: "users", title: "No subscriptions yet", sub: "Channels you subscribe to will show up here." })) +
    (continuation ? `<div class="yt-subs-sentinel" data-channels-sentinel><span class="spinner"></span></div>` : "") +
    `</div>`
  );
}

/* ----------------------------- skeletons ---------------------------- */
// Exact-geometry page skeletons (audit 2026-12-26): the shared
// skeletonGridPage thumb is AniFam's 58x82 poster box stretched to
// 277x82 (styles-auth height wins over yt.css aspect-ratio) vs the
// real 277x156 card thumb, and it has no channel row, so the grid
// jumped ~200px when content landed. Inline geometry here keeps
// title / channel row / first grid row at their final positions;
// the grey-alpha shimmer reads in both themes (flat --card is
// near-white on the light page).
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

/** Subscriptions skeleton: title, channel row (164px), feed grid. */
export function skeletonSubscriptionsPage() {
  const chips = Array.from({ length: 10 }, () =>
    `<div style="flex:0 0 96px;display:flex;flex-direction:column;align-items:center;gap:8px;padding:10px 4px 8px;height:106px;box-sizing:border-box">` +
    `<div style="width:64px;height:64px;border-radius:50%;${SK_BG}"></div>${skLine("64px", 12, 0)}</div>`).join("");
  return (
    `<div class="yt-page yt-subscriptions" aria-busy="true">` +
    `<h1 class="yt-page-title">Subscriptions</h1>` +
    `<section class="yt-sub-channels"><div class="yt-sub-channels-head" style="margin-bottom:6px"><h2 class="yt-shelf-title">Channels</h2></div>` +
    `<div style="display:flex;gap:6px;padding:4px 2px 8px;overflow:hidden">${chips}</div></section>` +
    skGrid() +
    `</div>`
  );
}

/** See-all skeleton: head row, then channel cards in the saved view. */
export function skeletonAllChannelsPage(view = "grid") {
  const card = () =>
    `<div class="yt-sub-card sk" aria-hidden="true"><div class="yt-sub-card-link">` +
    `<div style="width:52px;height:52px;flex:none;border-radius:50%;${SK_BG}"></div>` +
    `<div style="flex:1;min-width:0">${skLine("65%", 14, 2)}${skLine("45%", 12, 8)}</div></div></div>`;
  return (
    `<div class="yt-page yt-subscriptions-all" aria-busy="true">` +
    `<div class="yt-sub-all-head"><h1 class="yt-page-title">All channels</h1></div>` +
    `<div class="yt-sub-cards ${view === "list" ? "list" : "grid"}">${Array.from({ length: 12 }, card).join("")}</div>` +
    `</div>`
  );
}

/* ------------------------------ mounts ----------------------------- */

function diskStore() {
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; }
}
const isOfflineNow = () => typeof navigator !== "undefined" && navigator.onLine === false;
const notSignedIn = (e) => String(e?.message || e || "").startsWith("not_signed_in:");

function signInGate(root, deps) {
  root.innerHTML = `<div class="yt-page">${emptyState({
    iconName: "user",
    title: "Sign in to see your subscriptions",
    sub: "Sign in with Google to see your feed, subscriptions, likes and history.",
    actionLabel: "Sign in with Google",
  })}</div>`;
  wireStateActions(root, { onAction: () => deps.onSignIn?.() });
}

/** Shared channel-menu wiring for the row and the See-all page.
 *  `state` is { channels, api, onRemoved(channel) }. */
function wireChannelMenus(root, state) {
  root.querySelectorAll("[data-channel-menu]").forEach((btn) => {
    if (btn.dataset.wired) return;
    btn.dataset.wired = "1";
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const channel = state.channels.find((c) => c.id === btn.dataset.channelMenu);
      if (!channel) return;
      const items = [
        { header: { name: channel.title, sub: channel.handle || channel.subscribers || "", photo: bestThumbnail(channel.thumbnails, 88) } },
        { section: "Notifications" },
        ...describeChannelMenu(channel)
          .filter((item) => item.action === "bell")
          .map((item) => ({
            label: item.label,
            icon: item.selected ? "check" : item.icon,
            hint: item.hint,
            onClick: () => setBell(channel, item),
          })),
        { divider: true },
        { label: "Visit channel", icon: "user", onClick: () => { location.hash = `#/channel/${channel.id}`; } },
        { label: "Unsubscribe", icon: "users", danger: true, onClick: () => unsubscribe(channel) },
      ];
      openMenu(btn, items, { width: 264 });
    });
  });

  async function setBell(channel, item) {
    if (item.selected) return;
    const params = channel.notificationParams[item.level];
    if (!params || typeof state.api.subscriptionNotification !== "function") {
      toast("YouTube did not offer notification options for this channel");
      return;
    }
    try {
      const result = await state.api.subscriptionNotification(channel.id, item.level, params);
      channel.notificationLevel = result?.level || item.level;
      repaintChannel(root, channel);
      wireAvatarFallback(root);
      wireChannelMenus(root, state);
      toast(result?.verified ? `Notifications: ${item.label}` : "Notification preference sent");
    } catch (e) {
      toast(notSignedIn(e) ? "Sign in to change notifications" : e?.message || "Notifications could not be changed");
    }
  }

  async function unsubscribe(channel) {
    const ok = await confirmModal({
      title: `Unsubscribe from ${channel.title}?`,
      body: "New videos from this channel will stop showing in Subscriptions.",
      confirmLabel: "Unsubscribe",
      danger: true,
    });
    if (!ok) return;
    try {
      await state.api.action({ kind: "unsubscribe", channelId: channel.id });
      state.channels = state.channels.filter((c) => c.id !== channel.id);
      root.querySelectorAll(`[data-channel-id="${CSS.escape(channel.id)}"]`).forEach((el) => el.remove());
      const count = root.querySelector("[data-channel-count]");
      if (count) count.textContent = String(state.channels.length);
      saveLocalSubscriptions(state.channels.map((c) => ({ id: c.id, title: c.title, handle: c.handle, thumbnails: c.thumbnails })));
      toast(`Unsubscribed from ${channel.title}`);
      state.onRemoved?.(channel);
    } catch (e) {
      toast(notSignedIn(e) ? "Sign in to unsubscribe" : e?.message || "Unsubscribe did not work");
    }
  }
}

function repaintChannel(root, channel) {
  root.querySelectorAll(`[data-channel-id="${CSS.escape(channel.id)}"]`).forEach((el) => {
    const isCard = el.classList.contains("yt-sub-card");
    const fresh = document.createElement("div");
    fresh.innerHTML = isCard ? renderChannelCard(channel) : renderChannelChip(channel);
    el.replaceWith(fresh.firstElementChild);
  });
}

async function loadChannels(api) {
  if (typeof api.subscribedChannels === "function") {
    const page = await api.subscribedChannels(null);
    return { channels: dedupeAppendChannels([], page?.channels || []), continuation: page?.continuation || null };
  }
  return { channels: dedupeAppendChannels([], listLocalSubscriptions()), continuation: null };
}

async function loadFeed(api, continuation = null) {
  if (typeof api.subscriptionsFeed === "function") {
    const page = await api.subscriptionsFeed(continuation);
    return { videos: page?.videos || [], continuation: page?.continuation || null };
  }
  const videos = await api.subscriptions();
  return { videos: Array.isArray(videos) ? videos : [], continuation: null };
}

/** Mounts Subscriptions: channel row + infinite videos feed.
 *  Cache-first: the disk copy paints instantly on revisit (no
 *  skeleton flash), then the fresh page swaps in without replaying
 *  the page-enter animation. Incognito never reads the disk copy. */
export async function mountSubscriptionsPage(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  let destroyed = false;
  const cleanup = () => { destroyed = true; observer?.disconnect(); };
  let observer = null;

  const paintCached = (offline) => {
    if (isIncognito()) return false;
    const videos = readDiskCache(diskStore(), SUBSCRIPTIONS_DISK_KEY);
    if (!Array.isArray(videos) || !videos.length) return false;
    const channels = dedupeAppendChannels([], listLocalSubscriptions());
    root.innerHTML = (offline ? offlineBannerHtml() : "") + renderSubscriptionsPage({
      channels: channels.length ? channels : channelsFromVideos(videos),
      videos,
    });
    paintPage(root);
    wireAvatarFallback(root);
    wireChannelMenus(root, { channels: channels.length ? channels : channelsFromVideos(videos), api });
    wireHoverPreview(root, { api, onSave: deps.onSave });
    return true;
  };
  if (isOfflineNow() && paintCached(true)) return cleanup;

  const cachedPainted = paintCached(false);
  if (!cachedPainted) root.innerHTML = skeletonSubscriptionsPage();
  const [channelsResult, feedResult] = await Promise.allSettled([loadChannels(api), loadFeed(api)]);
  if (destroyed) return cleanup;
  if (feedResult.status === "rejected" && channelsResult.status === "rejected") {
    const e = feedResult.reason;
    if (notSignedIn(e)) signInGate(root, deps);
    else if (cachedPainted) toast("Subscriptions could not refresh");
    else if (isOfflineError(e) && paintCached(true)) { /* painted */ }
    else {
      root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "" })}</div>`;
      wireStateActions(root, { onRetry: () => mountSubscriptionsPage(root, deps) });
    }
    return cleanup;
  }
  const videos = feedResult.status === "fulfilled" ? feedResult.value.videos : [];
  let continuation = feedResult.status === "fulfilled" ? feedResult.value.continuation : null;
  let channels = channelsResult.status === "fulfilled" ? channelsResult.value.channels : [];
  if (!channels.length) channels = channelsFromVideos(videos);
  if (channels.length) {
    saveLocalSubscriptions(channels.map((c) => ({ id: c.id, title: c.title, handle: c.handle, thumbnails: c.thumbnails })));
  }

  root.innerHTML = renderSubscriptionsPage({ channels, videos, continuation });
  // A cache-first repaint is not a page enter: no 320ms jump.
  if (cachedPainted && root.firstElementChild) root.firstElementChild.dataset.pageEntered = "1";
  paintPage(root);
  wireAvatarFallback(root);
  const state = { channels, api };
  wireChannelMenus(root, state);
  wireHoverPreview(root, { api, onSave: deps.onSave });
  applyDeArrow(root);

  // Channel row arrows scroll one row-width at a time.
  const row = root.querySelector(".yt-sub-row");
  root.querySelectorAll("[data-row-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      row?.scrollBy({ left: (btn.dataset.rowNav === "next" ? 1 : -1) * row.clientWidth * 0.8, behavior: "smooth" });
    });
  });

  // Infinite videos feed. The observer roots at #view (the scroll
  // pane): a viewport-rooted observer's rootMargin is clipped by
  // #view, so prefetch never happened and the spinner sat visible
  // at the bottom. Continuation pages can repeat videos already
  // shown; dedupe by id, and stop on an empty/repeated token.
  const sentinel = root.querySelector("[data-subs-sentinel]");
  if (sentinel && continuation) {
    const seen = new Set(videos.map((v) => v.id));
    let loading = false;
    observer = new IntersectionObserver(async (entries) => {
      if (!entries.some((entry) => entry.isIntersecting) || loading || destroyed) return;
      loading = true;
      try {
        const used = continuation;
        const page = await loadFeed(api, continuation);
        const fresh = (page.videos || []).filter((v) => v?.id && !seen.has(v.id) && seen.add(v.id));
        continuation = page.continuation && page.continuation !== used && (page.videos || []).length
          ? page.continuation : null;
        const grid = root.querySelector("[data-subs-videos]");
        if (fresh.length) grid?.insertAdjacentHTML("beforeend", fresh.map((v) => videoCard(v, false)).join(""));
        paintPage(root);
        wireAvatarFallback(root);
        wireHoverPreview(root, { api, onSave: deps.onSave });
        applyDeArrow(root);
        if (!continuation) {
          sentinel.remove();
          observer?.disconnect();
        }
      } catch {
        sentinel.innerHTML = `<button type="button" class="yt-more">Load more</button>`;
        sentinel.querySelector("button")?.addEventListener("click", () => {
          sentinel.innerHTML = `<span class="spinner"></span>`;
          loading = false;
          observer?.unobserve(sentinel);
          observer?.observe(sentinel);
        }, { once: true });
      } finally {
        loading = false;
      }
    }, { root: root.closest?.("#view") || null, rootMargin: "900px 0px" });
    observer.observe(sentinel);
  }
  return cleanup;
}

/** Mounts See all: every subscribed channel, grid/list + filter,
 *  loading further FEchannels pages as the sentinel shows. */
export async function mountAllChannels(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  let destroyed = false;
  let observer = null;
  const cleanup = () => { destroyed = true; observer?.disconnect(); };
  let view = "grid";
  try { view = localStorage.getItem("yt.subs-channels-view") === "list" ? "list" : "grid"; } catch { /* grid */ }

  // Cache-first from the local channel list (no skeleton flash on
  // revisit); incognito never reads it.
  const localChannels = isIncognito() ? [] : dedupeAppendChannels([], listLocalSubscriptions());
  const cachedPainted = localChannels.length > 0;
  if (cachedPainted) {
    root.innerHTML = renderAllChannelsPage(localChannels, { view });
    paintPage(root);
    wireAvatarFallback(root);
  } else {
    root.innerHTML = skeletonAllChannelsPage(view);
  }
  let channels = [];
  let continuation = null;
  try {
    const page = await loadChannels(api);
    channels = page.channels;
    continuation = page.continuation;
  } catch (e) {
    if (destroyed) return cleanup;
    if (notSignedIn(e)) signInGate(root, deps);
    else if (cachedPainted) {
      toast("Channels could not refresh");
      wireChannelMenus(root, { channels: localChannels, api });
    }
    else {
      root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "" })}</div>`;
      wireStateActions(root, { onRetry: () => mountAllChannels(root, deps) });
    }
    return cleanup;
  }
  if (destroyed) return cleanup;

  root.innerHTML = renderAllChannelsPage(channels, { view, continuation });
  if (cachedPainted && root.firstElementChild) root.firstElementChild.dataset.pageEntered = "1";
  paintPage(root);
  wireAvatarFallback(root);
  const state = { channels, api };
  wireChannelMenus(root, state);

  const cardsEl = root.querySelector("[data-channel-cards]");
  root.querySelectorAll("[data-channel-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      view = btn.dataset.channelView;
      try { localStorage.setItem("yt.subs-channels-view", view); } catch { /* ignore */ }
      root.querySelectorAll("[data-channel-view]").forEach((b) => b.classList.toggle("on", b === btn));
      cardsEl?.classList.toggle("list", view === "list");
      cardsEl?.classList.toggle("grid", view === "grid");
    });
  });
  const applyFilter = () => {
    const query = (root.querySelector(".yt-sub-filter")?.value || "").trim().toLowerCase();
    let shown = 0;
    cardsEl?.querySelectorAll(".yt-sub-card").forEach((card) => {
      const channel = state.channels.find((c) => c.id === card.dataset.channelId);
      const match = !query || `${channel?.title || ""} ${channel?.handle || ""}`.toLowerCase().includes(query);
      card.hidden = !match;
      if (match) shown++;
    });
    const count = root.querySelector("[data-channel-count]");
    if (count) count.textContent = String(shown);
  };
  root.querySelector(".yt-sub-filter")?.addEventListener("input", applyFilter);

  const sentinel = root.querySelector("[data-channels-sentinel]");
  if (sentinel && continuation && typeof api.subscribedChannels === "function") {
    let loading = false;
    observer = new IntersectionObserver(async (entries) => {
      if (!entries.some((entry) => entry.isIntersecting) || loading || destroyed) return;
      loading = true;
      try {
        const page = await api.subscribedChannels(continuation);
        continuation = page?.continuation || null;
        const added = dedupeAppendChannels(state.channels, page?.channels || []);
        state.channels = [...state.channels, ...added];
        cardsEl?.insertAdjacentHTML("beforeend", added.map(renderChannelCard).join(""));
        paintPage(root);
        wireAvatarFallback(root);
        wireChannelMenus(root, state);
        applyFilter();
        if (!continuation) {
          sentinel.remove();
          observer?.disconnect();
        }
      } catch {
        sentinel.innerHTML = `<button type="button" class="yt-more">Load more</button>`;
        sentinel.querySelector("button")?.addEventListener("click", () => {
          sentinel.innerHTML = `<span class="spinner"></span>`;
          loading = false;
          observer?.unobserve(sentinel);
          observer?.observe(sentinel);
        }, { once: true });
      } finally {
        loading = false;
      }
    }, { root: root.closest?.("#view") || null, rootMargin: "900px 0px" });
    observer.observe(sentinel);
  }
  return cleanup;
}
