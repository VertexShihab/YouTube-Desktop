// Segment-level playback for dash_pair streams through MSE.
//
// Why: a quality change used to swap the <video> src, which throws
// away the whole buffered video and rebuffers at the new quality
// (the restart feel Shihab reported). YouTube instead keeps playing
// the buffered segments and lets upcoming segments arrive in the
// new quality. The googlevideo adaptive formats allow exactly
// that: they are fragmented MP4 (ftyp+moov init segment, an `sidx`
// segment index, then moof/mdat media segments), and the backend
// now exposes initRange/indexRange/contentLength per stream
// (StreamChoice), so the renderer can fetch init + index, parse
// the segment table, and append segments to a SourceBuffer.
//
// A quality switch then is: prefetch the new rendition's init +
// index + the segment at the switch point (a segment boundary a
// couple of seconds ahead of the playhead) while the old quality
// keeps playing untouched; only when that data is in hand, drop
// the buffered range past the switch point, changeType if the
// avc1 profile differs, append the new init + segment. Playback
// position, play state and the separate <audio> element are never
// touched — the audio track is the same for every quality and
// stays on its own element exactly as before. If anything in the
// commit fails, the old rendition's segment is re-appended
// (rollback); if that fails too, the caller falls back to the old
// src-swap path. Streams without segment info (progressive, HLS,
// a response that carried no ranges) never enter this module.
//
// All fetching goes through the loopback media proxy range
// requests the caller injects (`fetchRange`), so the VISIONOS
// User-Agent/Referer and the bounded upstream ranges apply here
// exactly as they do to the media element.

/** Seconds of video to keep buffered ahead of the playhead. */
export const MSE_BUFFER_AHEAD_SECS = 30;
/** Seconds of already-played video kept for instant back-seeks. */
export const MSE_BACK_BUFFER_SECS = 30;
/**
 * How much old-quality buffer stays in front of the playhead at a
 * quality switch: the switch lands on the first segment boundary
 * at/after currentTime + this, so the new quality is visible a
 * few seconds after the pick without risking a stall.
 */
export const MSE_SWITCH_KEEP_SECS = 2.5;

/** The MSE mime for a stream (`video/mp4; codecs="avc1.640028"`). */
export function mseMime(stream) {
  const mime = String(stream?.mime || "").trim();
  if (!mime) return "";
  // The player response already quotes the codec; normalise the
  // unquoted form some clients send so isTypeSupported/changeType
  // see one canonical string per rendition.
  return mime.replace(/codecs=([^";]+)/, (_m, c) => `codecs="${c.trim()}"`);
}

function validRange(r) {
  return !!r && Number.isFinite(r.start) && Number.isFinite(r.end) &&
    r.start >= 0 && r.end >= r.start;
}

/**
 * Whether a stream carries everything segment playback needs:
 * a dash_pair H.264 MP4 with init/index ranges, a known file size
 * past the index, and a known duration (the stream's own
 * approxDurationMs or the caller's durationSecs).
 */
export function mseEligible(stream, durationSecs = 0) {
  if (!stream || stream.kind !== "dash_pair" || !stream.url) return false;
  const mime = mseMime(stream);
  if (!mime.startsWith("video/mp4") || !(mime.includes("avc1") || mime.includes("av01"))) return false;
  if (!validRange(stream.initRange) || !validRange(stream.indexRange)) return false;
  const size = Number(stream.contentLength) || 0;
  if (!(size > stream.indexRange.end)) return false;
  const dur = (Number(stream.approxDurationMs) || 0) / 1000 || Number(durationSecs) || 0;
  return dur > 0;
}

/** Whether this engine's MediaSource can decode the stream's codec. */
export function mseSupported(stream, MediaSourceCtor) {
  const MS = MediaSourceCtor ||
    (typeof MediaSource !== "undefined" ? MediaSource : null);
  if (!MS || typeof MS.isTypeSupported !== "function") return false;
  try { return MS.isTypeSupported(mseMime(stream)); } catch { return false; }
}

/**
 * Parses the `sidx` box inside `bytes` (the fetched indexRange,
 * whose first byte sits at absolute file offset `indexStart`)
 * into a segment table: [{index, start, end, startTime, endTime,
 * duration}] with inclusive byte ends. Segment byte offsets are
 * anchored at the end of the sidx box plus its first_offset, per
 * ISO-BMFF. Returns null for anything that is not a plain
 * (reference_type 0) sidx with sane sizes/durations — the caller
 * then stays on the src-swap path instead of guessing.
 */
export function parseSidx(bytes, indexStart = 0) {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  // Scan top-level boxes for sidx (the index range normally starts
  // exactly at it, but do not assume).
  let pos = 0;
  let sidxAt = -1;
  let sidxSize = 0;
  while (pos + 8 <= buf.length) {
    let size = view.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    let header = 8;
    if (size === 1) {
      if (pos + 16 > buf.length) return null;
      size = Number(view.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = buf.length - pos;
    }
    if (size < header || pos + size > buf.length) return null;
    if (type === "sidx") { sidxAt = pos; sidxSize = size; break; }
    pos += size;
  }
  if (sidxAt < 0) return null;
  let p = sidxAt + 8;
  const end = sidxAt + sidxSize;
  const need = (n) => p + n <= end;
  if (!need(4)) return null;
  const version = buf[p];
  p += 4; // version + flags
  if (!need(8)) return null;
  p += 4; // reference_ID
  const timescale = view.getUint32(p); p += 4;
  if (!timescale) return null;
  let firstOffset;
  if (version === 1) {
    if (!need(16)) return null;
    p += 8; // earliest_presentation_time
    firstOffset = Number(view.getBigUint64(p)); p += 8;
  } else if (version === 0) {
    if (!need(8)) return null;
    p += 4; // earliest_presentation_time
    firstOffset = view.getUint32(p); p += 4;
  } else {
    return null;
  }
  if (!need(4)) return null;
  p += 2; // reserved
  const count = view.getUint16(p); p += 2;
  if (!count || !need(count * 12)) return null;
  const segments = [];
  let bytePos = indexStart + sidxAt + sidxSize + firstOffset;
  let timePos = 0;
  for (let i = 0; i < count; i++) {
    const sizeWord = view.getUint32(p); p += 4;
    const referenceType = sizeWord >>> 31;
    const size = sizeWord & 0x7fffffff;
    const durationTicks = view.getUint32(p); p += 4;
    p += 4; // starts_with_SAP / SAP_type / SAP_delta_time
    if (referenceType !== 0 || !size || !durationTicks) return null;
    const duration = durationTicks / timescale;
    segments.push({
      index: i,
      start: bytePos,
      end: bytePos + size - 1,
      startTime: timePos,
      endTime: timePos + duration,
      duration,
    });
    bytePos += size;
    timePos += duration;
  }
  return { timescale, segments, duration: timePos };
}

/** Index of the segment covering time `t` (clamped to the table). */
export function segmentAtTime(segments, t) {
  if (!segments?.length) return -1;
  let lo = 0;
  let hi = segments.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (segments[mid].startTime <= t) { ans = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return ans;
}

/**
 * Where a quality switch lands: the first segment boundary at or
 * after currentTime + keepSecs. When that boundary sits past the
 * buffered edge there is a hole between the buffer and the switch
 * segment; `holeFrom` then names the segment before it, which is
 * appended first (overlapping the buffer tail) so the timeline
 * stays contiguous. Returns null when no boundary is left (the
 * playhead is in the final segment).
 */
export function switchPlan(segments, currentTime, bufferedEnd, keepSecs = MSE_SWITCH_KEEP_SECS) {
  if (!segments?.length) return null;
  const target = (Number(currentTime) || 0) + Math.max(0, keepSecs);
  let index = segments.findIndex((s) => s.startTime >= target - 0.001);
  if (index < 0) return null;
  const switchTime = segments[index].startTime;
  const holeFrom = switchTime > (Number(bufferedEnd) || 0) + 0.1 && index > 0
    ? index - 1
    : null;
  return { index, switchTime, holeFrom };
}

/**
 * The next segment index to fetch, or null when the buffer ahead
 * of the playhead already reaches the target. Stateless on
 * purpose: it reads the live buffered ranges, so seeks, switches
 * and rollbacks all re-plan from reality. A playhead outside the
 * buffer (seek into the unbuffered) fetches its covering segment
 * first; a playhead inside fetches at that range's edge, skipping
 * segments a later range already holds.
 */
export function planFetchIndex(segments, ranges, currentTime, targetAhead = MSE_BUFFER_AHEAD_SECS) {
  if (!segments?.length) return null;
  const t = Number(currentTime) || 0;
  const list = (Array.isArray(ranges) ? ranges : [])
    .filter((r) => Array.isArray(r) && r[1] > r[0])
    .sort((a, b) => a[0] - b[0]);
  const containing = list.find((r) => t >= r[0] - 0.25 && t < r[1]) ||
    list.find((r) => r[0] > t && r[0] <= t + 0.5);
  if (!containing) return segmentAtTime(segments, t);
  if (containing[1] - t >= targetAhead) return null;
  let idx = segments.findIndex((s) => s.endTime > containing[1] + 0.35);
  if (idx < 0) return null;
  // Skip segments a later buffered range already covers whole.
  while (idx < segments.length) {
    const seg = segments[idx];
    const covered = list.some((r) => seg.startTime >= r[0] - 0.35 && seg.endTime <= r[1] + 0.35);
    if (!covered) break;
    idx++;
  }
  return idx < segments.length ? idx : null;
}

/** Buffered ranges of a SourceBuffer/video as [start, end] pairs. */
export function bufferedRanges(el) {
  const out = [];
  try {
    const b = el?.buffered;
    if (!b) return out;
    for (let i = 0; i < b.length; i++) out.push([b.start(i), b.end(i)]);
  } catch { /* MediaSource closed mid-read */ }
  return out;
}

const isAbort = (e) => !!e && (e.name === "AbortError" || e.code === "aborted");
const isExpired = (e) => !!e && e.code === "stream_expired";
const isQuota = (e) => !!e && (e.name === "QuotaExceededError" || e.code === 22);

/**
 * Plays one dash_pair video rendition at a time through MSE and
 * switches renditions at segment boundaries. The caller owns the
 * <audio> element, chrome, and every fallback decision; this
 * engine owns the SourceBuffer, the fetch pump, and the switch
 * commit/rollback.
 *
 * opts: {
 *   videoEl,
 *   fetchRange(url, start, end, signal) -> Promise<Uint8Array>,
 *   resolveUrl(stream) -> Promise<string> (proxy URL for a rendition),
 *   durationSecs,
 *   onFirstAppend(), onSwitch(stream, switchTime),
 *   onExpired(), onFatal(error),
 *   MediaSourceCtor, createObjectURL, revokeObjectURL (tests),
 * }
 */
export class MseVideoEngine {
  constructor(opts) {
    this.videoEl = opts.videoEl;
    this.fetchRange = opts.fetchRange;
    this.resolveUrl = opts.resolveUrl;
    this.durationSecs = Number(opts.durationSecs) || 0;
    this.onFirstAppend = opts.onFirstAppend || (() => {});
    this.onSwitch = opts.onSwitch || (() => {});
    this.onExpired = opts.onExpired || (() => {});
    this.onFatal = opts.onFatal || (() => {});
    this.MediaSourceCtor = opts.MediaSourceCtor ||
      (typeof MediaSource !== "undefined" ? MediaSource : null);
    this.createObjectURL = opts.createObjectURL ||
      ((ms) => URL.createObjectURL(ms));
    this.revokeObjectURL = opts.revokeObjectURL ||
      ((u) => URL.revokeObjectURL(u));

    this.ms = null;
    this.sb = null;
    this.objectUrl = null;
    this.rendition = null; // {stream, mime, url, initBytes, segments}
    this.desired = null; // stream a pending switch wants
    this.switchWaiters = [];
    this.indexCache = new Map(); // stream.url -> rendition (loaded)
    this.urlCache = new Map(); // stream.url -> Promise<string>
    this.targetAhead = MSE_BUFFER_AHEAD_SECS;
    this.pumping = false;
    this.stopped = false;
    this.expired = false;
    this.fatalSent = false;
    this.firstAppendSent = false;
    this.abortCtl = null;
    this.fetchingIndex = -1;
    this.fetchFailures = 0;
    this.quotaCooldownUntil = 0;
    this.lastEvictAt = 0;

    this._onSeeking = () => {
      if (this.stopped || !this.rendition?.segments) return;
      const t = this.videoEl.currentTime || 0;
      const ranges = bufferedRanges(this.sb);
      const covered = ranges.some((r) => t >= r[0] - 0.25 && r[1] > t + 0.5);
      // A seek into the buffer needs nothing; a seek out of it
      // pre-empts whatever prefetch is in flight (the pump then
      // fetches the seek target's segment first, and a pending
      // quality switch re-plans from the new position).
      if (!covered) this._abortFetch();
      this.wake();
    };
    this._onTick = () => this.wake();
  }

  get active() { return !!this.ms && !this.stopped; }
  get stream() { return this.rendition?.stream || null; }

  /** Starts playback of `stream` at `startAt` seconds. */
  async start(stream, { startAt = 0 } = {}) {
    if (!this.MediaSourceCtor) throw new Error("MediaSource unavailable");
    this.ms = new this.MediaSourceCtor();
    this.objectUrl = this.createObjectURL(this.ms);
    this.videoEl.src = this.objectUrl;
    await new Promise((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); reject(new Error("MediaSource failed to open")); };
      const cleanup = () => {
        this.ms.removeEventListener("sourceopen", onOpen);
        this.ms.removeEventListener("error", onErr);
      };
      this.ms.addEventListener("sourceopen", onOpen);
      this.ms.addEventListener("error", onErr);
    });
    if (this.stopped) return;
    const mime = mseMime(stream);
    this.sb = this.ms.addSourceBuffer(mime);
    try { this.sb.mode = "segments"; } catch { /* default is segments for MP4 */ }
    const dur = (Number(stream.approxDurationMs) || 0) / 1000 || this.durationSecs;
    if (dur > 0) {
      this.durationSecs = dur;
      try { this.ms.duration = dur; } catch { /* set again after init */ }
    }
    this.videoEl.addEventListener("seeking", this._onSeeking);
    this.videoEl.addEventListener("timeupdate", this._onTick);
    this.videoEl.addEventListener("playing", this._onTick);
    // Load init+index and append the init segment; the pump then
    // fetches the segment covering startAt. Errors before the
    // first frame go to onFatal/onExpired so the caller can fall
    // back to the src path at the same position.
    try {
      const rendition = await this._loadRendition(stream);
      if (this.stopped) return;
      this.rendition = rendition;
      await this._append(rendition.initBytes);
      if (this.durationSecs > 0) {
        try { this.ms.duration = this.durationSecs; } catch { /* ignore */ }
      }
      if (startAt > 0) {
        try { this.videoEl.currentTime = startAt; } catch { /* loadedmetadata seek covers it */ }
      }
    } catch (e) {
      if (this.stopped || isAbort(e)) return;
      this._fail(e);
      return;
    }
    this.wake();
  }

  /**
   * Seamless quality switch to `stream`. Resolves true once the
   * new rendition's segment is appended at the switch point (the
   * old quality plays until then), false when the switch could
   * not be made (caller falls back) or was superseded by stop().
   * A newer switchTo replaces the pending one; every waiter
   * resolves with the final outcome.
   */
  switchTo(stream) {
    if (this.stopped || !stream) return Promise.resolve(false);
    if (this.rendition && stream.url === this.rendition.stream.url) {
      this.desired = null;
      return Promise.resolve(true);
    }
    this.desired = stream;
    const done = new Promise((resolve) => this.switchWaiters.push(resolve));
    // Pre-empt a buffer-ahead prefetch so the switch segment is
    // fetched now, not after the current segment lands. Never
    // pre-empt the initial init/index load (rendition not set):
    // the pump picks the switch up once playback is rolling.
    if (this.rendition) this._abortFetch();
    this.wake();
    return done;
  }

  /** Fresh signed URL for the current rendition (re-resolve). */
  retarget(stream) {
    if (!stream || !this.rendition) return;
    if (stream.height !== this.rendition.stream.height) return;
    const cached = this.indexCache.get(this.rendition.stream.url);
    if (cached) this.indexCache.set(stream.url, { ...cached, stream, url: null });
    this.rendition = { ...this.rendition, stream, url: null };
    this.urlCache.delete(stream.url);
  }

  /** Points a pending switch at the fresh-URL twin in `streams`. */
  replaceDesired(streams) {
    if (!this.desired || !Array.isArray(streams)) return;
    const fresh = streams.find((s) => s && s.kind === "dash_pair" &&
      s.height === this.desired.height && s.url !== this.desired.url);
    if (fresh) this.desired = fresh;
  }

  destroy() {
    if (this.stopped) return;
    this.stopped = true;
    this._abortFetch();
    this._resolveSwitch(false);
    this.videoEl.removeEventListener("seeking", this._onSeeking);
    this.videoEl.removeEventListener("timeupdate", this._onTick);
    this.videoEl.removeEventListener("playing", this._onTick);
    try {
      if (this.ms && this.ms.readyState === "open" && this.sb) {
        this.ms.removeSourceBuffer(this.sb);
      }
    } catch { /* ignore */ }
    this.sb = null;
    this.ms = null;
    if (this.objectUrl) {
      try { this.revokeObjectURL(this.objectUrl); } catch { /* ignore */ }
      this.objectUrl = null;
    }
  }

  /* ---------------- internals ---------------- */

  _resolveSwitch(ok) {
    const waiters = this.switchWaiters.splice(0);
    for (const resolve of waiters) resolve(ok);
  }

  _fail(e) {
    if (this.stopped || this.fatalSent) return;
    this.fatalSent = true;
    if (isExpired(e)) {
      this.expired = true;
      this._resolveSwitch(false);
      this.onExpired();
    } else {
      this._resolveSwitch(false);
      this.onFatal(e);
    }
  }

  _abortFetch() {
    if (this.abortCtl) {
      try { this.abortCtl.abort(); } catch { /* ignore */ }
      this.abortCtl = null;
    }
  }

  async _urlFor(stream) {
    let pending = this.urlCache.get(stream.url);
    if (!pending) {
      pending = Promise.resolve().then(() => this.resolveUrl(stream));
      this.urlCache.set(stream.url, pending);
      pending.catch(() => this.urlCache.delete(stream.url));
    }
    return pending;
  }

  /** Fetches (or reuses) a rendition's init bytes + segment table. */
  async _loadRendition(stream) {
    const cached = this.indexCache.get(stream.url);
    if (cached?.segments && cached?.initBytes) {
      if (!cached.url) cached.url = await this._urlFor(stream);
      return cached;
    }
    const url = await this._urlFor(stream);
    const ctl = new AbortController();
    this.abortCtl = ctl;
    const init = stream.initRange;
    const index = stream.indexRange;
    let initBytes;
    let indexBytes;
    if (init.end + 1 === index.start) {
      // Contiguous (the usual layout): one range for both.
      const both = await this.fetchRange(url, init.start, index.end, ctl.signal);
      initBytes = both.slice(0, init.end - init.start + 1);
      indexBytes = both.slice(init.end - init.start + 1);
    } else {
      [initBytes, indexBytes] = await Promise.all([
        this.fetchRange(url, init.start, init.end, ctl.signal),
        this.fetchRange(url, index.start, index.end, ctl.signal),
      ]);
    }
    const parsed = parseSidx(indexBytes, index.start);
    if (!parsed || !parsed.segments.length) {
      throw new Error("stream segment index (sidx) unreadable");
    }
    const size = Number(stream.contentLength) || 0;
    const segments = parsed.segments.map((s) => ({
      ...s,
      end: size > 0 ? Math.min(s.end, size - 1) : s.end,
    }));
    if (segments[0].start <= index.end || segments[segments.length - 1].end < segments[0].start) {
      throw new Error("stream segment index out of bounds");
    }
    const rendition = { stream, mime: mseMime(stream), url, initBytes, segments };
    this.indexCache.set(stream.url, rendition);
    return rendition;
  }

  _waitUpdateEnd() {
    if (!this.sb || !this.sb.updating) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        this.sb.removeEventListener("updateend", done);
        this.sb.removeEventListener("error", failed);
        resolve();
      };
      // A SourceBuffer error (decode/append failure) used to
      // resolve exactly like success: the segment was silently
      // missing, leaving a gap the decoder glitched/stalled on
      // with no fallback ever triggered. Surface it so the pump /
      // switch rollback / caller fallback can act.
      const failed = () => {
        this.sb.removeEventListener("updateend", done);
        this.sb.removeEventListener("error", failed);
        reject(new Error("SourceBuffer append/remove failed"));
      };
      this.sb.addEventListener("updateend", done);
      this.sb.addEventListener("error", failed);
    });
  }

  async _append(bytes) {
    await this._waitUpdateEnd();
    this.sb.appendBuffer(bytes);
    await this._waitUpdateEnd();
    if (!this.firstAppendSent) {
      this.firstAppendSent = true;
      this.onFirstAppend();
    }
  }

  async _remove(start, end) {
    if (!(end > start)) return;
    await this._waitUpdateEnd();
    this.sb.remove(start, end);
    await this._waitUpdateEnd();
  }

  async _evictBehind(keepSecs) {
    const t = this.videoEl.currentTime || 0;
    const ranges = bufferedRanges(this.sb);
    if (!ranges.length) return;
    const cut = t - keepSecs;
    if (cut > ranges[0][0] + 1) await this._remove(ranges[0][0], Math.min(cut, ranges[0][1]));
  }

  /** Fetches one segment's bytes (abortable, counted for seeks). */
  async _fetchSegment(rendition, index) {
    const seg = rendition.segments[index];
    const ctl = new AbortController();
    this.abortCtl = ctl;
    this.fetchingIndex = index;
    try {
      return await this.fetchRange(rendition.url, seg.start, seg.end, ctl.signal);
    } finally {
      if (this.abortCtl === ctl) this.abortCtl = null;
      this.fetchingIndex = -1;
    }
  }

  /** Appends a segment, evicting/retrying once on quota. */
  async _appendSegment(rendition, index, bytes) {
    try {
      await this._append(bytes);
    } catch (e) {
      if (!isQuota(e)) throw e;
      await this._evictBehind(5);
      this.targetAhead = Math.min(this.targetAhead, 15);
      await this._append(bytes); // a second quota error propagates
    }
    // Final segment in: tell the element the timeline is complete
    // so `ended` can fire. A later seek/switch append reopens it.
    if (index === rendition.segments.length - 1 && this.ms?.readyState === "open") {
      try { this.ms.endOfStream(); } catch { /* ignore */ }
    }
  }

  /**
   * The switch commit. Prefetches everything first (old quality
   * keeps playing), then removes past the switch point and appends
   * the new init + segment. Any commit failure rolls back to the
   * old rendition's segment; only a rollback failure is fatal.
   */
  async _doSwitch(stream) {
    const old = this.rendition;
    let next;
    try {
      next = await this._loadRendition(stream);
    } catch (e) {
      if (isAbort(e)) return "retry"; // seek/newer pick pre-empted
      if (isExpired(e)) { this._fail(e); return "failed"; }
      return "failed";
    }
    if (this.stopped) return "failed";
    if (this.desired !== stream) return "retry"; // superseded while loading

    // Prefetch the switch segment; if the playhead catches up to
    // the planned boundary while fetching, move one boundary out
    // and fetch that segment instead (bounded retries).
    let plan = null;
    let prefetched = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      const t = this.videoEl.currentTime || 0;
      const ranges = bufferedRanges(this.sb);
      const containing = ranges.find((r) => t >= r[0] - 0.25 && t < r[1]);
      const bufferedEnd = containing ? containing[1] : t;
      const keep = this.videoEl.paused ? 0.1 : MSE_SWITCH_KEEP_SECS;
      plan = switchPlan(next.segments, t, bufferedEnd, keep);
      if (!plan) return "failed"; // in the final segment: nothing to switch
      const want = plan.holeFrom != null ? [plan.holeFrom, plan.index] : [plan.index];
      try {
        prefetched = [];
        for (const idx of want) {
          prefetched.push([idx, await this._fetchSegment(next, idx)]);
        }
      } catch (e) {
        if (isAbort(e)) return "retry";
        if (isExpired(e)) { this._fail(e); return "failed"; }
        return "failed";
      }
      if (this.stopped) return "failed";
      if (this.desired !== stream) return "retry";
      const nowT = this.videoEl.currentTime || 0;
      if (this.videoEl.paused || nowT <= plan.switchTime - 0.6) break;
      if (attempt === 3) break; // commit anyway: data is in hand
    }

    // Commit: drop the old-quality buffer past the switch point,
    // swap codec if the profile changed, append init + segment.
    // The playhead keeps its buffered old-quality seconds in
    // front of it throughout; position/play state/audio untouched.
    let removed = false;
    let typeChanged = false;
    try {
      const ranges = bufferedRanges(this.sb);
      const end = ranges.length ? ranges[ranges.length - 1][1] : plan.switchTime;
      // Remove from a little past the boundary, not exactly at
      // it: real frame timestamps sit offset from the sidx times
      // by the init segment's edit list / B-frame reorder (a
      // tenth of a second in practice), so removing exactly at
      // the boundary leaves a gap before the new segment's first
      // frame and the decoder stalls on it (proven with real
      // fMP4 in Chromium). Leaving an overlap lets the appended
      // segment splice over the old frames instead.
      const segDur = next.segments[plan.index]?.duration || 1;
      const overlap = Math.min(0.5, segDur / 2);
      await this._remove(plan.switchTime + overlap, Math.max(end, this.durationSecs || 0));
      removed = true;
      if (next.mime !== old.mime) {
        this.sb.changeType(next.mime);
        typeChanged = true;
      }
      await this._append(next.initBytes);
      for (const [idx, bytes] of prefetched) {
        await this._appendSegment(next, idx, bytes);
      }
    } catch (e) {
      // Roll back: restore the old codec/init and re-append the
      // old segment at the switch point so the timeline has no
      // hole. The switch reports failure and the caller decides.
      try {
        if (typeChanged) this.sb.changeType(old.mime);
        if (typeChanged || removed) await this._append(old.initBytes);
        if (removed) {
          const oldIdx = segmentAtTime(old.segments, plan.switchTime);
          const bytes = await this._fetchSegment(old, oldIdx);
          await this._appendSegment(old, oldIdx, bytes);
        }
      } catch (rollbackErr) {
        if (!isAbort(rollbackErr)) this._fail(rollbackErr);
      }
      return "failed";
    }
    this.rendition = next;
    if (this.desired === stream) this.desired = null;
    this.fetchFailures = 0;
    this.onSwitch(stream, plan.switchTime);
    this._resolveSwitch(true);
    return "done";
  }

  /** Kicks the fetch pump (safe to call on every tick). */
  wake() {
    if (this.stopped || this.pumping || !this.sb || !this.rendition) return;
    this.pumping = true;
    this._pump()
      .catch((e) => { if (!isAbort(e)) this._fail(e); })
      .finally(() => { this.pumping = false; });
  }

  async _pump() {
    while (!this.stopped && this.sb && this.rendition) {
      const t = this.videoEl.currentTime || 0;
      const ranges = bufferedRanges(this.sb);
      const containing = ranges.find((r) => t >= r[0] - 0.25 && t < r[1]);
      const playheadBuffered = !!containing && containing[1] > t + 0.25;

      // A pending quality switch goes first once the playhead has
      // buffer to ride on; an unbuffered playhead (seek) is fed
      // first so the switch re-plans from solid ground.
      if (this.desired && playheadBuffered) {
        const want = this.desired;
        const result = await this._doSwitch(want);
        if (result === "done") continue;
        if (result === "failed") {
          if (this.desired === want) this.desired = null;
          this._resolveSwitch(false);
          if (this.expired || this.fatalSent) return;
          continue;
        }
        // "retry": pre-empted by a seek or a newer pick; loop and
        // re-plan (desired still set, or replaced).
        if (this.desired === want && !this.videoEl.seeking) {
          // Aborted without a seek/newer pick (should not happen):
          // avoid a tight retry loop.
          await new Promise((r) => setTimeout(r, 250));
        }
        continue;
      }

      // Back-buffer eviction, at most every few seconds.
      const now = Date.now();
      if (now - this.lastEvictAt > 4000 && ranges.length && ranges[0][0] < t - MSE_BACK_BUFFER_SECS - 5) {
        this.lastEvictAt = now;
        // Eviction is housekeeping: a failed remove must not kill
        // playback that is otherwise fine.
        await this._evictBehind(MSE_BACK_BUFFER_SECS).catch(() => {});
        continue;
      }

      if (now < this.quotaCooldownUntil) return;
      const idx = planFetchIndex(this.rendition.segments, ranges, t, this.targetAhead);
      if (idx == null) return; // buffer full; timeupdate wakes us
      let bytes;
      try {
        bytes = await this._fetchSegment(this.rendition, idx);
      } catch (e) {
        if (isAbort(e)) continue; // seek/switch: re-plan
        if (isExpired(e)) { this._fail(e); return; }
        // Transient fetch failure: brief backoff, a few tries,
        // then hand over to the caller's fallback.
        this.fetchFailures++;
        if (this.fetchFailures >= 3) { this._fail(e); return; }
        await new Promise((r) => setTimeout(r, 400 * this.fetchFailures));
        continue;
      }
      if (this.stopped) return;
      this.fetchFailures = 0;
      try {
        await this._appendSegment(this.rendition, idx, bytes);
      } catch (e) {
        if (isQuota(e)) {
          // Buffer is full of played video we could not evict
          // (long back-buffer): pause fetching, ticks retry.
          this.quotaCooldownUntil = Date.now() + 5000;
          await this._evictBehind(5).catch(() => {});
          return;
        }
        throw e;
      }
    }
  }
}
