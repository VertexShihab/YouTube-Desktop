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
  assert.ok(html.includes("1.2K views"));
  assert.ok(html.includes("https://i/2.jpg")); // widest thumb up to 720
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

test("renderHomePage has chips, shelves, empty state and scroll sentinel", () => {
  const html = home.renderHomePage({
    chips: [{ label: "All", params: "" }, { label: "Music", params: "Eg" }],
    shelves: [{ title: "Shelf 1", videos: [video] }],
    continuation: "TOKEN",
  });
  assert.ok(html.includes("yt-chip"));
  assert.ok(html.includes("Music"));
  assert.ok(html.includes("Shelf 1"));
  assert.ok(html.includes('id="yt-home-sentinel"')); // infinite scroll, no Load more button
  assert.ok(!html.includes("Load more"));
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
  assert.ok(html.includes("Second"));
  assert.ok(html.includes("yt-feed-grid"));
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

test("chips: All is selected by default, Custom feed gets a plus", () => {
  const chips = [
    { label: "Custom feed", params: "CF" },
    { label: "All", params: "ALL" },
    { label: "Gaming", params: "G" },
  ];
  assert.equal(home.defaultChipIndex(chips), 1);
  const html = home.renderChips(chips);
  assert.ok(html.includes('yt-chip active" role="tab" aria-selected="true" data-chip-index="1"'));
  assert.ok(html.includes("yt-chip-plus"));
  assert.ok(html.includes('id="yt-chips-next"'));
});

test("shorts shelf renders portrait cards with views, one row capped at 7", () => {
  const shorts = Array.from({ length: 18 }, (_, i) => ({
    id: `s${i}`, title: `Short ${i}`, isShort: true, viewCount: 2500000,
    thumbnails: [{ url: "https://i/s.jpg", width: 360, height: 640 }],
  }));
  const html = home.renderShelf({ title: "Shorts", kind: "shorts", videos: shorts });
  assert.ok(html.includes("yt-shorts-grid"));
  assert.ok(html.includes("yt-shorts-mark"));
  assert.equal((html.match(/yt-short-card/g) || []).length, 7);
  assert.equal(home.SHORTS_ROW_MAX, 7);
  assert.ok(html.includes("2.5M views"));
});

test("mergeContinue: local newest first, history after, finished excluded", () => {
  const history = [
    { id: "a", title: "A", durationSecs: 600, resumeProgress: 0.5 },
    { id: "b", title: "B", durationSecs: 600, resumeProgress: 0.99 },
    { id: "c", title: "C", durationSecs: 600, resumeProgress: 0.25 },
  ];
  const local = [
    { id: "a", title: "A", t: 120, durationSecs: 600, progress: 0.2 },
    { id: "d", title: "D", t: 60, durationSecs: 300, progress: 0.2, thumb: "https://i/d.jpg" },
  ];
  const merged = home.mergeContinue(history, local);
  // Local (just watched in-app) first in recency order, then
  // history-only; finished b (99%) excluded.
  assert.deepEqual(merged.map((e) => e.video.id), ["a", "d", "c"]);
  assert.equal(merged[0].t, 120); // local position wins over account progress
  assert.equal(merged[2].t, 150); // 25% of 600 from account history
  const html = home.renderContinueShelf(merged);
  assert.ok(html.includes("Continue watching"));
  assert.ok(html.includes('href="#/watch/c?t=150"'));
});

test("heroThumbPlan orders rungs by real width, backend interleaved", () => {
  const plan = home.heroThumbPlan({ id: "abc123XYZ_-", thumbnails: [{ url: "https://i/small.jpg", width: 360, height: 202 }] });
  // hq720 (720x404, true 16:9) outranks sddefault (640x480
  // letterboxed); hqdefault then mqdefault close the chain, and
  // the 360 backend variant slots in ahead of mqdefault.
  assert.deepEqual(plan.map((p) => p.source), ["maxresdefault", "hq720", "sddefault", "hqdefault", "backend", "mqdefault"]);
  assert.deepEqual(plan.map((p) => p.width), [1280, 720, 640, 480, 360, 320]);
  assert.equal(home.heroThumbCandidates({ id: "abc123XYZ_-", thumbnails: [] })[0],
    "https://i.ytimg.com/vi/abc123XYZ_-/maxresdefault.jpg");
  // A backend variant wider than maxres leads; only the widest
  // backend variant is probed, and a rung repeated with sqp
  // params is not probed twice.
  const wide = home.heroThumbPlan({
    id: "abc123XYZ_-",
    thumbnails: [
      { url: "https://i.ytimg.com/vi/abc123XYZ_-/maxresdefault.jpg?sqp=x", width: 1280, height: 720 },
      { url: "https://i/1080.jpg", width: 1920, height: 1080 },
    ],
  });
  assert.equal(wide[0].url, "https://i/1080.jpg");
  assert.equal(wide.filter((p) => p.url.includes("maxresdefault")).length, 1);
  // No usable id: backend only. Prefixed shorts ids normalise.
  assert.deepEqual(home.heroThumbPlan({ thumbnails: [{ url: "https://i/a.jpg", width: 720, height: 404 }] }).map((p) => p.source), ["backend"]);
  assert.ok(home.heroThumbCandidates({ id: "shortsshelfitemabc123XYZ_-", thumbnails: [] })[0].includes("/vi/abc123XYZ_-/"));
});

test("resolveHeroThumb rejects 120px placeholders and stops early", async () => {
  const plan = home.heroThumbPlan({ id: "abc123XYZ_-", thumbnails: [{ url: "https://i/small.jpg", width: 360, height: 202 }] });
  const probed = [];
  const sizes = {
    maxresdefault: { width: 120, height: 90 }, // missing-rung placeholder
    hq720: { width: 720, height: 404 },
  };
  const best = await home.resolveHeroThumb(plan, async (e) => { probed.push(e.source); return sizes[e.source] || null; });
  assert.equal(best.source, "hq720");
  assert.equal(best.width, 720);
  assert.deepEqual(probed, ["maxresdefault", "hq720"], "sd and below cannot beat 720, never probed");
  // Maxres hit: one probe total.
  const one = [];
  const hit = await home.resolveHeroThumb(plan, async (e) => { one.push(e.source); return { width: 1280, height: 720 }; });
  assert.equal(hit.source, "maxresdefault");
  assert.deepEqual(one, ["maxresdefault"]);
});

test("resolveHeroThumb prefers widest natural over rung order", async () => {
  const plan = home.heroThumbPlan({ id: "abc123XYZ_-", thumbnails: [] });
  // Downgraded maxres (640) must not stop the walk: hq720's real
  // 720 wins. Errors are skipped; all-placeholder resolves null
  // so the caller keeps the quick thumb instead of painting 120px.
  const sizes = {
    maxresdefault: { width: 640, height: 360 },
    hq720: { width: 720, height: 404 },
  };
  const best = await home.resolveHeroThumb(plan, async (e) => sizes[e.source] || null);
  assert.equal(best.source, "hq720");
  assert.equal(await home.resolveHeroThumb(plan, async () => ({ width: 120, height: 90 })), null);
  assert.equal(await home.resolveHeroThumb(plan, async () => { throw new Error("net"); }), null);
  // Tie on width: true 16:9 beats letterboxed 4:3.
  const tie = home.pickHeroThumb([
    { url: "sd", width: 640, height: 480 },
    { url: "backend", width: 640, height: 360 },
  ]);
  assert.equal(tie.url, "backend");
});

test("heroThumbCrop frames 16:9, letterboxed 4:3 and portrait apart", () => {
  const y = (c) => Number(c.backgroundPosition.match(/(\d+)%$/)[1]);
  const wide = home.heroThumbCrop(1280, 720);
  assert.equal(wide.backgroundSize, "cover"); // never stretched
  assert.equal(wide.letterboxed, false);
  assert.ok(y(wide) >= 20 && y(wide) <= 26, `16:9 near AniFam 25%, got ${wide.backgroundPosition}`);
  const sd = home.heroThumbCrop(640, 480);
  assert.equal(sd.letterboxed, true);
  assert.ok(y(sd) > y(wide) + 5, `letterboxed slice sits lower, got ${sd.backgroundPosition}`);
  assert.equal(home.heroThumbCrop(480, 360).letterboxed, true);
  assert.ok(y(home.heroThumbCrop(405, 720)) < y(wide), "portrait focal line is higher");
  assert.equal(home.heroThumbCrop(0, 0).backgroundPosition, "50% 25%");
  // Narrow hero (little vertical crop): position stays in range.
  const narrow = home.heroThumbCrop(1280, 720, 2.0);
  assert.ok(y(narrow) >= 12 && y(narrow) <= 45);
});

test("renderVideoCard uses real channel avatar and resume progress", () => {
  const html = home.renderVideoCard({
    ...video,
    channelThumbnails: [{ url: "https://yt3/ava.jpg", width: 88, height: 88 }],
    resumeProgress: 0.4,
  });
  assert.ok(html.includes("yt-chan-ava"));
  assert.ok(html.includes("https://yt3/ava.jpg"));
  assert.ok(html.includes("width:40%"));
  assert.ok(!html.includes("yt-hover-preview"));
});

test("thumbnailSrcset carries backend variants plus mqdefault, sorted", () => {
  const v = {
    id: "abc123XYZ_-",
    thumbnails: [
      { url: "https://i.ytimg.com/vi/abc123XYZ_-/hq720.jpg", width: 720, height: 404 },
      { url: "https://i.ytimg.com/vi/abc123XYZ_-/hq720.jpg?sqp=x", width: 360, height: 202 },
    ],
  };
  const srcset = home.thumbnailSrcset(v);
  assert.ok(srcset.includes("mqdefault.jpg 320w"));
  assert.ok(srcset.includes("360w"));
  assert.ok(srcset.includes("720w"));
  assert.ok(srcset.indexOf("320w") < srcset.indexOf("720w"));
  // Portrait (Shorts) never derives the landscape mqdefault.
  assert.ok(!home.thumbnailSrcset(v, { portrait: true }).includes("mqdefault"));
  // Single variant: no srcset needed.
  assert.equal(home.thumbnailSrcset({ id: "x", thumbnails: [{ url: "https://a/b.jpg", width: 360 }] }), "");
});

test("cards: srcset+sizes, first two rows eager (first row priority), rest lazy async", () => {
  const v = {
    ...video,
    id: "abc123XYZ_-",
    thumbnails: [
      { url: "https://i.ytimg.com/vi/abc123XYZ_-/a.jpg", width: 360, height: 202 },
      { url: "https://i.ytimg.com/vi/abc123XYZ_-/b.jpg", width: 720, height: 404 },
    ],
  };
  const lazy = home.renderVideoCard(v);
  assert.ok(lazy.includes("srcset="));
  assert.ok(lazy.includes('sizes="(max-width: 820px)'));
  assert.ok(lazy.includes('loading="lazy"'));
  assert.ok(lazy.includes('decoding="async"'));
  assert.ok(!lazy.includes("fetchpriority"));

  const shelf = home.renderShelf({ title: "S", videos: Array(10).fill(v) }, 0, { eagerFirstRow: true });
  // Thumb + channel avatar per card follow the same eager rule.
  assert.equal((shelf.match(/loading="eager"/g) || []).length, 16);
  assert.equal((shelf.match(/fetchpriority="high"/g) || []).length, 4);
  assert.equal((shelf.match(/loading="lazy"/g) || []).length, 4);

  // Appended pages (no eagerFirstShelf) stay fully lazy.
  const v2 = { ...v, id: "def456XYZ_-" };
  const appended = home.renderFeedShelves([{ title: "S", videos: [v, v2] }]);
  assert.ok(!appended.includes('loading="eager"'));
  const firstPage = home.renderFeedShelves([{ title: "S", videos: [v, v2] }], { eagerFirstShelf: true });
  assert.equal((firstPage.match(/loading="eager"/g) || []).length, 4); // 2 thumbs + 2 avatars
});

// --- speed/feature round ---
test("cards carry a menu button; offline banner links Downloads", () => {
  const html = home.renderVideoCard(video);
  assert.ok(html.includes('data-card-menu="abc123"'));
  assert.ok(home.offlineBannerHtml().includes("#/downloads"));
  assert.ok(home.getCardVideo("abc123").title.includes("Test"));
});

test("planCardWindow bounds materialised cards near the viewport", () => {
  const rects = Array.from({ length: 900 }, (_, i) => ({ top: i * 300, bottom: i * 300 + 300 }));
  const keep = home.planCardWindow(rects, 900, { maxCards: 480, marginPx: 2200 });
  assert.ok(keep.size <= 480);
  assert.ok(keep.has(0) && keep.has(5));
  assert.ok(!keep.has(899));
  const small = home.planCardWindow(rects.slice(0, 10), 900, {});
  assert.equal(small.size, 10);
});

test("boundFeedDom: 900 cards -> bounded DOM, scroll restore re-materialises", () => {
  // Minimal fake DOM: cards 300px tall in a scrolling feed.
  class FakeEl {
    constructor(cls = "") {
      this._classes = new Set(cls.split(" ").filter(Boolean));
      this.classList = {
        contains: (c) => this._classes.has(c),
        add: (c) => this._classes.add(c),
        remove: (c) => this._classes.delete(c),
      };
      this.dataset = {};
      this.style = {};
      this.parent = null;
      this._index = 0;
      this.offsetHeight = 300;
    }
    set className(v) { this._classes = new Set(String(v).split(" ").filter(Boolean)); }
    get className() { return [...this._classes].join(" "); }
    setAttribute() {}
    matches() { return false; }
    getBoundingClientRect() {
      const top = this._index * 300 - this.parent._scroll;
      return { top, bottom: top + 300, height: 300 };
    }
    replaceWith(next) {
      next._index = this._index;
      next.parent = this.parent;
      const at = this.parent.children.indexOf(this);
      this.parent.children[at] = next;
    }
  }
  const feed = {
    children: [],
    _scroll: 0,
    querySelectorAll() { return [...this.children]; },
  };
  for (let i = 0; i < 900; i++) {
    const card = new FakeEl("yt-card");
    card.dataset.videoId = `v${i}`;
    card._index = i;
    card.parent = feed;
    feed.children.push(card);
  }
  globalThis.document = { createElement: () => new FakeEl() };
  const nodesBefore = feed.children.length * 6; // card + thumb/img/body/text/title approx
  const virtual = home.boundFeedDom(feed, { viewportHeight: () => 900 });
  const after = virtual.refresh(true);
  const nodesAfter = after.materialized * 6 + after.spacers;
  console.log(`virtual feed DOM: ${nodesBefore} nodes before -> ${nodesAfter} after (${after.materialized}/${after.total} cards materialised)`);
  assert.equal(after.total, 900);
  assert.ok(after.materialized <= home.VIRTUAL_MAX_CARDS);
  assert.ok(nodesAfter < nodesBefore / 3);
  // Scroll deep (back-restore position): that window materialises,
  // the top dematerialises, total and bound hold.
  feed._scroll = 500 * 300;
  const deep = virtual.refresh(true);
  assert.equal(deep.total, 900);
  assert.ok(deep.materialized <= home.VIRTUAL_MAX_CARDS);
  assert.ok(!feed.children[500].classList.contains("yt-card-spacer"));
  assert.ok(feed.children[0].classList.contains("yt-card-spacer"));
  assert.equal(feed.children[500].dataset.videoId, "v500");
  virtual.destroy();
  delete globalThis.document;
});

test("search filters UI renders groups and applies client-side", () => {
  const html = search.renderSearchFilters({ date: "week", duration: "short", type: "video", sort: "views" }, true);
  for (const label of ["Upload date", "Duration", "Type", "Sort by", "This week", "Under 4 minutes", "Apply filters"]) {
    assert.ok(html.includes(label), label);
  }
  assert.ok(html.includes('data-filter-group="sort"'));
  const page = {
    videos: [
      { id: "a", title: "A", durationSecs: 100, viewCount: 5, publishedTime: "2 days ago", thumbnails: [] },
      { id: "b", title: "B", durationSecs: 2000, viewCount: 50, publishedTime: "1 year ago", thumbnails: [] },
      { id: "c", title: "C", durationSecs: 120, viewCount: 500, publishedTime: "3 days ago", thumbnails: [] },
    ],
    channels: [{ id: "UC1", title: "Chan", thumbnails: [] }],
    playlists: [],
  };
  const filtered = search.applySearchFilters(page, { date: "week", duration: "short", type: "video", sort: "views" });
  assert.deepEqual(filtered.videos.map((v) => v.id), ["c", "a"]);
  assert.equal(filtered.channels.length, 0);
  const rendered = search.renderSearchPage(page, "x", { type: "channel" });
  assert.ok(rendered.includes("Filters (1)"));
  assert.ok(!rendered.includes('data-video-id="a"'));
  assert.deepEqual(search.normalizeSearchFilters({ date: "bogus", sort: "views" }), {
    date: "", duration: "", type: "", sort: "views",
  });
});

// --- thumbnail fix round ---
test("thumbFallbackUrls: portrait sar->oar->hq720->hqdefault, landscape hq->mq", () => {
  assert.deepEqual(home.thumbFallbackUrls({ id: "abc123XYZ_-" }, { portrait: true }), [
    "https://i.ytimg.com/vi/abc123XYZ_-/sardefault.jpg",
    "https://i.ytimg.com/vi/abc123XYZ_-/oardefault.jpg",
    "https://i.ytimg.com/vi/abc123XYZ_-/hq720.jpg",
    "https://i.ytimg.com/vi/abc123XYZ_-/hqdefault.jpg",
  ]);
  assert.deepEqual(home.thumbFallbackUrls({ id: "abc123XYZ_-" }), [
    "https://i.ytimg.com/vi/abc123XYZ_-/hqdefault.jpg",
    "https://i.ytimg.com/vi/abc123XYZ_-/mqdefault.jpg",
  ]);
  // Prefixed entityId from older cached feeds still derives.
  assert.equal(home.normalizeVideoId("shortsshelfitemabc123XYZ_-"), "abc123XYZ_-");
  assert.equal(home.normalizeVideoId("shorts-shelf-item-abc123XYZ_-"), "abc123XYZ_-");
  assert.ok(home.thumbFallbackUrls({ id: "shortsshelfitemabc123XYZ_-" })[0].includes("/abc123XYZ_-/"));
  assert.deepEqual(home.thumbFallbackUrls({ id: "not a video!" }), []);
  assert.deepEqual(home.thumbFallbackUrls({}), []);
});

test("cards without backend thumbs render derived thumb + fallback chain", () => {
  const short = home.renderShortCard({ id: "abc123XYZ_-", title: "S", isShort: true, thumbnails: [] });
  assert.ok(short.includes('src="https://i.ytimg.com/vi/abc123XYZ_-/sardefault.jpg"'));
  assert.ok(short.includes("oardefault.jpg|https://i.ytimg.com/vi/abc123XYZ_-/hq720.jpg"));
  assert.ok(short.includes('referrerpolicy="no-referrer"'));
  assert.ok(!short.includes("yt-card-thumb-empty"));

  const broken = home.renderVideoCard({
    id: "abc123XYZ_-", title: "V",
    thumbnails: [{ url: "https://i.ytimg.com/vi/abc123XYZ_-/sardefault.jpg", width: 360, height: 202 }],
  });
  assert.ok(broken.includes('data-thumb-fallback="https://i.ytimg.com/vi/abc123XYZ_-/hqdefault.jpg|https://i.ytimg.com/vi/abc123XYZ_-/mqdefault.jpg"'));

  const bare = home.renderVideoCard({ id: "abc123XYZ_-", title: "V", thumbnails: [] });
  assert.ok(bare.includes('src="https://i.ytimg.com/vi/abc123XYZ_-/hqdefault.jpg"'));
  assert.ok(bare.includes('data-thumb-fallback="https://i.ytimg.com/vi/abc123XYZ_-/mqdefault.jpg"'));
});

test("thumbnailSrcset: duplicate widths keep tallest, dup-only means no srcset", () => {
  const dup = {
    id: "abc123XYZ_-",
    thumbnails: [
      { url: "https://i.ytimg.com/vi/abc123XYZ_-/oardefault.jpg?sqp=a", width: 405, height: 608 },
      { url: "https://i.ytimg.com/vi/abc123XYZ_-/oardefault.jpg?sqp=b", width: 405, height: 720 },
    ],
  };
  assert.equal(home.thumbnailSrcset(dup, { portrait: true }), "");
  const mixed = {
    id: "abc123XYZ_-",
    thumbnails: [
      ...dup.thumbnails,
      { url: "https://i.ytimg.com/vi/abc123XYZ_-/oardefault.jpg?sqp=c", width: 270, height: 480 },
    ],
  };
  const srcset = home.thumbnailSrcset(mixed, { portrait: true });
  assert.ok(srcset.includes("sqp=b 405w"), srcset); // tallest 405 kept
  assert.ok(!srcset.includes("sqp=a"));
  assert.ok(srcset.includes("270w"));
});

test("shorts shelf first row eager is 7; SHORT_THUMB_SIZES matches smaller cards", () => {
  const shorts = Array.from({ length: 14 }, (_, i) => ({
    id: `s${i}abc12345`, title: `S${i}`, isShort: true,
    thumbnails: [{ url: "https://i/s.jpg", width: 405, height: 720 }],
  }));
  const html = home.renderShelf({ title: "Shorts", kind: "shorts", videos: shorts }, 0, { eagerFirstRow: true });
  assert.equal((html.match(/loading="eager"/g) || []).length, 7);
  assert.ok(home.SHORT_THUMB_SIZES.includes("240px"));
});

test("stripPaintClasses removes img-fade so restored thumbs are visible", () => {
  const stored = `<div class="yt-short-thumb"><img class="img-fade" src="x.jpg"></div><img class="yt-chan-ava img-fade loaded" src="a.jpg">`;
  const out = home.stripPaintClasses(stored);
  assert.ok(!out.includes("img-fade"), out);
  assert.ok(out.includes("yt-chan-ava"), out);
});

test("wireThumbFallbacks advances chain on error and 120x90 placeholder, then stops", () => {
  const handlers = {};
  const fakeDoc = { addEventListener: (type, fn) => { handlers[type] = fn; } };
  home.wireThumbFallbacks(fakeDoc);
  const img = {
    tagName: "IMG",
    dataset: { thumbFallback: "https://i.ytimg.com/vi/x/oardefault.jpg|https://i.ytimg.com/vi/x/hq720.jpg" },
    src: "https://i.ytimg.com/vi/x/sardefault.jpg",
    naturalWidth: 113, naturalHeight: 85, // density-corrected 120x90 placeholder
    removeAttribute() {},
  };
  // 404 placeholder body loads as 120x90 -> advance.
  handlers.load({ target: img });
  assert.equal(img.src, "https://i.ytimg.com/vi/x/oardefault.jpg");
  // Real error -> advance to last, chain cleared.
  handlers.error({ target: img });
  assert.equal(img.src, "https://i.ytimg.com/vi/x/hq720.jpg");
  assert.equal(img.dataset.thumbFallback, undefined);
  // Exhausted: further errors do nothing (no loop).
  handlers.error({ target: img });
  assert.equal(img.src, "https://i.ytimg.com/vi/x/hq720.jpg");
});

test("CSP: meta and tauri.conf identical, img-src covers thumbnail hosts", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const meta = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/)[1];
  const conf = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert.equal(conf.app.security.csp, meta);
  const imgSrc = meta.split(";").map((d) => d.trim()).find((d) => d.startsWith("img-src"));
  for (const host of ["https://*.ytimg.com", "https://img.youtube.com", "https://*.ggpht.com", "https://*.googleusercontent.com", "https://dearrow-thumb.ajay.app"]) {
    assert.ok(imgSrc.includes(host), host);
  }
});

// --- round 2: smaller Shorts, one-row Continue, feed rhythm ---
const mkVideos = (prefix, n, isShort = false) =>
  Array.from({ length: n }, (_, i) => ({
    id: `${prefix}${i}`, title: `${prefix} ${i}`, isShort,
    thumbnails: [{ url: "https://i/x.jpg", width: 360, height: isShort ? 640 : 202 }],
  }));
const blockShape = (blocks) => blocks.map((b) => `${b.kind}:${b.videos.length}`);

test("rhythm: 3 rows videos, 1 row Shorts, 4 rows, 1 row, across pages", () => {
  const rhythm = home.createFeedRhythm();
  // Page 1 as YouTube sends it: loose videos, a big Shorts shelf,
  // more loose videos. Surplus Shorts must not make a second row.
  const page1 = home.planFeedBlocks([
    { title: "", videos: mkVideos("a", 20) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 14, true) },
    { title: "", videos: mkVideos("b", 20) },
  ], rhythm);
  assert.deepEqual(blockShape(page1), ["videos:12", "shorts:7", "videos:16", "shorts:7", "videos:12"]);
  // Page 2 brings a fresh Shorts row and the
  // pattern continues without a gap row or a double Shorts row.
  const page2 = home.planFeedBlocks([
    { title: "Shorts", kind: "shorts", videos: mkVideos("t", 7, true) },
    { title: "", videos: mkVideos("c", 16) },
  ], rhythm);
  assert.deepEqual(blockShape(page2), ["shorts:7", "videos:16"]);
  const end = home.planFeedBlocks([], rhythm, { flush: true });
  assert.deepEqual(blockShape(end), []); // nothing held back
});

test("rhythm: partial blocks buffer instead of leaving gap rows; flush emits all", () => {
  const rhythm = home.createFeedRhythm();
  const first = home.planFeedBlocks([
    { title: "", videos: mkVideos("a", 5) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 7, true) },
  ], rhythm);
  assert.deepEqual(first, []); // 5 videos + a Shorts row: both wait
  const second = home.planFeedBlocks([{ title: "", videos: mkVideos("b", 7) }], rhythm);
  assert.deepEqual(blockShape(second), ["videos:12", "shorts:7"]);
  const third = home.planFeedBlocks([
    { title: "", videos: mkVideos("c", 3) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("t", 4, true) },
  ], rhythm, { flush: true });
  assert.deepEqual(blockShape(third), ["videos:3", "shorts:4"]); // end of feed: nothing hidden
});

test("rhythm: Shorts first still waits for a video block; dedupe intact", () => {
  const rhythm = home.createFeedRhythm();
  const blocks = home.planFeedBlocks([
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 7, true) },
    { title: "", videos: [...mkVideos("a", 12), ...mkVideos("a", 12)] }, // duplicates
    { title: "", videos: mkVideos("s", 7, true) }, // same Shorts again
  ], rhythm);
  assert.deepEqual(blockShape(blocks), ["videos:12", "shorts:7"]);
  const ids = blocks.flatMap((b) => b.videos.map((v) => v.id));
  assert.equal(new Set(ids).size, ids.length);
});

test("rhythm: titled shelf keeps title and place, Shorts row can follow it", () => {
  const rhythm = home.createFeedRhythm();
  const blocks = home.planFeedBlocks([
    { title: "", videos: mkVideos("a", 4) },
    { title: "Breaking news", videos: mkVideos("n", 8) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 7, true) },
    { title: "", videos: mkVideos("b", 16) },
  ], rhythm);
  assert.deepEqual(blockShape(blocks), ["videos:4", "videos:8", "shorts:7", "videos:12", "videos:4"]); // rows release immediately, no blank-bottom hold
  assert.equal(blocks[1].title, "Breaking news");
  const html = home.renderFeedBlocks(blocks);
  assert.ok(html.includes("Breaking news"));
  assert.equal((html.match(/yt-shorts-shelf/g) || []).length, 1);
});

test("rhythm: no Shorts in feed releases every block immediately", () => {
  const rhythm = home.createFeedRhythm();
  const first = home.planFeedBlocks([{ title: "", videos: mkVideos("a", 40) }], rhythm);
  assert.deepEqual(blockShape(first), ["videos:12", "videos:16", "videos:12"]); // nothing held waiting for Shorts
  const second = home.planFeedBlocks([{ title: "", videos: mkVideos("b", 20) }], rhythm);
  assert.deepEqual(blockShape(second), ["videos:16", "videos:4"]);
  const end = home.planFeedBlocks([], rhythm, { flush: true });
  assert.deepEqual(blockShape(end), []); // nothing hidden at end
});

test("rhythm: late Shorts shelf in a page still lands between blocks", () => {
  const rhythm = home.createFeedRhythm();
  const blocks = home.planFeedBlocks([
    { title: "", videos: mkVideos("a", 44) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 18, true) },
  ], rhythm);
  assert.deepEqual(blockShape(blocks), ["videos:12", "shorts:7", "videos:16", "shorts:7", "videos:12", "videos:4", "shorts:4"]);
});

test("continue watching: single row of 4 + See more to History", () => {
  const entries = Array.from({ length: 9 }, (_, i) => ({
    id: `v${i}`, title: `Half ${i}`, channelName: "Chan",
    thumb: "https://i/x.jpg", t: 30, durationSecs: 120, progress: 0.25,
  }));
  const html = home.renderContinueShelf(entries);
  assert.equal((html.match(/yt-card"/g) || []).length, 4);
  assert.ok(html.includes('<a class="sec-link" href="#/history">See more</a>'));
  assert.ok(html.includes("Continue watching"));
});

test("css: Shorts 7 across desktop stepping down, shelf and Continue hide past one row", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./yt.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.ok(css.includes(".yt-shorts-grid {\n  display: grid; grid-template-columns: repeat(7, minmax(0, 1fr));"));
  assert.ok(css.includes("@container (max-width: 1400px)"));
  assert.ok(css.includes(".yt-shorts-grid { grid-template-columns: repeat(6, minmax(0, 1fr)); }"));
  assert.ok(css.includes(".yt-shorts-shelf .yt-short-card:nth-child(n+8) { display: none; }"));
  assert.ok(!css.includes("repeat(9, minmax(0, 1fr))"));
  const subs = readFileSync(new URL("./styles-shorts-subs.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  assert.ok(subs.includes(".yt-short-bottom .yt-short-title {")); // player title must not whiten card titles in light
  assert.ok(!subs.includes("\n.yt-short-title {"));
  assert.ok(css.includes(".yt-continue .yt-card:nth-child(n+4) { display: none; }"));
});

test("continuation chain: 10 pages, rhythm intact, no dup or gap", () => {
  const state = { seen: new Set(), continuation: "T0", rhythm: home.createFeedRhythm() };
  const emitted = [];
  let shortsRows = 0;
  for (let pageNo = 0; pageNo < 10; pageNo++) {
    const normals = Array.from({ length: 20 }, (_, i) => ({ id: `v${pageNo}-${i}`, title: "t" }));
    const shorts = Array.from({ length: 7 }, (_, i) => ({ id: `s${pageNo}-${i}`, title: "t", isShort: true }));
    // Page 4 repeats page 3's videos (dedupe must eat them, chain on).
    const shelves = pageNo === 4
      ? [{ title: "", videos: Array.from({ length: 20 }, (_, i) => ({ id: `v3-${i}`, title: "t" })) }]
      : [{ title: "", videos: normals }, { title: "Shorts", kind: "shorts", videos: shorts }];
    const merged = home.mergeHomePage(state, { shelves, continuation: `T${pageNo + 1}` }, `T${pageNo}`);
    assert.equal(merged.sameToken, false);
    assert.equal(state.continuation, `T${pageNo + 1}`);
    const blocks = home.planFeedBlocks(merged.shelves, state.rhythm, { flush: pageNo === 9 });
    for (const b of blocks) {
      if (b.kind === "shorts") { shortsRows++; assert.equal(b.videos.length, 7); }
      else assert.ok([4, 8, 12, 16].includes(b.videos.length), `block ${b.videos.length}`); // whole rows, released immediately
      emitted.push(...b.videos.map((v) => v.id));
    }
  }
  assert.equal(new Set(emitted).size, emitted.length, "no duplicates emitted");
  assert.equal(emitted.length, 9 * 27, "every non-duplicate video emitted");
  assert.ok(shortsRows >= 8, `shorts rows ${shortsRows}`);
});

test("adoptFreshHome rescues a tokenless disk paint", () => {
  const state = { seen: new Set(["a", "b"]), continuation: null };
  const fresh = { continuation: "NEXT", shelves: [{ title: "", videos: [{ id: "a" }, { id: "c" }] }] };
  const { adopted, shelves } = home.adoptFreshHome(state, fresh);
  assert.equal(adopted, true);
  assert.equal(state.continuation, "NEXT");
  assert.deepEqual(shelves[0].videos.map((v) => v.id), ["c"]);
  // Already has a token: no-op, fresh page never clobbers the chain.
  const again = home.adoptFreshHome(state, { continuation: "OTHER", shelves: [] });
  assert.equal(again.adopted, false);
  assert.equal(state.continuation, "NEXT");
});

test("nextLoadAction chains near sentinel, caps empty pages", () => {
  assert.equal(home.nextLoadAction({ painted: true, continuation: "T", emptyStreak: 0, sentinelNear: true }), "chain");
  assert.equal(home.nextLoadAction({ painted: true, continuation: "T", emptyStreak: 0, sentinelNear: false }), "idle");
  assert.equal(home.nextLoadAction({ painted: false, continuation: "T", emptyStreak: 1, sentinelNear: false }), "chain");
  assert.equal(home.nextLoadAction({ painted: false, continuation: "T", emptyStreak: home.MAX_EMPTY_PAGES, sentinelNear: true }), "button");
  assert.equal(home.nextLoadAction({ painted: false, continuation: null, emptyStreak: 0, sentinelNear: true }), "reseed"); // token dead: fresh seed, not end
  assert.equal(home.nextLoadAction({ painted: true, continuation: null, emptyStreak: 0, sentinelNear: false }), "idle"); // reseed on scroll
  const state = { seen: new Set(), continuation: "T" };
  const merged = home.mergeHomePage(state, { shelves: [], continuation: "T" }, "T");
  assert.equal(merged.sameToken, true);
  assert.equal(state.continuation, null);
});

// --- home fix round: shorts spacing, dedupe, short-card views ---
test("rhythm flush: never back-to-back Shorts rows, surplus skipped", () => {
  // End of feed with far more Shorts than normals.
  const r1 = home.createFeedRhythm();
  const end1 = home.planFeedBlocks([
    { title: "", videos: mkVideos("a", 12) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 21, true) },
  ], r1, { flush: true });
  assert.deepEqual(blockShape(end1), ["videos:12", "shorts:7"]);
  // Only a partial video block before a mountain of Shorts.
  const r2 = home.createFeedRhythm();
  const end2 = home.planFeedBlocks([
    { title: "", videos: mkVideos("a", 3) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 14, true) },
  ], r2, { flush: true });
  assert.deepEqual(blockShape(end2), ["videos:3", "shorts:7"]);
  // Shorts-only flush: one row, the rest merged/skipped.
  const r3 = home.createFeedRhythm();
  const end3 = home.planFeedBlocks([
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 14, true) },
  ], r3, { flush: true });
  assert.deepEqual(blockShape(end3), ["shorts:7"]);
});

test("rhythm: consecutive Shorts shelves across pages wait for 12 normals", () => {
  const rhythm = home.createFeedRhythm();
  const p1 = home.planFeedBlocks([
    { title: "", videos: mkVideos("a", 12) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 7, true) },
  ], rhythm);
  assert.deepEqual(blockShape(p1), ["videos:12", "shorts:7"]);
  // Next page is Shorts-only, then another: no second row until
  // 3 normal rows have shown between them.
  const p2 = home.planFeedBlocks([
    { title: "Shorts", kind: "shorts", videos: mkVideos("t", 14, true) },
  ], rhythm);
  assert.deepEqual(p2, []);
  const p3 = home.planFeedBlocks([
    { title: "Shorts", kind: "shorts", videos: mkVideos("u", 7, true) },
    { title: "", videos: mkVideos("b", 11) },
  ], rhythm);
  assert.deepEqual(p3, []); // 11 normals is not 3 rows yet
  const p4 = home.planFeedBlocks([{ title: "", videos: mkVideos("c", 5) }], rhythm);
  assert.deepEqual(blockShape(p4), ["videos:16", "shorts:7"]);
  // Flush right after a Shorts row with only Shorts left: skipped.
  const end = home.planFeedBlocks([
    { title: "Shorts", kind: "shorts", videos: mkVideos("w", 7, true) },
  ], rhythm, { flush: true });
  assert.deepEqual(end, []);
});

test("rhythm: small titled shelf does not unlock a Shorts row", () => {
  const rhythm = home.createFeedRhythm();
  const blocks = home.planFeedBlocks([
    { title: "Breaking news", videos: mkVideos("n", 4) },
    { title: "Shorts", kind: "shorts", videos: mkVideos("s", 7, true) },
    { title: "", videos: mkVideos("a", 20) },
  ], rhythm);
  // 4 titled + top-up 8 = 3 rows, then Shorts, then the rest held.
  assert.deepEqual(blockShape(blocks), ["videos:4", "videos:8", "shorts:7"]);
  assert.equal(blocks[0].title, "Breaking news");
});

test("dedupe: within one page, across shelves, prefixed Shorts ids", () => {
  const state = { seen: new Set(), continuation: "T0" };
  const merged = home.mergeHomePage(state, {
    shelves: [
      { title: "", videos: [{ id: "a" }, { id: "b" }] },
      { title: "", videos: [{ id: "a" }, { id: "c" }] },
      { title: "Shorts", kind: "shorts", videos: [{ id: "shortsshelfitemXYZ1234567", isShort: true }] },
      { title: "Shorts", kind: "shorts", videos: [{ id: "XYZ1234567", isShort: true }] },
    ],
    continuation: "T1",
  }, "T0");
  assert.deepEqual(merged.shelves.flatMap((s) => s.videos.map((v) => v.id)),
    ["a", "b", "c", "shortsshelfitemXYZ1234567"]);
  assert.equal(merged.added, 4);
  // Adopt path (disk paint + fresh page) dedupes the same way.
  const disk = { seen: new Set(["a"]), continuation: null };
  const adopted = home.adoptFreshHome(disk, {
    continuation: "NEXT",
    shelves: [{ title: "", videos: [{ id: "a" }, { id: "d" }, { id: "d" }] }],
  });
  assert.deepEqual(adopted.shelves[0].videos.map((v) => v.id), ["d"]);
});

test("dedupe: Continue Watching ids never repeat in the feed", () => {
  const rhythm = home.createFeedRhythm();
  const state = { seen: new Set(), continuation: "T" };
  home.markSeen(rhythm, state, ["a0", "a1"]);
  const blocks = home.planFeedBlocks([
    { title: "", videos: mkVideos("a", 14) },
  ], rhythm);
  const ids = blocks.flatMap((b) => b.videos.map((v) => v.id));
  assert.ok(!ids.includes("a0") && !ids.includes("a1"));
  assert.equal(ids.length, 12);
  assert.ok(state.seen.has("a0"));
  // Buffered copies are purged too, not just future pages.
  const r2 = home.createFeedRhythm();
  home.planFeedBlocks([{ title: "", videos: mkVideos("b", 5) }], r2);
  home.markSeen(r2, null, ["b2"]);
  const flushed = home.planFeedBlocks([], r2, { flush: true });
  assert.deepEqual(flushed.flatMap((b) => b.videos.map((v) => v.id)), ["b0", "b1", "b3", "b4"]);
});

test("short card: views line whenever a count or text is present", () => {
  const base = { id: "abc123XYZ_-", title: "S", isShort: true, thumbnails: [] };
  assert.ok(home.renderShortCard({ ...base, viewCount: 0 }).includes("0 views"));
  assert.ok(home.renderShortCard({ ...base, viewCount: 1600 }).includes("1.6K views"));
  assert.ok(home.renderShortCard({ ...base, viewCount: null, viewCountText: "1.2M views" }).includes("1.2M views"));
  assert.ok(home.renderShortCard({ ...base, viewCountText: "52K" }).includes("52K views"));
  assert.ok(home.renderShortCard({ ...base, viewCountText: "No views" }).includes("0 views"));
  assert.ok(!home.renderShortCard({ ...base }).includes("yt-short-views"));
  assert.equal(home.viewsLabel({ viewCount: 1000000 }), "1M views");
});

test("css: short title 2-line clamp reserves both lines", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./yt.css", import.meta.url), "utf8");
  assert.ok(css.includes("-webkit-line-clamp: 2; line-clamp: 2;"));
  assert.ok(css.includes("min-height: calc(1.35em * 2);"));
  assert.ok(css.includes(".yt-short-views {"));
});

// --- fix3: real-feed regressions (v1.3.1 video) ---
test("fix3 rhythm: Shorts lag never holds normal rows (blank bottom)", () => {
  const rhythm = home.createFeedRhythm();
  // 28 normals, no Shorts at all: everything paints now.
  const blocks = home.planFeedBlocks([{ title: "", videos: mkVideos("a", 28) }], rhythm);
  assert.equal(blocks.flatMap((b) => b.videos).length, 28);
  // Gap met, Shorts supply lagging: partial rows release too.
  const r2 = home.createFeedRhythm();
  home.planFeedBlocks([{ title: "", videos: mkVideos("a", 12) }], r2);
  const more = home.planFeedBlocks([{ title: "", videos: mkVideos("b", 8) }], r2);
  assert.equal(more.flatMap((b) => b.videos).length, 8);
});

test("fix3 dedupe: duplicate-heavy pages + persistent seen across repaints", () => {
  home.clearHomeSeenRegistry();
  const seen = home.persistentSeenFor("epoch:0:All");
  const state = { seen, continuation: "T0", rhythm: home.createFeedRhythm() };
  const emitted = [];
  // Real feed shape: every page repeats the previous set plus 4 new.
  for (let p = 0; p < 6; p++) {
    const videos = Array.from({ length: 20 }, (_, i) => ({ id: `v${Math.max(0, p * 4 + i - 16)}` }));
    const merged = home.mergeHomePage(state, { shelves: [{ title: "", videos }], continuation: `T${p + 1}` }, `T${p}`);
    const blocks = home.planFeedBlocks(merged.shelves, state.rhythm, { flush: p === 5 });
    emitted.push(...blocks.flatMap((b) => b.videos.map((v) => v.id)));
  }
  assert.equal(new Set(emitted).size, emitted.length, "no repeats");
  // Repaint/restore: same registry object, seen survives.
  assert.equal(home.persistentSeenFor("epoch:0:All"), seen);
  assert.ok(seen.has("v0"));
  const again = home.mergeHomePage(
    { seen: home.persistentSeenFor("epoch:0:All"), continuation: "TX" },
    { shelves: [{ title: "", videos: [{ id: "v0" }, { id: "v1" }] }], continuation: "TY" }, "TX");
  assert.equal(again.added, 0);
  home.clearHomeSeenRegistry();
});

test("fix3 live card: LIVE only, never LIVE + duration", () => {
  const html = home.renderVideoCard({ ...video, isLive: true, durationSecs: 485 });
  assert.ok(html.includes(">LIVE</span>"));
  assert.ok(!html.includes("8:05"));
  const watching = home.renderVideoCard({ ...video, isLive: false, publishedTime: "1.2K watching" });
  assert.ok(watching.includes(">LIVE</span>"));
  assert.equal(home.isLiveVideo({ title: "LIVE concert" }), false);
});

// --- area C: shorts supply, never-ending feed, top-set return ---
test("shorts supply: shorts-less pages get a Shorts row from the shorts feed", () => {
  const state = { seen: new Set(), continuation: "T0", rhythm: home.createFeedRhythm() };
  const emitted = [];
  // Backend shelves carry no Shorts at all, page after page.
  for (let p = 0; p < 3; p++) {
    const merged = home.mergeHomePage(state,
      { shelves: [{ title: "", videos: mkVideos(`n${p}-`, 16) }], continuation: `T${p + 1}` }, `T${p}`);
    emitted.push(...home.planFeedBlocks(merged.shelves, state.rhythm));
    // Supply fetch lands behind the paint (never blocks it).
    const feed = { items: mkVideos(`sup${p}-`, 10, true), continuation: `S${p + 1}` };
    const added = home.ingestShortsSupply(state, feed);
    assert.equal(added, 10);
    emitted.push(...home.planFeedBlocks([], state.rhythm));
  }
  const shape = blockShape(emitted);
  assert.ok(shape.filter((s) => s === "shorts:7").length >= 2, shape.join(","));
  const ids = emitted.flatMap((b) => b.videos.map((v) => v.id));
  assert.equal(new Set(ids).size, ids.length, "no duplicates");
  // Supply items already shown in the feed dedupe away.
  const dup = home.ingestShortsSupply(state, { items: mkVideos("sup0-", 10, true), continuation: "SX" });
  assert.equal(dup, 0);
  assert.equal(state.shortsSupply.continuation, "SX");
});

test("never ends: token exhausts, fresh seed chains 20+ pages, relax only after all-dup", () => {
  const state = { seen: new Set(), continuation: "T0", rhythm: home.createFeedRhythm(), usedTokens: new Set() };
  const emitted = [];
  let token = "T0";
  let reseeds = 0;
  // 24 pages: every 6th page the token dies; a fresh browse seed
  // returns the top set again plus a new token. Dedupe must eat
  // the top set and keep chaining on the new token, not end.
  for (let p = 0; p < 24; p++) {
    if (p > 0 && p % 6 === 0) {
      const fresh = {
        shelves: [{ title: "", videos: mkVideos("top-", 16) }],
        continuation: `F${p}`,
      };
      const r = home.mergeReseedPage(state, fresh);
      reseeds++;
      assert.equal(state.continuation, `F${p}`);
      emitted.push(...home.planFeedBlocks(r.shelves, state.rhythm));
      token = state.continuation;
      continue;
    }
    const videos = p === 0 ? mkVideos("top-", 16) : mkVideos(`p${p}-`, 16);
    const nextToken = (p + 1) % 6 === 0 ? null : `T${p + 1}`; // token exhausts
    const merged = home.mergeHomePage(state, { shelves: [{ title: "", videos }], continuation: nextToken }, token);
    emitted.push(...home.planFeedBlocks(merged.shelves, state.rhythm));
    token = state.continuation;
    if (!token) {
      assert.equal(home.nextLoadAction({ painted: true, continuation: null, emptyStreak: 0, sentinelNear: true }), "reseed");
    }
  }
  assert.equal(reseeds, 3);
  const ids = emitted.flatMap((b) => b.videos.map((v) => v.id));
  assert.equal(new Set(ids).size, ids.length, "top set never repeats");
  assert.ok(ids.length >= 20 * 12, `painted ${ids.length}`);
  // Exhaustion of dedupe itself: fresh seed is all duplicates and
  // its token was already used -> relax seen for the fresh seed
  // only, paint it once, then dedupe applies inside the new epoch.
  const stale = { seen: new Set(mkVideos("top-", 16).map((v) => v.id)), continuation: null, rhythm: home.createFeedRhythm(), usedTokens: new Set(["F6"]) };
  home.markSeen(stale.rhythm, stale, [...stale.seen]);
  const relaxed = home.mergeReseedPage(stale, { shelves: [{ title: "", videos: mkVideos("top-", 16) }], continuation: "F6" });
  assert.equal(relaxed.relaxed, true);
  assert.equal(relaxed.added, 16);
  const again = home.mergeHomePage(stale, { shelves: [{ title: "", videos: mkVideos("top-", 16) }], continuation: "F7" }, "F6");
  assert.equal(again.added, 0, "new epoch still dedupes");
  // Reseed cap: never a silent end, a manual button after the cap.
  assert.equal(home.nextLoadAction({ painted: false, continuation: null, emptyStreak: 0, sentinelNear: true, reseedStreak: home.MAX_RESEED_STREAK }), "button");
});

test("dedupe: session restore + top-set return + chip index shift", () => {
  home.clearHomeSeenRegistry();
  // Seen key is stable when the All chip moves index / label pads.
  assert.equal(home.homeSeenKey(3, "All"), home.homeSeenKey(3, " all "));
  const seen = home.persistentSeenFor(home.homeSeenKey(3, "All"));
  const state = { seen, continuation: "T1", rhythm: home.createFeedRhythm(), usedTokens: new Set(["T0"]) };
  const top = mkVideos("top-", 28);
  const first = home.mergeHomePage(state, { shelves: [{ title: "", videos: top }], continuation: "T1" }, "T0");
  const painted = home.planFeedBlocks(first.shelves, state.rhythm).flatMap((b) => b.videos.map((v) => v.id));
  // Session restore: same states object; fresh page = top set again.
  const adopted = home.adoptFreshHome({ seen, continuation: null }, { shelves: [{ title: "", videos: top }], continuation: "T2" });
  assert.equal(adopted.shelves.length, 0, "fresh top set does not re-append");
  // Continuation returns the top set again after scroll.
  const cont = home.mergeHomePage(state, { shelves: [{ title: "", videos: top }], continuation: "T3" }, "T1");
  assert.equal(cont.added, 0);
  assert.equal(new Set(painted).size, painted.length);
  home.clearHomeSeenRegistry();
});

test("fix4 continue: stable merge keeps visible order, appends new", () => {
  const existing = home.mergeContinue([], [
    { id: "local1", title: "Local 1", t: 120, durationSecs: 600, progress: 0.2 },
    { id: "local2", title: "Local 2", t: 240, durationSecs: 600, progress: 0.4 },
  ]);
  const history = [
    { id: "hist1", title: "History 1", resumeProgress: 0.5, durationSecs: 600 },
    { id: "local1", title: "Local 1", resumeProgress: 0.9, durationSecs: 600 },
    { id: "hist2", title: "History 2", resumeProgress: 0.3, durationSecs: 600 },
  ];
  const merged = home.mergeContinueStable(existing, history, [
    { id: "local1", title: "Local 1", t: 120, durationSecs: 600, progress: 0.2 },
    { id: "local2", title: "Local 2", t: 240, durationSecs: 600, progress: 0.4 },
  ]);
  // Visible order holds; history newcomers append after, never swap in front.
  assert.deepEqual(merged.map((e) => e.video.id), ["local1", "local2", "hist1", "hist2"]);
  // Local resume point still wins for the shared video.
  assert.equal(merged[0].t, 120);
});

test("fix4 continue disk: epoch-stamped round trip", () => {
  const map = new Map();
  const store = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
  const entries = [{ video: { id: "v1", title: "T", channelName: "C", thumbnails: [], durationSecs: 60 }, progress: 0.5, t: 30 }];
  home.writeContinueDisk(store, 7, entries);
  assert.deepEqual(home.readContinueDisk(store, 7).map((e) => e.video.id), ["v1"]);
  assert.deepEqual(home.readContinueDisk(store, 8), [], "epoch mismatch reads empty");
});

test("fix4 hero: first backdrop paints inline with the title", () => {
  const html = home.renderHero([video]);
  assert.ok(html.includes('class="hero-bg on" style="background-image:url(&quot;https://i/2.jpg&quot;);background-size:cover;background-position:50% 22%"'));
  // Bottom shade + title text-shadow ride inline (hero CSS files
  // are owned elsewhere); shade must not eat clicks.
  assert.ok(html.includes('class="hero-shade"'));
  assert.ok(html.includes("pointer-events:none"));
  assert.ok(html.includes("text-shadow:0 1px 14px"));
  // A letterboxed quick thumb is framed lower than a 16:9 one.
  const sd = home.renderHero([{ ...video, thumbnails: [{ url: "https://i/sd.jpg", width: 640, height: 480 }] }]);
  assert.ok(sd.includes("background-position:50% 33%"));
});

test("first-load skeleton: final geometry sections, continue only when reserved", () => {
  const withCont = home.renderHomeSkeleton({ reserveContinue: true });
  assert.ok(withCont.includes('class="hero sk"'));
  assert.ok(withCont.includes("yt-chips-wrap"), "chips row reserved");
  assert.ok(withCont.includes("yt-continue-placeholder"), "continue row reserved");
  assert.ok(withCont.includes("yt-card-body"), "card body at final height");
  assert.ok(withCont.includes("yt-sk-ava"), "avatar disc reserved");
  const without = home.renderHomeSkeleton({ reserveContinue: false });
  assert.ok(!without.includes("yt-continue"), "signed-out paint reserves no continue shelf");
  assert.ok(without.includes("yt-chips-wrap"));
  // Placeholder carries .yt-continue so paintContinue replaces it in place.
  const ph = home.renderContinuePlaceholder();
  assert.ok(ph.includes("yt-continue yt-continue-placeholder"));
  assert.equal((ph.match(/yt-card sk/g) || []).length, home.CONTINUE_ROW_MAX);
  // Home page paints the placeholder only when asked and no entries.
  const page = { chips: [{ label: "All", params: "" }], shelves: [{ title: "", videos: [video] }] };
  assert.ok(home.renderHomePage(page, [], { continuePlaceholder: true }).includes("yt-continue-placeholder"));
  assert.ok(!home.renderHomePage(page, []).includes("yt-continue-placeholder"));
});

test("shouldReserveContinue: only signed-in with history in flight", () => {
  assert.equal(home.shouldReserveContinue({ signedIn: true, historyPending: true }), true);
  assert.equal(home.shouldReserveContinue({ signedIn: true, historyPending: false }), false);
  assert.equal(home.shouldReserveContinue({ signedIn: false, historyPending: true }), false);
  assert.equal(home.shouldReserveContinue({ signedIn: true, historyPending: true, knownCount: 2 }), false);
  assert.equal(home.shouldReserveContinue({ signedIn: true, historyPending: true, incognito: true }), false);
});

test("planCardReuse: repaint reuses painted cards by kind+id, in order", () => {
  const oldKeys = ["cont:c0", "cont:c1", "feed:n8", "feed:n9", "short:s0", "feed:n8"];
  const newKeys = ["cont:c1", "cont:c0", "feed:n9", "feed:new1", "feed:n8", "short:s0"];
  assert.deepEqual(home.planCardReuse(oldKeys, newKeys), [1, 0, 3, -1, 2, 4]);
  // Same id in continue and feed are different slots.
  assert.deepEqual(home.planCardReuse(["feed:x"], ["cont:x"]), [-1]);
  assert.deepEqual(home.planCardReuse([], ["feed:x"]), [-1]);
});

test("first viewport thumbs eager, first row priority, appends eagerAll", () => {
  const videos = Array.from({ length: 12 }, (_, i) => ({ ...video, id: `v${i}` }));
  const shelf = home.renderShelf({ title: "", videos }, 0, { eagerFirstRow: true });
  const imgs = [...shelf.matchAll(/<img src="https:\/\/i\/2\.jpg"[^>]*>/g)].map((m) => m[0]);
  assert.equal(imgs.length, 12);
  assert.ok(imgs.slice(0, 4).every((t) => t.includes('loading="eager"') && t.includes('fetchpriority="high"')));
  assert.ok(imgs.slice(4, 8).every((t) => t.includes('loading="eager"') && !t.includes("fetchpriority")));
  assert.ok(imgs.slice(8).every((t) => t.includes('loading="lazy"')));
  const appended = home.renderFeedShelves(
    [{ title: "", videos }], { rhythm: home.createFeedRhythm(), flush: true, eagerAll: true });
  assert.ok(!appended.includes('loading="lazy"'), "append block decoded before scroll arrival");
  const cont = home.renderContinueShelf([{ video, progress: 0.5, t: 60 }]);
  assert.ok(cont.includes('loading="eager"') && cont.includes('fetchpriority="high"'));
});

test("channelAvatar: own avatar, cached borrow, disc last", () => {
  const withAva = {
    id: "a1", channelId: "UCava", channelName: "Ava Chan",
    channelThumbnails: [{ url: "https://yt3.googleusercontent.com/abc=s176-c-k-c0x00ffffff-no-rj", width: 176, height: 176 }],
  };
  const html = home.channelAvatar(withAva);
  assert.ok(html.includes("yt-chan-ava"));
  assert.ok(html.includes("s176"), "backend size first");
  assert.ok(html.includes('data-avatar-retry="https://yt3.googleusercontent.com/abc=s88-c-k-c0x00ffffff-no-rj"'));
  // Same channel without its own avatar (history/continue shape)
  // borrows the cached one instead of the initial disc.
  const borrowed = home.channelAvatar({ id: "a2", channelId: "UCava", channelName: "Ava Chan" });
  assert.ok(borrowed.includes("yt-chan-ava") && borrowed.includes("s176"));
  const byName = home.channelAvatar({ id: "a3", channelName: "ava chan" });
  assert.ok(byName.includes("yt-chan-ava"), "name key borrows too");
  // Unknown channel: initial disc.
  const disc = home.channelAvatar({ id: "a4", channelId: "UCnone", channelName: "Nobody" });
  assert.ok(disc.includes("yt-initial") && disc.includes(">N<"));
});

test("continue merge/disk keep channel avatar", () => {
  const ava = [{ url: "https://yt3/a.jpg", width: 68, height: 68 }];
  const merged = home.mergeContinue(
    [{ id: "h1", title: "H", channelName: "Chan", durationSecs: 600, resumeProgress: 0.5 }],
    [{ id: "h1", title: "H", channelName: "Chan", channelId: "UC1", channelThumbnails: ava, t: 300, durationSecs: 600, progress: 0.5 }],
  );
  assert.deepEqual(merged[0].video.channelThumbnails, ava, "history borrows local avatar");
  const localOnly = home.mergeContinue([], [
    { id: "l1", title: "L", channelName: "Chan", channelId: "UC1", channelThumbnails: ava, t: 60, durationSecs: 600, progress: 0.1 },
  ]);
  assert.deepEqual(localOnly[0].video.channelThumbnails, ava);
  const map = new Map();
  const store = { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)) };
  home.writeContinueDisk(store, 3, localOnly);
  assert.deepEqual(home.readContinueDisk(store, 3)[0].video.channelThumbnails, ava, "disk copy keeps avatar");
  const shelf = home.renderContinueShelf(localOnly);
  assert.ok(shelf.includes("yt-chan-ava") && shelf.includes("https://yt3/a.jpg"));
});

test("mergeContinueRecency: home return puts just-watched first", () => {
  const existing = home.mergeContinue([], [
    { id: "old1", title: "Old 1", t: 100, durationSecs: 600, progress: 0.17 },
    { id: "old2", title: "Old 2", t: 100, durationSecs: 600, progress: 0.17 },
    { id: "old3", title: "Old 3", t: 100, durationSecs: 600, progress: 0.17 },
    { id: "old4", title: "Old 4", t: 100, durationSecs: 600, progress: 0.17 },
  ]);
  const local = [
    { id: "music", title: "Music", t: 170, durationSecs: 180, progress: 0.94 },
    { id: "old2", title: "Old 2", t: 300, durationSecs: 600, progress: 0.5 },
  ];
  const merged = home.mergeContinueRecency(existing, local);
  assert.deepEqual(merged.map((e) => e.video.id), ["music", "old2", "old1", "old3", "old4"]);
  assert.equal(merged[1].t, 300); // fresh local position, not the stale row copy
});

test("mergeContinueRecency: local entry borrows avatar from disk copy", () => {
  const ava = [{ url: "https://yt3/a.jpg", width: 68, height: 68 }];
  const existing = home.mergeContinue([], [
    { id: "c0", title: "C0", channelName: "Chan", channelId: "UC1", channelThumbnails: ava, t: 120, durationSecs: 400, progress: 0.3 },
  ]);
  // Watch-position local entry: no avatar, no channel id.
  const merged = home.mergeContinueRecency(existing, [
    { id: "c0", title: "C0", channelName: "Chan", thumb: "https://i.ytimg.com/vi/c0/hqdefault.jpg", t: 200, durationSecs: 400, progress: 0.5 },
  ]);
  assert.deepEqual(merged[0].video.channelThumbnails, ava, "avatar borrowed, not initial disc");
  assert.equal(merged[0].video.channelId, "UC1");
  assert.equal(merged[0].t, 200, "fresh local position still wins");
  assert.ok(home.renderContinueShelf(merged).includes("yt-chan-ava"));
});

test("search preload: exact-geometry skeleton, real avatar, eager thumbs", () => {
  const sk = search.skeletonSearchPage("yt dlp");
  assert.ok(sk.includes("Results for “yt dlp”"));
  assert.ok(sk.includes("yt-sk-filter") && sk.includes("yt-sk-quick")); // filter + chips reserve
  assert.equal((sk.match(/yt-search-sk-row/g) || []).length, 6);
  assert.ok(sk.includes("sk-row-thumb") && sk.includes("sk-avatar"));
  assert.ok(sk.includes("yt-sk-title") && sk.includes("yt-sk-meta") && sk.includes("yt-sk-desc"));
  const v = { ...video, channelThumbnails: [{ url: "https://yt3.ggpht.com/abc=s88", width: 88, height: 88 }] };
  const row = search.renderVideoRow(v, { eager: true, priority: true });
  assert.ok(row.includes("yt-chan-ava") && row.includes("yt-row-ava"), "real channel avatar, not initial disc");
  assert.ok(row.includes('loading="eager"') && row.includes('fetchpriority="high"'));
  assert.ok(row.includes("data-thumb-fallback"), "ytimg fallback chain present");
  const noThumb = search.renderVideoRow({ ...video, thumbnails: [] }, { eager: true });
  assert.ok(noThumb.includes("https://i.ytimg.com/vi/abc123/hqdefault.jpg"), "derived ytimg when backend thumb missing");
  const page = search.renderSearchPage({ videos: Array.from({ length: 10 }, (_, i) => ({ ...v, id: `sv${i}` })), channels: [], playlists: [] }, "q");
  assert.equal((page.match(/loading="eager"/g) || []).length >= 8, true);
});

test("search cache: instant repeat, prefetch dedupe, signature", async () => {
  const page = { videos: [{ id: "a" }], channels: [], playlists: [], continuation: null };
  search.rememberSearchPage("Hostel", {}, page, 1000);
  assert.equal(search.cachedSearchPage("hostel", {}, 2000), page);
  assert.equal(search.cachedSearchPage("hostel", {}, 1000 + search.SEARCH_CACHE_TTL_MS + 1), null);
  let calls = 0;
  const api = { search: async () => { calls++; return page; } };
  await Promise.all([search.prefetchSearch(api, "prefetch-q"), search.prefetchSearch(api, "prefetch-q")]);
  assert.equal(calls, 1);
  assert.equal(search.cachedSearchPage("prefetch-q", {}), page);
  assert.equal(search.searchPageSignature(page), search.searchPageSignature({ ...page }));
  assert.notEqual(search.searchPageSignature(page), search.searchPageSignature({ videos: [{ id: "b" }] }));
});

// --- audit fix: reseed duplicates, chain-cap stall, skeleton lines ---
test("audit reseed: ids still in DOM are never repainted, fresh seed instead", () => {
  const domIds = mkVideos("top-", 39).map((v) => v.id);
  const state = {
    seen: new Set(domIds), continuation: null,
    rhythm: home.createFeedRhythm(), usedTokens: new Set(["F6"]),
  };
  home.markSeen(state.rhythm, state, domIds);
  // Whole seed (39 ids) still in the DOM, token already used:
  // the old relax repainted all 39 as visible duplicates.
  const suppressed = home.mergeReseedPage(
    state,
    { shelves: [{ title: "", videos: mkVideos("top-", 39) }], continuation: "F6" },
    domIds,
  );
  assert.equal(suppressed.added, 0);
  assert.equal(suppressed.relaxed, false);
  assert.equal(suppressed.needsFreshSeed, true);
  assert.equal(suppressed.suppressedDom, 39);
  assert.equal(state.continuation, null);
  // Seen/rhythm/usedTokens untouched: the next fresh fetch
  // dedupes against the same history.
  assert.equal(state.seen.size, 39);
  assert.ok(state.usedTokens.has("F6"));
  // Anti-starvation is a fresh-seed fetch, bounded, then button.
  assert.equal(home.nextLoadAction({
    painted: false, continuation: null, emptyStreak: 1,
    sentinelNear: true, reseedStreak: home.MAX_RESEED_STREAK, suppressedStreak: 1,
  }), "reseed");
  assert.equal(home.nextLoadAction({
    painted: false, continuation: null, emptyStreak: 1,
    sentinelNear: true, suppressedStreak: home.MAX_SUPPRESSED_RESEEDS,
  }), "button");
  // The fresh fetch rotates: new ids paint, DOM ids still suppressed.
  const fresh = home.mergeReseedPage(
    state,
    { shelves: [{ title: "", videos: [...mkVideos("top-", 4), ...mkVideos("new-", 8)] }], continuation: "F7" },
    domIds,
  );
  assert.deepEqual(fresh.shelves[0].videos.map((v) => v.id), mkVideos("new-", 8).map((v) => v.id));
  assert.equal(state.continuation, "F7");
});

test("audit reseed: relaxed epoch paints only ids no longer in DOM", () => {
  const domIds = mkVideos("top-", 10).map((v) => v.id);
  const seenIds = [...domIds, ...mkVideos("gone-", 6).map((v) => v.id)];
  const state = {
    seen: new Set(seenIds), continuation: null,
    rhythm: home.createFeedRhythm(), usedTokens: new Set(["F6"]),
  };
  const relaxed = home.mergeReseedPage(
    state,
    { shelves: [{ title: "", videos: [...mkVideos("top-", 10), ...mkVideos("gone-", 6)] }], continuation: "F6" },
    domIds,
  );
  assert.equal(relaxed.relaxed, true);
  assert.equal(relaxed.added, 6);
  assert.deepEqual(relaxed.shelves[0].videos.map((v) => v.id), mkVideos("gone-", 6).map((v) => v.id));
  // New epoch still dedupes DOM ids on later pages.
  const again = home.mergeHomePage(
    state,
    { shelves: [{ title: "", videos: mkVideos("top-", 10) }], continuation: "F8" },
    "F6",
  );
  assert.equal(again.added, 0);
});

test("audit chain cap: user scroll resets streak and auto-continues", () => {
  const state = { chainStreak: home.MAX_CHAIN_PAGES, chainCapped: false, emptyStreak: 2, reseedStreak: 1, suppressedStreak: 1 };
  // Scrolling during the chain: fresh budget, no cap stall.
  assert.equal(home.noteUserScroll(state), false);
  assert.equal(state.chainStreak, 0);
  assert.equal(home.nextLoadAction({
    painted: true, continuation: "T", emptyStreak: 0,
    sentinelNear: true, chainStreak: state.chainStreak,
  }), "chain");
  // Cap already stalled (button showing): scroll clears every
  // streak like the button click and reports auto-continue.
  state.chainStreak = home.MAX_CHAIN_PAGES;
  state.chainCapped = true;
  assert.equal(home.noteUserScroll(state), true);
  assert.deepEqual(
    [state.chainStreak, state.emptyStreak, state.reseedStreak, state.suppressedStreak, state.chainCapped],
    [0, 0, 0, 0, false],
  );
  assert.equal(home.noteUserScroll(null), false);
});

test("audit skeleton: text lines carry a visible wash in both themes", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./yt.css", import.meta.url), "utf8");
  assert.match(css, /\.yt-home \.sk-line,\s*\.yt-feed-skeleton \.sk-line,\s*\.yt-boot-splash \.sk-line \{\s*background: linear-gradient\(100deg, rgb\(24 18 34 \/ 0\.17\)/);
  assert.match(css, /\[data-theme="dark"\] \.yt-home \.sk-line,[\s\S]*?rgb\(255 255 255 \/ 0\.26\)/);
  // The near-invisible dark-only 0.13 line rule is gone.
  assert.doesNotMatch(css, /\.yt-feed-skeleton \.sk-line \{ background: rgb\(255 255 255 \/ 0\.13\)/);
  // Empty lines collapsed to 0px in the flex card-text column:
  // skeleton text takes the card width, lines get real widths.
  assert.match(css, /\.yt-card\.sk \.yt-card-text \{ flex: 1 1 auto; \}/);
  assert.match(css, /\.yt-home \.sk-line, \.yt-feed-skeleton \.sk-line, \.yt-boot-splash \.sk-line \{ width: 100%; \}/);
  assert.match(css, /\.hero\.sk \.hero-info \{ width: min\(720px, calc\(100% - 190px\)\); \}/);
});
