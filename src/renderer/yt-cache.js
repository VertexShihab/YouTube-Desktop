// Shared frontend caches (speed round: page cache + instant back,
// hover prefetch, disk cache-first paint).
//
// One module instance is shared by every consumer: yt-app.js and
// yt-home.js import it statically, yt-bridge.js (a classic script)
// dynamic-imports the same URL, so the bridge-level SWR cache, the
// watch prefetch cache and the auth epoch below are singletons.
//
// Nothing here touches window/localStorage at import time; storage
// is passed in, so the pure logic is unit tested with Node
// (yt-cache.test.mjs).

/* ------------------------- SWR page cache ------------------------- */
// Stale-while-revalidate for bridge reads (home, search, library,
// subscriptions, history, account, playlist, channel):
//   fresh (age < freshMs)        -> cached value, no network
//   stale (age < maxStaleMs)     -> cached value now, one background
//                                   refresh; onRefresh(fresh) fires
//                                   when it lands, failures keep the
//                                   stale value and never reject
//   missing / too old / force    -> await the fetch (deduped with
//                                   any in-flight request); on
//                                   failure a cached value, if any,
//                                   is served instead of an error
// Mutations invalidate by key prefix (see yt-bridge.js). An entry
// invalidated while its fetch is in flight does not repopulate.

export function createSwrCache({ maxEntries = 60, now = () => Date.now() } = {}) {
  const entries = new Map(); // key -> {value, ts, promise, waiters:Set}

  const touch = (key, entry) => {
    entries.delete(key);
    entries.set(key, entry);
  };
  const evict = () => {
    while (entries.size > maxEntries) {
      let dropped = false;
      for (const [key, entry] of entries) {
        if (!entry.promise) {
          entries.delete(key);
          dropped = true;
          break;
        }
      }
      if (!dropped) break; // everything in flight; allow the overflow
    }
  };

  function startFetch(key, entry, fetcher) {
    const promise = (async () => fetcher())();
    entry.promise = promise;
    promise.then(
      (value) => {
        if (entries.get(key) !== entry) return; // invalidated mid-flight
        entry.value = value;
        entry.ts = now();
        entry.promise = null;
        touch(key, entry);
        evict();
        const waiters = [...entry.waiters];
        entry.waiters.clear();
        for (const fn of waiters) {
          try { fn(value); } catch { /* a repaint error is not a fetch error */ }
        }
      },
      () => {
        if (entries.get(key) !== entry) return;
        entry.promise = null;
        entry.waiters.clear();
        if (entry.value === undefined) entries.delete(key); // failures are not cached
      }
    );
    return promise;
  }

  return {
    get(key, fetcher, opts = {}) {
      const freshMs = opts.freshMs ?? 45000;
      const maxStaleMs = opts.maxStaleMs ?? 600000;
      let entry = entries.get(key);
      if (!entry) {
        entry = { value: undefined, ts: 0, promise: null, waiters: new Set() };
        entries.set(key, entry);
      } else {
        touch(key, entry);
      }
      const age = entry.value !== undefined ? now() - entry.ts : Infinity;
      if (!opts.force && age < freshMs) return Promise.resolve(entry.value);
      if (!opts.force && age < maxStaleMs) {
        if (opts.onRefresh) entry.waiters.add(opts.onRefresh);
        if (!entry.promise) startFetch(key, entry, fetcher);
        return Promise.resolve(entry.value);
      }
      // Await path: join an in-flight fetch instead of duplicating it.
      const promise = entry.promise || startFetch(key, entry, fetcher);
      return promise.catch((err) => {
        if (entry.value !== undefined && entries.get(key) === entry) return entry.value;
        throw err;
      });
    },
    /** Seeds a known-fresh value (e.g. switchChannel's account). */
    set(key, value) {
      entries.set(key, { value, ts: now(), promise: null, waiters: new Set() });
      evict();
    },
    peek(key) {
      const entry = entries.get(key);
      return entry && entry.value !== undefined ? entry.value : undefined;
    },
    /** Drops every key starting with `prefix` (or all keys). */
    invalidate(prefix) {
      if (!prefix) {
        entries.clear();
        return;
      }
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) entries.delete(key);
      }
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

/* ------------------------- watch prefetch cache ------------------- */
// Hover (and next-video) prefetch shares one request with the click
// that follows: prefetchWatch() resolves into this cache, watch()
// consumes the entry. Consume-once is deliberate: playback recovery
// re-calls watch() expecting freshly minted stream URLs, so a
// watch() result is never retained after it settles, and a
// prefetched entry is deleted the first time watch() takes it.
// Failures are evicted, so the click retries for real.

export const WATCH_CACHE_TTL_MS = 240000; // 4 minutes
export const WATCH_CACHE_MAX = 12;

export function watchCacheKey(videoId, maxHeight, sponsorblock) {
  const sb = sponsorblock === undefined ? "d" : sponsorblock ? "1" : "0";
  return `watch:${videoId}|${maxHeight || 0}|${sb}`;
}

export function createWatchCache({
  ttlMs = WATCH_CACHE_TTL_MS,
  maxEntries = WATCH_CACHE_MAX,
  now = () => Date.now(),
} = {}) {
  const entries = new Map(); // key -> {promise, value, ts, consumed}

  const evict = () => {
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  function start(key, fetcher) {
    const entry = { promise: null, value: undefined, ts: 0, consumed: false };
    entry.promise = (async () => fetcher())();
    entries.set(key, entry);
    evict();
    entry.promise.then(
      (value) => {
        entry.value = value;
        entry.ts = now();
        entry.promise = null;
        if (entry.consumed && entries.get(key) === entry) entries.delete(key);
      },
      () => {
        if (entries.get(key) === entry) entries.delete(key); // failures not cached
      }
    );
    return entry;
  }

  return {
    /**
     * prefetch=true: dedup + retain for a later watch() (TTL).
     * prefetch=false (the real watch()): take a fresh prefetched
     * entry if there is one, join an in-flight prefetch, otherwise
     * fetch without retaining the result.
     */
    get(key, fetcher, { prefetch = false } = {}) {
      let entry = entries.get(key);
      if (entry && !entry.promise && now() - entry.ts > ttlMs) {
        entries.delete(key);
        entry = undefined;
      }
      if (entry) {
        // LRU touch.
        entries.delete(key);
        entries.set(key, entry);
        if (!prefetch) {
          entry.consumed = true;
          if (!entry.promise) {
            entries.delete(key);
            return Promise.resolve(entry.value);
          }
        }
        return entry.promise;
      }
      entry = start(key, fetcher);
      if (!prefetch) entry.consumed = true;
      return entry.promise;
    },
    invalidate(prefix) {
      if (!prefix) {
        entries.clear();
        return;
      }
      for (const key of [...entries.keys()]) {
        if (key.startsWith(prefix)) entries.delete(key);
      }
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
    /**
     * Settled value for `key` without consuming it (watch shell
     * paint: a resolved prefetch's metadata can paint title/poster
     * before watch() takes the entry). Undefined while in flight,
     * missing, or past TTL.
     */
    peek(key) {
      const entry = entries.get(key);
      if (!entry || entry.promise) return undefined;
      if (now() - entry.ts > ttlMs) return undefined;
      return entry.value;
    },
    /**
     * Settled value for any entry of `videoId`, whatever height /
     * sponsorblock key it was prefetched under. Same no-consume
     * rule as peek().
     */
    peekVideo(videoId) {
      const prefix = `watch:${videoId}|`;
      for (const [key, entry] of entries) {
        if (!key.startsWith(prefix) || entry.promise) continue;
        if (now() - entry.ts > ttlMs) continue;
        return entry.value;
      }
      return undefined;
    },
  };
}

/* ------------------------ promise timeout ------------------------- */
// A hung backend call must never hold a page hostage: race the
// promise against a deadline and reject with a stage-labelled
// error the UI can show next to Retry. The underlying call is not
// aborted (Tauri invoke has no abort); callers invalidate the
// cache entry so a retry starts a fresh request instead of
// re-joining the hung one.

export function promiseWithTimeout(promise, ms, label = "Request") {
  if (!ms || ms <= 0) return Promise.resolve(promise);
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${Math.round(ms / 1000)}s. Check your connection and try again.`);
      err.code = "timeout";
      reject(err);
    }, ms);
  });
  return Promise.race([Promise.resolve(promise), deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/* ----------------------- video meta registry ---------------------- */
// Display metadata for videos the bridge has already seen (home /
// search / library / subscriptions / channel / playlist payloads,
// watch details + related). The watch page paints its shell from
// this the moment a card is clicked — poster, title, channel —
// instead of blank skeleton blocks while streams resolve. This is
// the shared counterpart of yt-home's card registry: yt-watch is
// lazy-loaded and must not pull the whole home module in just to
// read a title, so the bridge (which sees every payload) feeds
// this registry and yt-watch reads it. Display fields only, the
// same allowlist spirit as the disk cache: no stream URLs, no
// continuation tokens, no descriptions.

const META_FIELDS = [
  "title", "channelId", "channelName", "subscriberCount",
  "durationSecs", "viewCount", "publishedTime", "isLive", "isShort",
];

export function createVideoMetaRegistry({ maxEntries = 600 } = {}) {
  const entries = new Map(); // id -> meta (insertion order = LRU)

  const rememberOne = (video) => {
    if (!video || typeof video !== "object" || !video.id) return false;
    const id = String(video.id);
    const prev = entries.get(id) || { id };
    const next = { ...prev };
    let changed = false;
    for (const field of META_FIELDS) {
      const value = video[field];
      // Never overwrite a known value with an empty one: a related
      // row must not blank the title a home card already gave us.
      if (value !== undefined && value !== null && value !== "" && value !== 0) {
        if (next[field] !== value) { next[field] = value; changed = true; }
      }
    }
    if (Array.isArray(video.thumbnails) && video.thumbnails.length) {
      next.thumbnails = video.thumbnails.slice(0, 6);
      changed = true;
    }
    if (Array.isArray(video.channelThumbnails) && video.channelThumbnails.length) {
      next.channelThumbnails = video.channelThumbnails.slice(0, 4);
      changed = true;
    }
    if (typeof video.thumb === "string" && video.thumb) {
      next.thumb = video.thumb;
      changed = true;
    }
    if (!changed && entries.has(id)) return false;
    entries.delete(id);
    entries.set(id, next);
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
    }
    return true;
  };

  return {
    remember(video) {
      return rememberOne(video);
    },
    /**
     * Walks a bridge payload (bounded depth/node count) and
     * remembers every video-shaped object in it: anything with an
     * id plus a title and thumbnails/channel/thumb. Returns how
     * many entries were added or updated.
     */
    rememberPayload(payload, { maxNodes = 4000, maxDepth = 6 } = {}) {
      let count = 0;
      let nodes = 0;
      const seen = new Set();
      const walk = (node, depth) => {
        if (!node || typeof node !== "object" || depth > maxDepth) return;
        if (seen.has(node) || nodes++ > maxNodes) return;
        seen.add(node);
        if (Array.isArray(node)) {
          for (const item of node) walk(item, depth + 1);
          return;
        }
        const looksLikeVideo =
          typeof node.id === "string" && node.id &&
          typeof node.title === "string" && node.title &&
          (Array.isArray(node.thumbnails) || node.channelName || node.thumb);
        if (looksLikeVideo && rememberOne(node)) count += 1;
        for (const key of Object.keys(node)) {
          // Stream/comment subtrees carry no card metadata and can
          // be huge; never walk them.
          if (key === "streams" || key === "comments" || key === "subtitles" ||
              key === "sponsorSegments" || key === "storyboard") continue;
          walk(node[key], depth + 1);
        }
      };
      walk(payload, 0);
      return count;
    },
    get(id) {
      if (!id) return null;
      const meta = entries.get(String(id));
      if (!meta) return null;
      entries.delete(meta.id);
      entries.set(meta.id, meta); // LRU touch
      return meta;
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

/** Singleton fed by yt-bridge, read by yt-watch's loading shell. */
export const videoMeta = createVideoMetaRegistry();

/* --------------------------- auth epoch --------------------------- */
// Bumped by the bridge on sign-in / sign-out / channel switch.
// yt-home stamps its in-memory session with the epoch it was built
// under and drops it when the epoch moves, so one account's feed
// (or loaded pages) never paints for the next.

let cacheEpoch = 0;
export function getCacheEpoch() {
  return cacheEpoch;
}
export function bumpCacheEpoch() {
  cacheEpoch += 1;
  return cacheEpoch;
}

/** Singletons shared by the bridge, router and home. */
export const pageCache = createSwrCache({ maxEntries: 60 });
export const watchCache = createWatchCache();

/* --------------------------- disk cache --------------------------- */
// Cold-start paint: the home feed is persisted to localStorage and
// painted instantly on the next launch, then refreshed. Only an
// allowlist of display fields is written — no stream URLs, no
// continuation/chip tokens, no descriptions. History is NOT
// persisted: it is account-bound and would paint before the
// sign-in state is known. Logout / channel switch clears the key.

export const DISK_CACHE_VERSION = 1;
export const HOME_DISK_KEY = "youtube.cache.home.v1";
export const HOME_DISK_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
export const DISK_MAX_CHARS = 350000;

function diskThumbUrl(url) {
  const u = typeof url === "string" ? url : "";
  if (!/^https:\/\//i.test(u)) return "";
  if (/googlevideo|expire=|sig=|signature=/i.test(u)) return "";
  return u;
}

function trimThumbs(list) {
  if (!Array.isArray(list)) return [];
  const all = list
    .map((t) => ({ url: diskThumbUrl(t?.url), width: t?.width || 0, height: t?.height || 0 }))
    .filter((t) => t.url)
    .sort((a, b) => a.width - b.width);
  if (all.length <= 4) return all;
  // Keep the variants the fresh paint would pick — widest at or
  // under the card slot (720) and the widest overall — plus the
  // smallest for srcset. Slicing the first four could drop the
  // 720 file, so the disk paint used a different thumb URL than
  // the refresh and the card reloaded its image on repaint.
  const under720 = [...all].reverse().find((t) => t.width <= 720) || all[0];
  const keep = [all[0], under720, all[all.length - 1]];
  const mid = all[Math.floor(all.length / 2)];
  if (!keep.includes(mid)) keep.splice(1, 0, mid);
  return [...new Set(keep)].sort((a, b) => a.width - b.width).slice(0, 4);
}

/** Display-field allowlist for one video, or null without an id. */
export function trimVideoForDisk(video) {
  const v = video || {};
  if (!v.id) return null;
  return {
    id: String(v.id),
    title: String(v.title || ""),
    channelId: String(v.channelId || ""),
    channelName: String(v.channelName || ""),
    thumbnails: trimThumbs(v.thumbnails),
    channelThumbnails: trimThumbs(v.channelThumbnails),
    durationSecs: v.durationSecs || 0,
    viewCount: v.viewCount ?? null,
    publishedTime: String(v.publishedTime || ""),
    isLive: !!v.isLive,
    isShort: !!v.isShort,
    resumeProgress: typeof v.resumeProgress === "number" ? v.resumeProgress : null,
  };
}

/**
 * A home page trimmed for disk: first shelves only, capped video
 * count, chip labels without their params, no continuation. The
 * refresh that follows a disk paint restores the real tokens.
 */
export function trimHomeForDisk(page, { maxShelves = 5, maxPerShelf = 24, maxVideos = 80 } = {}) {
  const p = page || {};
  const shelves = [];
  let total = 0;
  for (const shelf of Array.isArray(p.shelves) ? p.shelves : []) {
    if (shelves.length >= maxShelves || total >= maxVideos) break;
    const videos = [];
    for (const v of Array.isArray(shelf?.videos) ? shelf.videos : []) {
      if (videos.length >= maxPerShelf || total >= maxVideos) break;
      const trimmed = trimVideoForDisk(v);
      if (trimmed) {
        videos.push(trimmed);
        total += 1;
      }
    }
    if (videos.length) {
      shelves.push({ title: String(shelf?.title || ""), kind: shelf?.kind || "", videos });
    }
  }
  if (!shelves.length) return null;
  return {
    shelves,
    chips: (Array.isArray(p.chips) ? p.chips : []).slice(0, 24).map((c) => ({
      label: String(c?.label || ""),
      params: "",
    })),
    continuation: null,
  };
}

export function serializeDisk(value, { now = () => Date.now(), maxChars = DISK_MAX_CHARS } = {}) {
  if (value == null) return null;
  let text;
  try {
    text = JSON.stringify({ v: DISK_CACHE_VERSION, ts: now(), data: value });
  } catch {
    return null;
  }
  return text.length <= maxChars ? text : null;
}

export function parseDisk(raw, { now = () => Date.now(), maxAgeMs = HOME_DISK_MAX_AGE_MS } = {}) {
  if (typeof raw !== "string" || !raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || parsed.v !== DISK_CACHE_VERSION || typeof parsed.ts !== "number") return null;
  const age = now() - parsed.ts;
  if (age < 0 || age > maxAgeMs) return null;
  return parsed.data ?? null;
}

/** Reads + validates a disk entry; corrupt/expired reads as null. */
export function readDiskCache(store, key, opts = {}) {
  let raw = null;
  try {
    raw = store?.getItem(key);
  } catch {
    return null;
  }
  const data = parseDisk(raw, opts);
  if (data === null && raw) {
    try { store?.removeItem(key); } catch { /* ignore */ }
  }
  return data;
}

/** Writes a disk entry under the size cap; quota-safe. */
export function writeDiskCache(store, key, value, opts = {}) {
  const text = serializeDisk(value, opts);
  if (!text || !store) return false;
  try {
    store.setItem(key, text);
    return true;
  } catch {
    // Quota: drop the old entry and retry once with the new one.
    try {
      store.removeItem(key);
      store.setItem(key, text);
      return true;
    } catch {
      return false;
    }
  }
}

export function clearDiskCache(store, key = HOME_DISK_KEY) {
  try { store?.removeItem(key); } catch { /* ignore */ }
}

/* --------------------------- scroll store ------------------------- */
// Per-hash scroll positions for back/forward restore. Fresh
// navigation (sidebar, card click, keyboard) starts at the top;
// only history navigation (popstate) restores.

export function createScrollStore({ maxEntries = 40 } = {}) {
  const positions = new Map();
  return {
    save(hash, top) {
      if (!hash || !Number.isFinite(top)) return;
      positions.delete(hash);
      positions.set(hash, Math.max(0, top));
      while (positions.size > maxEntries) {
        positions.delete(positions.keys().next().value);
      }
    },
    get(hash) {
      return positions.has(hash) ? positions.get(hash) : null;
    },
    clear() {
      positions.clear();
    },
    get size() {
      return positions.size;
    },
  };
}

/**
 * What a route change means for scroll: "restore" only for
 * back/forward (popstate), "preserve" for a same-hash re-route
 * (reload / online retry), "fresh" for everything else.
 */
export function classifyNavigation({ viaPopstate = false, hash = "", lastHash = "" } = {}) {
  if (viaPopstate) return "restore";
  if (hash && hash === lastHash) return "preserve";
  return "fresh";
}

/* -------------------------- prefetch gate ------------------------- */
// Hover-intent gate for watch prefetch: intent must rest for
// delayMs before work starts, at most maxConcurrent runs at once,
// the rest queue (bounded; oldest queued intent is dropped when
// full). Cancelling a resting/queued intent means it never runs;
// cancelling a running one cannot abort the backend call, so it
// finishes into the watch cache and frees its slot on settle.

export function createPrefetchGate({
  maxConcurrent = 2,
  delayMs = 150,
  maxQueued = 4,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  const resting = new Map(); // id -> timer
  const queue = []; // {id, run}
  const running = new Set(); // ids

  const pump = () => {
    while (running.size < maxConcurrent && queue.length) {
      const next = queue.shift();
      running.add(next.id);
      let result;
      try {
        result = next.run();
      } catch {
        result = null;
      }
      Promise.resolve(result)
        .catch(() => {})
        .then(() => {
          running.delete(next.id);
          pump();
        });
    }
  };

  return {
    intent(id, run) {
      if (!id || resting.has(id) || running.has(id) || queue.some((q) => q.id === id)) return;
      const timer = setTimer(() => {
        resting.delete(id);
        queue.push({ id, run });
        while (queue.length > maxQueued) queue.shift();
        pump();
      }, delayMs);
      resting.set(id, timer);
    },
    cancel(id) {
      if (resting.has(id)) {
        clearTimer(resting.get(id));
        resting.delete(id);
      }
      const at = queue.findIndex((q) => q.id === id);
      if (at >= 0) queue.splice(at, 1);
    },
    get activeCount() {
      return running.size;
    },
    get pendingCount() {
      return resting.size + queue.length;
    },
  };
}

/* ------------------- library / subscriptions disk ------------------ */
// Offline paint for Library and Subscriptions (Speed 30): the same
// display-field allowlist as the home disk copy, written by the
// bridge on every successful read and cleared with the home copy
// on sign-in/out/channel switch. Painted only when offline or when
// the live read fails offline, never over a signed-out gate.

export const LIBRARY_DISK_KEY = "youtube.cache.library.v1";
export const SUBSCRIPTIONS_DISK_KEY = "youtube.cache.subscriptions.v1";
export const DISK_KEYS = [HOME_DISK_KEY, LIBRARY_DISK_KEY, SUBSCRIPTIONS_DISK_KEY];

function trimVideoList(list, max = 60) {
  return (Array.isArray(list) ? list : [])
    .slice(0, max)
    .map(trimVideoForDisk)
    .filter(Boolean);
}

export function trimLibraryForDisk(library) {
  const lib = library || {};
  const out = {
    history: trimVideoList(lib.history),
    liked: trimVideoList(lib.liked),
    watchLater: trimVideoList(lib.watchLater),
    yourVideos: trimVideoList(lib.yourVideos),
    playlists: (Array.isArray(lib.playlists) ? lib.playlists : []).slice(0, 60).map((p) => ({
      id: String(p?.id || ""),
      title: String(p?.title || ""),
      author: String(p?.author || ""),
      videoCount: p?.videoCount || 0,
      thumbnails: trimThumbs(p?.thumbnails),
    })).filter((p) => p.id),
  };
  const total =
    out.history.length + out.liked.length + out.watchLater.length +
    out.yourVideos.length + out.playlists.length;
  return total ? out : null;
}

export function trimSubscriptionsForDisk(videos) {
  const list = trimVideoList(videos, 80);
  return list.length ? list : null;
}

/** Clears every disk paint copy (auth change). */
export function clearAllDiskCaches(store) {
  for (const key of DISK_KEYS) clearDiskCache(store, key);
}
