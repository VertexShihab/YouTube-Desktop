// Node tests for yt-bridge.js (run: node --test yt-bridge.test.mjs)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "yt-bridge.js"), "utf8");

function loadWithTauri(invokeImpl) {
  const calls = [];
  const push = (cmd, args) => calls.push(JSON.parse(JSON.stringify({ cmd, args })));
  const window = {
    __TAURI__: {
      core: {
        invoke: async (cmd, args) => {
          push(cmd, args);
          return invokeImpl ? invokeImpl(cmd, args) : { cmd, args };
        }
      },
      event: {
        listen: async () => () => {}
      }
    }
  };
  const sandbox = { window, console };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return { youtube: window.youtube, calls };
}

function loadWithoutTauri() {
  const window = {};
  const sandbox = { window, console };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return window.youtube;
}

test("search invokes yt_search with query and continuation", async () => {
  const { youtube, calls } = loadWithTauri();
  await youtube.search("bangla song");
  await youtube.search("bangla song", "TOKEN");
  assert.deepEqual(calls[0], { cmd: "yt_search", args: { query: "bangla song", continuation: null } });
  assert.deepEqual(calls[1], { cmd: "yt_search", args: { query: "bangla song", continuation: "TOKEN" } });
});

test("watch invokes yt_watch with videoId, optional maxHeight and sponsorblock", async () => {
  const { youtube, calls } = loadWithTauri();
  await youtube.watch("abc");
  await youtube.watch("abc", 720, false);
  assert.deepEqual(calls[0], { cmd: "yt_watch", args: { videoId: "abc", maxHeight: null, sponsorblock: null } });
  assert.deepEqual(calls[1], { cmd: "yt_watch", args: { videoId: "abc", maxHeight: 720, sponsorblock: false } });
});

test("home, comments, subscriptions, library, channel call the right commands", async () => {
  const { youtube, calls } = loadWithTauri();
  await youtube.home();
  await youtube.homeContinue("NEXT");
  await youtube.comments("CT");
  await youtube.replies("RT");
  await youtube.subscriptions();
  await youtube.library();
  await youtube.playlist("PL1");
  await youtube.channel("UC1", "shorts");
  assert.deepEqual(calls.map((c) => c.cmd), ["yt_home", "yt_home_continue", "yt_comments", "yt_replies", "yt_subscriptions", "yt_library", "yt_playlist", "yt_channel"]);
  assert.deepEqual(calls[6].args, { playlistId: "PL1", continuation: null });
  assert.deepEqual(calls[7].args, { channelId: "UC1", tab: "shorts", continuation: null });
});

test("action, login, proxy, download, probe commands", async () => {
  const { youtube, calls } = loadWithTauri();
  await youtube.action({ kind: "like", videoId: "v1" });
  await youtube.loginStart();
  await youtube.loginCancel();
  await youtube.logout();
  await youtube.streamProxy({ kind: "dash_pair", url: "https://x/v", audioUrl: "https://x/a", label: "1080p", height: 1080, mime: "video/mp4", expiresAt: null });
  await youtube.proxyBase();
  await youtube.sponsorblock("v1");
  await youtube.probeReport();
  await youtube.downloadStart("v1", 720);
  await youtube.downloadList();
  await youtube.downloadRemove("v1");
  await youtube.dataDir();
  await youtube.status();
  await youtube.suggest("ban");
  assert.deepEqual(calls[0], { cmd: "yt_action", args: { action: { kind: "like", videoId: "v1" } } });
  assert.deepEqual(calls[8].args, { videoId: "v1", maxHeight: 720 });
  assert.deepEqual(calls[13].args, { query: "ban" });
});

test("onDownloadProgress subscribes to yt-download-progress", async () => {
  const events = [];
  const window = {
    __TAURI__: {
      core: { invoke: async () => ({}) },
      event: { listen: async (name) => { events.push(name); return () => {}; } }
    }
  };
  const sandbox = { window, console };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  window.youtube.onDownloadProgress(() => {});
  window.youtube.onDownloadDone(() => {});
  window.youtube.onDownloadError(() => {});
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ["yt-download-progress", "yt-download-done", "yt-download-error"]);
});

test("without Tauri every command rejects with the unavailable message", async () => {
  const youtube = loadWithoutTauri();
  await assert.rejects(() => youtube.home(), /Tauri backend unavailable/);
  await assert.rejects(() => youtube.search("x"), /Tauri backend unavailable/);
  await assert.rejects(() => youtube.watch("abc"), /Tauri backend unavailable/);
  await assert.rejects(() => youtube.loginStart(), /Tauri backend unavailable/);
  await youtube.loginCancel();
});

// --- speed/feature round ---
test("search filters reach yt_search; update/proxy/dearrow commands", async () => {
  const { youtube, calls } = loadWithTauri();
  await youtube.search("lofi", null, { filters: { date: "week", duration: "short", type: "video", sort: "views" } });
  assert.deepEqual(calls[0].args.filters, { date: "week", duration: "short", type: "video", sort: "views" });
  await youtube.search("lofi");
  assert.equal(calls[1].args.filters, undefined);
  await youtube.checkUpdate();
  await youtube.setProxy({ enabled: true, type: "http", host: "127.0.0.1", port: 8080 });
  await youtube.dearrow("v1");
  assert.deepEqual(calls.slice(2).map((c) => c.cmd), ["check_update", "yt_set_proxy", "yt_dearrow"]);
  assert.deepEqual(calls[3].args.proxy, { enabled: true, type: "http", host: "127.0.0.1", port: 8080 });
});

// --- integration round: comment/playlist/subs/startup wiring ---
test("postComment/like/playlists/create/add/remove/delete/subs/startup invokes", async () => {
  const { youtube, calls } = loadWithTauri((cmd) =>
    cmd === "yt_playlist_create" ? { id: "PL9", title: "Mix" } : { ok: true });
  await youtube.postComment({ videoId: "v1", text: "hi" });
  await youtube.likeComment("c1");
  await youtube.unlikeComment("c1");
  await youtube.playlists("v1");
  const created = await youtube.createPlaylist("Mix", "v1");
  assert.equal(created.containsVideo, true);
  await youtube.playlistAdd("v1", "PL9");
  await youtube.playlistRemove("v1", "PL9");
  await youtube.playlistDelete("PL9");
  await youtube.subscriptionsExport();
  await youtube.subscriptionsImport([{ channelId: "UC1" }, "UC2", { id: "UC3" }]);
  await youtube.startupMark("first_paint");
  await youtube.diagnosticsLog();
  assert.deepEqual(calls.map((c) => c.cmd), [
    "yt_comment_post", "yt_action", "yt_action", "yt_playlists",
    "yt_playlist_create", "yt_playlist_add", "yt_playlist_remove",
    "yt_playlist_delete", "yt_subscriptions_export",
    "yt_subscriptions_import", "startup_mark", "diagnostics_log",
  ]);
  assert.deepEqual(calls[0].args, { createCommentParams: null, videoId: "v1", text: "hi" });
  assert.deepEqual(calls[1].args, { action: { kind: "likeComment", commentId: "c1" } });
  assert.deepEqual(calls[4].args, { title: "Mix", privacy: null, videoId: "v1" });
  assert.deepEqual(calls[9].args, { channelIds: ["UC1", "UC2", "UC3"] });
  assert.deepEqual(calls[10].args, { name: "first_paint" });
});

test("comments is arity-2 and sort resolves to the remembered token", async () => {
  const { youtube, calls } = loadWithTauri((cmd, args) =>
    args.continuation === "TOP"
      ? { comments: [], sortOptions: [
          { label: "Top", token: "TOP", selected: true },
          { label: "Newest", token: "NEW", selected: false }] }
      : { comments: [] });
  assert.equal(youtube.comments.length, 2);
  const page = await youtube.comments("TOP");
  assert.equal(page.sortContinuations.top, "TOP");
  assert.equal(page.sortContinuations.newest, "NEW");
  await youtube.comments("TOP", "newest");
  assert.equal(calls[1].args.continuation, "NEW");
  const fresh = loadWithTauri();
  await assert.rejects(() => fresh.youtube.comments("TOP", "newest"), /not available/);
});

test("invalidateWatch exists with and without Tauri and never invokes", async () => {
  const { youtube, calls } = loadWithTauri();
  await youtube.invalidateWatch("vid1");
  assert.deepEqual(calls, []);
  const bare = loadWithoutTauri();
  await bare.invalidateWatch("vid1"); // resolves, does not reject
});
