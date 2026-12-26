// Node tests for yt-cache.js pure cache logic.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createSwrCache,
  createWatchCache,
  watchCacheKey,
  trimHomeForDisk,
  serializeDisk,
  parseDisk,
  readDiskCache,
  writeDiskCache,
  createScrollStore,
  classifyNavigation,
  createPrefetchGate,
} from "./yt-cache.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("SWR: fresh hit skips network, stale paints now and refreshes behind", async () => {
  let t = 1000;
  const cache = createSwrCache({ now: () => t });
  let calls = 0;
  const fetcher = async () => `v${++calls}`;
  const opts = { freshMs: 100, maxStaleMs: 1000 };

  assert.equal(await cache.get("home", fetcher, opts), "v1");
  t += 50; // fresh window
  assert.equal(await cache.get("home", fetcher, opts), "v1");
  assert.equal(calls, 1);

  t += 100; // stale: instant stale, background refresh
  let refreshed = null;
  assert.equal(await cache.get("home", fetcher, { ...opts, onRefresh: (v) => { refreshed = v; } }), "v1");
  await tick();
  assert.equal(calls, 2);
  assert.equal(refreshed, "v2");
  assert.equal(await cache.get("home", fetcher, opts), "v2");
});

test("SWR: concurrent misses dedup to one fetch", async () => {
  const cache = createSwrCache();
  let calls = 0;
  let release;
  const fetcher = () => {
    calls++;
    return new Promise((r) => { release = () => r("page"); });
  };
  const a = cache.get("search:q", fetcher);
  const b = cache.get("search:q", fetcher);
  assert.equal(calls, 1);
  release();
  assert.equal(await a, "page");
  assert.equal(await b, "page");
});

test("SWR: failures are not cached and stale survives a failed refresh", async () => {
  let t = 0;
  const cache = createSwrCache({ now: () => t });
  let fail = true;
  const fetcher = async () => {
    if (fail) throw new Error("offline");
    return "ok";
  };
  await assert.rejects(() => cache.get("library", fetcher), /offline/);
  fail = false;
  assert.equal(await cache.get("library", fetcher), "ok");

  t += 10000; // stale; refresh fails -> stale still served, no reject
  fail = true;
  const opts = { freshMs: 100, maxStaleMs: 20000 };
  assert.equal(await cache.get("library", fetcher, opts), "ok");
  await tick();
  assert.equal(cache.peek("library"), "ok");
});

test("SWR: invalidate by prefix, mid-flight invalidation does not repopulate", async () => {
  const cache = createSwrCache();
  await cache.get("library", async () => "lib");
  await cache.get("search:a", async () => "sa");
  cache.invalidate("search:");
  assert.equal(cache.peek("search:a"), undefined);
  assert.equal(cache.peek("library"), "lib");

  let release;
  const pending = cache.get("history", () => new Promise((r) => { release = () => r("hist"); }));
  cache.invalidate("history");
  release();
  assert.equal(await pending, "hist"); // caller still gets its value
  await tick();
  assert.equal(cache.peek("history"), undefined); // but it is not stored
});

test("SWR: entry cap evicts oldest settled entries", async () => {
  const cache = createSwrCache({ maxEntries: 2 });
  await cache.get("a", async () => 1);
  await cache.get("b", async () => 2);
  await cache.get("c", async () => 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.peek("a"), undefined);
});

test("watch cache: prefetch and click share one request, consumed once", async () => {
  const cache = createWatchCache();
  const key = watchCacheKey("vid1", 1080, true);
  let calls = 0;
  const fetcher = async () => ({ streams: [`s${++calls}`] });

  const prefetched = cache.get(key, fetcher, { prefetch: true });
  const clicked = cache.get(key, fetcher, { prefetch: false });
  assert.equal(calls, 1);
  assert.deepEqual(await prefetched, { streams: ["s1"] });
  assert.deepEqual(await clicked, { streams: ["s1"] });
  await tick();
  // Consumed: a later watch() (playback recovery) fetches fresh.
  assert.deepEqual(await cache.get(key, fetcher), { streams: ["s2"] });
  assert.equal(calls, 2);
});

test("watch cache: resolved prefetch is reused within TTL, then expires", async () => {
  let t = 0;
  const cache = createWatchCache({ ttlMs: 1000, now: () => t });
  let calls = 0;
  const fetcher = async () => ++calls;
  await cache.get("k", fetcher, { prefetch: true });
  t = 500;
  assert.equal(await cache.get("k", fetcher), 1); // click takes prefetched
  await cache.get("k", fetcher, { prefetch: true }); // calls = 2
  t = 2000; // past TTL from resolve time
  assert.equal(await cache.get("k", fetcher), 3);
});

test("watch cache: failure evicted so the click retries; cap holds", async () => {
  const cache = createWatchCache({ maxEntries: 2 });
  let calls = 0;
  const flaky = async () => {
    calls++;
    if (calls === 1) throw new Error("boom");
    return "ok";
  };
  await assert.rejects(() => cache.get("a", flaky, { prefetch: true }), /boom/);
  await tick();
  assert.equal(await cache.get("a", flaky), "ok");

  await cache.get("b", async () => 1, { prefetch: true });
  await cache.get("c", async () => 1, { prefetch: true });
  assert.ok(cache.size <= 2);
});

test("watchCacheKey separates height and sponsorblock", () => {
  assert.notEqual(watchCacheKey("v", 1080, true), watchCacheKey("v", 720, true));
  assert.notEqual(watchCacheKey("v", 1080, true), watchCacheKey("v", 1080, false));
  assert.equal(watchCacheKey("v", 1080, true), watchCacheKey("v", 1080, true));
});

test("disk trim: allowlist only, no tokens, no stream urls, caps hold", () => {
  const page = {
    continuation: "SECRET_TOKEN",
    chips: [{ label: "All", params: "CHIP_TOKEN" }],
    shelves: [
      {
        title: "Shelf",
        videos: Array.from({ length: 40 }, (_, i) => ({
          id: `v${i}`,
          title: `Video ${i}`,
          channelName: "Chan",
          description: "long text that must not persist",
          thumbnails: [
            { url: "https://i.ytimg.com/vi/x/hq.jpg", width: 360, height: 202 },
            { url: "https://rr1.googlevideo.com/videoplayback?expire=1&sig=abc", width: 720, height: 404 },
          ],
          streams: [{ url: "https://rr1.googlevideo.com/secret" }],
        })),
      },
    ],
  };
  const trimmed = trimHomeForDisk(page, { maxPerShelf: 10, maxVideos: 10 });
  const text = JSON.stringify(trimmed);
  assert.ok(!text.includes("SECRET_TOKEN"));
  assert.ok(!text.includes("CHIP_TOKEN"));
  assert.ok(!text.includes("googlevideo"));
  assert.ok(!text.includes("long text"));
  assert.equal(trimmed.continuation, null);
  assert.equal(trimmed.shelves[0].videos.length, 10);
  assert.equal(trimmed.shelves[0].videos[0].thumbnails.length, 1);
  assert.equal(trimHomeForDisk({ shelves: [] }), null);
});

test("disk serialize/parse: version, age, corruption, size cap", () => {
  let t = 10000;
  const now = () => t;
  const text = serializeDisk({ shelves: [1] }, { now });
  assert.deepEqual(parseDisk(text, { now, maxAgeMs: 1000 }), { shelves: [1] });
  t += 2000;
  assert.equal(parseDisk(text, { now, maxAgeMs: 1000 }), null); // expired
  assert.equal(parseDisk("{not json", { now }), null);
  assert.equal(parseDisk(JSON.stringify({ v: 99, ts: t, data: {} }), { now }), null);
  assert.equal(serializeDisk({ big: "x".repeat(500) }, { now, maxChars: 100 }), null);
});

test("disk read/write: quota retry and corrupt entry cleanup", () => {
  const store = {
    data: new Map(),
    failNext: 0,
    getItem(k) { return this.data.get(k) ?? null; },
    setItem(k, v) {
      if (this.failNext > 0) { this.failNext--; throw new Error("quota"); }
      this.data.set(k, v);
    },
    removeItem(k) { this.data.delete(k); },
  };
  store.failNext = 1;
  assert.equal(writeDiskCache(store, "k", { a: 1 }), true);
  assert.deepEqual(readDiskCache(store, "k"), { a: 1 });
  store.data.set("k", "garbage");
  assert.equal(readDiskCache(store, "k"), null);
  assert.equal(store.data.has("k"), false);
});

test("scroll store: per-hash positions with LRU cap", () => {
  const store = createScrollStore({ maxEntries: 2 });
  store.save("#/", 1200);
  store.save("#/library", 300);
  assert.equal(store.get("#/"), 1200);
  store.save("#/search/x", 50);
  assert.equal(store.get("#/"), null); // evicted (least recent)
  assert.equal(store.get("#/library"), 300);
  store.save("#/library", -5);
  assert.equal(store.get("#/library"), 0);
});

test("classifyNavigation: restore only on popstate", () => {
  assert.equal(classifyNavigation({ viaPopstate: true, hash: "#/", lastHash: "#/watch/a" }), "restore");
  assert.equal(classifyNavigation({ viaPopstate: false, hash: "#/library", lastHash: "#/" }), "fresh");
  assert.equal(classifyNavigation({ viaPopstate: false, hash: "#/", lastHash: "#/" }), "preserve");
});

test("prefetch gate: 150ms intent, cancel before rest, max 2 concurrent", async () => {
  const timers = new Map();
  let nextId = 1;
  const gate = createPrefetchGate({
    maxConcurrent: 2,
    delayMs: 150,
    setTimer: (fn) => { const id = nextId++; timers.set(id, fn); return id; },
    clearTimer: (id) => timers.delete(id),
  });
  const fireTimers = () => {
    const fns = [...timers.values()];
    timers.clear();
    fns.forEach((fn) => fn());
  };

  const ran = [];
  const resolvers = new Map();
  const run = (id) => () => {
    ran.push(id);
    return new Promise((r) => resolvers.set(id, r));
  };

  gate.intent("a", run("a"));
  gate.intent("b", run("b"));
  gate.intent("c", run("c"));
  gate.intent("d", run("d"));
  gate.cancel("d"); // leaves before resting: never runs
  assert.deepEqual(ran, []); // nothing before the delay
  fireTimers();
  assert.deepEqual(ran, ["a", "b"]); // c queued behind the cap
  assert.equal(gate.activeCount, 2);

  resolvers.get("a")();
  await tick();
  assert.deepEqual(ran, ["a", "b", "c"]);
  resolvers.get("b")();
  resolvers.get("c")();
  await tick();
  assert.equal(gate.activeCount, 0);
  assert.ok(!ran.includes("d"));
});

test("prefetch gate: duplicate intent deduped, queued cancel works", async () => {
  const timers = [];
  const gate = createPrefetchGate({
    maxConcurrent: 1,
    delayMs: 150,
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
  });
  const ran = [];
  let release;
  gate.intent("a", () => { ran.push("a"); return new Promise((r) => { release = r; }); });
  gate.intent("a", () => { ran.push("a2"); });
  gate.intent("b", () => { ran.push("b"); });
  timers.forEach((fn) => fn());
  assert.deepEqual(ran, ["a"]);
  gate.cancel("b");
  release();
  await tick();
  assert.deepEqual(ran, ["a"]);
});

// --- speed/feature round: offline library/subscriptions disk ---
test("library and subscriptions trim for disk, display fields only", async () => {
  const cache = await import("./yt-cache.js");
  const lib = cache.trimLibraryForDisk({
    history: [{ id: "v1", title: "One", thumbnails: [{ url: "https://i/1.jpg", width: 360 }], streamUrl: "https://googlevideo/x" }],
    playlists: [{ id: "PL1", title: "List", author: "Me", videoCount: 3, thumbnails: [] }],
    liked: [], watchLater: [], yourVideos: [],
  });
  assert.equal(lib.history[0].id, "v1");
  assert.equal(lib.history[0].streamUrl, undefined);
  assert.equal(lib.playlists[0].videoCount, 3);
  assert.equal(cache.trimLibraryForDisk({}), null);
  const subs = cache.trimSubscriptionsForDisk([{ id: "v2", title: "Two", thumbnails: [] }]);
  assert.equal(subs[0].id, "v2");
  assert.equal(cache.trimSubscriptionsForDisk([]), null);
  const store = {
    map: new Map(),
    getItem(k) { return this.map.get(k) ?? null; },
    setItem(k, v) { this.map.set(k, v); },
    removeItem(k) { this.map.delete(k); },
  };
  cache.writeDiskCache(store, cache.LIBRARY_DISK_KEY, lib);
  assert.equal(cache.readDiskCache(store, cache.LIBRARY_DISK_KEY).history[0].id, "v1");
  cache.clearAllDiskCaches(store);
  assert.equal(cache.readDiskCache(store, cache.LIBRARY_DISK_KEY), null);
});

/* ---- watch loading: peek, timeout, video-meta registry ---- */

test("watch cache peek/peekVideo read settled prefetch without consuming", async () => {
  const { createWatchCache: mk, watchCacheKey: key } = await import("./yt-cache.js");
  const cache = mk();
  const k = key("vid1", 1080, true);
  let release;
  const pending = cache.get(k, () => new Promise((r) => { release = () => r({ details: { id: "vid1", title: "T" } }); }), { prefetch: true });
  assert.equal(cache.peek(k), undefined); // in flight: nothing to paint yet
  assert.equal(cache.peekVideo("vid1"), undefined);
  release();
  await pending;
  assert.equal(cache.peek(k).details.title, "T");
  assert.equal(cache.peekVideo("vid1").details.title, "T"); // any height/sb key
  assert.equal(cache.peekVideo("nope"), undefined);
  // Peek did not consume: watch() still takes the entry once.
  assert.equal((await cache.get(k, async () => ({ details: { title: "fresh" } }))).details.title, "T");
  assert.equal(cache.peek(k), undefined);
});

test("promiseWithTimeout rejects hung calls with a timeout code", async () => {
  const { promiseWithTimeout } = await import("./yt-cache.js");
  assert.equal(await promiseWithTimeout(Promise.resolve(7), 1000, "X"), 7);
  await assert.rejects(
    () => promiseWithTimeout(new Promise(() => {}), 20, "Loading this video"),
    (e) => e.code === "timeout" && /Loading this video timed out/.test(e.message)
  );
  // No deadline = passthrough.
  assert.equal(await promiseWithTimeout(Promise.resolve(1), 0), 1);
});

test("video-meta registry remembers payload videos, display fields only", async () => {
  const { createVideoMetaRegistry } = await import("./yt-cache.js");
  const reg = createVideoMetaRegistry({ maxEntries: 3 });
  const n = reg.rememberPayload({
    shelves: [{ title: "Home", videos: [
      { id: "v1", title: "One", channelName: "Ch", thumbnails: [{ url: "https://i/1.jpg", width: 720, height: 404 }], streams: [{ url: "https://googlevideo/secret" }] },
      { id: "v2", title: "Two", channelId: "UC2", thumb: "t2.jpg" },
    ] }],
    related: [{ id: "v3", title: "Three", channelName: "Ch3", thumbnails: [] }],
    comments: [{ id: "c1", title: "not a video", thumbnails: [{}] }],
  });
  assert.equal(n, 3);
  assert.equal(reg.get("v1").title, "One");
  assert.equal(reg.get("v1").streams, undefined);
  assert.equal(reg.get("c1"), null); // comments subtree never walked
  // Thinner later copy must not blank known fields.
  reg.remember({ id: "v1", title: "", channelName: "" });
  assert.equal(reg.get("v1").title, "One");
  // Cap evicts oldest.
  reg.remember({ id: "v4", title: "Four", thumb: "t4.jpg" });
  assert.equal(reg.size, 3);
});

test("disk trim keeps the thumb variant the fresh paint picks", async () => {
  const cache = await import("./yt-cache.js");
  const thumbs = [120, 180, 240, 320, 360, 480, 720, 1280].map((w) => ({
    url: `https://i.ytimg.com/vi/x/${w}.jpg`, width: w, height: Math.round(w * 9 / 16),
  }));
  const trimmed = cache.trimVideoForDisk({ id: "x", title: "T", thumbnails: thumbs });
  assert.ok(trimmed.thumbnails.length <= 4);
  assert.ok(trimmed.thumbnails.some((t) => t.width === 720), "720 card variant survives the trim");
  assert.ok(trimmed.thumbnails.some((t) => t.width === 1280), "widest variant survives");
  const widths = trimmed.thumbnails.map((t) => t.width);
  assert.deepEqual(widths, [...widths].sort((a, b) => a - b), "width order stable for srcset");
});
