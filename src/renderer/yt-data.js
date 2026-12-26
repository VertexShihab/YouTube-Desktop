// My data (round 7): backup export/import of settings and
// preferences, and the diagnostics log export.
//
// Backup is an allowlist, by construction: only the preference keys
// below are read or written. Sign-in cookies/tokens live in the
// backend session folder and are never touched; downloads are files
// on disk and stay where they are. Import validates the file shape
// and only applies allowlisted string values, so a hostile or
// unrelated JSON file cannot plant arbitrary localStorage keys.
//
// Diagnostics reuses diagnostics.js (sanitised error/playback
// buffers) plus the backend diagnostics_info and the APK probe
// report; the file is saved through the backend save_log_file
// (Downloads folder) with a browser-download fallback.

import { buildLogReport, logFileName, sanitizeText } from "./diagnostics.js";

export const BACKUP_FORMAT = "youtube-desktop-backup";
export const BACKUP_VERSION = 1;

/** Preference keys a backup carries. Nothing else, ever. */
export const BACKUP_KEYS = [
  "youtube.theme",
  "youtube.font",
  "youtube.accent",
  "youtube.accent-mode",
  "youtube.accent-custom",
  "youtube.theme-preset",
  "youtube.sidebar-state",
  "youtube.reduce-motion",
  "youtube.autostart",
  "youtube.close-to-tray",
  "youtube.player.prefs",
  "youtube.recent-searches",
  "youtube.watch-positions",
  "yt.max-height",
  "yt.sponsorblock",
  "yt.autoplay-next",
];

const MAX_VALUE_CHARS = 262144;

function defaultStore() {
  try { return localStorage; } catch { return null; }
}

/** Builds the backup object from the allowlisted keys present. */
export function buildBackup(store = defaultStore(), now = new Date()) {
  const settings = {};
  for (const key of BACKUP_KEYS) {
    let value = null;
    try { value = store?.getItem(key); } catch { value = null; }
    if (typeof value === "string" && value.length <= MAX_VALUE_CHARS) settings[key] = value;
  }
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    app: "YouTube",
    exportedAt: now.toISOString(),
    settings,
  };
}

export function backupFileName(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `youtube-backup-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.json`;
}

/**
 * Validates parsed backup JSON. Returns { settings } with only
 * allowlisted string values, or throws with a user-readable reason.
 */
export function parseBackup(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("That file is not a YouTube backup.");
  }
  if (data.format !== BACKUP_FORMAT) {
    throw new Error("That file is not a YouTube backup.");
  }
  if (Number(data.version) > BACKUP_VERSION) {
    throw new Error("That backup was made by a newer version of the app.");
  }
  const raw = data.settings;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("That backup has no settings in it.");
  }
  const settings = {};
  for (const key of BACKUP_KEYS) {
    const value = raw[key];
    if (typeof value === "string" && value.length <= MAX_VALUE_CHARS) settings[key] = value;
  }
  if (!Object.keys(settings).length) {
    throw new Error("That backup has no settings in it.");
  }
  return { settings, exportedAt: typeof data.exportedAt === "string" ? data.exportedAt : "" };
}

/** Applies a validated backup; returns how many keys were written. */
export function applyBackup(parsed, store = defaultStore()) {
  let count = 0;
  for (const [key, value] of Object.entries(parsed?.settings || {})) {
    if (!BACKUP_KEYS.includes(key) || typeof value !== "string") continue;
    try {
      store?.setItem(key, value);
      count++;
    } catch { /* storage full/blocked: keep going */ }
  }
  return count;
}

/** Settings snapshot for the diagnostics header (allowlisted keys). */
export function diagnosticsSettings(store = defaultStore()) {
  const out = {};
  for (const key of BACKUP_KEYS) {
    if (key === "youtube.recent-searches" || key === "youtube.watch-positions") continue;
    try {
      const value = store?.getItem(key);
      if (value != null) out[key] = value;
    } catch { /* ignore */ }
  }
  return out;
}

function downloadTextFile(filename, text, type = "application/json") {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Exports the backup JSON as a file download. Returns the backup. */
export function exportBackup(store = defaultStore()) {
  const backup = buildBackup(store);
  downloadTextFile(backupFileName(), JSON.stringify(backup, null, 2));
  return backup;
}

/**
 * Exports the sanitised diagnostics log. Uses the backend
 * save_log_file when available (Downloads folder), else a browser
 * download. Returns where it went.
 */
export async function exportDiagnostics({ api, desktop } = {}) {
  let native = null;
  try { native = await desktop?.diagnosticsInfo?.(); } catch { native = null; }
  let probe = null;
  try { probe = await api?.probeReport?.(); } catch { probe = null; }
  let backendLog = null;
  try {
    backendLog = await (desktop?.diagnosticsLog?.() || api?.diagnosticsLog?.());
  } catch { backendLog = null; }
  let text = buildLogReport({
    settings: diagnosticsSettings(),
    native,
    appVersion: native?.app_version || native?.appVersion || null,
  });
  const previousCrash = backendLog?.previous_crash ?? native?.previous_crash;
  if (previousCrash != null || backendLog?.tail) {
    text += `\n\nBackend diagnostics\nprevious_crash: ${!!previousCrash}\n`;
    const marks = backendLog?.startup_marks || native?.startup_marks;
    if (Array.isArray(marks) && marks.length) {
      text += `startup_marks: ${marks.map((m) => `${sanitizeText(m.name, 40)}=${Number(m.ms) || 0}ms`).join(", ")}\n`;
    }
    if (backendLog?.tail) {
      // Sanitised line by line: signed URLs / tokens never export.
      const tail = String(backendLog.tail).slice(-65536)
        .split("\n").map((l) => sanitizeText(l, 1000)).join("\n");
      text += `\nLog tail:\n${tail}\n`;
    }
  }
  if (probe) {
    const lines = Object.entries(probe)
      .filter(([, v]) => v != null && v !== "")
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
    text += `\n\nAPK probe report\n${lines.join("\n")}\n`;
  }
  const filename = logFileName();
  try {
    const path = await desktop?.saveLogFile?.(filename, text);
    if (path) return { filename, path: String(path), text };
    throw new Error("no backend save");
  } catch {
    downloadTextFile(filename, text, "text/plain");
    return { filename, path: "", text };
  }
}
