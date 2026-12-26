// PiP window (round 6): the always-on-top 480x270 window, rebound
// from AniFam episodes to the YouTube session. The main player hands
// over {kind:"youtube", videoId, streams, subtitles,
// sponsorSegments, queue, time, playing, ...} through the Rust
// pip_* commands; this window plays it with the same yt-player.js
// engine, reports its state back (pipReport heartbeat), and returns
// position/state on expand/close (pipReturn). Next/prev walk the
// queue; advancing re-resolves through yt_watch (window.youtube).

import { icon } from "./icons.js";
import { attachPlayer, qualityOptions } from "./yt-player.js";
import { escapeHtml, formatDuration } from "./yt-state.js";
import { liftCues, cueStyleCss, sponsorCategories, segmentEnabled, queueStep, SPEEDS } from "./yt-chrome.js";

// PiP is its own window (boot.js does not load here): same native
// context-menu suppression as the main window, text fields exempt.
document.addEventListener("contextmenu", (e) => {
  const t = e.target;
  const textField = t?.closest?.(
    'textarea, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"])'
  );
  if (!t?.isContentEditable && !textField) e.preventDefault();
});

const $ = (id) => document.getElementById(id);
const video = $("pip-video");

const CC_SVG = (on) =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">` +
  `<rect x="2.5" y="5" width="19" height="14" rx="3" fill="${on ? "#fff" : "none"}" stroke="#fff" stroke-width="1.9"/>` +
  `<path d="M10.2 10.2a2.3 2.3 0 1 0 0 3.6M17.2 10.2a2.3 2.3 0 1 0 0 3.6" fill="none" stroke="${on ? "#111" : "#fff"}" stroke-width="1.7" stroke-linecap="round"/></svg>`;
const UPNEXT_SVG =
  `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
  `<path d="M11 6h10M11 12h10M11 18h10"/><path d="M4 4.5v5l4.5-2.5z" fill="currentColor" stroke="none"/><path d="M4 13.5v5l4.5-2.5z" fill="currentColor" stroke="none"/></svg>`;

let S = null;
let engine = null;
let panel = null;
let countdown = null;
let returned = false;

function toast(msg, ms = 3000) {
  const t = $("pip-toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}
function setLoading(on, label) {
  $("pip-loading").hidden = !on;
  if (label) $("pip-stage-label").textContent = label;
}
function paintPlay() {
  $("pip-play").innerHTML = icon(video.paused || video.ended ? "play" : "pause", 18);
}
function paintCc() {
  $("pip-cc").innerHTML = CC_SVG(!!(S?.captionsOn && S.captionIndex >= 0));
}
function paintTime() {
  const d = video.duration || 0;
  $("pip-cur").textContent = formatDuration(video.currentTime || 0);
  $("pip-dur").textContent = d ? formatDuration(d) : "--:--";
  if (document.activeElement !== $("pip-seek")) {
    $("pip-seek").value = d > 0 ? Math.round(((video.currentTime || 0) / d) * 1000) : 0;
  }
}
function statePayload() {
  return {
    ...S,
    time: video.currentTime || 0,
    playing: !video.paused && !video.ended,
    speed: video.playbackRate,
    volume: video.volume,
    muted: video.muted,
    qualityHeight: engine?.height || S?.qualityHeight || 0,
    audioTracks: engine?.audioTracks || S?.audioTracks || [],
    selectedAudioTrackId: engine?.audioTrack?.id || S?.selectedAudioTrackId || null,
  };
}
function report() {
  if (S && !returned) window.desktop?.pipReport?.(statePayload()).catch(() => {});
}

let captionTrack = null;
async function applyCaptions() {
  if (!captionTrack) {
    captionTrack = document.createElement("track");
    captionTrack.kind = "subtitles";
    captionTrack.dataset.ytCc = "1";
    video.append(captionTrack);
  }
  paintCc();
  const subs = S?.subtitles || [];
  if (!S?.captionsOn || S.captionIndex < 0 || !subs[S.captionIndex]) {
    if (captionTrack.track) captionTrack.track.mode = "disabled";
    captionTrack.removeAttribute("src");
    return;
  }
  const sub = subs[S.captionIndex];
  let src = sub.url;
  try {
    const resp = await fetch(sub.url);
    if (!resp.ok) throw new Error(String(resp.status));
    const text = await resp.text();
    if (/WEBVTT/.test(text.slice(0, 200))) {
      src = URL.createObjectURL(new Blob([liftCues(text, 84)], { type: "text/vtt" }));
    }
  } catch { /* direct track fallback */ }
  captionTrack.label = sub.name || sub.languageCode || "Subtitles";
  captionTrack.srclang = sub.languageCode || "en";
  if (captionTrack.getAttribute("src") !== src) captionTrack.src = src;
  if (captionTrack.track) captionTrack.track.mode = "showing";
}

async function loadSession(payload, { startAt, resumePlay } = {}) {
  S = payload;
  returned = false;
  dismissCountdown();
  closePanel();
  $("pip-title").textContent = S.title || "YouTube";
  $("pip-sub").textContent = S.channelName || "";
  document.title = `${S.title || "YouTube"} — Picture in picture`;
  if (S.thumb) $("pip-poster").style.backgroundImage = `url("${S.thumb.replace(/"/g, "%22")}")`;
  video.volume = Number.isFinite(S.volume) ? S.volume : 1;
  video.muted = !!S.muted;
  $("pip-vol").value = Math.round((video.muted ? 0 : video.volume) * 100);
  $("pip-mute").innerHTML = icon(video.muted || video.volume === 0 ? "volumeOff" : "volume", 18);
  if (engine) { engine.stop(); engine = null; }
  setLoading(true, "Loading video…");
  $("pip-error").hidden = true;
  engine = await attachPlayer(video, null, S.streams || [], {
    youtube: window.youtube,
    audioTracks: S.audioTracks || [],
    selectedAudioTrackId: S.selectedAudioTrackId || null,
    storyboard: S.storyboard || null,
    chapters: S.chapters || [],
    heatmap: S.heatmap || null,
    maxHeight: S.qualityHeight || 1080,
    sponsorSegments: S.sponsorSegments || [],
    sponsorBlock: S.sponsorBlock !== false,
    sponsorSegmentEnabled: (seg) => segmentEnabled(seg, S.sbMuted || []),
    onSponsorSkip: (seg) => toast(`Skipped ${seg.category} segment`),
    onStatus: (text) => { if (text) setLoading(true, text); },
    onExpired: () => reloadCurrent(),
    onError: (e) => {
      setLoading(false);
      $("pip-error-text").textContent = "Playback error: " + (e?.message || e);
      $("pip-error").hidden = false;
    },
  });
  engine.setSpeed(S.speed || 1);
  const at = startAt != null ? startAt : S.time || 0;
  if (at > 0) {
    const seek = () => engine?.seekTo(at);
    if (video.readyState >= 1) seek();
    else video.addEventListener("loadedmetadata", seek, { once: true });
  }
  if (resumePlay === false || S.playing === false) video.pause();
  applyCaptions();
  paintPlay();
  paintTime();
  report();
}

async function freshSession(id) {
  const fresh = await window.youtube.watch(id, S.qualityHeight || 1080, S.sponsorBlock !== false);
  return {
    ...S,
    videoId: id,
    title: fresh.details?.title || S.title,
    channelName: fresh.details?.channelName || S.channelName,
    thumb: (fresh.details?.thumbnails || []).slice(-1)[0]?.url || S.thumb,
    streams: fresh.streams || [],
    audioTracks: fresh.audioTracks || [],
    selectedAudioTrackId: null,
    storyboard: fresh.storyboard || fresh.storyboardSpec || null,
    chapters: fresh.chapters || [],
    heatmap: fresh.heatmap || fresh.mostReplayed || null,
    subtitles: fresh.subtitles || [],
    sponsorSegments: fresh.sponsorSegments || [],
  };
}
async function reloadCurrent() {
  if (!S) return;
  const at = video.currentTime || 0;
  const wasPlaying = !video.paused;
  try {
    await loadSession(await freshSession(S.videoId), { startAt: at, resumePlay: wasPlaying });
  } catch {
    setLoading(false);
    $("pip-error-text").textContent = "Stream expired and could not be reloaded.";
    $("pip-error").hidden = false;
  }
}
async function goTo(id) {
  dismissCountdown();
  closePanel();
  setLoading(true, "Loading video…");
  try {
    await loadSession({ ...(await freshSession(id)), time: 0, playing: true }, { startAt: 0, resumePlay: true });
  } catch (e) {
    setLoading(false);
    toast("Could not load that video: " + (e?.message || e), 4200);
  }
}
function stepQueue(dir) {
  const next = queueStep(S?.queue, S?.videoId, dir);
  if (!next) { toast(dir > 0 ? "No next video" : "No previous video", 1800); return; }
  goTo(next.id);
}
function onEnded() {
  report();
  const next = queueStep(S?.queue, S?.videoId, 1);
  if (!next || S.autoplayNext === false) return;
  $("pip-countdown-title").textContent = next.title || "Next video";
  $("pip-countdown").hidden = false;
  const st = { next, endsAt: Date.now() + 5000, timer: null };
  countdown = st;
  const paint = () => {
    const left = Math.max(0, Math.ceil((st.endsAt - Date.now()) / 1000));
    $("pip-countdown-count").textContent = `Next video in ${left}`;
    if (left <= 0) { dismissCountdown(); stepQueue(1); }
  };
  paint();
  st.timer = setInterval(paint, 200);
}
function dismissCountdown() {
  if (countdown) clearInterval(countdown.timer);
  countdown = null;
  $("pip-countdown").hidden = true;
}
function returnToMain(focus) {
  if (returned || !S) return;
  returned = true;
  const payload = statePayload();
  if (engine) { engine.stop(); engine = null; }
  window.desktop?.pipReturn?.(payload, !!focus).catch(() => {});
}

function closePanel() {
  if (!panel) return;
  panel = null;
  $("pip-panel").hidden = true;
  window.desktop?.pipPanel?.(false).catch(() => {});
}
function openPanel(kind) {
  if (panel === kind) { closePanel(); return; }
  panel = kind;
  $("pip-panel").hidden = false;
  window.desktop?.pipPanel?.(true).catch(() => {});
  if (kind === "upnext") paintUpNext();
  else paintSettings();
}
function paintUpNext() {
  $("pip-panel-title").textContent = "Up next";
  const at = (S.queue || []).findIndex((v) => v.id === S.videoId);
  const rows = (S.queue || []).slice(at + 1, at + 21);
  $("pip-panel-body").innerHTML = rows.length
    ? rows.map((v, i) =>
        `<button type="button" class="pip-ep" data-id="${escapeHtml(v.id)}">` +
        `<span class="pip-ep-no">${i + 1}</span>` +
        `<span class="pip-ep-body"><span class="pip-ep-title">${escapeHtml(v.title || v.id)}</span>` +
        (v.channelName ? `<span class="pip-ep-meta">${escapeHtml(v.channelName)}</span>` : "") +
        `</span></button>`).join("")
    : `<div class="pip-panel-empty">No more videos after this one.</div>`;
  $("pip-panel-body").querySelectorAll(".pip-ep").forEach((btn) => {
    btn.addEventListener("click", () => goTo(btn.dataset.id));
  });
}
function paintSettings() {
  $("pip-panel-title").textContent = "Player settings";
  const qOpts = qualityOptions(S.streams || []);
  const chip = (label, on, attrs) =>
    `<button type="button" class="pm-chip${on ? " on" : ""}" ${attrs}>${escapeHtml(label)}</button>`;
  const cats = sponsorCategories(S.sponsorSegments || []);
  $("pip-panel-body").innerHTML =
    `<div class="pm-field"><span class="pm-field-label">Speed</span><div class="pm-chips">` +
    SPEEDS.map((sp) => chip(`${sp}x`, video.playbackRate === sp, `data-speed="${sp}"`)).join("") +
    `</div></div>` +
    (qOpts.length
      ? `<div class="pm-field"><span class="pm-field-label">Quality</span><div class="pm-chips">` +
        qOpts.map((o) => chip(o.label, (engine?.height || 0) === o.value, `data-quality="${o.value}"`)).join("") +
        `</div></div>`
      : "") +
    `<div class="pm-field"><span class="pm-field-label">Subtitles</span><div class="pm-chips">` +
    chip("Off", !(S.captionsOn && S.captionIndex >= 0), `data-cc="-1"`) +
    (S.subtitles || []).map((t, i) => chip(t.name || t.languageCode || `Track ${i + 1}`, S.captionsOn && S.captionIndex === i, `data-cc="${i}"`)).join("") +
    `</div></div>` +
    `<div class="pm-field"><span class="pm-field-label">SponsorBlock</span><div class="pm-chips">` +
    chip("Off", S.sponsorBlock === false, `data-sb="off"`) +
    chip("On", S.sponsorBlock !== false, `data-sb="on"`) +
    cats.map((c) => chip(c, !(S.sbMuted || []).includes(c), `data-sb-cat="${escapeHtml(c)}"`)).join("") +
    `</div></div>`;
  const body = $("pip-panel-body");
  body.querySelectorAll("[data-speed]").forEach((b) => b.addEventListener("click", () => {
    engine?.setSpeed(Number(b.dataset.speed));
    S.speed = Number(b.dataset.speed);
    paintSettings();
  }));
  body.querySelectorAll("[data-quality]").forEach((b) => b.addEventListener("click", async () => {
    await engine?.setQuality(Number(b.dataset.quality));
    paintSettings();
  }));
  body.querySelectorAll("[data-cc]").forEach((b) => b.addEventListener("click", () => {
    const i = Number(b.dataset.cc);
    S.captionIndex = i;
    S.captionsOn = i >= 0;
    applyCaptions();
    paintSettings();
  }));
  body.querySelectorAll("[data-sb]").forEach((b) => b.addEventListener("click", () => {
    S.sponsorBlock = b.dataset.sb === "on";
    engine?.setSponsorBlock(S.sponsorBlock, S.sponsorSegments);
    paintSettings();
  }));
  body.querySelectorAll("[data-sb-cat]").forEach((b) => b.addEventListener("click", () => {
    const c = b.dataset.sbCat;
    S.sbMuted = (S.sbMuted || []).includes(c) ? S.sbMuted.filter((x) => x !== c) : [...(S.sbMuted || []), c];
    paintSettings();
  }));
}

function wire() {
  $("pip-cast")?.remove();
  $("pip-prev").innerHTML = icon("prev", 18);
  $("pip-next").innerHTML = icon("next", 18);
  $("pip-play").innerHTML = icon("play", 18);
  $("pip-mute").innerHTML = icon("volume", 18);
  $("pip-settings").innerHTML = icon("gear", 18);
  $("pip-upnext").innerHTML = UPNEXT_SVG;
  $("pip-expand").innerHTML = icon("fullscreen", 18);
  $("pip-close").innerHTML = icon("close", 16);
  $("pip-panel-close").innerHTML = icon("close", 14);
  paintCc();
  const cueStyle = document.createElement("style");
  cueStyle.textContent = cueStyleCss({}).replaceAll("#video", "#pip-video")
    .replace("#player-root.mini #pip-video::cue{font-size:12px;}", "#pip-video::cue{font-size:16px;}");
  document.head.append(cueStyle);

  $("pip-play").onclick = () => (video.paused ? video.play().catch(() => {}) : video.pause());
  $("pip-prev").onclick = () => stepQueue(-1);
  $("pip-next").onclick = () => stepQueue(1);
  $("pip-expand").onclick = () => returnToMain(true);
  $("pip-close").onclick = () => returnToMain(false);
  $("pip-upnext").onclick = () => openPanel("upnext");
  $("pip-settings").onclick = () => openPanel("settings");
  $("pip-panel-close").onclick = () => closePanel();
  $("pip-cc").onclick = () => {
    const subs = S?.subtitles || [];
    if (!subs.length) { toast("No subtitles for this video", 2200); return; }
    S.captionsOn = !S.captionsOn;
    if (S.captionsOn && S.captionIndex < 0) S.captionIndex = 0;
    applyCaptions();
  };
  $("pip-retry").onclick = () => reloadCurrent();
  $("pip-error-return").onclick = () => returnToMain(true);
  $("pip-countdown-cancel").onclick = () => dismissCountdown();
  $("pip-countdown-now").onclick = () => { dismissCountdown(); stepQueue(1); };
  $("pip-mute").onclick = () => {
    video.muted = !video.muted;
    $("pip-mute").innerHTML = icon(video.muted ? "volumeOff" : "volume", 18);
    $("pip-vol").value = Math.round((video.muted ? 0 : video.volume) * 100);
  };
  $("pip-vol").addEventListener("input", (e) => {
    video.volume = e.target.value / 100;
    video.muted = video.volume === 0;
    $("pip-mute").innerHTML = icon(video.muted ? "volumeOff" : "volume", 18);
  });
  $("pip-seek").addEventListener("input", (e) => {
    const d = video.duration || 0;
    if (d > 0) engine?.seekTo((e.target.value / 1000) * d);
  });
  video.addEventListener("play", () => { paintPlay(); report(); });
  video.addEventListener("pause", () => { paintPlay(); report(); });
  video.addEventListener("timeupdate", paintTime);
  video.addEventListener("loadedmetadata", paintTime);
  video.addEventListener("canplay", () => setLoading(false));
  video.addEventListener("playing", () => setLoading(false));
  video.addEventListener("ended", onEnded);
  let clickTimer = null;
  video.addEventListener("click", () => {
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => (video.paused ? video.play().catch(() => {}) : video.pause()), 200);
  });
  video.addEventListener("dblclick", () => { clearTimeout(clickTimer); returnToMain(true); });
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && ((t.tagName === "INPUT" && t.type !== "range") || t.tagName === "TEXTAREA")) return;
    switch (e.code) {
      case "Space": case "KeyK": e.preventDefault(); video.paused ? video.play().catch(() => {}) : video.pause(); break;
      case "ArrowRight": case "KeyL": engine?.seekTo((video.currentTime || 0) + 10); break;
      case "ArrowLeft": case "KeyJ": engine?.seekTo(Math.max(0, (video.currentTime || 0) - 10)); break;
      case "KeyM": $("pip-mute").click(); break;
      case "KeyN": stepQueue(1); break;
      case "KeyP": stepQueue(-1); break;
      case "KeyI": case "Escape":
        if (panel) closePanel();
        else if (countdown) dismissCountdown();
        else returnToMain(true);
        break;
    }
  });
  window.desktop?.onPipHandoff?.((payload) => { if (payload?.kind === "youtube") loadSession(payload); });
  window.desktop?.onPipReturnRequest?.(() => returnToMain(true));
  setInterval(report, 2000);
}

wire();
(async () => {
  const handoff = await window.desktop?.pipGetHandoff?.().catch(() => null);
  if (handoff?.kind === "youtube") await loadSession(handoff);
  else setLoading(true, "Waiting for video…");
})();
