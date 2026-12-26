// Playback of a watch page: binds the chosen stream to <video> (+ <audio> for
// dash_pair streams), syncs the two, applies SponsorBlock skip, handles
// quality switching and stream-expiry re-resolve.
//
// `dash_pair` / `progressive` streams go through the loopback media
// proxy (`yt_stream_proxy` → /media) first: the signed URLs were
// minted for the VISIONOS client, and the proxy sends that client's
// User-Agent / Referer and caps upstream ranges at a bounded span
// (googlevideo throttles the open-ended Range a media element sends
// direct, without ever erroring). The direct googlevideo URL is the
// fallback when the proxy path errors. `hls` streams always go
// through the proxy, because hls.js fetches the playlists.
//
// Seamless quality switching: a dash_pair stream whose backend
// facts carry init/index ranges plays through MSE segment by
// segment (yt-mse.js) — a quality change keeps the buffered
// old-quality seconds playing and upcoming segments arrive in the
// new quality, position and the separate <audio> element
// untouched, like YouTube. Streams without segment info
// (progressive, HLS) and any MSE failure fall back to the old
// src swap at the same position.
//
// Fast first frame (research item 16): in Auto (no explicit popup
// pick) playback starts at 720p (lower when bandwidth memory says
// the connection is slow, straight at the cap when it proves fast),
// then ramps once to the user's quality cap only when the buffer
// proves the connection can carry it. On the src-swap path a swap
// discards the whole buffer, so ramp/downshift swaps there are
// kept rare and evidence-based; on the MSE path the same ramp is
// a segment switch with no rebuffer. A stall watchdog switches a
// throttled direct stream to the media proxy and downshifts Auto
// quality instead of buffering forever at the cap. An explicit
// setQuality() pick cancels the ramp/downshift, never overridden.
//
// Pure helpers (pickQuality, pickStartQuality, shouldRamp,
// coveringSegment, formatTime, ...) are unit tested with Node.

import { formatDuration, state as appState, isIncognito } from "./yt-state.js";
import { icon } from "./icons.js";
import { startPlaybackAttempt, markPlaybackPlaying, notePlayback } from "./diagnostics.js";
import { MseVideoEngine, mseEligible, mseSupported } from "./yt-mse.js";

/** Aliases for tests. */
export const formatTime = formatDuration;

/** Incognito now: state flag, sessionStorage flag as source of truth. */
export function incognitoNow() {
  try {
    if (typeof sessionStorage !== "undefined" &&
        sessionStorage.getItem("yt.incognito") === "on") return true;
  } catch { /* ignore */ }
  return isIncognito();
}

/** Declared bitrate in kbps (backend sends bits/s; tolerate kbps). */
export function streamBitrateKbps(stream) {
  const b = Number(stream?.bitrateKbps ?? stream?.bitrate) || 0;
  if (!b) return 0;
  return Math.round(b > 10000 ? b / 1000 : b);
}

/** Whether a stream can take the MSE segment path (codec + ranges;
 *  duration is checked by mseEligible at load time). */
export function streamMseReady(stream) {
  return !!stream && stream.kind === "dash_pair" &&
    (String(stream.mime || "").includes("avc1") || String(stream.mime || "").includes("av01")) &&
    !!stream.initRange && !!stream.indexRange &&
    (Number(stream.contentLength) || 0) > (stream.indexRange?.end || 0);
}

/** Codec preference at one height, mirroring the backend ladder:
 *  VP9 (what youtube.com plays, sharper per bit) → H.264 → AV1
 *  (decode cost unknown) → anything else. */
export function streamCodecRank(stream) {
  const mime = String(stream?.mime || "");
  if (mime.includes("vp9") || mime.includes("vp09")) return 0;
  if (mime.includes("avc1")) return 1;
  if (mime.includes("av01")) return 2;
  return 3;
}

/**
 * Same-height tie-break: codec first (VP9 over H.264 — the soft
 * "720p looks like 480p" picture was the low-bitrate avc1 encode
 * youtube.com never serves), then MSE-ready, then the higher
 * declared bitrate, then the wider frame. Tradeoff: a VP9 pick
 * plays via src, so its quality switches are src swaps, not MSE
 * segment switches; the H.264 entry stays in the list as fallback.
 */
export function betterSameHeight(a, b) {
  if (!a) return b;
  if (!b) return a;
  const codec = streamCodecRank(a) - streamCodecRank(b);
  if (codec) return codec < 0 ? a : b;
  const mse = Number(streamMseReady(b)) - Number(streamMseReady(a));
  if (mse) return mse > 0 ? b : a;
  const kind = Number(b.kind === "dash_pair") - Number(a.kind === "dash_pair");
  if (kind) return kind > 0 ? b : a;
  const br = streamBitrateKbps(b) - streamBitrateKbps(a);
  if (br) return br > 0 ? b : a;
  return (Number(b.width) || 0) > (Number(a.width) || 0) ? b : a;
}

/** Highest stream in `pool`, same-height ties via betterSameHeight. */
function bestOf(pool) {
  return pool.reduce((best, s) => {
    if ((s.height || 0) !== (best.height || 0)) {
      return (s.height || 0) > (best.height || 0) ? s : best;
    }
    return betterSameHeight(best, s);
  }, pool[0]);
}

/** Picks the dash_pair stream closest to `wantHeight` (not above it when possible).
 *  Falls back to the lowest available, else to the first non-HLS stream. */
export function pickQuality(streams, wantHeight) {
  const list = Array.isArray(streams) ? streams : [];
  const pairs = list.filter((s) => s.kind === "dash_pair" && s.url);
  const pool = pairs.length ? pairs : list.filter((s) => s.kind === "progressive" && s.url);
  if (!pool.length) return list.find((s) => s.kind === "hls") || null;
  const want = Number(wantHeight) || 0;
  if (want <= 0) return bestOf(pool);
  const under = pool.filter((s) => (s.height || 0) <= want);
  if (under.length) return bestOf(under);
  const lowestHeight = Math.min(...pool.map((s) => s.height || 0));
  return bestOf(pool.filter((s) => (s.height || 0) === lowestHeight));
}

/** Highest height a fast-first-frame start may use. */
export const START_MAX_HEIGHT = 720;

/**
 * The start/ramp plan for Auto playback under cap `maxHeight`
 * (0 = highest available). `target` is what pickQuality would have
 * started before. The start cap comes from bandwidth memory
 * (startCapFromBandwidth): a proven-fast connection may start
 * straight at the target (no ramp swap, no swap rebuffer), the
 * default starts at 720p, a proven-slow one at 480p/360p. When the
 * start sits under the target, `ramp` says to switch up once the
 * buffer proves the connection (shouldRamp). A single quality or
 * an HLS-only list never ramps.
 */
export function pickStartQuality(streams, maxHeight, startOpts = {}) {
  const target = pickQuality(streams, maxHeight);
  const cap = Number(startOpts.cap) || START_MAX_HEIGHT;
  const prefer = Number(startOpts.preferHeight) || START_MAX_HEIGHT;
  if (!target || target.kind === "hls" || !(target.height > cap)) {
    return { start: target, target, ramp: false };
  }
  const candidates = (Array.isArray(streams) ? streams : []).filter(
    (s) => s && s.url && s.kind !== "hls" && s.height > 0 &&
      s.height <= cap && s.height < target.height
  );
  if (!candidates.length) {
    // Bandwidth memory says even the target may stall the first
    // frame and nothing sits under the cap: start at the lowest
    // rendition there is rather than the cap pick.
    if (cap < START_MAX_HEIGHT) {
      const lowest = (Array.isArray(streams) ? streams : [])
        .filter((s) => s && s.url && s.kind !== "hls" && s.height > 0)
        .sort((a, b) => a.height - b.height)[0];
      if (lowest && lowest !== target) return { start: lowest, target, ramp: true };
    }
    return { start: target, target, ramp: false };
  }
  const atPrefer = candidates.filter((s) => s.height === prefer);
  const pool = atPrefer.length ? atPrefer : candidates;
  const start = bestOf(pool);
  return { start, target, ramp: start !== target };
}

/** The next-lower rendition under `current` (stream or height), or
 *  null. Same kind preferred so a downshift keeps the audio track. */
export function pickDownshift(streams, current) {
  const height = Number(current?.height ?? current) || 0;
  if (!height) return null;
  const list = (Array.isArray(streams) ? streams : []).filter(
    (s) => s && s.url && s.kind !== "hls" && s.height > 0 && s.height < height
  );
  if (!list.length) return null;
  const sameKind = current?.kind ? list.filter((s) => s.kind === current.kind) : [];
  const pool = sameKind.length ? sameKind : list;
  return bestOf(pool);
}

/**
 * What the stall watchdog should do about a stall of `stallMs`:
 * "proxy" (same stream through the loopback proxy — a direct
 * googlevideo URL can be range-throttled without ever erroring, so
 * waiting for an error event never recovers), "downshift" (Auto
 * quality one step down), or null (keep waiting). Before the first
 * frame, data already flowing slowly means the connection is the
 * limit, so downshift beats restarting the same quality through
 * the proxy; no data at all means the direct path is hanging.
 * An explicit quality pick is never downshifted.
 */
export function stallAction({ mode = "direct", explicit = false, currentHeight = 0,
  lowerHeight = 0, stallMs = 0, firstFrameSeen = false, bufferedAhead = 0 } = {}) {
  const threshold = firstFrameSeen ? 4000 : 5000;
  if (!(stallMs >= threshold)) return null;
  // readyState can sit under 3 while seconds of buffer play fine;
  // that is not a stall and must never downshift quality silently.
  if (firstFrameSeen && bufferedAhead >= 2) return null;
  const canDownshift = !explicit && lowerHeight > 0 && lowerHeight < currentHeight;
  if (!firstFrameSeen && bufferedAhead > 0.5 && canDownshift) return "downshift";
  if (mode === "direct") return "proxy";
  if (canDownshift) return "downshift";
  return null;
}

/** Seconds buffered ahead of `t`. `ranges` is a TimeRanges or an
 *  array of [start, end] pairs (tests). */
export function bufferedAheadAt(ranges, t) {
  if (!ranges) return 0;
  const pairs = [];
  if (Array.isArray(ranges)) {
    for (const r of ranges) if (Array.isArray(r)) pairs.push(r);
  } else if (typeof ranges.length === "number" && ranges.start && ranges.end) {
    for (let i = 0; i < ranges.length; i++) {
      try { pairs.push([ranges.start(i), ranges.end(i)]); } catch { /* ignore */ }
    }
  }
  let ahead = 0;
  for (const [s, e] of pairs) {
    if (t >= s - 0.25 && e > t) ahead = Math.max(ahead, e - t);
  }
  return ahead;
}

/**
 * Whether the pending quality ramp may fire now. The swap throws
 * away the buffered video and rebuffers at the higher bitrate, so
 * it only fires when the buffer proves headroom (8s+ ahead early,
 * or 4s+ after a longer stretch); otherwise playback stays at the
 * start quality instead of swapping into a stall. Never after an
 * explicit user pick, never twice, and not near the end where the
 * switch would cost more than it gains.
 * A non-seamless ramp (no MSE segment switch: progressive/HLS or
 * MSE latched off) re-points video.src, which paints black until
 * the new rendition presents — firing it 2s in read as start
 * flicker. Those wait for a longer stable stretch and a deeper
 * buffer; the seamless MSE switch keeps the early thresholds.
 */
export function shouldRamp({ explicit = false, ramped = false, paused = false, ended = false,
  seamless = true, playedSecs = 0, bufferedAhead = 0, currentTime = 0, duration = 0 } = {}) {
  if (explicit || ramped || paused || ended) return false;
  if (duration > 0 && duration - currentTime < 20) return false;
  if (!seamless) return playedSecs >= 8 && bufferedAhead >= 12;
  if (playedSecs >= 2 && bufferedAhead >= 8) return true;
  if (playedSecs >= 15 && bufferedAhead >= 4) return true;
  return false;
}

/** hls.js buffer policy (research item 17, AniFam's shape): buffer
 *  up to a minute ahead, prefetch the first fragment, and never
 *  fetch a level larger than the player on screen. */
export const HLS_BUFFER_CONFIG = {
  enableWorker: true,
  maxBufferLength: 60,
  maxMaxBufferLength: 120,
  // The 60MB default size cap cuts the 60s length target short at
  // high bitrates; 96MB lets the length target actually be reached.
  maxBufferSize: 96 * 1000 * 1000,
  backBufferLength: 60,
  startFragPrefetch: true,
  capLevelToPlayerSize: true,
};

/** The SponsorBlock segment covering time `t` (seconds), or null. */
export function coveringSegment(segments, t) {
  if (!Array.isArray(segments)) return null;
  for (const seg of segments) {
    if (seg && t >= seg.start - 0.3 && t < seg.end) return seg;
  }
  return null;
}

/** A readable byte size: "1.2 MB". */
export function formatBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  if (v < 1024 * 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  return `${(v / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/** Reads the proxy error marker from a 410 body, returning "stream_expired" or null. */
export function proxyErrorMarker(bodyText) {
  try {
    const v = JSON.parse(bodyText);
    return v && v.yt_error ? String(v.yt_error) : null;
  } catch {
    return null;
  }
}

/** A short text for a MediaError (what the <video> element reported). */
export function formatVideoError(err) {
  if (!err) return "no error details";
  const code = err.code || 0;
  const msg = err.message ? String(err.message) : "";
  return msg ? `code ${code}: ${msg}` : `code ${code}`;
}

/** The URL of the selected stream's video part. */
export function streamVideoUrl(proxyResult, stream) {
  if (!proxyResult) return "";
  if (stream && stream.kind === "hls") return proxyResult.hlsUrl || proxyResult.videoUrl || "";
  return proxyResult.videoUrl || "";
}

/** The URL of the selected stream's audio part (dash_pair only). */
export function streamAudioUrl(proxyResult, stream) {
  if (!proxyResult || !stream || stream.kind !== "dash_pair") return null;
  return proxyResult.audioUrl || null;
}


/* ---------------- audio tracks (Feature 5/21) ---------------- */

/** Readable language name for a code ("hi" -> "Hindi"), else the code. */
export function languageName(code) {
  const c = String(code || "").trim();
  if (!c) return "";
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(c.replace("_", "-"));
    if (name && name.toLowerCase() !== c.toLowerCase()) return name;
  } catch { /* unknown code: fall through */ }
  return c;
}

/**
 * Normalises the backend's audio tracks (watch payload
 * `audioTracks: [{id, language, displayName, isOriginal,
 * isAutoDubbed, url?}]`) plus any per-stream track ids into one
 * list, Original first, then the rest in payload order. A track is
 * playable when it carries its own `url`/`audioUrl` or when a
 * stream names it (`audioTrackId`); metadata-only tracks still
 * list, and switching to one is reported honestly instead of faked.
 */
export function normalizeAudioTracks(tracks, streams) {
  const out = [];
  const seen = new Set();
  const push = (t) => {
    if (!t || typeof t !== "object") return;
    const id = String(t.id ?? t.audioTrackId ?? t.trackId ?? t.language ?? t.languageCode ?? "");
    if (!id || seen.has(id)) return;
    seen.add(id);
    const language = String(t.language ?? t.languageCode ?? t.lang ?? "");
    out.push({
      id,
      language,
      displayName: String(t.displayName ?? t.name ?? t.label ?? "") || languageName(language) || id,
      isOriginal: !!(t.isOriginal ?? t.original),
      isAutoDubbed: !!(t.isAutoDubbed ?? t.autoDubbed ?? t.isAiDubbed ?? t.aiDubbed),
      url: t.url || t.audioUrl || null,
    });
  };
  (Array.isArray(tracks) ? tracks : []).forEach(push);
  for (const s of Array.isArray(streams) ? streams : []) {
    if (s && (s.audioTrackId || s.audioId)) {
      push({
        id: s.audioTrackId || s.audioId,
        language: s.audioLanguage || s.language,
        displayName: s.audioDisplayName || s.audioName,
        isOriginal: s.audioIsOriginal,
        isAutoDubbed: s.audioIsAutoDubbed,
      });
    }
  }
  // Original first (Shihab: default voice is always Original, and it
  // heads the box); the AI dubs keep payload order behind it.
  return out
    .map((t, i) => [t, i])
    .sort((a, b) => (b[0].isOriginal - a[0].isOriginal) || (a[1] - b[1]))
    .map(([t]) => t);
}

/** The dropdown label for a track: "English · Original", "Hindi · AI dubbed". */
export function audioTrackLabel(track) {
  if (!track) return "";
  const name = track.displayName || languageName(track.language) || track.id || "Audio";
  if (track.isOriginal) return `${name} · Original`;
  if (track.isAutoDubbed) return `${name} · AI dubbed`;
  return name;
}

/**
 * Which track a fresh video starts on: always the Original.
 * A remembered pick is never auto-applied (Shihab's word); only an
 * explicit default-audio setting (`explicitDefaultLanguage`, passed
 * by integration if/when that setting exists) may choose otherwise.
 */
export function defaultAudioTrack(tracks, explicitDefaultLanguage) {
  const list = Array.isArray(tracks) ? tracks : [];
  if (!list.length) return null;
  if (explicitDefaultLanguage) {
    const want = String(explicitDefaultLanguage).toLowerCase();
    const hit = list.find((t) => String(t.language || "").toLowerCase() === want);
    if (hit) return hit;
  }
  return list.find((t) => t.isOriginal) || list.find((t) => !t.isAutoDubbed) || list[0];
}

/** The stream at `height` that carries audio track `trackId`, or null. */
export function streamForAudioTrack(streams, trackId, height) {
  const list = (Array.isArray(streams) ? streams : []).filter(
    (s) => s && s.url && String(s.audioTrackId ?? s.audioId ?? "") === String(trackId)
  );
  if (!list.length) return null;
  return pickQuality(list, height || 0) || list[0];
}

/* ---------------- subtitle delay (Feature 15) ---------------- */

export const SUBTITLE_DELAY_STEP_MS = 100;
export const SUBTITLE_DELAY_MAX_MS = 10000;

/** Clamps a subtitle offset to whole 10ms steps within +/-10s. */
export function clampSubtitleDelay(ms) {
  const v = Math.round((Number(ms) || 0) / 10) * 10;
  return Math.max(-SUBTITLE_DELAY_MAX_MS, Math.min(SUBTITLE_DELAY_MAX_MS, v));
}

/** "+250 ms" / "-100 ms" / "0 ms" for the G/H toast. */
export function formatSubtitleDelay(ms) {
  const v = clampSubtitleDelay(ms);
  return v > 0 ? `+${v} ms` : `${v} ms`;
}

const VTT_TIME = /(\d{1,2}:)?(\d{2}):(\d{2})[.,](\d{3})/g;
function vttTimeToMs(h, m, s, ms) {
  return ((Number(h ? h.slice(0, -1) : 0) * 60 + Number(m)) * 60 + Number(s)) * 1000 + Number(ms);
}
function msToVttTime(total) {
  const t = Math.max(0, Math.round(total));
  const h = Math.floor(t / 3600000);
  const m = Math.floor((t % 3600000) / 60000);
  const s = Math.floor((t % 60000) / 1000);
  const ms = t % 1000;
  const pad = (x, n = 2) => String(x).padStart(n, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

/** Shifts every cue timing in a WebVTT document by `offsetMs`. */
export function shiftVtt(vtt, offsetMs) {
  const off = clampSubtitleDelay(offsetMs);
  if (!off) return String(vtt || "");
  return String(vtt || "").replace(
    /^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s+-->\s+(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})/gm,
    (line) => line.replace(VTT_TIME, (_m, h, m, s, ms) => msToVttTime(vttTimeToMs(h, m, s, ms) + off))
  );
}

/**
 * Applies `offsetMs` to live TextTrack cues. Each cue's original
 * timing is remembered on first sight, so re-applying (or resetting
 * to 0) is exact and never accumulates. Returns cues shifted.
 */
export function applySubtitleDelayToCues(cues, offsetMs) {
  const off = clampSubtitleDelay(offsetMs) / 1000;
  let n = 0;
  for (const cue of cues || []) {
    if (!cue || typeof cue.startTime !== "number") continue;
    if (!cue.__ytOrigTimes) cue.__ytOrigTimes = { start: cue.startTime, end: cue.endTime };
    const { start, end } = cue.__ytOrigTimes;
    try {
      cue.startTime = Math.max(0, start + off);
      cue.endTime = Math.max(cue.startTime + 0.01, end + off);
      n++;
    } catch { /* read-only cue in some engines: skip */ }
  }
  return n;
}

/* ---------------- storyboard (Speed 19) ---------------- */

/**
 * Normalises a storyboard spec into levels:
 * [{template, width, height, columns, rows, count, intervalSecs}].
 * Accepts the backend object shapes ({levels:[...]}, {sheets:[...]},
 * a single level) and YouTube's raw spec string
 * ("<template>|<w>#<h>#<count>#<cols>#<rows>#<intervalMs>#<name>#<sigh>|...").
 */
export function normalizeStoryboard(spec) {
  if (!spec) return [];
  if (typeof spec === "string") {
    const parts = spec.split("|");
    const base = parts[0] || "";
    if (!base.includes("$")) return [];
    const levels = [];
    parts.slice(1).forEach((part, i) => {
      const f = part.split("#");
      const width = Number(f[0]) || 0;
      const height = Number(f[1]) || 0;
      const count = Number(f[2]) || 0;
      const columns = Number(f[3]) || 1;
      const rows = Number(f[4]) || 1;
      const intervalMs = Number(f[5]) || 0;
      if (!width || !height || !count) return;
      // $L is the level index; the sigh in f[7] replaces $N's suffix
      // in some specs — keep the template as sent and fill $L/$N/$M.
      levels.push({
        template: base.replace(/\$L/g, String(i)),
        width, height, count, columns, rows,
        intervalSecs: intervalMs > 0 ? intervalMs / 1000 : 0,
      });
    });
    return levels;
  }
  const rawLevels = Array.isArray(spec)
    ? spec
    : Array.isArray(spec.levels) ? spec.levels
    : Array.isArray(spec.sheets) || spec.template || spec.urlTemplate || spec.url
      ? [spec]
      : [];
  const levels = [];
  for (const l of rawLevels) {
    if (!l || typeof l !== "object") continue;
    const sheets = Array.isArray(l.sheets) ? l.sheets.filter(Boolean) : null;
    const template = l.template || l.urlTemplate || l.url || (sheets && sheets.length === 1 ? sheets[0] : null);
    const width = Number(l.width ?? l.frameWidth ?? l.thumbnailWidth) || 0;
    const height = Number(l.height ?? l.frameHeight ?? l.thumbnailHeight) || 0;
    const columns = Number(l.columns ?? l.cols ?? l.columnsPerSheet) || 1;
    const rows = Number(l.rows ?? l.rowsPerSheet) || 1;
    const count = Number(l.count ?? l.frameCount ?? l.totalFrames ?? l.thumbnailCount) ||
      (sheets ? sheets.length * columns * rows : 0);
    const intervalSecs = Number(l.intervalSecs ?? l.interval ?? l.frameIntervalSecs) ||
      (Number(l.intervalMs) ? Number(l.intervalMs) / 1000 : 0) ||
      (Number(l.durationPerFrameMs) ? Number(l.durationPerFrameMs) / 1000 : 0);
    if (!width || !height || (!template && !sheets)) continue;
    levels.push({ template, sheets, width, height, columns, rows, count, intervalSecs });
  }
  return levels;
}

/** Picks the storyboard level closest to a 160px-wide preview. */
export function pickStoryboardLevel(levels) {
  const list = Array.isArray(levels) ? levels : [];
  if (!list.length) return null;
  return list.reduce((best, l) =>
    Math.abs(l.width - 160) < Math.abs(best.width - 160) ? l : best, list[0]);
}

/**
 * The sprite cell for time `t`: {url, x, y, width, height, columns,
 * rows, frameIndex, sheetIndex} or null when no usable spec. The
 * frame interval comes from the level, else duration/count.
 */
export function storyboardFrameAt(spec, t, duration) {
  const level = pickStoryboardLevel(normalizeStoryboard(spec));
  if (!level) return null;
  const interval = level.intervalSecs > 0
    ? level.intervalSecs
    : duration > 0 && level.count > 0 ? duration / level.count : 0;
  if (!interval) return null;
  const maxFrame = level.count > 0 ? level.count - 1 : Infinity;
  const frameIndex = Math.max(0, Math.min(maxFrame, Math.floor((Number(t) || 0) / interval)));
  const perSheet = Math.max(1, level.columns * level.rows);
  const sheetIndex = Math.floor(frameIndex / perSheet);
  const inSheet = frameIndex % perSheet;
  let url = null;
  if (level.sheets && level.sheets[sheetIndex]) url = level.sheets[sheetIndex];
  else if (level.template) {
    url = String(level.template)
      .replace(/\$N/g, String(sheetIndex))
      .replace(/\$M/g, String(sheetIndex))
      .replace(/\{sheet\}/g, String(sheetIndex))
      .replace(/\{index\}/g, String(sheetIndex));
  }
  if (!url) return null;
  return {
    url,
    x: (inSheet % level.columns) * level.width,
    y: Math.floor(inSheet / level.columns) * level.height,
    width: level.width,
    height: level.height,
    columns: level.columns,
    rows: level.rows,
    frameIndex,
    sheetIndex,
  };
}

/* ---------------- chapters + heatmap (Speed 20) ---------------- */

/**
 * Normalises chapters ([{title, startSecs|start|startTime,
 * endSecs?}]) sorted, deduped, ends filled from the next start
 * (or `duration`). Fewer than two chapters is not a chapter list.
 */
export function normalizeChapters(chapters, duration) {
  const list = (Array.isArray(chapters) ? chapters : [])
    .map((c) => {
      if (!c || typeof c !== "object") return null;
      const start = Number(c.startSecs ?? c.start ?? c.startTime ??
        (Number(c.startMs ?? c.startMillis) ? Number(c.startMs ?? c.startMillis) / 1000 : NaN));
      if (!Number.isFinite(start) || start < 0) return null;
      const endRaw = Number(c.endSecs ?? c.end ?? c.endTime ??
        (Number(c.endMs ?? c.endMillis) ? Number(c.endMs ?? c.endMillis) / 1000 : NaN));
      return {
        title: String(c.title ?? c.name ?? c.label ?? "").trim() || "Chapter",
        start,
        end: Number.isFinite(endRaw) && endRaw > start ? endRaw : null,
        thumbnail: c.thumbnail || c.thumbnailUrl || null,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.start - b.start)
    .filter((c, i, a) => i === 0 || c.start - a[i - 1].start > 0.5);
  if (list.length < 2) return [];
  list.forEach((c, i) => {
    if (c.end == null) c.end = i + 1 < list.length ? list[i + 1].start : (duration > 0 ? duration : c.start);
  });
  return list;
}

/** The chapter covering `t`, or null. */
export function chapterAt(chapters, t) {
  const list = Array.isArray(chapters) ? chapters : [];
  let hit = null;
  for (const c of list) {
    if (t >= c.start) hit = c;
    else break;
  }
  return hit && (hit.end == null || t < hit.end || hit === list[list.length - 1]) ? hit : null;
}

/**
 * Normalises most-replayed heatmap data to [{start, end, value}]
 * with value 0..1. Accepts marker objects ({startSecs, endSecs,
 * intensity|value|score}), {points|markers|buckets:[...]}, or a
 * plain number array spread over `duration`.
 */
export function normalizeHeatmap(heatmap, duration) {
  let raw = heatmap;
  if (raw && !Array.isArray(raw)) raw = raw.points || raw.markers || raw.buckets || raw.data || [];
  if (!Array.isArray(raw) || !raw.length) return [];
  const dur = Number(duration) || 0;
  const points = raw.map((p, i) => {
    if (typeof p === "number") {
      const span = dur > 0 ? dur / raw.length : 1;
      return { start: i * span, end: (i + 1) * span, value: p };
    }
    if (!p || typeof p !== "object") return null;
    const start = Number(p.startSecs ?? p.start ?? p.startTime ??
      (Number(p.startMs ?? p.startMillis) ? Number(p.startMs ?? p.startMillis) / 1000 : NaN));
    const endRaw = Number(p.endSecs ?? p.end ?? p.endTime ??
      (Number(p.endMs ?? p.endMillis) ? Number(p.endMs ?? p.endMillis) / 1000 : NaN));
    const value = Number(p.intensity ?? p.value ?? p.score ?? p.heat ?? p.normalizedIntensity);
    if (!Number.isFinite(start) || !Number.isFinite(value)) return null;
    return { start, end: Number.isFinite(endRaw) && endRaw > start ? endRaw : start + 1, value };
  }).filter(Boolean);
  if (!points.length) return [];
  const max = Math.max(...points.map((p) => p.value), 0);
  if (max <= 0) return [];
  // Values already 0..1 keep their scale; larger scales normalise.
  const scale = max > 1 ? max : 1;
  return points.map((p) => ({ ...p, value: Math.max(0, Math.min(1, p.value / scale)) }));
}

/** SVG path (viewBox 0 0 100 100, preserveAspectRatio="none") for the heatmap. */
export function heatmapPath(points, duration) {
  const list = Array.isArray(points) ? points : [];
  const dur = Number(duration) > 0
    ? Number(duration)
    : list.length ? Math.max(...list.map((p) => p.end)) : 0;
  if (!list.length || !dur) return "";
  const x = (t) => Math.max(0, Math.min(100, (t / dur) * 100)).toFixed(2);
  const y = (v) => (100 - Math.max(0, Math.min(1, v)) * 92 - 2).toFixed(2);
  let d = `M ${x(list[0].start)} 100 L ${x(list[0].start)} ${y(list[0].value)}`;
  for (const p of list) {
    d += ` L ${x((p.start + p.end) / 2)} ${y(p.value)} L ${x(p.end)} ${y(p.value)}`;
  }
  return `${d} L ${x(list[list.length - 1].end)} 100 Z`;
}

/* ---------------- bandwidth memory (Speed 23) ---------------- */

export const BANDWIDTH_KEY = "yt.bandwidth";

/** Rough stream bitrates (kbps) by height, for throughput estimates. */
export function approxBitrateKbps(height, stream) {
  const declared = Number(stream?.bitrateKbps ?? (Number(stream?.bitrate) > 10000 ? Number(stream.bitrate) / 1000 : stream?.bitrate));
  if (declared > 0) return declared;
  const h = Number(height) || 0;
  if (h >= 2160) return 16000;
  if (h >= 1440) return 9000;
  if (h >= 1080) return 5000;
  if (h >= 720) return 2800;
  if (h >= 480) return 1400;
  if (h >= 360) return 800;
  if (h > 0) return 450;
  return 1400;
}

/* ---------------- playback truth (quality label honesty) ---------------- */

/**
 * What is actually playing vs what the stream claims: declared
 * height/width/bitrate/mime next to the decoded frame size
 * (video.videoWidth/Height) and dropped frames
 * (getVideoPlaybackQuality). `mismatch` is true when the decoded
 * short side disagrees with the declared height by >10% — the
 * label is then lying (or the backend height is), and the menu /
 * diagnostics must say so instead of repeating the claim.
 */
export function playbackTruth({ stream = null, videoWidth = 0, videoHeight = 0,
  droppedFrames = null, totalFrames = null, mode = "" } = {}) {
  const streamHeight = Number(stream?.height) || 0;
  const actualWidth = Number(videoWidth) || 0;
  const actualHeight = Number(videoHeight) || 0;
  const shortSide = actualWidth && actualHeight ? Math.min(actualWidth, actualHeight) : 0;
  const mime = String(stream?.mime || "");
  const codec = (mime.match(/codecs="?([^";]+)/) || [])[1] || mime.split(";")[0] || "";
  return {
    mode: mode || "",
    streamHeight,
    streamWidth: Number(stream?.width) || 0,
    streamBitrateKbps: streamBitrateKbps(stream),
    mime,
    codec,
    actualWidth,
    actualHeight,
    actualShortSide: shortSide,
    mismatch: !!(streamHeight && shortSide &&
      Math.abs(shortSide - streamHeight) / streamHeight > 0.1),
    droppedFrames: droppedFrames == null ? null : Number(droppedFrames) || 0,
    totalFrames: totalFrames == null ? null : Number(totalFrames) || 0,
  };
}

/** One small line for the settings popup: "1280×720 · 2.4 Mbps ·
 *  avc1.64001F · dropped 3/1200", or the mismatch spelled out. */
export function formatTruthLine(truth) {
  if (!truth || (!truth.actualWidth && !truth.streamHeight)) return "";
  const parts = [];
  if (truth.actualWidth && truth.actualHeight) {
    parts.push(`${truth.actualWidth}×${truth.actualHeight}`);
  } else if (truth.streamHeight) {
    parts.push(`${truth.streamHeight}p stream`);
  }
  if (truth.mismatch) {
    parts.push(`stream claims ${truth.streamHeight}p, picture is ${truth.actualShortSide}p`);
  }
  if (truth.streamBitrateKbps) {
    parts.push(truth.streamBitrateKbps >= 1000
      ? `${(truth.streamBitrateKbps / 1000).toFixed(1)} Mbps`
      : `${truth.streamBitrateKbps} kbps`);
  }
  if (truth.codec) parts.push(truth.codec);
  if (truth.droppedFrames != null && truth.totalFrames) {
    parts.push(`dropped ${truth.droppedFrames}/${truth.totalFrames}`);
  }
  return parts.join(" · ");
}

/**
 * How to correct separate-audio drift (signed seconds, audio minus
 * video): a seek is an audible glitch, so small drift is nudged
 * away with a ±3% rate change and only a large drift earns a seek.
 */
export function audioDriftAction(driftSecs) {
  const d = Number(driftSecs) || 0;
  if (Math.abs(d) > 0.8) return { action: "seek", rateFactor: 1 };
  if (Math.abs(d) > 0.12) {
    return { action: "nudge", rateFactor: d > 0 ? 0.97 : 1.03 };
  }
  return { action: "none", rateFactor: 1 };
}

/**
 * Folds one throughput sample (kbps) into the remembered memory:
 * EMA over samples, plus the last start height that played clean.
 */
export function foldBandwidthSample(memory, sampleKbps, startHeight) {
  const prev = memory && typeof memory === "object" ? memory : {};
  const sample = Number(sampleKbps) || 0;
  const kbps = sample > 0
    ? Math.round(prev.kbps > 0 ? prev.kbps * 0.65 + sample * 0.35 : sample)
    : prev.kbps || 0;
  return {
    kbps,
    samples: (prev.samples || 0) + (sample > 0 ? 1 : 0),
    startHeight: startHeight > 0 ? startHeight : prev.startHeight || 0,
    updatedAt: Date.now(),
  };
}

/**
 * The fast-first-frame start cap the remembered bandwidth earns:
 * a proven fast connection starts straight at 1080p (no ramp
 * swap), a slow one at 360p/480p so the first frame is not a
 * stall. No memory starts at 720p.
 */
export function startCapFromBandwidth(memory) {
  const kbps = Number(memory?.kbps) || 0;
  // No memory: 720p start. The old 480p start guaranteed a ramp
  // swap (a full rebuffer) a few seconds into every video.
  if (!kbps || !(memory?.samples > 0)) return { cap: START_MAX_HEIGHT, preferHeight: 720 };
  // Proven fast enough for 1080p with headroom: start at the cap
  // directly, no ramp swap at all.
  if (kbps >= 6000) return { cap: 1080, preferHeight: 1080 };
  if (kbps >= 2500) return { cap: START_MAX_HEIGHT, preferHeight: 720 };
  if (kbps >= 1200) return { cap: 480, preferHeight: 480 };
  return { cap: 360, preferHeight: 360 };
}

/**
 * Throughput (kbps) one buffer-growth sample proves, or 0 when the
 * sample says nothing about capacity: when the buffer is deep and
 * only grows at playback speed, Chromium has stopped downloading
 * ahead (its buffer cap), so the sample would read as the current
 * rendition's bitrate and drag the memory down to it — the start
 * cap could then never be earned. A sample counts when download
 * outpaces playback, or when the buffer is thin (download-bound).
 */
export function bandwidthSampleKbps({ gainedSecs = 0, wallSecs = 0, bufferedAhead = 0,
  height = 0, stream = null } = {}) {
  if (!(wallSecs > 0) || !(gainedSecs > 0.2)) return 0;
  const ratio = gainedSecs / wallSecs;
  if (ratio < 1.15 && bufferedAhead > 10) return 0;
  const kbps = Math.round(ratio * approxBitrateKbps(height, stream));
  return kbps >= 150 && kbps <= 80000 ? kbps : 0;
}

export function readBandwidthMemory(store) {
  try {
    const raw = (store || localStorage).getItem(BANDWIDTH_KEY);
    const v = raw ? JSON.parse(raw) : null;
    return v && typeof v === "object" ? v : null;
  } catch { return null; }
}

export function writeBandwidthMemory(memory, store) {
  try { (store || localStorage).setItem(BANDWIDTH_KEY, JSON.stringify(memory)); } catch { /* ignore */ }
}

/* ---------------- QoE (Speed 24) ---------------- */

export const QOE_KEY = "yt.qoe";
export const QOE_RING_MAX = 20;

/** A fresh QoE session record for one attachPlayer run. */
export function createQoeSession(fields = {}) {
  return {
    videoId: fields.videoId || null,
    startedAt: new Date().toISOString(),
    startHeight: fields.startHeight || 0,
    targetHeight: fields.targetHeight || 0,
    firstFrameMs: null,
    rebufferCount: 0,
    rebufferMs: 0,
    qualitySwitches: [],
    audioSwitches: 0,
    audioSeeks: 0,
    actualWidth: 0,
    actualHeight: 0,
    streamWidth: 0,
    streamBitrateKbps: 0,
    codec: "",
    mismatch: false,
    droppedFrames: null,
    totalFrames: null,
    endedAt: null,
  };
}

/** Appends a finished session to the ring, capped at QOE_RING_MAX. */
export function pushQoeRing(ring, session) {
  const list = Array.isArray(ring) ? [...ring] : [];
  list.push(session);
  return list.slice(-QOE_RING_MAX);
}

export function readQoeRing(store) {
  try {
    const raw = (store || localStorage).getItem(QOE_KEY);
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

/**
 * Plays `streams` (StreamChoice list) through `videoEl`.
 *
 * Returns a controller:
 *   { stop(), setQuality(maxHeight), getTime(), duration }
 * `opts`: { onExpired(), onSponsorSkip(segment), onError(e), youtube,
 * sponsorSegments, sponsorBlock: bool, maxHeight }
 */
/** Where the held <audio> must sit when the first video frame is
 *  presented: the video's own timestamp, or null when it is already
 *  there. The audio was paused/silent until this moment, so this
 *  one alignment is never heard as a restart. */
export function firstFrameAudioSync(videoTime, audioTime) {
  const v = Number(videoTime) || 0;
  const a = Number(audioTime) || 0;
  return Math.abs(a - v) > 0.05 ? v : null;
}

export async function attachPlayer(videoEl, audioEl, streams, opts) {
  const api = opts.youtube || window.youtube;
  let stopped = false;
  let hls = null;
  let currentAudioEl = audioEl || null;
  let sponsorSegments = Array.isArray(opts.sponsorSegments) ? opts.sponsorSegments : [];
  let sponsorOn = opts.sponsorBlock !== false;
  // Fast first frame: start low, ramp to the cap once stable. An
  // explicit setQuality() pick (player popup) cancels the ramp.
  // Watch-payload extras (audio tracks / storyboard / chapters /
  // heatmap). Integration may pass them in opts; until chrome does,
  // they are read from the watch payload the watch page already
  // stored in state.watch. Missing fields degrade to no picker /
  // clone-frame preview / plain seekbar.
  const watchPayload = opts.watch || appState.watch || {};
  const extras = {
    audioTracks: opts.audioTracks || watchPayload.audioTracks || watchPayload.details?.audioTracks || null,
    storyboard: opts.storyboard || watchPayload.storyboard || watchPayload.storyboardSpec ||
      watchPayload.details?.storyboard || null,
    chapters: opts.chapters || watchPayload.chapters || watchPayload.details?.chapters || null,
    heatmap: opts.heatmap || watchPayload.heatmap || watchPayload.mostReplayed ||
      watchPayload.details?.heatmap || watchPayload.details?.mostReplayed || null,
  };
  let audioTracks = normalizeAudioTracks(extras.audioTracks, streams);
  // Default voice is ALWAYS Original on a new video; a remembered
  // pick is recorded (yt.audio-language) for a future explicit
  // default-audio setting but never auto-applied here.
  // PiP handoff passes the live pick for the SAME video; a fresh
  // watch passes none and starts on Original.
  let selectedAudio =
    audioTracks.find((t) => opts.selectedAudioTrackId && t.id === String(opts.selectedAudioTrackId)) ||
    defaultAudioTrack(audioTracks, opts.defaultAudioLanguage);
  let subtitleDelayMs = (() => {
    try { return clampSubtitleDelay(Number(localStorage.getItem("yt.subtitle-delay-ms")) || 0); }
    catch { return 0; }
  })();
  // Separate-audio-over-progressive/HLS: the video element's own
  // audio is muted and the picked track plays on the audio element.
  let separateAudio = false;
  // The user's mute, from prefs — never from the reused element:
  // a previous separate-audio (dub) session force-mutes the video
  // element, and reading that back made the next video silent.
  let userMuted = (() => {
    try {
      const prefs = JSON.parse(localStorage.getItem("youtube.player.prefs")) || {};
      if (typeof prefs.muted === "boolean") return prefs.muted;
    } catch { /* ignore */ }
    return !!videoEl.muted;
  })();
  const bandwidthMemory = readBandwidthMemory();
  const startPlanOpts = opts.startCap
    ? { cap: opts.startCap, preferHeight: opts.startPreferHeight }
    : startCapFromBandwidth(bandwidthMemory);
  const streamsForTrack = (trackId) => {
    const list = (Array.isArray(streams) ? streams : []).filter(
      (s) => s && String(s.audioTrackId ?? s.audioId ?? "") === String(trackId)
    );
    return list.length ? list : null;
  };
  const planStreams = (selectedAudio && streamsForTrack(selectedAudio.id)) || streams;
  const qoe = createQoeSession({
    videoId: opts.videoId || watchPayload.details?.id || appState.videoId || null,
  });
  if (typeof window !== "undefined") {
    window.youtubeQoe = () => ({ current: { ...qoe }, history: readQoeRing() });
  }
  const noteQoe = (type, fields) => {
    try { if (attemptIdRef.id != null) notePlayback(attemptIdRef.id, type, fields); } catch { /* ignore */ }
    try { opts.onQoe && opts.onQoe({ ...qoe }); } catch { /* ignore */ }
    try {
      if (typeof window !== "undefined" && typeof window.__youtubeQoeHook === "function") {
        window.__youtubeQoeHook({ ...qoe });
      }
    } catch { /* ignore */ }
  };
  const attemptIdRef = { id: null };
  const plan = pickStartQuality(planStreams, opts.maxHeight || 0, startPlanOpts);
  qoe.startHeight = plan.start ? plan.start.height || 0 : 0;
  qoe.targetHeight = plan.target ? plan.target.height || 0 : 0;
  let currentStream = plan.start;
  let rampTarget = plan.ramp ? plan.target : null;
  let explicitQuality = false;
  let ramped = false;
  let playedSecs = 0;
  let lastTickTime = null;
  let firstFrameSeen = false;
  const attachStartedAt = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  let attemptId = null;
  try {
    attemptId = startPlaybackAttempt({
      source: "youtube",
      kind: currentStream ? currentStream.kind : null,
      startHeight: currentStream ? currentStream.height || 0 : 0,
      startWidth: currentStream ? currentStream.width || 0 : 0,
      startBitrateKbps: streamBitrateKbps(currentStream),
      startMime: currentStream ? currentStream.mime || "" : "",
      targetHeight: plan.target ? plan.target.height || 0 : 0,
      ramp: !!rampTarget,
    });
  } catch { attemptId = null; }
  attemptIdRef.id = attemptId;
  // How the current stream is being loaded: "direct" | "proxy" | "hls".
  let mode = "direct";
  let loadStartedAt = Date.now();
  let waitingSince = null;
  let triedDirectFallback = false;
  let lastStallActionAt = 0;
  // Guards re-entry of the error handler while it switches sources.
  let busy = false;
  // A newer load() supersedes one still awaiting proxy / lazy hls.js.
  let loadSeq = 0;
  // MSE segment engine for dash_pair streams with segment info
  // (yt-mse.js); null on the src-swap / HLS paths. mseFailed
  // latches for the session after an MSE failure fell back to a
  // src swap, so quality switches do not flip-flop between paths
  // (each flip would discard the buffer the switch is avoiding).
  let mse = null;
  let mseFailed = false;
  let switchSeq = 0;
  const proxyCache = new Map(); // stream.url -> Promise<proxy result>

  /* ---- playback truth: declared stream vs decoded picture ---- */
  let lastTruthSig = "";
  const currentTruth = () => {
    let dropped = null, total = null;
    try {
      const q = typeof videoEl.getVideoPlaybackQuality === "function"
        ? videoEl.getVideoPlaybackQuality() : null;
      if (q) { dropped = q.droppedVideoFrames; total = q.totalVideoFrames; }
    } catch { /* not in this engine */ }
    return playbackTruth({
      stream: currentStream, mode,
      videoWidth: videoEl.videoWidth, videoHeight: videoEl.videoHeight,
      droppedFrames: dropped, totalFrames: total,
    });
  };
  const sampleTruth = (reason) => {
    const truth = currentTruth();
    qoe.actualWidth = truth.actualWidth;
    qoe.actualHeight = truth.actualHeight;
    qoe.streamWidth = truth.streamWidth;
    qoe.streamBitrateKbps = truth.streamBitrateKbps;
    qoe.codec = truth.codec;
    qoe.mismatch = truth.mismatch;
    qoe.droppedFrames = truth.droppedFrames;
    qoe.totalFrames = truth.totalFrames;
    // Note only changes (a switch landing, a mismatch appearing):
    // the attempt log is capped and must keep the events that
    // explain a glitch, not a 5s heartbeat.
    const sig = [truth.streamHeight, truth.actualWidth, truth.actualHeight,
      truth.mismatch, truth.mode].join("|");
    if (sig !== lastTruthSig && (truth.actualWidth || truth.streamHeight)) {
      lastTruthSig = sig;
      try {
        if (attemptId != null) {
          const { mime: _mime, ...rest } = truth;
          notePlayback(attemptId, "truth", { reason, ...rest });
        }
      } catch { /* diagnostics never breaks playback */ }
    }
    return truth;
  };
  /** A quality change landed (ramp/downshift/manual/MSE resize):
   *  refresh truth and let chrome repaint an open settings menu so
   *  the Quality row never shows the previous rendition. */
  const notifyQuality = (reason) => {
    const truth = sampleTruth(reason);
    try { opts.onQualityChange && opts.onQualityChange(truth); } catch { /* ignore */ }
    return truth;
  };
  // Decoded size changes exactly when a new rendition's frames
  // start presenting (MSE switch point included): the truthful
  // moment to update the label.
  const onVideoResize = () => notifyQuality("resize");
  videoEl.addEventListener("resize", onVideoResize);

  const status = document.createElement("div");
  status.className = "yt-player-status";
  if (!opts.onStatus) videoEl.parentElement && videoEl.parentElement.appendChild(status);
  const setStatus = (text) => {
    if (opts.onStatus) { opts.onStatus(text || ""); return; }
    status.textContent = text || "";
    status.hidden = !text;
  };

  const destroyHls = () => {
    if (hls) {
      try { hls.destroy(); } catch { /* ignore */ }
      hls = null;
    }
  };

  // Corrective audio seeks are rate-limited and never chase a
  // still-loading audio element: seeking it on every timeupdate
  // (its currentTime sits at 0 while the video advances) restarts
  // its range request each time, so the audio never buffers.
  let lastAudioSeekAt = 0;
  // First-frame audio gate: the separate <audio> (small, fast) used
  // to start on the video's `play` event while the video was still
  // buffering behind the poster, then the drift correction / the
  // loadedmetadata seekBoth dragged it back to the video position
  // — heard as audio first, then the same audio restarting when
  // the picture arrived. Until the first frame is presented the
  // audio element stays paused at the start timestamp and the
  // video's own audio (progressive/HLS) stays muted; the gate
  // opens on the presented frame (rVFC after `playing`, bounded
  // fallback) and both start together at the same timestamp.
  let audioGateOpen = false;
  let gateMutedVideo = false;
  let suppressVolumeSync = false;
  let audioHeldForStall = false;
  let gateFallbackTimer = null;
  const setVideoMuted = (m) => {
    suppressVolumeSync = true;
    try { videoEl.muted = m; } finally { suppressVolumeSync = false; }
  };
  const holdAudioUntilFrame = () => {
    if (audioGateOpen) return;
    if (currentAudioEl && !currentAudioEl.paused) currentAudioEl.pause();
    if (!separateAudio && !videoEl.muted) {
      gateMutedVideo = true;
      setVideoMuted(true);
    }
  };
  const openAudioGate = () => {
    if (audioGateOpen || stopped) return;
    audioGateOpen = true;
    if (gateFallbackTimer) { clearTimeout(gateFallbackTimer); gateFallbackTimer = null; }
    if (gateMutedVideo) {
      gateMutedVideo = false;
      if (!separateAudio) setVideoMuted(userMuted);
    }
    if (currentAudioEl && currentAudioEl.getAttribute("src")) {
      const at = firstFrameAudioSync(videoEl.currentTime, currentAudioEl.currentTime);
      if (at != null) {
        lastAudioSeekAt = Date.now();
        try { currentAudioEl.currentTime = at; } catch { /* ignore */ }
      }
      syncVolume();
      if (!videoEl.paused && !videoEl.ended) currentAudioEl.play().catch(() => {});
    }
  };
  let audioNudged = false;
  const seekAudioToVideo = (force = false) => {
    if (!currentAudioEl || !currentAudioEl.getAttribute("src")) return;
    const signed = (currentAudioEl.currentTime || 0) - (videoEl.currentTime || 0);
    if (!force) {
      // Small drift: nudge the rate instead of seeking. A seek
      // every couple of seconds (two clocks drifting apart) was
      // an audible glitch on its own; ±3% is inaudible and closes
      // 0.12-0.8s of drift in a few seconds.
      const { action, rateFactor } = audioDriftAction(signed);
      if (action === "none") {
        if (audioNudged) {
          audioNudged = false;
          currentAudioEl.playbackRate = videoEl.playbackRate || 1;
        }
        return;
      }
      if (action === "nudge") {
        if ((currentAudioEl.readyState || 0) >= 2) {
          audioNudged = true;
          currentAudioEl.playbackRate = (videoEl.playbackRate || 1) * rateFactor;
        }
        return;
      }
      if ((currentAudioEl.readyState || 0) < 2) return;
    }
    const now = Date.now();
    if (!force && now - lastAudioSeekAt < 2000) return;
    lastAudioSeekAt = now;
    audioNudged = false;
    currentAudioEl.playbackRate = videoEl.playbackRate || 1;
    qoe.audioSeeks++;
    try { currentAudioEl.currentTime = videoEl.currentTime || 0; } catch { /* ignore */ }
  };
  const syncAudio = () => {
    if (!currentAudioEl) return;
    if (!audioGateOpen) { holdAudioUntilFrame(); return; }
    if (audioHeldForStall) return; // resume on `playing`, never seek back
    seekAudioToVideo();
    if (videoEl.paused && !currentAudioEl.paused) currentAudioEl.pause();
    if (!videoEl.paused && currentAudioEl.paused) currentAudioEl.play().catch(() => {});
  };

  const onPlay = () => {
    if (!audioGateOpen) { holdAudioUntilFrame(); return; }
    if (currentAudioEl) { seekAudioToVideo(); currentAudioEl.play().catch(() => {}); }
  };
  const onPause = () => { if (currentAudioEl) currentAudioEl.pause(); };
  const onEnded = () => { if (currentAudioEl) currentAudioEl.pause(); opts.onEnded && opts.onEnded(); };
  const onSeeked = () => {
    if (!currentAudioEl) return;
    // Before the first frame a seek only repositions the held
    // audio (still silent); it must not start it early.
    seekAudioToVideo(true);
    if (audioGateOpen && !videoEl.paused) currentAudioEl.play().catch(() => {});
  };
  // A mid-play stall freezes the video clock while the audio would
  // run ahead; the old drift correction then seeked the audio back
  // to the frozen position — the same restart, mid-video. Hold the
  // audio for the stall and resume it on `playing` instead.
  const onWaiting = () => {
    if (!audioGateOpen || videoEl.paused || videoEl.ended) return;
    if (currentAudioEl && !currentAudioEl.paused) {
      audioHeldForStall = true;
      currentAudioEl.pause();
    }
  };
  const onRate = () => { if (currentAudioEl) currentAudioEl.playbackRate = videoEl.playbackRate; };
  // The <audio> element has its own volume and mute state: follow the <video>
  // controls' volume slider and mute button.
  const syncVolume = () => {
    if (suppressVolumeSync) return;
    if (!currentAudioEl) {
      // No audio element yet: still track the user's mute so the
      // gate restores the right state, unless the mute is ours.
      if (!gateMutedVideo) userMuted = !!videoEl.muted;
      return;
    }
    currentAudioEl.volume = videoEl.volume;
    if (separateAudio) {
      currentAudioEl.muted = userMuted;
      if (!videoEl.muted) setVideoMuted(true); // its own audio stays off
    } else if (gateMutedVideo && videoEl.muted) {
      // Our gate mute: the user's real mute state is unchanged.
      currentAudioEl.muted = userMuted;
    } else {
      // A user unmute during the gate wins: sound from here on.
      gateMutedVideo = false;
      currentAudioEl.muted = videoEl.muted;
      userMuted = !!videoEl.muted;
    }
  };

  // Starts playback by itself (like YouTube); if the webview refuses autoplay
  // the rejected promise is ignored and the user can press play in the controls.
  const tryPlay = () => {
    try {
      const p = videoEl.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch { /* ignore */ }
  };

  /** Moves the video (and the audio track, when present) to `t`
   *  seconds. The audio element is only seeked when it is actually
   *  somewhere else (or `forceAudio`): on a quality switch the audio
   *  track is unchanged and already at `t`, and seeking it anyway
   *  flushes its buffer and adds a second rebuffer to the swap. */
  const seekBoth = (t, forceAudio = false) => {
    try { videoEl.currentTime = t; } catch { /* ignore */ }
    if (currentAudioEl && currentAudioEl.getAttribute("src")) {
      const drift = Math.abs((currentAudioEl.currentTime || 0) - t);
      if (forceAudio || drift > 0.5) {
        lastAudioSeekAt = Date.now();
        try { currentAudioEl.currentTime = t; } catch { /* ignore */ }
      }
    }
  };

  /** Position a re-sourced video should resume at. When the audio
   *  kept playing through a quality/proxy switch it is ahead of
   *  the frozen video position: catch the VIDEO up to the audio
   *  instead of seeking the audio back over seconds already heard
   *  (the restart Shihab reported). Before the first frame the
   *  audio is held silent, so the plain resume point stands. */
  const resumeTarget = (at) => {
    if (audioGateOpen && currentAudioEl && currentAudioEl.getAttribute("src") &&
        !currentAudioEl.paused && (currentAudioEl.currentTime || 0) > at + 0.35) {
      return currentAudioEl.currentTime;
    }
    return at;
  };

  /** Sets the audio element's source (only when it changes). */
  const ensureAudio = (audioSrc, separate = false) => {
    separateAudio = !!separate && !!audioSrc;
    if (separateAudio) setVideoMuted(true);
    else if (videoEl.muted && !userMuted && audioGateOpen) setVideoMuted(false);
    if (audioSrc) {
      if (!currentAudioEl) {
        // Reuse the singleton #yt-audio: creating a fresh element
        // per attach stacked duplicates in the player root (the
        // ended video's paused element stayed first in the DOM).
        currentAudioEl = audioEl || document.getElementById("yt-audio") || document.createElement("audio");
        currentAudioEl.id = "yt-audio";
        if (!currentAudioEl.parentElement) {
          videoEl.parentElement && videoEl.parentElement.appendChild(currentAudioEl);
        }
        // A failed audio track also switches the pair to the proxy.
        currentAudioEl.addEventListener("error", onAudioError);
      }
      // The audio track is the same for every quality of a dash_pair stream:
      // only (re)load it when its URL changes, so switching quality keeps the
      // buffered audio playing instead of restarting it.
      if (currentAudioEl.getAttribute("src") !== audioSrc) {
        currentAudioEl.preload = "auto";
        currentAudioEl.src = audioSrc;
        currentAudioEl.load();
      }
      currentAudioEl.playbackRate = videoEl.playbackRate || 1;
      syncVolume();
      holdAudioUntilFrame();
    } else if (currentAudioEl) {
      currentAudioEl.pause();
      currentAudioEl.removeAttribute("src");
    }
  };

  /** Sets the video and (optional) audio sources. */
  const applySources = (videoSrc, audioSrc, separate = false) => {
    ensureAudio(audioSrc, separate);
    // Re-pointing at the URL already loaded resets the element to
    // black until it re-buffers; a same-URL re-attach keeps the
    // presented frame instead.
    if (videoSrc && videoEl.getAttribute("src") === videoSrc && videoEl.readyState >= 2) return;
    // Buffer policy for progressive / dash_pair: Chromium's default
    // preload is metadata-only until play; "auto" lets it run ahead.
    videoEl.preload = "auto";
    videoEl.src = videoSrc;
    videoEl.load();
  };

  /* ---- MSE segment playback (seamless quality switching) ---- */

  const streamDurationSecs = (stream) =>
    (Number(stream?.approxDurationMs) || 0) / 1000 ||
    Number(opts.durationSecs) || watchPayload.details?.durationSecs || 0;

  /** Proxy registration for a stream, cached per signed URL. */
  const resolveProxy = (stream) => {
    let pending = proxyCache.get(stream.url);
    if (!pending) {
      pending = Promise.resolve().then(() => api.streamProxy(stream));
      proxyCache.set(stream.url, pending);
      pending.catch(() => proxyCache.delete(stream.url));
    }
    return pending;
  };

  /**
   * One bounded range through the media proxy, as bytes. Split
   * into 4MB spans so no request ever hits the proxy's upstream
   * range cap; a 410 stream_expired answer is tagged so the MSE
   * engine routes it to the re-resolve path, not a retry.
   */
  const fetchRange = async (url, start, end, signal) => {
    const chunks = [];
    let total = 0;
    for (let at = start; at <= end; at += 4 * 1024 * 1024) {
      const spanEnd = Math.min(end, at + 4 * 1024 * 1024 - 1);
      const res = await fetch(url, {
        headers: { Range: `bytes=${at}-${spanEnd}` },
        signal,
      });
      if (res.status === 410) {
        const marker = proxyErrorMarker(await res.text().catch(() => ""));
        const err = new Error(marker || "stream expired");
        err.code = "stream_expired";
        throw err;
      }
      if (res.status !== 206 && res.status !== 200) {
        throw new Error(`media proxy range failed (${res.status})`);
      }
      const body = new Uint8Array(await res.arrayBuffer());
      // A 200 means the range was ignored and the whole file is
      // coming: only the asked span is usable, and only when the
      // span starts at 0 is it certainly the right bytes.
      const usable = res.status === 200
        ? (at === 0 ? body.slice(0, spanEnd + 1) : null)
        : body.slice(0, spanEnd - at + 1);
      if (!usable || usable.length !== spanEnd - at + 1) {
        throw new Error("media proxy range returned short bytes");
      }
      chunks.push(usable);
      total += usable.length;
    }
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.length; }
    return out;
  };

  const destroyMse = () => {
    if (mse) { mse.destroy(); mse = null; }
  };

  /** MSE gave up (not expiry): fall back to a src swap in place. */
  const mseFallback = (err) => {
    if (stopped || mseFailed) return; // sb error + video error can both fire
    mseFailed = true;
    destroyMse();
    const t = firstFrameSeen ? videoEl.currentTime || 0 : Number(opts.startAt) || 0;
    const wasPlaying = !videoEl.paused && !videoEl.ended;
    try {
      if (attemptId != null) {
        notePlayback(attemptId, "mse-fallback", {
          message: String(err?.message || err || "").slice(0, 120),
          atSecs: Math.round(t),
        });
      }
    } catch { /* ignore */ }
    load(currentStream, { resumeAt: t, resumePlay: wasPlaying || !firstFrameSeen, forceSrcSwap: true });
  };

  /**
   * Starts the MSE engine for `stream`. The audio element is set
   * exactly as on the src path and then left alone; quality
   * switches after this never touch it.
   */
  const startMse = async (stream, resumeAt, resumePlay) => {
    const pr = await resolveProxy(stream);
    if (stopped) return false;
    const override = audioOverrideUrl();
    ensureAudio(streamAudioUrl(pr, stream) || override, false);
    mode = "mse";
    mse = new MseVideoEngine({
      videoEl,
      fetchRange,
      resolveUrl: async (s) => streamVideoUrl(await resolveProxy(s), s),
      durationSecs: streamDurationSecs(stream),
      onFirstAppend: () => { if (resumePlay) tryPlay(); },
      onSwitch: (s, switchTime) => {
        try {
          if (attemptId != null) {
            notePlayback(attemptId, "quality-switch-seamless", {
              toHeight: s.height || 0,
              atSecs: Math.round(switchTime),
            });
          }
        } catch { /* ignore */ }
      },
      onExpired: () => {
        destroyMse();
        if (opts.onExpired) {
          setStatus("Stream refused, reloading…");
          opts.onExpired();
        } else {
          mseFallback(new Error("stream expired"));
        }
      },
      onFatal: (err) => mseFallback(err),
    });
    // Fire and forget: first frame, expiry and failure all arrive
    // through the callbacks above, like the media element's own
    // async load on the src path.
    mse.start(stream, { startAt: resumeAt }).catch((err) => {
      if (!stopped && mse) mseFallback(err);
    });
    setStatus("");
    return true;
  };

  /**
   * Moves playback to rendition `next`: a segment switch when the
   * MSE engine is live and `next` carries segment info (buffer,
   * position, play state and audio all keep going), else the old
   * src swap at the same position. A failed segment switch falls
   * back to that same src swap, once, and latches MSE off.
   */
  const switchQualityTo = async (next) => {
    if (!next || next === currentStream) return;
    const t = videoEl.currentTime || 0;
    const wasPlaying = !videoEl.paused && !videoEl.ended;
    if (mse && mse.active && mseEligible(next, streamDurationSecs(next)) && mseSupported(next)) {
      const seq = ++switchSeq;
      const ok = await mse.switchTo(next);
      if (stopped || seq !== switchSeq) return; // a newer pick owns the state
      if (ok) {
        const prevAudioUrl = currentStream?.audioUrl || null;
        currentStream = next;
        // Same audio track for every quality: the element is only
        // re-pointed if this rendition somehow carries another.
        if ((next.audioUrl || null) !== prevAudioUrl && !audioOverrideUrl()) {
          try {
            const pr = await resolveProxy(next);
            if (!stopped && seq === switchSeq) ensureAudio(streamAudioUrl(pr, next), false);
          } catch { /* keep the playing audio */ }
        }
        notifyQuality("switch-seamless");
        return;
      }
      if (mse && mse.expired) return; // re-resolve already running
      mseFailed = true;
      destroyMse();
    }
    await load(next, { resumeAt: t, resumePlay: wasPlaying, forceSrcSwap: !!mseFailed });
    notifyQuality("switch");
  };

  /**
   * Re-points the current stream through the loopback proxy (right
   * User-Agent/Referer, bounded upstream ranges), keeping position
   * and play state. Returns true when the switch happened.
   */
  const switchToProxy = async (stream) => {
    if (!stream || !stream.url || typeof api.streamProxy !== "function") return false;
    const at = videoEl.currentTime || 0;
    const wasPlaying = !videoEl.paused && !videoEl.ended;
    let pr;
    try { pr = await api.streamProxy(stream); } catch { return false; }
    if (stopped) return false;
    const vUrl = streamVideoUrl(pr, stream);
    const aUrl = audioOverrideUrl() ? null : streamAudioUrl(pr, stream);
    if (!vUrl || vUrl === (videoEl.currentSrc || videoEl.src)) return false;
    destroyMse();
    mode = "proxy";
    loadStartedAt = Date.now();
    waitingSince = null;
    if (aUrl && currentAudioEl && currentAudioEl.getAttribute("src") !== aUrl) {
      currentAudioEl.preload = "auto";
      currentAudioEl.src = aUrl;
      currentAudioEl.load();
    }
    videoEl.addEventListener("loadedmetadata", () => {
      seekBoth(resumeTarget(at));
      if (wasPlaying || !firstFrameSeen) tryPlay();
    }, { once: true });
    videoEl.preload = "auto";
    videoEl.src = vUrl;
    videoEl.load();
    setStatus("");
    return true;
  };

  /**
   * Falls back to the direct googlevideo URLs (proxy path errored),
   * keeping position and play state.
   */
  const switchToDirect = (stream) => {
    if (!stream || !stream.url) return false;
    const at = videoEl.currentTime || 0;
    const wasPlaying = !videoEl.paused && !videoEl.ended;
    destroyMse();
    mode = "direct";
    loadStartedAt = Date.now();
    waitingSince = null;
    const override = audioOverrideUrl();
    const aUrl = override || (stream.kind === "dash_pair" && stream.audioUrl ? stream.audioUrl : null);
    videoEl.addEventListener("loadedmetadata", () => {
      seekBoth(resumeTarget(at));
      if (wasPlaying || !firstFrameSeen) tryPlay();
    }, { once: true });
    applySources(stream.url, aUrl, !!override && stream.kind !== "dash_pair");
    setStatus("");
    return true;
  };

  const onVideoError = async () => {
    if (stopped || busy) return;
    if (mode === "mse" && mse) {
      // The MediaSource itself errored (decode): one src-swap
      // fallback at the same position, MSE latched off.
      mseFallback(new Error(`MSE playback error (${formatVideoError(videoEl.error)})`));
      return;
    }
    // An error with no source is the element being torn down or
    // re-sourced, not a stream failure.
    if (!videoEl.getAttribute("src") && !videoEl.currentSrc) return;
    busy = true;
    try {
      const stream = currentStream;
      // 1. One path failed: try the other (proxy first, direct
      //    fallback; a direct stall may already have switched back).
      if (mode === "proxy" && stream && stream.url && !triedDirectFallback) {
        triedDirectFallback = true;
        setStatus("Trying the direct stream…");
        if (switchToDirect(stream)) return;
      }
      if (mode === "direct" && stream && stream.url) {
        setStatus("Trying the media proxy…");
        if (await switchToProxy(stream)) return;
      }
      // 2. Both paths failed. The signed URL itself is being
      //    refused (expired, or range-limited for this visitor: an
      //    open-ended Range gets 403 while a 1-byte probe succeeds,
      //    so probing cannot tell). The only recovery is minting
      //    fresh streams — hand back to the page to re-resolve.
      //    The caller caps auto-retries and offers a manual retry.
      //    The proxy saw the upstream 403/410 and invalidated the
      //    cached resolution, so the re-resolve mints fresh URLs
      //    instead of being handed the same dead ones.
      if (opts.onExpired) {
        setStatus("Stream refused, reloading…");
        opts.onExpired();
        return;
      }
      const detail = `${mode} stream failed (${formatVideoError(videoEl.error)})`;
      setStatus("Could not play this video — " + detail);
      opts.onError && opts.onError(new Error(detail));
    } finally {
      busy = false;
    }
  };
  /** The audio track of a dash_pair failed: same recovery as video. */
  const onAudioError = () => {
    if (stopped || busy) return;
    onVideoError();
  };
  videoEl.addEventListener("play", onPlay);
  videoEl.addEventListener("pause", onPause);
  videoEl.addEventListener("ended", onEnded);
  videoEl.addEventListener("seeked", onSeeked);
  videoEl.addEventListener("ratechange", onRate);
  videoEl.addEventListener("volumechange", syncVolume);
  videoEl.addEventListener("error", onVideoError);
  videoEl.addEventListener("timeupdate", syncAudio);
  videoEl.addEventListener("waiting", onWaiting);

  const onTimeUpdate = () => {
    if (!sponsorOn) return;
    const seg = coveringSegment(sponsorSegments, videoEl.currentTime || 0);
    if (seg && opts.sponsorSegmentEnabled && !opts.sponsorSegmentEnabled(seg)) return;
    if (seg) {
      videoEl.currentTime = seg.end + 0.01;
      if (currentAudioEl) currentAudioEl.currentTime = seg.end + 0.01;
      opts.onSponsorSkip && opts.onSponsorSkip(seg);
    }
  };
  videoEl.addEventListener("timeupdate", onTimeUpdate);

  // First frame: measure attach -> first "playing" into diagnostics
  // (and opts.onFirstFrame when the caller wants it live).
  const onPlaying = () => {
    // Stall recovery: resume the held audio where it stopped. The
    // video clock froze during the stall, so positions still line
    // up; only a real drift earns one alignment seek.
    if (audioHeldForStall) {
      audioHeldForStall = false;
      if (currentAudioEl && currentAudioEl.getAttribute("src") && !videoEl.ended) {
        seekAudioToVideo();
        currentAudioEl.play().catch(() => {});
      }
    }
    if (!audioGateOpen) {
      // `playing` alone can precede the presented frame (poster
      // still covering): open on rVFC, with a bounded fallback so
      // sound can never stay trapped if rVFC does not fire.
      if (typeof videoEl.requestVideoFrameCallback === "function") {
        videoEl.requestVideoFrameCallback(() => openAudioGate());
        if (!gateFallbackTimer) gateFallbackTimer = setTimeout(openAudioGate, 350);
      } else {
        openAudioGate();
      }
    }
    if (firstFrameSeen) return;
    firstFrameSeen = true;
    const now = typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    const ms = Math.max(0, Math.round(now - attachStartedAt));
    try {
      if (attemptId != null) {
        markPlaybackPlaying(attemptId);
        const truth = sampleTruth("first-frame");
        notePlayback(attemptId, "first-frame", {
          msToFirstFrame: ms,
          startHeight: currentStream ? currentStream.height || 0 : 0,
          actualWidth: truth.actualWidth, actualHeight: truth.actualHeight,
          streamBitrateKbps: truth.streamBitrateKbps, codec: truth.codec,
          mismatch: truth.mismatch,
        });
      }
    } catch { /* diagnostics never breaks playback */ }
    qoe.firstFrameMs = ms;
    noteQoe("first-frame", { msToFirstFrame: ms });
    try { opts.onFirstFrame && opts.onFirstFrame(ms); } catch { /* ignore */ }
  };
  videoEl.addEventListener("playing", onPlaying);

  // Ramp check on the same cadence as the SponsorBlock/sync ticks.
  // playedSecs accumulates real playback only: seek and SponsorBlock
  // jumps are excluded by the delta cap.
  const onRampCheck = () => {
    const t = videoEl.currentTime || 0;
    if (lastTickTime != null && !videoEl.paused) {
      const dt = t - lastTickTime;
      if (dt > 0 && dt < 1.5) playedSecs += dt;
    }
    lastTickTime = t;
    if (!rampTarget || stopped || busy) return;
    if (!shouldRamp({
      explicit: explicitQuality,
      ramped,
      paused: !!videoEl.paused,
      ended: !!videoEl.ended,
      seamless: !!(mse && mse.active),
      playedSecs,
      bufferedAhead: bufferedAheadAt(videoEl.buffered, t),
      currentTime: t,
      duration: videoEl.duration || 0,
    })) return;
    const target = rampTarget;
    rampTarget = null;
    ramped = true;
    try {
      if (attemptId != null) {
        notePlayback(attemptId, "quality-ramp", {
          fromHeight: currentStream ? currentStream.height || 0 : 0,
          toHeight: target.height || 0,
          atSecs: Math.round(t),
        });
      }
    } catch { /* ignore */ }
    qoe.qualitySwitches.push({
      from: currentStream ? currentStream.height || 0 : 0,
      to: target.height || 0, atSecs: Math.round(t), manual: false,
      seamless: !!(mse && mse.active),
    });
    noteQoe("quality-ramp", { toHeight: target.height || 0 });
    // Same switch as a manual quality change: on MSE a segment
    // switch (buffer/position/audio keep playing), else a src
    // swap keeping position and the buffered audio track.
    switchQualityTo(target);
  };
  videoEl.addEventListener("timeupdate", onRampCheck);

  async function load(stream, opts = {}) {
    if (!stream) {
      setStatus("No playable stream available.");
      return;
    }
    const resumeAt = Number(opts.resumeAt) || 0;
    // Autoplay once the new stream's metadata is in; a quality switch while
    // the video was paused passes `resumePlay: false` to stay paused.
    const resumePlay = opts.resumePlay !== false;
    const seq = ++loadSeq;
    currentStream = stream;
    loadStartedAt = Date.now();
    waitingSince = null;
    triedDirectFallback = false;
    destroyHls();
    busy = false;
    // Segment playback first: a dash_pair stream with init/index
    // ranges plays through MSE, so this and every later quality
    // change is a segment switch, not a src swap. A dash->dash
    // load while the engine is live (audio-track change,
    // re-resolve) is that same seamless switch. Any failure
    // latches MSE off and falls through to the src path below at
    // the same position.
    if (!opts.forceSrcSwap && stream.kind === "dash_pair" && !mseFailed &&
        typeof api.streamProxy === "function" &&
        mseEligible(stream, streamDurationSecs(stream)) && mseSupported(stream)) {
      if (mse && mse.active) {
        const ok = await mse.switchTo(stream);
        if (stopped || seq !== loadSeq) return;
        if (ok) {
          try {
            const pr = await resolveProxy(stream);
            if (!stopped && seq === loadSeq) {
              const before = currentAudioEl?.getAttribute("src");
              ensureAudio(streamAudioUrl(pr, stream) || audioOverrideUrl(), false);
              // A changed audio track (not a quality switch: same
              // src, untouched) starts at the playhead, not at 0.
              if (currentAudioEl && currentAudioEl.getAttribute("src") !== before) {
                const at = videoEl.currentTime || 0;
                const seekAudio = () => {
                  try { currentAudioEl.currentTime = videoEl.currentTime || at; } catch { /* ignore */ }
                  if (audioGateOpen && !videoEl.paused && !videoEl.ended) currentAudioEl.play().catch(() => {});
                };
                if (currentAudioEl.readyState >= 1) seekAudio();
                else currentAudioEl.addEventListener("loadedmetadata", seekAudio, { once: true });
              }
            }
          } catch { /* keep the playing audio */ }
          mode = "mse";
          setStatus("");
          return;
        }
        if (mse && mse.expired) return; // re-resolve already running
        mseFailed = true;
        destroyMse();
      } else {
        try {
          if (await startMse(stream, resumeAt, resumePlay)) return;
          if (stopped || seq !== loadSeq) return;
        } catch { mseFailed = true; destroyMse(); }
      }
    }
    destroyMse();
    videoEl.addEventListener("loadedmetadata", () => {
      // Explicit, incl. 0: a reused element must not keep the last
      // video's position. resumeTarget only moves this forward to
      // audio that kept playing through a switch (never back).
      seekBoth(resumePlay ? resumeTarget(resumeAt) : resumeAt);
      if (resumePlay) tryPlay();
    }, { once: true });
    if (stream.kind === "hls") {
      // HLS needs the loopback proxy: hls.js fetches the playlists and the
      // proxy rewrites every URI in the master playlist to go through /media.
      mode = "hls";
      setStatus("Loading stream…");
      let proxyResult;
      try {
        proxyResult = await api.streamProxy(stream);
      } catch (e) {
        setStatus("Could not start the media proxy.");
        opts.onError && opts.onError(e);
        return;
      }
      if (stopped || seq !== loadSeq) return;
      const vUrl = streamVideoUrl(proxyResult, stream);
      // hls.js is lazy (frontend agent's window.__loadHls): only an
      // actual HLS stream pays its parse cost. It may resolve to the
      // constructor or just install window.Hls; both are accepted,
      // and a missing/failed loader falls back to the global.
      let HlsCtor = typeof window !== "undefined" ? window.Hls : null;
      if (!HlsCtor && typeof window !== "undefined" && typeof window.__loadHls === "function") {
        try { HlsCtor = (await window.__loadHls()) || window.Hls || null; }
        catch { HlsCtor = window.Hls || null; }
        if (stopped || seq !== loadSeq) return;
      }
      if (HlsCtor && HlsCtor.isSupported && HlsCtor.isSupported()) {
        hls = new HlsCtor({
          ...HLS_BUFFER_CONFIG,
          // Start level from remembered bandwidth instead of the
          // 500kbps default guess (which starts HLS at the bottom).
          abrEwmaDefaultEstimate: Math.max(500000, (bandwidthMemory?.kbps || 0) * 1000),
        });
        hls.loadSource(vUrl);
        hls.attachMedia(videoEl);
        hls.on(HlsCtor.Events.ERROR, (_evt, data) => {
          if (data && data.fatal) {
            if (opts.onExpired) {
              setStatus("Stream refused, reloading…");
              opts.onExpired();
            } else {
              setStatus("HLS playback error.");
              opts.onError && opts.onError(new Error(data.type || "hls error"));
            }
          }
        });
      } else {
        videoEl.preload = "auto";
        videoEl.src = vUrl;
      }
      // A picked dub over HLS plays on the audio element, video muted.
      const hlsOverride = audioOverrideUrl();
      if (hlsOverride) applySeparateAudio(hlsOverride);
      setStatus("");
      return;
    }
    // dash_pair / progressive: loopback proxy first (module header),
    // direct googlevideo URLs only if the proxy is unavailable.
    const override = audioOverrideUrl();
    const aUrl = override || (stream.kind === "dash_pair" && stream.audioUrl ? stream.audioUrl : null);
    if (typeof api.streamProxy === "function") {
      try {
        const pr = await api.streamProxy(stream);
        if (stopped || seq !== loadSeq) return;
        const vUrl = streamVideoUrl(pr, stream);
        const pUrl = override || streamAudioUrl(pr, stream);
        if (vUrl) {
          mode = "proxy";
          applySources(vUrl, pUrl, !!override && stream.kind !== "dash_pair");
          setStatus("");
          return;
        }
      } catch { /* proxy unavailable: direct below */ }
    }
    mode = "direct";
    applySources(stream.url, aUrl, !!override && stream.kind !== "dash_pair");
    setStatus("");
  }

  /* ---- player extras: audio picker, subtitle delay, storyboard,
     chapters/heatmap, QoE/bandwidth (injected into AniFam chrome;
     yt-chrome.js itself is another worker's file) ---- */
  const extraCleanups = [];
  const onExtra = (target, type, fn, options) => {
    if (!target || !target.addEventListener) return;
    target.addEventListener(type, fn, options);
    extraCleanups.push(() => target.removeEventListener(type, fn, options));
  };
  const playerRoot = () =>
    (typeof document !== "undefined" && document.getElementById("player-root")) || null;
  let toastTimer = null;
  const playerToast = (msg, ms = 2400) => {
    if (opts.onToast) { opts.onToast(msg, ms); return; }
    const t = typeof document !== "undefined" && document.getElementById("p-toast");
    if (!t) return;
    t.classList.remove("aspect");
    t.textContent = msg;
    t.classList.add("on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("on"), ms);
  };

  /** The picked track's own audio URL, when it differs from the stream's. */
  function audioOverrideUrl() {
    if (!selectedAudio || !selectedAudio.url) return null;
    if (currentStream && currentStream.audioUrl === selectedAudio.url) return null;
    if (currentStream && String(currentStream.audioTrackId ?? currentStream.audioId ?? "") === selectedAudio.id) return null;
    return selectedAudio.url;
  }

  /** Plays `url` on the audio element over a muted video element. */
  function applySeparateAudio(url) {
    if (!currentAudioEl) {
      currentAudioEl = audioEl || document.getElementById("yt-audio") || document.createElement("audio");
      currentAudioEl.id = "yt-audio";
      if (!currentAudioEl.parentElement) {
        videoEl.parentElement && videoEl.parentElement.appendChild(currentAudioEl);
      }
      currentAudioEl.addEventListener("error", onAudioError);
    }
    separateAudio = true;
    setVideoMuted(true);
    if (currentAudioEl.getAttribute("src") !== url) {
      currentAudioEl.src = url;
      currentAudioEl.preload = "auto";
      currentAudioEl.load();
    }
    currentAudioEl.playbackRate = videoEl.playbackRate || 1;
    syncVolume();
    seekBoth(videoEl.currentTime || 0);
    if (audioGateOpen && !videoEl.paused && !videoEl.ended) currentAudioEl.play().catch(() => {});
    else holdAudioUntilFrame();
  }

  /**
   * Switches audio track keeping position and play state, like a
   * quality switch. Returns true when the switch actually happened;
   * a metadata-only track (no URL, no stream naming it, no resolver)
   * is reported, never faked.
   */
  async function setAudioTrack(trackId) {
    const track = audioTracks.find((t) => t.id === String(trackId));
    if (!track) return false;
    if (selectedAudio && selectedAudio.id === track.id) return true;
    const t = videoEl.currentTime || 0;
    const wasPlaying = !videoEl.paused && !videoEl.ended;
    const trackStream = streamForAudioTrack(streams, track.id, currentStream?.height || 0);
    let resolvedUrl = track.url || null;
    if (!trackStream && !resolvedUrl && typeof opts.resolveAudioTrack === "function") {
      try {
        const r = await opts.resolveAudioTrack(track);
        resolvedUrl = typeof r === "string" ? r : r?.url || r?.audioUrl || null;
        if (r && typeof r === "object" && r.kind) {
          selectedAudio = track;
          await load(r, { resumeAt: t, resumePlay: wasPlaying });
          return finishAudioSwitch(track);
        }
      } catch { /* honest failure below */ }
    }
    if (trackStream && trackStream !== currentStream) {
      selectedAudio = track;
      await load(trackStream, { resumeAt: t, resumePlay: wasPlaying });
      return finishAudioSwitch(track);
    }
    if (resolvedUrl) {
      selectedAudio = { ...track, url: resolvedUrl };
      audioTracks = audioTracks.map((x) => (x.id === track.id ? selectedAudio : x));
      if (currentStream && currentStream.kind === "dash_pair") {
        separateAudio = false;
        if (videoEl.muted && !userMuted && audioGateOpen) setVideoMuted(false);
        if (!currentAudioEl) {
          applySeparateAudio(resolvedUrl);
          separateAudio = false;
          gateMutedVideo = !audioGateOpen && !userMuted;
          setVideoMuted(userMuted || !audioGateOpen);
          syncVolume();
        }
        else {
          if (currentAudioEl.getAttribute("src") !== resolvedUrl) {
            currentAudioEl.src = resolvedUrl;
            currentAudioEl.preload = "auto";
            currentAudioEl.load();
          }
          currentAudioEl.playbackRate = videoEl.playbackRate || 1;
          syncVolume();
          seekBoth(t);
          if (wasPlaying && audioGateOpen) currentAudioEl.play().catch(() => {});
        }
      } else {
        applySeparateAudio(resolvedUrl);
      }
      return finishAudioSwitch(track);
    }
    if (trackStream === currentStream) {
      selectedAudio = track;
      return finishAudioSwitch(track);
    }
    playerToast(`Audio track "${audioTrackLabel(track)}" has no playable stream in this video`, 3600);
    return false;
  }
  function finishAudioSwitch(track) {
    qoe.audioSwitches++;
    noteQoe("audio-switch", { language: track.language || track.id, isAutoDubbed: track.isAutoDubbed });
    // Recorded for a future explicit default-audio setting only;
    // the next video still starts on Original. Not in incognito.
    if (!incognitoNow()) {
      try { localStorage.setItem("yt.audio-language", track.language || track.id); } catch { /* ignore */ }
    }
    playerToast(`Audio ${audioTrackLabel(track)}`, 1800);
    try { opts.onAudioTrack && opts.onAudioTrack(track); } catch { /* ignore */ }
    repaintExtras();
    return true;
  }

  /* ---- subtitle delay ---- */
  const applySubtitleDelay = () => {
    try {
      for (const track of videoEl.textTracks || []) {
        if (track.mode === "showing" && track.cues) {
          applySubtitleDelayToCues([...track.cues], subtitleDelayMs);
        }
      }
    } catch { /* ignore */ }
  };
  const setSubtitleDelay = (ms, announce = true) => {
    subtitleDelayMs = clampSubtitleDelay(ms);
    try { localStorage.setItem("yt.subtitle-delay-ms", String(subtitleDelayMs)); } catch { /* ignore */ }
    applySubtitleDelay();
    if (announce) playerToast(`Subtitle delay ${formatSubtitleDelay(subtitleDelayMs)}`, 1600);
    repaintExtras();
    return subtitleDelayMs;
  };
  let lastCuePoll = 0;
  onExtra(videoEl, "timeupdate", () => {
    const now = Date.now();
    if (subtitleDelayMs && now - lastCuePoll > 600) {
      lastCuePoll = now;
      applySubtitleDelay(); // cues that loaded after the offset was set
    }
  });
  try {
    if (videoEl.textTracks && videoEl.textTracks.addEventListener) {
      onExtra(videoEl.textTracks, "addtrack", () => setTimeout(applySubtitleDelay, 300));
    }
  } catch { /* ignore */ }
  // G/H subtitle delay, VLC style (G -, H +, Shift = 5 steps).
  // No popup row: the toast shows the delay in ms.
  onExtra(typeof document !== "undefined" ? document : null, "keydown", (e) => {
    if (stopped || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code !== "KeyG" && e.code !== "KeyH") return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    const root = playerRoot();
    if (root && root.hidden) return;
    e.preventDefault();
    const step = SUBTITLE_DELAY_STEP_MS * (e.shiftKey ? 5 : 1);
    setSubtitleDelay(subtitleDelayMs + (e.code === "KeyH" ? step : -step));
  });

  // While a dub plays over a muted progressive/HLS video, the mute
  // button / M key must toggle the dub, not unmute the original.
  const toggleSeparateMute = () => {
    userMuted = !userMuted;
    try {
      const prefs = JSON.parse(localStorage.getItem("youtube.player.prefs")) || {};
      localStorage.setItem("youtube.player.prefs", JSON.stringify({ ...prefs, muted: userMuted }));
    } catch { /* ignore */ }
    syncVolume();
    const btn = document.getElementById("p-mute");
    if (btn) btn.innerHTML = icon(userMuted || videoEl.volume === 0 ? "volumeOff" : "volume", 18);
    const vol = document.getElementById("p-vol");
    if (vol && document.activeElement !== vol) vol.value = Math.round((userMuted ? 0 : videoEl.volume) * 100);
  };
  if (typeof window !== "undefined") {
    onExtra(window, "click", (e) => {
      if (!separateAudio || stopped) return;
      if (e.target.closest && e.target.closest("#p-mute")) {
        e.preventDefault();
        e.stopPropagation();
        toggleSeparateMute();
      }
    }, true);
    onExtra(window, "keydown", (e) => {
      if (!separateAudio || stopped || e.code !== "KeyM" || e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      e.preventDefault();
      e.stopPropagation();
      toggleSeparateMute();
    }, true);
  }

  /* ---- QoE rebuffer + bandwidth sampling ---- */
  let rebufferStartedAt = null;
  onExtra(videoEl, "waiting", () => {
    if (firstFrameSeen && !videoEl.seeking && !stopped && rebufferStartedAt == null) {
      rebufferStartedAt = Date.now();
    }
  });
  onExtra(videoEl, "playing", () => {
    if (rebufferStartedAt != null) {
      const ms = Date.now() - rebufferStartedAt;
      rebufferStartedAt = null;
      if (ms > 120) {
        qoe.rebufferCount++;
        qoe.rebufferMs += ms;
        noteQoe("rebuffer", { ms, count: qoe.rebufferCount });
      }
    }
  });
  let bwSample = null;
  let bwMemory = bandwidthMemory;
  let bwWrittenAt = 0;
  const bufferedEndAt = (t) => {
    try {
      for (let i = 0; i < videoEl.buffered.length; i++) {
        if (videoEl.buffered.start(i) <= t + 0.5) return videoEl.buffered.end(i);
      }
    } catch { /* ignore */ }
    return 0;
  };
  onExtra(videoEl, "timeupdate", () => {
    if (stopped || videoEl.paused || videoEl.seeking || !firstFrameSeen) return;
    const now = Date.now();
    const end = bufferedEndAt(videoEl.currentTime || 0);
    if (!bwSample) { bwSample = { at: now, end }; return; }
    const wallSecs = (now - bwSample.at) / 1000;
    if (wallSecs < 2) return;
    const gainedSecs = end - bwSample.end;
    bwSample = { at: now, end };
    // Buffered seconds gained per wall second, at this rendition's
    // bitrate, is the throughput the connection just proved —
    // unless the buffer is deep and Chromium stopped downloading
    // ahead, in which case the sample proves nothing (see
    // bandwidthSampleKbps) and must not drag the memory down.
    sampleTruth("tick");
    const kbps = bandwidthSampleKbps({
      gainedSecs, wallSecs,
      bufferedAhead: Math.max(0, end - (videoEl.currentTime || 0)),
      height: currentStream?.height, stream: currentStream,
    });
    if (!kbps) return;
    bwMemory = foldBandwidthSample(bwMemory, kbps, qoe.rebufferCount === 0 ? qoe.startHeight : 0);
    if (now - bwWrittenAt > 5000) {
      bwWrittenAt = now;
      writeBandwidthMemory(bwMemory);
    }
  });

  /* ---- settings popup injection (AniFam one-line dropdown) ---- */
  let audioSelectOpen = false;
  let chaptersSelectOpen = false;
  const elx = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else if (k === "html") node.innerHTML = v;
      else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
      else if (k === "hidden") node.hidden = !!v;
      else node.setAttribute(k, v);
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      node.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return node;
  };
  // AniFam _selectField, copied: label + one-line box (current value
  // + chevron) + overlay list that never grows the sheet.
  const selectFieldX = (label, open, currentLabel, options, onToggle) => {
    const menu = elx("div", { class: "pm-list pm-lang-menu pm-select-menu", role: "listbox", hidden: !open },
      options.map((o) => elx("button", {
        class: "pm-row" + (o.active ? " on" : ""), type: "button", role: "option",
        "aria-selected": String(!!o.active),
        onclick: o.onclick,
      }, elx("span", { class: "pm-row-name" }, o.label),
         elx("span", { class: "pm-row-check", html: icon("check", 14) }))));
    return elx("div", { class: "pm-field pm-select-field", "data-yt-extra": label.toLowerCase() },
      elx("span", { class: "pm-field-label" }, label),
      elx("div", { class: "pm-select" },
        elx("button", {
          class: "pm-lang-btn" + (open ? " on" : ""), type: "button",
          "aria-haspopup": "listbox", "aria-expanded": String(open), title: label,
          onclick: onToggle,
        }, elx("span", { class: "pm-lang-name" }, currentLabel),
           elx("span", { class: "pm-lang-chev", html: icon("chevronDown", 14) })),
        menu));
  };
  const durationSecs = () =>
    videoEl.duration || opts.durationSecs || watchPayload.details?.durationSecs || 0;
  const currentChapters = () => normalizeChapters(extras.chapters, durationSecs());

  function injectMenuExtras(menu) {
    if (!menu || menu.hidden || menu.querySelector("[data-yt-extra]")) return;
    const groupEl = menu.querySelector(".pm-group");
    if (!groupEl) return;
    const fields = [...groupEl.querySelectorAll(":scope > .pm-field")];
    const fieldByLabel = (name) =>
      fields.find((f) => f.querySelector(".pm-field-label")?.textContent.trim() === name);
    let anchor = fieldByLabel("Quality") || fieldByLabel("Speed") || fields[fields.length - 1] || null;
    const insertAfter = (node) => {
      if (anchor && anchor.parentElement === groupEl) anchor.after(node);
      else groupEl.append(node);
      anchor = node;
    };
    // Audio: AniFam hides the field at one track; with more, the
    // box shows the current voice and every track lists inside,
    // Original first.
    if (audioTracks.length > 1) {
      insertAfter(selectFieldX(
        "Audio", audioSelectOpen, audioTrackLabel(selectedAudio),
        audioTracks.map((track) => ({
          label: audioTrackLabel(track),
          active: !!selectedAudio && selectedAudio.id === track.id,
          onclick: async () => {
            audioSelectOpen = false;
            await setAudioTrack(track.id);
            repaintExtras();
          },
        })),
        () => { audioSelectOpen = !audioSelectOpen; chaptersSelectOpen = false; repaintExtras(); }
      ));
    }
    const chapters = currentChapters();
    if (chapters.length) {
      const active = chapterAt(chapters, videoEl.currentTime || 0);
      insertAfter(selectFieldX(
        "Chapters", chaptersSelectOpen,
        active ? active.title : "Chapters",
        chapters.map((c) => ({
          label: `${formatDuration(c.start)}  ${c.title}`,
          active: !!active && active.start === c.start,
          onclick: () => {
            chaptersSelectOpen = false;
            seekBoth(c.start + 0.01);
            if (videoEl.paused) videoEl.play().catch(() => {});
            repaintExtras();
          },
        })),
        () => { chaptersSelectOpen = !chaptersSelectOpen; audioSelectOpen = false; repaintExtras(); }
      ));
    }
    // Flip an open dropdown upward when the sheet bottom would clip it.
    requestAnimationFrame(() => {
      const open = menu.querySelector("[data-yt-extra] .pm-select-menu:not([hidden])");
      if (!open) return;
      const sheet = menu.getBoundingClientRect();
      const box = open.parentElement.getBoundingClientRect();
      const list = open.getBoundingClientRect();
      if (list.height > sheet.bottom - box.bottom && box.top - sheet.top > sheet.bottom - box.bottom) {
        open.classList.add("pm-select-up");
      }
    });
  }
  function repaintExtras() {
    const menu = typeof document !== "undefined" && document.getElementById("p-menu");
    if (!menu || menu.hidden) return;
    menu.querySelectorAll("[data-yt-extra]").forEach((n) => n.remove());
    injectMenuExtras(menu);
  }
  let menuObserver = null;
  const watchMenu = () => {
    const menu = document.getElementById("p-menu");
    if (!menu || typeof MutationObserver === "undefined") return;
    menuObserver = new MutationObserver(() => injectMenuExtras(menu));
    menuObserver.observe(menu, { childList: true });
    extraCleanups.push(() => menuObserver && menuObserver.disconnect());
    injectMenuExtras(menu);
  };

  /* ---- seekbar: storyboard sprite, chapter segments, heatmap ---- */
  let spriteEl = null;
  let tipChapterEl = null;
  const paintTipExtras = (t) => {
    const tip = document.getElementById("p-tip");
    if (!tip) return;
    const frame = tip.querySelector(".seek-tip-frame");
    const clone = tip.querySelector(".seek-tip-video");
    const sb = storyboardFrameAt(extras.storyboard, t, durationSecs());
    if (sb && frame) {
      if (!spriteEl) {
        spriteEl = elx("span", { class: "seek-tip-sprite", "aria-hidden": "true" });
        frame.append(spriteEl);
      }
      const scale = 160 / sb.width;
      spriteEl.style.backgroundImage = `url("${sb.url.replace(/"/g, "%22")}")`;
      spriteEl.style.backgroundSize = `${sb.columns * 160}px ${sb.rows * sb.height * scale}px`;
      spriteEl.style.backgroundPosition = `${-sb.x * scale}px ${-sb.y * scale}px`;
      spriteEl.hidden = false;
      if (clone) clone.style.visibility = "hidden";
      frame.hidden = false;
      frame.style.aspectRatio = `${sb.width} / ${sb.height}`;
    } else if (spriteEl) {
      // No storyboard: the clone-frame preview stays in charge.
      spriteEl.hidden = true;
      if (clone) clone.style.visibility = "";
      if (frame) frame.style.aspectRatio = "";
    }
    const chapters = currentChapters();
    const chapter = chapters.length ? chapterAt(chapters, t) : null;
    if (chapter) {
      if (!tipChapterEl) {
        tipChapterEl = elx("span", { class: "seek-tip-chapter" });
        tip.prepend(tipChapterEl);
      }
      tipChapterEl.textContent = chapter.title;
      tipChapterEl.hidden = false;
    } else if (tipChapterEl) {
      tipChapterEl.hidden = true;
    }
  };
  const paintSeekbarExtras = () => {
    const track = document.getElementById("p-track");
    if (!track) return;
    track.querySelectorAll(".yt-chapter-segs, .yt-heatmap").forEach((n) => n.remove());
    const dur = durationSecs();
    const chapters = currentChapters();
    if (chapters.length && dur > 0) {
      const segs = elx("div", { class: "yt-chapter-segs", "aria-hidden": "true" },
        chapters.map((c) => elx("span", {
          class: "yt-chapter-seg",
          title: c.title,
          style: `left:${(c.start / dur) * 100}%;width:calc(${((c.end - c.start) / dur) * 100}% - 3px)`,
        })));
      track.prepend(segs);
    }
    const points = normalizeHeatmap(extras.heatmap, dur);
    if (points.length && dur > 0) {
      const path = heatmapPath(points, dur);
      if (path) {
        const heat = elx("div", {
          class: "yt-heatmap", "aria-hidden": "true",
          html: `<svg viewBox="0 0 100 100" preserveAspectRatio="none"><path d="${path}"></path></svg>`,
        });
        track.prepend(heat);
      }
    }
  };
  const mountSeekbarExtras = () => {
    const track = document.getElementById("p-track");
    const seek = document.getElementById("p-seek");
    if (!track) return;
    paintSeekbarExtras();
    // Registered after chrome's own handlers, so the sprite/chapter
    // label paints over the clone-frame tip chrome just drew.
    onExtra(track, "mousemove", (e) => {
      const rect = track.getBoundingClientRect();
      if (!rect.width) return;
      const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      paintTipExtras(frac * durationSecs());
    }, { passive: true });
    if (seek) {
      onExtra(seek, "input", () => {
        paintTipExtras((Number(seek.value) / 1000) * durationSecs());
      });
    }
    onExtra(track, "mouseleave", () => {
      if (spriteEl) spriteEl.hidden = true;
      if (tipChapterEl) tipChapterEl.hidden = true;
      const clone = track.querySelector(".seek-tip-video");
      if (clone) clone.style.visibility = "";
    }, { passive: true });
    onExtra(videoEl, "loadedmetadata", paintSeekbarExtras);
  };
  const mountExtras = () => {
    if (typeof document === "undefined") return;
    watchMenu();
    mountSeekbarExtras();
    if (subtitleDelayMs) setTimeout(applySubtitleDelay, 400);
  };
  const cleanupExtras = () => {
    extraCleanups.splice(0).forEach((fn) => { try { fn(); } catch { /* ignore */ } });
    const track = typeof document !== "undefined" && document.getElementById("p-track");
    if (track) track.querySelectorAll(".yt-chapter-segs, .yt-heatmap").forEach((n) => n.remove());
    if (spriteEl) { spriteEl.remove(); spriteEl = null; }
    if (tipChapterEl) { tipChapterEl.remove(); tipChapterEl = null; }
    const menu = typeof document !== "undefined" && document.getElementById("p-menu");
    if (menu) menu.querySelectorAll("[data-yt-extra]").forEach((n) => n.remove());
    // Finalise QoE + bandwidth memory for the next start.
    qoe.endedAt = new Date().toISOString();
    if (qoe.firstFrameMs != null) {
      // The QoE ring names videos watched: no write in incognito.
      if (!incognitoNow()) {
        try {
          const ring = pushQoeRing(readQoeRing(), { ...qoe });
          localStorage.setItem(QOE_KEY, JSON.stringify(ring));
        } catch { /* ignore */ }
      }
      if (bwMemory) writeBandwidthMemory(bwMemory);
      sampleTruth("summary");
      noteQoe("qoe-summary", {
        firstFrameMs: qoe.firstFrameMs,
        rebufferCount: qoe.rebufferCount,
        rebufferMs: qoe.rebufferMs,
        qualitySwitches: qoe.qualitySwitches.length,
        actualWidth: qoe.actualWidth, actualHeight: qoe.actualHeight,
        streamBitrateKbps: qoe.streamBitrateKbps, codec: qoe.codec,
        mismatch: qoe.mismatch,
        droppedFrames: qoe.droppedFrames, totalFrames: qoe.totalFrames,
        audioSeeks: qoe.audioSeeks,
      });
    }
  };

  /* ---- stall watchdog ----
   * A throttled direct URL and an over-cap quality both present as
   * endless buffering with no error event. Once a second: if the
   * element has been waiting (or has no first frame) past the
   * threshold, switch direct -> proxy, else downshift Auto quality
   * one step. Actions are spaced so each gets time to prove itself. */
  const checkStall = async () => {
    if (stopped || busy || !currentStream || mode === "hls") return;
    if (videoEl.paused || videoEl.ended || videoEl.seeking) {
      waitingSince = null;
      loadStartedAt = Date.now(); // a pause is not a stall
      return;
    }
    if (!videoEl.getAttribute("src") && !videoEl.currentSrc) return;
    const now = Date.now();
    const ready = (videoEl.readyState || 0) >= 3;
    if (ready) { waitingSince = null; return; }
    if (waitingSince == null) waitingSince = firstFrameSeen ? now : loadStartedAt;
    const stallStart = Math.max(waitingSince, lastStallActionAt);
    const pool = (selectedAudio && streamsForTrack(selectedAudio.id)) || streams;
    const lower = pickDownshift(pool, currentStream);
    const action = stallAction({
      // MSE fetches already go through the proxy: a stall there
      // is a connection limit, so it takes the downshift branch.
      mode: mode === "mse" ? "proxy" : mode,
      explicit: explicitQuality,
      currentHeight: currentStream.height || 0,
      lowerHeight: lower ? lower.height || 0 : 0,
      stallMs: now - stallStart,
      firstFrameSeen,
      bufferedAhead: bufferedAheadAt(videoEl.buffered, videoEl.currentTime || 0),
    });
    if (!action) {
      if (mode === "mse" && mse) mse.wake(); // nudge the fetch pump
      return;
    }
    lastStallActionAt = now;
    waitingSince = now;
    if (action === "proxy") {
      busy = true;
      try {
        noteQoe("stall-proxy", { atSecs: Math.round(videoEl.currentTime || 0) });
        await switchToProxy(currentStream);
      } finally { busy = false; }
      return;
    }
    if (lower) {
      rampTarget = null;
      qoe.qualitySwitches.push({
        from: currentStream.height || 0, to: lower.height || 0,
        atSecs: Math.round(videoEl.currentTime || 0), manual: false,
        seamless: !!(mse && mse.active),
      });
      noteQoe("stall-downshift", { toHeight: lower.height || 0 });
      playerToast(`Quality ${lower.height}p (connection)`, 2200);
      switchQualityTo(lower);
    }
  };
  const stallTimer = typeof setInterval === "function"
    ? setInterval(() => { checkStall().catch(() => {}); }, 1000)
    : null;

  holdAudioUntilFrame();
  await load(currentStream, { resumeAt: Number(opts.startAt) || 0 });
  mountExtras();

  return {
    async setQuality(maxHeight, { explicit = true } = {}) {
      // A popup pick is exact: cancel any pending ramp so the
      // player's choice is never overridden after it.
      if (explicit) {
        explicitQuality = true;
        rampTarget = null;
      }
      const pool = (selectedAudio && streamsForTrack(selectedAudio.id)) || streams;
      const next = pickQuality(pool, maxHeight);
      if (next && next !== currentStream) {
        qoe.qualitySwitches.push({
          from: currentStream ? currentStream.height || 0 : 0,
          to: next.height || 0,
          atSecs: Math.round(videoEl.currentTime || 0), manual: true,
          seamless: !!(mse && mse.active),
        });
        noteQoe("quality-switch", { toHeight: next.height || 0 });
        // Segment switch on MSE (no restart, audio untouched);
        // src swap at the same position otherwise.
        await switchQualityTo(next);
      }
    },
    stop() {
      stopped = true;
      // Hand the element back with the USER's mute state, not our
      // forced separate-audio/gate mute (silent-next-video bug).
      if (separateAudio || gateMutedVideo) setVideoMuted(userMuted);
      gateMutedVideo = false;
      if (stallTimer != null) clearInterval(stallTimer);
      cleanupExtras();
      destroyMse();
      destroyHls();
      videoEl.removeEventListener("play", onPlay);
      videoEl.removeEventListener("pause", onPause);
      videoEl.removeEventListener("ended", onEnded);
      videoEl.removeEventListener("seeked", onSeeked);
      videoEl.removeEventListener("ratechange", onRate);
      videoEl.removeEventListener("volumechange", syncVolume);
      videoEl.removeEventListener("error", onVideoError);
      videoEl.removeEventListener("timeupdate", syncAudio);
      videoEl.removeEventListener("waiting", onWaiting);
      if (gateFallbackTimer) { clearTimeout(gateFallbackTimer); gateFallbackTimer = null; }
      videoEl.removeEventListener("timeupdate", onTimeUpdate);
      videoEl.removeEventListener("timeupdate", onRampCheck);
      videoEl.removeEventListener("playing", onPlaying);
      videoEl.removeEventListener("resize", onVideoResize);
      if (currentAudioEl) currentAudioEl.removeEventListener("error", onAudioError);
      try { videoEl.pause(); } catch { /* ignore */ }
      if (currentAudioEl) {
        try { currentAudioEl.pause(); } catch { /* ignore */ }
        try { currentAudioEl.removeAttribute("src"); currentAudioEl.load(); } catch { /* ignore */ }
      }
      try { videoEl.removeAttribute("src"); videoEl.load(); } catch { /* ignore */ }
      if (status.parentElement) status.remove();
    },
    getTime() { return videoEl.currentTime || 0; },
    seekTo(t) { seekBoth(Math.max(0, Number(t) || 0), true); },
    setSpeed(rate) {
      videoEl.playbackRate = Number(rate) || 1;
      if (currentAudioEl) currentAudioEl.playbackRate = videoEl.playbackRate;
    },
    setSponsorBlock(on, segments) {
      sponsorOn = !!on;
      if (Array.isArray(segments)) sponsorSegments = segments;
    },
    setStreams(nextStreams, nextSegments) {
      streams = Array.isArray(nextStreams) ? nextStreams : streams;
      if (mse && mse.active && Array.isArray(nextStreams)) {
        // Fresh signed URLs for the same video: point the segment
        // engine (and any pending switch) at them so upcoming
        // segment fetches do not ride the expiring URLs.
        const fresh = nextStreams.find((s) => s && s.kind === "dash_pair" &&
          currentStream && s.height === currentStream.height);
        if (fresh && fresh.url !== currentStream.url) {
          mse.retarget(fresh);
          currentStream = fresh;
        }
        mse.replaceDesired(nextStreams);
      }
      if (Array.isArray(nextStreams)) {
        audioTracks = normalizeAudioTracks(extras.audioTracks, streams);
        if (selectedAudio && !audioTracks.some((t) => t.id === selectedAudio.id)) {
          selectedAudio = defaultAudioTrack(audioTracks, opts.defaultAudioLanguage);
        }
        repaintExtras();
      }
      if (Array.isArray(nextSegments)) sponsorSegments = nextSegments;
      // Fresh URLs for the same video: point a pending ramp at the
      // new list's cap pick instead of a stale signed URL.
      if (rampTarget && !explicitQuality && !ramped) {
        const next = pickQuality(streams, opts.maxHeight || 0);
        rampTarget = next && (next.height || 0) > (currentStream?.height || 0) ? next : null;
      }
    },
    setAudioTrack,
    get audioTracks() { return [...audioTracks]; },
    get audioTrack() { return selectedAudio; },
    setSubtitleDelay,
    get subtitleDelayMs() { return subtitleDelayMs; },
    get chapters() { return currentChapters(); },
    qoe() { return { ...qoe }; },
    /** Late-arriving watch extras (re-resolve / integration). */
    setWatchExtras(next = {}) {
      if (next.audioTracks) {
        extras.audioTracks = next.audioTracks;
        audioTracks = normalizeAudioTracks(next.audioTracks, streams);
        if (!selectedAudio || !audioTracks.some((t) => t.id === selectedAudio.id)) {
          selectedAudio = defaultAudioTrack(audioTracks, opts.defaultAudioLanguage);
        }
      }
      if (next.storyboard !== undefined) extras.storyboard = next.storyboard;
      if (next.chapters !== undefined) extras.chapters = next.chapters;
      if (next.heatmap !== undefined) extras.heatmap = next.heatmap;
      paintSeekbarExtras();
      repaintExtras();
    },
    get audioEl() { return currentAudioEl; },
    get height() { return currentStream ? currentStream.height || 0 : 0; },
    truth() { return sampleTruth("menu"); },
    truthLine() { return formatTruthLine(sampleTruth("menu")); },
    get duration() { return videoEl.duration || 0; },
    get stream() { return currentStream; },
    get mode() { return mode; },
    get seamless() { return !!(mse && mse.active); },
    get rampPending() { return !!rampTarget; },
    get explicitQuality() { return explicitQuality; },
  };
}

/** The quality picker options for the available streams (heights, best first).
 *  The label is derived from the height, never trusted blindly: a
 *  backend label whose number disagrees with its own height field
 *  ("720p" on a 480 stream) is replaced, while a matching label
 *  keeps its suffix ("720p60", "1080p Premium"). */
export function qualityOptions(streams) {
  const byHeight = new Map();
  const consider = (s) => {
    if (!s.height) return;
    byHeight.set(s.height, betterSameHeight(byHeight.get(s.height), s));
  };
  for (const s of streams || []) if (s.kind === "dash_pair") consider(s);
  if (!byHeight.size) {
    for (const s of streams || []) if (s.kind !== "hls") consider(s);
  }
  const opts = [...byHeight.values()].map((s) => {
    const label = String(s.label || "");
    const claimed = Number((label.match(/^(\d+)\s*p/i) || [])[1]) || 0;
    return {
      value: s.height,
      label: claimed === s.height ? label : `${s.height}p`,
    };
  });
  opts.sort((a, b) => b.value - a.value);
  return opts;
}
