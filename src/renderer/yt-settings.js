// Settings page: account (sign in/out), playback quality, SponsorBlock,
// downloads folder, language, theme/appearance (the theme/accent/font
// modules stay in charge of the look), and the APK probe report.

import { escapeHtml } from "./yt-state.js";

/** The quality choices offered in settings. */
export const QUALITY_CHOICES = [
  { value: 2160, label: "2160p (4K)" },
  { value: 1440, label: "1440p" },
  { value: 1080, label: "1080p (default)" },
  { value: 720, label: "720p" },
  { value: 480, label: "480p" },
  { value: 360, label: "360p" },
  { value: 144, label: "144p" },
];

/** The account section: sign-in button when signed out, sign-out when signed in. */
export function renderAccountSection(status) {
  const s = status || {};
  if (s.signedIn) {
    return (
      `<section class="yt-settings-section" id="yt-settings-account">` +
      `<h2 class="yt-shelf-title">Account</h2>` +
      `<div class="yt-settings-row"><span>Signed in${s.channel ? ` as ${escapeHtml(s.channel)}` : ""}</span>` +
      `<button class="yt-btn" id="yt-sign-out">Sign out</button></div>` +
      `</section>`
    );
  }
  return (
    `<section class="yt-settings-section" id="yt-settings-account">` +
    `<h2 class="yt-shelf-title">Account</h2>` +
    `<div class="yt-settings-row"><span>Not signed in. Sign in with Google to get your feed, subscriptions, likes and history.</span>` +
    `<button class="yt-btn" id="yt-sign-in">Sign in with Google</button></div>` +
    `</section>`
  );
}

/** The playback section: default quality + SponsorBlock toggle. */
export function renderPlaybackSection(maxHeight, sponsorBlock) {
  const opts = QUALITY_CHOICES.map((q) => `<option value="${q.value}"${q.value === maxHeight ? " selected" : ""}>${escapeHtml(q.label)}</option>`).join("");
  return (
    `<section class="yt-settings-section" id="yt-settings-playback">` +
    `<h2 class="yt-shelf-title">Playback</h2>` +
    `<div class="yt-settings-row"><label for="yt-setting-quality">Maximum video quality</label>` +
    `<select id="yt-setting-quality">${opts}</select></div>` +
    `<div class="yt-settings-row"><label for="yt-setting-sb">Skip SponsorBlock segments</label>` +
    `<input type="checkbox" id="yt-setting-sb"${sponsorBlock ? " checked" : ""} /></div>` +
    `</section>`
  );
}

/** The downloads section: where files are saved. */
export function renderDownloadsSection(dataDir) {
  const d = dataDir || {};
  return (
    `<section class="yt-settings-section" id="yt-settings-downloads">` +
    `<h2 class="yt-shelf-title">Downloads</h2>` +
    `<div class="yt-settings-row"><span>Downloads folder</span><code class="yt-path">${escapeHtml(d.downloadsDir || "")}</code></div>` +
    `<div class="yt-settings-row"><span>Session folder</span><code class="yt-path">${escapeHtml(d.sessionDir || "")}</code></div>` +
    `</section>`
  );
}

/** The About section with the APK probe report. */
export function renderAboutSection(report, appVersion) {
  const r = report || {};
  const lines = [
    ["App version", appVersion || ""],
    ["APK probed", `${r.apkFile || ""}`],
    ["APK package", r.apkPackage || ""],
    ["APK version", r.apkVersion || ""],
    ["APK version code", String(r.apkVersionCode || "")],
    ["Android SDK (min/target/compile)", `${r.apkMinSdk || ""} / ${r.apkTargetSdk || ""} / ${r.apkCompileSdk || ""}`],
    ["ANDROID client", `${r.androidClientName || ""} (id ${r.androidClientHeaderId || ""}, v${r.androidClientVersion || ""})`],
    ["ANDROID user agent", r.androidUserAgent || ""],
    ["VISIONOS client", `${r.visionosClientName || ""} (id ${r.visionosClientHeaderId || ""}, v${r.visionosClientVersion || ""})`],
    ["WEB / TV client ids", `${r.webClientHeaderId || ""} / ${r.tvClientHeaderId || ""} (v${r.tvClientVersion || ""})`],
    ["Ad-hiding patches mirrored", (r.adPatchKeys || []).join(", ")],
    ["Spoof video streams (APK default)", r.spoofClientTypeDefault || ""],
    ["Probed on", r.probedOn || ""],
  ];
  return (
    `<section class="yt-settings-section" id="yt-settings-about">` +
    `<h2 class="yt-shelf-title">About</h2>` +
    `<table class="yt-probe-table">` +
    lines.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join("") +
    `</table>` +
    `</section>`
  );
}

/**
 * Mounts the settings page into `root`.
 * `deps`: { youtube, state, appVersion(), onSignIn(), onSignOut(), setMaxHeight(h),
 * setSponsorBlock(on) }
 */
export async function mountSettings(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  const state = deps.state || {};
  let status = { signedIn: false };
  let report = {};
  let dataDir = {};
  let appVersion = "";
  try { status = await api.status(); } catch { /* ignore */ }
  try { report = await api.probeReport(); } catch { /* ignore */ }
  try { dataDir = await api.dataDir(); } catch { /* ignore */ }
  if (deps.appVersion) {
    try { appVersion = await deps.appVersion(); } catch { /* ignore */ }
  }
  root.innerHTML =
    `<div class="yt-page yt-settings-page">` +
    `<h1 class="yt-page-title">Settings</h1>` +
    renderAccountSection(status) +
    renderPlaybackSection(state.maxHeight || 1080, state.sponsorBlock !== false) +
    renderDownloadsSection(dataDir) +
    renderAboutSection(report, appVersion) +
    `</div>`;

  const signIn = root.querySelector("#yt-sign-in");
  if (signIn) {
    signIn.addEventListener("click", async () => {
      signIn.disabled = true;
      signIn.textContent = "Opening Google sign-in…";
      try {
        await api.loginStart();
        deps.onSignIn && deps.onSignIn(await api.status());
      } catch (e) {
        signIn.disabled = false;
        signIn.textContent = "Sign in with Google";
        alert(e && e.message ? e.message : String(e));
      }
      // Re-render with the new status.
      await mountSettings(root, deps);
    });
  }
  const signOut = root.querySelector("#yt-sign-out");
  if (signOut) {
    signOut.addEventListener("click", async () => {
      try {
        await api.logout();
      } catch { /* ignore */ }
      deps.onSignOut && deps.onSignOut();
      await mountSettings(root, deps);
    });
  }
  const quality = root.querySelector("#yt-setting-quality");
  if (quality) {
    quality.addEventListener("change", () => {
      const h = parseInt(quality.value, 10) || 1080;
      if (deps.setMaxHeight) deps.setMaxHeight(h);
    });
  }
  const sb = root.querySelector("#yt-setting-sb");
  if (sb) {
    sb.addEventListener("change", () => {
      if (deps.setSponsorBlock) deps.setSponsorBlock(sb.checked);
    });
  }
}
