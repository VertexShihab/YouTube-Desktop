// Shell system for the YouTube app on the AniFam shell (rounds 1-3):
// global toast, modal/menu layers with Esc + Ctrl+W ordering, route
// skeletons, empty/error states, offline retry timing, recent
// searches, locally stored watch positions (Continue Watching),
// appearance/general preferences and the shortcut map.
//
// Pure helpers are exported for Node tests; DOM functions guard on
// `document` so importing this module outside a browser is safe.

import { escapeHtml } from "./yt-state.js";
import { icon } from "./icons.js";

/* ------------------------------ layers ------------------------------ */
// One stack for everything that sits over the page: anchored menus,
// the settings sheet, modals. Esc and Ctrl+W close the top layer
// only (AniFam app.js behaviour); the router clears the stack.

const layers = [];

export function registerLayer(close) {
  const layer = { close };
  layers.push(layer);
  return () => {
    const i = layers.indexOf(layer);
    if (i >= 0) layers.splice(i, 1);
  };
}

export function layerCount() {
  return layers.length;
}

/** Closes the top layer. Returns true when a layer was closed. */
export function closeTopLayer() {
  const top = layers[layers.length - 1];
  if (!top) return false;
  top.close();
  return true;
}

export function closeAllLayers() {
  while (layers.length) layers[layers.length - 1].close();
}

/* ------------------------------- toast ------------------------------ */

let toastNode = null;
let toastTimer = null;

/** Global toast, bottom centre, 3400ms (AniFam dom.js). */
export function toast(msg, ms = 3400) {
  if (typeof document === "undefined") return;
  if (toastNode) toastNode.remove();
  toastNode = document.createElement("div");
  toastNode.className = "toast";
  toastNode.setAttribute("role", "status");
  toastNode.textContent = msg;
  document.body.append(toastNode);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastNode?.remove();
    toastNode = null;
  }, ms);
}

/* ------------------------------- modal ------------------------------ */

/**
 * Modal over #modal-root (AniFam .modal-backdrop / .modal shapes).
 * actions: [{ label, primary, danger, onClick }] — onClick returning
 * false keeps the modal open. Backdrop click and Esc/Ctrl+W close.
 */
export function openModal({ title = "", bodyHtml = "", actions = [], small = false } = {}) {
  if (typeof document === "undefined") return () => {};
  const root = document.getElementById("modal-root");
  if (!root) return () => {};
  root.hidden = false;
  root.innerHTML =
    `<div class="modal-backdrop"><div class="modal${small ? " small" : ""}" role="dialog" aria-modal="true">` +
    (title ? `<h2 class="m-title">${escapeHtml(title)}</h2>` : "") +
    `<div class="m-body">${bodyHtml}</div>` +
    (actions.length
      ? `<div class="m-row right">${actions
          .map(
            (a, i) =>
              `<button type="button" class="btn${a.primary ? " primary" : ""}${a.danger ? " danger" : ""}" data-modal-action="${i}">${escapeHtml(a.label)}</button>`
          )
          .join("")}</div>`
      : "") +
    `</div></div>`;
  let unregister = () => {};
  const close = () => {
    unregister();
    root.hidden = true;
    root.innerHTML = "";
  };
  unregister = registerLayer(close);
  root.querySelector(".modal-backdrop").addEventListener("mousedown", (e) => {
    if (e.target.classList.contains("modal-backdrop")) close();
  });
  root.querySelectorAll("[data-modal-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = actions[Number(btn.dataset.modalAction)];
      if (!action || action.onClick?.() !== false) close();
    });
  });
  root.querySelector("[data-modal-action]")?.focus();
  return close;
}

/** Promise confirm dialog; resolves true/false. */
export function confirmModal({ title, body = "", confirmLabel = "Confirm", cancelLabel = "Cancel", danger = false }) {
  return new Promise((resolve) => {
    openModal({
      title,
      small: true,
      bodyHtml: body ? `<p class="m-sub">${escapeHtml(body)}</p>` : "",
      actions: [
        { label: cancelLabel, onClick: () => resolve(false) },
        { label: confirmLabel, primary: !danger, danger, onClick: () => resolve(true) },
      ],
    });
  });
}

/* -------------------------------- menu ------------------------------ */

/**
 * Anchored menu under `anchor`, right-aligned and kept on screen
 * (AniFam dom.js openAt). items: [{ label, icon, hint, danger,
 * onClick }] or { divider: true }.
 */
export function openMenu(anchor, items, { width = 252 } = {}) {
  if (typeof document === "undefined" || !anchor) return () => {};
  const menu = document.createElement("div");
  menu.className = "popover yt-menu";
  menu.setAttribute("role", "menu");
  menu.innerHTML = items
    .map((item, i) =>
      item.divider
        ? `<div class="yt-menu-divider"></div>`
        : `<button type="button" class="yt-menu-item${item.danger ? " danger" : ""}" data-menu-item="${i}" role="menuitem">` +
          (item.icon ? `<span class="yt-menu-ico">${icon(item.icon, 16)}</span>` : "") +
          `<span class="yt-menu-label">${escapeHtml(item.label)}</span>` +
          (item.hint ? `<span class="yt-menu-hint">${escapeHtml(item.hint)}</span>` : "") +
          `</button>`
    )
    .join("");
  menu.style.position = "fixed";
  menu.style.width = width + "px";
  menu.style.zIndex = "210";
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  menu.style.left = Math.max(12, Math.min(r.right - width, window.innerWidth - width - 12)) + "px";
  menu.style.maxHeight = Math.max(160, window.innerHeight - 24) + "px";
  menu.style.overflowY = "auto";
  menu.style.overflowX = "hidden";
  menu.style.overscrollBehavior = "contain";
  menu.style.top = Math.max(12, Math.min(r.bottom + 8, window.innerHeight - menu.offsetHeight - 16)) + "px";

  let unregister = () => {};
  const close = () => {
    unregister();
    document.removeEventListener("mousedown", onOutside, true);
    menu.remove();
  };
  const onOutside = (e) => {
    if (!menu.contains(e.target) && !anchor.contains(e.target)) close();
  };
  unregister = registerLayer(close);
  setTimeout(() => document.addEventListener("mousedown", onOutside, true), 0);
  menu.querySelectorAll("[data-menu-item]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = items[Number(btn.dataset.menuItem)];
      close();
      item?.onClick?.();
    });
  });
  menu.querySelector("[data-menu-item]")?.focus();
  return close;
}

/* ----------------------------- skeletons ---------------------------- */
// Shaped like the final layout (AniFam dom.js skeletons, 16:9 cards
// instead of 2:3 posters). HTML strings; pages paint these first.

const skCards = (n, cls = "yt-card") =>
  Array.from(
    { length: n },
    () =>
      `<div class="${cls} sk"><div class="sk-thumb"></div><div class="sk-line"></div><div class="sk-line short"></div></div>`
  ).join("");

export function skeletonHome() {
  return (
    `<div class="yt-home">` +
    `<div class="hero sk"><div class="hero-info"><div class="sk-line wide"></div><div class="sk-line"></div><div class="sk-line short"></div></div></div>` +
    `<div class="section"><div class="sk-line title"></div><div class="yt-shelf-row">${skCards(5)}</div></div>` +
    `<div class="section"><div class="sk-line title"></div><div class="yt-shelf-row">${skCards(5)}</div></div>` +
    `</div>`
  );
}

export function skeletonGridPage(title = "") {
  return (
    `<div class="yt-page">` +
    (title ? `<h1 class="yt-page-title">${escapeHtml(title)}</h1>` : "") +
    `<div class="yt-grid">${skCards(12)}</div></div>`
  );
}

export function skeletonRowsPage(title = "") {
  const rows = Array.from(
    { length: 6 },
    () => `<div class="yt-row-item sk"><div class="sk-thumb sk-row-thumb"></div><div class="yt-row-info"><div class="sk-line"></div><div class="sk-line short"></div></div></div>`
  ).join("");
  return `<div class="yt-page">${title ? `<h1 class="yt-page-title">${escapeHtml(title)}</h1>` : ""}<div class="yt-search-results">${rows}</div></div>`;
}

export function skeletonShorts() {
  const cards = Array.from(
    { length: 10 },
    () => `<div class="yt-short-card sk"><div class="sk-thumb sk-short-thumb"></div><div class="sk-line"></div></div>`
  ).join("");
  return `<div class="yt-page"><h1 class="yt-page-title">Shorts</h1><div class="yt-shorts-grid">${cards}</div></div>`;
}

export function skeletonProfile() {
  return (
    `<div class="yt-page yt-profile sk">` +
    `<div class="sk-block tall"></div><div class="sk-block"></div><div class="sk-block"></div></div>`
  );
}

export function skeletonWatch() {
  return (
    `<div class="yt-page yt-watch"><div class="yt-watch-main">` +
    `<div class="sk-thumb sk-watch-thumb"></div><div class="sk-line wide"></div><div class="sk-line short"></div>` +
    `</div><aside class="yt-watch-side"><div class="sk-line title"></div>${skCards(4, "yt-related")}</aside></div>`
  );
}

/* --------------------------- empty / error -------------------------- */

/** Quiet empty state (AniFam Design A): icon, title, one sentence, one action. */
export function emptyState({ iconName = "compass", title, sub = "", actionLabel = "", actionId = "yt-empty-action" }) {
  return (
    `<div class="quiet-empty">` +
    `<div class="qe-icon">${icon(iconName, 24)}</div>` +
    `<h2>${escapeHtml(title)}</h2>` +
    (sub ? `<p>${escapeHtml(sub)}</p>` : "") +
    (actionLabel ? `<button type="button" class="btn primary" id="${escapeHtml(actionId)}">${escapeHtml(actionLabel)}</button>` : "") +
    `</div>`
  );
}

const ALERT_ICON =
  `<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" ` +
  `stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<path d="M12 3.5 22 20H2z" /><path d="M12 9.5v5" /><path d="M12 17.5h.01" /></svg>`;

/** Error state with Retry (AniFam dom.js errorState). */
export function errorState({ title = "Something went wrong", message = "", offline = false, retryLabel = "Retry" } = {}) {
  return (
    `<div class="state" role="alert">` +
    `<div class="state-icon">${offline ? icon("bolt", 24) : ALERT_ICON}</div>` +
    `<h2>${escapeHtml(offline ? "You're offline" : title)}</h2>` +
    `<p class="muted">${escapeHtml(
      message ||
        (offline
          ? "YouTube couldn't be reached. Downloaded videos are still in Downloads."
          : "This page couldn't load. Check your connection and try again.")
    )}</p>` +
    `<button type="button" class="btn primary state-retry" data-retry><span class="state-retry-ico">${icon("refresh", 16)}</span><span>${escapeHtml(retryLabel)}</span></button>` +
    (offline ? `<p class="muted" data-retry-countdown></p>` : "") +
    `</div>`
  );
}

/** Wires [data-retry] and the empty-state action inside root. */
export function wireStateActions(root, { onRetry, onAction } = {}) {
  root.querySelector("[data-retry]")?.addEventListener("click", (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    const label = btn.querySelector("span:last-child");
    if (label) label.textContent = "Retrying…";
    onRetry?.();
  });
  if (onAction) root.querySelector("#yt-empty-action")?.addEventListener("click", onAction);
}

/* ------------------------------- offline ---------------------------- */

export const OFFLINE_RETRY_DELAYS = [5, 10, 15, 20, 30];

export function isOfflineError(err) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  const msg = String((err && err.message) || err || "");
  return /offline|network|failed to fetch|connection|timed? ?out|dns|unreachable/i.test(msg);
}

/* --------------------------- recent searches ------------------------ */

const RECENT_KEY = "youtube.recent-searches";
export const RECENT_MAX = 8;

function storage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function listRecentSearches(store = storage()) {
  try {
    const list = JSON.parse(store?.getItem(RECENT_KEY) || "[]");
    return Array.isArray(list) ? list.filter((s) => typeof s === "string" && s).slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

export function addRecentSearch(query, store = storage()) {
  const q = String(query || "").trim();
  if (!q) return listRecentSearches(store);
  const list = [q, ...listRecentSearches(store).filter((s) => s.toLowerCase() !== q.toLowerCase())].slice(0, RECENT_MAX);
  try {
    store?.setItem(RECENT_KEY, JSON.stringify(list));
  } catch { /* ignore */ }
  return list;
}

export function clearRecentSearches(store = storage()) {
  try {
    store?.removeItem(RECENT_KEY);
  } catch { /* ignore */ }
}

/* --------------------------- watch positions ------------------------ */
// The backend stores no resume positions, so the renderer keeps them
// locally: the watch page saves progress, Home shows Continue
// Watching from it, and the card resumes with ?t=<seconds>.

const POSITIONS_KEY = "youtube.watch-positions";
export const POSITIONS_MAX = 24;

export function listPositions(store = storage()) {
  try {
    const map = JSON.parse(store?.getItem(POSITIONS_KEY) || "{}");
    return map && typeof map === "object" && !Array.isArray(map) ? map : {};
  } catch {
    return {};
  }
}

/** Saves progress for a video; finished/near-start videos are dropped. */
export function savePosition(video, seconds, store = storage()) {
  const v = video || {};
  const id = v.id || v.videoId;
  if (!id) return;
  const t = Math.floor(Number(seconds) || 0);
  const dur = Math.floor(Number(v.durationSecs) || 0);
  const map = listPositions(store);
  if (t < 10 || (dur > 0 && t > dur - 15)) {
    delete map[id];
  } else {
    map[id] = {
      id,
      t,
      durationSecs: dur,
      title: v.title || "",
      channelName: v.channelName || "",
      channelId: v.channelId || "",
      thumb: v.thumb || "",
      updated: Date.now(),
    };
  }
  const entries = Object.values(map).sort((a, b) => b.updated - a.updated).slice(0, POSITIONS_MAX);
  try {
    store?.setItem(POSITIONS_KEY, JSON.stringify(Object.fromEntries(entries.map((e) => [e.id, e]))));
  } catch { /* ignore */ }
}

export function getPosition(id, store = storage()) {
  return listPositions(store)[id] || null;
}

/** Continue Watching entries, newest first, with a progress fraction. */
export function listContinue(store = storage()) {
  return Object.values(listPositions(store))
    .filter((e) => e.t >= 10 && (!e.durationSecs || e.t <= e.durationSecs - 15))
    .sort((a, b) => b.updated - a.updated)
    .map((e) => ({ ...e, progress: e.durationSecs ? Math.min(1, e.t / e.durationSecs) : 0 }));
}

/* ------------------------------ preferences ------------------------- */

export const PREF_KEYS = {
  reduceMotion: "youtube.reduce-motion",
  autostart: "youtube.autostart",
  closeToTray: "youtube.close-to-tray",
};

export function getPref(key, store = storage()) {
  try {
    return store?.getItem(key) === "on";
  } catch {
    return false;
  }
}

export function setPref(key, on, store = storage()) {
  try {
    store?.setItem(key, on ? "on" : "off");
  } catch { /* ignore */ }
}

/** Applies the reduce-motion preference (body.reduce-motion, AniFam). */
export function applyReduceMotion() {
  if (typeof document === "undefined") return;
  document.body.classList.toggle("reduce-motion", getPref(PREF_KEYS.reduceMotion));
}

/** Keys Reset settings clears: preferences only, never sign-in,
 *  downloads, watch positions or recent searches. */
export const RESETTABLE_KEYS = [
  "youtube.theme",
  "youtube.font",
  "youtube.accent",
  "youtube.accent.meta",
  "youtube.accent-mode",
  "youtube.accent-custom",
  "youtube.theme-preset",
  "youtube.accent.bg",
  "youtube.sidebar-state",
  "yt.max-height",
  "yt.sponsorblock",
  PREF_KEYS.reduceMotion,
  PREF_KEYS.autostart,
  PREF_KEYS.closeToTray,
];

export function resetSettings(store = storage()) {
  for (const key of RESETTABLE_KEYS) {
    try {
      store?.removeItem(key);
    } catch { /* ignore */ }
  }
}

/* ------------------------------ shortcuts --------------------------- */

/** Ctrl+1..7 sidebar routes, in sidebar order (AniFam app.js). */
export const NAV_ROUTES = ["#/", "#/shorts", "#/subscriptions", "#/library", "#/history", "#/downloads", "#/profile"];

/**
 * Maps a keydown-like event to a shell action, or null.
 * Actions: nav:<hash>, settings, theme, reload, sidebar, search,
 * close-layer, fullscreen (F11).
 */
export function shortcutAction(e) {
  if (!e) return null;
  if (e.key === "F11" && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) return "fullscreen";
  const mod = e.ctrlKey || e.metaKey;
  if (!mod || e.altKey) return null;
  const key = String(e.key || "");
  if (/^[1-7]$/.test(key) && !e.shiftKey) return `nav:${NAV_ROUTES[Number(key) - 1]}`;
  switch (key.toLowerCase()) {
    case ",":
      return "settings";
    case "d":
      return "theme";
    case "r":
      return "reload";
    case "b":
      return "sidebar";
    case "k":
      return "search";
    case "w":
      return "close-layer";
    default:
      return null;
  }
}

/* ------------------------------- avatars ---------------------------- */
// List data carries no channel avatar, so cards and the account chip
// use a deterministic initial disc (the concept's look) instead of a
// fake photo. Real avatar URLs are used wherever the backend has one.

export function channelInitial(name) {
  const clean = String(name || "").trim().replace(/^@/, "");
  return clean ? clean[0].toUpperCase() : "?";
}

const AVATAR_HUES = [350, 20, 45, 140, 175, 205, 255, 290, 320];

export function avatarHue(name) {
  let h = 0;
  for (const ch of String(name || "youtube")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_HUES[h % AVATAR_HUES.length];
}

export function initialDisc(name, cls = "yt-initial") {
  return `<span class="${cls}" style="--disc-hue:${avatarHue(name)}" aria-hidden="true">${escapeHtml(channelInitial(name))}</span>`;
}

/* --------------------------------- hero ----------------------------- */

/** Hero slides: first shelf videos (signed-in feed first), max 8,
 *  deduped, shorts and thumbnail-less videos left out. */
export function heroSlides(page, max = 8) {
  const shelves = Array.isArray(page?.shelves) ? page.shelves : [];
  const seen = new Set();
  const slides = [];
  for (const shelf of shelves) {
    for (const v of shelf.videos || []) {
      if (!v?.id || v.isShort || seen.has(v.id)) continue;
      if (!Array.isArray(v.thumbnails) || !v.thumbnails.length) continue;
      seen.add(v.id);
      slides.push(v);
      if (slides.length >= max) return slides;
    }
    if (slides.length) break; // first shelf with usable videos only
  }
  return slides;
}

/* ---------------------------- settings search ----------------------- */

/** Filters settings entries [{page, label, hint}] by query words. */
export function matchSettings(entries, query) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return entries.slice();
  return entries.filter((entry) => {
    const hay = `${entry.page} ${entry.label} ${entry.hint || ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/* ------------------------- page enter / images ---------------------- */

/** Page-enter stagger + image fade for freshly painted content. */
export function paintPage(root) {
  if (!root || typeof document === "undefined") return;
  const page = root.firstElementChild;
  if (page && !document.body.classList.contains("reduce-motion")) {
    page.classList.remove("page-enter");
    void page.offsetWidth;
    page.classList.add("page-enter");
  }
  root.querySelectorAll("img:not(.img-fade)").forEach((img) => {
    img.classList.add("img-fade");
    const done = () => img.classList.add("loaded");
    if (img.complete) done();
    else {
      img.addEventListener("load", done, { once: true });
      img.addEventListener("error", () => {
        img.classList.add("img-broken");
        done();
      }, { once: true });
    }
  });
}
