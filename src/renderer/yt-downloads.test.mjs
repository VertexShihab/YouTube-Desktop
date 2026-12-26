// Node tests for yt-downloads.js + yt-data.js (round 7).
import { test } from "node:test";
import assert from "node:assert/strict";

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.window = { matchMedia: () => ({ matches: false, addEventListener: () => {} }) };
globalThis.document = {
  documentElement: { dataset: {}, classList: { add: () => {}, remove: () => {}, contains: () => false }, style: { setProperty: () => {}, removeProperty: () => {} }, setAttribute: () => {}, removeAttribute: () => {} },
  body: { classList: { toggle: () => {}, contains: () => false } },
};
const dl = await import("./yt-downloads.js");
const data = await import("./yt-data.js");

test("progressMeta and progressPct are honest about unknown totals", () => {
  assert.equal(dl.progressPct({ done: 50, total: 200 }), 25);
  assert.equal(dl.progressPct({ done: 50, total: 0 }), 0);
  assert.match(dl.progressMeta({ done: 0, total: 0 }), /Downloading/);
  assert.match(dl.progressMeta({ done: 1048576, total: 2097152 }), /50%/);
});

test("groupCompleted groups by channel with byte totals", () => {
  const groups = dl.groupCompleted([
    { id: "a", channel: "Chan A", bytes: 100 },
    { id: "b", channel: "Chan B", bytes: 50 },
    { id: "c", channel: "Chan A", bytes: 25 },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].items.length, 2);
  assert.equal(groups[0].bytes, 125);
});

test("downloadQualityChoices: downloadable heights best first, no HLS", () => {
  const choices = dl.downloadQualityChoices([
    { kind: "dash_pair", height: 720 },
    { kind: "dash_pair", height: 1080 },
    { kind: "dash_pair", height: 720 },
    { kind: "hls", height: 2160 },
    { kind: "progressive", height: 360 },
  ]);
  assert.deepEqual(choices.map((c) => c.height), [1080, 720, 360]);
  assert.equal(dl.defaultDownloadHeight(choices, 720), 720);
  assert.equal(dl.defaultDownloadHeight(choices, 144), 360);
});

test("size line: unknown stays unknown, known bytes shown once", () => {
  assert.match(dl.downloadSizeLine([{ kind: "dash_pair", height: 720 }], 720), /not known/);
  assert.match(
    dl.downloadSizeLine([{ kind: "dash_pair", height: 720, bytes: 10485760 }], 720),
    /10\.0 MB/
  );
});

test("renderDownloadsPage: active card with Cancel, grouped completed with Play/Delete", () => {
  const html = dl.renderDownloadsPage(
    [{ id: "v1", title: "Saved <One>", channel: "Chan", durationSecs: 90, bytes: 1048576, audioPath: "/x.m4a", complete: true }],
    [{ id: "v2", title: "Busy", channel: "Chan", done: 50, total: 100 }]
  );
  assert.ok(html.includes("Downloading"));
  assert.ok(html.includes("yt-download-cancel"));
  assert.ok(!html.includes("Pause"));
  assert.ok(html.includes('href="#/downloads/play/v1"'));
  assert.ok(html.includes("yt-download-remove"));
  assert.ok(html.includes("Saved &lt;One&gt;"));
  assert.ok(html.includes("Open folder"));
});

test("active registry: register, progress, done", () => {
  dl.clearActiveDownloads();
  dl.registerActiveDownload({ id: "x1", title: "T", channel: "C" });
  dl.noteDownloadProgress({ videoId: "x1", done: 10, total: 40 });
  assert.equal(dl.listActiveDownloads()[0].done, 10);
  dl.noteDownloadDone({ id: "x1" });
  assert.equal(dl.listActiveDownloads().length, 0);
});

function fakeStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}

test("backup round-trip: allowlist only, no planted keys", () => {
  const store = fakeStore({
    "youtube.theme": "dark",
    "yt.max-height": "720",
    "youtube.session-cookie": "secret-value",
    "unrelated": "x",
  });
  const backup = data.buildBackup(store);
  assert.equal(backup.settings["youtube.theme"], "dark");
  assert.ok(!("youtube.session-cookie" in backup.settings));
  assert.ok(!JSON.stringify(backup).includes("secret-value"));

  const target = fakeStore();
  const parsed = data.parseBackup({
    ...backup,
    settings: { ...backup.settings, "evil.key": "planted", "youtube.font": 42 },
  });
  const count = data.applyBackup(parsed, target);
  assert.equal(target.map.get("youtube.theme"), "dark");
  assert.equal(target.map.get("yt.max-height"), "720");
  assert.ok(!target.map.has("evil.key"));
  assert.ok(!target.map.has("youtube.font")); // non-string dropped
  assert.equal(count, 2);
});

test("parseBackup rejects foreign and newer files", () => {
  assert.throws(() => data.parseBackup({ hello: 1 }), /not a YouTube backup/);
  assert.throws(
    () => data.parseBackup({ format: data.BACKUP_FORMAT, version: 99, settings: { "youtube.theme": "dark" } }),
    /newer version/
  );
  assert.throws(
    () => data.parseBackup({ format: data.BACKUP_FORMAT, version: 1, settings: {} }),
    /no settings/
  );
});
