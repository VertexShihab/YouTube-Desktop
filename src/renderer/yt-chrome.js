// AniFam player chrome rebound to the YouTube engine (rounds 4-6).
//
// The DOM is AniFam's #player-root from index.html and the geometry is
// AniFam's styles.css / styles-r22-player.css / styles-watch.css values
// (top cluster, bottom bar, seekbar, settings sheet, mini card, next
// card, loading stage). Only the binding is YouTube's: attachPlayer()
// from yt-player.js (dash_pair / progressive / HLS, direct-first +
// proxy fallback, expiry re-resolve, SponsorBlock, quality switch
// keeping position/state) drives the same <video id="video">.
//
// One session lives here, not on the watch page, so navigating away
// can drop it into the 360x202 mini card and expanding restores the
// watch page without restarting the stream. PiP hands the same
// session state to pip.html through the Rust pip_* commands.

import { icon } from "./icons.js";
import { escapeHtml, formatDuration, state, setSponsorBlock, isIncognito, onIncognitoChange, youtubeQueue } from "./yt-state.js";
import { attachPlayer, qualityOptions } from "./yt-player.js";

/* ------------------------------ pure helpers ------------------------------ */

export const IDLE_MS = 1800;
/* AniFam picture-click delay (player.js): a single click waits this
   long so a double-click can mean fullscreen instead. */
export const CLICK_MS = 200;

/* AniFam picture-click rule, with Shihab's 2026-12-26 tightening:
   a left click on the video NEVER pauses or resumes — pause/resume
   is Space (and K, AniFam's other key) plus the play button only.
   The click is the clean-view switch: chrome shown -> hide every
   control, chrome hidden -> bring it back. AniFam's own code resumes
   a paused frame on click; that branch is deliberately not ported.
   Mini keeps AniFam's mini rule: click is play/pause there, the card
   has no chrome to hide. */
export function pictureClickAction({ mini = false, chromeHidden = false, ended = false } = {}) {
  if (mini) return "toggle-play";
  // Ended is the one exception to AniFam's click rule: there is no
  // chrome worth toggling over a finished video, the click means
  // "play it again" (YouTube's replay click).
  if (ended) return "replay";
  return chromeHidden ? "show-chrome" : "hide-chrome";
}
/** What Space/K means while the auto-next countdown is up. Space is
 *  pause/resume everywhere else in this player, so at the end it
 *  replays the finished video; only Enter accepts the next one.
 *  (Before: Space advanced to the next video — replaying with the
 *  keyboard was impossible whenever autoplay had a next.) */
export function countdownKeyAction(code) {
  if (code === "Enter") return "advance";
  if (code === "Space" || code === "KeyK") return "replay";
  return null;
}
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];
export const ASPECTS = [
  ["fit", "Fit Screen", null],
  ["stretch", "Stretch", null],
  ["crop", "Crop", null],
  ["16:9", "16:9", 16 / 9],
  ["4:3", "4:3", 4 / 3],
  ["21:9", "21:9", 21 / 9],
];

export function nextAspect(key, dir = 1) {
  const at = ASPECTS.findIndex((a) => a[0] === key);
  const i = at < 0 ? 0 : (at + dir + ASPECTS.length) % ASPECTS.length;
  return ASPECTS[i][0];
}

export function aspectLabel(key) {
  const a = ASPECTS.find((x) => x[0] === key) || ASPECTS[0];
  return a[1];
}

export function nextSpeed(rate, dir = 1) {
  const at = SPEEDS.indexOf(Number(rate));
  if (at < 0) return 1;
  return SPEEDS[Math.max(0, Math.min(SPEEDS.length - 1, at + dir))];
}

/** Distinct SponsorBlock categories present, in first-seen order. */
export function sponsorCategories(segments) {
  const out = [];
  for (const seg of segments || []) {
    if (seg && seg.category && !out.includes(seg.category)) out.push(seg.category);
  }
  return out;
}

/** Every SponsorBlock category the Skip box can toggle, in display
 *  order. Mirrors the fetch list in youtube-core sponsorblock.rs. */
export const SKIP_CATEGORIES = [
  ["sponsor", "Sponsor"],
  ["selfpromo", "Self-promotion"],
  ["interaction", "Interaction"],
  ["intro", "Intro"],
  ["outro", "Outro"],
  ["preview", "Preview"],
  ["music_offtopic", "Music off-topic"],
  ["filler", "Filler"],
];

/** A segment is skipped when SponsorBlock is on and its category is not muted. */
export function segmentEnabled(seg, mutedCategories) {
  if (!seg) return false;
  return !(mutedCategories || []).includes(seg.category);
}

/**
 * Next/previous in a queue of {id,...}. Returns the neighbour or null.
 * The queue is the playlist when one is playing, else [current, ...related]
 * for next and the session history for previous (watch page builds it).
 */
export function queueStep(queue, currentId, dir = 1) {
  const list = Array.isArray(queue) ? queue : [];
  const at = list.findIndex((v) => v && v.id === currentId);
  if (at < 0) return dir > 0 ? list.find((v) => v && v.id !== currentId) || null : null;
  return list[at + dir] || null;
}

const TIMING = /^(\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3}\s+-->\s*(?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})(.*)$/;
/**
 * Normalises every cue to centred dialogue above the control bar.
 * YouTube VTT carries position/align:start/size/region settings
 * that pin cues bottom-left at the file's own width; keeping them
 * (the old liftCues only touched setting-free cues) left huge
 * left-aligned text over the seekbar. All placement settings are
 * stripped and replaced with one centred placement, and payloads
 * longer than two lines fold into the second line so a cue never
 * grows past two lines.
 */
export function liftCues(vtt, line = 84) {
  const at = Math.max(8, Math.min(92, Number(line) || 84));
  // ",end" anchors the cue box's BOTTOM at the line: top-anchored,
  // a two-line cue at 84% runs down over the seekbar (measured in
  // the harness screenshot); bottom-anchored it sits above it.
  const placement = ` line:${at}%,end position:50% align:center size:84%`;
  const out = [];
  let payload = null; // payload lines of the cue being read
  const flush = () => {
    if (!payload) return;
    const lines = payload.filter((l) => l.trim() !== "");
    if (lines.length > 2) {
      out.push(lines[0], lines.slice(1).join(" ").replace(/\s+/g, " ").trim());
    } else {
      out.push(...payload);
    }
    payload = null;
  };
  for (const raw of String(vtt || "").split("\n")) {
    const m = TIMING.exec(raw);
    if (m) {
      flush();
      const kept = (m[2] || "").trim().split(/\s+/).filter(Boolean)
        .filter((set) => !/^(?:align|position|size|line|region|vertical)\s*:/i.test(set));
      out.push(m[1].trimEnd() + (kept.length ? ` ${kept.join(" ")}` : "") + placement);
      payload = [];
    } else if (payload && raw.trim() !== "") {
      payload.push(raw);
    } else {
      flush();
      out.push(raw);
    }
  }
  flush();
  return out.join("\n");
}

/** Subtitle sizes as % of PLAYER height (not viewport: in the
 *  watch page the player is far shorter than the window, so vh
 *  sizing doubled the text). M = 3.6% of player height. */
export const SUB_SIZES = [["s", "S", 3], ["m", "M", 3.6], ["l", "L", 4.4], ["xl", "XL", 5.4]];

/** Cue font size in px for a player `playerHeight` px tall, clamped
 *  so mini/small players stay readable and fullscreen XL bounded. */
export function cueFontPx(sizeKey, playerHeight) {
  const pct = (SUB_SIZES.find((s) => s[0] === sizeKey) || SUB_SIZES[1])[2];
  const h = Number(playerHeight) || 0;
  if (!(h > 0)) return 0;
  return Math.round(Math.max(12, Math.min(64, (h * pct) / 100)) * 10) / 10;
}
export const SUB_COLORS = [
  ["white", "White", "#ffffff"], ["yellow", "Yellow", "#ffe14d"],
  ["cyan", "Cyan", "#7ee8ff"], ["green", "Green", "#a6f28f"],
];
export const SUB_EDGES = [
  ["off", "None", "none"],
  ["shadow", "Shadow", "0 0.1em 0.24em rgba(0, 0, 0, 0.92)"],
  ["outline", "Outline", "-0.055em -0.055em 0 #000, 0.055em -0.055em 0 #000, -0.055em 0.055em 0 #000, 0.055em 0.055em 0 #000, 0 0 0.09em rgba(0, 0, 0, 0.8)"],
];
export const SUB_BGS = [["off", "Off", "transparent"], ["soft", "Box", "rgba(0, 0, 0, 0.55)"], ["solid", "Solid", "#000"]];

export function cueStyleCss(style, playerHeight = 0) {
  const st = style || {};
  const pct = (SUB_SIZES.find((s) => s[0] === st.size) || SUB_SIZES[1])[2];
  const px = cueFontPx(st.size, playerHeight);
  // Measured player height wins; before the first measure, cqh
  // (the shell is a size container) keeps the same proportion.
  const size = px > 0 ? `${px}px` : `clamp(12px,${pct}cqh,64px)`;
  const color = (SUB_COLORS.find((s) => s[0] === st.color) || SUB_COLORS[0])[2];
  const edge = (SUB_EDGES.find((s) => s[0] === st.edge) || SUB_EDGES[1])[2];
  const bg = (SUB_BGS.find((s) => s[0] === st.bg) || SUB_BGS[1])[2];
  return `#video::cue{font-size:${size};color:${color};text-shadow:${edge};background:${bg};` +
    `font-family:var(--app-font,"DM Sans"),"Segoe UI","Nirmala UI","Noto Sans Bengali","Hind Siliguri","Noto Sans Devanagari",system-ui,sans-serif;` +
    `line-height:1.35;padding:0.1em 0.45em;border-radius:0.32em;}` +
    `#player-root.mini #video::cue{font-size:12px;}`;
}

/* ------------------------------ glyphs (AniFam player.js) ------------------------------ */

const svg = (size, body) =>
  `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ASPECT_SVG = (s) => svg(s, `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M8.5 15.5 15.5 8.5"/><path d="M11 8.5h4.5V13"/><path d="M13 15.5H8.5V11"/>`);
const MINI_SVG = (s) => svg(s, `<rect x="2" y="4" width="20" height="16" rx="2"/><rect x="12" y="12" width="8" height="5" rx="1" fill="currentColor" stroke="none"/>`);
const PIP_SVG = (s) => svg(s, `<path d="M14 4h6v6"/><path d="M20 4l-7 7"/><path d="M19 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5"/><rect x="11" y="14" width="6" height="4" rx="1" fill="currentColor" stroke="none"/>`);
const UPNEXT_SVG = (s) => svg(s, `<path d="M11 6h10M11 12h10M11 18h10"/><path d="M4 4.5v5l4.5-2.5z" fill="currentColor" stroke="none"/><path d="M4 13.5v5l4.5-2.5z" fill="currentColor" stroke="none"/>`);
const CC_SVG = (on) =>
  `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">` +
  `<rect x="2.5" y="5" width="19" height="14" rx="3" fill="${on ? "#fff" : "none"}" stroke="#fff" stroke-width="1.9"/>` +
  `<path d="M10.2 10.2a2.3 2.3 0 1 0 0 3.6M17.2 10.2a2.3 2.3 0 1 0 0 3.6" fill="none" stroke="${on ? "#111" : "#fff"}" stroke-width="1.7" stroke-linecap="round"/></svg>`;

/* ------------------------------ prefs ------------------------------ */

const PREFS_KEY = "youtube.player.prefs";
function prefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch { return {}; }
}
function savePrefs(patch) {
  try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...prefs(), ...patch })); } catch { /* ignore */ }
}

/* ------------------------------ singleton ------------------------------ */

let P = null; // built DOM refs + session, lazily on first use

/* ------------------------- single audio source -------------------------
   Watch/mini/PiP (this module) and the Shorts player are separate
   <video>/<audio> elements, so nothing stopped both sounding at
   once: leaving watch for Shorts dropped the session into the mini
   card still playing under the Short. One owner at a time: whoever
   starts sounding claims audio, the other side pauses. Hover
   previews are always muted and never claim. */
export const AUDIO_OWNER_EVENT = "yt:audio-owner";
export function claimAudio(owner) {
  try {
    window.dispatchEvent(new CustomEvent(AUDIO_OWNER_EVENT, { detail: { owner } }));
  } catch { /* node test harness */ }
}
/** Pauses the watch/mini session (video + separate audio element,
 *  PiP window included) without closing it: the mini card stays,
 *  position and queue intact, for a later manual resume — which
 *  claims audio back and pauses Shorts. Returns true if it had
 *  been playing. No-op before the player was ever built. */
export function pauseSessionAudio() {
  if (!P?.session) return false;
  const wasPlaying = !P.video.paused || P.pipOut;
  if (P.pipOut) {
    // PiP owns playback in its own window; closing it normally
    // resumes here, so flag the return as suspended (wirePipEvents).
    P._pipSuspended = true;
    P.pipOut = false;
    P.root.classList.remove("pip-out");
    window.desktop?.pipClose?.().catch(() => {});
  }
  P.video.pause();
  P.engine?.audioEl?.pause?.();
  return wasPlaying;
}

function el(tag, attrs = {}, ...children) {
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
}
const $ = (id) => document.getElementById(id);

function build() {
  if (P) return P;
  const root = $("player-root");
  const video = $("video");
  const shell = root.querySelector(".player-shell");
  const p = {
    root, video, shell,
    session: null, engine: null, mini: false, pipOut: false,
    menuOpen: false, openSelect: null, keysOpen: false, subStyleOpen: false, skipOpen: false,
    aspect: ASPECTS.some((a) => a[0] === prefs().aspect) ? prefs().aspect : "fit",
    speed: SPEEDS.includes(prefs().speed) ? prefs().speed : 1,
    ambient: prefs().ambient === true,
    seekPreview: prefs().seekPreview !== false,
    mutedCats: Array.isArray(prefs().sbMuted) ? prefs().sbMuted : [],
    subStyle: { size: "m", color: "white", edge: "shadow", bg: "soft", ...(prefs().subStyle || {}) },
    subPos: Number.isFinite(prefs().subPos) ? prefs().subPos : 84,
    captionsOn: prefs().captionsOn === true,
    captionIndex: -1, captionLang: prefs().captionLang || "",
    countdown: null, scrubbing: false, hasPlayed: false,
    _idle: null, _lastWake: 0, _overChrome: false, _toastTimer: null,
    _spinnerTimer: null, _ambientTimer: null, _ambientRgb: null, _ambientTainted: false,
    _previewVideo: null, _previewAt: 0,
  };
  P = p;

  // Cast is left out: the Rust cast sender takes one media URL, and a
  // dash_pair stream's audio is a separate file it cannot carry, so a
  // cast button would play silent video on most titles.
  $("p-cast")?.remove();
  $("p-party")?.remove();

  $("p-win-min").innerHTML = icon("winMin", 12);
  $("p-win-max").innerHTML = icon("winMax", 11);
  $("p-win-close").innerHTML = icon("close", 12);
  $("p-win-min").onclick = () => window.desktop?.windowMinimize?.();
  $("p-win-max").onclick = async () => {
    const max = await window.desktop?.windowMaximize?.().catch(() => undefined);
    if (typeof max === "boolean") root.classList.toggle("win-max", max);
  };
  $("p-win-close").onclick = () => window.desktop?.windowClose?.();
  $("p-back").innerHTML = icon("chevronLeft", 18);
  $("p-play").innerHTML = icon("play", 17);
  $("p-back10").innerHTML = icon("rewind10", 22);
  $("p-fwd10").innerHTML = icon("forward10", 22);
  $("p-prev").innerHTML = icon("prev", 18);
  $("p-prev").title = "Previous video (P)";
  $("p-next").innerHTML = icon("next", 18);
  $("p-next").title = "Next video (N)";
  $("p-mute").innerHTML = icon("volume", 18);
  $("p-dl").innerHTML = icon("download", 18);
  $("p-dl").title = "Download this video";
  $("p-settings").innerHTML = icon("gear", 18);
  $("p-subs").innerHTML = CC_SVG(false);
  $("p-full").innerHTML = icon("fullscreen", 18);

  p.aspectBtn = el("button", { id: "p-aspect", class: "pbtn", type: "button", title: "Aspect ratio (A)", "aria-label": "Aspect ratio", html: ASPECT_SVG(18), onclick: () => cycleAspect(1) });
  p.miniBtn = el("button", { id: "p-mini", class: "pbtn", type: "button", title: "Mini player", "aria-label": "Mini player", html: MINI_SVG(18), onclick: () => enterMini() });
  p.pipBtn = el("button", { id: "p-pip", class: "pbtn", type: "button", title: "Picture-in-picture — always on top (I)", "aria-label": "Picture in picture", html: PIP_SVG(18), onclick: () => togglePip() });
  $("p-full").before(p.aspectBtn, p.miniBtn, p.pipBtn);

  // Top cluster: CC + settings at the right end of row 2 (AniFam order
  // minus Cast, see above).
  p.incognitoPill = el("span", { id: "p-incognito", class: "p-incognito-pill", hidden: !isIncognito(), title: "Incognito is on: history and resume positions are not recorded" }, "Incognito");
  onIncognitoChange((on) => { p.incognitoPill.hidden = !on; });
  p.topActions = el("div", { id: "p-top-actions", class: "player-top-actions" });
  p.topActions.append(p.incognitoPill, $("p-subs"), $("p-settings"));
  root.querySelector(".player-sub").append(p.topActions);

  // Ambient layer + loading stage + next card + mini bar/up-next.
  p.ambientEl = el("div", { class: "p-ambient", "aria-hidden": "true" });
  video.after(p.ambientEl);
  p.spinner = $("p-spinner");
  p._spinnerHome = p.spinner.nextElementSibling;
  p.loadPoster = el("div", { class: "p-load-poster", "aria-hidden": "true" });
  p.loadArtInitial = el("span", { class: "p-load-art-initial" }, "Y");
  p.loadArtImg = el("img", { class: "p-load-art-img", alt: "", "aria-hidden": "true", decoding: "async", draggable: "false" });
  p.loadArt = el("div", { class: "p-load-art", "aria-hidden": "true" },
    el("div", { class: "p-load-art-fallback" }, p.loadArtInitial, el("i", {})), p.loadArtImg);
  p.loadArtImg.addEventListener("load", () => p.loadArt.classList.add("has-art"));
  p.loadArtImg.addEventListener("error", () => p.loadArt.classList.remove("has-art"));
  p.loadTitle = el("div", { class: "p-load-title" });
  p.loadEp = el("div", { class: "p-load-ep" });
  p.loadStage = el("div", { class: "p-load-stage", role: "status" }, "Loading video…");
  p.loadStatus = el("div", { class: "p-load-status" }, p.loadStage);
  p.loadBackBtn = el("button", { id: "p-load-back", class: "p-back p-load-back", type: "button", title: "Back (Esc)", "aria-label": "Back", html: icon("chevronLeft", 18) });
  p.loadEl = el("div", { class: "p-loading", hidden: true }, p.loadPoster, p.loadBackBtn,
    el("div", { class: "p-load-card" }, p.loadArt, p.loadTitle, p.loadEp, p.loadStatus));
  p.ambientEl.after(p.loadEl);

  p.nextTitleEl = el("div", { class: "p-next-title" });
  p.nextCountEl = el("div", { class: "p-next-count", "aria-live": "polite" });
  p.nextBarEl = el("i", {});
  p.nextCard = el("div", { id: "p-next-card", class: "p-next-card", role: "alertdialog", "aria-label": "Up next", hidden: true },
    el("div", { class: "p-next-kicker" }, "Up next"), p.nextTitleEl, p.nextCountEl,
    el("div", { class: "p-next-bar", "aria-hidden": "true" }, p.nextBarEl),
    el("div", { class: "p-next-btns" },
      el("button", { class: "p-next-btn", type: "button", onclick: () => cancelAutoNext() }, "Cancel"),
      el("button", { class: "p-next-btn primary", type: "button", onclick: () => advanceAutoNext() }, "Play now")));
  shell.append(p.nextCard);
  // Ended overlay: one clean Replay button over the finished frame.
  // Shows whenever the video has ended (countdown or not); any play
  // or seek away hides it again (paintPlay).
  p.replayBtn = el("button", { id: "p-replay", class: "p-replay", type: "button",
    title: "Replay (Space)", "aria-label": "Replay video", hidden: true,
    onclick: () => replay() },
    el("span", { class: "p-replay-icon", html: icon("rewind10", 30) }),
    el("span", { class: "p-replay-label" }, "Replay"));
  shell.append(p.replayBtn);

  p.miniPlayBtn = el("button", { id: "p-mini-play", class: "pbtn", type: "button", title: "Play/Pause (Space)", "aria-label": "Play or pause", html: icon("play", 17), onclick: () => togglePlay() });
  p.miniTitleEl = el("span", { id: "p-mini-title", class: "p-mini-title" });
  p.miniBar = el("div", { id: "p-mini-bar", class: "p-mini-bar", title: "Drag to move", hidden: true },
    p.miniPlayBtn, p.miniTitleEl,
    el("button", { id: "p-mini-upnext", class: "pbtn", type: "button", title: "Up next", "aria-label": "Up next", html: UPNEXT_SVG(17), onclick: () => toggleMiniUpNext() }),
    el("button", { id: "p-mini-pip", class: "pbtn", type: "button", title: "Picture-in-picture — always on top (I)", "aria-label": "Picture in picture", html: PIP_SVG(17), onclick: () => togglePip() }),
    el("button", { id: "p-mini-restore", class: "pbtn", type: "button", title: "Back to player", "aria-label": "Back to full player", html: icon("fullscreen", 18), onclick: () => exitMini() }),
    el("button", { id: "p-mini-close", class: "pbtn", type: "button", title: "Close player (Esc)", "aria-label": "Close player", html: icon("close", 16), onclick: () => closeSession() }));
  shell.append(p.miniBar);
  p.miniUpNextEl = el("div", { id: "p-mini-upnext-list", class: "p-mini-upnext", hidden: true });
  shell.append(p.miniUpNextEl);
  wireMiniDrag();

  p.skipBtn = $("p-skip");
  p.skipLabel = el("span", {}, "Skip segment");
  p.skipBtn.replaceChildren(el("span", { html: icon("next", 16) }), p.skipLabel);
  p.skipBtn.onclick = () => {
    const to = Number(p.skipBtn.dataset.to);
    if (Number.isFinite(to)) seekTo(to + 0.01);
    p.skipBtn.hidden = true;
  };

  p.cueStyle = document.createElement("style");
  document.head.append(p.cueStyle);
  paintCueStyle();
  // Cue size follows the PLAYER height: re-measure on every player
  // resize (watch <-> fullscreen <-> mini), never the viewport.
  if (typeof ResizeObserver !== "undefined" && !p._cueResizeObs) {
    p._cueResizeObs = new ResizeObserver(() => paintCueStyle());
    p._cueResizeObs.observe(root);
  }
  paintAspect();
  root.classList.toggle("ambient-on", p.ambient);

  // Volume / mute persisted (AniFam prefs shape, YouTube key).
  const saved = prefs();
  if (typeof saved.volume === "number") {
    video.volume = Math.max(0, Math.min(1, saved.volume));
    $("p-vol").value = Math.round(video.volume * 100);
  }
  video.muted = !!saved.muted;
  paintMute();
  video.playbackRate = p.speed;

  wireChrome();
  wirePipEvents();
  wireGamepad();
  return p;
}

/* ------------------------------ wiring ------------------------------ */

function wireChrome() {
  const p = P, v = p.video, root = p.root;
  const back = () => sessionBack();
  $("p-back").addEventListener("pointerdown", (e) => { e.stopPropagation(); back(); });
  $("p-back").onclick = back;
  p.loadBackBtn.addEventListener("pointerdown", (e) => { e.stopPropagation(); back(); });
  p.loadBackBtn.onclick = back;
  $("p-play").onclick = () => togglePlay();
  $("p-back10").onclick = () => nudge(-10);
  $("p-fwd10").onclick = () => nudge(10);
  $("p-prev").onclick = () => stepQueue(-1);
  $("p-next").onclick = () => stepQueue(1);
  $("p-dl").onclick = () => p.session?.onDownload?.();
  $("p-full").onclick = () => toggleFullscreen();
  $("p-settings").onclick = () => (p.menuOpen ? closeMenu() : openMenu());
  $("p-subs").onclick = () => toggleCaptions();
  $("p-mute").onclick = () => {
    v.muted = !v.muted;
    paintMute();
    savePrefs({ muted: v.muted });
  };
  $("p-vol").addEventListener("input", (e) => {
    v.volume = e.target.value / 100;
    v.muted = v.volume === 0;
    paintMute();
    savePrefs({ volume: v.volume, muted: v.muted });
  });

  v.addEventListener("play", () => { claimAudio("watch"); if (p.countdown) dismissCountdown(); paintPlay(); wake(); ambientSync(); });
  window.addEventListener(AUDIO_OWNER_EVENT, (e) => {
    if (e.detail?.owner && e.detail.owner !== "watch") pauseSessionAudio();
  });
  v.addEventListener("pause", () => { paintPlay(); wake(true); ambientSync(); });
  v.addEventListener("waiting", () => spinnerArm());
  v.addEventListener("playing", () => { p.hasPlayed = true; p.playbackFailed = false; spinnerHide(); shellSwitching(false); });
  v.addEventListener("canplay", () => { p.hasPlayed = true; spinnerHide(); });
  v.addEventListener("loadedmetadata", () => { $("p-dur").textContent = formatDuration(v.duration); paintMarks(); paintTime(); });
  v.addEventListener("timeupdate", () => { paintTime(); updateSkipPill(); });
  v.addEventListener("progress", () => paintBuffer());
  v.addEventListener("seeked", () => { paintTime(); paintPlay(); });
  v.addEventListener("ratechange", () => { p.speed = v.playbackRate; });
  v.addEventListener("ended", () => onEnded());
  v.addEventListener("volumechange", () => paintMute());

  // AniFam picture click: one click drops every control, the next
  // brings them back; it never pauses (Space / play button only).
  // Double-click still means fullscreen, so a single click waits
  // CLICK_MS to find out. Mini: click is play/pause, double-click
  // restores — AniFam's mini scope, unchanged.
  let clickTimer = null;
  v.addEventListener("click", () => {
    if (p.mini) { togglePlay(); return; }
    clearTimeout(clickTimer);
    clickTimer = setTimeout(() => {
      const action = pictureClickAction({
        mini: p.mini,
        ended: v.ended,
        chromeHidden: root.classList.contains("idle") || root.classList.contains("chrome-hidden"),
      });
      if (action === "replay") replay();
      else if (action === "show-chrome") wake(true);
      else if (action === "hide-chrome") hideChrome();
    }, CLICK_MS);
  });
  v.addEventListener("dblclick", () => {
    clearTimeout(clickTimer);
    if (p.mini) exitMini();
    else toggleFullscreen();
  });
  v.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (p.mini) return;
    if (p.menuOpen) closeMenu();
    const clean = root.classList.toggle("clean");
    if (!clean) wake(true);
  });

  // Seekbar: the invisible range input is the scrub surface (AniFam).
  const track = $("p-track"), seek = $("p-seek"), tip = $("p-tip");
  track.addEventListener("mousemove", (e) => { if (!p.scrubbing) paintTip(e.clientX); }, { passive: true });
  track.addEventListener("mouseleave", () => { tip.classList.remove("on"); stopPreview(); }, { passive: true });
  seek.addEventListener("pointerdown", () => { p.scrubbing = true; track.classList.add("drag"); }, { passive: true });
  seek.addEventListener("input", () => {
    const t = (seek.value / 1000) * (v.duration || 0);
    paintSeek(t);
    paintTipAt(t);
  });
  const endScrub = () => {
    if (!p.scrubbing) return;
    p.scrubbing = false;
    track.classList.remove("drag");
    // Scrubbing after the end means "stay here": the auto-next
    // countdown must not fire over the position just chosen.
    if (p.countdown) cancelAutoNext();
    seekTo((seek.value / 1000) * (v.duration || 0));
    paintPlay();
  };
  seek.addEventListener("change", endScrub);
  seek.addEventListener("pointerup", endScrub);
  seek.addEventListener("pointercancel", endScrub);

  // Menu dismissal: first click outside only closes the sheet.
  root.addEventListener("click", (e) => {
    if (!p.menuOpen) return;
    if ($("p-menu").contains(e.target)) return;
    if (e.target.closest?.("#p-settings, #p-subs")) return;
    e.stopPropagation();
    e.preventDefault();
    closeMenu();
  }, true);
  document.addEventListener("pointerdown", (e) => {
    if (!p.menuOpen || root.hidden || p.mini) return;
    if (root.contains(e.target)) return;
    closeMenu();
  }, true);

  let lastMoveTarget = null;
  root.addEventListener("mousemove", (e) => {
    if (e.target !== lastMoveTarget) {
      lastMoveTarget = e.target;
      p._overChrome = !!e.target.closest?.(".player-top, .player-sub, .player-bottom, #p-menu, #p-skip, .p-next-card");
    }
    wake();
  }, { passive: true });
  root.addEventListener("click", (e) => { if (e.target !== v) wake(); });

  document.addEventListener("keydown", onKey, true);
  document.addEventListener("fullscreenchange", () => {
    paintFullscreen();
    if (!document.fullscreenElement && !root.hidden && p._wasFullscreen && !p._leavingFullscreen) {
      toast("Press Esc again to go back");
    }
    if (!document.fullscreenElement) { p._wasFullscreen = false; p._leavingFullscreen = false; }
  });
  document.addEventListener("visibilitychange", () => ambientSync());
}

function onKey(e) {
  const p = P;
  if (!p || p.root.hidden || !p.session) return;
  if (p.pipOut) {
    if (e.code === "KeyI" && !e.ctrlKey && !e.metaKey && !e.altKey && !isField(e.target)) {
      e.preventDefault();
      window.desktop?.pipRequestReturn?.().catch(() => {});
    }
    return;
  }
  if (!document.getElementById("modal-root").hidden) return;
  if (e.code === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const t = e.target;
    if (t && (t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable ||
      (t.tagName === "INPUT" && t.type !== "range"))) return;
    if (p.menuOpen) { closeMenu(); e.preventDefault(); }
    else if (p.countdown) { cancelAutoNext(); e.preventDefault(); }
    else if (p.mini) { exitMini(); e.preventDefault(); }
    else if (document.fullscreenElement) return; // browser exits fullscreen first
    else { sessionBack(); e.preventDefault(); }
    return;
  }
  if (p.countdown && countdownKeyAction(e.code) &&
      !e.ctrlKey && !e.metaKey && !e.altKey && !p.nextCard.contains(e.target) && !isField(e.target)) {
    e.preventDefault();
    if (countdownKeyAction(e.code) === "advance") advanceAutoNext();
    else replay();
    return;
  }
  if (isField(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
  switch (e.code) {
    case "Space": case "KeyK": e.preventDefault(); togglePlay(); break;
    case "ArrowRight": case "KeyL": e.preventDefault(); nudge(10); break;
    case "ArrowLeft": case "KeyJ": e.preventDefault(); nudge(-10); break;
    case "ArrowUp": e.preventDefault(); volumeBy(0.05); break;
    case "ArrowDown": e.preventDefault(); volumeBy(-0.05); break;
    case "KeyM": p.video.muted = !p.video.muted; paintMute(); savePrefs({ muted: p.video.muted }); break;
    case "KeyC": toggleCaptions(); break;
    case "KeyA": cycleAspect(e.shiftKey ? -1 : 1); break;
    case "Equal": case "NumpadAdd": e.preventDefault(); setSpeed(nextSpeed(p.speed, 1), true); break;
    case "Minus": case "NumpadSubtract": e.preventDefault(); setSpeed(nextSpeed(p.speed, -1), true); break;
    case "KeyN": stepQueue(1); break;
    case "KeyP": stepQueue(-1); break;
    case "KeyF": if (p.mini) exitMini(); else toggleFullscreen(); break;
    case "KeyI": togglePip(); break;
  }
}
function isField(t) {
  // Range inputs (seekbar #p-seek, volume #p-vol) keep focus after
  // a click; they are player controls, not text fields — treating
  // them as fields killed Space/arrows/J/L until clicking away.
  if (t && t.tagName === "INPUT" && t.type === "range") return false;
  return t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable);
}

/* ------------------------------ transport ------------------------------ */

function togglePlay() {
  const v = P.video;
  if (v.ended) { replay(); return; }
  if (v.paused) v.play().catch(() => {});
  else v.pause();
}
/** Replay the finished video from 0, cleanly: the auto-next
 *  countdown is cancelled first (queue current restored), the
 *  engine seeks video AND separate audio together (a bare
 *  video.play() after ended leaves the audio element at the end
 *  fighting the sync loop), chrome wakes, no second stream. */
function replay() {
  const p = P;
  if (!p?.video) return;
  if (p.countdown) cancelAutoNext();
  seekTo(0);
  paintPlay();
  wake(true);
  p.video.play().catch(() => {});
}
function seekTo(t) {
  if (!Number.isFinite(t)) return;
  if (P.engine) P.engine.seekTo(t);
  else { try { P.video.currentTime = t; } catch { /* ignore */ } }
  paintSeek(t);
}
function nudge(delta) {
  const v = P.video;
  if (P.countdown) cancelAutoNext(); // seeking = staying on this video
  seekTo(Math.max(0, Math.min(v.duration || Infinity, (v.currentTime || 0) + delta)));
  paintPlay();
  const flash = delta < 0 ? $("p-flash-l") : $("p-flash-r");
  flash.textContent = delta < 0 ? "-10s" : "+10s";
  flash.classList.remove("go");
  void flash.offsetWidth;
  flash.classList.add("go");
}
function volumeBy(delta) {
  const v = P.video;
  v.volume = Math.max(0, Math.min(1, v.volume + delta));
  v.muted = v.volume === 0;
  $("p-vol").value = Math.round(v.volume * 100);
  paintMute();
  savePrefs({ volume: v.volume, muted: v.muted });
  toast(`Volume ${Math.round(v.volume * 100)}%`, 1200);
}
function setSpeed(rate, announce) {
  P.speed = rate;
  if (P.engine) P.engine.setSpeed(rate);
  P.video.playbackRate = rate;
  savePrefs({ speed: rate });
  if (announce) toast(`Speed ${rate}x`, 1200);
  if (P.menuOpen) paintMenu();
}
function toggleFullscreen() {
  const p = P;
  if (document.fullscreenElement) {
    p._leavingFullscreen = true;
    document.exitFullscreen().catch(() => {});
  } else {
    p._wasFullscreen = true;
    p.root.requestFullscreen?.().catch(() => {});
  }
}
function paintFullscreen() {
  $("p-full").innerHTML = icon(document.fullscreenElement ? "exitFullscreen" : "fullscreen", 18);
}
function paintPlay() {
  const paused = P.video.paused || P.video.ended;
  $("p-play").innerHTML = icon(paused ? "play" : "pause", 17);
  P.miniPlayBtn.innerHTML = icon(paused ? "play" : "pause", 17);
  P.root.classList.toggle("playing", !paused);
  // Ended overlay follows the element, not a flag: play, replay and
  // seek-away all clear `ended`, so the button can never stick.
  P.root.classList.toggle("ended", !!P.video.ended);
  if (P.replayBtn) P.replayBtn.hidden = !P.video.ended || P.mini;
}
function paintMute() {
  const v = P.video;
  $("p-mute").innerHTML = icon(v.muted || v.volume === 0 ? "volumeOff" : "volume", 18);
  if (document.activeElement !== $("p-vol")) $("p-vol").value = Math.round((v.muted ? 0 : v.volume) * 100);
}
function toast(msg, ms = 3200) {
  const t = $("p-toast");
  if (!String(msg).startsWith("Aspect ")) t.classList.remove("aspect");
  t.textContent = msg;
  t.classList.add("on");
  clearTimeout(P._toastTimer);
  P._toastTimer = setTimeout(() => t.classList.remove("on"), ms);
}
function wake(hold) {
  const p = P;
  p.root.classList.remove("idle", "chrome-hidden");
  p._lastWake = performance.now();
  if (p.mini || hold || p._overChrome || p.video.paused) {
    clearTimeout(p._idle);
    p._idle = null;
    return;
  }
  if (p._idle) return;
  const tick = () => {
    const remain = IDLE_MS - (performance.now() - p._lastWake);
    if (remain > 0) { p._idle = setTimeout(tick, remain); return; }
    p._idle = null;
    if (!p.video.paused && !p.menuOpen && !p._overChrome && !p.mini) p.root.classList.add("idle");
  };
  p._idle = setTimeout(tick, IDLE_MS);
}
/* AniFam _hideChrome: clear the idle timer and drop the chrome now.
   chrome-hidden rides along so a click-hide takes ALL chrome (top
   row, back chip, seekbar, buttons) — the idle timer alone keeps
   the back chip as the way out. Any wake (mouse move, click, pause)
   removes both classes. */
function hideChrome() {
  const p = P;
  clearTimeout(p._idle);
  p._idle = null;
  p.root.classList.add("idle", "chrome-hidden");
}
function shellSwitching(on) { P.shell.classList.toggle("switching", !!on); }

/* ------------------------------ seekbar paint ------------------------------ */

function paintSeek(t) {
  const v = P.video, d = v.duration || 0;
  const frac = d > 0 ? Math.max(0, Math.min(1, t / d)) : 0;
  $("p-fill").style.width = `${frac * 100}%`;
  $("p-thumb").style.left = `${frac * 100}%`;
  if (!P.scrubbing) $("p-seek").value = Math.round(frac * 1000);
  $("p-cur").textContent = formatDuration(t);
}
function paintTime() {
  if (!P.scrubbing) paintSeek(P.video.currentTime || 0);
  paintBuffer();
}
function paintBuffer() {
  const v = P.video, d = v.duration || 0;
  let end = 0;
  try {
    for (let i = 0; i < v.buffered.length; i++) {
      if (v.buffered.start(i) <= (v.currentTime || 0) + 0.5) end = Math.max(end, v.buffered.end(i));
    }
  } catch { /* ignore */ }
  $("p-buffer").style.width = d > 0 ? `${Math.min(100, (end / d) * 100)}%` : "0%";
}
function paintMarks() {
  const d = P.video.duration;
  const segs = P.session?.sponsorSegments || [];
  $("p-marks").replaceChildren(...(Number.isFinite(d) && d > 0
    ? segs.map((seg) => el("span", {
        class: "p-mark",
        title: seg.category,
        style: `left:${Math.max(0, Math.min(1, seg.start / d)) * 100}%;width:${Math.max(0.4, (Math.min(1, seg.end / d) - Math.max(0, seg.start / d)) * 100)}%`,
      }))
    : []));
}
function paintTip(clientX) {
  const track = $("p-track"), rect = track.getBoundingClientRect();
  const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  paintTipAt(frac * (P.video.duration || 0), frac);
}
function paintTipAt(t, frac) {
  const tip = $("p-tip"), track = $("p-track");
  const d = P.video.duration || 0;
  const f = frac != null ? frac : d > 0 ? t / d : 0;
  tip.querySelector(".seek-tip-time").textContent = formatDuration(t);
  const w = track.clientWidth || 1;
  tip.style.left = `${Math.max(40, Math.min(w - 40, f * w))}px`;
  tip.classList.add("on");
  // Clone-frame preview (no YouTube storyboard in the backend): a
  // second muted element on the same video stream, seeked throttled.
  // Any failure leaves the time-only pill.
  if (P.seekPreview && !P.mini && P.session) previewFrame(t);
}
function previewFrame(t) {
  const now = performance.now();
  if (now - P._previewAt < 160) return;
  P._previewAt = now;
  const frame = $("p-tip").querySelector(".seek-tip-frame");
  const src = P.video.currentSrc || P.video.src;
  if (!src || src.startsWith("blob:")) { frame.hidden = true; return; } // HLS blob: time only
  if (!P._previewVideo) {
    P._previewVideo = $("p-tip").querySelector(".seek-tip-video");
    P._previewVideo.addEventListener("error", () => { frame.hidden = true; });
    P._previewVideo.addEventListener("seeked", () => { frame.hidden = false; });
  }
  const pv = P._previewVideo;
  if (pv.getAttribute("src") !== src) { pv.src = src; pv.load(); }
  try { pv.currentTime = t; } catch { frame.hidden = true; }
}
function stopPreview() {
  const frame = $("p-tip")?.querySelector(".seek-tip-frame");
  if (frame) frame.hidden = true;
}

/* ------------------------------ aspect ------------------------------ */

function paintAspect() {
  const a = ASPECTS.find((x) => x[0] === P.aspect) || ASPECTS[0];
  P.root.dataset.aspect = a[0];
  if (a[2]) P.root.style.setProperty("--ar", String(a[2]));
  else P.root.style.removeProperty("--ar");
  if (P.aspectBtn) {
    P.aspectBtn.title = `Aspect ratio: ${a[1]} (A)`;
    P.aspectBtn.setAttribute("aria-label", `Aspect ratio ${a[1]}`);
  }
}
function cycleAspect(dir) {
  P.aspect = nextAspect(P.aspect, dir);
  savePrefs({ aspect: P.aspect });
  paintAspect();
  $("p-toast").classList.add("aspect");
  toast(`Aspect ${aspectLabel(P.aspect)}`, 1400);
}

/* ------------------------------ loading stage / spinner ------------------------------ */

function spinnerArm() {
  if (P.spinner.classList.contains("on") || P._spinnerTimer) return;
  P._spinnerTimer = setTimeout(() => {
    P._spinnerTimer = null;
    P.spinner.classList.add("on");
    if (!P.hasPlayed) loadStageShow("Buffering…");
  }, 400);
}
function spinnerShow() {
  clearTimeout(P._spinnerTimer);
  P._spinnerTimer = null;
  P.spinner.classList.add("on");
}
function spinnerHide() {
  clearTimeout(P._spinnerTimer);
  P._spinnerTimer = null;
  P.spinner.classList.remove("on");
  loadStageHide();
}
function loadStageShow(stage) {
  // One loading stage only: the watch shell already paints
  // poster + spinner, so initial/buffering shows just the
  // centred spinner over that poster. The title card is only
  // for recovery/error messages — showing it on every open was
  // the second "LOADING VIDEO" stage in the v1.3.1 video.
  if (!stage || /^(Loading video|Buffering)/.test(stage)) {
    P.loadEl.hidden = true;
    P.root.classList.remove("loading-stage");
    if (P.spinner.parentElement === P.loadStatus) {
      if (P._spinnerHome) P._spinnerHome.before(P.spinner);
      else P.shell.append(P.spinner);
    }
    return;
  }
  playbackErrorHide();
  const s = P.session;
  if (stage) P.loadStage.textContent = stage;
  P.loadTitle.textContent = s?.details?.title || "";
  P.loadEp.textContent = s?.details?.channelName || "";
  const thumb = s?.thumb || "";
  P.loadPoster.style.backgroundImage = thumb ? `url("${thumb.replace(/"/g, "%22")}")` : "";
  const initial = (s?.details?.title || "").trim().match(/[\p{L}\p{N}]/u)?.[0];
  P.loadArtInitial.textContent = initial ? initial.toUpperCase() : "Y";
  if (thumb && P.loadArtImg.getAttribute("src") !== thumb) {
    P.loadArt.classList.remove("has-art");
    P.loadArtImg.src = thumb;
    if (P.loadArtImg.complete && P.loadArtImg.naturalWidth) P.loadArt.classList.add("has-art");
  }
  if (P.spinner.parentElement !== P.loadStatus) P.loadStatus.prepend(P.spinner);
  P.loadEl.hidden = false;
  P.root.classList.add("loading-stage");
}
/** Playback failed for good (auto re-resolve exhausted): keep the
 *  loading stage up with the reason and a Retry that re-resolves
 *  fresh streams, instead of a black player and a toast. */
function playbackErrorShow(message, retry) {
  loadStageShow(message || "Playback failed");
  P.spinner.classList.remove("on");
  let btn = P.loadStatus.querySelector(".p-load-retry");
  if (!btn) {
    btn = el("button", { class: "btn primary p-load-retry", type: "button" }, "Retry");
    P.loadStatus.append(btn);
  }
  btn.hidden = false;
  btn.onclick = () => { btn.hidden = true; retry?.(); };
}
function playbackErrorHide() {
  const btn = P.loadStatus?.querySelector(".p-load-retry");
  if (btn) btn.hidden = true;
}
function loadStageHide() {
  P.loadEl.hidden = true;
  P.root.classList.remove("loading-stage");
  if (P.spinner.parentElement === P.loadStatus) {
    if (P._spinnerHome) P._spinnerHome.before(P.spinner);
    else P.shell.append(P.spinner);
  }
}

/* ------------------------------ SponsorBlock pill ------------------------------ */

function updateSkipPill() {
  const segs = P.session?.sponsorSegments || [];
  const t = P.video.currentTime || 0;
  const seg = segs.find((s) => t >= s.start && t < s.end);
  // Auto-skip is the engine's job; the pill is the manual way through
  // a segment whose category is muted or SponsorBlock is off.
  const manual = seg && (!state.sponsorBlock || !segmentEnabled(seg, P.mutedCats));
  if (!manual) { P.skipBtn.hidden = true; return; }
  P.skipLabel.textContent = `Skip ${seg.category}`;
  P.skipBtn.dataset.to = String(seg.end);
  P.skipBtn.hidden = false;
}

/* ------------------------------ captions ------------------------------ */

function paintCueStyle() {
  const h = P.root?.clientHeight || P.video?.clientHeight || 0;
  P.cueStyle.textContent = cueStyleCss(P.subStyle, h);
}
function paintCc() {
  const has = !!P.session?.subtitles?.length;
  const on = has && P.captionsOn && P.captionIndex >= 0;
  $("p-subs").innerHTML = CC_SVG(on);
  $("p-subs").classList.toggle("on", on);
  $("p-subs").classList.toggle("unavailable", !has);
  $("p-subs").setAttribute("aria-pressed", String(on));
  $("p-subs").setAttribute("aria-disabled", String(!has));
  $("p-subs").title = has ? "Subtitles (C)" : "No subtitles for this video";
}
async function applyCaptions() {
  paintCc(); // CC button syncs with the toggle at once, not after fetch
  const subs = P.session?.subtitles || [];
  const gen = (P._captionGen = (P._captionGen || 0) + 1);
  if (!P.captionsOn || P.captionIndex < 0 || !subs[P.captionIndex]) {
    if (P.captionTrack?.track) P.captionTrack.track.mode = "disabled";
    P._captionKey = null;
    paintCc();
    return;
  }
  const sub = subs[P.captionIndex];
  // Re-applying the same track must be a no-op: Chromium appends
  // cues when a <track> src changes, and removing the element does
  // not remove its TextTrack — either route duplicates cues on
  // screen (seen in the live-use harness). Only a real change
  // (video / language / position) builds a fresh element, with the
  // old track disabled first.
  const key = `${P.session.videoId}|${P.captionIndex}|${P.subPos}`;
  if (P._captionKey === key && P.captionTrack) {
    if (P.captionTrack.track) P.captionTrack.track.mode = "showing";
    paintCc();
    return;
  }
  let src = sub.url;
  try {
    const resp = await fetch(sub.url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    if (!/WEBVTT/.test(text.slice(0, 200))) throw new Error("not WebVTT");
    src = URL.createObjectURL(new Blob([liftCues(text, P.subPos)], { type: "text/vtt" }));
  } catch {
    // Direct track load as the fallback; if the caption host sends no
    // CORS headers the track simply never loads and we say so.
    src = sub.url;
  }
  if (gen !== P._captionGen) return; // superseded while fetching
  if (P.captionTrack?.track) P.captionTrack.track.mode = "disabled";
  P.captionTrack?.remove();
  const track = document.createElement("track");
  track.kind = "subtitles";
  track.label = sub.name || sub.languageCode || "Subtitles";
  track.srclang = sub.languageCode || "en";
  track.dataset.ytCc = "1";
  track.addEventListener("error", () => {
    toast("Subtitles could not be loaded for this video", 3600);
    if (P.captionTrack === track) {
      P.captionsOn = false;
      P._captionKey = null;
      savePrefs({ captionsOn: false });
      paintCc();
      if (P.menuOpen) paintMenu();
    }
  });
  track.src = src;
  P.video.append(track);
  P.captionTrack = track;
  P._captionKey = key;
  if (track.track) track.track.mode = "showing";
  paintCc();
}
function pickCaptionIndex(subs) {
  if (!subs?.length) return -1;
  // Remembered language, but never an auto-translated variant of it
  // when the original track exists.
  const byLang = subs.findIndex(
    (s) => s.languageCode === P.captionLang && s.kind !== "asr-translated");
  if (byLang >= 0) return byLang;
  const def = subs.findIndex((s) => s.isDefault);
  if (def >= 0) return def;
  // Manual first, then auto-generated (ASR-only is the common
  // case), translations only when nothing else exists.
  const manual = subs.findIndex((s) => !s.isAutoGenerated && s.kind !== "asr");
  if (manual >= 0) return manual;
  const asr = subs.findIndex((s) => s.kind === "asr");
  return asr >= 0 ? asr : 0;
}
function toggleCaptions() {
  const subs = P.session?.subtitles || [];
  if (!subs.length) { toast("No subtitles for this video", 2400); return; }
  P.captionsOn = !P.captionsOn;
  if (P.captionsOn && P.captionIndex < 0) P.captionIndex = pickCaptionIndex(subs);
  savePrefs({ captionsOn: P.captionsOn });
  applyCaptions();
  toast(P.captionsOn ? `Subtitles on (${subs[P.captionIndex]?.name || subs[P.captionIndex]?.languageCode || ""})` : "Subtitles off", 1800);
  if (P.menuOpen) paintMenu();
}
function selectCaption(index) {
  const subs = P.session?.subtitles || [];
  if (index >= 0 && !subs[index]) {
    // No such track (e.g. this video has no subtitles): say so,
    // never flip into a fake "on" state.
    toast("No subtitles for this video", 2400);
    paintCc();
    return;
  }
  P.captionIndex = index;
  P.captionsOn = index >= 0;
  if (index >= 0) P.captionLang = P.session.subtitles[index]?.languageCode || "";
  savePrefs({ captionsOn: P.captionsOn, captionLang: P.captionLang });
  applyCaptions();
}

/* ------------------------------ ambient ------------------------------ */

function ambientSync() {
  const run = P.ambient && P.session && !P.mini && !P.pipOut && !document.hidden && !P.video.paused;
  if (run && !P._ambientTimer) {
    sampleAmbient();
    P._ambientTimer = setInterval(sampleAmbient, 1000);
  } else if (!run && P._ambientTimer) {
    clearInterval(P._ambientTimer);
    P._ambientTimer = null;
  }
}
function sampleAmbient() {
  try {
    if (!P._ambientCanvas) {
      P._ambientCanvas = document.createElement("canvas");
      P._ambientCanvas.width = 16;
      P._ambientCanvas.height = 9;
    }
    const ctx = P._ambientCanvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(P.video, 0, 0, 16, 9);
    const data = ctx.getImageData(0, 0, 16, 9).data; // throws when tainted
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < data.length; i += 16) { r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    const target = [r / n, g / n, b / n];
    P._ambientRgb = P._ambientRgb ? P._ambientRgb.map((x, i) => x + (target[i] - x) * 0.4) : target;
    const [pr, pg, pb] = P._ambientRgb.map((x) => Math.round(x));
    P.ambientEl.style.setProperty("--ambient-rgb", `${pr} ${pg} ${pb}`);
  } catch {
    // Cross-origin stream taints the canvas: fall back to the
    // thumbnail's average through the Rust palette sampler.
    if (P._ambientTainted) return;
    P._ambientTainted = true;
    const thumb = P.session?.thumb;
    if (thumb && window.desktop?.posterPalette) {
      window.desktop.posterPalette(thumb).then((pal) => {
        const c = pal?.dominant || pal?.[0];
        if (c) P.ambientEl.style.setProperty("--ambient-rgb", `${c.r} ${c.g} ${c.b}`);
      }).catch(() => {});
    }
  }
}

/* ------------------------------ settings sheet ------------------------------ */

function openMenu() {
  P.menuOpen = true;
  $("p-menu").hidden = false;
  P.root.classList.remove("idle", "chrome-hidden");
  paintMenu();
}
function closeMenu() {
  P.menuOpen = false;
  P.openSelect = null;
  const menu = $("p-menu");
  menu.hidden = true;
  menu.replaceChildren();
  wake();
}
function group(key, label, ...body) {
  return el("div", { class: "pm-group", "data-group": key },
    label ? el("div", { class: "pm-label" }, label) : null, ...body);
}
function chip(label, active, onclick, disabled) {
  return el("button", { class: "pm-chip" + (active ? " on" : ""), type: "button", disabled: !!disabled, onclick }, label);
}
function field(label, chips) {
  return el("div", { class: "pm-field" },
    el("span", { class: "pm-field-label" }, label),
    el("div", { class: "pm-chips" }, chips));
}
function selectField(label, key, options, currentLabel = null) {
  const open = P.openSelect === key;
  const current = options.find((o) => o.active) || options[0];
  const menu = el("div", { class: "pm-list pm-lang-menu pm-select-menu", role: "listbox", hidden: !open },
    options.map((o) => el("button", {
      class: "pm-row" + (o.active ? " on" : ""), type: "button", role: "option",
      "aria-selected": String(!!o.active),
      onclick: () => { P.openSelect = null; o.onclick(); if (P.menuOpen) paintMenu(); },
    }, el("span", { class: "pm-row-name" }, o.label),
       el("span", { class: "pm-row-check", html: icon("check", 14) }))));
  return el("div", { class: "pm-field pm-select-field" },
    el("span", { class: "pm-field-label" }, label),
    el("div", { class: "pm-select" },
      el("button", {
        class: "pm-lang-btn" + (open ? " on" : ""), type: "button",
        "aria-haspopup": "listbox", "aria-expanded": String(open), title: label,
        onclick: () => { P.openSelect = open ? null : key; paintMenu(); },
      }, el("span", { class: "pm-lang-name" }, currentLabel ?? current?.label ?? ""),
         el("span", { class: "pm-lang-chev", html: icon("chevronDown", 14) })),
      menu));
}
function placeOpenSelect() {
  if (!P.openSelect) return;
  requestAnimationFrame(() => {
    const menu = $("p-menu").querySelector(".pm-select-menu:not([hidden]), .pm-lang-menu:not([hidden])");
    if (!menu || !P.menuOpen) return;
    const sheet = $("p-menu").getBoundingClientRect();
    const box = menu.parentElement.getBoundingClientRect();
    const list = menu.getBoundingClientRect();
    if (list.height > sheet.bottom - box.bottom && box.top - sheet.top > sheet.bottom - box.bottom) {
      menu.classList.add("pm-select-up");
    }
  });
}
function paintMenu() {
  const s = P.session;
  if (!s) return;
  const speedField = selectField("Speed", "speed",
    SPEEDS.map((sp) => ({ label: `${sp}x`, active: P.speed === sp, onclick: () => setSpeed(sp) })));
  const qOpts = qualityOptions(s.streams);
  // The label follows the stream actually playing (engine height),
  // never the cap pick: Auto starts under the cap and may downshift,
  // and showing the cap there was the "720p" that looked like 480p.
  // No engine height yet (attaching / HLS ABR) reads "Auto".
  const currentHeight = P.engine?.height || 0;
  const truthLine = P.engine?.truthLine ? P.engine.truthLine() : "";
  const qualityField = qOpts.length
    ? selectField("Quality", "quality", qOpts.map((o) => ({
        label: o.label,
        active: o.value === currentHeight,
        onclick: async () => {
          toast(`Quality ${o.label}`, 1600);
          await P.engine?.setQuality(o.value);
          paintMenu();
        },
      })), currentHeight ? null : "Auto")
    : null;
  const qualityNote = truthLine
    ? el("div", { class: "pm-empty pm-quality-note" }, truthLine)
    : null;

  const subs = s.subtitles || [];
  const subsOn = P.captionsOn && P.captionIndex >= 0;
  let langSelect = null;
  if (subsOn && subs.length) {
    const menu = el("div", { class: "pm-list pm-lang-menu", role: "listbox", hidden: P.openSelect !== "lang" },
      subs.map((t, i) => el("button", {
        class: "pm-row" + (P.captionIndex === i ? " on" : ""), type: "button", role: "option",
        "aria-selected": String(P.captionIndex === i),
        onclick: () => { P.openSelect = null; selectCaption(i); paintMenu(); },
      }, el("span", { class: "pm-row-name" }, t.name || t.languageCode || `Track ${i + 1}`),
         el("span", { class: "pm-row-check", html: icon("check", 14) }))));
    langSelect = el("div", { class: "pm-lang pm-select" },
      el("button", {
        class: "pm-lang-btn" + (P.openSelect === "lang" ? " on" : ""), type: "button",
        "aria-haspopup": "listbox", "aria-expanded": String(P.openSelect === "lang"), title: "Subtitle language",
        onclick: () => { P.openSelect = P.openSelect === "lang" ? null : "lang"; paintMenu(); },
      }, el("span", { class: "pm-lang-name" }, subs[P.captionIndex]?.name || subs[P.captionIndex]?.languageCode || ""),
         el("span", { class: "pm-lang-chev", html: icon("chevronDown", 14) })),
      menu);
  }
  const subsRow = el("div", {
      class: "pm-field pm-subs-row" + (subs.length ? "" : " pm-subs-unavailable"),
      "data-group": "subs",
      title: subs.length ? null : "No subtitles for this video",
      "aria-disabled": subs.length ? null : "true",
    },
    el("span", { class: "pm-field-label" }, "Subtitles"),
    el("div", { class: "pm-chips pm-subs-toggle" },
      chip("Off", !subsOn, () => { selectCaption(-1); paintMenu(); }, !subs.length),
      chip("On", subsOn, () => { selectCaption(pickCaptionIndex(subs)); paintMenu(); }, !subs.length)),
    langSelect);
  const subsNote = !subs.length ? el("div", { class: "pm-empty pm-subs-note" }, "No subtitles for this video") : null;

  const cats = sponsorCategories(s.sponsorSegments);
  const sbRow = el("div", { class: "pm-field pm-subs-row", "data-group": "sponsorblock" },
    el("span", { class: "pm-field-label" }, "SponsorBlock"),
    el("div", { class: "pm-chips pm-subs-toggle" },
      chip("Off", !state.sponsorBlock, () => setSponsor(false)),
      chip("On", !!state.sponsorBlock, () => setSponsor(true))));
  // Skip box: collapsed like Keyboard shortcuts, expands to one
  // Off/On row per category. The old single chip row overflowed
  // the sheet (music_offtopic cut off at the edge).
  const skipOnCount = SKIP_CATEGORIES.filter(([c]) => !P.mutedCats.includes(c)).length;
  const sbCats = state.sponsorBlock
    ? el("div", { class: "pm-skip" },
        el("button", {
          class: "pm-more" + (P.skipOpen ? " on" : ""), type: "button",
          "aria-expanded": String(P.skipOpen),
          onclick: () => { P.skipOpen = !P.skipOpen; paintMenu(); },
        }, el("span", {}, "Skip"),
           el("span", { class: "pm-skip-count" }, `${skipOnCount} of ${SKIP_CATEGORIES.length} on`),
           el("span", { class: "pm-more-ico", html: icon("chevronDown", 16) })),
        P.skipOpen
          ? el("div", { class: "pm-skip-body" },
              SKIP_CATEGORIES.map(([c, label]) => {
                const on = !P.mutedCats.includes(c);
                const set = (want) => {
                  P.mutedCats = want
                    ? P.mutedCats.filter((x) => x !== c)
                    : [...new Set([...P.mutedCats, c])];
                  savePrefs({ sbMuted: P.mutedCats });
                  paintMenu();
                };
                return el("div", { class: "pm-field pm-skip-row", "data-skip-cat": c },
                  el("span", { class: "pm-field-label" }, label),
                  el("div", { class: "pm-chips pm-subs-toggle" },
                    chip("Off", !on, () => set(false)),
                    chip("On", on, () => set(true))));
              }))
          : null)
    : null;
  const sbNote = state.sponsorBlock && !cats.length
    ? el("div", { class: "pm-empty pm-subs-note" }, "No sponsor segments on this video") : null;

  const ambientRow = el("div", { class: "pm-ambient-row" },
    el("div", { class: "pm-field" },
      el("span", { class: "pm-field-label" }, "Ambient glow"),
      el("div", { class: "pm-chips" },
        chip("Off", !P.ambient, () => setAmbient(false)),
        chip("On", P.ambient, () => setAmbient(true)))));
  const previewRow = el("div", { class: "pm-ambient-row" },
    el("div", { class: "pm-field" },
      el("span", { class: "pm-field-label" }, "Thumbnail preview"),
      el("div", { class: "pm-chips" },
        chip("Off", !P.seekPreview, () => { P.seekPreview = false; savePrefs({ seekPreview: false }); stopPreview(); paintMenu(); }),
        chip("On", P.seekPreview, () => { P.seekPreview = true; savePrefs({ seekPreview: true }); paintMenu(); }))));

  const groups = [
    group("play", null, speedField, qualityField, qualityNote, subsRow, subsNote, sbRow, sbCats, sbNote, ambientRow, previewRow),
    subsOn && subs.length ? subStyleGroup() : null,
    group("keys", null, keysToggle(), P.keysOpen ? keysGuide() : null),
  ].filter(Boolean);

  $("p-menu").replaceChildren(
    el("div", { class: "pm-head" },
      el("span", {}, "Playback settings"),
      el("button", { class: "pm-close", type: "button", title: "Close (Esc)", "aria-label": "Close settings", html: icon("close", 16), onclick: () => closeMenu() })),
    ...groups);
  placeOpenSelect();
}
function setSponsor(on) {
  setSponsorBlock(on);
  P.engine?.setSponsorBlock(on, P.session?.sponsorSegments);
  P.session?.onSponsorChange?.(on);
  paintMenu();
}
function setAmbient(on) {
  P.ambient = on;
  savePrefs({ ambient: on });
  P.root.classList.toggle("ambient-on", on);
  ambientSync();
  paintMenu();
}
function subStyleGroup() {
  const styleField = (label, options, key) => {
    const chips = options.map(([value, text, extra]) => {
      const on = P.subStyle[key] === value;
      if (key === "color") {
        return el("button", {
          class: "pm-chip pm-swatch" + (on ? " on" : ""), type: "button", title: text, "aria-label": text,
          onclick: () => styleSub({ [key]: value }),
        }, el("span", { class: "pm-dot", style: `background:${extra}` }));
      }
      return chip(text, on, () => styleSub({ [key]: value }));
    });
    const row = field(label, chips);
    if (key === "color") row.lastChild.classList.add("pm-chips-swatch");
    return row;
  };
  const posRow = field("Position", [
    chip("↑", false, () => setSubPos(P.subPos - 4)),
    el("span", { class: "pm-chip pm-pos-value", "aria-live": "polite" }, `${P.subPos}%`),
    chip("↓", false, () => setSubPos(P.subPos + 4)),
    chip("Reset", P.subPos === 84, () => setSubPos(84)),
  ]);
  const toggle = el("button", {
    class: "pm-more" + (P.subStyleOpen ? " on" : ""), type: "button", "aria-expanded": String(P.subStyleOpen),
    onclick: () => { P.subStyleOpen = !P.subStyleOpen; paintMenu(); },
  }, el("span", {}, "Subtitle style"),
     el("span", { class: "pm-more-ico", html: icon("chevronDown", 16) }));
  return group("substyle", null, toggle,
    P.subStyleOpen
      ? el("div", { class: "pm-substyle-body" },
          styleField("Size", SUB_SIZES, "size"),
          styleField("Colour", SUB_COLORS, "color"),
          styleField("Outline", SUB_EDGES, "edge"),
          styleField("Backdrop", SUB_BGS, "bg"),
          posRow)
      : null);
}
function styleSub(patch) {
  P.subStyle = { ...P.subStyle, ...patch };
  savePrefs({ subStyle: P.subStyle });
  paintCueStyle();
  paintMenu();
}
function setSubPos(pos) {
  P.subPos = Math.max(8, Math.min(92, Math.round(pos)));
  savePrefs({ subPos: P.subPos });
  applyCaptions(); // cue line is baked into the lifted VTT
  paintMenu();
}
function keysToggle() {
  return el("button", {
    class: "pm-more" + (P.keysOpen ? " on" : ""), type: "button", "aria-expanded": String(P.keysOpen),
    onclick: () => { P.keysOpen = !P.keysOpen; paintMenu(); },
  }, el("span", {}, "Keyboard shortcuts"),
     el("span", { class: "pm-more-ico", html: icon("chevronDown", 16) }));
}
function keysGuide() {
  const rows = [
    ["Space / K", "Play · pause"], ["← → / J L", "Back · forward 10s"],
    ["↑ ↓", "Volume"], ["M", "Mute"], ["A / Shift+A", "Aspect ratio"],
    ["+ −", "Speed up · down"], ["C", "Subtitles"], ["G / H", "Subtitle delay earlier · later"],
    ["N / P", "Next · previous video"],
    ["F", "Fullscreen"], ["F11", "Window fullscreen"], ["I", "Picture-in-picture"],
    ["Esc", "Close menu · back"],
  ];
  return el("div", { class: "pm-keys" },
    rows.flatMap(([k, t]) => [el("kbd", {}, k), el("span", {}, t)]));
}

/* ------------------------------ queue / auto-next ------------------------------ */

function stepQueue(dir) {
  const s = P.session;
  if (!s) return;
  // Canonical queue (yt-state) wins when it holds the current
  // video: repeat/shuffle live there. Otherwise the session queue
  // (playlist / related) steps as before.
  const q = youtubeQueue.getState();
  if (q.items.some((i) => i.id === s.videoId)) {
    youtubeQueue.setCurrent(s.videoId);
    const queued = dir > 0 ? youtubeQueue.next() : youtubeQueue.previous();
    if (queued && queued.id !== s.videoId) {
      dismissCountdown();
      s.onNavigate?.(queued.id, s);
      return;
    }
    if (queued && queued.id === s.videoId && dir > 0) {
      replay(); // repeat one
      return;
    }
  }
  const next = queueStep(s.queue, s.videoId, dir);
  if (!next) { toast(dir > 0 ? "No next video" : "No previous video", 1800); return; }
  dismissCountdown();
  s.onNavigate?.(next.id, s);
}
function onEnded() {
  const s = P.session;
  if (!s) return;
  s.onEnded?.();
  paintPlay();
  wake(true);
  const q = youtubeQueue.getState();
  if (q.items.some((i) => i.id === s.videoId)) {
    youtubeQueue.setCurrent(s.videoId);
    // Repeat-one / shuffle have no honest peek: consult next()
    // itself (it advances current; cancelling the countdown
    // restores the session video as current, see cancelAutoNext).
    const queued =
      q.repeat === "one" || q.shuffle
        ? youtubeQueue.next()
        : youtubeQueue.peekNext();
    if (queued) {
      if (queued.id === s.videoId) {
        replay(); // repeat one
      } else if (s.autoplayNext !== false) {
        showAutoNext(queued);
      }
      return;
    }
  }
  const next = queueStep(s.queue, s.videoId, 1);
  if (next && s.autoplayNext !== false) showAutoNext(next);
}
function showAutoNext(next) {
  dismissCountdown();
  closeMenu();
  P.nextTitleEl.textContent = next.title || "Next video";
  const st = { next, endsAt: Date.now() + 5000, left: 5, timer: null };
  P.countdown = st;
  P.nextCard.hidden = false;
  P.root.classList.add("countdown");
  P.nextCountEl.textContent = "Next video in 5";
  P.nextBarEl.classList.remove("run");
  void P.nextBarEl.offsetWidth;
  P.nextBarEl.classList.add("run");
  wake(true);
  st.timer = setInterval(() => {
    if (P.countdown !== st) return;
    const left = Math.ceil((st.endsAt - Date.now()) / 1000);
    if (left <= 0) { advanceAutoNext(); return; }
    if (left !== st.left) {
      st.left = left;
      P.nextCountEl.textContent = `Next video in ${left}`;
    }
  }, 200);
}
function cancelAutoNext() {
  if (!P.countdown) return;
  dismissCountdown();
  // Ended consulted youtubeQueue.next() (repeat/shuffle), which
  // already advanced current: put it back on the playing video.
  const s = P.session;
  if (s && youtubeQueue.getState().items.some((i) => i.id === s.videoId)) {
    youtubeQueue.setCurrent(s.videoId);
  }
  wake(true);
}
function advanceAutoNext() {
  const st = P.countdown;
  if (!st) return;
  dismissCountdown();
  if (youtubeQueue.getState().items.some((i) => i.id === st.next.id)) {
    youtubeQueue.setCurrent(st.next.id);
  }
  P.session?.onNavigate?.(st.next.id, P.session);
}
function dismissCountdown() {
  if (!P?.countdown) return;
  clearInterval(P.countdown.timer);
  P.countdown = null;
  P.nextCard.hidden = true;
  P.nextBarEl.classList.remove("run");
  P.root.classList.remove("countdown");
}

/* ------------------------------ mini ------------------------------ */

export function enterMini() {
  const p = build();
  if (!p.session || p.mini || p.pipOut) return;
  if (document.fullscreenElement) {
    p._leavingFullscreen = true;
    document.exitFullscreen().catch(() => {});
  }
  closeMenu();
  stopPreview();
  p.mini = true;
  if (p.session) p.session.startAt = p.video.currentTime || p.session.startAt || 0;
  p.root.classList.remove("idle", "chrome-hidden", "clean", "watch-page");
  p.root.classList.add("mini");
  document.body.append(p.root);
  p.root.hidden = false;
  p.miniBar.hidden = false;
  p.miniTitleEl.textContent = p.session.details?.title || "";
  applyMiniPos();
  paintPlay();
  ambientSync();
  p.session.onMiniChange?.(true);
}
export function exitMini() {
  const p = build();
  if (p.pipOut) {
    window.desktop?.pipRequestReturn?.().catch(() => {});
    return;
  }
  if (!p.mini) return;
  // Expanding restores the watch page at the mini position. The
  // position rides along explicitly: re-slotting alone lost it
  // whenever the engine had to re-attach (expired stream, paused
  // mini) and the fresh session started at 0:00 (v1.3.1 video).
  const startAt = p.video.currentTime || p.session?.startAt || 0;
  if (p.session) p.session.startAt = startAt;
  p.session?.onExpand?.(p.session.videoId, {
    startAt,
    resumePlay: !p.video.paused,
  });
}
function leaveMiniToSlot(slot) {
  const p = P;
  p.mini = false;
  p.miniUpNextEl.hidden = true;
  p.root.classList.remove("mini");
  p.miniBar.hidden = true;
  clearMiniPos();
  slot.append(p.root);
  p.root.classList.add("watch-page");
  p.root.hidden = false;
  wake();
  ambientSync();
}
function wireMiniDrag() {
  const p = P;
  let drag = null;
  p.miniBar.addEventListener("pointerdown", (e) => {
    if (!p.mini || e.button !== 0 || e.target.closest("button")) return;
    const rect = p.shell.getBoundingClientRect();
    drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top, moved: false };
    try { p.miniBar.setPointerCapture?.(e.pointerId); } catch { /* synthetic */ }
    e.preventDefault();
  });
  p.miniBar.addEventListener("pointermove", (e) => {
    if (!drag) return;
    drag.moved = true;
    placeMini(e.clientX - drag.dx, e.clientY - drag.dy);
  });
  const end = () => {
    if (drag?.moved) {
      const rect = p.shell.getBoundingClientRect();
      savePrefs({ miniPos: { x: Math.round(rect.left), y: Math.round(rect.top) } });
    }
    drag = null;
  };
  p.miniBar.addEventListener("pointerup", end);
  p.miniBar.addEventListener("pointercancel", end);
  window.addEventListener("resize", () => { if (p.mini) applyMiniPos(); }, { passive: true });
}
function placeMini(x, y) {
  const w = P.shell.offsetWidth || 360, h = P.shell.offsetHeight || 202;
  const cx = Math.max(8, Math.min(window.innerWidth - w - 8, x));
  const cy = Math.max(8, Math.min(window.innerHeight - h - 8, y));
  P.shell.style.left = `${cx}px`;
  P.shell.style.top = `${cy}px`;
  P.shell.style.right = "auto";
  P.shell.style.bottom = "auto";
}
function applyMiniPos() {
  const pos = prefs().miniPos;
  if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) placeMini(pos.x, pos.y);
}
function clearMiniPos() {
  P.shell.style.left = "";
  P.shell.style.top = "";
  P.shell.style.right = "";
  P.shell.style.bottom = "";
}
function toggleMiniUpNext() {
  const host = P.miniUpNextEl;
  host.hidden = !host.hidden;
  if (host.hidden) return;
  const s = P.session;
  const at = (s.queue || []).findIndex((v) => v.id === s.videoId);
  const rows = (s.queue || []).slice(at + 1, at + 13);
  host.replaceChildren(
    el("div", { class: "p-mini-upnext-head" }, "Up next"),
    ...(rows.length
      ? rows.map((v, i) => el("button", {
          class: "p-mini-upnext-row", type: "button", title: v.title || "",
          onclick: () => { host.hidden = true; s.onNavigate?.(v.id, s); },
        }, el("span", { class: "p-mini-upnext-no" }, String(i + 1)),
           el("span", { class: "p-mini-upnext-title" }, v.title || v.id)))
      : [el("div", { class: "p-mini-upnext-empty" }, "No more videos after this one.")]));
}

/* ------------------------------ PiP ------------------------------ */

function pipPayload() {
  const p = P, s = p.session;
  return {
    kind: "youtube",
    videoId: s.videoId,
    title: s.details?.title || "",
    channelName: s.details?.channelName || "",
    thumb: s.thumb || "",
    streams: s.streams,
    audioTracks: p.engine?.audioTracks || s.audioTracks || [],
    selectedAudioTrackId: p.engine?.audioTrack?.id || s.selectedAudioTrackId || null,
    storyboard: s.storyboard || null,
    chapters: s.chapters || [],
    heatmap: s.heatmap || null,
    subtitles: s.subtitles,
    sponsorSegments: s.sponsorSegments,
    queue: s.queue,
    time: p.video.currentTime || 0,
    playing: !p.video.paused && !p.video.ended,
    speed: p.speed,
    volume: p.video.volume,
    muted: p.video.muted,
    qualityHeight: p.engine?.height || state.maxHeight,
    aspect: p.aspect,
    captionsOn: p.captionsOn,
    captionIndex: p.captionIndex,
    sponsorBlock: state.sponsorBlock,
    sbMuted: p.mutedCats,
    autoplayNext: s.autoplayNext !== false,
  };
}
async function togglePip() {
  const p = build();
  if (!p.session) return;
  if (p.pipOut) {
    window.desktop?.pipRequestReturn?.().catch(() => {});
    return;
  }
  const payload = pipPayload();
  try {
    await window.desktop.pipOpen(payload);
  } catch {
    // No PiP window (browser harness / backend down): native PiP if
    // the element offers it, else say so. Never a fake button.
    if (document.pictureInPictureEnabled && p.video.requestPictureInPicture) {
      try { await p.video.requestPictureInPicture(); return; } catch { /* fall through */ }
    }
    toast("Picture-in-picture is unavailable here", 3200);
    return;
  }
  p.pipOut = true;
  p.root.classList.add("pip-out");
  p.video.pause();
  p.engine?.audioEl?.pause?.();
  closeMenu();
  ambientSync();
  p.session.onMiniChange?.(true);
}
function wirePipEvents() {
  const p = P;
  const resume = (payload) => {
    const suspended = !!p._pipSuspended;
    p._pipSuspended = false;
    if (!p.pipOut && !payload) return;
    const wasOut = p.pipOut || suspended;
    p.pipOut = false;
    p.root.classList.remove("pip-out");
    const st = payload?.state || payload;
    if (st && st.videoId && p.session && st.videoId !== p.session.videoId) {
      // PiP advanced to another video: take over that session.
      p.session.onNavigate?.(st.videoId, p.session, { startAt: st.time || 0, resumePlay: st.playing !== false && !suspended });
      return;
    }
    if (st && Number.isFinite(st.time)) seekTo(st.time);
    if (st && st.playing !== false && !suspended) p.video.play().catch(() => {});
    if (wasOut) p.session?.onMiniChange?.(false);
    wake(true);
  };
  window.desktop?.onPipReturn?.((payload) => resume(payload));
  window.desktop?.onPipClosed?.((payload) => resume(payload));
  window.desktop?.onPipState?.(() => {
    // First heartbeat: PiP owns playback now (already suspended).
  });
}

/* ------------------------------ session ------------------------------ */

function sessionBack() {
  const p = P;
  if (p.mini) { exitMini(); return; }
  if (p.session?.onBack) p.session.onBack();
  else history.back();
}

export function hasSession() { return !!(P && P.session); }
export function currentVideoId() { return P?.session?.videoId || null; }
export function isMini() { return !!(P && (P.mini || P.pipOut)); }
export function playerVideo() { return build().video; }
export function playerToast(msg, ms) { build(); toast(msg, ms); }

/**
 * Opens (or re-slots) a session in the watch page slot.
 * session: { videoId, details, thumb, streams, subtitles,
 *   sponsorSegments, queue, autoplayNext, startAt, resumePlay,
 *   youtube, onNavigate(id, session, opts), onExpand(id), onBack(),
 *   onDownload(), onEnded(), onMiniChange(mini), onSponsorChange(on) }
 */
const MAX_AUTO_RECOVER = 2;
/**
 * A stream was refused (expired / range-limited signed URL).
 * Re-resolve fresh streams and reopen at the same position.
 * Auto-recovery is capped; after that the error stage offers a
 * manual Retry that re-resolves again. Never a dead black player.
 */
async function recoverPlayback(session, slot, api, manual, cause) {
  const p = build();
  if (p.session && p.session.videoId !== session.videoId) return; // superseded
  const tries = manual ? 0 : session._recoverTries || 0;
  if (!manual && tries >= MAX_AUTO_RECOVER) {
    p.playbackFailed = true;
    spinnerHide();
    playbackErrorShow(
      "Playback failed" + (cause?.message ? `: ${cause.message}` : ""),
      () => recoverPlayback(session, slot, api, true)
    );
    return;
  }
  session._recoverTries = tries + 1;
  // Before first frame the element may still hold the previous
  // video's position; recovery must not seek the new video there.
  const at = p.hasPlayed ? p.video.currentTime || 0 : session.startAt || 0;
  const wasPlaying = !p.video.paused || !p.hasPlayed;
  loadStageShow("Stream refused, reloading…");
  try {
    const fresh = await api.watch(session.videoId, state.maxHeight, state.sponsorBlock);
    if (!fresh?.streams?.length) throw new Error("no streams in fresh resolve");
    session.streams = fresh.streams;
    session.sponsorSegments = fresh.sponsorSegments || session.sponsorSegments;
    session.subtitles = fresh.subtitles || session.subtitles;
    if (Array.isArray(fresh.audioTracks)) session.audioTracks = fresh.audioTracks;
    if (fresh.storyboard || fresh.storyboardSpec) session.storyboard = fresh.storyboard || fresh.storyboardSpec;
    if (fresh.chapters) session.chapters = fresh.chapters;
    if (fresh.heatmap || fresh.mostReplayed) session.heatmap = fresh.heatmap || fresh.mostReplayed;
    const keep = { ...session, startAt: at, resumePlay: wasPlaying };
    p.session = null; // force a fresh engine on the new URLs
    p.playbackFailed = false;
    if (p.engine) { p.engine.stop(); p.engine = null; }
    await openSession(keep, p.mini ? document.body : slot);
    if (p.mini) enterMiniKeep();
  } catch (e) {
    p.playbackFailed = true;
    spinnerHide();
    playbackErrorShow(
      "Playback failed: " + (e?.message || cause?.message || "could not reload the stream"),
      () => recoverPlayback(session, slot, api, true)
    );
  }
}

/**
 * Where a (re)opened session starts. startAt is authoritative:
 * Continue/history/crash/PiP intent carries ?t=, a fresh
 * feed/search/up-next click carries 0 and starts at 0 — even
 * when the same video is live in the mini player at 0:14.
 * Only keepPosition (mini expand / back-to-player) keeps the
 * live position. Pure; tested per entry point.
 */
export function resolveSessionStart(session, currentTime = 0) {
  const s = session || {};
  const startAt = Math.max(0, Number(s.startAt) || 0);
  if (s.keepPosition) {
    return {
      seek: startAt > 0 && Math.abs((Number(currentTime) || 0) - startAt) > 2 ? startAt : null,
      play: typeof s.resumePlay === "boolean" ? s.resumePlay : null,
    };
  }
  return { seek: startAt, play: typeof s.resumePlay === "boolean" ? s.resumePlay : true };
}

export async function openSession(session, slot) {
  const p = build();
  if (p.session && p.session.videoId === session.videoId && p.engine && !p.pipOut && !p.playbackFailed) {
    // Same video and the stream is healthy: keep it. A failed
    // stream never survives a reopen — the caller just fetched
    // fresh streams, use those. Position follows intent
    // (resolveSessionStart): fresh click restarts at 0.
    p.session = { ...p.session, ...session };
    if (p.mini) leaveMiniToSlot(slot);
    else { slot.append(p.root); p.root.classList.add("watch-page"); p.root.hidden = false; }
    const start = resolveSessionStart(session, p.video.currentTime || 0);
    if (start.seek != null) seekTo(start.seek);
    if (start.play === true && p.video.paused) p.video.play().catch(() => {});
    if (start.play === false && !p.video.paused) p.video.pause();
    paintTitles();
    paintPlay();
    wake();
    return p.session;
  }
  if (p.pipOut) {
    p.pipOut = false;
    p.root.classList.remove("pip-out");
    window.desktop?.pipClose?.().catch(() => {});
  }
  dismissCountdown();
  closeMenu();
  if (p.engine) { p.engine.stop(); p.engine = null; }
  p.session = session;
  p.hasPlayed = false;
  p.playbackFailed = false;
  p.captionIndex = pickCaptionIndex(session.subtitles || []);
  if (p.mini) {
    // Next video from the mini card keeps the card (AniFam rule for
    // mini up-next picks); the watch slot is not on screen.
    p.miniTitleEl.textContent = session.details?.title || "";
  } else {
    slot.append(p.root);
    p.root.classList.add("watch-page");
    p.root.hidden = false;
  }
  p.root.classList.remove("idle", "chrome-hidden", "clean");
  paintTitles();
  paintCc();
  paintMarks();
  $("p-cur").textContent = "0:00";
  $("p-dur").textContent = session.details?.durationSecs ? formatDuration(session.details.durationSecs) : "--:--";
  spinnerShow();
  loadStageShow("Loading video…");
  p.video.playbackRate = p.speed;

  const api = session.youtube || window.youtube;
  p.engine = await attachPlayer(p.video, null, session.streams, {
    youtube: api,
    startAt: session.startAt || 0,
    audioTracks: session.audioTracks || [],
    selectedAudioTrackId: session.selectedAudioTrackId || null,
    storyboard: session.storyboard || null,
    chapters: session.chapters || [],
    heatmap: session.heatmap || null,
    maxHeight: state.maxHeight,
    sponsorSegments: session.sponsorSegments || [],
    sponsorBlock: state.sponsorBlock,
    sponsorSegmentEnabled: (seg) => segmentEnabled(seg, p.mutedCats),
    onSponsorSkip: (seg) => toast(`Skipped ${seg.category} segment`, 3400),
    onStatus: (text) => { if (text) loadStageShow(text); },
    onEnded: () => { /* chrome's own ended listener runs the queue */ },
    // Ramp/downshift/resize landed: an open settings menu must not
    // keep showing the previous quality.
    onQualityChange: () => { if (p.menuOpen) paintMenu(); },
    onExpired: () => recoverPlayback(session, slot, api, false),
    onError: (e) => recoverPlayback(session, slot, api, false, e),
  });
  if (p.session !== session) return session; // superseded while loading
  p.engine.setSpeed(p.speed);
  if (session.startAt > 0) {
    const seek = () => seekTo(session.startAt);
    if (p.video.readyState >= 1) seek();
    else p.video.addEventListener("loadedmetadata", seek, { once: true });
  }
  if (session.resumePlay === false) p.video.pause();
  else if (p.video.paused && !p.video.ended) {
    // A fresh session (incl. auto-next after ended) must actually
    // play: attachPlayer's own tryPlay rides loadedmetadata / MSE
    // first-append, and a missed one left the next video sitting
    // paused on its poster. Explicit play here is idempotent.
    p.video.play().catch(() => {});
  }
  applyCaptions();
  paintPlay();
  paintMarks();
  wake();
  ambientSync();
  return session;
}
function enterMiniKeep() {
  // openSession already kept the mini card up; just refresh its title.
  P.miniTitleEl.textContent = P.session?.details?.title || "";
}
function paintTitles() {
  const s = P.session;
  $("p-title").textContent = s?.details?.title || "";
  $("p-sub").textContent = s?.details?.channelName || "";
  const q = youtubeQueue.getState();
  const inQueue = q.items.some((i) => i.id === s?.videoId);
  const hasPrev = !!queueStep(s?.queue, s?.videoId, -1) || (inQueue && q.currentIndex > 0);
  const hasNext = !!queueStep(s?.queue, s?.videoId, 1) || (inQueue && q.items.length > 1);
  $("p-prev").disabled = !hasPrev;
  $("p-next").disabled = !hasNext;
}

export function closeSession() {
  const p = build();
  dismissCountdown();
  closeMenu();
  if (p.pipOut) {
    p.pipOut = false;
    p.root.classList.remove("pip-out");
    window.desktop?.pipClose?.().catch(() => {});
  }
  if (document.fullscreenElement === p.root) {
    p._leavingFullscreen = true;
    document.exitFullscreen().catch(() => {});
  }
  if (p.engine) { p.engine.stop(); p.engine = null; }
  p.session = null;
  p.mini = false;
  p.root.classList.remove("mini", "idle", "chrome-hidden", "clean", "watch-page", "countdown");
  p.miniBar.hidden = true;
  p.miniUpNextEl.hidden = true;
  clearMiniPos();
  stopPreview();
  spinnerHide();
  p.skipBtn.hidden = true;
  $("p-marks").replaceChildren();
  document.body.append(p.root);
  p.root.hidden = true;
  ambientSync();
  if (navigator.mediaSession) {
    try { navigator.mediaSession.metadata = null; } catch { /* ignore */ }
  }
}

/** Media Session handlers bound to the live session (full set). */
export function bindMediaSession(details, thumb) {
  const p = build();
  if (!navigator.mediaSession) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: details?.title || "",
      artist: details?.channelName || "",
      artwork: thumb ? [{ src: thumb, sizes: "512x512", type: "image/jpeg" }] : [],
    });
    const handlers = {
      play: () => p.video.play().catch(() => {}),
      pause: () => p.video.pause(),
      seekbackward: (d) => nudge(-(d.seekOffset || 10)),
      seekforward: (d) => nudge(d.seekOffset || 10),
      seekto: (d) => { if (d.seekTime != null) seekTo(d.seekTime); },
      stop: () => p.video.pause(),
      previoustrack: () => stepQueue(-1),
      nexttrack: () => stepQueue(1),
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try { navigator.mediaSession.setActionHandler(action, handler); } catch { /* unsupported */ }
    }
  } catch { /* ignore */ }
}

export { escapeHtml };

/* Gamepad (round 6): standard mapping, edge-triggered. A play/pause,
   B back, X subtitles, Y settings, LB/RB prev/next, d-pad seek/volume,
   Start fullscreen, Back mini. Only while a session is up. */
function wireGamepad() {
  let prev = [];
  setInterval(() => {
    const p = P;
    if (!p?.session || p.root.hidden || p.pipOut) { prev = []; return; }
    const gp = navigator.getGamepads ? [...navigator.getGamepads()].find(Boolean) : null;
    if (!gp) { prev = []; return; }
    const pressed = gp.buttons.map((b) => !!b.pressed);
    const hit = (i) => pressed[i] && !prev[i];
    if (hit(0)) togglePlay();
    else if (hit(1)) { if (p.menuOpen) closeMenu(); else sessionBack(); }
    else if (hit(2)) toggleCaptions();
    else if (hit(3)) p.menuOpen ? closeMenu() : openMenu();
    else if (hit(4)) stepQueue(-1);
    else if (hit(5)) stepQueue(1);
    else if (hit(8)) p.mini ? exitMini() : enterMini();
    else if (hit(9)) toggleFullscreen();
    else if (hit(12)) volumeBy(0.05);
    else if (hit(13)) volumeBy(-0.05);
    else if (hit(14)) nudge(-10);
    else if (hit(15)) nudge(10);
    prev = pressed;
  }, 90);
}
