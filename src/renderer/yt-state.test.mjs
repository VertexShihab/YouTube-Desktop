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

test("formatViews", () => {
  assert.equal(formatViews(1234567), "1,234,567");
  assert.equal(formatViews(0), "0");
  assert.equal(formatViews(null), "");
  assert.equal(formatViews(undefined), "");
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
