// Shared state and small pure helpers for the YouTube views.
//
// Pure functions (formatViews, formatDuration, timeAgo, escapeHtml) are
// exported so they can be unit tested with Node.

export const state = {
  signedIn: false,
  channel: null,
  /** Account profile from yt_account: {name, handle, email, photo, channels}. */
  account: null,
  /** The video currently open in the watch page: { details, streams, ... } */
  watch: null,
  /** The video id currently loaded. */
  videoId: null,
  /** Highest quality the user wants (0 = auto / 1080). */
  maxHeight: 1080,
  /** SponsorBlock auto-skip on/off (persisted in localStorage). */
  sponsorBlock: localStorage.getItem("yt.sponsorblock") !== "off",
  /** Incognito: no history/search/resume writes while on. */
  incognito: false,
  /** DeArrow clickbait title/thumbnail replacement (opt-in). */
  dearrow: false,
  /** True when navigator reports offline (painted by yt-app). */
  offline: false,
  /** History of watch pages within the session, for Back. */
  watchHistory: [],
};

const SETTINGS_KEYS = {
  maxHeight: "yt.max-height",
  sponsorBlock: "yt.sponsorblock",
  dearrow: "yt.dearrow",
};

/** Restores persisted settings. */
export function loadSettings() {
  try {
    const h = parseInt(localStorage.getItem(SETTINGS_KEYS.maxHeight) || "", 10);
    if (Number.isFinite(h) && h >= 144 && h <= 2160) state.maxHeight = h;
  } catch { /* ignore */ }
  state.sponsorBlock = localStorage.getItem(SETTINGS_KEYS.sponsorBlock) !== "off";
  state.dearrow = localStorage.getItem(SETTINGS_KEYS.dearrow) === "on";
  state.incognito = readIncognitoFlag();
}

export function setMaxHeight(h) {
  state.maxHeight = h;
  try { localStorage.setItem(SETTINGS_KEYS.maxHeight, String(h)); } catch { /* ignore */ }
}

export function setSponsorBlock(on) {
  state.sponsorBlock = !!on;
  try { localStorage.setItem(SETTINGS_KEYS.sponsorBlock, on ? "on" : "off"); } catch { /* ignore */ }
}

/** Escapes text for safe innerHTML interpolation. */
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * YouTube's short count format: 999, 1K, 1.6K, 52K, 999K, 1M,
 * 1.4B. Truncated, never rounded up (9,999 is 9.9K, 999,999 is
 * 999K), one decimal under 100 of a unit, ".0" trimmed.
 * "" for null/undefined/non-finite.
 */
export function formatViews(n) {
  if (n === null || n === undefined || n === "" || !Number.isFinite(Number(n))) return "";
  const value = Math.max(0, Math.floor(Number(n)));
  if (value < 1000) return String(value);
  const units = [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]];
  for (const [div, suffix] of units) {
    if (value < div) continue;
    const scaled = value / div;
    if (scaled >= 100) return `${Math.floor(scaled)}${suffix}`;
    const truncated = Math.floor(scaled * 10) / 10;
    return `${Number.isInteger(truncated) ? truncated : truncated.toFixed(1)}${suffix}`;
  }
  return String(value);
}

/** "1:05" / "1:02:03" for seconds. */
export function formatDuration(totalSecs) {
  const s = Math.max(0, Math.floor(Number(totalSecs) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (x) => String(x).padStart(2, "0");
  if (h > 0) return `${h}:${pad(m)}:${pad(sec)}`;
  return `${m}:${pad(sec)}`;
}

/** A short "2 days ago"-style text from a date string, or the input itself. */
export function timeAgo(dateOrText) {
  if (!dateOrText) return "";
  const text = String(dateOrText);
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) return text;
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)} minutes ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} hours ago`;
  if (diff < 30 * 86400) return `${Math.floor(diff / 86400)} days ago`;
  if (diff < 365 * 86400) return `${Math.floor(diff / (30 * 86400))} months ago`;
  return `${Math.floor(diff / (365 * 86400))} years ago`;
}

/** The thumbnail URL to show for a video: prefers the widest <= 720. */
export function bestThumbnail(thumbnails, maxWidth = 720) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return "";
  const under = thumbnails.filter((t) => (t.width || 0) <= maxWidth && t.url);
  if (under.length > 0) {
    return under.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a)).url;
  }
  return thumbnails[thumbnails.length - 1].url || "";
}

/* ------------------------- storage helpers ------------------------ */

export function safeStore(kind = "localStorage") {
  try {
    return typeof globalThis !== "undefined" ? globalThis[kind] || null : null;
  } catch {
    return null;
  }
}
function storeGet(store, key) {
  try { return store?.getItem(key) ?? null; } catch { return null; }
}
function storeSet(store, key, value) {
  try { store?.setItem(key, value); return true; } catch { return false; }
}
function storeRemove(store, key) {
  try { store?.removeItem(key); } catch { /* ignore */ }
}
function readJson(store, key, fallback) {
  try {
    const raw = storeGet(store, key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/* ----------------------------- incognito -------------------------- */
// Session-scoped flag (sessionStorage "yt.incognito" = "on"/"off") so
// it survives a reload of the same window but is not a permanent
// preference. While on: yt-shell savePosition/addRecentSearch are
// no-ops, Home shows no Continue Watching and does not ask for
// account history, the bridge does not write the disk home cache,
// and the queue is memory-only. The watch/player worker should
// check isIncognito() / state.incognito / sessionStorage before
// writing resume positions or history actions.

export const INCOGNITO_KEY = "yt.incognito";
const incognitoListeners = new Set();

export function readIncognitoFlag(store = safeStore("sessionStorage")) {
  return storeGet(store, INCOGNITO_KEY) === "on";
}
export function isIncognito() {
  return !!state.incognito;
}
/** True when history/search/resume writes are allowed. */
export function shouldRecord() {
  return !state.incognito;
}
export function setIncognito(on, store = safeStore("sessionStorage")) {
  state.incognito = !!on;
  storeSet(store, INCOGNITO_KEY, on ? "on" : "off");
  if (typeof document !== "undefined") {
    document.body?.classList.toggle("incognito", !!on);
    const chip = document.getElementById("incognito-chip");
    if (chip) chip.hidden = !on;
  }
  for (const fn of [...incognitoListeners]) {
    try { fn(state.incognito); } catch { /* listener errors stay local */ }
  }
  return state.incognito;
}
export function onIncognitoChange(fn) {
  incognitoListeners.add(fn);
  return () => incognitoListeners.delete(fn);
}
state.incognito = readIncognitoFlag();

/* ------------------------------ DeArrow --------------------------- */
// Opt-in, off by default. When on, card titles/thumbnails are
// replaced from the DeArrow branding API (same project as
// SponsorBlock): GET https://sponsor.ajay.app/api/branding?videoID=
// The video ID is sent to SponsorBlock's server, which the
// settings note says plainly. Failures keep the original card.

export const DEARROW_KEY = SETTINGS_KEYS.dearrow;
const dearrowCache = new Map(); // videoId -> Promise<{title,thumbnail}|null>

export function setDeArrow(on, store = safeStore()) {
  state.dearrow = !!on;
  storeSet(store, DEARROW_KEY, on ? "on" : "off");
  if (!on) dearrowCache.clear();
  return state.dearrow;
}
state.dearrow = storeGet(safeStore(), DEARROW_KEY) === "on";

/** Picks the best DeArrow title/thumbnail from a branding payload. */
export function parseDeArrow(data, videoId) {
  if (!data || typeof data !== "object") return null;
  const titles = Array.isArray(data.titles) ? data.titles : [];
  const titleEntry =
    titles.find((t) => t && !t.original && typeof t.title === "string" && t.title.trim()) || null;
  const thumbs = Array.isArray(data.thumbnails) ? data.thumbnails : [];
  const thumbEntry =
    thumbs.find((t) => t && !t.original && Number.isFinite(Number(t.timestamp))) || null;
  const title = titleEntry ? titleEntry.title.trim() : "";
  const thumbnail =
    thumbEntry && /^[\w-]{6,}$/.test(videoId || "")
      ? `https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=${encodeURIComponent(videoId)}&time=${Number(thumbEntry.timestamp)}`
      : "";
  if (!title && !thumbnail) return null;
  return { title, thumbnail };
}

export function fetchDeArrow(videoId, { fetchFn, cache = dearrowCache } = {}) {
  if (!videoId || !state.dearrow) return Promise.resolve(null);
  if (cache.has(videoId)) return cache.get(videoId);
  if (cache.size > 300) cache.clear();
  const doFetch = fetchFn || (typeof fetch !== "undefined" ? fetch : null);
  const promise = (async () => {
    // Backend yt_dearrow first (cached/proxied there); the public
    // API below is the fallback when the command is unavailable.
    if (!fetchFn && typeof window !== "undefined" && window.youtube?.dearrow) {
      try {
        const b = await window.youtube.dearrow(videoId);
        if (b && (b.title || b.thumbnailTimestamp != null)) {
          return {
            title: b.title || "",
            thumbnail: b.thumbnailTimestamp != null && /^[\w-]{6,}$/.test(videoId)
              ? `https://dearrow-thumb.ajay.app/api/v1/getThumbnail?videoID=${encodeURIComponent(videoId)}&time=${Number(b.thumbnailTimestamp)}`
              : "",
          };
        }
        if (b) return null; // backend answered: nothing better
      } catch { /* fall through to the public API */ }
    }
    if (!doFetch) return null;
    try {
      const resp = await doFetch(
        `https://sponsor.ajay.app/api/branding?videoID=${encodeURIComponent(videoId)}`,
        { headers: { Accept: "application/json" } }
      );
      if (!resp?.ok) return null;
      return parseDeArrow(await resp.json(), videoId);
    } catch {
      return null;
    }
  })();
  cache.set(videoId, promise);
  return promise;
}
export function clearDeArrowCache() {
  dearrowCache.clear();
}

/* ------------------------------- proxy ---------------------------- */
// Proxy setting for the platform/backend worker to consume.
// Stored at localStorage "yt.proxy.v1" as JSON:
//   { enabled: bool, type: "http"|"https"|"socks5",
//     host: string, port: number|null }
// No credentials are collected here. The bridge also exposes it as
// window.youtube.proxySetting() / setProxySetting() and tries the
// yt_set_proxy command when the backend provides one.

export const PROXY_KEY = "yt.proxy.v1";
export const PROXY_TYPES = ["http", "https", "socks5"];

export function normalizeProxy(raw) {
  const p = raw && typeof raw === "object" ? raw : {};
  const port = Number(p.port);
  return {
    enabled: !!p.enabled,
    type: PROXY_TYPES.includes(p.type) ? p.type : "http",
    host: String(p.host || "").trim().slice(0, 255),
    port: Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null,
  };
}
export function getProxySetting(store = safeStore()) {
  return normalizeProxy(readJson(store, PROXY_KEY, null));
}
export function setProxySetting(proxy, store = safeStore()) {
  const value = normalizeProxy(proxy);
  storeSet(store, PROXY_KEY, JSON.stringify(value));
  return value;
}
/** "http://host:port" / "socks5://host:port", or "" when unusable. */
export function proxyUrl(proxy) {
  const p = normalizeProxy(proxy);
  if (!p.enabled || !p.host || !p.port) return "";
  return `${p.type}://${p.host}:${p.port}`;
}

/* ------------------------------- queue ---------------------------- */
// Canonical play queue (Feature 6). window.youtubeQueue is this
// object (installed by yt-app via installQueueGlobal); the player
// worker should consume it rather than define its own.
//
// Shape:
//   item: { id, title, channelName, channelId, thumb,
//           durationSecs, isShort }
//   state: { items: item[], currentId: string|null,
//            currentIndex: number, repeat: "off"|"all"|"one",
//            shuffle: bool }
// API: list(), getState(), add(item), playNext(item),
//   addToQueue(item) (alias of add), remove(idOrIndex), clear(),
//   move(from, to), replace(items, {currentId}), setCurrent(id),
//   peekNext(), next(), previous(), setRepeat(mode), cycleRepeat(),
//   setShuffle(on), toggleShuffle(), subscribe(fn) -> unsubscribe.
// next()/previous() advance currentId and return the item (or
// null). Repeat-one returns the current item; shuffle picks a
// random other item; repeat-all wraps. Persisted at
// localStorage "yt.queue.v1"; while incognito it is memory-only.

export const QUEUE_KEY = "yt.queue.v1";
export const QUEUE_MAX = 200;
export const REPEAT_MODES = ["off", "all", "one"];

export function normalizeQueueItem(raw) {
  const v = raw || {};
  const id = String(v.id || v.videoId || "").trim();
  if (!id) return null;
  const thumb =
    v.thumb ||
    (Array.isArray(v.thumbnails) ? bestThumbnail(v.thumbnails, 480) : "") ||
    "";
  return {
    id,
    title: String(v.title || ""),
    channelName: String(v.channelName || ""),
    channelId: String(v.channelId || ""),
    thumb: String(thumb || ""),
    durationSecs: Math.max(0, Math.floor(Number(v.durationSecs) || 0)),
    isShort: !!v.isShort,
  };
}

export function createQueue({ store = safeStore(), random = Math.random } = {}) {
  let items = [];
  let currentId = null;
  let repeat = "off";
  let shuffle = false;
  const listeners = new Set();

  const saved = readJson(store, QUEUE_KEY, null);
  if (saved && typeof saved === "object") {
    items = (Array.isArray(saved.items) ? saved.items : [])
      .map(normalizeQueueItem)
      .filter(Boolean)
      .slice(0, QUEUE_MAX);
    currentId = items.some((i) => i.id === saved.currentId) ? saved.currentId : null;
    repeat = REPEAT_MODES.includes(saved.repeat) ? saved.repeat : "off";
    shuffle = !!saved.shuffle;
  }

  const snapshot = () => ({
    items: items.map((i) => ({ ...i })),
    currentId,
    currentIndex: items.findIndex((i) => i.id === currentId),
    repeat,
    shuffle,
  });
  const persist = () => {
    if (state.incognito) return; // memory-only while incognito
    storeSet(store, QUEUE_KEY, JSON.stringify({ items, currentId, repeat, shuffle }));
  };
  const emit = () => {
    persist();
    const snap = snapshot();
    for (const fn of [...listeners]) {
      try { fn(snap); } catch { /* listener errors stay local */ }
    }
    return snap;
  };
  const currentIndex = () => items.findIndex((i) => i.id === currentId);

  const queue = {
    list: () => items.map((i) => ({ ...i })),
    getState: snapshot,
    get length() { return items.length; },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    add(raw) {
      const item = normalizeQueueItem(raw);
      if (!item) return null;
      const at = items.findIndex((i) => i.id === item.id);
      if (at >= 0) items.splice(at, 1);
      items.push(item);
      if (items.length > QUEUE_MAX) items.splice(0, items.length - QUEUE_MAX);
      emit();
      return item;
    },
    playNext(raw) {
      const item = normalizeQueueItem(raw);
      if (!item) return null;
      const at = items.findIndex((i) => i.id === item.id);
      if (at >= 0) items.splice(at, 1);
      const cur = currentIndex();
      items.splice(cur >= 0 ? cur + 1 : 0, 0, item);
      if (items.length > QUEUE_MAX) items.length = QUEUE_MAX;
      emit();
      return item;
    },
    remove(idOrIndex) {
      const at =
        typeof idOrIndex === "number"
          ? idOrIndex
          : items.findIndex((i) => i.id === idOrIndex);
      if (at < 0 || at >= items.length) return null;
      const [gone] = items.splice(at, 1);
      if (gone.id === currentId) currentId = items[Math.min(at, items.length - 1)]?.id || null;
      emit();
      return gone;
    },
    clear() {
      items = [];
      currentId = null;
      emit();
    },
    move(from, to) {
      if (from < 0 || from >= items.length || to < 0 || to >= items.length) return false;
      const [item] = items.splice(from, 1);
      items.splice(to, 0, item);
      emit();
      return true;
    },
    replace(rawItems, { currentId: nextCurrent = null } = {}) {
      const seen = new Set();
      items = (Array.isArray(rawItems) ? rawItems : [])
        .map(normalizeQueueItem)
        .filter((i) => i && !seen.has(i.id) && seen.add(i.id))
        .slice(0, QUEUE_MAX);
      currentId = items.some((i) => i.id === nextCurrent) ? nextCurrent : items[0]?.id || null;
      emit();
      return snapshot();
    },
    setCurrent(id) {
      if (!items.some((i) => i.id === id)) return null;
      currentId = id;
      emit();
      return items[currentIndex()];
    },
    peekNext() {
      if (!items.length) return null;
      const cur = currentIndex();
      if (repeat === "one" && cur >= 0) return items[cur];
      if (shuffle && items.length > 1) return null; // random: no honest peek
      if (cur < 0) return items[0];
      if (cur + 1 < items.length) return items[cur + 1];
      return repeat === "all" ? items[0] : null;
    },
    next() {
      if (!items.length) return null;
      const cur = currentIndex();
      let target = null;
      if (repeat === "one" && cur >= 0) target = items[cur];
      else if (shuffle && items.length > 1) {
        const pool = items.filter((i) => i.id !== currentId);
        target = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
      } else if (cur < 0) target = items[0];
      else if (cur + 1 < items.length) target = items[cur + 1];
      else if (repeat === "all") target = items[0];
      if (!target) return null;
      currentId = target.id;
      emit();
      return target;
    },
    previous() {
      if (!items.length) return null;
      const cur = currentIndex();
      let target = null;
      if (cur > 0) target = items[cur - 1];
      else if (repeat === "all" && cur === 0) target = items[items.length - 1];
      if (!target) return null;
      currentId = target.id;
      emit();
      return target;
    },
    setRepeat(mode) {
      repeat = REPEAT_MODES.includes(mode) ? mode : "off";
      emit();
      return repeat;
    },
    cycleRepeat() {
      return queue.setRepeat(REPEAT_MODES[(REPEAT_MODES.indexOf(repeat) + 1) % REPEAT_MODES.length]);
    },
    setShuffle(on) {
      shuffle = !!on;
      emit();
      return shuffle;
    },
    toggleShuffle() {
      return queue.setShuffle(!shuffle);
    },
  };
  queue.addToQueue = queue.add;
  return queue;
}

/** The app-wide queue singleton. */
export const youtubeQueue = createQueue();

/** Exposes the canonical queue as window.youtubeQueue. */
export function installQueueGlobal(target = typeof window !== "undefined" ? window : null) {
  if (target) target.youtubeQueue = youtubeQueue;
  return youtubeQueue;
}

/* --------------------- local subscriptions/playlists -------------- */
// Local copies kept for offline paint and data export. The account
// remains the source of truth when signed in and online; these are
// display data only (channel id/name/handle, playlist id/title and
// its video ids/titles).

export const LOCAL_SUBSCRIPTIONS_KEY = "yt.local-subscriptions.v1";
export const LOCAL_PLAYLISTS_KEY = "yt.local-playlists.v1";
export const POSITIONS_STORAGE_KEY = "youtube.watch-positions";
export const RECENT_STORAGE_KEY = "youtube.recent-searches";

export function normalizeSubscription(raw) {
  const c = raw || {};
  const id = String(c.id || c.channelId || "").trim();
  if (!id) return null;
  return {
    id,
    title: String(c.title || c.name || c.channelName || ""),
    handle: String(c.handle || ""),
    thumb: String(c.thumb || (Array.isArray(c.thumbnails) ? bestThumbnail(c.thumbnails, 176) : "") || ""),
  };
}
export function normalizeLocalPlaylist(raw) {
  const p = raw || {};
  const id = String(p.id || p.playlistId || "").trim();
  if (!id) return null;
  return {
    id,
    title: String(p.title || ""),
    author: String(p.author || ""),
    videos: (Array.isArray(p.videos) ? p.videos : [])
      .map(normalizeQueueItem)
      .filter(Boolean)
      .slice(0, 500),
  };
}
export function listLocalSubscriptions(store = safeStore()) {
  const list = readJson(store, LOCAL_SUBSCRIPTIONS_KEY, []);
  return (Array.isArray(list) ? list : []).map(normalizeSubscription).filter(Boolean);
}
export function saveLocalSubscriptions(list, store = safeStore()) {
  const clean = (Array.isArray(list) ? list : []).map(normalizeSubscription).filter(Boolean).slice(0, 1000);
  storeSet(store, LOCAL_SUBSCRIPTIONS_KEY, JSON.stringify(clean));
  return clean;
}
export function listLocalPlaylists(store = safeStore()) {
  const list = readJson(store, LOCAL_PLAYLISTS_KEY, []);
  return (Array.isArray(list) ? list : []).map(normalizeLocalPlaylist).filter(Boolean);
}
export function saveLocalPlaylists(list, store = safeStore()) {
  const clean = (Array.isArray(list) ? list : []).map(normalizeLocalPlaylist).filter(Boolean).slice(0, 200);
  storeSet(store, LOCAL_PLAYLISTS_KEY, JSON.stringify(clean));
  return clean;
}

/* ----------------------- data export / import --------------------- */
// Settings -> My data export/import (Speed 33). One JSON file:
//   { format: "youtube-desktop-data", version: 1, exportedAt,
//     subscriptions: [{id,title,handle,thumb}],
//     history: { positions: {videoId: {id,t,durationSecs,title,
//                channelName,channelId,thumb,updated}},
//                recentSearches: [string] },
//     queue: { items, currentId, repeat, shuffle },
//     playlists: [{id,title,author,videos:[queueItem]}] }
// Import validates and sanitises every field (caps included) and
// only writes the known keys above, so a hostile file cannot plant
// arbitrary localStorage keys. Round-trip: export -> import ->
// export yields the same data (exportedAt aside).

export const DATA_FORMAT = "youtube-desktop-data";
export const DATA_VERSION = 1;

function normalizePositions(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const value of Object.values(raw).slice(0, 200)) {
    const e = value || {};
    const id = String(e.id || "").trim();
    const t = Math.floor(Number(e.t) || 0);
    if (!id || t < 0) continue;
    out[id] = {
      id,
      t,
      durationSecs: Math.max(0, Math.floor(Number(e.durationSecs) || 0)),
      title: String(e.title || "").slice(0, 300),
      channelName: String(e.channelName || "").slice(0, 200),
      channelId: String(e.channelId || ""),
      thumb: String(e.thumb || ""),
      updated: Math.max(0, Math.floor(Number(e.updated) || 0)),
    };
  }
  return out;
}

export function buildDataExport({
  store = safeStore(),
  subscriptions = null,
  playlists = null,
  queue = null,
  now = new Date(),
} = {}) {
  const positions = normalizePositions(readJson(store, POSITIONS_STORAGE_KEY, {}));
  const recent = readJson(store, RECENT_STORAGE_KEY, []);
  return {
    format: DATA_FORMAT,
    version: DATA_VERSION,
    app: "YouTube",
    exportedAt: now.toISOString(),
    subscriptions: (subscriptions ?? listLocalSubscriptions(store))
      .map(normalizeSubscription)
      .filter(Boolean),
    history: {
      positions,
      recentSearches: (Array.isArray(recent) ? recent : [])
        .filter((s) => typeof s === "string" && s.trim())
        .slice(0, 50),
    },
    queue: (() => {
      const q = queue ?? youtubeQueue.getState();
      return {
        items: (q.items || []).map(normalizeQueueItem).filter(Boolean),
        currentId: q.currentId || null,
        repeat: REPEAT_MODES.includes(q.repeat) ? q.repeat : "off",
        shuffle: !!q.shuffle,
      };
    })(),
    playlists: (playlists ?? listLocalPlaylists(store))
      .map(normalizeLocalPlaylist)
      .filter(Boolean),
  };
}

/** Validates parsed import JSON; throws a user-readable reason. */
export function parseDataImport(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("That file is not a YouTube data export.");
  }
  if (data.format !== DATA_FORMAT) {
    throw new Error("That file is not a YouTube data export.");
  }
  if (Number(data.version) > DATA_VERSION) {
    throw new Error("That export was made by a newer version of the app.");
  }
  const subscriptions = (Array.isArray(data.subscriptions) ? data.subscriptions : [])
    .map(normalizeSubscription)
    .filter(Boolean)
    .slice(0, 1000);
  const playlists = (Array.isArray(data.playlists) ? data.playlists : [])
    .map(normalizeLocalPlaylist)
    .filter(Boolean)
    .slice(0, 200);
  const history = data.history && typeof data.history === "object" ? data.history : {};
  const positions = normalizePositions(history.positions);
  const recentSearches = (Array.isArray(history.recentSearches) ? history.recentSearches : [])
    .filter((s) => typeof s === "string" && s.trim())
    .map((s) => s.slice(0, 200))
    .slice(0, 50);
  const q = data.queue && typeof data.queue === "object" ? data.queue : {};
  const queue = {
    items: (Array.isArray(q.items) ? q.items : []).map(normalizeQueueItem).filter(Boolean).slice(0, QUEUE_MAX),
    currentId: typeof q.currentId === "string" ? q.currentId : null,
    repeat: REPEAT_MODES.includes(q.repeat) ? q.repeat : "off",
    shuffle: !!q.shuffle,
  };
  if (
    !subscriptions.length &&
    !playlists.length &&
    !Object.keys(positions).length &&
    !recentSearches.length &&
    !queue.items.length
  ) {
    throw new Error("That export has no subscriptions, history, queue or playlists in it.");
  }
  return { subscriptions, playlists, history: { positions, recentSearches }, queue };
}

/** Applies a validated import to local storage + the live queue. */
export function applyDataImport(parsed, { store = safeStore(), queue = youtubeQueue } = {}) {
  const data = parseDataImport({ format: DATA_FORMAT, version: DATA_VERSION, ...parsed });
  saveLocalSubscriptions(data.subscriptions, store);
  saveLocalPlaylists(data.playlists, store);
  storeSet(store, POSITIONS_STORAGE_KEY, JSON.stringify(data.history.positions));
  storeSet(store, RECENT_STORAGE_KEY, JSON.stringify(data.history.recentSearches));
  queue.replace(data.queue.items, { currentId: data.queue.currentId });
  queue.setRepeat(data.queue.repeat);
  queue.setShuffle(data.queue.shuffle);
  return {
    subscriptions: data.subscriptions.length,
    playlists: data.playlists.length,
    positions: Object.keys(data.history.positions).length,
    queue: data.queue.items.length,
  };
}

/* ------------------------- crash recovery ------------------------- */
// Frontend half of Speed 26: the current route + video + position
// are persisted periodically; a clean unload marks the session
// clean. On boot, a previous session that never marked itself
// clean (crash / kill / power loss) is offered for restore.

export const SESSION_KEY = "yt.session.v1";

export function writeSessionState(patch, store = safeStore()) {
  const prev = readJson(store, SESSION_KEY, {}) || {};
  const next = {
    route: typeof patch?.route === "string" ? patch.route : prev.route || "#/",
    videoId: patch?.videoId !== undefined ? patch.videoId : prev.videoId || null,
    position: Number.isFinite(Number(patch?.position))
      ? Math.max(0, Math.floor(Number(patch.position)))
      : patch?.videoId !== undefined && patch.videoId !== prev.videoId
        ? 0
        : prev.position || 0,
    title: typeof patch?.title === "string" ? patch.title : prev.title || "",
    cleanUnload: patch?.cleanUnload !== undefined ? !!patch.cleanUnload : false,
    startedAt: prev.startedAt || Date.now(),
    updatedAt: Date.now(),
  };
  storeSet(store, SESSION_KEY, JSON.stringify(next));
  return next;
}
export function readSessionState(store = safeStore()) {
  const data = readJson(store, SESSION_KEY, null);
  return data && typeof data === "object" ? data : null;
}
export function markSessionClean(store = safeStore()) {
  const prev = readSessionState(store);
  if (prev) storeSet(store, SESSION_KEY, JSON.stringify({ ...prev, cleanUnload: true, updatedAt: Date.now() }));
}
export function clearSessionState(store = safeStore()) {
  storeRemove(store, SESSION_KEY);
}
/**
 * The previous session when it ended without a clean unload and is
 * worth restoring (a real route, not stale), else null.
 */
export function crashedSession(prev, { now = Date.now(), maxAgeMs = 7 * 24 * 60 * 60 * 1000 } = {}) {
  if (!prev || prev.cleanUnload) return null;
  if (!prev.route || prev.route === "#/" || prev.route === "#") return null;
  if (prev.updatedAt && now - prev.updatedAt > maxAgeMs) return null;
  return prev;
}

/* -------------------------- startup marks ------------------------- */
// Speed 36: timing marks for diagnostics. Kept in memory, mirrored
// to localStorage "yt.startup-marks.v1" (last run) and exposed as
// window.__ytStartupMarks; Settings -> About lists them.

export const STARTUP_MARKS_KEY = "yt.startup-marks.v1";
const startupMarks = [];

export function markStartup(name, { store = safeStore(), at = null } = {}) {
  const ms =
    at !== null
      ? at
      : typeof performance !== "undefined" && performance.now
        ? Math.round(performance.now())
        : 0;
  const mark = { name: String(name), ms };
  const existing = startupMarks.findIndex((m) => m.name === mark.name);
  if (existing >= 0) startupMarks[existing] = mark;
  else startupMarks.push(mark);
  storeSet(store, STARTUP_MARKS_KEY, JSON.stringify(startupMarks));
  if (typeof window !== "undefined") window.__ytStartupMarks = startupMarks;
  return mark;
}
export function getStartupMarks(store = safeStore()) {
  if (startupMarks.length) return startupMarks.map((m) => ({ ...m }));
  const saved = readJson(store, STARTUP_MARKS_KEY, []);
  return (Array.isArray(saved) ? saved : []).filter(
    (m) => m && typeof m.name === "string" && Number.isFinite(m.ms)
  );
}

/* ------------------------ suggestion cache ------------------------ */
// Speed 14: search suggestions are cached per normalised query
// (the abort/generation guard lives in yt-app's search wiring).

export function createSuggestionCache({ maxEntries = 60, ttlMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
  const entries = new Map();
  const keyOf = (q) => String(q || "").trim().toLowerCase();
  return {
    get(query) {
      const key = keyOf(query);
      const entry = entries.get(key);
      if (!entry) return null;
      if (now() - entry.at > ttlMs) {
        entries.delete(key);
        return null;
      }
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    set(query, value) {
      const key = keyOf(query);
      if (!key || !Array.isArray(value)) return;
      entries.delete(key);
      entries.set(key, { value: value.slice(0, 12), at: now() });
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
export const suggestionCache = createSuggestionCache();
