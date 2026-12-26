// Node tests for yt-state.js pure helpers (run: node --test yt-state.test.mjs)
import { test } from "node:test";
import assert from "node:assert/strict";

// yt-state.js touches localStorage at import time; provide a stub first.
globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const { escapeHtml, formatViews, formatDuration, timeAgo, bestThumbnail } = await import("./yt-state.js");

test("escapeHtml escapes the five characters", () => {
  assert.equal(escapeHtml(`<b>"x" & 'y'</b>`), "&lt;b&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/b&gt;");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(42), "42");
});

test("formatViews: YouTube short format, truncated, .0 trimmed", () => {
  assert.equal(formatViews(0), "0");
  assert.equal(formatViews(999), "999");
  assert.equal(formatViews(1000), "1K");
  assert.equal(formatViews(1200), "1.2K");
  assert.equal(formatViews(1600), "1.6K");
  assert.equal(formatViews(9999), "9.9K"); // truncate, never round up
  assert.equal(formatViews(52000), "52K");
  assert.equal(formatViews(999999), "999K");
  assert.equal(formatViews(1000000), "1M");
  assert.equal(formatViews(1234567), "1.2M");
  assert.equal(formatViews(2500000), "2.5M");
  assert.equal(formatViews(1400000000), "1.4B");
  assert.equal(formatViews(1000000000), "1B");
  assert.equal(formatViews(null), "");
  assert.equal(formatViews(undefined), "");
  assert.equal(formatViews(""), "");
  assert.equal(formatViews("nope"), "");
});

test("formatDuration", () => {
  assert.equal(formatDuration(65), "1:05");
  assert.equal(formatDuration(3723), "1:02:03");
  assert.equal(formatDuration(0), "0:00");
  assert.equal(formatDuration(59), "0:59");
  assert.equal(formatDuration(3661), "1:01:01");
  assert.equal(formatDuration(-5), "0:00");
});

test("timeAgo passes non-dates through and formats dates", () => {
  assert.equal(timeAgo("2 days ago"), "2 days ago");
  assert.equal(timeAgo(""), "");
  const dayAgo = new Date(Date.now() - 2 * 86400 * 1000).toISOString();
  assert.equal(timeAgo(dayAgo), "2 days ago");
  const hourAgo = new Date(Date.now() - 3 * 3600 * 1000).toISOString();
  assert.equal(timeAgo(hourAgo), "3 hours ago");
});

test("bestThumbnail picks the widest up to the limit, else the last", () => {
  const thumbs = [
    { url: "https://i/s.jpg", width: 168, height: 94 },
    { url: "https://i/m.jpg", width: 336, height: 188 },
    { url: "https://i/l.jpg", width: 1280, height: 720 },
  ];
  assert.equal(bestThumbnail(thumbs, 720), "https://i/m.jpg");
  assert.equal(bestThumbnail(thumbs, 1000), "https://i/m.jpg");
  assert.equal(bestThumbnail([{ url: "https://i/big.jpg", width: 2000 }], 720), "https://i/big.jpg");
  assert.equal(bestThumbnail([], 720), "");
  assert.equal(bestThumbnail(null, 720), "");
});

// --- speed/feature round ---
const round = await import("./yt-state.js");
function fakeStore2() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}
const qv = (id) => ({ id, title: `Video ${id}`, channelName: "Chan", durationSecs: 100, thumbnails: [{ url: "https://i/x.jpg", width: 360 }] });

test("queue: play next, add, repeat, shuffle, persistence", () => {
  const store = fakeStore2();
  const q = round.createQueue({ store, random: () => 0 });
  q.add(qv("a"));
  q.add(qv("b"));
  q.setCurrent("a");
  q.playNext(qv("c"));
  assert.deepEqual(q.list().map((i) => i.id), ["a", "c", "b"]);
  assert.equal(q.next().id, "c");
  assert.equal(q.previous().id, "a");
  q.setRepeat("one");
  assert.equal(q.next().id, "a"); // repeat one stays
  q.setRepeat("all");
  q.setCurrent("b");
  assert.equal(q.next().id, "a"); // wraps
  q.setRepeat("off");
  q.setCurrent("b");
  assert.equal(q.next(), null); // end, no wrap
  q.setShuffle(true);
  q.setCurrent("a");
  assert.notEqual(q.next().id, "a");
  // Persisted shape round-trips into a fresh queue.
  const q2 = round.createQueue({ store });
  assert.deepEqual(q2.list().map((i) => i.id), ["a", "c", "b"]);
  assert.equal(q2.getState().shuffle, true);
  q.remove("c");
  assert.deepEqual(q.list().map((i) => i.id), ["a", "b"]);
  q.clear();
  assert.equal(q.length, 0);
});

test("incognito flag toggles state and session storage", () => {
  const store = fakeStore2();
  round.setIncognito(true, store);
  assert.equal(round.isIncognito(), true);
  assert.equal(round.shouldRecord(), false);
  assert.equal(store.getItem("yt.incognito"), "on");
  round.setIncognito(false, store);
  assert.equal(round.isIncognito(), false);
});

test("data export/import round-trip is safe and validated", () => {
  const store = fakeStore2();
  store.setItem("youtube.watch-positions", JSON.stringify({
    v1: { id: "v1", t: 42, durationSecs: 100, title: "One", channelName: "C", channelId: "UC1", thumb: "", updated: 5 },
  }));
  store.setItem("youtube.recent-searches", JSON.stringify(["lofi"]));
  const q = round.createQueue({ store: fakeStore2() });
  q.add(qv("q1"));
  const exported = round.buildDataExport({
    store,
    subscriptions: [{ id: "UC9", title: "Chan Nine", handle: "@nine" }],
    playlists: [{ id: "PL1", title: "List", author: "Me", videos: [qv("p1")] }],
    queue: q.getState(),
  });
  const parsed = round.parseDataImport(JSON.parse(JSON.stringify(exported)));
  const store2 = fakeStore2();
  const q2 = round.createQueue({ store: fakeStore2() });
  const counts = round.applyDataImport(parsed, { store: store2, queue: q2 });
  assert.deepEqual(counts, { subscriptions: 1, playlists: 1, positions: 1, queue: 1 });
  const reexported = round.buildDataExport({ store: store2, queue: q2.getState() });
  assert.deepEqual(reexported.subscriptions, exported.subscriptions);
  assert.deepEqual(reexported.playlists, exported.playlists);
  assert.deepEqual(reexported.history, exported.history);
  assert.deepEqual(reexported.queue.items, exported.queue.items);
  assert.throws(() => round.parseDataImport({ format: "nope" }), /not a YouTube data export/);
  assert.throws(() => round.parseDataImport({ format: round.DATA_FORMAT, version: 99 }), /newer version/);
  // Hostile keys never land in storage.
  round.applyDataImport(
    round.parseDataImport({ ...exported, settings: { "evil.key": "x" } }),
    { store: store2, queue: q2 }
  );
  assert.equal(store2.getItem("evil.key"), null);
});

test("proxy setting normalises and builds a URL", () => {
  const store = fakeStore2();
  const saved = round.setProxySetting({ enabled: true, type: "socks5", host: " 127.0.0.1 ", port: 1080 }, store);
  assert.deepEqual(saved, { enabled: true, type: "socks5", host: "127.0.0.1", port: 1080 });
  assert.equal(round.proxyUrl(saved), "socks5://127.0.0.1:1080");
  assert.equal(round.proxyUrl({ enabled: false, host: "h", port: 1 }), "");
  assert.equal(round.normalizeProxy({ type: "bogus", port: 99999 }).type, "http");
  assert.equal(round.normalizeProxy({ port: 99999 }).port, null);
});

test("DeArrow parse picks community title and thumbnail", () => {
  const branding = round.parseDeArrow(
    {
      titles: [{ title: "Original", original: true }, { title: "Calm title", original: false }],
      thumbnails: [{ timestamp: 12.5, original: false }],
    },
    "abc123XYZ_-"
  );
  assert.equal(branding.title, "Calm title");
  assert.ok(branding.thumbnail.includes("dearrow-thumb.ajay.app"));
  assert.ok(branding.thumbnail.includes("time=12.5"));
  assert.equal(round.parseDeArrow({ titles: [{ title: "Original", original: true }] }, "abc123XYZ_-"), null);
  assert.equal(round.parseDeArrow(null, "x"), null);
});

test("crash session detection and startup marks", () => {
  const store = fakeStore2();
  round.writeSessionState({ route: "#/watch/v1", videoId: "v1", position: 90 }, store);
  const prev = round.readSessionState(store);
  assert.equal(round.crashedSession(prev).videoId, "v1");
  round.markSessionClean(store);
  assert.equal(round.crashedSession(round.readSessionState(store)), null);
  assert.equal(round.crashedSession({ route: "#/", cleanUnload: false }), null);
  round.markStartup("boot", { store, at: 12 });
  round.markStartup("first-route", { store, at: 340 });
  assert.deepEqual(round.getStartupMarks(store).map((m) => m.name), ["boot", "first-route"]);
});

test("suggestion cache hits, expires and evicts", () => {
  let now = 1000;
  const cache = round.createSuggestionCache({ maxEntries: 2, ttlMs: 100, now: () => now });
  cache.set("Lofi", ["lofi beats"]);
  assert.deepEqual(cache.get(" lofi "), ["lofi beats"]);
  now += 200;
  assert.equal(cache.get("lofi"), null);
  cache.set("a", ["a"]);
  cache.set("b", ["b"]);
  cache.set("c", ["c"]);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("a"), null);
});
