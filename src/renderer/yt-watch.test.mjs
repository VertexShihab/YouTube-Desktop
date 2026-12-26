// Node tests for yt-watch.js and yt-comments.js pure render functions.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const watch = await import("./yt-watch.js");
const comments = await import("./yt-comments.js");

const details = {
  id: "vid1",
  title: "Song <Title>",
  description: "Line 1\nLine 2",
  channelId: "UC1",
  channelName: "Artist",
  channelThumbnails: [{ url: "https://yt3/a.jpg", width: 88, height: 88 }],
  subscriberCount: "1M subscribers",
  viewCount: 1234567,
  likeCount: null,
  publishedTime: "Oct 24, 2009",
  thumbnails: [],
  durationSecs: 213,
  category: "Music",
  keywords: [],
};

test("renderWatchHeader shows title, views, channel, buttons", () => {
  const html = watch.renderWatchHeader(details);
  assert.ok(html.includes("Song &lt;Title&gt;"));
  assert.ok(html.includes("1.2M views"));
  assert.ok(html.includes("Oct 24, 2009"));
  assert.ok(html.includes('href="#/channel/UC1"'));
  assert.ok(html.includes("Artist"));
  assert.ok(html.includes("1M subscribers"));
  assert.ok(html.includes('id="yt-subscribe"'));
  assert.ok(html.includes('id="yt-like"'));
  assert.ok(html.includes('id="yt-dislike"'));
  assert.ok(html.includes('id="yt-download"'));
});

test("renderWatchHeader handles empty details", () => {
  const html = watch.renderWatchHeader({});
  assert.ok(!html.includes("undefined"));
  assert.ok(html.includes('href="#/channel/"'));
});

test("renderWatchDescription escapes and is empty when no description", () => {
  const html = watch.renderWatchDescription(details.description);
  assert.ok(html.includes("yt-description"));
  assert.ok(html.includes("Line 1"));
  assert.equal(watch.renderWatchDescription(""), "");
  assert.equal(watch.renderWatchDescription(null), "");
});

test("cleanDescription drops playlist boilerplate lines only", () => {
  assert.equal(
    watch.cleanDescription("Real line\nPlaylist: https://www.youtube.com/playlist?list=PL1\n\nMore"),
    "Real line\n\nMore");
  assert.equal(watch.cleanDescription("Playlist...\nSong credits"), "Song credits");
  assert.equal(watch.cleanDescription("▶ Full playlist - https://youtu.be/x\nBody"), "Body");
  assert.equal(watch.cleanDescription("Playlist"), "");
  // A creator's own sentence about a playlist is not boilerplate.
  assert.equal(
    watch.cleanDescription("Playlist of my favourites: https://example.com"),
    "Playlist of my favourites: https://example.com");
  assert.equal(watch.cleanDescription("Line 1\n\n\n\nLine 2"), "Line 1\n\nLine 2");
  assert.equal(watch.renderWatchDescription("Playlist: https://youtube.com/playlist?list=PL1"), "");
});

test("renderRelatedVideo", () => {
  const html = watch.renderRelatedVideo({
    id: "r1",
    title: "Related & One",
    channelName: "Ch",
    viewCount: 5000,
    durationSecs: 65,
    thumbnails: [{ url: "https://i/r1.jpg", width: 360, height: 202 }],
  });
  assert.ok(html.includes('href="#/watch/r1"'));
  assert.ok(html.includes("Related &amp; One"));
  assert.ok(html.includes("1:05"));
  assert.ok(html.includes("5K views"));
  assert.ok(html.includes("https://i/r1.jpg"));
});

test("qualityOptions lists dash_pair heights best first without duplicates", () => {
  const streams = [
    { kind: "dash_pair", height: 720, label: "720p" },
    { kind: "dash_pair", height: 1080, label: "1080p" },
    { kind: "dash_pair", height: 720, label: "720p" },
    { kind: "dash_pair", height: 480, label: "480p" },
    { kind: "hls", height: 0, label: "HLS" },
  ];
  assert.deepEqual(watch.qualityOptions(streams), [
    { value: 1080, label: "1080p" },
    { value: 720, label: "720p" },
    { value: 480, label: "480p" },
  ]);
  assert.deepEqual(watch.qualityOptions([{ kind: "progressive", height: 360, label: "360p" }]), [{ value: 360, label: "360p" }]);
  assert.deepEqual(watch.qualityOptions([]), []);
});

test("renderComment shows author, text, likes, replies button; escapes text", () => {
  const html = comments.renderComment({
    id: "c1",
    author: "@one",
    authorThumbnails: [{ url: "https://yt3/one.jpg", width: 88, height: 88 }],
    text: "Hello <script>alert(1)</script>",
    likeCount: "112K",
    publishedTime: "7 years ago",
    isPinned: false,
    isOwner: true,
    repliesContinuation: "RT",
    replyCount: 798,
    replies: [],
  });
  assert.ok(html.includes("Hello &lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.ok(html.includes("@one"));
  assert.ok(html.includes("112K")); assert.ok(!html.includes("112K likes")); // count once, in the like button
  assert.ok(html.includes("Owner"));
  assert.ok(html.includes("View 798 replies"));
  assert.ok(html.includes('data-replies-token="RT"'));
});

test("renderCommentsPage has count, comments and load more", () => {
  const html = comments.renderCommentsPage({
    commentCount: "1,234 Comments",
    comments: [{ id: "c1", author: "a", text: "t" }],
    continuation: "NEXT",
  });
  assert.ok(html.includes("1,234 Comments"));
  assert.ok(html.includes('id="yt-comments-more"'));
  assert.ok(html.includes('data-token="NEXT"'));
  const empty = comments.renderCommentsPage({ comments: [], continuation: null });
  assert.ok(!empty.includes("yt-comments-more"));
});

test("nextPrefetchId picks the queue item after the current video", () => {
  const queue = [{ id: "prev" }, { id: "cur" }, { id: "next" }, { id: "later" }];
  assert.equal(watch.nextPrefetchId(queue, "cur"), "next");
  assert.equal(watch.nextPrefetchId(queue, "later"), null);
  assert.equal(watch.nextPrefetchId([], "cur"), null);
  assert.equal(watch.nextPrefetchId(null, "cur"), null);
});

test("prefetchNextVideo guards the bridge, dedupes, and swallows errors", async () => {
  const calls = [];
  const api = { prefetchWatch: (...args) => { calls.push(args); return Promise.resolve(); } };
  const seen = new Set();
  assert.equal(watch.prefetchNextVideo(api, "next1", { maxHeight: 1080, sponsorBlock: true, seen }), true);
  assert.deepEqual(calls, [["next1", 1080, true]]);
  // Once per id.
  assert.equal(watch.prefetchNextVideo(api, "next1", { maxHeight: 1080, sponsorBlock: true, seen }), false);
  assert.equal(calls.length, 1);
  // Bridge without the contract method: quiet no-op.
  assert.equal(watch.prefetchNextVideo({}, "next2", { seen: new Set() }), false);
  assert.equal(watch.prefetchNextVideo(null, "next2", {}), false);
  assert.equal(watch.prefetchNextVideo(api, "", { seen: new Set() }), false);
  // Sync throw and async rejection never escape.
  const throwing = { prefetchWatch: () => { throw new Error("boom"); } };
  assert.equal(watch.prefetchNextVideo(throwing, "next3", { seen: new Set() }), false);
  const rejecting = { prefetchWatch: () => Promise.reject(new Error("boom")) };
  assert.equal(watch.prefetchNextVideo(rejecting, "next4", { seen: new Set() }), true);
  await new Promise((r) => setTimeout(r, 0));
});

test("effectiveQueue folds canonical queue state into the session queue", () => {
  const q = {
    items: [{ id: "a" }, { id: "cur" }, { id: "b" }],
    currentId: "cur", currentIndex: 1, repeat: "off", shuffle: false,
  };
  // Queued current: only items after it, then related (deduped).
  assert.deepEqual(
    watch.effectiveQueue({ id: "cur" }, q, [{ id: "r1" }, { id: "b" }]).map((v) => v.id),
    ["cur", "b", "r1"]);
  // Unqueued current: whole queue plays before related.
  assert.deepEqual(
    watch.effectiveQueue({ id: "other" }, q, [{ id: "r1" }]).map((v) => v.id),
    ["other", "a", "cur", "b", "r1"]);
  // Repeat-all appends the queue again (minus current).
  assert.deepEqual(
    watch.effectiveQueue({ id: "cur" }, { ...q, repeat: "all" }, []).map((v) => v.id),
    ["cur", "b", "a", "b"]);
  assert.deepEqual(watch.effectiveQueue({ id: "cur" }, null, []).map((v) => v.id), ["cur"]);
});

test("canonical youtubeQueue from yt-state is consumed, not redefined", () => {
  const q = watch.youtubeQueue;
  q.clear();
  q.setRepeat("off");
  q.setShuffle(false);
  const seen = [];
  const off = q.subscribe((s) => seen.push(s.items.map((v) => v.id)));
  q.add({ id: "q1", title: "One", channelName: "Ch", thumb: "t.jpg", durationSecs: 60 });
  q.playNext({ id: "q0", title: "Zero" });
  assert.deepEqual(q.list().map((v) => v.id), ["q0", "q1"]);
  assert.equal(q.getState().items[1].thumb, "t.jpg");
  assert.equal(q.cycleRepeat(), "all");
  assert.equal(q.cycleRepeat(), "one");
  assert.equal(q.cycleRepeat(), "off");
  q.move(0, 1);
  assert.deepEqual(q.list().map((v) => v.id), ["q1", "q0"]);
  q.remove("q1");
  assert.deepEqual(q.list().map((v) => v.id), ["q0"]);
  assert.ok(seen.length >= 5);
  off();
  q.clear();
  assert.deepEqual(q.list(), []);
});

test("incognitoNow reads the sessionStorage flag", () => {
  globalThis.sessionStorage = { getItem: (k) => (k === "yt.incognito" ? "on" : null) };
  assert.equal(watch.incognitoNow(), true);
  globalThis.sessionStorage = { getItem: () => "off" };
  assert.equal(watch.incognitoNow(), false);
  delete globalThis.sessionStorage;
});

test("renderQueuePanel shows rows, toggles; empty queue renders nothing", () => {
  assert.equal(watch.renderQueuePanel({ items: [], repeat: "off", shuffle: false }), "");
  const html = watch.renderQueuePanel({
    items: [{ id: "a", title: "Song <A>", channelName: "Ch", thumb: "t.jpg" }, { id: "b", title: "B" }],
    currentId: "a", currentIndex: 0, repeat: "one", shuffle: true,
  });
  assert.ok(html.includes("Queue"));
  assert.ok(html.includes("Song &lt;A&gt;"));
  assert.ok(html.includes("Repeat one"));
  assert.ok(html.includes('id="yt-queue-shuffle"'));
  assert.ok(html.includes("yt-queue-toggle on"));
  assert.ok(html.includes('data-queue-remove'));
  assert.ok(html.includes("yt-queue-row on"));
  assert.ok(html.includes("Now playing"));
});

test("normalizePlaylists: Watch later first, contains state, library shape", () => {
  const lists = watch.normalizePlaylists({
    playlists: [
      { id: "PL1", title: "Favourites", videoCount: 12, containsVideo: true },
      { id: "WL", title: "Watch later" },
      { id: "PL2", name: "Later", videos: [{ id: "vid1" }, { id: "x" }] },
    ],
  }, "vid1");
  assert.deepEqual(lists.map((p) => p.id), ["WL", "PL1", "PL2"]);
  assert.equal(lists[1].contains, true);
  assert.equal(lists[2].contains, true); // video inside its list
  assert.equal(lists[2].videoCount, 2);
  const fallback = watch.normalizePlaylists(null, "vid1");
  assert.deepEqual(fallback.map((p) => p.id), ["WL"]);
  const html = watch.renderSavePicker(lists, { note: "note text" });
  assert.ok(html.includes("Save to playlist"));
  assert.ok(html.includes("Favourites"));
  assert.ok(html.includes("yt-save-row on"));
  assert.ok(html.includes("New playlist name"));
  assert.ok(html.includes("note text"));
});

test("renderChapterList marks the active chapter", () => {
  const html = watch.renderChapterList([
    { title: "Intro", start: 0, end: 60 },
    { title: "Main <Part>", start: 60, end: 600 },
  ], 60);
  assert.ok(html.includes("Chapters"));
  assert.ok(html.includes("0:00"));
  assert.ok(html.includes("1:00"));
  assert.ok(html.includes("Main &lt;Part&gt;"));
  assert.ok(html.includes("yt-chapter-row on"));
  assert.equal(watch.renderChapterList([]), "");
});

test("comment composer/sort/like payload shapes", () => {
  const composer = comments.renderComposer({ name: "Shihab", handle: "@shihab", photo: "https://i/p.jpg" });
  assert.ok(composer.includes("Add a comment"));
  assert.ok(composer.includes("yt-comment-post"));
  assert.ok(composer.includes("https://i/p.jpg"));
  const sort = comments.renderSortToggle("newest");
  assert.ok(sort.includes('data-sort="top"'));
  assert.ok(sort.includes('data-sort="newest"'));
  assert.ok(sort.includes("cmt-sort yt-comment-sort on"));
  assert.deepEqual(comments.commentLikePayload("c1", "v1", false),
    { kind: "likeComment", commentId: "c1", videoId: "v1" });
  assert.deepEqual(comments.commentLikePayload("c1", "v1", true),
    { kind: "unlikeComment", commentId: "c1", videoId: "v1" });
  // Sort plan: token wins; arity-2 comments() can sort; else honest no.
  assert.deepEqual(comments.sortPlan({}, { newest: "NT" }, "newest", "TT"),
    { ok: true, continuation: "NT", passSort: false });
  assert.deepEqual(comments.sortPlan({ comments: (a, b) => {} }, {}, "newest", "TT"),
    { ok: true, continuation: "TT", passSort: true });
  assert.equal(comments.sortPlan({ comments: (a) => {} }, {}, "newest", "TT").ok, false);
  assert.equal(comments.sortPlan({ comments: (a) => {} }, {}, "top", "TT").ok, true);
});

/* ---- loading shell: instant paint, never stuck skeleton ---- */

test("loading shell paints poster, spinner, title, channel; skeleton only in Up next", () => {
  const meta = {
    id: "vid1", title: "Song <Title>", channelId: "UC1", channelName: "Artist",
    channelThumbnails: [{ url: "https://yt3/a.jpg", width: 88, height: 88 }],
    thumbnails: [{ url: "https://i.ytimg.com/vi/vid1/maxres.jpg", width: 1280, height: 720 }],
    viewCount: 1234567, publishedTime: "Oct 24, 2009",
  };
  const html = watch.renderWatchLoadingShell({ videoId: "vid1", meta, autoplay: true });
  assert.ok(html.includes("yt-watch-load-poster"));
  assert.ok(html.includes("maxres.jpg"));
  assert.ok(html.includes("yt-watch-spinner"));
  assert.ok(!html.includes("Loading video…")); // single stage: no stage text
  assert.ok(html.includes('<h1 class="wp-title">Song &lt;Title&gt;</h1>'));
  assert.ok(html.includes("Artist"));
  assert.ok(html.includes('href="#/channel/UC1"'));
  assert.ok(html.includes("Up next"));
  // Skeleton rows live in the side column, after the Up next head.
  assert.ok(html.indexOf("yt-upnext-skeleton") > html.indexOf("Up next"));
  assert.ok(!html.includes("sk-watch-thumb"));
  // No dead action pills during load.
  assert.ok(!html.includes('id="yt-like"'));
});

test("loading shell without metadata still paints poster fallback + spinner", () => {
  const html = watch.renderWatchLoadingShell({ videoId: "dQw4w9WgXcQ", meta: { id: "dQw4w9WgXcQ" } });
  assert.ok(html.includes("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"));
  assert.ok(html.includes("yt-watch-spinner"));
  assert.ok(!html.includes("undefined"));
});

test("attach-phase overlay is poster only: chrome spinner is the one indicator", () => {
  const html = watch.renderWatchLoadOverlay({ thumbnails: [] }, "vid1", null);
  assert.ok(html.includes("yt-watch-load-poster"));
  assert.ok(!html.includes("yt-watch-spinner"));
  assert.ok(!html.includes("yt-watch-stage"));
  assert.ok(!html.includes("Loading video…"));
  // The shell phase (no chrome yet): poster + spinner, no text.
  const shell = watch.renderWatchLoadOverlay({ thumbnails: [] }, "vid1");
  assert.ok(!shell.includes("Loading video…"));
  assert.ok(shell.includes("yt-watch-spinner"));
});

test("error shell shows message + Retry, no skeleton anywhere", () => {
  const html = watch.renderWatchErrorShell({
    videoId: "vid1",
    meta: { id: "vid1", title: "Song", channelName: "Artist" },
    message: "Loading this video timed out after 45s.",
  });
  assert.ok(html.includes("Couldn't load this video"));
  assert.ok(html.includes("timed out after 45s"));
  assert.ok(html.includes('id="yt-watch-retry"'));
  assert.ok(html.includes(">Retry</button>"));
  assert.ok(html.includes("Song"));
  assert.ok(!html.includes("yt-upnext-skeleton"));
  assert.ok(!html.includes("sk-line"));
  assert.ok(!html.includes("yt-watch-spinner"));
});

test("pickWatchMeta merges by priority and ignores other videos/empties", () => {
  const meta = watch.pickWatchMeta("vid1", [
    { id: "other", title: "Wrong" },
    { id: "vid1", title: "Card title", thumbnails: [] },
    { id: "vid1", title: "Queue title", channelName: "Artist", thumb: "t.jpg" },
    null,
  ]);
  assert.equal(meta.title, "Card title");
  assert.equal(meta.channelName, "Artist");
  assert.equal(meta.thumb, "t.jpg");
  assert.equal(watch.posterForMeta(meta, "vid1"), "t.jpg");
  assert.equal(watch.posterForMeta({}, "vid1"), "https://i.ytimg.com/vi/vid1/hqdefault.jpg");
  assert.equal(watch.posterForMeta({}, "bad id!"), "");
});

test("watchLoadStage escalates so a slow load never looks frozen", () => {
  assert.equal(watch.watchLoadStage(0), "Loading video…");
  assert.match(watch.watchLoadStage(6000), /Still loading/);
  assert.match(watch.watchLoadStage(18000), /Taking longer/);
  assert.ok(watch.WATCH_LOAD_TIMEOUT_MS >= 30000);
});

test("fix3 watch loading: single stage, poster + spinner, no stage text", () => {
  const html = watch.renderWatchLoadOverlay({ title: "T" }, "abc123XYZ_-", "Loading video…");
  assert.ok(html.includes("yt-watch-spinner"));
  assert.ok(!html.includes("Loading video…"));
  assert.ok(!html.includes("yt-watch-stage"));
  const shell = watch.renderWatchLoadingShell({ videoId: "abc123XYZ_-", meta: { title: "T" } });
  assert.ok(!shell.includes("Loading video…"));
});

test("fix3 description: Another Channel junk stripped, real lines kept", () => {
  assert.equal(
    watch.cleanDescription("Another Channel\n\nReal description"),
    "Real description");
  assert.equal(
    watch.cleanDescription("Check out my other channel: https://youtube.com/@x\nBody"),
    "Body");
  assert.equal(
    watch.cleanDescription("Another channel I love is Foo, watch it"),
    "Another channel I love is Foo, watch it");
});

test("fix3 related live: LIVE only; chapters empty renders nothing", () => {
  const html = watch.renderRelatedVideo({
    id: "live1234567", title: "Stream", channelName: "C",
    durationSecs: 485, isLive: true, thumbnails: [],
  });
  assert.ok(html.includes(">LIVE</span>"));
  assert.ok(!html.includes("8:05"));
  assert.equal(watch.renderChapterList([]), "");
  assert.equal(watch.renderChapterList(null), "");
});

test("fix4 watch overlay: fades only on first frame, timeout as backstop", async () => {
  const classes = new Set();
  let removed = false;
  const overlay = {
    classList: { add: (c) => classes.add(c) },
    remove: () => { removed = true; },
  };
  const listeners = {};
  const video = {
    readyState: 0, paused: true,
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    removeEventListener: (ev) => { delete listeners[ev]; },
  };
  watch.fadeWatchOverlayOnFirstFrame(overlay, video, { timeoutMs: 60000 });
  assert.equal(classes.has("yt-watch-load-out"), false, "poster holds before first frame");
  video.readyState = 3; video.paused = false;
  listeners.playing();
  assert.equal(classes.has("yt-watch-load-out"), true, "crossfade on playing");
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(removed, true);
});

/* ---- fix5: single-paint watch, no black stage ---- */

test("fix5 shell reserves actions/description/comments geometry", () => {
  const meta = {
    id: "vid1", title: "Song", channelId: "UC1", channelName: "Artist",
    thumbnails: [{ url: "https://i/card.jpg", width: 480, height: 270 }],
    viewCount: 100, publishedTime: "1 day ago",
  };
  const html = watch.renderWatchLoadingShell({ videoId: "vid1", meta, autoplay: true });
  // Reserved, invisible, non-interactive pill geometry.
  assert.ok(html.includes("yt-reserve"));
  assert.ok(!html.includes('id="yt-like"'), "no dead action buttons during load");
  assert.ok(!html.includes('id="yt-subscribe"'));
  // Description + comments hosts exist from the first paint.
  assert.ok(html.includes('id="yt-description-host"'));
  assert.ok(html.includes("yt-description-reserve"));
  assert.ok(html.includes('id="yt-comments-root"'));
  assert.ok(html.includes('id="yt-upnext-host"'));
  // Poster is exempt from paintPage's img-fade pass.
  assert.ok(html.includes("yt-watch-load-poster img-fade loaded"));
  // Meta line node exists even before details (no insert-shift).
  assert.ok(html.includes('<div class="wp-meta">100 views · 1 day ago</div>'));
  // Unknown title/channel still reserves the full header geometry.
  const bare = watch.renderWatchLoadingShell({ videoId: "vid1", meta: { id: "vid1" } });
  assert.ok(bare.includes("yt-title-reserve"));
  assert.ok(bare.includes("yt-watch-channel-row"));
  assert.ok(bare.includes("yt-reserve"));
  // Error shell: no reserve/skeleton left behind.
  const err = watch.renderWatchErrorShell({ videoId: "vid1", meta: { id: "vid1" }, message: "x" });
  assert.ok(!err.includes("yt-reserve"));
  assert.ok(!err.includes("sk-line"));
});

test("fix5 related thumbs: first rows eager, later rows lazy", () => {
  const v = { id: "r1", title: "R", thumbnails: [{ url: "https://i/r.jpg", width: 360 }] };
  assert.ok(watch.renderRelatedVideo(v, 0).includes('loading="eager"'));
  assert.ok(watch.renderRelatedVideo(v, 5).includes('loading="eager"'));
  assert.ok(watch.renderRelatedVideo(v, 6).includes('loading="lazy"'));
  assert.ok(watch.renderRelatedVideo(v).includes('loading="lazy"'));
});

test("fix5 poster upgrade swaps only after decode, never blanks", async () => {
  const img = {
    src: "card.jpg",
    getAttribute(name) { return name === "src" ? this.src : null; },
  };
  const overlay = {
    isConnected: true,
    classList: { contains: () => false },
    querySelector: () => img,
  };
  let resolveDecode;
  const probe = { src: "", decode: () => new Promise((r) => { resolveDecode = r; }) };
  const pending = watch.upgradePosterWhenDecoded(overlay, "max.jpg", { createImage: () => probe });
  assert.equal(probe.src, "max.jpg");
  assert.equal(img.src, "card.jpg", "visible poster untouched while decoding");
  resolveDecode();
  assert.equal(await pending, true);
  assert.equal(img.src, "max.jpg");
  // Same URL: no-op. Failed decode: shell poster stays.
  assert.equal(await watch.upgradePosterWhenDecoded(overlay, "max.jpg", { createImage: () => probe }), false);
  const failing = { src: "", decode: () => Promise.reject(new Error("no")) };
  assert.equal(await watch.upgradePosterWhenDecoded(overlay, "other.jpg", { createImage: () => failing }), false);
  assert.equal(img.src, "max.jpg");
  // Fading overlay is never touched.
  const fading = { ...overlay, classList: { contains: () => true } };
  const ok = { src: "", decode: () => Promise.resolve() };
  assert.equal(await watch.upgradePosterWhenDecoded(fading, "late.jpg", { createImage: () => ok }), false);
  assert.equal(img.src, "max.jpg");
});

test("fix5 overlay fade waits for a presented frame, not canplay", async () => {
  const classes = new Set();
  const overlay = {
    classList: { add: (c) => classes.add(c) },
    remove: () => {},
    parentElement: null,
  };
  const listeners = {};
  let rvfcCb = null;
  const video = {
    readyState: 0, paused: true, // play() still pending at canplay
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    removeEventListener: (ev) => { delete listeners[ev]; },
    requestVideoFrameCallback: (cb) => { rvfcCb = cb; },
  };
  watch.fadeWatchOverlayOnFirstFrame(overlay, video, { timeoutMs: 60000, fallbackMs: 60000 });
  video.readyState = 3;
  listeners.canplay();
  assert.equal(classes.has("yt-watch-load-out"), false,
    "canplay while paused must not fade to a black element");
  assert.ok(rvfcCb, "rVFC armed");
  rvfcCb(); // frame presented
  assert.equal(classes.has("yt-watch-load-out"), true);
});

test("fix5 overlay fade fallback fires if rVFC never presents", async () => {
  const classes = new Set();
  const overlay = {
    classList: { add: (c) => classes.add(c) },
    remove: () => {},
    parentElement: null,
  };
  const listeners = {};
  const video = {
    readyState: 3, paused: true,
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    removeEventListener: (ev) => { delete listeners[ev]; },
    requestVideoFrameCallback: () => {},
  };
  watch.fadeWatchOverlayOnFirstFrame(overlay, video, { timeoutMs: 60000, fallbackMs: 30 });
  assert.equal(classes.has("yt-watch-load-out"), false);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(classes.has("yt-watch-load-out"), true);
});

test("renderWatchActions shows like count and toggle states", () => {
  const html = watch.renderWatchActions({
    id: "v1", channelId: "UC1", likeCount: 17123456,
    isLiked: true, isDisliked: false, isSubscribed: true,
  });
  assert.ok(html.includes(">Like<")); // label stays
  assert.ok(html.includes('class="yt-like-count">17.1M<')); // compact count beside it
  assert.ok(html.includes('data-like-count="17123456"'));
  assert.ok(html.includes('id="yt-like"'));
  assert.ok(/id="yt-like"[^>]*aria-pressed="true"/.test(html) || /class="wp-pill on" id="yt-like"/.test(html));
  assert.ok(html.includes("Subscribed"));
  const bare = watch.renderWatchActions({ id: "v2", channelId: "UC2", likeCount: null });
  assert.ok(bare.includes(">Like<"));
  assert.ok(bare.includes('class="yt-like-count" hidden></span>')); // unknown: no invented number
  const zero = watch.renderWatchActions({ id: "v3", channelId: "UC3", likeCount: 0 });
  assert.ok(zero.includes('class="yt-like-count">0<')); // known zero still shows
  assert.ok(bare.includes(">Dislike<")); // YouTube serves no dislike count
  assert.ok(bare.includes(">Subscribe<"));
});

test("wireActions like toggle ticks the count +/- and keeps unknown unknown", async () => {
  globalThis.document = {
    createElement: () => ({
      className: "", style: { setProperty() {} }, appendChild() {}, remove() {},
      setAttribute() {},
    }),
  };
  const fakeBtn = () => {
    const classes = new Set();
    const countEl = { hidden: false, textContent: "" };
    const labelEl = { textContent: "Like" };
    const btn = {
      dataset: {}, offsetWidth: 10, listeners: {}, attrs: {},
      classList: {
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        contains: (c) => classes.has(c),
        add: (c) => classes.add(c), remove: (c) => classes.delete(c),
      },
      setAttribute(k, v) { btn.attrs[k] = v; },
      querySelector: (sel) => (sel === ".yt-like-count" ? countEl : labelEl),
      addEventListener(ev, fn) { btn.listeners[ev] = fn; },
      appendChild() {},
    };
    btn.countEl = countEl;
    return btn;
  };
  const run = async (details) => {
    const like = fakeBtn(), dislike = fakeBtn();
    const root = { querySelector: (sel) => (sel === "#yt-like" ? like : sel === "#yt-dislike" ? dislike : null) };
    const actions = [];
    watch.wireActions(root, {
      api: { action: async (a) => { actions.push(a.kind); } },
      details, videoId: "v1", streams: [],
    });
    return { like, dislike, actions };
  };

  const known = await run({ likeCount: 999, isLiked: false, isDisliked: false });
  await known.like.listeners.click();
  assert.equal(known.like.countEl.textContent, "1K"); // 999 + 1, compact
  assert.equal(known.like.dataset.likeCount, "1000");
  assert.ok(known.like.classList.contains("on"));
  assert.equal(known.like.attrs["aria-pressed"], "true");
  await known.dislike.listeners.click(); // switching to dislike un-likes: -1
  assert.equal(known.like.countEl.textContent, "999");
  assert.ok(!known.like.classList.contains("on"));
  assert.ok(known.dislike.classList.contains("on"));
  assert.deepEqual(known.actions, ["like", "dislike"]);

  const unknown = await run({ likeCount: null, isLiked: false, isDisliked: false });
  await unknown.like.listeners.click();
  assert.equal(unknown.like.countEl.hidden, true); // never invents "1"
  assert.equal(unknown.like.countEl.textContent, "");
  assert.ok(unknown.like.classList.contains("on"));
});

test("audit-watch play intent: paused fresh mount replays, cancel stops it", async () => {
  const listeners = {};
  let plays = 0;
  const video = {
    readyState: 3, paused: true, ended: false,
    play: () => { plays++; video.paused = false; return Promise.resolve(); },
    addEventListener: (ev, fn) => { listeners[ev] = fn; },
    removeEventListener: (ev) => { delete listeners[ev]; },
  };
  const cancel = watch.armWatchPlayIntent(video, { windowMs: 60000 });
  assert.equal(plays, 1, "paused with data ready plays at once");
  video.paused = true;
  listeners.pause();
  await new Promise((r) => setTimeout(r, 320));
  assert.equal(plays, 2, "an early stray pause is retried");
  cancel();
  video.paused = true;
  assert.equal(listeners.pause, undefined, "cancel removes the watchdog");
});
