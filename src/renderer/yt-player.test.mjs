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

test("pickStartQuality starts at 720 and ramps to the cap", () => {
  const plan = player.pickStartQuality(streams, 1080);
  assert.equal(plan.start.height, 720);
  assert.equal(plan.target.height, 1080);
  assert.equal(plan.ramp, true);
  // Cap above everything available: still start low, ramp to best.
  assert.equal(player.pickStartQuality(streams, 2160).target.height, 1080);
  assert.equal(player.pickStartQuality(streams, 2160).start.height, 720);
  // 0 = highest available is still Auto, so it ramps too.
  assert.equal(player.pickStartQuality(streams, 0).ramp, true);
});

test("pickStartQuality does not ramp at or under a 720 cap", () => {
  const at720 = player.pickStartQuality(streams, 720);
  assert.equal(at720.start.height, 720);
  assert.equal(at720.ramp, false);
  const at480 = player.pickStartQuality(streams, 480);
  assert.equal(at480.start.height, 480);
  assert.equal(at480.ramp, false);
});

test("pickStartQuality without 480 starts at the highest at/under 720", () => {
  const no480 = streams.filter((s) => s.height !== 480);
  const plan = player.pickStartQuality(no480, 1080);
  assert.equal(plan.start.height, 720);
  assert.equal(plan.ramp, true);
});

test("pickStartQuality single quality / hls-only / empty never ramps", () => {
  const single = [{ kind: "dash_pair", url: "v1080", audioUrl: "a", height: 1080 }];
  assert.deepEqual(player.pickStartQuality(single, 1080), { start: single[0], target: single[0], ramp: false });
  const hlsOnly = [{ kind: "hls", url: "hls", height: 0 }];
  assert.equal(player.pickStartQuality(hlsOnly, 1080).ramp, false);
  assert.equal(player.pickStartQuality(hlsOnly, 1080).start.url, "hls");
  assert.deepEqual(player.pickStartQuality([], 1080), { start: null, target: null, ramp: false });
  assert.deepEqual(player.pickStartQuality(null, 1080), { start: null, target: null, ramp: false });
});

test("pickStartQuality can start progressive and ramp to dash_pair", () => {
  const mixed = [
    { kind: "dash_pair", url: "v1080", audioUrl: "a", height: 1080 },
    { kind: "progressive", url: "p360", height: 360 },
  ];
  const plan = player.pickStartQuality(mixed, 1080);
  assert.equal(plan.start.url, "p360");
  assert.equal(plan.target.url, "v1080");
  assert.equal(plan.ramp, true);
  // Progressive-only at/under 720 is already the fast start.
  const prog = [{ kind: "progressive", url: "p720", height: 720 }, { kind: "progressive", url: "p360", height: 360 }];
  assert.equal(player.pickStartQuality(prog, 1080).ramp, false);
  assert.equal(player.pickStartQuality(prog, 1080).start.height, 720);
});

test("shouldRamp needs stable playback and respects explicit picks", () => {
  const stable = { playedSecs: 3, bufferedAhead: 8, currentTime: 30, duration: 600 };
  assert.equal(player.shouldRamp(stable), true);
  assert.equal(player.shouldRamp({ ...stable, explicit: true }), false);
  assert.equal(player.shouldRamp({ ...stable, ramped: true }), false);
  assert.equal(player.shouldRamp({ ...stable, paused: true }), false);
  assert.equal(player.shouldRamp({ ...stable, ended: true }), false);
  // Too early / buffer too thin on the fast path.
  assert.equal(player.shouldRamp({ ...stable, playedSecs: 1 }), false);
  assert.equal(player.shouldRamp({ ...stable, bufferedAhead: 3 }), false);
  // Slow path: longer played, thinner buffer still ramps — but a
  // thin buffer early never swaps into a likely stall.
  assert.equal(player.shouldRamp({ playedSecs: 16, bufferedAhead: 4.5, currentTime: 60, duration: 600 }), true);
  assert.equal(player.shouldRamp({ playedSecs: 12, bufferedAhead: 2.5, currentTime: 60, duration: 600 }), false);
  assert.equal(player.shouldRamp({ playedSecs: 16, bufferedAhead: 2, currentTime: 60, duration: 600 }), false);
  // Near the end the switch is not worth it.
  assert.equal(player.shouldRamp({ ...stable, currentTime: 590 }), false);
  assert.equal(player.shouldRamp(), false);
  // Fix5: a src-swap ramp (no MSE) paints black until the new
  // rendition presents, so it waits for a longer stable stretch
  // and a deeper buffer than the seamless segment switch.
  assert.equal(player.shouldRamp({ ...stable, seamless: false }), false);
  assert.equal(player.shouldRamp({ playedSecs: 8, bufferedAhead: 11, currentTime: 30, duration: 600, seamless: false }), false);
  assert.equal(player.shouldRamp({ playedSecs: 8, bufferedAhead: 12, currentTime: 30, duration: 600, seamless: false }), true);
  assert.equal(player.shouldRamp({ playedSecs: 20, bufferedAhead: 12, currentTime: 30, duration: 600, seamless: false, explicit: true }), false);
});

test("bufferedAheadAt reads pairs and TimeRanges shapes", () => {
  assert.equal(player.bufferedAheadAt([[0, 40]], 10), 30);
  assert.equal(player.bufferedAheadAt([[0, 5], [20, 50]], 30), 20);
  assert.equal(player.bufferedAheadAt([[0, 5]], 10), 0);
  assert.equal(player.bufferedAheadAt(null, 10), 0);
  const ranges = { length: 1, start: () => 0, end: () => 25 };
  assert.equal(player.bufferedAheadAt(ranges, 5), 20);
});

test("HLS_BUFFER_CONFIG is the AniFam buffer policy", () => {
  assert.equal(player.HLS_BUFFER_CONFIG.maxBufferLength, 60);
  assert.equal(player.HLS_BUFFER_CONFIG.maxMaxBufferLength, 120);
  assert.equal(player.HLS_BUFFER_CONFIG.startFragPrefetch, true);
  assert.equal(player.HLS_BUFFER_CONFIG.capLevelToPlayerSize, true);
});

test("normalizeAudioTracks: Original first, AI dub flagged, labels readable", () => {
  const tracks = player.normalizeAudioTracks([
    { id: "hi-dub", language: "hi", displayName: "Hindi", isOriginal: false, isAutoDubbed: true, url: "a-hi" },
    { id: "en-orig", language: "en", displayName: "English", isOriginal: true, isAutoDubbed: false, url: "a-en" },
    { id: "es-dub", language: "es", isAutoDubbed: true },
  ], []);
  assert.deepEqual(tracks.map((t) => t.id), ["en-orig", "hi-dub", "es-dub"]);
  assert.equal(player.audioTrackLabel(tracks[0]), "English · Original");
  assert.equal(player.audioTrackLabel(tracks[1]), "Hindi · AI dubbed");
  // No displayName: readable language name from the code.
  assert.equal(tracks[2].displayName, "Spanish");
  assert.equal(player.audioTrackLabel(tracks[2]), "Spanish · AI dubbed");
  assert.deepEqual(player.normalizeAudioTracks(null, null), []);
});

test("defaultAudioTrack is always Original; remembered picks never auto-apply", () => {
  const tracks = player.normalizeAudioTracks([
    { id: "hi", language: "hi", isAutoDubbed: true },
    { id: "en", language: "en", isOriginal: true },
  ], []);
  assert.equal(player.defaultAudioTrack(tracks).id, "en");
  // Only an explicit default-audio setting may choose otherwise.
  assert.equal(player.defaultAudioTrack(tracks, "hi").id, "hi");
  assert.equal(player.defaultAudioTrack(tracks, "fr").id, "en");
  // No Original flag: first non-dub wins over an AI dub.
  const noOrig = player.normalizeAudioTracks([
    { id: "hi", language: "hi", isAutoDubbed: true },
    { id: "en", language: "en" },
  ], []);
  assert.equal(player.defaultAudioTrack(noOrig).id, "en");
  assert.equal(player.defaultAudioTrack([]), null);
});

test("audio tracks can come from per-stream ids; streamForAudioTrack keeps height", () => {
  const tagged = [
    { kind: "dash_pair", url: "v720-en", audioUrl: "a-en", height: 720, audioTrackId: "en", audioLanguage: "en", audioIsOriginal: true },
    { kind: "dash_pair", url: "v720-hi", audioUrl: "a-hi", height: 720, audioTrackId: "hi", audioLanguage: "hi", audioIsAutoDubbed: true },
    { kind: "dash_pair", url: "v480-hi", audioUrl: "a-hi", height: 480, audioTrackId: "hi" },
  ];
  const tracks = player.normalizeAudioTracks([], tagged);
  assert.deepEqual(tracks.map((t) => t.id), ["en", "hi"]);
  assert.equal(player.streamForAudioTrack(tagged, "hi", 720).url, "v720-hi");
  assert.equal(player.streamForAudioTrack(tagged, "hi", 1080).url, "v720-hi");
  assert.equal(player.streamForAudioTrack(tagged, "fr", 720), null);
});

test("subtitle delay: clamp, format, VTT shift, live cue shift is exact", () => {
  assert.equal(player.clampSubtitleDelay(250), 250);
  assert.equal(player.clampSubtitleDelay(99999), 10000);
  assert.equal(player.clampSubtitleDelay(-99999), -10000);
  assert.equal(player.formatSubtitleDelay(250), "+250 ms");
  assert.equal(player.formatSubtitleDelay(-100), "-100 ms");
  assert.equal(player.formatSubtitleDelay(0), "0 ms");
  const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.500 line:84%\nHello\n\n00:01:00.000 --> 00:01:02.000\nWorld\n";
  const shifted = player.shiftVtt(vtt, 500);
  assert.ok(shifted.includes("00:00:01.500 --> 00:00:03.000 line:84%"));
  assert.ok(shifted.includes("00:01:00.500 --> 00:01:02.500"));
  assert.equal(player.shiftVtt(vtt, 0), vtt);
  const cues = [{ startTime: 1, endTime: 2.5 }, { startTime: 60, endTime: 62 }];
  player.applySubtitleDelayToCues(cues, 500);
  assert.deepEqual(cues.map((c) => [c.startTime, c.endTime]), [[1.5, 3], [60.5, 62.5]]);
  // Re-applying a new offset and resetting are exact, never cumulative.
  player.applySubtitleDelayToCues(cues, -200);
  assert.deepEqual(cues.map((c) => c.startTime), [0.8, 59.8]);
  player.applySubtitleDelayToCues(cues, 0);
  assert.deepEqual(cues.map((c) => c.startTime), [1, 60]);
});

test("storyboardFrameAt: object spec, sheets, and YouTube spec string", () => {
  const spec = { levels: [{ template: "https://i/sb/$N.jpg", width: 160, height: 90, columns: 5, rows: 5, count: 100, intervalSecs: 10 }] };
  const f = player.storyboardFrameAt(spec, 125, 1000);
  assert.equal(f.frameIndex, 12);
  assert.equal(f.sheetIndex, 0);
  assert.deepEqual([f.x, f.y], [320, 180]);
  const later = player.storyboardFrameAt(spec, 999, 1000);
  assert.equal(later.frameIndex, 99);
  assert.equal(later.sheetIndex, 3);
  assert.equal(later.url, "https://i/sb/3.jpg");
  const sheets = { sheets: ["s0.jpg", "s1.jpg"], frameWidth: 80, frameHeight: 45, columns: 2, rows: 2, intervalSecs: 5 };
  assert.equal(player.storyboardFrameAt(sheets, 22, 40).url, "s1.jpg");
  const ytSpec = "https://i.ytimg.com/sb/vid/storyboard3_L$L/$N.jpg?sqp=x|48#27#100#10#10#0#default#sg|160#90#100#5#5#2000#M$M#sg2";
  const levels = player.normalizeStoryboard(ytSpec);
  assert.equal(levels.length, 2);
  assert.equal(levels[1].width, 160);
  assert.equal(levels[1].intervalSecs, 2);
  const yf = player.storyboardFrameAt(ytSpec, 60, 200);
  assert.equal(yf.frameIndex, 30);
  assert.ok(yf.url.includes("storyboard3_L1/1.jpg"));
  assert.equal(player.storyboardFrameAt(null, 10, 100), null);
  assert.equal(player.storyboardFrameAt({}, 10, 100), null);
});

test("chapters normalise, chapterAt, heatmap normalise + path", () => {
  const chapters = player.normalizeChapters([
    { title: "Intro", startSecs: 0 },
    { title: "Main", start: 60 },
    { title: "Outro", startTime: 540, endSecs: 600 },
    { title: "Dup", startSecs: 60.2 },
  ], 600);
  assert.deepEqual(chapters.map((c) => [c.title, c.start, c.end]),
    [["Intro", 0, 60], ["Main", 60, 540], ["Outro", 540, 600]]);
  assert.equal(player.chapterAt(chapters, 61).title, "Main");
  assert.equal(player.chapterAt(chapters, 0).title, "Intro");
  assert.deepEqual(player.normalizeChapters([{ title: "Only", startSecs: 0 }], 100), []);
  assert.deepEqual(player.normalizeChapters(null, 100), []);
  const heat = player.normalizeHeatmap([
    { startSecs: 0, endSecs: 100, intensity: 0.2 },
    { startMs: 100000, endMs: 200000, value: 1 },
  ], 200);
  assert.deepEqual(heat.map((p) => p.value), [0.2, 1]);
  assert.equal(heat[1].start, 100);
  const scaled = player.normalizeHeatmap([0, 50, 100], 300);
  assert.deepEqual(scaled.map((p) => p.value), [0, 0.5, 1]);
  assert.deepEqual(player.normalizeHeatmap(null, 100), []);
  const path = player.heatmapPath(heat, 200);
  assert.ok(path.startsWith("M 0.00 100"));
  assert.ok(path.endsWith("Z"));
});

test("bandwidth memory folds samples and sets the start cap", () => {
  let mem = player.foldBandwidthSample(null, 8000, 480);
  assert.equal(mem.kbps, 8000);
  assert.equal(mem.startHeight, 480);
  mem = player.foldBandwidthSample(mem, 2000, 0);
  assert.equal(mem.kbps, Math.round(8000 * 0.65 + 2000 * 0.35));
  assert.equal(mem.samples, 2);
  assert.deepEqual(player.startCapFromBandwidth(null), { cap: 720, preferHeight: 720 });
  assert.deepEqual(player.startCapFromBandwidth({ kbps: 9000, samples: 3 }), { cap: 1080, preferHeight: 1080 });
  assert.deepEqual(player.startCapFromBandwidth({ kbps: 3000, samples: 3 }), { cap: 720, preferHeight: 720 });
  assert.deepEqual(player.startCapFromBandwidth({ kbps: 1500, samples: 3 }), { cap: 480, preferHeight: 480 });
  assert.deepEqual(player.startCapFromBandwidth({ kbps: 700, samples: 3 }), { cap: 360, preferHeight: 360 });
  // The cap feeds pickStartQuality: proven-fast starts straight at
  // the 1080 cap (no ramp swap), slow starts at 360 and ramps.
  const fast = player.pickStartQuality(streams, 1080, player.startCapFromBandwidth({ kbps: 9000, samples: 3 }));
  assert.equal(fast.start.height, 1080);
  assert.equal(fast.ramp, false);
  const slowStreams = [...streams, { kind: "dash_pair", url: "v360", audioUrl: "a", height: 360 }];
  const slow = player.pickStartQuality(slowStreams, 720, player.startCapFromBandwidth({ kbps: 700, samples: 3 }));
  assert.equal(slow.start.height, 360);
  assert.equal(slow.target.height, 720);
  assert.equal(slow.ramp, true);
  assert.ok(player.approxBitrateKbps(1080) > player.approxBitrateKbps(480));
});

test("QoE session + ring", () => {
  const q = player.createQoeSession({ videoId: "v1", startHeight: 480, targetHeight: 1080 });
  assert.equal(q.firstFrameMs, null);
  assert.equal(q.rebufferCount, 0);
  let ring = [];
  for (let i = 0; i < 25; i++) ring = player.pushQoeRing(ring, { ...q, videoId: `v${i}` });
  assert.equal(ring.length, player.QOE_RING_MAX);
  assert.equal(ring[ring.length - 1].videoId, "v24");
});

test("pickDownshift steps one rendition down, same kind first", () => {
  assert.equal(player.pickDownshift(streams, streams[0]).height, 720);
  assert.equal(player.pickDownshift(streams, 720).height, 480);
  assert.equal(player.pickDownshift(streams, 480), null);
  assert.equal(player.pickDownshift([], 1080), null);
  const mixed = [
    { kind: "progressive", url: "p720", height: 720 },
    { kind: "dash_pair", url: "v480", audioUrl: "a", height: 480 },
    { kind: "progressive", url: "p360", height: 360 },
  ];
  assert.equal(player.pickDownshift(mixed, mixed[0]).url, "p360");
});

test("stallAction: proxy for throttled direct, downshift after, explicit never downshifts", () => {
  const base = { mode: "direct", currentHeight: 1080, lowerHeight: 720, firstFrameSeen: true };
  assert.equal(player.stallAction({ ...base, stallMs: 3000 }), null);
  assert.equal(player.stallAction({ ...base, stallMs: 4500 }), "proxy");
  assert.equal(player.stallAction({ ...base, mode: "proxy", stallMs: 4500 }), "downshift");
  assert.equal(player.stallAction({ ...base, mode: "proxy", explicit: true, stallMs: 9000 }), null);
  assert.equal(player.stallAction({ ...base, mode: "proxy", lowerHeight: 0, stallMs: 9000 }), null);
  // Before first frame: data flowing slowly = connection limit,
  // downshift; no data at all = direct path hanging, try proxy.
  const pre = { ...base, firstFrameSeen: false, stallMs: 6000 };
  assert.equal(player.stallAction({ ...pre, bufferedAhead: 2 }), "downshift");
  assert.equal(player.stallAction({ ...pre, bufferedAhead: 0 }), "proxy");
  assert.equal(player.stallAction({ ...pre, stallMs: 4000, bufferedAhead: 2 }), null);
});

test("bandwidthSampleKbps ignores buffer-capped samples", () => {
  // Download outpacing playback at 720p: real capacity signal.
  assert.equal(player.bandwidthSampleKbps(
    { gainedSecs: 6, wallSecs: 2, bufferedAhead: 20, height: 720 }), 3 * 2800);
  // Deep buffer growing at playback speed: Chromium stopped
  // downloading ahead; the sample must not read as 720p bitrate.
  assert.equal(player.bandwidthSampleKbps(
    { gainedSecs: 2, wallSecs: 2, bufferedAhead: 30, height: 720 }), 0);
  // Thin buffer growing at playback speed: download-bound, counts.
  assert.equal(player.bandwidthSampleKbps(
    { gainedSecs: 2, wallSecs: 2, bufferedAhead: 3, height: 720 }), 2800);
  assert.equal(player.bandwidthSampleKbps({ gainedSecs: 0.1, wallSecs: 2, height: 720 }), 0);
  assert.equal(player.bandwidthSampleKbps({}), 0);
});

test("firstFrameAudioSync aligns held audio to the video timestamp once", () => {
  // Audio held silent at 0 while the video reached 1.4s behind the
  // poster: align to 1.4 at gate open (never heard, no restart).
  assert.equal(player.firstFrameAudioSync(1.4, 0), 1.4);
  assert.equal(player.firstFrameAudioSync(0, 0), null);
  assert.equal(player.firstFrameAudioSync(12.02, 12.0), null);
  assert.equal(player.firstFrameAudioSync(12.2, 12.0), 12.2);
  assert.equal(player.firstFrameAudioSync(undefined, undefined), null);
});

test("pickQuality same-height tie: MSE-ready, then bitrate, wins", () => {
  const dup = [
    { kind: "dash_pair", url: "v720-low", audioUrl: "a", height: 720, width: 1280, bitrate: 900000, mime: 'video/mp4; codecs="avc1.4D401F"' },
    { kind: "dash_pair", url: "v720-full", audioUrl: "a", height: 720, width: 1280, bitrate: 2400000, mime: 'video/mp4; codecs="avc1.4D401F"',
      contentLength: 1000, initRange: { start: 0, end: 9 }, indexRange: { start: 10, end: 99 } },
    { kind: "dash_pair", url: "v480", audioUrl: "a", height: 480, bitrate: 800000 },
  ];
  assert.equal(player.pickQuality(dup, 720).url, "v720-full");
  const noMse = dup.map(({ initRange, indexRange, contentLength, ...rest }) => rest);
  assert.equal(player.pickQuality(noMse, 720).url, "v720-full"); // bitrate decides
  assert.equal(player.streamBitrateKbps(dup[1]), 2400);
  // Codec beats MSE-readiness: VP9 720 (youtube.com's encode) wins
  // over the fuller-bitrate MSE-ready avc1 720.
  const codecs = [
    ...dup,
    { kind: "dash_pair", url: "v720-vp9", audioUrl: "a", height: 720, width: 1280, bitrate: 1500000, mime: 'video/webm; codecs="vp09.00.31.08"' },
  ];
  assert.equal(player.pickQuality(codecs, 720).url, "v720-vp9");
});

test("qualityOptions label follows height, not a lying backend label", () => {
  const opts = player.qualityOptions([
    { kind: "dash_pair", url: "a", height: 480, label: "720p", bitrate: 800000 },
    { kind: "dash_pair", url: "b", height: 720, label: "720p60", bitrate: 2400000 },
    { kind: "dash_pair", url: "c", height: 1080, label: "1080p Premium", bitrate: 5000000 },
  ]);
  assert.deepEqual(opts.map((o) => [o.value, o.label]),
    [[1080, "1080p Premium"], [720, "720p60"], [480, "480p"]]);
});

test("playbackTruth flags a 720 claim decoding at 480", () => {
  const stream = { height: 720, width: 1280, bitrate: 2400000, mime: 'video/mp4; codecs="avc1.4D401F"' };
  const ok = player.playbackTruth({ stream, videoWidth: 1280, videoHeight: 720, droppedFrames: 3, totalFrames: 1200, mode: "mse" });
  assert.equal(ok.mismatch, false);
  assert.equal(player.formatTruthLine(ok), "1280×720 · 2.4 Mbps · avc1.4D401F · dropped 3/1200");
  const lying = player.playbackTruth({ stream, videoWidth: 854, videoHeight: 480 });
  assert.equal(lying.mismatch, true);
  assert.ok(player.formatTruthLine(lying).includes("stream claims 720p, picture is 480p"));
  // Vertical video: short side is the label basis, no false alarm.
  const vert = player.playbackTruth({ stream, videoWidth: 720, videoHeight: 1280 });
  assert.equal(vert.mismatch, false);
  assert.equal(player.formatTruthLine(player.playbackTruth({})), "");
});

test("audioDriftAction nudges small drift, seeks only large", () => {
  assert.deepEqual(player.audioDriftAction(0.05), { action: "none", rateFactor: 1 });
  assert.deepEqual(player.audioDriftAction(0.4), { action: "nudge", rateFactor: 0.97 });
  assert.deepEqual(player.audioDriftAction(-0.4), { action: "nudge", rateFactor: 1.03 });
  assert.deepEqual(player.audioDriftAction(1.2), { action: "seek", rateFactor: 1 });
});

test("stallAction never downshifts with healthy buffer ahead", () => {
  const base = { mode: "proxy", currentHeight: 720, lowerHeight: 480, firstFrameSeen: true, stallMs: 9000 };
  assert.equal(player.stallAction({ ...base, bufferedAhead: 6 }), null);
  assert.equal(player.stallAction({ ...base, bufferedAhead: 0.5 }), "downshift");
});
