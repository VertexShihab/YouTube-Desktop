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
