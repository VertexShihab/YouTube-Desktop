// Playback of a watch page: binds the chosen stream to <video> (+ <audio> for
// dash_pair streams), syncs the two, applies SponsorBlock skip, handles
// quality switching and stream-expiry re-resolve.
//
// For `dash_pair` / `progressive` streams the direct googlevideo URL is tried
// first: the <video>/<audio> elements load it themselves (Chromium sends the
// Range requests). If that fails, the stream goes through the loopback media
// proxy (`yt_stream_proxy` → /media), which adds the client's User-Agent /
// Referer. `hls` streams always go through the proxy, because hls.js fetches
// the playlists.
//
// Pure helpers (pickQuality, coveringSegment, formatTime, ...) are unit tested
// with Node.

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

/**
 * Plays `streams` (StreamChoice list) through `videoEl`.
 *
 * Returns a controller:
 *   { stop(), setQuality(maxHeight), getTime(), duration }
 * `opts`: { onExpired(), onSponsorSkip(segment), onError(e), youtube,
 * sponsorSegments, sponsorBlock: bool, maxHeight }
 */
export async function attachPlayer(videoEl, audioEl, streams, opts) {
  const api = opts.youtube || window.youtube;
  let stopped = false;
  let hls = null;
  let currentAudioEl = audioEl || null;
  let sponsorSegments = Array.isArray(opts.sponsorSegments) ? opts.sponsorSegments : [];
  let sponsorOn = opts.sponsorBlock !== false;
  let currentStream = pickQuality(streams, opts.maxHeight || 0);
  // How the current stream is being loaded: "direct" | "proxy" | "hls".
  let mode = "direct";
  // Guards re-entry of the error handler while it switches sources.
  let busy = false;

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
  const onEnded = () => { if (currentAudioEl) currentAudioEl.pause(); opts.onEnded && opts.onEnded(); };
  const onSeeked = () => { if (currentAudioEl) { currentAudioEl.currentTime = videoEl.currentTime; if (!videoEl.paused) currentAudioEl.play().catch(() => {}); } };
  const onRate = () => { if (currentAudioEl) currentAudioEl.playbackRate = videoEl.playbackRate; };
  // The <audio> element has its own volume and mute state: follow the <video>
  // controls' volume slider and mute button.
  const syncVolume = () => {
    if (!currentAudioEl) return;
    currentAudioEl.volume = videoEl.volume;
    currentAudioEl.muted = videoEl.muted;
  };

  // Starts playback by itself (like YouTube); if the webview refuses autoplay
  // the rejected promise is ignored and the user can press play in the controls.
  const tryPlay = () => {
    try {
      const p = videoEl.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch { /* ignore */ }
  };

  /** Moves the video (and the audio track, when present) to `t` seconds. */
  const seekBoth = (t) => {
    try { videoEl.currentTime = t; } catch { /* ignore */ }
    if (currentAudioEl && currentAudioEl.getAttribute("src")) {
      try { currentAudioEl.currentTime = t; } catch { /* ignore */ }
    }
  };

  /** Sets the video and (optional) audio sources. */
  const applySources = (videoSrc, audioSrc) => {
    if (audioSrc) {
      if (!currentAudioEl) {
        currentAudioEl = audioEl || document.createElement("audio");
        currentAudioEl.id = "yt-audio";
        videoEl.parentElement && videoEl.parentElement.appendChild(currentAudioEl);
        // A failed audio track also switches the pair to the proxy.
        currentAudioEl.addEventListener("error", onAudioError);
      }
      // The audio track is the same for every quality of a dash_pair stream:
      // only (re)load it when its URL changes, so switching quality keeps the
      // buffered audio playing instead of restarting it.
      if (currentAudioEl.getAttribute("src") !== audioSrc) {
        currentAudioEl.src = audioSrc;
        currentAudioEl.preload = "auto";
        currentAudioEl.load();
      }
      currentAudioEl.playbackRate = videoEl.playbackRate || 1;
      syncVolume();
    } else if (currentAudioEl) {
      currentAudioEl.pause();
      currentAudioEl.removeAttribute("src");
    }
    videoEl.src = videoSrc;
    videoEl.load();
  };

  const onVideoError = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const stream = currentStream;
      // 1. Direct googlevideo URL failed: try the loopback proxy, which sends
      //    the client's User-Agent and Referer with the request.
      if (mode === "direct" && stream && stream.url) {
        mode = "proxy";
        setStatus("Trying the media proxy…");
        try {
          const pr = await api.streamProxy(stream);
          const vUrl = streamVideoUrl(pr, stream);
          const aUrl = streamAudioUrl(pr, stream);
          const hadSrc = videoEl.currentSrc || videoEl.src;
          if (vUrl && vUrl !== hadSrc) {
            if (aUrl && currentAudioEl) {
              currentAudioEl.src = aUrl;
              currentAudioEl.load();
            }
            videoEl.src = vUrl;
            videoEl.load();
            setStatus("");
            return;
          }
        } catch { /* fall through to the report below */ }
      }
      // 2. Through the proxy: a 410 with {"yt_error":"stream_expired"} means
      //    the signed URL died and the page must be re-resolved.
      if (mode === "proxy") {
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
          } catch { /* network: report the video error below */ }
        }
      }
      const detail = `${mode} stream failed (${formatVideoError(videoEl.error)})`;
      setStatus("Could not play this video — " + detail);
      opts.onError && opts.onError(new Error(detail));
    } finally {
      busy = false;
    }
  };
  /** The audio track of a dash_pair failed: switch the pair to the proxy. */
  const onAudioError = () => {
    if (stopped || busy || mode !== "direct") return;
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

  async function load(stream, opts = {}) {
    if (!stream) {
      setStatus("No playable stream available.");
      return;
    }
    const resumeAt = Number(opts.resumeAt) || 0;
    // Autoplay once the new stream's metadata is in; a quality switch while
    // the video was paused passes `resumePlay: false` to stay paused.
    const resumePlay = opts.resumePlay !== false;
    currentStream = stream;
    destroyHls();
    busy = false;
    videoEl.addEventListener("loadedmetadata", () => {
      if (resumeAt > 0) seekBoth(resumeAt);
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
      if (stopped) return;
      const vUrl = streamVideoUrl(proxyResult, stream);
      if (typeof window !== "undefined" && window.Hls && window.Hls.isSupported && window.Hls.isSupported()) {
        hls = new window.Hls({ enableWorker: true });
        hls.loadSource(vUrl);
        hls.attachMedia(videoEl);
        hls.on(window.Hls.Events.ERROR, (_evt, data) => {
          if (data && data.fatal) {
            if (data.response && data.response.code === 410 || data.response && data.response.code === 403) {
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
      setStatus("");
      return;
    }
    // dash_pair / progressive: the direct googlevideo URLs first.
    mode = "direct";
    const aUrl = stream.kind === "dash_pair" && stream.audioUrl ? stream.audioUrl : null;
    applySources(stream.url, aUrl);
    setStatus("");
  }

  await load(currentStream);

  return {
    async setQuality(maxHeight) {
      const next = pickQuality(streams, maxHeight);
      if (next && next !== currentStream) {
        // Keep the position and keep playing through the quality switch.
        const t = videoEl.currentTime || 0;
        const wasPlaying = !videoEl.paused && !videoEl.ended;
        await load(next, { resumeAt: t, resumePlay: wasPlaying });
      }
    },
    stop() {
      stopped = true;
      destroyHls();
      videoEl.removeEventListener("play", onPlay);
      videoEl.removeEventListener("pause", onPause);
      videoEl.removeEventListener("ended", onEnded);
      videoEl.removeEventListener("seeked", onSeeked);
      videoEl.removeEventListener("ratechange", onRate);
      videoEl.removeEventListener("volumechange", syncVolume);
      videoEl.removeEventListener("error", onVideoError);
      videoEl.removeEventListener("timeupdate", syncAudio);
      videoEl.removeEventListener("timeupdate", onTimeUpdate);
      if (currentAudioEl) currentAudioEl.removeEventListener("error", onAudioError);
      try { videoEl.pause(); } catch { /* ignore */ }
      if (currentAudioEl) { try { currentAudioEl.pause(); } catch { /* ignore */ } }
      try { videoEl.removeAttribute("src"); videoEl.load(); } catch { /* ignore */ }
      if (status.parentElement) status.remove();
    },
    getTime() { return videoEl.currentTime || 0; },
    seekTo(t) { seekBoth(Math.max(0, Number(t) || 0)); },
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
      if (Array.isArray(nextSegments)) sponsorSegments = nextSegments;
    },
    get audioEl() { return currentAudioEl; },
    get height() { return currentStream ? currentStream.height || 0 : 0; },
    get duration() { return videoEl.duration || 0; },
    get stream() { return currentStream; },
    get mode() { return mode; },
  };
}

/** The quality picker options for the available streams (heights, best first). */
export function qualityOptions(streams) {
  const seen = new Set();
  const opts = [];
  for (const s of streams || []) {
    if (s.kind === "dash_pair" && s.height && !seen.has(s.height)) {
      seen.add(s.height);
      opts.push({ value: s.height, label: s.label || `${s.height}p` });
    }
  }
  if (!opts.length) {
    for (const s of streams || []) {
      if (s.kind !== "hls" && s.height && !seen.has(s.height)) {
        seen.add(s.height);
        opts.push({ value: s.height, label: s.label || `${s.height}p` });
      }
    }
  }
  opts.sort((a, b) => b.value - a.value);
  return opts;
}
