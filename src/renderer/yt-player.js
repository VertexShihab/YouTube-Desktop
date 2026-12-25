// Playback of a watch page: binds the chosen stream to <video> (+ <audio> for
// dash_pair streams), syncs the two, applies SponsorBlock skip, handles
// quality switching and stream-expiry re-resolve.
//
// Pure helpers (pickQuality, coveringSegment, formatTime) are unit tested with
// Node.

import { formatDuration } from "./yt-state.js";

/** Aliases for tests. */
export const formatTime = formatDuration;

/** Picks the dash_pair stream closest to `wantHeight` (not above it when possible).
 *  Falls back to the lowest available, else to the first non-HLS stream. */
export function pickQuality(streams, wantHeight) {
  const list = Array.isArray(streams) ? streams : [];
  const pairs = list.filter((s) => s.kind === "dash_pair" && s.url);
  const pool = pairs.length ? pairs : list.filter((s) => s.kind === "progressive" && s.url);
  if (!pool.length) return list.find((s) => s.kind === "hls") || null;
  const want = Number(wantHeight) || 0;
  if (want <= 0) {
    return pool.reduce((best, s) => ((s.height || 0) > (best.height || 0) ? s : best), pool[0]);
  }
  const under = pool.filter((s) => (s.height || 0) <= want);
  if (under.length) {
    return under.reduce((best, s) => ((s.height || 0) > (best.height || 0) ? s : best), under[0]);
  }
  return pool.reduce((lowest, s) => ((s.height || 0) < (lowest.height || 0) ? s : lowest), pool[0]);
}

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

/**
 * Plays `stream` (a StreamChoice) through the loopback media proxy.
 *
 * Returns a controller:
 *   { stop(), setQuality(stream), getTime(), duration }
 * `opts`: { onExpired(), onSponsorSkip(category), onError(e), youtube, sponsorSegments,
 * sponsorBlock: bool, maxHeight }
 */
export async function attachPlayer(videoEl, audioEl, streams, opts) {
  const api = opts.youtube || window.youtube;
  let stopped = false;
  let hls = null;
  let currentAudioEl = audioEl || null;
  let sponsorSegments = Array.isArray(opts.sponsorSegments) ? opts.sponsorSegments : [];
  let sponsorOn = opts.sponsorBlock !== false;
  let currentStream = pickQuality(streams, opts.maxHeight || 0);

  const status = document.createElement("div");
  status.className = "yt-player-status";
  videoEl.parentElement && videoEl.parentElement.appendChild(status);
  const setStatus = (text) => {
    status.textContent = text || "";
    status.hidden = !text;
  };

  const destroyHls = () => {
    if (hls) {
      try { hls.destroy(); } catch { /* ignore */ }
      hls = null;
    }
  };

  const syncAudio = () => {
    if (!currentAudioEl) return;
    if (Math.abs((currentAudioEl.currentTime || 0) - (videoEl.currentTime || 0)) > 0.25) {
      currentAudioEl.currentTime = videoEl.currentTime || 0;
    }
    if (videoEl.paused && !currentAudioEl.paused) currentAudioEl.pause();
    if (!videoEl.paused && currentAudioEl.paused) currentAudioEl.play().catch(() => {});
  };

  const onPlay = () => { if (currentAudioEl) { currentAudioEl.currentTime = videoEl.currentTime; currentAudioEl.play().catch(() => {}); } };
  const onPause = () => { if (currentAudioEl) currentAudioEl.pause(); };
  const onSeeked = () => { if (currentAudioEl) { currentAudioEl.currentTime = videoEl.currentTime; if (!videoEl.paused) currentAudioEl.play().catch(() => {}); } };
  const onRate = () => { if (currentAudioEl) currentAudioEl.playbackRate = videoEl.playbackRate; };
  const onVideoError = async () => {
    if (stopped) return;
    // Ask the proxy whether the stream expired: a 410 with {"yt_error":"stream_expired"}.
    const src = videoEl.currentSrc || videoEl.src;
    if (src) {
      try {
        const resp = await fetch(src, { method: "GET", headers: { Range: "bytes=0-0" } });
        if (resp.status === 410) {
          const body = await resp.text();
          if (proxyErrorMarker(body) === "stream_expired") {
            setStatus("Stream expired, reloading…");
            opts.onExpired && opts.onExpired();
            return;
          }
        }
      } catch { /* network: report generic */ }
    }
    setStatus("Could not play this video.");
    opts.onError && opts.onError(new Error("video element error"));
  };
  videoEl.addEventListener("play", onPlay);
  videoEl.addEventListener("pause", onPause);
  videoEl.addEventListener("seeked", onSeeked);
  videoEl.addEventListener("ratechange", onRate);
  videoEl.addEventListener("error", onVideoError);
  videoEl.addEventListener("timeupdate", syncAudio);

  const onTimeUpdate = () => {
    if (!sponsorOn) return;
    const seg = coveringSegment(sponsorSegments, videoEl.currentTime || 0);
    if (seg) {
      videoEl.currentTime = seg.end + 0.01;
      if (currentAudioEl) currentAudioEl.currentTime = seg.end + 0.01;
      opts.onSponsorSkip && opts.onSponsorSkip(seg);
    }
  };
  videoEl.addEventListener("timeupdate", onTimeUpdate);

  async function load(stream) {
    if (!stream) {
      setStatus("No playable stream available.");
      return;
    }
    currentStream = stream;
    destroyHls();
    setStatus("Loading stream…");
    let proxyResult;
    try {
      proxyResult = await api.streamProxy(stream);
    } catch (e) {
      setStatus("Could not start the media proxy.");
      opts.onError && opts.onError(e);
      return;
    }
    if (stopped) return;
    const vUrl = streamVideoUrl(proxyResult, stream);
    const aUrl = streamAudioUrl(proxyResult, stream);
    // Audio element for dash_pair.
    if (aUrl) {
      if (!currentAudioEl) {
        currentAudioEl = audioEl || document.createElement("audio");
        currentAudioEl.id = "yt-audio";
        videoEl.parentElement && videoEl.parentElement.appendChild(currentAudioEl);
      }
      currentAudioEl.src = aUrl;
      currentAudioEl.preload = "auto";
      currentAudioEl.playbackRate = videoEl.playbackRate || 1;
    } else if (currentAudioEl) {
      currentAudioEl.pause();
      currentAudioEl.removeAttribute("src");
    }
    if (stream.kind === "hls") {
      if (typeof window !== "undefined" && window.Hls && window.Hls.isSupported && window.Hls.isSupported()) {
        hls = new window.Hls({ enableWorker: true });
        hls.loadSource(vUrl);
        hls.attachMedia(videoEl);
        hls.on(window.Hls.Events.ERROR, (_evt, data) => {
          if (data && data.fatal) {
            if (data.response && data.response.code === 410) {
              setStatus("Stream expired, reloading…");
              opts.onExpired && opts.onExpired();
            } else {
              setStatus("HLS playback error.");
              opts.onError && opts.onError(new Error(data.type || "hls error"));
            }
          }
        });
      } else {
        videoEl.src = vUrl;
      }
    } else {
      videoEl.src = vUrl;
      videoEl.load();
    }
    setStatus("");
  }

  await load(currentStream);

  return {
    async setQuality(maxHeight) {
      const next = pickQuality(streams, maxHeight);
      if (next && next !== currentStream) {
        const t = videoEl.currentTime || 0;
        await load(next);
        const restore = () => { try { videoEl.currentTime = t; } catch { /* ignore */ } };
        videoEl.addEventListener("loadedmetadata", restore, { once: true });
      }
    },
    stop() {
      stopped = true;
      destroyHls();
      videoEl.removeEventListener("play", onPlay);
      videoEl.removeEventListener("pause", onPause);
      videoEl.removeEventListener("seeked", onSeeked);
      videoEl.removeEventListener("ratechange", onRate);
      videoEl.removeEventListener("error", onVideoError);
      videoEl.removeEventListener("timeupdate", syncAudio);
      videoEl.removeEventListener("timeupdate", onTimeUpdate);
      try { videoEl.pause(); } catch { /* ignore */ }
      if (currentAudioEl) { try { currentAudioEl.pause(); } catch { /* ignore */ } }
      try { videoEl.removeAttribute("src"); videoEl.load(); } catch { /* ignore */ }
      if (status.parentElement) status.remove();
    },
    getTime() { return videoEl.currentTime || 0; },
    get duration() { return videoEl.duration || 0; },
    get stream() { return currentStream; },
  };
}
