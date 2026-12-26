// Node tests for yt-chrome.js pure helpers (aspect/speed/SponsorBlock/
// queue/captions) and yt-watch description linkify.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const chrome = await import("./yt-chrome.js");
const watch = await import("./yt-watch.js");

test("aspect cycles Fit/Stretch/Crop/presets and wraps", () => {
  assert.equal(chrome.nextAspect("fit"), "stretch");
  assert.equal(chrome.nextAspect("crop"), "16:9");
  assert.equal(chrome.nextAspect("21:9"), "fit");
  assert.equal(chrome.nextAspect("fit", -1), "21:9");
  assert.equal(chrome.nextAspect("bogus"), "fit");
  assert.equal(chrome.aspectLabel("crop"), "Crop");
});

test("speed steps clamp at the ends", () => {
  assert.equal(chrome.nextSpeed(1, 1), 1.25);
  assert.equal(chrome.nextSpeed(2, 1), 2);
  assert.equal(chrome.nextSpeed(0.5, -1), 0.5);
  assert.equal(chrome.nextSpeed(9, 1), 1);
});

test("sponsor categories and muted filter", () => {
  const segs = [
    { start: 1, end: 2, category: "sponsor" },
    { start: 3, end: 4, category: "intro" },
    { start: 5, end: 6, category: "sponsor" },
  ];
  assert.deepEqual(chrome.sponsorCategories(segs), ["sponsor", "intro"]);
  assert.equal(chrome.segmentEnabled(segs[0], []), true);
  assert.equal(chrome.segmentEnabled(segs[0], ["sponsor"]), false);
  assert.equal(chrome.segmentEnabled(null, []), false);
});

test("queue step next/prev and ends", () => {
  const q = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.equal(chrome.queueStep(q, "b", 1).id, "c");
  assert.equal(chrome.queueStep(q, "b", -1).id, "a");
  assert.equal(chrome.queueStep(q, "c", 1), null);
  assert.equal(chrome.queueStep(q, "a", -1), null);
  assert.equal(chrome.queueStep([], "a", 1), null);
});

test("liftCues normalises every cue to centred dialogue above the bar", () => {
  const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n\n" +
    "00:00:03.000 --> 00:00:04.000 line:10% position:5% align:start size:40% region:fred\nSign\n";
  const out = chrome.liftCues(vtt, 84);
  assert.ok(out.includes("00:00:02.000 line:84%,end position:50% align:center size:84%"));
  // YouTube's bottom-left placement is stripped, not kept.
  assert.ok(out.includes("00:00:04.000 line:84%,end position:50% align:center size:84%"));
  assert.ok(!out.includes("align:start"));
  assert.ok(!out.includes("position:5%"));
  assert.ok(!out.includes("region:"));
  assert.ok(!out.includes("line:10%"));
});

test("liftCues folds payloads past two lines into the second line", () => {
  const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nOne\nTwo\nThree four\n\n" +
    "00:00:05.000 --> 00:00:06.000\nShort\n";
  const out = chrome.liftCues(vtt, 84);
  assert.ok(out.includes("One\nTwo Three four\n"));
  assert.ok(out.includes("Short"));
});

test("cue size is % of player height, measured at player widths", () => {
  // 16:9 players: 640x360, 960x540, 1280x720, fullscreen 1920x1080.
  assert.equal(chrome.cueFontPx("m", 360), 13);
  assert.equal(chrome.cueFontPx("m", 540), 19.4);
  assert.equal(chrome.cueFontPx("m", 720), 25.9);
  assert.equal(chrome.cueFontPx("m", 1080), 38.9);
  assert.equal(chrome.cueFontPx("s", 720), 21.6);
  assert.equal(chrome.cueFontPx("l", 720), 31.7);
  assert.equal(chrome.cueFontPx("xl", 1080), 58.3);
  // Clamps: mini/small stays readable, huge XL bounded.
  assert.equal(chrome.cueFontPx("m", 202), 12);
  assert.equal(chrome.cueFontPx("xl", 2160), 64);
  assert.equal(chrome.cueFontPx("m", 0), 0);
});

test("cue style css carries px size/colour/edge/backdrop/Bengali fallback", () => {
  const css = chrome.cueStyleCss({ size: "l", color: "yellow", edge: "outline", bg: "solid" }, 720);
  assert.ok(css.includes("font-size:31.7px"));
  assert.ok(!css.includes("vh"));
  assert.ok(css.includes("#ffe14d"));
  assert.ok(css.includes("background:#000"));
  assert.ok(css.includes("Noto Sans Bengali"));
  assert.ok(css.includes("border-radius:0.32em")); // background pill
  // Before the first player measure: container-height proportion.
  assert.ok(chrome.cueStyleCss({ size: "m" }).includes("3.6cqh"));
});

test("description linkify: urls, timestamps, in-app links, escaping", () => {
  const html = watch.linkifyDescription(
    "Intro 0:00 then 1:02:03 see https://example.com/x. Video https://youtu.be/abc123XYZ <b>no</b>"
  );
  assert.ok(html.includes('data-seek="0"'));
  assert.ok(html.includes('data-seek="3723"'));
  assert.ok(html.includes('href="https://example.com/x"'));
  assert.ok(html.includes('href="#/watch/abc123XYZ"'));
  assert.ok(html.includes("&lt;b&gt;no&lt;/b&gt;"));
  assert.equal(watch.timestampSeconds("2:30"), 150);
  assert.equal(watch.timestampSeconds("2:99"), null);
});

test("watch header pills and up next head", () => {
  const html = watch.renderWatchHeader({
    id: "v1", title: "T", channelId: "UC1", channelName: "Chan",
    viewCount: 1000, likeCount: 2500, publishedTime: "1 day ago",
    channelThumbnails: [], subscriberCount: "10K subscribers",
  });
  for (const id of ["yt-like", "yt-dislike", "yt-share", "yt-save", "yt-download", "yt-subscribe"]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.ok(html.includes("wp-pill"));
  assert.ok(html.includes("2.5K"));
  const head = watch.renderUpNextHead(true);
  assert.ok(head.includes("Up next"));
  assert.ok(head.includes('aria-checked="true"'));
});

test("related video uses AniFam wp-rec shape", () => {
  const html = watch.renderRelatedVideo({
    id: "r1", title: "Next & One", channelName: "Ch", viewCount: 5000,
    durationSecs: 65, thumbnails: [{ url: "https://i/r1.jpg", width: 360, height: 202 }],
  });
  assert.ok(html.includes("wp-rec"));
  assert.ok(html.includes("wp-rec-thumb"));
  assert.ok(html.includes("1:05"));
});

test("resume: fresh click starts 0, only intent resumes", () => {
  // Feed/search/up-next fresh click on the video playing in mini
  // at 0:14: startAt 0 is authoritative, seek to 0 and play.
  assert.deepEqual(chrome.resolveSessionStart({ startAt: 0 }, 14), { seek: 0, play: true });
  // Continue Watching / history intent (?t=): resume there.
  assert.deepEqual(chrome.resolveSessionStart({ startAt: 90 }, 14), { seek: 90, play: true });
  // Mini expand / back-to-player: keep the live position.
  assert.deepEqual(chrome.resolveSessionStart({ startAt: 14, keepPosition: true }, 14), { seek: null, play: null });
  assert.deepEqual(chrome.resolveSessionStart({ startAt: 0, keepPosition: true }, 14), { seek: null, play: null });
  // PiP return carries position + play state explicitly.
  assert.deepEqual(chrome.resolveSessionStart({ startAt: 33, resumePlay: false }, 14), { seek: 33, play: false });
  // Description YouTube link keeps its ?t= intent; plain stays fresh.
  assert.ok(watch.linkifyDescription("see https://youtu.be/abc123XYZ?t=90").includes('href="#/watch/abc123XYZ?t=90"'));
  assert.ok(watch.linkifyDescription("see https://www.youtube.com/watch?v=abc123XYZ&t=1m30s").includes('href="#/watch/abc123XYZ?t=90"'));
  assert.ok(!chrome.resolveSessionStart({ startAt: Number.NaN }, 14).seek);
});

test("picture click toggles chrome, never pauses (AniFam port)", () => {
  assert.equal(chrome.CLICK_MS, 200);
  assert.equal(chrome.IDLE_MS, 1800);
  // Playing or paused, shown chrome hides, hidden chrome returns.
  assert.equal(chrome.pictureClickAction({ mini: false, chromeHidden: false }), "hide-chrome");
  assert.equal(chrome.pictureClickAction({ mini: false, chromeHidden: true }), "show-chrome");
  assert.equal(chrome.pictureClickAction({}), "hide-chrome");
  // Mini keeps AniFam's mini scope: click is play/pause there.
  assert.equal(chrome.pictureClickAction({ mini: true, chromeHidden: false }), "toggle-play");
  assert.equal(chrome.pictureClickAction({ mini: true, chromeHidden: true }), "toggle-play");
  // Ended: click replays (the one exception to the chrome rule).
  assert.equal(chrome.pictureClickAction({ ended: true }), "replay");
  assert.equal(chrome.pictureClickAction({ ended: true, chromeHidden: true }), "replay");
  assert.equal(chrome.pictureClickAction({ mini: true, ended: true }), "toggle-play");
});

test("countdown keys: Space replays, Enter advances", () => {
  assert.equal(chrome.countdownKeyAction("Space"), "replay");
  assert.equal(chrome.countdownKeyAction("KeyK"), "replay");
  assert.equal(chrome.countdownKeyAction("Enter"), "advance");
  assert.equal(chrome.countdownKeyAction("KeyN"), null);
});
