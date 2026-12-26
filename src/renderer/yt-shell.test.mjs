// Node tests for yt-shell.js pure helpers (rounds 1-3).
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
const shell = await import("./yt-shell.js");

function fakeStore() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}

test("shortcutAction maps Ctrl+1..7 and shell keys", () => {
  assert.equal(shell.shortcutAction({ key: "1", ctrlKey: true }), "nav:#/");
  assert.equal(shell.shortcutAction({ key: "2", ctrlKey: true }), "nav:#/shorts");
  assert.equal(shell.shortcutAction({ key: "5", ctrlKey: true }), "nav:#/history");
  assert.equal(shell.shortcutAction({ key: "7", metaKey: true }), "nav:#/profile");
  assert.equal(shell.shortcutAction({ key: ",", ctrlKey: true }), "settings");
  assert.equal(shell.shortcutAction({ key: "d", ctrlKey: true }), "theme");
  assert.equal(shell.shortcutAction({ key: "r", ctrlKey: true }), "reload");
  assert.equal(shell.shortcutAction({ key: "b", ctrlKey: true }), "sidebar");
  assert.equal(shell.shortcutAction({ key: "k", ctrlKey: true }), "search");
  assert.equal(shell.shortcutAction({ key: "w", ctrlKey: true }), "close-layer");
  assert.equal(shell.shortcutAction({ key: "F11" }), "fullscreen");
  assert.equal(shell.shortcutAction({ key: "F11", ctrlKey: true }), null);
  assert.equal(shell.shortcutAction({ key: "1" }), null);
  assert.equal(shell.shortcutAction({ key: "x", ctrlKey: true }), null);
});

test("layer stack closes top first", () => {
  const closed = [];
  const off1 = shell.registerLayer(() => { closed.push("a"); off1(); });
  const off2 = shell.registerLayer(() => { closed.push("b"); off2(); });
  assert.equal(shell.layerCount(), 2);
  assert.equal(shell.closeTopLayer(), true);
  assert.deepEqual(closed, ["b"]);
  assert.equal(shell.closeTopLayer(), true);
  assert.deepEqual(closed, ["b", "a"]);
  assert.equal(shell.closeTopLayer(), false);
});

test("recent searches dedupe, cap at 8, clear", () => {
  const store = fakeStore();
  shell.addRecentSearch("lofi", store);
  shell.addRecentSearch("Lofi", store);
  assert.deepEqual(shell.listRecentSearches(store), ["Lofi"]);
  for (let i = 0; i < 10; i++) shell.addRecentSearch(`q${i}`, store);
  assert.equal(shell.listRecentSearches(store).length, 8);
  assert.equal(shell.listRecentSearches(store)[0], "q9");
  shell.clearRecentSearches(store);
  assert.deepEqual(shell.listRecentSearches(store), []);
});

test("watch positions save, continue list, finished dropped", () => {
  const store = fakeStore();
  shell.savePosition({ id: "v1", title: "One", channelName: "C", durationSecs: 200, thumb: "t" }, 100, store);
  shell.savePosition({ id: "v2", title: "Two", durationSecs: 200 }, 3, store);
  shell.savePosition({ id: "v3", title: "Three", durationSecs: 200 }, 195, store);
  // Short music partial: 170/180 = 94% stays (old dur-15 rule dropped it).
  shell.savePosition({ id: "music", title: "Song", durationSecs: 180 }, 170, store);
  shell.savePosition({ id: "done", title: "Done", durationSecs: 180 }, 180, store);
  const list = shell.listContinue(store);
  assert.deepEqual(list.map((e) => e.id).sort(), ["music", "v1"]);
  assert.equal(list.find((e) => e.id === "v1").progress, 0.5);
  assert.equal(shell.getPosition("v1", store).t, 100);
});

test("resetSettings clears prefs but keeps positions and recents", () => {
  const store = fakeStore();
  store.setItem("youtube.theme", "dark");
  store.setItem("yt.max-height", "720");
  store.setItem("youtube.watch-positions", "{}");
  store.setItem("youtube.recent-searches", "[]");
  shell.resetSettings(store);
  assert.equal(store.getItem("youtube.theme"), null);
  assert.equal(store.getItem("yt.max-height"), null);
  assert.equal(store.getItem("youtube.watch-positions"), "{}");
  assert.equal(store.getItem("youtube.recent-searches"), "[]");
});

test("matchSettings filters by words across page/label/hint", () => {
  const entries = [
    { page: "appearance", label: "Theme", hint: "auto dark light" },
    { page: "general", label: "Close to tray", hint: "background" },
  ];
  assert.equal(shell.matchSettings(entries, "dark").length, 1);
  assert.equal(shell.matchSettings(entries, "close tray").length, 1);
  assert.equal(shell.matchSettings(entries, "").length, 2);
  assert.equal(shell.matchSettings(entries, "zzz").length, 0);
});

test("empty/error/skeleton markup carries actions", () => {
  assert.ok(shell.emptyState({ title: "Nothing", actionLabel: "Go" }).includes('id="yt-empty-action"'));
  assert.ok(shell.errorState({}).includes("data-retry"));
  assert.ok(shell.errorState({ offline: true }).includes("offline"));
  assert.ok(shell.errorState({ offline: true }).includes("data-retry-countdown"));
  assert.ok(shell.skeletonHome().includes("hero sk"));
  assert.ok(shell.skeletonGridPage("Library").includes("Library"));
});

test("channelInitial and avatarHue are deterministic", () => {
  assert.equal(shell.channelInitial("@veritas"), "V");
  assert.equal(shell.channelInitial(""), "?");
  assert.equal(shell.avatarHue("Veritas Lab"), shell.avatarHue("Veritas Lab"));
});

test("offline retry delays are AniFam's", () => {
  assert.deepEqual(shell.OFFLINE_RETRY_DELAYS, [5, 10, 15, 20, 30]);
});

// --- speed/feature round ---
const stateMod = await import("./yt-state.js");

test("incognito: no history/search/resume writes", () => {
  const store = fakeStore();
  stateMod.setIncognito(true, fakeStore());
  shell.savePosition({ id: "v1", title: "One", durationSecs: 200 }, 100, store);
  shell.addRecentSearch("secret query", store);
  assert.deepEqual(shell.listContinue(store), []);
  assert.deepEqual(shell.listRecentSearches(store), []);
  stateMod.setIncognito(false, fakeStore());
  shell.savePosition({ id: "v1", title: "One", durationSecs: 200 }, 100, store);
  shell.addRecentSearch("lofi", store);
  assert.equal(shell.listContinue(store).length, 1);
  assert.deepEqual(shell.listRecentSearches(store), ["lofi"]);
});

test("updater: version compare, GitHub release parse, error kinds", () => {
  assert.equal(shell.compareVersions("1.2.0", "1.10.0"), -1);
  assert.equal(shell.compareVersions("v2.0.0", "2.0.0"), 0);
  assert.equal(shell.compareVersions("1.1.1", "1.1.0"), 1);
  const res = shell.parseGithubRelease(
    {
      tag_name: "v1.2.0",
      html_url: "https://github.com/VertexShihab/YouTube/releases/tag/v1.2.0",
      body: "## What's new\n- Faster home\n- [Fix](https://x) playback",
      assets: [
        { name: "YouTube_1.2.0_x64_en-US.msi", browser_download_url: "https://x/a.msi", size: 10 },
        { name: "YouTube_1.2.0_x64-setup.exe", browser_download_url: "https://x/YouTube_1.2.0_x64-setup.exe", size: 123, digest: "sha256:abc" },
      ],
    },
    "1.1.0"
  );
  assert.equal(res.update_available, true);
  assert.equal(res.latest, "1.2.0");
  assert.ok(res.download_url.endsWith("YouTube_1.2.0_x64-setup.exe"));
  assert.equal(res.download_size, 123);
  assert.ok(res.notes.includes("Faster home"));
  assert.ok(!res.notes.includes("##"));
  const same = shell.parseGithubRelease({ tag_name: "v1.1.0", assets: [] }, "1.1.0");
  assert.equal(same.update_available, false);
  assert.match(shell.updateErrorMessage({ error_kind: "rate_limited", retry_after_secs: 600 }), /rate-limiting/);
  assert.match(shell.updateErrorMessage({ error_kind: "not_found" }), /No YouTube release/);
  assert.ok(shell.errorState({ offline: true }).includes("#/downloads"));
});

test("fix4 prewarm: start stream is the highest dash_pair at/under 720p", () => {
  const streams = [
    { kind: "dash_pair", height: 1080, url: "u1080" },
    { kind: "dash_pair", height: 720, url: "u720" },
    { kind: "dash_pair", height: 360, url: "u360" },
    { kind: "progressive", height: 720, url: "p720" },
  ];
  assert.equal(shell.pickStartStream(streams).url, "u720");
  assert.equal(shell.pickStartStream([{ kind: "dash_pair", height: 1080, url: "a" },
    { kind: "dash_pair", height: 1440, url: "b" }]).url, "a", "lowest above the cap");
  assert.equal(shell.pickStartStream([]), null);
});

test("fix4 prewarm: registers once and pulls a bounded first slice", async () => {
  let registered = 0; const ranges = [];
  const api = { streamProxy: async () => { registered++; return { videoUrl: "http://127.0.0.1/media/x" }; } };
  const fetchFn = async (url, opts) => { ranges.push(opts.headers.Range); return { body: { cancel: async () => {} } }; };
  const streams = [{ kind: "dash_pair", height: 720, url: "warm-once-url" }];
  assert.equal(await shell.prewarmStream(api, streams, fetchFn), true);
  assert.equal(await shell.prewarmStream(api, streams, fetchFn), false, "once per stream");
  assert.equal(registered, 1);
  assert.deepEqual(ranges, ["bytes=0-262143"]);
});

test("integrated shell: light tint wash is whole-window, native context menu suppressed", async () => {
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./yt.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  // The Round 96 wash must not sit on #view alone (sidebar/title bar
  // would read as a separate band); it lives on the backdrop scrim.
  assert.match(css, /html\[data-theme="light"\]\[data-tinted="1"\] #view \{ background: none; \}/);
  assert.match(css, /html\[data-theme="light"\]\[data-tinted="1"\] #bg-scrim::after \{[^}]*12%/s);
  const app = readFileSync(new URL("./yt-app.js", import.meta.url), "utf8");
  // Suppression lives in boot.js (render-blocking, first paint,
  // every surface incl. home hero) + pip.js (own window).
  const boot = readFileSync(new URL("./boot.js", import.meta.url), "utf8");
  assert.match(boot, /document\.addEventListener\("contextmenu"/);
  assert.match(boot, /isContentEditable/);
  const pip = readFileSync(new URL("./pip.js", import.meta.url), "utf8");
  assert.match(pip, /document\.addEventListener\("contextmenu"/);
  assert.match(app, /classList\.toggle\("lifted", view\.scrollTop > 6\)/);
});

test("channel avatar cache persists and sized variant rewrites", () => {
  const store = fakeStore();
  shell.resetChannelAvatars();
  shell.rememberChannelAvatar({ channelId: "UC9", channelName: "Nine" }, "https://yt3/nine.jpg", store);
  assert.equal(shell.cachedChannelAvatar({ channelId: "UC9" }, store), "https://yt3/nine.jpg");
  assert.equal(shell.cachedChannelAvatar({ channelName: "nine" }, store), "https://yt3/nine.jpg");
  assert.equal(shell.cachedChannelAvatar({ channelId: "UCx" }, store), "");
  shell.resetChannelAvatars();
  assert.equal(shell.cachedChannelAvatar({ channelId: "UC9" }, store), "https://yt3/nine.jpg", "reloads from store");
  assert.equal(
    shell.avatarSizedVariant("https://yt3.googleusercontent.com/abc=s176-c-k-c0x00ffffff-no-rj"),
    "https://yt3.googleusercontent.com/abc=s88-c-k-c0x00ffffff-no-rj",
  );
  assert.equal(shell.avatarSizedVariant("https://yt3/a.jpg"), "");
  shell.resetChannelAvatars();
});

test("savePosition keeps channel avatar for continue", () => {
  const store = fakeStore();
  const ava = [{ url: "https://yt3/a.jpg", width: 68, height: 68 }];
  shell.savePosition(
    { id: "v9", title: "T", channelName: "C", channelId: "UC9", channelThumbnails: ava, durationSecs: 300 },
    100, store,
  );
  assert.deepEqual(shell.listContinue(store)[0].channelThumbnails, ava);
});
