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
  assert.ok(html.includes("1,234,567 views"));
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
  assert.ok(html.includes("5,000 views"));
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
