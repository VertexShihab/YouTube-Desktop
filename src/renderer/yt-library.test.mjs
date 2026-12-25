// Node tests for yt-library.js, yt-channel.js and yt-settings.js pure render functions.
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {} };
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

test("renderLibraryPage shows all sections and empty notes", () => {
  const html = library.renderLibraryPage({
    history: [{ id: "h1", title: "Watched" }],
    playlists: [{ id: "PL1", title: "List", videoCount: 2, thumbnails: [] }],
    liked: [],
    watchLater: [{ id: "w1", title: "Later" }],
    yourVideos: [],
  });
  assert.ok(html.includes("History"));
  assert.ok(html.includes("Watched"));
  assert.ok(html.includes("Playlists"));
  assert.ok(html.includes('href="#/playlist/PL1"'));
  assert.ok(html.includes("No liked videos yet."));
  assert.ok(html.includes("Later"));
  assert.ok(html.includes("No videos of your own."));
  assert.ok(library.libraryVideoCount({ history: [1, 2], liked: [1], watchLater: [], yourVideos: [1] }) === 4);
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
  assert.ok(empty.includes("This playlist is empty."));
});

test("renderSubscriptionsPage", () => {
  const html = library.renderSubscriptionsPage([{ id: "s1", title: "Sub Video" }]);
  assert.ok(html.includes("Subscriptions"));
  assert.ok(html.includes("Sub Video"));
  const empty = library.renderSubscriptionsPage([]);
  assert.ok(empty.includes("No subscriptions yet."));
});

test("renderDownloadsPage and renderDownloadItem", () => {
  const html = library.renderDownloadsPage([{ id: "v1", title: "Saved", channel: "Ch", durationSecs: 90, bytes: 1000 }]);
  assert.ok(html.includes("Saved"));
  assert.ok(html.includes("Ch"));
  assert.ok(html.includes("1:30"));
  assert.ok(html.includes('data-download-id="v1"'));
  assert.ok(html.includes("yt-download-remove"));
  const empty = library.renderDownloadsPage([]);
  assert.ok(empty.includes("No downloads yet."));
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

test("renderAboutSection includes probe values", () => {
  const html = settings.renderAboutSection(
    {
      apkFile: "rvx-app-anddea-v21.45.90.apk",
      apkPackage: "anddea.youtube",
      apkVersion: "21.45.90",
      apkVersionCode: 1561311076,
      apkMinSdk: 29,
      apkTargetSdk: 37,
      apkCompileSdk: 37,
      androidClientName: "ANDROID",
      androidClientHeaderId: "3",
      androidClientVersion: "21.45.90",
      androidUserAgent: "com.google.android.youtube/21.45.90 (Linux; U; Android 14; en_US) gzip",
      visionosClientName: "VISIONOS",
      visionosClientHeaderId: "101",
      visionosClientVersion: "1.02",
      webClientHeaderId: "1",
      tvClientHeaderId: "7",
      tvClientVersion: "5.20260707",
      adPatchKeys: ["hide_ads", "hide_video_ads"],
      spoofClientTypeDefault: "TV_SABR",
      probedOn: "2026-12-25",
    },
    "1.0.0"
  );
  assert.ok(html.includes("anddea.youtube"));
  assert.ok(html.includes("21.45.90"));
  assert.ok(html.includes("hide_ads, hide_video_ads"));
  assert.ok(html.includes("1.0.0"));
  assert.ok(html.includes("ANDROID"));
  assert.ok(html.includes("VISIONOS"));
});
