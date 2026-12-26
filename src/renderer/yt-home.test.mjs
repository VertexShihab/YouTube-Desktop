// Node tests for yt-home.js and yt-search.js pure render functions.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
const home = await import("./yt-home.js");
const search = await import("./yt-search.js");

const video = {
  id: "abc123",
  title: "Test & <Video>",
  channelId: "UC1",
  channelName: "Test Channel",
  thumbnails: [{ url: "https://i/1.jpg", width: 360, height: 202 }, { url: "https://i/2.jpg", width: 720, height: 404 }],
  durationSecs: 125,
  viewCount: 1200,
  publishedTime: "2 days ago",
  description: "",
  isLive: false,
  isShort: false,
};

test("renderVideoCard has link, escaped title, channel, duration and views", () => {
  const html = home.renderVideoCard(video);
  assert.ok(html.includes('href="#/watch/abc123"'));
  assert.ok(html.includes("Test &amp; &lt;Video&gt;"));
  assert.ok(html.includes("Test Channel"));
  assert.ok(html.includes("2:05"));
  assert.ok(html.includes("1,200 views"));
  assert.ok(html.includes("https://i/1.jpg"));
  assert.ok(html.includes("2 days ago"));
});

test("renderVideoCard handles missing fields without throwing", () => {
  const html = home.renderVideoCard({});
  assert.ok(html.includes('href="#/watch/"'));
  assert.ok(!html.includes("undefined"));
  assert.ok(!html.includes("NaN"));
});

test("renderShelf is empty for an empty shelf and lists videos otherwise", () => {
  assert.equal(home.renderShelf({ title: "Empty", videos: [] }), "");
  assert.equal(home.renderShelf(null), "");
  const html = home.renderShelf({ title: "Trending", videos: [video] });
  assert.ok(html.includes("Trending"));
  assert.ok(html.includes("yt-card"));
});

test("renderHomePage has chips, shelves, empty state and load more", () => {
  const html = home.renderHomePage({
    chips: [{ label: "All", params: "" }, { label: "Music", params: "Eg" }],
    shelves: [{ title: "Shelf 1", videos: [video] }],
    continuation: "TOKEN",
  });
  assert.ok(html.includes("yt-chip"));
  assert.ok(html.includes("Music"));
  assert.ok(html.includes("Shelf 1"));
  assert.ok(html.includes('id="yt-home-more"'));
  const empty = home.renderHomePage({ shelves: [], chips: [] });
  assert.ok(empty.includes("No videos to show"));
});

test("renderSearchPage renders channels, videos, playlists, corrections and empty state", () => {
  const html = search.renderSearchPage(
    {
      corrections: ["bangla song"],
      channels: [{ id: "UC9", title: "Chan", handle: "@chan", subscribers: "1K subscribers", thumbnails: [] }],
      videos: [video],
      playlists: [{ id: "PL1", title: "List", videoCount: 5, author: "Me", thumbnails: [] }],
      continuation: "MORE",
    },
    "bangla"
  );
  assert.ok(html.includes("bangla song"));
  assert.ok(html.includes('href="#/channel/UC9"'));
  assert.ok(html.includes('href="#/watch/abc123"'));
  assert.ok(html.includes('href="#/playlist/PL1"'));
  assert.ok(html.includes("5 videos"));
  assert.ok(html.includes('id="yt-search-more"'));
  const empty = search.renderSearchPage({ videos: [], channels: [], playlists: [] }, "zzz");
  assert.ok(empty.includes("No results for “zzz”"));
});

test("renderPlaylistCard and renderChannelCard", () => {
  const p = search.renderPlaylistCard({ id: "PL2", title: "P2", videoCount: 7, author: "A", thumbnails: [] });
  assert.ok(p.includes('href="#/playlist/PL2"'));
  assert.ok(p.includes("7 videos"));
  const c = search.renderChannelCard({ id: "UC2", title: "C2", handle: "@c2", subscribers: "5K", thumbnails: [] });
  assert.ok(c.includes('href="#/channel/UC2"'));
  assert.ok(c.includes("@c2"));
});

test("renderHomePage hero uses first shelf, max 8 slides, chips carry params", () => {
  const videos = Array.from({ length: 12 }, (_, i) => ({ ...video, id: `v${i}`, title: `Video ${i}` }));
  const html = home.renderHomePage({
    chips: [{ label: "All", params: "" }, { label: "Music", params: "CHIP_TOKEN" }],
    shelves: [{ title: "", videos }, { title: "Second", videos: [video] }],
    continuation: null,
  });
  assert.ok(html.includes('id="yt-hero"'));
  assert.ok(html.includes("Featured"));
  assert.ok(html.includes("Watch now"));
  assert.equal((html.match(/data-hero-dot=/g) || []).length, 8);
  assert.ok(html.includes('data-chip-params="CHIP_TOKEN"'));
  assert.ok(html.includes("Recommended"));
  assert.ok(html.includes("Second"));
});

test("heroSlides skips shorts and thumbnail-less, first shelf only", () => {
  const slides = home.heroSlides({
    shelves: [
      { videos: [{ id: "s1", isShort: true, thumbnails: [{ url: "x" }] }, { id: "a", thumbnails: [] }, { id: "b", thumbnails: [{ url: "y" }] }] },
      { videos: [{ id: "c", thumbnails: [{ url: "z" }] }] },
    ],
  });
  assert.deepEqual(slides.map((v) => v.id), ["b"]);
});

test("renderContinueShelf resumes with ?t= and progress", () => {
  const html = home.renderContinueShelf([
    { id: "v9", title: "Half watched", channelName: "Chan", thumb: "https://i/9.jpg", t: 90, durationSecs: 180, progress: 0.5 },
  ]);
  assert.ok(html.includes("Continue watching"));
  assert.ok(html.includes('href="#/watch/v9?t=90"'));
  assert.ok(html.includes("width:50%"));
  assert.equal(home.renderContinueShelf([]), "");
});

test("renderVideoCard shows channel initial disc and LIVE badge", () => {
  const html = home.renderVideoCard({ ...video, isLive: true });
  assert.ok(html.includes("yt-initial"));
  assert.ok(html.includes(">T<"));
  assert.ok(html.includes("LIVE"));
});
