// Node tests for yt-library.js, yt-channel.js and yt-settings.js pure render functions.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
// yt-settings.js imports theme.js/fonts.js/accent.js, which touch
// window/document at load; stub the minimum for Node.
globalThis.window = { matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
globalThis.document = {
  documentElement: { dataset: {}, classList: { add: () => {}, remove: () => {}, contains: () => false }, style: { setProperty: () => {}, removeProperty: () => {} }, setAttribute: () => {}, removeAttribute: () => {} },
  body: { classList: { toggle: () => {}, contains: () => false } },
};
const library = await import("./yt-library.js");
const channel = await import("./yt-channel.js");
const settings = await import("./yt-settings.js");

test("renderPlaylistCard (from yt-search) has link and count", async () => {
  const search = await import("./yt-search.js");
  const html = search.renderPlaylistCard({ id: "PL1", title: "My <List>", videoCount: 5, author: "Me", thumbnails: [{ url: "https://i/p.jpg", width: 360, height: 202 }] });
  assert.ok(html.includes('href="#/playlist/PL1"'));
  assert.ok(html.includes("My &lt;List&gt;"));
  assert.ok(html.includes("5 videos"));
});

test("renderVideoLine has link, title, channel, duration", () => {
  const html = library.renderVideoLine({ id: "v1", title: "Song", channelName: "Chan", durationSecs: 65 });
  assert.ok(html.includes('href="#/watch/v1"'));
  assert.ok(html.includes("Song"));
  assert.ok(html.includes("Chan"));
  assert.ok(html.includes("1:05"));
});

test("renderLibraryPage opens on category boxes, a tab opens its section", () => {
  const lib = {
    history: [{ id: "h1", title: "Watched", thumbnails: [{ url: "https://i/h.jpg", width: 360, height: 202 }] }],
    playlists: [{ id: "PL1", title: "List", videoCount: 2, thumbnails: [] }],
    liked: [],
    watchLater: [{ id: "w1", title: "Saved One" }],
    yourVideos: [],
  };
  const boxes = library.renderLibraryPage(lib);
  for (const key of ["history", "watchLater", "playlists", "liked", "yourVideos"]) {
    assert.ok(boxes.includes(`data-library-section="${key}"`), key);
    assert.ok(boxes.includes(`href="#/library?tab=${key}"`), key);
  }
  assert.ok(boxes.includes("yt-cat-box-grid"));
  assert.ok(boxes.includes("1 video · Videos you watched"));
  assert.ok(boxes.includes("1 playlist · Created and saved playlists"));
  assert.ok(!boxes.includes("Watched"), "boxes do not dump section videos");
  const history = library.renderLibraryPage(lib, "history");
  assert.ok(history.includes("Watched"));
  assert.ok(history.includes('href="#/library"'), "back to boxes");
  assert.ok(!history.includes("Saved One"));
  const playlists = library.renderLibraryPage(lib, "playlists");
  assert.ok(playlists.includes('href="#/playlist/PL1"'));
  assert.ok(playlists.includes("yt-playlist-box"));
  assert.ok(playlists.includes("2 videos"));
  const liked = library.renderLibraryPage(lib, "liked");
  assert.ok(liked.includes("No liked videos yet"));
  const later = library.renderLibraryPage(lib, "watchLater");
  assert.ok(later.includes("Saved One"));
  const yours = library.renderLibraryPage(lib, "yourVideos");
  assert.ok(yours.includes("No videos of your own"));
  assert.ok(library.libraryVideoCount({ history: [1, 2], liked: [1], watchLater: [], yourVideos: [1] }) === 4);
});

test("renderPlaylistBox has cover, count and title", () => {
  const html = library.renderPlaylistBox({
    id: "PL9", title: "Road <Trip>", videoCount: 12, author: "Me",
    thumbnails: [{ url: "https://i/pl.jpg", width: 720, height: 404 }],
  });
  assert.ok(html.includes('href="#/playlist/PL9"'));
  assert.ok(html.includes("https://i/pl.jpg"));
  assert.ok(html.includes("12 videos"));
  assert.ok(html.includes("Road &lt;Trip&gt;"));
  assert.ok(html.includes("Me · 12 videos"));
});

test("history page groups, search data and remove only with a token", () => {
  const page = {
    groups: [
      { title: "Today", videos: [{ id: "h1", title: "Alpha Song", channelName: "Chan A" }] },
      { title: "Yesterday", videos: [{ id: "h2", title: "Beta Talk", channelName: "Chan B" }] },
    ],
    removeTokens: { h1: "TOK1" },
    continuation: "NEXT",
  };
  const html = library.renderHistoryPage(page);
  assert.ok(html.includes("Today"));
  assert.ok(html.includes("Yesterday"));
  assert.ok(html.includes('id="yt-history-search"'));
  assert.ok(html.includes("Search loaded history"));
  assert.ok(html.includes('data-remove-history="h1"'));
  assert.ok(html.includes('data-feedback-token="TOK1"'));
  assert.ok(!html.includes('data-remove-history="h2"'), "no token, no remove control");
  assert.ok(html.includes('id="yt-section-sentinel"'));
  assert.ok(html.includes('id="yt-section-more"'));
  const filtered = library.filterHistoryGroups(page.groups, "beta");
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].videos[0].id, "h2");
  assert.equal(library.filterHistoryGroups(page.groups, "").length, 2);
  const merged = library.mergeHistoryGroups(page.groups, [
    { title: "Yesterday", videos: [{ id: "h2", title: "Beta Talk" }, { id: "h3", title: "Gamma" }] },
    { title: "Last week", videos: [{ id: "h4", title: "Delta" }] },
  ]);
  assert.deepEqual(merged.map((g) => [g.title, g.videos.map((v) => v.id)]), [
    ["Today", ["h1"]],
    ["Yesterday", ["h2", "h3"]],
    ["Last week", ["h4"]],
  ]);
});

test("createPager dedupes, ends, and keeps the token after an error", async () => {
  const pages = {
    T1: { videos: [{ id: "a" }, { id: "b" }], continuation: "T2" },
    T2: { videos: [{ id: "b" }, { id: "c" }], continuation: null },
  };
  const pager = library.createPager({
    continuation: "T1",
    seenIds: ["a"],
    fetchPage: async (t) => pages[t],
    itemsOf: (p) => p.videos,
  });
  assert.equal(pager.hasMore, true);
  const first = await pager.loadNext();
  assert.deepEqual(first.items.map((v) => v.id), ["b"]);
  assert.equal(first.done, false);
  const second = await pager.loadNext();
  assert.deepEqual(second.items.map((v) => v.id), ["c"]);
  assert.equal(second.done, true);
  assert.equal(pager.hasMore, false);

  let calls = 0;
  const flaky = library.createPager({
    continuation: "T1",
    fetchPage: async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return { videos: [{ id: "x" }], continuation: null };
    },
    itemsOf: (p) => p.videos,
  });
  await assert.rejects(() => flaky.loadNext(), /boom/);
  assert.equal(flaky.continuation, "T1", "token kept for retry");
  const retried = await flaky.loadNext();
  assert.deepEqual(retried.items.map((v) => v.id), ["x"]);
});

test("renderPlaylistPage lists videos and load more", () => {
  const html = library.renderPlaylistPage({
    playlist: { id: "PL1", title: "My List", author: "Me" },
    videos: [{ id: "v1", title: "One" }, { id: "v2", title: "Two" }],
    continuation: "MORE",
  });
  assert.ok(html.includes("My List"));
  assert.ok(html.includes("One"));
  assert.ok(html.includes("Two"));
  assert.ok(html.includes('id="yt-playlist-more"'));
  const empty = library.renderPlaylistPage({ playlist: {}, videos: [] });
  assert.ok(empty.includes("This playlist is empty"));
});

test("renderSubscriptionsPage", () => {
  const html = library.renderSubscriptionsPage([{ id: "s1", title: "Sub Video" }]);
  assert.ok(html.includes("Subscriptions"));
  assert.ok(html.includes("Sub Video"));
  const empty = library.renderSubscriptionsPage([]);
  assert.ok(empty.includes("No subscriptions yet"));
});

test("renderDownloadsPage and renderDownloadItem", () => {
  const html = library.renderDownloadsPage([{ id: "v1", title: "Saved", channel: "Ch", durationSecs: 90, bytes: 1000 }]);
  assert.ok(html.includes("Saved"));
  assert.ok(html.includes("Ch"));
  assert.ok(html.includes("1:30"));
  assert.ok(html.includes('data-download-id="v1"'));
  assert.ok(html.includes("yt-download-remove"));
  const empty = library.renderDownloadsPage([]);
  assert.ok(empty.includes("No downloads yet"));
});

test("renderChannelPage header and tabs", () => {
  const page = {
    channel: { id: "UC1", title: "Test Channel", handle: "@test", subscribers: "1.2M subscribers", description: "Desc", thumbnails: [{ url: "https://yt3/a.jpg", width: 176, height: 176 }] },
    videos: [{ id: "v1", title: "V1", channelName: "Test Channel", thumbnails: [] }],
    shorts: [{ id: "s1", title: "S1", isShort: true, thumbnails: [] }],
    playlists: [{ id: "PL1", title: "P1", videoCount: 3, thumbnails: [] }],
    continuation: "MORE",
  };
  const videosTab = channel.renderChannelPage(page, "videos");
  assert.ok(videosTab.includes("Test Channel"));
  assert.ok(videosTab.includes("@test"));
  assert.ok(videosTab.includes("1.2M subscribers"));
  assert.ok(videosTab.includes('href="#/channel/UC1?tab=videos"'));
  assert.ok(videosTab.includes("V1"));
  assert.ok(!videosTab.includes("S1"));
  const shortsTab = channel.renderChannelPage(page, "shorts");
  assert.ok(shortsTab.includes("S1"));
  const playlistsTab = channel.renderChannelPage(page, "playlists");
  assert.ok(playlistsTab.includes("P1"));
});

test("renderAccountSection shows sign in when signed out and sign out when signed in", () => {
  const out = settings.renderAccountSection({ signedIn: false });
  assert.ok(out.includes('id="yt-sign-in"'));
  assert.ok(out.includes("Sign in with Google"));
  assert.ok(!out.includes('id="yt-sign-out"'));
  const signedIn = settings.renderAccountSection({ signedIn: true, channel: "My Channel" });
  assert.ok(signedIn.includes('id="yt-sign-out"'));
  assert.ok(signedIn.includes("Sign out"));
  assert.ok(signedIn.includes("My Channel"));
});

test("renderPlaybackSection has quality select and SponsorBlock toggle", () => {
  const html = settings.renderPlaybackSection(720, true);
  assert.ok(html.includes('id="yt-setting-quality"'));
  assert.ok(html.includes('value="720" selected'));
  assert.ok(html.includes('id="yt-setting-sb" checked'));
  const off = settings.renderPlaybackSection(1080, false);
  assert.ok(off.includes('value="1080" selected'));
  assert.ok(!off.includes('id="yt-setting-sb" checked'));
});

test("renderAboutSection is about this app only, no probe rows", () => {
  const html = settings.renderAboutSection({ apkFile: "rvx.apk", apkPackage: "anddea.youtube" }, "1.3.6", {
    startupMarks: [{ name: "boot", ms: 120 }],
  });
  assert.ok(html.includes("Version 1.3.6"));
  assert.ok(html.includes("Check for updates"));
  assert.ok(html.includes("Tauri and Rust"));
  assert.ok(html.includes("https://github.com/VertexShihab/YouTube/releases"));
  assert.ok(html.includes("<details>"));
  assert.ok(!html.includes("anddea"));
  assert.ok(!html.includes("APK"));
  assert.ok(!html.toLowerCase().includes("spoof"));
  assert.ok(!html.includes("VISIONOS"));
});

test("renderPlaylistPage lists videos and load more", () => {
  const html = library.renderPlaylistPage({
    playlist: { id: "PL1", title: "My List", author: "Me" },
    videos: [{ id: "v1", title: "One" }, { id: "v2", title: "Two" }],
    continuation: "MORE",
  });
  assert.ok(html.includes("My List"));
  assert.ok(html.includes("One"));
  assert.ok(html.includes("Two"));
  assert.ok(html.includes('id="yt-playlist-more"'));
  const empty = library.renderPlaylistPage({ playlist: {}, videos: [] });
  assert.ok(empty.includes("This playlist is empty"));
});

test("renderSubscriptionsPage", () => {
  const html = library.renderSubscriptionsPage([{ id: "s1", title: "Sub Video" }]);
  assert.ok(html.includes("Subscriptions"));
  assert.ok(html.includes("Sub Video"));
  const empty = library.renderSubscriptionsPage([]);
  assert.ok(empty.includes("No subscriptions yet"));
});

test("renderDownloadsPage and renderDownloadItem", () => {
  const html = library.renderDownloadsPage([{ id: "v1", title: "Saved", channel: "Ch", durationSecs: 90, bytes: 1000 }]);
  assert.ok(html.includes("Saved"));
  assert.ok(html.includes("Ch"));
  assert.ok(html.includes("1:30"));
  assert.ok(html.includes('data-download-id="v1"'));
  assert.ok(html.includes("yt-download-remove"));
  const empty = library.renderDownloadsPage([]);
  assert.ok(empty.includes("No downloads yet"));
});

test("renderChannelPage header and tabs", () => {
  const page = {
    channel: { id: "UC1", title: "Test Channel", handle: "@test", subscribers: "1.2M subscribers", description: "Desc", thumbnails: [{ url: "https://yt3/a.jpg", width: 176, height: 176 }] },
    videos: [{ id: "v1", title: "V1", channelName: "Test Channel", thumbnails: [] }],
    shorts: [{ id: "s1", title: "S1", isShort: true, thumbnails: [] }],
    playlists: [{ id: "PL1", title: "P1", videoCount: 3, thumbnails: [] }],
    continuation: "MORE",
  };
  const videosTab = channel.renderChannelPage(page, "videos");
  assert.ok(videosTab.includes("Test Channel"));
  assert.ok(videosTab.includes("@test"));
  assert.ok(videosTab.includes("1.2M subscribers"));
  assert.ok(videosTab.includes('href="#/channel/UC1?tab=videos"'));
  assert.ok(videosTab.includes("V1"));
  assert.ok(!videosTab.includes("S1"));
  const shortsTab = channel.renderChannelPage(page, "shorts");
  assert.ok(shortsTab.includes("S1"));
  const playlistsTab = channel.renderChannelPage(page, "playlists");
  assert.ok(playlistsTab.includes("P1"));
});

test("renderAccountSection shows sign in when signed out and sign out when signed in", () => {
  const out = settings.renderAccountSection({ signedIn: false });
  assert.ok(out.includes('id="yt-sign-in"'));
  assert.ok(out.includes("Sign in with Google"));
  assert.ok(!out.includes('id="yt-sign-out"'));
  const signedIn = settings.renderAccountSection({ signedIn: true, channel: "My Channel" });
  assert.ok(signedIn.includes('id="yt-sign-out"'));
  assert.ok(signedIn.includes("Sign out"));
  assert.ok(signedIn.includes("My Channel"));
});

test("renderPlaybackSection has quality select and SponsorBlock toggle", () => {
  const html = settings.renderPlaybackSection(720, true);
  assert.ok(html.includes('id="yt-setting-quality"'));
  assert.ok(html.includes('value="720" selected'));
  assert.ok(html.includes('id="yt-setting-sb" checked'));
  const off = settings.renderPlaybackSection(1080, false);
  assert.ok(off.includes('value="1080" selected'));
  assert.ok(!off.includes('id="yt-setting-sb" checked'));
});

test("renderPlaylistPage has Play all to first video with list param", () => {
  const html = library.renderPlaylistPage({
    playlist: { id: "PL1", title: "My List", author: "Me" },
    videos: [{ id: "v1", title: "One" }, { id: "v2", title: "Two" }],
  });
  assert.ok(html.includes("Play all"));
  assert.ok(html.includes('href="#/watch/v1?list=PL1"'));
});

test("renderShortsPage portrait cards open watch", () => {
  const html = library.renderShortsPage([{ id: "s1", title: "Short", thumbnails: [{ url: "https://i/s.jpg" }], viewCount: 10 }]);
  assert.ok(html.includes("yt-shorts-grid"));
  assert.ok(html.includes('href="#/watch/s1"'));
});

test("renderChannelPage about tab only with description", () => {
  const withDesc = channel.renderChannelPage(
    { channel: { id: "UC1", title: "C", description: "About text", thumbnails: [] }, videos: [] },
    "about"
  );
  assert.ok(withDesc.includes("About text"));
  assert.ok(withDesc.includes("?tab=about"));
  const noDesc = channel.renderChannelPage(
    { channel: { id: "UC1", title: "C", description: "", thumbnails: [] }, videos: [] },
    "videos"
  );
  assert.ok(!noDesc.includes("?tab=about"));
});

test("settings index search matches rows to pages", () => {
  assert.ok(settings.SETTINGS_INDEX.length >= 12);
  assert.ok(settings.QUALITY_CHOICES.some((q) => q.value === 1080));
});

test("renderProfilePage shows account photo, handle and channel switch", async () => {
  const profile = await import("./yt-profile.js");
  const html = profile.renderProfilePage({
    signedIn: true,
    name: "Shihab",
    handle: "@shihab",
    email: "s@example.com",
    photo: "https://yt3/me.jpg",
    channels: [
      { name: "Shihab", handle: "@shihab", hasChannel: true, pageId: null, selected: true },
      { name: "Brand", handle: "@brand", hasChannel: true, pageId: "PAGE1", selected: false },
    ],
  }, { history: 3, watchLater: 2, playlists: 1, liked: 4 });
  assert.ok(html.includes("yt-profile-photo"));
  assert.ok(html.includes("https://yt3/me.jpg"));
  assert.ok(html.includes("@shihab · s@example.com"));
  assert.ok(html.includes("Switch channel"));
  assert.ok(html.includes("Current channel"));
  assert.ok(html.includes('data-switch-channel="1"'));
  assert.ok(html.includes("yt-profile-stats"));
  assert.ok(html.includes("Your library"));
  assert.ok(html.includes('href="#/library?tab=yourVideos"'));
});

test("renderShortsPage uses portrait short cards with views", () => {
  const html = library.renderShortsPage([
    { id: "sh1", title: "A short", isShort: true, viewCount: 476000, thumbnails: [{ url: "https://i/sh.jpg", width: 360, height: 640 }] },
  ]);
  assert.ok(html.includes("yt-shorts-grid"));
  assert.ok(html.includes("yt-short-title"));
  assert.ok(html.includes("476K views"));
});

test("history cards resume from saved progress, fresh cards do not", () => {
  assert.equal(library.historyResumeHref({ id: "h1", durationSecs: 600, resumeProgress: 0.25 }), "#/watch/h1?t=150");
  assert.equal(library.historyResumeHref({ id: "h1", durationSecs: 600, resumeProgress: 0.99 }), "#/watch/h1");
  assert.equal(library.historyResumeHref({ id: "h1", durationSecs: 600 }, 42), "#/watch/h1?t=42");
  assert.equal(library.historyResumeHref({ id: "h1" }), "#/watch/h1");
  const html = library.renderHistoryGroups([{ title: "Today", videos: [{ id: "h9", title: "Half", durationSecs: 200, resumeProgress: 0.5, thumbnails: [] }] }]);
  assert.ok(html.includes('href="#/watch/h9?t=100"'));
});

test("page skeletons reserve final geometry", () => {
  const boxes = library.skeletonLibraryBoxes();
  assert.equal((boxes.match(/yt-cat-box sk/g) || []).length, 5);
  assert.ok(boxes.includes("yt-cat-box-cover"));
  const section = library.skeletonLibrarySection("liked");
  assert.ok(section.includes("Liked videos"));
  assert.ok(section.includes("aspect-ratio:16/9"));
  assert.ok(section.includes("min-height:85px"));
  const history = library.skeletonHistoryPage();
  assert.ok(history.includes("yt-history-search"), "search pill reserved");
  assert.ok(history.includes("yt-history-group-title"), "group title reserved");
  const playlist = library.skeletonPlaylistPage();
  assert.ok(playlist.includes("yt-playlist-cover-lg"), "playlist head reserved");
  assert.ok(playlist.includes("sk-row-thumb"));
});

test("covers carry fallback hooks for broken URLs", () => {
  const lib = { history: [{ id: "h1", thumbnails: [{ url: "https://i/h.jpg", width: 480, height: 270 }] }] };
  assert.ok(library.renderLibraryBox(lib, "history").includes('data-cover-icon="clock"'));
  const box = library.renderPlaylistBox({ id: "PL1", title: "P", thumbnails: [{ url: "https://i/p.jpg", width: 480, height: 270 }] });
  assert.ok(box.includes('data-cover-empty="1"'));
  const page = library.renderPlaylistPage({ playlist: { id: "PL1", title: "P", thumbnails: [{ url: "https://i/p.jpg", width: 480, height: 270 }] }, videos: [] });
  assert.ok(page.includes('data-cover-empty="1"'));
});

test("profile skeleton mirrors hero/stats/menu geometry, photo has fallback hook", async () => {
  const profile = await import("./yt-profile.js");
  const sk = profile.skeletonProfilePage();
  assert.ok(sk.includes("yt-profile-hero"));
  assert.ok(sk.includes("width:96px;height:96px"), "hero photo disc");
  assert.ok(sk.includes("yt-profile-stats"));
  assert.equal((sk.match(/menu-item sk/g) || []).length, 9, "7 library + 2 account rows");
  const html = profile.renderProfilePage({ name: "Shihab", photo: "https://yt3/me.jpg", channels: [] }, {});
  assert.ok(html.includes('data-ava-name="Shihab"'));
  assert.ok(html.includes('data-ava-hero="1"'));
  assert.ok(html.includes('referrerpolicy="no-referrer"'));
});
