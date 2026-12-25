// Shared state and small pure helpers for the YouTube views.
//
// Pure functions (formatViews, formatDuration, timeAgo, escapeHtml) are
// exported so they can be unit tested with Node.

export const state = {
  signedIn: false,
  channel: null,
  /** The video currently open in the watch page: { details, streams, ... } */
  watch: null,
  /** The video id currently loaded. */
  videoId: null,
  /** Highest quality the user wants (0 = auto / 1080). */
  maxHeight: 1080,
  /** SponsorBlock auto-skip on/off (persisted in localStorage). */
  sponsorBlock: localStorage.getItem("yt.sponsorblock") !== "off",
  /** History of watch pages within the session, for Back. */
  watchHistory: [],
};

const SETTINGS_KEYS = {
  maxHeight: "yt.max-height",
  sponsorBlock: "yt.sponsorblock",
};

/** Restores persisted settings. */
export function loadSettings() {
  try {
    const h = parseInt(localStorage.getItem(SETTINGS_KEYS.maxHeight) || "", 10);
    if (Number.isFinite(h) && h >= 144 && h <= 2160) state.maxHeight = h;
  } catch { /* ignore */ }
  state.sponsorBlock = localStorage.getItem(SETTINGS_KEYS.sponsorBlock) !== "off";
}

export function setMaxHeight(h) {
  state.maxHeight = h;
  try { localStorage.setItem(SETTINGS_KEYS.maxHeight, String(h)); } catch { /* ignore */ }
}

export function setSponsorBlock(on) {
  state.sponsorBlock = !!on;
  try { localStorage.setItem(SETTINGS_KEYS.sponsorBlock, on ? "on" : "off"); } catch { /* ignore */ }
}

/** Escapes text for safe innerHTML interpolation. */
export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** "1,234,567" for a number, or "" for null/undefined. */
export function formatViews(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return "";
  return Number(n).toLocaleString("en-US");
}

/** "1:05" / "1:02:03" for seconds. */
export function formatDuration(totalSecs) {
  const s = Math.max(0, Math.floor(Number(totalSecs) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (x) => String(x).padStart(2, "0");
  if (h > 0) return `${h}:${pad(m)}:${pad(sec)}`;
  return `${m}:${pad(sec)}`;
}

/** A short "2 days ago"-style text from a date string, or the input itself. */
export function timeAgo(dateOrText) {
  if (!dateOrText) return "";
  const text = String(dateOrText);
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) return text;
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)} minutes ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} hours ago`;
  if (diff < 30 * 86400) return `${Math.floor(diff / 86400)} days ago`;
  if (diff < 365 * 86400) return `${Math.floor(diff / (30 * 86400))} months ago`;
  return `${Math.floor(diff / (365 * 86400))} years ago`;
}

/** The thumbnail URL to show for a video: prefers the widest <= 720. */
export function bestThumbnail(thumbnails, maxWidth = 720) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return "";
  const under = thumbnails.filter((t) => (t.width || 0) <= maxWidth && t.url);
  if (under.length > 0) {
    return under.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a)).url;
  }
  return thumbnails[thumbnails.length - 1].url || "";
}
