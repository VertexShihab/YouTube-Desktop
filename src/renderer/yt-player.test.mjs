// Node tests for yt-player.js pure helpers (run: node --test yt-player.test.mjs)
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const player = await import("./yt-player.js");

const streams = [
  { kind: "dash_pair", url: "v1080", audioUrl: "a", label: "1080p", height: 1080 },
  { kind: "dash_pair", url: "v720", audioUrl: "a", label: "720p", height: 720 },
  { kind: "dash_pair", url: "v480", audioUrl: "a", label: "480p", height: 480 },
  { kind: "hls", url: "hls", audioUrl: null, label: "HLS", height: 0 },
];

test("pickQuality picks the best under the wanted height", () => {
  assert.equal(player.pickQuality(streams, 720).height, 720);
  assert.equal(player.pickQuality(streams, 600).height, 480);
  assert.equal(player.pickQuality(streams, 1080).height, 1080);
  assert.equal(player.pickQuality(streams, 2160).height, 1080);
  assert.equal(player.pickQuality(streams, 0).height, 1080);
});

test("pickQuality picks the lowest when all are above the wanted height", () => {
  assert.equal(player.pickQuality(streams, 144).height, 480);
});

test("pickQuality falls back to progressive then hls", () => {
  const prog = [{ kind: "progressive", url: "p360", height: 360 }, { kind: "hls", url: "hls", height: 0 }];
  assert.equal(player.pickQuality(prog, 1080).url, "p360");
  const hlsOnly = [{ kind: "hls", url: "hls", height: 0 }];
  assert.equal(player.pickQuality(hlsOnly, 1080).url, "hls");
  assert.equal(player.pickQuality([], 1080), null);
  assert.equal(player.pickQuality(null, 1080), null);
});

test("coveringSegment finds the segment at a time", () => {
  const segs = [{ start: 10, end: 20, category: "sponsor" }, { start: 30, end: 45, category: "intro" }];
  assert.equal(player.coveringSegment(segs, 15).category, "sponsor");
  assert.equal(player.coveringSegment(segs, 20), null);
  assert.equal(player.coveringSegment(segs, 31).category, "intro");
  assert.equal(player.coveringSegment(segs, 0), null);
  assert.equal(player.coveringSegment(null, 15), null);
});

test("formatBytes", () => {
  assert.equal(player.formatBytes(512), "512 B");
  assert.equal(player.formatBytes(2048), "2.0 KB");
  assert.equal(player.formatBytes(5 * 1024 * 1024), "5.0 MB");
  assert.equal(player.formatBytes(2 * 1024 * 1024 * 1024), "2.00 GB");
  assert.equal(player.formatBytes(0), "0 B");
});

test("proxyErrorMarker reads yt_error", () => {
  assert.equal(player.proxyErrorMarker('{"yt_error":"stream_expired"}'), "stream_expired");
  assert.equal(player.proxyErrorMarker('{"other":1}'), null);
  assert.equal(player.proxyErrorMarker("not json"), null);
});

test("streamVideoUrl / streamAudioUrl", () => {
  const proxy = { videoUrl: "http://p/media?u=v", audioUrl: "http://p/media?u=a", hlsUrl: "http://p/hls?u=m" };
  assert.equal(player.streamVideoUrl(proxy, streams[0]), "http://p/media?u=v");
  assert.equal(player.streamAudioUrl(proxy, streams[0]), "http://p/media?u=a");
  assert.equal(player.streamVideoUrl(proxy, streams[3]), "http://p/hls?u=m");
  assert.equal(player.streamAudioUrl(proxy, streams[3]), null);
  assert.equal(player.streamVideoUrl(null, streams[0]), "");
  assert.equal(player.streamAudioUrl(proxy, { kind: "progressive" }), null);
});

test("formatTime aliases formatDuration", () => {
  assert.equal(player.formatTime(65), "1:05");
  assert.equal(player.formatTime(3723), "1:02:03");
});

test("formatVideoError describes a MediaError", () => {
  assert.equal(player.formatVideoError({ code: 4, message: "DEMUXER_ERROR_COULD_NOT_OPEN" }), "code 4: DEMUXER_ERROR_COULD_NOT_OPEN");
  assert.equal(player.formatVideoError({ code: 2 }), "code 2");
  assert.equal(player.formatVideoError(null), "no error details");
});
