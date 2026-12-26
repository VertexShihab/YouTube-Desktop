// Node tests for yt-shorts.js pure helpers + slide rendering.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const audioEvents = [];
globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: (e) => { audioEvents.push(e); return true; },
};
globalThis.document = {
  documentElement: { dataset: {}, classList: { add: () => {}, remove: () => {}, contains: () => false }, style: { setProperty: () => {}, removeProperty: () => {} }, setAttribute: () => {}, removeAttribute: () => {} },
  body: { classList: { toggle: () => {}, contains: () => false } },
};
const shorts = await import("./yt-shorts.js");
const chrome = await import("./yt-chrome.js");

test("formatCountLabel groups small, compacts large, passes served text", () => {
  assert.equal(shorts.formatCountLabel(1086), "1,086");
  assert.equal(shorts.formatCountLabel(342000), "342K");
  assert.equal(shorts.formatCountLabel(1200000), "1.2M");
  assert.equal(shorts.formatCountLabel("342K"), "342K");
  assert.equal(shorts.formatCountLabel(""), "");
  assert.equal(shorts.formatCountLabel(null), "");
});

test("searchChipFor prefers the served query, else title search", () => {
  assert.deepEqual(
    shorts.searchChipFor({ searchQuery: "iron man 2 arc reactor scene", title: "Tony" }),
    { query: "iron man 2 arc reactor scene", label: 'Search "iron man 2 arc reactor scene"', served: true }
  );
  const derived = shorts.searchChipFor({ title: '"Tony\'s greatest Creation" #ironman #tony' });
  assert.equal(derived.served, false);
  assert.ok(!derived.query.includes("#"));
  assert.equal(shorts.searchChipFor({ title: "" }), null);
});

test("pickShortStream targets 720p portrait, progressive wins ties", () => {
  const streams = [
    { kind: "dash_pair", url: "d1920", height: 1920 },
    { kind: "dash_pair", url: "d1280", height: 1280 },
    { kind: "progressive", url: "p640", height: 640 },
    { kind: "hls", url: "h", height: 1280 },
  ];
  assert.equal(shorts.pickShortStream(streams).url, "d1280");
  assert.equal(
    shorts.pickShortStream([...streams, { kind: "progressive", url: "p1280", height: 1280 }]).url,
    "p1280"
  );
  assert.equal(shorts.pickShortStream([{ kind: "dash_pair", url: "big", height: 1920 }]).url, "big");
  assert.equal(shorts.pickShortStream([]), null);
  assert.equal(shorts.pickShortStream([{ kind: "progressive", url: "", height: 640 }]), null);
});

test("mergeShortDetail fills from overlay then watch, never invents", () => {
  const merged = shorts.mergeShortDetail(
    { id: "s1" },
    { id: "s1", channelHandle: "@chan", likeCount: "342K", subscribed: false, searchQuery: "q" },
    {
      details: { title: "Title", channelId: "UC1", channelName: "Chan", likeCount: 999, viewCount: 5000 },
      commentsContinuation: "CMT",
    }
  );
  assert.equal(merged.title, "Title");
  assert.equal(merged.channelHandle, "@chan");
  assert.equal(merged.likeCount, "342K"); // served label beats raw number
  assert.equal(merged.subscribed, false);
  assert.equal(merged.commentsContinuation, "CMT");
  const bare = shorts.mergeShortDetail({ id: "s2" }, null, null);
  assert.equal(bare.subscribed, null);
  assert.equal(bare.likeCount, "");
});

test("dedupeAppend drops repeats and id-less items", () => {
  const added = shorts.dedupeAppend(
    [{ id: "a" }],
    [{ id: "a" }, { id: "b" }, { id: "" }, { videoId: "c" }, { id: "b" }]
  );
  assert.deepEqual(added.map((x) => x.id), ["b", "c"]);
});

test("indexForKey snaps and clamps", () => {
  assert.equal(shorts.indexForKey("ArrowDown", 0, 5), 1);
  assert.equal(shorts.indexForKey("ArrowDown", 4, 5), 4);
  assert.equal(shorts.indexForKey("ArrowUp", 0, 5), 0);
  assert.equal(shorts.indexForKey("k", 3, 5), 2);
  assert.equal(shorts.indexForKey("x", 3, 5), null);
  assert.equal(shorts.indexForKey("ArrowDown", 0, 0), null);
});

test("renderShortSlide has rail counts, channel, subscribe, chip, progress", () => {
  const html = shorts.renderShortSlide({
    id: "s1",
    title: "Tony's greatest Creation",
    channelId: "UC9",
    channelHandle: "@IndxKhaleesi",
    channelName: "Khaleesi Clips",
    likeCount: "342K",
    commentCount: "1,086",
    searchQuery: "iron man 2 arc reactor scene",
    subscribed: false,
    thumbnails: [{ url: "https://i.ytimg.com/vi/s1/oardefault.jpg", width: 405, height: 720 }],
  }, { active: true });
  assert.ok(html.includes("yt-short-slide loading active"));
  assert.ok(html.includes('data-short-action="like"'));
  assert.ok(html.includes("342K"));
  assert.ok(html.includes('data-short-action="dislike"'));
  assert.ok(html.includes('data-short-action="comments"'));
  assert.ok(html.includes("1,086"));
  assert.ok(html.includes('data-short-action="save"'));
  assert.ok(html.includes('data-short-action="share"'));
  assert.ok(html.includes("@IndxKhaleesi"));
  assert.ok(html.includes('href="#/channel/UC9"'));
  assert.ok(html.includes(">Subscribe</button>"));
  assert.ok(html.includes("Search &quot;iron man 2 arc reactor scene&quot;"));
  assert.ok(html.includes("data-short-progress"));
  assert.ok(html.includes('data-short-action="mute"'));
  assert.ok(html.includes("loop"));
  // No emoji anywhere in the slide.
  assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(html));
});

test("renderShortsPlayer shell has feed, nav and comments panel", () => {
  const html = shorts.renderShortsPlayer([{ id: "a", title: "A" }, { id: "b", title: "B" }]);
  assert.ok(html.includes("yt-shorts-feed"));
  assert.equal((html.match(/yt-short-slide/g) || []).length >= 2, true);
  assert.ok(html.includes('data-shorts-nav="next"'));
  assert.ok(html.includes("yt-shorts-comments"));
});

test("slide paints poster + spinner in loading state, never black", () => {
  const html = shorts.renderShortSlide({ id: "s9", title: "T" }, { active: true });
  assert.ok(html.includes("yt-short-slide loading active"));
  // No served thumbnails: portrait poster derived from the id.
  assert.ok(html.includes('class="yt-short-poster" src="https://i.ytimg.com/vi/s9/sardefault.jpg"'));
  assert.ok(html.includes('poster="https://i.ytimg.com/vi/s9/sardefault.jpg"'));
  assert.ok(html.includes('class="yt-short-spinner"'));
  assert.ok(html.includes('loading="eager"'));
  assert.ok(html.includes('fetchpriority="high"'));
});

test("player preloads posters for active + next, lazy beyond", () => {
  const html = shorts.renderShortsPlayer([{ id: "a" }, { id: "b" }, { id: "c" }]);
  assert.equal((html.match(/loading="eager"/g) || []).length, 2);
  assert.equal((html.match(/loading="lazy"/g) || []).length >= 1, true);
});

test("channel avatar is an initial disc, never '?'", () => {
  const seedOnly = shorts.renderShortSlide({ id: "s1" });
  assert.ok(!seedOnly.includes(">?<"));
  assert.ok(seedOnly.includes("yt-short-ava yt-initial"));
  assert.ok(seedOnly.includes(">Y</span>")); // neutral disc until detail lands
  assert.ok(shorts.avatarHtml({ channelHandle: "@khaleesi" }).includes(">K</span>"));
  assert.ok(shorts.avatarHtml({ channelName: "Chan" }).includes(">C</span>"));
  const img = shorts.avatarHtml({ channelThumbnails: [{ url: "https://i/a.jpg", width: 88, height: 88 }] });
  assert.ok(img.includes('<img class="yt-short-ava" src="https://i/a.jpg"'));
});

test("single audio source: claim dispatches owner, pause is safe with no session", () => {
  audioEvents.length = 0;
  chrome.claimAudio("shorts");
  assert.equal(audioEvents.length, 1);
  assert.equal(audioEvents[0].type, chrome.AUDIO_OWNER_EVENT);
  assert.equal(audioEvents[0].detail.owner, "shorts");
  // Player never built in this harness: pausing must not build or throw.
  assert.equal(chrome.pauseSessionAudio(), false);
});

test("fix3 poster chain: portrait derived first, landscape backend last", () => {
  const cands = shorts.posterCandidates({
    id: "abc123XYZ_-",
    thumbnails: [{ url: "https://i/land.jpg", width: 720, height: 404 }],
  });
  assert.equal(cands[0], "https://i.ytimg.com/vi/abc123XYZ_-/sardefault.jpg");
  assert.ok(cands.includes("https://i.ytimg.com/vi/abc123XYZ_-/oardefault.jpg"));
  assert.equal(cands[cands.length - 1], "https://i/land.jpg");
  const portrait = shorts.posterCandidates({
    id: "abc123XYZ_-",
    thumbnails: [{ url: "https://i/port.jpg", width: 405, height: 720 }],
  });
  assert.equal(portrait[0], "https://i/port.jpg");
  const html = shorts.renderShortSlide({ id: "abc123XYZ_-", title: "T" }, { active: true });
  assert.ok(html.includes("data-poster-chain="));
});

test("fix3 band crop: low-detail top/bottom bands scale, normal frame 1", () => {
  const rows = [
    ...Array(12).fill(4),      // red blur band
    ...Array(40).fill(900),    // content
    ...Array(12).fill(4),      // red blur band
  ];
  const scale = shorts.cropScaleFromRowVariance(rows);
  assert.ok(scale > 1.4 && scale <= 1.65, `scale ${scale}`);
  assert.equal(shorts.cropScaleFromRowVariance(Array(64).fill(900)), 1);
  assert.equal(shorts.cropScaleFromRowVariance([]), 1);
});

test("fix4 cropFromRows: saturated blurred bands crop with origin, sky does not", () => {
  const band = { variance: 12, gradient: 0.5, r: 190, g: 24, b: 30 }; // blurred red
  const content = { variance: 2400, gradient: 8, r: 90, g: 150, b: 190 };
  const rows = [...Array(18).fill(band), ...Array(60).fill(content), ...Array(18).fill(band)];
  const crop = shorts.cropFromRows(rows);
  assert.ok(crop.scale > 1.55 && crop.scale < 1.7, `scale ${crop.scale}`);
  assert.ok(Math.abs(crop.originY - 50) < 3, `origin ${crop.originY}`);
  // Asymmetric: top band only -> scale about the bottom edge
  // (origin 100%) so the kept region maps onto the stage.
  const asym = shorts.cropFromRows([...Array(20).fill(band), ...Array(76).fill(content)]);
  assert.ok(asym.scale > 1.2 && asym.originY > 90, `asym ${JSON.stringify(asym)}`);
  const asymBottom = shorts.cropFromRows([...Array(76).fill(content), ...Array(20).fill(band)]);
  assert.ok(asymBottom.scale > 1.2 && asymBottom.originY < 10, `asymBottom ${JSON.stringify(asymBottom)}`);
  // Smooth unsaturated sky at the edges is content, not a band.
  const sky = { variance: 30, gradient: 0.8, r: 150, g: 175, b: 205 };
  const skyRows = [...Array(18).fill(sky), ...Array(60).fill(content), ...Array(18).fill(sky)];
  assert.equal(shorts.cropFromRows(skyRows).scale, 1);
  // Black bars crop too.
  const black = { variance: 2, gradient: 0.2, r: 4, g: 4, b: 5 };
  const blackCrop = shorts.cropFromRows([...Array(16).fill(black), ...Array(64).fill(content), ...Array(16).fill(black)]);
  assert.ok(blackCrop.scale > 1.45, `black scale ${blackCrop.scale}`);
  // Normal detailed frame: no crop.
  assert.equal(shorts.cropFromRows(Array(96).fill(content)).scale, 1);
});

test("fix4 isProxyMediaUrl only matches loopback proxy paths", () => {
  assert.equal(shorts.isProxyMediaUrl("http://127.0.0.1:53112/media?u=https%3A%2F%2Fx"), true);
  assert.equal(shorts.isProxyMediaUrl("http://127.0.0.1:53112/hls?u=x"), true);
  assert.equal(shorts.isProxyMediaUrl("https://rr1---sn.googlevideo.com/videoplayback?x=1"), false);
  assert.equal(shorts.isProxyMediaUrl("http://127.0.0.1:8945/baked.mp4"), false);
  assert.equal(shorts.isProxyMediaUrl(""), false);
  assert.equal(shorts.isProxyMediaUrl("not a url"), false);
});

test("fix4 skeleton slide is full player geometry, crop rides first paint", () => {
  const skel = shorts.renderShortSlide({});
  assert.ok(skel.includes("is-skeleton"));
  assert.ok(skel.includes("no-poster"));
  assert.ok(skel.includes("yt-short-rail"));
  assert.ok(skel.includes("yt-short-bottom"));
  assert.ok(skel.includes("yt-short-chip"));
  assert.ok(skel.includes("chip-empty")); // chip slot reserved, pill hidden
  const cropped = shorts.renderShortSlide({ id: "abc123XYZ_-", title: "T", cropScale: 1.61, cropOriginY: 51.4 }, { active: true });
  assert.ok(cropped.includes("--short-crop:1.6100"));
  assert.ok(cropped.includes("--short-crop-origin:51.4%"));
  assert.ok(cropped.includes('decoding="sync"')); // active poster
  const player = shorts.renderShortsPlayer([{ id: "a" }, { id: "b" }, { id: "c" }], { startIndex: 1 });
  assert.ok(player.includes('data-short-id="b"'));
  assert.equal((player.match(/yt-short-slide loading active/g) || []).length, 1);
});

/* ---- launch rotation: same first reel on every app reopen ---- */

function fakeStore() {
  const map = new Map();
  return {
    map,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}
const launchFeed = () =>
  Array.from({ length: 20 }, (_, i) => ({
    id: `reel${String(i).padStart(2, "0")}`,
    title: `Reel ${i}`,
    thumbnails: [{ url: `https://i.ytimg.com/vi/reel${i}/oardefault.jpg`, width: 405, height: 720 }],
  }));

test("launch rotation: 5 launches on the same cached feed open on 5 different reels", () => {
  const store = fakeStore();
  const feed = launchFeed();
  const firsts = [];
  // Deterministic rolls, including repeats: memory, not luck,
  // must keep consecutive openers apart.
  const rolls = [0.42, 0.42, 0.9, 0.42, 0.05];
  for (let launch = 0; launch < 5; launch++) {
    const rotation = shorts.createShortsLaunchRotation({
      store,
      random: () => rolls[launch],
      incognito: () => false,
    });
    const rotated = rotation.rotate(feed);
    firsts.push(rotated[0].id);
    // Whole list rotated, nothing dropped/duplicated: the
    // next-scroll sequence differs from last launch's too.
    assert.equal(rotated.length, feed.length);
    assert.deepEqual([...rotated.map((x) => x.id)].sort(), feed.map((x) => x.id).sort());
    const at = feed.findIndex((x) => x.id === rotated[0].id);
    assert.deepEqual(
      rotated.map((x) => x.id),
      [...feed.slice(at), ...feed.slice(0, at)].map((x) => x.id)
    );
    // Opener stays inside the head window.
    assert.ok(at < shorts.SHORTS_ROTATE_WINDOW, `offset ${at}`);
  }
  assert.equal(new Set(firsts).size, 5, `firsts ${firsts.join(",")}`);
  for (let i = 1; i < firsts.length; i++) assert.notEqual(firsts[i], firsts[i - 1]);
  const persisted = shorts.readShortsLaunchState(store);
  assert.equal(persisted.count, 5);
  assert.equal(persisted.lastFirstId, firsts[4]);
  assert.deepEqual(persisted.recentFirstIds, [...firsts].reverse());
});

test("launch rotation: first launch with the fix already skips the stale head", () => {
  const store = fakeStore();
  const feed = launchFeed();
  const first = shorts.createShortsLaunchRotation({ store, random: () => 0.9, incognito: () => false });
  const firstId = first.rotate(feed)[0].id;
  assert.notEqual(firstId, feed[0].id);
  const second = shorts.createShortsLaunchRotation({ store, random: () => 0.9, incognito: () => false });
  assert.notEqual(second.rotate(feed)[0].id, firstId);
});

test("launch rotation: same-session reopen keeps position, never re-rotates", () => {
  const store = fakeStore();
  shorts.writeShortsLaunchState({ count: 3, recentFirstIds: ["reel00"], lastFirstId: "reel00" }, store);
  const rotation = shorts.createShortsLaunchRotation({ store, random: () => 0.5, incognito: () => false });
  const feed = launchFeed();
  const opened = rotation.rotate(feed);
  assert.notEqual(opened[0].id, "reel00");
  // User scrolled to index 3, left Shorts, reopened in the same
  // session: a refresh fetch must come back untouched and the
  // resumed slide is still index 3.
  const refresh = rotation.rotate(feed);
  assert.equal(refresh, feed);
  const html = shorts.renderShortsPlayer(opened, { startIndex: 3 });
  assert.equal((html.match(/yt-short-slide loading active/g) || []).length, 1);
  const activeAt = html.indexOf("yt-short-slide loading active");
  assert.ok(html.slice(activeAt, activeAt + 200).includes(`data-short-id="${opened[3].id}"`));
  // Only one launch was recorded despite the second call.
  assert.equal(shorts.readShortsLaunchState(store).count, 4);
});

test("launch rotation: rotated opener paints its poster instantly", () => {
  const store = fakeStore();
  shorts.writeShortsLaunchState({ count: 1, recentFirstIds: ["reel00"], lastFirstId: "reel00" }, store);
  const rotation = shorts.createShortsLaunchRotation({ store, random: () => 0.5, incognito: () => false });
  const rotated = rotation.rotate(launchFeed());
  const opener = rotated[0];
  assert.notEqual(opener.id, "reel00");
  const html = shorts.renderShortsPlayer(rotated, { startIndex: 0 });
  const slideStart = html.indexOf('<section class="yt-short-slide');
  const firstSlide = html.slice(slideStart, html.indexOf("<section", slideStart + 1));
  assert.ok(firstSlide.includes("loading active"));
  assert.ok(firstSlide.includes(`data-short-id="${opener.id}"`));
  // Poster is in the first paint, eager + high priority + sync
  // decode, and it is the rotated opener's own poster.
  assert.ok(firstSlide.includes(`class="yt-short-poster" src="${shorts.posterUrl(opener)}"`));
  assert.ok(firstSlide.includes('loading="eager"'));
  assert.ok(firstSlide.includes('fetchpriority="high"'));
  assert.ok(firstSlide.includes('decoding="sync"'));
});

test("launch rotation: tiny feeds alternate, single/empty stay put, incognito persists nothing", () => {
  const two = [{ id: "a" }, { id: "b" }];
  let state = null;
  const seq = [];
  for (let i = 0; i < 4; i++) {
    const r = shorts.rotateShortsForLaunch(two, state || { count: 0, recentFirstIds: [] }, () => 0.5);
    seq.push(r.firstId);
    state = r.state;
  }
  assert.deepEqual(seq, ["b", "a", "b", "a"]);
  assert.equal(shorts.rotateShortsForLaunch([{ id: "x" }], state, () => 0.5).firstId, "x");
  assert.deepEqual(shorts.rotateShortsForLaunch([], state).items, []);
  // Corrupt persisted state is ignored, not fatal.
  const store = fakeStore();
  store.setItem(shorts.SHORTS_LAUNCH_KEY, "{nope");
  assert.deepEqual(shorts.readShortsLaunchState(store).recentFirstIds, []);
  // Incognito: varies the opener, writes nothing.
  const privStore = fakeStore();
  const priv = shorts.createShortsLaunchRotation({ store: privStore, random: () => 0.5, incognito: () => true });
  assert.notEqual(priv.rotate(launchFeed())[0].id, "reel00");
  assert.equal(privStore.map.size, 0);
});

test("launch rotation: idle prefetch warms the rotated opener, not the feed head", async () => {
  const store = fakeStore();
  const feed = launchFeed();
  shorts.writeShortsLaunchState(
    { count: 2, recentFirstIds: [feed[0].id], lastFirstId: feed[0].id },
    store
  );
  const prevStorage = globalThis.localStorage;
  const prevImage = globalThis.Image;
  const warmedSrcs = [];
  globalThis.localStorage = store;
  globalThis.Image = class {
    set src(url) {
      warmedSrcs.push(url);
      queueMicrotask(() => this.onerror?.());
    }
  };
  try {
    const api = {
      shortsFeed: async () => ({ items: feed, continuation: "NEXT" }),
      watch: async () => ({ streams: [{ kind: "progressive", url: "https://v/x.mp4", height: 1280 }] }),
    };
    assert.equal(await shorts.prefetchShortsIdle(api), true);
    const stats = shorts.shortsCacheStats();
    assert.equal(stats.launchRotated, true);
    assert.notEqual(stats.feedActiveId, feed[0].id);
    assert.equal(stats.feedActiveId, stats.launchFirstId);
    // The rotated opener's poster was warmed during prefetch, so
    // the first sidebar open paints it instantly.
    const opener = feed.find((x) => x.id === stats.feedActiveId);
    assert.ok(warmedSrcs.includes(shorts.posterUrl(opener)), warmedSrcs.join(" "));
    // Launch recorded for the next app start.
    assert.equal(shorts.readShortsLaunchState(store).lastFirstId, stats.feedActiveId);
    assert.equal(shorts.readShortsLaunchState(store).count, 3);
  } finally {
    globalThis.localStorage = prevStorage;
    if (prevImage === undefined) delete globalThis.Image;
    else globalThis.Image = prevImage;
  }
});
