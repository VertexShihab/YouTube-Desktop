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

/* ---- ambient colour: AniFam backdrop/tint from the thumbnail ---- */

const tick = () => new Promise((r) => setTimeout(r, 0));
function ambientRig() {
  const paints = [];
  const sampled = [];
  const ambient = shorts.createShortsAmbient({
    cache: new Map(),
    resolvePoster: async (item) => `https://i.ytimg.com/vi/${item.id}/oardefault.jpg`,
    sample: async (poster, item) => {
      sampled.push(item.id);
      return { accent: `#${item.id.repeat(6).slice(0, 6)}`, brightness: 0.4, colour: 0.8 };
    },
    paint: (item, poster, palette) => paints.push({ id: item.id, poster, accent: palette.accent }),
  });
  return { ambient, paints, sampled };
}

test("ambient: active Short paints backdrop poster + sampled tint once, deduped", async () => {
  const { ambient, paints } = ambientRig();
  ambient.show({ id: "a", title: "A" });
  ambient.show({ id: "a", title: "A" }); // same active: no repaint
  await tick();
  assert.deepEqual(paints, [
    { id: "a", poster: "https://i.ytimg.com/vi/a/oardefault.jpg", accent: "#aaaaaa" },
  ]);
  assert.equal(ambient.paintedId, "a");
  ambient.show({}); // skeleton: nothing to paint
  await tick();
  assert.equal(paints.length, 1);
});

test("ambient: preloaded next paints from cache on snap, no resample", async () => {
  const { ambient, paints, sampled } = ambientRig();
  ambient.show({ id: "a", title: "A" });
  ambient.preload({ id: "b", title: "B" }); // neighbour, ahead of the snap
  ambient.preload({ id: "b", title: "B" });
  await tick();
  assert.deepEqual(paints.map((p) => p.id), ["a"]); // preload never paints
  ambient.show({ id: "b", title: "B" });
  await tick();
  assert.deepEqual(paints.map((p) => p.id), ["a", "b"]);
  assert.deepEqual(sampled, ["a", "b"]); // b sampled once, during preload
  // Back to prev: also cached, still no resample.
  ambient.show({ id: "a", title: "A" });
  await tick();
  assert.deepEqual(paints.map((p) => p.id), ["a", "b", "a"]);
  assert.deepEqual(sampled, ["a", "b"]);
});

test("ambient: slow sample for a skipped Short never paints over the current", async () => {
  const paints = [];
  const gates = new Map();
  const ambient = shorts.createShortsAmbient({
    cache: new Map(),
    resolvePoster: async (item) => `p/${item.id}`,
    sample: (poster, item) => new Promise((resolve) => {
      gates.set(item.id, () => resolve({ accent: "#123456", brightness: 0.3 }));
    }),
    paint: (item) => paints.push(item.id),
  });
  ambient.show({ id: "a" });
  ambient.show({ id: "b" }); // fast snap before a sampled
  await tick();
  gates.get("b")();
  await tick();
  gates.get("a")(); // late: must be dropped
  await tick();
  assert.deepEqual(paints, ["b"]);
});

test("ambient: dispose drops a pending paint (leaving Shorts)", async () => {
  const paints = [];
  let release;
  const ambient = shorts.createShortsAmbient({
    cache: new Map(),
    resolvePoster: async () => "p/a",
    sample: () => new Promise((resolve) => { release = () => resolve({ accent: "#123456" }); }),
    paint: (item) => paints.push(item.id),
  });
  ambient.show({ id: "a" });
  await tick();
  ambient.dispose();
  release();
  await tick();
  assert.deepEqual(paints, []);
});

test("ambient: poster resolution walks the chain to the first loadable variant", async () => {
  const tried = [];
  const warm = async (url) => {
    tried.push(url);
    return url.endsWith("oardefault.jpg"); // sardefault 404s on this Short
  };
  const poster = await shorts.resolveAmbientPoster({ id: "abc123XYZ_-" }, warm);
  assert.equal(poster, "https://i.ytimg.com/vi/abc123XYZ_-/oardefault.jpg");
  assert.ok(tried[0].endsWith("sardefault.jpg"));
  const none = await shorts.resolveAmbientPoster({ id: "abc123XYZ_-" }, async () => false);
  assert.equal(none, "");
});

test("ambient: no loadable poster paints tint-only fallback and retries later", async () => {
  const paints = [];
  let posterReady = false;
  const ambient = shorts.createShortsAmbient({
    cache: new Map(),
    resolvePoster: async () => (posterReady ? "p/a" : ""),
    sample: async () => ({ accent: "#445566", brightness: null }),
    paint: (item, poster, palette) => paints.push({ poster, accent: palette.accent }),
  });
  ambient.show({ id: "a", title: "A" });
  await tick();
  assert.deepEqual(paints, [{ poster: "", accent: "#445566" }]);
  posterReady = true;
  ambient.show({ id: "a", title: "A" }); // same Short, retry allowed
  await tick();
  assert.deepEqual(paints[1], { poster: "p/a", accent: "#445566" });
});

test("ambient: side space stays transparent, rail contrast rules in both themes", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./styles-shorts-subs.css", import.meta.url), "utf8");
  // The backdrop fills the sides: player + slide paint nothing.
  assert.ok(/\.yt-shorts-player \{[^}]*background: transparent/.test(css));
  assert.ok(/\.yt-short-slide \{[^}]*background: transparent/.test(css));
  // Rail/nav stay opaque cards with separation from the ambient.
  assert.ok(/\.yt-short-rail-btn \{[^}]*background: var\(--card\)/.test(css));
  assert.ok(css.includes("box-shadow: 0 6px 18px rgb(0 0 0 / 0.35)"));
  // Counts on the ambient: dark shadow in dark, white lift in light.
  assert.ok(css.includes("text-shadow: 0 1px 8px rgb(0 0 0 / 0.55)"));
  assert.ok(css.includes('[data-theme="light"] .yt-short-rail-count'));
  assert.ok(css.includes("text-shadow: 0 1px 6px rgb(255 255 255 / 0.65)"));
});

test("ambient: real thumbnail arriving after seeded fallback re-resolves same id", async () => {
  const paints = [];
  let releaseDerived;
  const ambient = shorts.createShortsAmbient({
    cache: new Map(),
    resolvePoster: (item) => item.thumbnails?.length
      ? Promise.resolve(item.thumbnails[0].url)
      : new Promise((resolve) => { releaseDerived = () => resolve(""); }),
    sample: async (poster) => ({ accent: poster ? "#72dcd4" : "#762cdd", brightness: 0.4 }),
    paint: (item, poster, palette) => paints.push({ poster, accent: palette.accent }),
  });
  // Seeded open, no remembered poster: derived chain pending.
  ambient.show({ id: "abc123XYZ_-", title: "Seed" });
  // Feed merge brings the real thumbnail while derived is pending:
  // same id must NOT dedupe against the pending fallback entry.
  ambient.show({
    id: "abc123XYZ_-", title: "Seed",
    thumbnails: [{ url: "https://i/real.jpg", width: 405, height: 720 }],
  });
  await tick();
  releaseDerived(); // late fallback: dropped by sequence
  await tick();
  assert.deepEqual(paints, [{ poster: "https://i/real.jpg", accent: "#72dcd4" }]);
});

test("ambient: hung poster candidate times out down the chain", async () => {
  const warm = (url) => url.endsWith("sardefault.jpg")
    ? new Promise(() => {}) // hangs
    : Promise.resolve(url.endsWith("oardefault.jpg"));
  const poster = await shorts.resolveAmbientPoster({ id: "abc123XYZ_-" }, warm, "high", 20);
  assert.equal(poster, "https://i.ytimg.com/vi/abc123XYZ_-/oardefault.jpg");
});

test("audio gate: Shorts audio held until first presented frame, no restart seek", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./yt-shorts.js", import.meta.url), "utf8");
  // playSlide must not start audio before the gate opens.
  assert.match(src, /const gateOpen = slide\.dataset\.frameGate === "open"/);
  assert.match(src, /Held silent at the video's timestamp/);
  // Gate opens from the presented-frame callback, aligning once.
  assert.match(src, /function openShortAudio\(slide\)/);
  assert.match(src, /openShortAudio\(slide\);\r?\n      const item = items\.find/);
  // Drift correction (the restart seek) only runs after the gate.
  assert.match(src, /slide\.dataset\.frameGate === "open" &&\r?\n          !video\.paused/);
});

test("audio gate: watch player holds audio until first presented frame", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./yt-player.js", import.meta.url), "utf8");
  assert.match(src, /const holdAudioUntilFrame = \(\) => \{/);
  assert.match(src, /if \(!audioGateOpen\) \{ holdAudioUntilFrame\(\); return; \}/);
  assert.match(src, /videoEl\.requestVideoFrameCallback\(\(\) => openAudioGate\(\)\)/);
  // Switch resume catches the video up to playing audio, never back.
  assert.match(src, /const resumeTarget = \(at\) => \{/);
  assert.match(src, /seekBoth\(resumeTarget\(at\)\)/);
});

test("replay overlay is transparent glass, no solid disc", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./styles-r22-player.css", import.meta.url), "utf8");
  const block = css.match(/\.p-replay \{([^}]*)\}/)[1];
  assert.match(block, /background: transparent/);
  assert.match(block, /box-shadow: none/);
  assert.doesNotMatch(block, /rgba\(12, 10, 14/);
  assert.match(css, /\.p-replay:hover \{[^}]*rgba\(255, 255, 255, 0\.10\)/);
});

// --- audit fix (static): preload prev, crop range, avatar, seed poster ---
test("audit shorts: preload includes prev, crop analysis covers i-1..i+2", async () => {
  assert.deepEqual(shorts.preloadIndices(0, 10), [1, 2]);
  assert.deepEqual(shorts.preloadIndices(1, 10), [0, 2, 3]);
  assert.deepEqual(shorts.preloadIndices(5, 10), [4, 6, 7]);
  assert.deepEqual(shorts.preloadIndices(9, 10), [8]);
  assert.deepEqual(shorts.analyzeIndices(0, 10), [0, 1, 2]);
  assert.deepEqual(shorts.analyzeIndices(5, 10), [4, 5, 6, 7]);
  assert.deepEqual(shorts.analyzeIndices(9, 10), [8, 9]);
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./yt-shorts.js", import.meta.url), "utf8");
  // preloadAround drives poster warm + stream attach for prev too.
  assert.match(src, /for \(const k of preloadIndices\(i, items\.length\)\) \{[\s\S]*?warmPoster\(posterUrl\(items\[k\]\), "high"\);\s*attach\(k, \{ preloadOnly: true \}\);/);
  assert.match(src, /for \(const k of analyzeIndices\(i, items\.length\)\) \{/);
});

test("audit shorts: avatar eager only on active, unchanged avatar not replaced", async () => {
  const item = {
    id: "abc123XYZ_-", title: "T", channelName: "Chan",
    channelThumbnails: [{ url: "https://yt3.ggpht.com/a=s88", width: 88, height: 88 }],
  };
  const active = shorts.renderShortSlide(item, { active: true });
  assert.match(active, /<img class="yt-short-ava"[^>]*loading="eager" fetchpriority="high"/);
  const idle = shorts.renderShortSlide(item, { active: false, eager: true });
  assert.match(idle, /<img class="yt-short-ava"[^>]*loading="lazy"/);
  assert.ok(idle.includes(`data-avatar-key="img:https://yt3.ggpht.com/a=s88"`));
  assert.equal(shorts.avatarKey(item), "img:https://yt3.ggpht.com/a=s88");
  assert.equal(shorts.avatarKey({ channelHandle: "@khaleesi" }), "initial:khaleesi");
  assert.notEqual(shorts.avatarKey(item), shorts.avatarKey({ ...item, channelThumbnails: [{ url: "https://yt3.ggpht.com/b=s88", width: 88, height: 88 }] }));
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./yt-shorts.js", import.meta.url), "utf8");
  // paintSlideMeta compares the key and skips the DOM replace.
  assert.match(src, /if \(avatar\.dataset\.avatarKey === key && avatar\.firstChild\) \{/);
  assert.match(src, /avatar\.dataset\.avatarKey = key;\s*avatar\.innerHTML = avatarHtml\(item, "yt-short-ava", \{ eager: i === activeIndex \}\);/);
});

test("audit shorts: seed poster stashes real thumbs for after-frame upgrade", async () => {
  const seedThumbs = [{ url: "https://i.ytimg.com/vi/abc123XYZ_-/hqdefault.jpg", width: 405, height: 720 }];
  const realThumbs = [{ url: "https://i.ytimg.com/vi/abc123XYZ_-/sardefault.jpg", width: 720, height: 1280 }];
  const merged = shorts.mergeShortDetail(
    { id: "abc123XYZ_-", thumbnails: seedThumbs },
    { id: "abc123XYZ_-", thumbnails: realThumbs },
    null,
  );
  const seeded = shorts.withSeedPoster(merged, seedThumbs);
  assert.equal(shorts.posterUrl(seeded), seedThumbs[0].url, "seed paints first");
  assert.deepEqual(seeded.posterUpgradeThumbnails, realThumbs, "real thumbs stashed, not discarded");
  // Same poster: nothing to upgrade.
  const same = shorts.withSeedPoster({ id: "abc123XYZ_-", thumbnails: seedThumbs }, seedThumbs);
  assert.deepEqual(same.posterUpgradeThumbnails, []);
  // Upgrade survives a later detail merge (normalize keeps it).
  const again = shorts.mergeShortDetail(seeded, { id: "abc123XYZ_-", title: "T" }, null);
  assert.deepEqual(again.posterUpgradeThumbnails, realThumbs);
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./yt-shorts.js", import.meta.url), "utf8");
  // Upgrade is gated on the first presented frame, both paths.
  assert.match(src, /function upgradeSeedPoster\(slide, item\) \{\s*if \(!slide \|\| !item\?\.posterUpgradeThumbnails\?\.length\) return;\s*if \(!slide\.classList\.contains\("has-frame"\)\) return;/);
  assert.match(src, /slide\.classList\.add\("has-frame"\);\s*slide\.classList\.remove\("loading"\);\s*openShortAudio\(slide\);\s*const item = items\.find\(\(x\) => x\.id === id\);\s*upgradeSeedPoster\(slide, item\);/);
});

test("fetchMoreShorts: dead token reseeds, never ends, dedupes", async () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const calls = [];
  const api = {
    shortsFeed: async (seed, cont) => {
      calls.push([seed, cont]);
      if (cont === "dead") return { items: [{ id: "b" }, { id: "c" }], continuation: null };
      if (seed === "c") return { items: [{ id: "c" }, { id: "d" }, { id: "e" }], continuation: "tok2" };
      return { items: [], continuation: null };
    },
    home: async () => ({ shelves: [], continuation: null }),
  };
  const r = await shorts.fetchMoreShorts(api, items, { continuation: "dead" });
  assert.deepEqual(r.added.map((x) => x.id), ["d", "e"]);
  assert.deepEqual(r.sources, ["continuation", "reseed-seeded"]);
  assert.equal(r.state.continuation, "tok2");
  assert.deepEqual(calls, [[null, "dead"], ["c", null]]);
});

test("fetchMoreShorts: all-duplicate sources cap out, no infinite loop", async () => {
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];
  let n = 0;
  const api = {
    shortsFeed: async () => { n++; return { items: items.slice(), continuation: null }; },
    home: async () => { n++; return { shelves: [{ kind: "shorts", videos: items.slice() }], continuation: null }; },
    homeContinue: async () => { n++; return { shelves: [], continuation: null }; },
  };
  const r = await shorts.fetchMoreShorts(api, items, { continuation: null });
  assert.equal(r.added.length, 0);
  assert.ok(r.attempts <= shorts.SHORTS_LOAD_MAX_ATTEMPTS, `attempts ${r.attempts}`);
  assert.ok(n <= shorts.SHORTS_LOAD_MAX_ATTEMPTS);
  // Sources actually rotated: seeded, seedless and home all tried.
  assert.ok(r.sources.includes("reseed-seeded"));
  assert.ok(r.sources.includes("reseed-seedless"));
  assert.ok(r.sources.some((x) => x.startsWith("home")));
});

test("fetchMoreShorts: home continuation supplies when reel feed absent", async () => {
  const api = {
    home: async () => ({ shelves: [{ kind: "shorts", videos: [{ id: "h1", isShort: true }] }], continuation: "ht" }),
    homeContinue: async () => ({ shelves: [], continuation: null }),
  };
  const r = await shorts.fetchMoreShorts(api, [{ id: "a" }], {});
  assert.deepEqual(r.added.map((x) => x.id), ["h1"]);
  assert.equal(r.state.homeToken, "ht");
});
