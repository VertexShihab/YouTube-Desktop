// The watch page: video player, title, channel row, like/dislike, description,
// quality picker, download button, related videos and comments.
//
// `renderWatchHeader(details)` and `renderRelatedVideo(video)` are pure and
// unit tested with Node; `mountWatch(root, videoId, deps)` builds the page and
// wires the player.

import { escapeHtml, formatDuration, formatViews, bestThumbnail, state } from "./yt-state.js";
import { attachPlayer, pickQuality } from "./yt-player.js";
import { mountComments } from "./yt-comments.js";

/** The watch page header: title, views, channel, subscribe, like/dislike, download. */
export function renderWatchHeader(details) {
  const d = details || {};
  const avatar = bestThumbnail(d.channelThumbnails, 110);
  const views = formatViews(d.viewCount);
  const meta = [views ? `${views} views` : "", d.publishedTime || ""].filter(Boolean).join(" · ");
  return (
    `<div class="yt-watch-header">` +
    `<h1 class="yt-watch-title">${escapeHtml(d.title || "")}</h1>` +
    (meta ? `<div class="yt-watch-meta">${escapeHtml(meta)}</div>` : "") +
    `<div class="yt-watch-channel-row">` +
    `<a class="yt-channel-link" href="#/channel/${escapeHtml(d.channelId || "")}">` +
    `<span class="yt-avatar yt-avatar-sm">${avatar ? `<img src="${escapeHtml(avatar)}" alt="" loading="lazy" />` : ""}</span>` +
    `<span class="yt-channel-name">${escapeHtml(d.channelName || "")}</span>` +
    (d.subscriberCount ? `<span class="yt-channel-subs">${escapeHtml(d.subscriberCount)}</span>` : "") +
    `</a>` +
    `<button class="yt-btn yt-subscribe" id="yt-subscribe" data-channel-id="${escapeHtml(d.channelId || "")}">Subscribe</button>` +
    `<div class="yt-watch-actions">` +
    `<button class="yt-btn" id="yt-like" data-video-id="${escapeHtml(d.id || "")}">Like</button>` +
    `<button class="yt-btn" id="yt-dislike">Dislike</button>` +
    `<button class="yt-btn" id="yt-download" data-video-id="${escapeHtml(d.id || "")}">Download</button>` +
    `</div>` +
    `</div>` +
    `</div>`
  );
}

/** The description block (expandable). */
export function renderWatchDescription(description) {
  const text = description || "";
  if (!text) return "";
  return (
    `<details class="yt-description"><summary>Description</summary>` +
    `<pre class="yt-description-text">${escapeHtml(text)}</pre></details>`
  );
}

/** One related video row in the sidebar. */
export function renderRelatedVideo(video) {
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 360);
  const dur = v.durationSecs ? formatDuration(v.durationSecs) : "";
  return (
    `<a class="yt-related" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}">` +
    `<div class="yt-related-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : `<div class="yt-card-thumb-empty"></div>`) +
    (dur ? `<span class="yt-card-dur">${escapeHtml(dur)}</span>` : "") +
    `</div>` +
    `<div class="yt-related-info">` +
    `<div class="yt-related-title">${escapeHtml(v.title || "")}</div>` +
    `<div class="yt-card-channel">${escapeHtml(v.channelName || "")}</div>` +
    (v.viewCount ? `<div class="yt-card-meta">${escapeHtml(formatViews(v.viewCount))} views</div>` : "") +
    `</div></a>`
  );
}

/** The quality picker options for the available streams. */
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

/**
 * Mounts the watch page for `videoId` into `root`.
 * `deps`: { youtube, onTitle(details), onNavigate(hash) }
 * Returns a controller `{ stop() }` that must be called when leaving the page.
 */
export async function mountWatch(root, videoId, deps = {}) {
  const api = deps.youtube || window.youtube;
  state.videoId = videoId;
  root.innerHTML = `<div class="yt-page yt-watch"><div class="loader">Loading…</div></div>`;
  let watch;
  try {
    watch = await api.watch(videoId, state.maxHeight, state.sponsorBlock);
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    const signIn = msg.startsWith("sign_in_required:");
    root.innerHTML =
      `<div class="yt-page yt-watch"><div class="yt-error">${escapeHtml(msg)}</div>` +
      (signIn ? `<button class="yt-btn" id="yt-signin-here">Sign in with Google</button>` : `<button class="yt-btn" id="yt-retry">Try again</button>`) +
      `</div>`;
    const signBtn = root.querySelector("#yt-signin-here");
    if (signBtn) {
      signBtn.addEventListener("click", async () => {
        signBtn.disabled = true;
        signBtn.textContent = "Opening sign-in…";
        try {
          await api.loginStart();
          location.hash = `#/watch/${videoId}`;
          location.reload();
        } catch (err) {
          signBtn.disabled = false;
          signBtn.textContent = "Sign in with Google";
        }
      });
    }
    const retry = root.querySelector("#yt-retry");
    if (retry) retry.addEventListener("click", () => mountWatch(root, videoId, deps));
    return { stop() {} };
  }
  state.watch = watch;
  if (state.watchHistory[state.watchHistory.length - 1] !== videoId) state.watchHistory.push(videoId);

  const details = watch.details || {};
  deps.onTitle && deps.onTitle(details);
  let streams = Array.isArray(watch.streams) ? watch.streams : [];
  const qOpts = qualityOptions(streams);

  root.innerHTML =
    `<div class="yt-page yt-watch">` +
    `<div class="yt-watch-main">` +
    `<div class="yt-player-wrap">` +
    `<video id="yt-video" class="yt-video" playsinline controls preload="auto"></video>` +
    `<div class="yt-toast" id="yt-toast" hidden></div>` +
    `</div>` +
    renderWatchHeader(details) +
    `<div class="yt-watch-controls">` +
    (qOpts.length > 1
      ? `<label class="yt-quality">Quality <select id="yt-quality">` +
        qOpts.map((o) => `<option value="${o.value}"${o.value === (pickQuality(streams, state.maxHeight) || {}).height ? " selected" : ""}>${escapeHtml(o.label)}</option>`).join("") +
        `</select></label>`
      : "") +
    `<label class="yt-speed">Speed <select id="yt-speed">` +
    [0.5, 0.75, 1, 1.25, 1.5, 2].map((s) => `<option value="${s}"${s === 1 ? " selected" : ""}>${s}x</option>`).join("") +
    `</select></label>` +
    `<label class="yt-sb-toggle"><input type="checkbox" id="yt-sb"${state.sponsorBlock ? " checked" : ""}/> Skip sponsor segments</label>` +
    `<span class="yt-dl-progress" id="yt-dl-progress"></span>` +
    `</div>` +
    renderWatchDescription(details.description) +
    `<div id="yt-comments-root" class="yt-comments-root"></div>` +
    `</div>` +
    `<aside class="yt-watch-side">` +
    `<h2 class="yt-related-title-heading">Up next</h2>` +
    (watch.related || []).map(renderRelatedVideo).join("") +
    `</aside>` +
    `</div>`;

  const videoEl = root.querySelector("#yt-video");
  const toast = root.querySelector("#yt-toast");
  let toastTimer = null;
  const showToast = (text) => {
    if (!toast) return;
    toast.textContent = text;
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 4000);
  };

  let player = null;
  const startPlayer = async (maxHeight) => {
    if (player) {
      player.stop();
      player = null;
    }
    player = await attachPlayer(videoEl, null, streams, {
      youtube: api,
      maxHeight,
      sponsorSegments: watch.sponsorSegments || [],
      sponsorBlock: state.sponsorBlock,
      onSponsorSkip: (seg) => showToast(`Skipped sponsor segment (${seg.category})`),
      onExpired: async () => {
        // Re-resolve the watch page and resume where we were.
        const at = videoEl.currentTime || 0;
        try {
          const fresh = await api.watch(videoId, state.maxHeight, state.sponsorBlock);
          watch.streams = fresh.streams;
          streams = Array.isArray(fresh.streams) ? fresh.streams : [];
          watch.sponsorSegments = fresh.sponsorSegments;
          await startPlayer(state.maxHeight);
          videoEl.addEventListener("loadedmetadata", () => { videoEl.currentTime = at; }, { once: true });
        } catch (e) {
          showToast("Stream expired and could not be reloaded.");
        }
      },
      onError: (e) => showToast("Playback error: " + (e && e.message ? e.message : e)),
    });
  };
  await startPlayer(state.maxHeight);

  const qualitySel = root.querySelector("#yt-quality");
  if (qualitySel) {
    qualitySel.addEventListener("change", async () => {
      const h = parseInt(qualitySel.value, 10);
      if (player) await player.setQuality(h);
    });
  }
  const speedSel = root.querySelector("#yt-speed");
  if (speedSel) {
    speedSel.addEventListener("change", () => {
      videoEl.playbackRate = parseFloat(speedSel.value) || 1;
      const audioEl = document.getElementById("yt-audio");
      if (audioEl) audioEl.playbackRate = videoEl.playbackRate;
    });
  }
  const sbToggle = root.querySelector("#yt-sb");
  if (sbToggle) {
    sbToggle.addEventListener("change", () => {
      state.sponsorBlock = sbToggle.checked;
      try { localStorage.setItem("yt.sponsorblock", sbToggle.checked ? "on" : "off"); } catch { /* ignore */ }
    });
  }

  // Like / dislike / subscribe / download buttons.
  const likeBtn = root.querySelector("#yt-like");
  if (likeBtn) {
    likeBtn.addEventListener("click", async () => {
      try {
        await api.action({ kind: "like", videoId });
        likeBtn.textContent = "Liked";
        likeBtn.disabled = true;
      } catch (e) {
        showToast("Sign in to like videos.");
      }
    });
  }
  const dislikeBtn = root.querySelector("#yt-dislike");
  if (dislikeBtn) {
    dislikeBtn.addEventListener("click", async () => {
      try {
        await api.action({ kind: "dislike", videoId });
        dislikeBtn.textContent = "Disliked";
        dislikeBtn.disabled = true;
      } catch (e) {
        showToast("Sign in to dislike videos.");
      }
    });
  }
  const subBtn = root.querySelector("#yt-subscribe");
  if (subBtn) {
    subBtn.addEventListener("click", async () => {
      try {
        await api.action({ kind: "subscribe", channelId: details.channelId });
        subBtn.textContent = "Subscribed";
        subBtn.disabled = true;
      } catch (e) {
        showToast("Sign in to subscribe.");
      }
    });
  }
  const dlBtn = root.querySelector("#yt-download");
  if (dlBtn) {
    dlBtn.addEventListener("click", async () => {
      dlBtn.disabled = true;
      dlBtn.textContent = "Starting…";
      try {
        await api.downloadStart(videoId, state.maxHeight);
        dlBtn.textContent = "Downloading…";
        showToast("Download started");
      } catch (e) {
        dlBtn.disabled = false;
        dlBtn.textContent = "Download";
        showToast("Download failed: " + (e && e.message ? e.message : e));
      }
    });
  }

  // Comments.
  const commentsRoot = root.querySelector("#yt-comments-root");
  if (commentsRoot) {
    mountComments(commentsRoot, watch.commentsContinuation, { youtube: api });
  }

  // Media Session metadata.
  if (navigator.mediaSession) {
    try {
      const art = bestThumbnail(details.thumbnails, 512);
      navigator.mediaSession.metadata = new MediaMetadata({
        title: details.title || "",
        artist: details.channelName || "",
        artwork: art ? [{ src: art, sizes: "512x512", type: "image/jpeg" }] : [],
      });
    } catch { /* ignore */ }
  }

  return {
    stop() {
      if (player) {
        player.stop();
        player = null;
      }
      if (navigator.mediaSession) {
        try { navigator.mediaSession.metadata = null; } catch { /* ignore */ }
      }
    },
  };
}
