// Settings sheet (round 2): AniFam sheet geometry — centred
// max 1020x760, 248px category column with search, centred content
// column min(760px, 100%-48px) — over the current page, Esc/Ctrl+W
// closes it as a layer. Pages: Appearance (theme auto/dark/light,
// 15 presets, accent modes, font gallery, reduce motion), General
// (collapse sidebar, start with Windows, close to tray, reset),
// Playback (quality cap, SponsorBlock), Account, My data (round 7:
// backup export/import, diagnostics export), Shortcuts, About
// (version + probe report; no updater UI — the repo is private and
// the update backend is unauthenticated GitHub, so it cannot see
// the releases; see the plan file).
//
// Existing keys are preserved and migrated, never reset: theme,
// font, accent, preset, sidebar, quality and SponsorBlock keep
// their stored values and are read by the same modules as before.

import { escapeHtml } from "./yt-state.js";
import { getTheme, setTheme, resolvedTheme } from "./theme.js";
import { FONTS, getFont, setFont, fontFamily } from "./fonts.js";
import { getAccentMode, getCustomAccent, setAccentMode, applyDefaultTint } from "./accent.js";
import { THEME_PRESETS, getAppliedPresetId, applyThemePreset, clearThemePreset } from "./themes.js";
import {
  registerLayer,
  toast,
  confirmModal,
  matchSettings,
  getPref,
  setPref,
  PREF_KEYS,
  applyReduceMotion,
  resetSettings,
} from "./yt-shell.js";
import { icon } from "./icons.js";
import { exportBackup, parseBackup, applyBackup, exportDiagnostics } from "./yt-data.js";
import { diagnosticsCounts } from "./diagnostics.js";

export const QUALITY_CHOICES = [
  { value: 2160, label: "2160p (4K)" },
  { value: 1440, label: "1440p" },
  { value: 1080, label: "1080p (default)" },
  { value: 720, label: "720p" },
  { value: 480, label: "480p" },
  { value: 360, label: "360p" },
  { value: 144, label: "144p" },
];

const PAGES = [
  { key: "appearance", label: "Appearance", iconName: "droplet", hint: "Theme, presets, accent and font" },
  { key: "general", label: "General", iconName: "gear", hint: "Sidebar, startup and reset" },
  { key: "playback", label: "Playback", iconName: "playOutline", hint: "Quality and SponsorBlock" },
  { key: "account", label: "Account", iconName: "user", hint: "Google sign-in" },
  { key: "data", label: "My data", iconName: "download", hint: "Backup and diagnostics" },
  { key: "shortcuts", label: "Shortcuts", iconName: "keyboard", hint: "Keyboard shortcuts" },
  { key: "about", label: "About", iconName: "info", hint: "Version and diagnostics" },
];

/** Search index over every settings row. */
export const SETTINGS_INDEX = [
  { page: "appearance", label: "Theme", hint: "auto dark light follow system" },
  { page: "appearance", label: "Theme presets", hint: "poster crimson violet ocean emerald amber sakura" },
  { page: "appearance", label: "Accent colour", hint: "poster red custom colour" },
  { page: "appearance", label: "Font", hint: "dm sans inter manrope poppins sora" },
  { page: "appearance", label: "Reduce motion", hint: "animation transitions" },
  { page: "general", label: "Collapse sidebar", hint: "rail icons" },
  { page: "general", label: "Start with Windows", hint: "autostart login" },
  { page: "general", label: "Close to tray", hint: "minimise background" },
  { page: "general", label: "Reset settings", hint: "defaults restore" },
  { page: "playback", label: "Maximum video quality", hint: "1080p 720p resolution cap" },
  { page: "playback", label: "Skip SponsorBlock segments", hint: "sponsor skip auto" },
  { page: "playback", label: "Downloads folder", hint: "offline files path" },
  { page: "account", label: "Sign in with Google", hint: "account channel" },
  { page: "account", label: "Sign out", hint: "account" },
  { page: "data", label: "Export backup", hint: "settings preferences json save" },
  { page: "data", label: "Import backup", hint: "settings preferences json restore" },
  { page: "data", label: "Export diagnostics log", hint: "log errors playback report" },
  { page: "shortcuts", label: "Keyboard shortcuts", hint: "ctrl keys" },
  { page: "about", label: "About", hint: "version probe diagnostics" },
];

const row = (title, hint, control, cls = "") =>
  `<div class="stg-row ${cls}"><span class="pf-sw-text"><b>${escapeHtml(title)}</b>` +
  (hint ? `<em>${escapeHtml(hint)}</em>` : "") +
  `</span><span class="stg-ctl">${control}</span></div>`;

const toggleRow = (id, title, hint, on) =>
  `<label class="stg-row stg-row-toggle"><span class="pf-sw-text"><b>${escapeHtml(title)}</b>` +
  (hint ? `<em>${escapeHtml(hint)}</em>` : "") +
  `</span><span class="stg-ctl"><span class="pf-sw stg-sw"><input type="checkbox" id="${id}"${on ? " checked" : ""} /><span class="track"></span></span></span></label>`;

const section = (title, inner, note = "") =>
  `<section class="stg-section"><div class="stg-section-head"><h3>${escapeHtml(title)}</h3></div>` +
  `<div class="stg-card">${inner}</div>` +
  (note ? `<p class="stg-section-note">${escapeHtml(note)}</p>` : "") +
  `</section>`;

/* ------------------------------ sections ---------------------------- */

/** The account section: sign-in button when signed out, sign-out when signed in. */
export function renderAccountSection(status) {
  const s = status || {};
  if (s.signedIn) {
    return section(
      "Account",
      row(
        s.channel ? `Signed in as ${s.channel}` : "Signed in",
        "Your feed, subscriptions, likes and history come from this account.",
        `<button type="button" class="btn" id="yt-sign-out">Sign out</button>`
      )
    );
  }
  return section(
    "Account",
    row(
      "Not signed in",
      "Sign in with Google to get your feed, subscriptions, likes and history.",
      `<button type="button" class="btn primary" id="yt-sign-in">Sign in with Google</button>`
    )
  );
}

/** The playback section: default quality, SponsorBlock, and the
 *  player toggles that also live in the player settings popup
 *  (autoplay-next, ambient glow, thumbnail preview). */
export function renderPlaybackSection(maxHeight, sponsorBlock, extra = {}) {
  const opts = QUALITY_CHOICES.map(
    (q) => `<option value="${q.value}"${q.value === maxHeight ? " selected" : ""}>${escapeHtml(q.label)}</option>`
  ).join("");
  return section(
    "Playback",
    row(
      "Maximum video quality",
      "Videos start at this quality or lower. You can still change it on the watch page.",
      `<select id="yt-setting-quality" class="yt-stg-select">${opts}</select>`
    ) +
      `<div class="stg-divider"></div>` +
      toggleRow(
        "yt-setting-sb",
        "Skip SponsorBlock segments",
        "Sponsor, intro and outro segments are skipped automatically, with a pill on the player.",
        sponsorBlock
      ) +
      `<div class="stg-divider"></div>` +
      toggleRow(
        "yt-setting-autoplay-next",
        "Autoplay next video",
        "When a video ends, the next one in Up next starts after a short countdown you can cancel.",
        extra.autoplayNext !== false
      ) +
      `<div class="stg-divider"></div>` +
      toggleRow(
        "yt-setting-ambient",
        "Ambient glow",
        "A soft colour glow behind the player that follows the video.",
        extra.ambient !== false
      ) +
      `<div class="stg-divider"></div>` +
      toggleRow(
        "yt-setting-preview",
        "Thumbnail preview",
        "Show a frame preview while hovering or dragging the seekbar.",
        extra.seekPreview !== false
      )
  );
}

/** The downloads section: where files are saved. */
export function renderDownloadsSection(dataDir) {
  const d = dataDir || {};
  return section(
    "Downloads",
    row("Downloads folder", "", `<code class="yt-path">${escapeHtml(d.downloadsDir || "")}</code>`) +
      `<div class="stg-divider"></div>` +
      row("Session folder", "", `<code class="yt-path">${escapeHtml(d.sessionDir || "")}</code>`)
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
    `<section class="stg-section"><div class="stg-section-head"><h3>About</h3></div>` +
    `<div class="stg-card">` +
    `<div class="stg-row stg-about-brand"><img class="stg-about-mark" src="logo-dark.png" alt="" />` +
    `<span class="pf-sw-text"><b>YouTube</b><em>Version ${escapeHtml(appVersion || "")}</em></span></div>` +
    `<div class="stg-divider"></div>` +
    `<table class="yt-probe-table">` +
    lines.map(([k, v]) => `<tr><th>${escapeHtml(k)}</th><td>${escapeHtml(v)}</td></tr>`).join("") +
    `</table></div></section>`
  );
}

function renderAppearancePage() {
  const theme = getTheme();
  const seg = (value, label) =>
    `<button type="button" class="pf-seg-btn${theme === value ? " on" : ""}" data-theme-choice="${value}">${label}</button>`;
  const applied = getAppliedPresetId();
  const presetCards = THEME_PRESETS.map((p) => {
    const on = applied === p.id;
    const bg = p.dark?.["--bg"] || "#0c0a0e";
    const accent = p.accent || "#8191dc";
    const lightBg = p.light?.["--bg"] || "#f6f4f8";
    return (
      `<div class="thm-card${on ? " on" : ""}" data-preset="${p.id}" role="button" tabindex="0" aria-label="Apply ${escapeHtml(p.name)}">` +
      `<div class="thm-preview" style="background:${bg}"><span class="thm-preview-bar"></span>` +
      `<span class="thm-preview-line wide"></span><span class="thm-preview-line"></span>` +
      `<span class="thm-preview-pill" style="background:${accent}"></span>` +
      `<span class="thm-preview-light" style="background:${lightBg}"><span style="background:${accent}"></span></span></div>` +
      `<div class="thm-meta"><b>${escapeHtml(p.name)}</b><em>${escapeHtml(p.desc.replace("anime you're viewing", "video you're viewing"))}</em></div>` +
      `<div class="thm-foot"><span class="thm-swatches">${(p.swatches || [])
        .map((s) => `<span class="thm-swatch" style="background:${s}"></span>`)
        .join("")}</span>` +
      `<button type="button" class="btn small thm-apply" data-preset-apply="${p.id}"${on ? " disabled" : ""}>${on ? "Applied" : "Apply"}</button></div></div>`
    );
  }).join("");
  const mode = getAccentMode();
  const custom = getCustomAccent();
  const accentChip = (value, label, dot) =>
    `<button type="button" class="ac-chip${mode === value ? " on" : ""}" data-accent-mode="${value}">` +
    (dot ? `<span class="ac-dot" style="background:${dot}"></span>` : "") +
    `${label}</button>`;
  const currentFont = getFont();
  const fontCards = FONTS.map((f) => {
    const on = currentFont === f.id;
    return (
      `<div class="thm-card${on ? " on" : ""}" data-font="${f.id}" role="button" tabindex="0" aria-label="Use ${escapeHtml(f.name)}">` +
      `<div class="fnt-preview" style="font-family:${escapeHtml(fontFamily(f.id))}"><span class="fnt-aa">Aa</span><span class="fnt-sample">Watch later</span></div>` +
      `<div class="thm-meta"><b>${escapeHtml(f.name)}</b><em>${escapeHtml(f.desc)}</em></div>` +
      `<div class="thm-foot"><span></span><button type="button" class="btn small thm-apply" data-font-apply="${f.id}"${on ? " disabled" : ""}>${on ? "Applied" : "Apply"}</button></div></div>`
    );
  }).join("");

  return (
    section(
      "Theme",
      row(
        "Appearance",
        `Auto follows Windows. Currently ${resolvedTheme()}.`,
        `<span class="pf-seg stg-seg">${seg("auto", "Auto")}${seg("dark", "Dark")}${seg("light", "Light")}</span>`
      ) +
        `<div class="stg-divider"></div>` +
        toggleRow("yt-setting-motion", "Reduce motion", "Turns off page transitions and hero rotation.", getPref(PREF_KEYS.reduceMotion))
    ) +
    `<section class="stg-section"><div class="stg-section-head"><h3>Theme presets</h3></div><div class="thm-grid">${presetCards}</div></section>` +
    section(
      "Accent colour",
      `<div class="stg-row stack stg-accent"><span class="pf-sw-text"><b>Accent</b><em>Poster follows the thumbnail of the video on screen. Picking a colour by hand clears the preset.</em></span>` +
        `<span class="stg-ctl"><span class="ac-modes">${accentChip("poster", "Poster", "")}${accentChip("red", "YouTube red", "#ff3048")}${accentChip("custom", "Custom", custom)}</span>` +
        `<input type="color" id="yt-accent-custom" value="${custom}" aria-label="Custom accent colour" /></span></div>`
    ) +
    `<section class="stg-section"><div class="stg-section-head"><h3>Font</h3></div><div class="thm-grid">${fontCards}</div></section>`
  );
}

function renderGeneralPage(deps) {
  const collapsed = document.documentElement.classList.contains("sidebar-collapsed");
  return section(
    "General",
    toggleRow("yt-setting-collapse", "Collapse sidebar", "Shows the 68px icon rail instead of labels.", collapsed) +
      `<div class="stg-divider"></div>` +
      toggleRow("yt-setting-autostart", "Start with Windows", "Opens YouTube when you sign in to Windows.", getPref(PREF_KEYS.autostart)) +
      `<div class="stg-divider"></div>` +
      toggleRow("yt-setting-tray", "Close to tray", "Closing the window keeps YouTube running in the tray.", getPref(PREF_KEYS.closeToTray)) +
      `<div class="stg-divider"></div>` +
      row(
        "Reset settings",
        "Appearance, playback and general preferences go back to defaults. Sign-in, downloads and watch history stay.",
        `<button type="button" class="btn" id="yt-setting-reset">Reset</button>`
      )
  );
}

const SHORTCUTS = [
  ["Ctrl+1 … Ctrl+7", "Home, Shorts, Subscriptions, Library, History, Downloads, Profile"],
  ["Ctrl+K", "Search"],
  ["Ctrl+,", "Settings"],
  ["Ctrl+B", "Collapse or expand the sidebar"],
  ["Ctrl+D", "Switch dark / light theme"],
  ["Ctrl+R", "Reload the current page"],
  ["Ctrl+W", "Close the top layer (menu, settings, dialog)"],
  ["Esc", "Close the top layer, then search"],
  ["F11", "Whole-window fullscreen"],
];

function renderShortcutsPage() {
  return (
    `<section class="stg-section"><div class="stg-section-head"><h3>Keyboard shortcuts</h3></div>` +
    `<div class="stg-card stg-card-grid">` +
    SHORTCUTS.map(
      ([keys, label]) =>
        `<div class="stg-row"><span class="pf-sw-text"><b>${escapeHtml(label)}</b></span><span class="stg-ctl"><kbd class="stg-kbd">${escapeHtml(keys)}</kbd></span></div>`
    ).join("") +
    `</div></section>`
  );
}

/** The My data section: backup export/import + diagnostics export. */
export function renderMyDataSection(counts = { errors: 0, attempts: 0 }) {
  return (
    section(
      "Backup",
      row(
        "Export backup",
        "Settings and preferences as one JSON file. Sign-in and downloads are not included.",
        `<button type="button" class="btn" id="yt-data-export">Export</button>`
      ) +
        `<div class="stg-divider"></div>` +
        row(
          "Import backup",
          "Restores settings and preferences from a backup file. Sign-in and downloads stay as they are.",
          `<button type="button" class="btn" id="yt-data-import">Import</button>` +
            `<input type="file" id="yt-data-file" accept="application/json,.json" hidden />`
        )
    ) +
    section(
      "Diagnostics",
      row(
        "Export diagnostics log",
        `App version, settings and recent playback/error notes (${counts.errors} errors, ${counts.attempts} playback attempts), sanitised — no cookies or tokens.`,
        `<button type="button" class="btn" id="yt-data-diagnostics">Export log</button>`
      )
    )
  );
}

/* ------------------------------- sheet ------------------------------ */

let openSheetClose = null;

export function isSettingsOpen() {
  return !!openSheetClose;
}

export function closeSettings() {
  openSheetClose?.();
}

/**
 * Opens the settings sheet over the current page.
 * deps: { youtube, state, appVersion(), onSignIn(status),
 * onSignOut(), setMaxHeight(h), setSponsorBlock(on),
 * onSidebarToggle(collapsed), onReset() }
 */
export async function openSettings(deps = {}, startPage = "appearance") {
  if (openSheetClose) {
    closeSettings();
    return;
  }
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

  const overlay = document.createElement("div");
  overlay.className = "stg-overlay";
  overlay.innerHTML =
    `<div class="stg-scrim"></div>` +
    `<div class="stg stg-sheet" role="dialog" aria-modal="true" aria-label="Settings" tabindex="-1">` +
    `<div class="stg-nav">` +
    `<label class="stg-search"><span class="stg-search-ico">${icon("search", 15)}</span>` +
    `<input class="stg-search-input" type="search" placeholder="Search settings" aria-label="Search settings" />` +
    `<button type="button" class="stg-search-clear" aria-label="Clear search" hidden>${icon("close", 13)}</button></label>` +
    `<div class="stg-nav-scroll">` +
    PAGES.map(
      (p) =>
        `<button type="button" class="stg-nav-row" data-settings-page="${p.key}">` +
        `<span class="stg-nav-ico">${icon(p.iconName, 17)}</span><span class="stg-nav-label">${p.label}</span></button>`
    ).join("") +
    `</div></div>` +
    `<div class="stg-head"><span class="stg-crumb-root">Settings</span>` +
    `<span class="stg-crumb-chev">${icon("chevronRight", 14)}</span>` +
    `<span class="stg-crumb-page"></span><span class="stg-head-flex"></span>` +
    `<button type="button" class="stg-head-btn" data-settings-close aria-label="Close settings">${icon("close", 16)}</button></div>` +
    `<div class="stg-body"><div class="stg-column"></div></div>` +
    `</div>`;
  document.body.append(overlay);
  requestAnimationFrame(() => overlay.classList.add("open"));
  document.getElementById("settings-btn")?.classList.add("stg-open");

  const column = overlay.querySelector(".stg-column");
  const body = overlay.querySelector(".stg-body");
  const crumb = overlay.querySelector(".stg-crumb-page");
  let currentPage = PAGES.some((p) => p.key === startPage) ? startPage : "appearance";

  let unregister = () => {};
  const close = () => {
    unregister();
    overlay.classList.remove("open");
    document.getElementById("settings-btn")?.classList.remove("stg-open");
    setTimeout(() => overlay.remove(), 170);
    if (openSheetClose === close) openSheetClose = null;
  };
  unregister = registerLayer(close);
  openSheetClose = close;
  overlay.querySelector(".stg-scrim").addEventListener("mousedown", close);
  overlay.querySelector("[data-settings-close]").addEventListener("click", close);

  const pageHtml = (key) => {
    switch (key) {
      case "appearance":
        return renderAppearancePage();
      case "general":
        return renderGeneralPage(deps);
      case "playback":
        let playerPrefs = {};
        try { playerPrefs = JSON.parse(localStorage.getItem("youtube.player.prefs") || "{}"); } catch { /* ignore */ }
        let autoplayNext = true;
        try { autoplayNext = localStorage.getItem("yt.autoplay-next") !== "0"; } catch { /* ignore */ }
        return renderPlaybackSection(state.maxHeight || 1080, state.sponsorBlock !== false, {
          autoplayNext,
          ambient: playerPrefs.ambient,
          seekPreview: playerPrefs.seekPreview,
        }) + renderDownloadsSection(dataDir);
      case "account":
        return renderAccountSection(status);
      case "data":
        return renderMyDataSection(diagnosticsCounts());
      case "shortcuts":
        return renderShortcutsPage();
      case "about":
        return renderAboutSection(report, appVersion);
      default:
        return "";
    }
  };

  const showPage = (key) => {
    currentPage = key;
    const page = PAGES.find((p) => p.key === key);
    crumb.textContent = page ? page.label : "";
    overlay.querySelectorAll("[data-settings-page]").forEach((btn) =>
      btn.classList.toggle("on", btn.dataset.settingsPage === key)
    );
    column.innerHTML =
      `<div class="stg-page-head"><span class="stg-page-ico">${icon(page?.iconName || "gear", 20)}</span>` +
      `<span class="stg-page-text"><h2>${escapeHtml(page?.label || "")}</h2><p>${escapeHtml(page?.hint || "")}</p></span></div>` +
      pageHtml(key);
    body.scrollTop = 0;
    wirePage();
  };

  const wirePage = () => {
    // Appearance
    column.querySelectorAll("[data-theme-choice]").forEach((btn) =>
      btn.addEventListener("click", () => {
        setTheme(btn.dataset.themeChoice);
        showPage(currentPage);
      })
    );
    column.querySelector("#yt-setting-motion")?.addEventListener("change", (e) => {
      setPref(PREF_KEYS.reduceMotion, e.target.checked);
      applyReduceMotion();
    });
    column.querySelectorAll("[data-preset]").forEach((card) => {
      const apply = () => {
        applyThemePreset(card.dataset.preset);
        toast(`${THEME_PRESETS.find((p) => p.id === card.dataset.preset)?.name || "Preset"} applied`);
        showPage(currentPage);
      };
      card.addEventListener("click", apply);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          apply();
        }
      });
    });
    column.querySelectorAll("[data-accent-mode]").forEach((chip) =>
      chip.addEventListener("click", () => {
        clearThemePreset();
        setAccentMode(chip.dataset.accentMode, chip.dataset.accentMode === "custom" ? getCustomAccent() : undefined);
        showPage(currentPage);
      })
    );
    column.querySelector("#yt-accent-custom")?.addEventListener("input", (e) => {
      clearThemePreset();
      setAccentMode("custom", e.target.value);
    });
    column.querySelector("#yt-accent-custom")?.addEventListener("change", () => showPage(currentPage));
    column.querySelectorAll("[data-font]").forEach((card) => {
      const apply = () => {
        setFont(card.dataset.font);
        showPage(currentPage);
      };
      card.addEventListener("click", apply);
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          apply();
        }
      });
    });

    // General
    column.querySelector("#yt-setting-collapse")?.addEventListener("change", (e) => {
      deps.onSidebarToggle?.(e.target.checked);
    });
    column.querySelector("#yt-setting-autostart")?.addEventListener("change", async (e) => {
      const on = e.target.checked;
      try {
        await window.desktop?.setAutostart?.(on);
        setPref(PREF_KEYS.autostart, on);
        toast(on ? "YouTube will start with Windows" : "Start with Windows off");
      } catch {
        e.target.checked = !on;
        toast("Could not change the startup setting");
      }
    });
    column.querySelector("#yt-setting-tray")?.addEventListener("change", async (e) => {
      const on = e.target.checked;
      try {
        await window.desktop?.setCloseToTray?.(on);
        setPref(PREF_KEYS.closeToTray, on);
        toast(on ? "Closing will keep YouTube in the tray" : "Close to tray off");
      } catch {
        e.target.checked = !on;
        toast("Could not change the tray setting");
      }
    });
    column.querySelector("#yt-setting-reset")?.addEventListener("click", async () => {
      const ok = await confirmModal({
        title: "Reset settings?",
        body: "Appearance, playback and general preferences go back to defaults. Sign-in, downloads and watch history stay.",
        confirmLabel: "Reset",
        danger: true,
      });
      if (!ok) return;
      resetSettings();
      deps.onReset?.();
      applyReduceMotion();
      applyDefaultTint();
      toast("Settings reset");
      showPage(currentPage);
    });

    // Playback
    column.querySelector("#yt-setting-quality")?.addEventListener("change", (e) => {
      deps.setMaxHeight?.(parseInt(e.target.value, 10) || 1080);
    });
    column.querySelector("#yt-setting-sb")?.addEventListener("change", (e) => {
      deps.setSponsorBlock?.(e.target.checked);
    });
    column.querySelector("#yt-setting-autoplay-next")?.addEventListener("change", (e) => {
      try { localStorage.setItem("yt.autoplay-next", e.target.checked ? "1" : "0"); } catch { /* private mode */ }
    });
    for (const [id, key] of [["#yt-setting-ambient", "ambient"], ["#yt-setting-preview", "seekPreview"]]) {
      column.querySelector(id)?.addEventListener("change", (e) => {
        try {
          const prefs = JSON.parse(localStorage.getItem("youtube.player.prefs") || "{}");
          prefs[key] = e.target.checked;
          localStorage.setItem("youtube.player.prefs", JSON.stringify(prefs));
        } catch { /* private mode */ }
      });
    }

    // My data
    column.querySelector("#yt-data-export")?.addEventListener("click", () => {
      try {
        exportBackup();
        toast("Backup exported");
      } catch {
        toast("Could not export the backup");
      }
    });
    const fileInput = column.querySelector("#yt-data-file");
    column.querySelector("#yt-data-import")?.addEventListener("click", () => fileInput?.click());
    fileInput?.addEventListener("change", async () => {
      const file = fileInput.files?.[0];
      fileInput.value = "";
      if (!file) return;
      let parsed;
      try {
        parsed = parseBackup(JSON.parse(await file.text()));
      } catch (e) {
        toast(e?.message || "That file is not a YouTube backup.");
        return;
      }
      const ok = await confirmModal({
        title: "Import backup?",
        body: "Settings and preferences from the backup replace the current ones. Sign-in and downloads stay as they are.",
        confirmLabel: "Import",
      });
      if (!ok) return;
      const count = applyBackup(parsed);
      deps.onBackupImported?.();
      toast(`Backup imported (${count} settings). Restart the app to apply everything.`);
      showPage(currentPage);
    });
    column.querySelector("#yt-data-diagnostics")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await exportDiagnostics({ api, desktop: window.desktop });
        toast(res.path ? `Diagnostics log saved to ${res.path}` : "Diagnostics log exported");
      } catch {
        toast("Could not export the diagnostics log");
      }
      btn.disabled = false;
    });

    // Account
    column.querySelector("#yt-sign-in")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = "Opening Google sign-in…";
      try {
        await api.loginStart();
        status = await api.status();
        deps.onSignIn?.(status);
        toast(status.signedIn ? "Signed in" : "Sign-in was not completed");
      } catch (err) {
        toast(err?.message || "Sign-in failed");
      }
      showPage(currentPage);
    });
    column.querySelector("#yt-sign-out")?.addEventListener("click", async () => {
      const ok = await confirmModal({
        title: "Sign out?",
        body: "Your feed, subscriptions and history will need sign-in again. Downloads stay on this computer.",
        confirmLabel: "Sign out",
      });
      if (!ok) return;
      try {
        status = await api.logout();
      } catch {
        status = { signedIn: false };
      }
      deps.onSignOut?.();
      toast("Signed out");
      showPage(currentPage);
    });
  };

  overlay.querySelectorAll("[data-settings-page]").forEach((btn) =>
    btn.addEventListener("click", () => showPage(btn.dataset.settingsPage))
  );

  // Settings search: filters the index, rows jump to their page.
  const searchInput = overlay.querySelector(".stg-search-input");
  const searchClear = overlay.querySelector(".stg-search-clear");
  searchInput.addEventListener("input", () => {
    const q = searchInput.value.trim();
    searchClear.hidden = !q;
    if (!q) {
      showPage(currentPage);
      return;
    }
    const results = matchSettings(SETTINGS_INDEX, q);
    crumb.textContent = "Search";
    overlay.querySelectorAll("[data-settings-page]").forEach((btn) => btn.classList.remove("on"));
    column.innerHTML =
      `<div class="stg-search-count">${results.length} result${results.length === 1 ? "" : "s"} for “${escapeHtml(q)}”</div>` +
      (results.length
        ? `<div class="stg-card">${results
            .map(
              (r, i) =>
                `${i ? `<div class="stg-divider"></div>` : ""}` +
                `<button type="button" class="stg-link-row" data-search-jump="${r.page}">` +
                `<span class="pf-sw-text"><b>${escapeHtml(r.label)}</b><em>${escapeHtml(PAGES.find((p) => p.key === r.page)?.label || r.page)}</em></span>` +
                `<span class="stg-link-chev">${icon("chevronRight", 15)}</span></button>`
            )
            .join("")}</div>`
        : `<div class="stg-empty"><span class="stg-empty-ico">${icon("search", 24)}</span><p>No settings match “${escapeHtml(q)}”.</p><p class="stg-empty-hint">Try “theme”, “quality” or “tray”.</p></div>`);
    column.querySelectorAll("[data-search-jump]").forEach((btn) =>
      btn.addEventListener("click", () => {
        searchInput.value = "";
        searchClear.hidden = true;
        showPage(btn.dataset.searchJump);
      })
    );
  });
  searchClear.addEventListener("click", () => {
    searchInput.value = "";
    searchClear.hidden = true;
    showPage(currentPage);
    searchInput.focus();
  });

  showPage(currentPage);
  overlay.querySelector(".stg-sheet").focus();
  return close;
}

/** Back-compat route mount: opens the sheet (the router uses this). */
export async function mountSettings(root, deps = {}) {
  await openSettings(deps);
}
