// Home feed view (round 3): AniFam hero (max 8 slides, 7s, dots and
// arrows), backend chips wired to their continuation tokens,
// horizontal shelves of 16:9 cards with channel initial discs,
// Continue Watching from locally stored positions, hover preview.
//
// Pure render functions return HTML strings and are unit tested with
// Node; mountHome renders into the given root and wires behaviour.
// The hero source is the first shelf of the feed (the signed-in feed
// when signed in, trending otherwise — the backend decides).

import { escapeHtml, formatDuration, formatViews, bestThumbnail } from "./yt-state.js";
import {
  heroSlides,
  initialDisc,
  listContinue,
  skeletonHome,
  emptyState,
  errorState,
  wireStateActions,
  isOfflineError,
  paintPage,
} from "./yt-shell.js";
import { icon } from "./icons.js";

export { heroSlides };

/** One video card (a link to the watch page). */
export function renderVideoCard(video, opts = {}) {
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 480) || v.thumb || "";
  const dur = v.isLive ? "LIVE" : v.durationSecs ? formatDuration(v.durationSecs) : "";
  const views = formatViews(v.viewCount);
  const meta = [views ? `${views} views` : "", v.publishedTime || ""].filter(Boolean).join(" · ");
  const href = opts.href || `#/watch/${escapeHtml(v.id)}`;
  const progress =
    opts.progress > 0
      ? `<span class="yt-card-progress"><i style="width:${Math.round(opts.progress * 100)}%"></i></span>`
      : "";
  return (
    `<a class="yt-card" href="${href}" data-video-id="${escapeHtml(v.id)}" data-hover-preview>` +
    `<div class="yt-card-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : `<div class="yt-card-thumb-empty"></div>`) +
    (dur ? `<span class="yt-card-dur${v.isLive ? " live" : ""}">${escapeHtml(dur)}</span>` : "") +
    progress +
    `</div>` +
    `<div class="yt-card-body">` +
    initialDisc(v.channelName) +
    `<div class="yt-card-text">` +
    `<div class="yt-card-title">${escapeHtml(v.title || "")}</div>` +
    (v.channelName ? `<div class="yt-card-channel">${escapeHtml(v.channelName)}</div>` : "") +
    (meta ? `<div class="yt-card-meta">${escapeHtml(meta)}</div>` : "") +
    `</div></div></a>`
  );
}

/** A horizontal shelf row with heading (AniFam .section shape). */
export function renderShelf(shelf, index = 0) {
  const s = shelf || {};
  const videos = Array.isArray(s.videos) ? s.videos : [];
  if (videos.length === 0) return "";
  const title = s.title || (index === 0 ? "Recommended" : "");
  return (
    `<section class="section yt-shelf">` +
    (title ? `<div class="yt-shelf-head"><h2>${escapeHtml(title)}</h2></div>` : "") +
    `<div class="yt-shelf-row">` +
    videos.map((v) => renderVideoCard(v)).join("") +
    `</div></section>`
  );
}

/** Continue Watching shelf from stored positions (empty when none). */
export function renderContinueShelf(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) return "";
  const cards = list
    .map((e) =>
      renderVideoCard(
        {
          id: e.id,
          title: e.title,
          channelName: e.channelName,
          thumbnails: e.thumb ? [{ url: e.thumb, width: 480, height: 270 }] : [],
          durationSecs: e.durationSecs,
          publishedTime: `${formatDuration(e.t)} watched`,
        },
        { href: `#/watch/${escapeHtml(e.id)}?t=${e.t}`, progress: e.progress }
      )
    )
    .join("");
  return (
    `<section class="section yt-shelf yt-continue">` +
    `<div class="yt-shelf-head"><h2>Continue watching</h2></div>` +
    `<div class="yt-shelf-row">${cards}</div></section>`
  );
}

/** Hero markup for the slides; mountHome drives rotation. */
export function renderHero(slides) {
  const list = Array.isArray(slides) ? slides : [];
  if (!list.length) return "";
  const first = list[0];
  return (
    `<section class="hero" id="yt-hero" aria-label="Featured">` +
    `<div class="hero-bg on"></div><div class="hero-bg"></div>` +
    `<div class="hero-info"><div class="hero-in" id="yt-hero-info">${renderHeroInfo(first)}</div></div>` +
    (list.length > 1
      ? `<div class="hero-ctrl">` +
        `<button type="button" class="hero-nav" id="yt-hero-prev" aria-label="Previous featured">${icon("chevronLeft", 18)}</button>` +
        `<button type="button" class="hero-nav" id="yt-hero-next" aria-label="Next featured">${icon("chevronRight", 18)}</button>` +
        `<div class="hero-dots">${list
          .map((_, i) => `<button type="button" class="hero-dot${i === 0 ? " on" : ""}" data-hero-dot="${i}" aria-label="Featured ${i + 1}"></button>`)
          .join("")}</div></div>`
      : "") +
    `</section>`
  );
}

export function renderHeroInfo(video) {
  const v = video || {};
  const views = formatViews(v.viewCount);
  const meta = [v.channelName || "", views ? `${views} views` : "", v.publishedTime || ""]
    .filter(Boolean)
    .join(" · ");
  const dur = v.durationSecs ? formatDuration(v.durationSecs) : "";
  return (
    `<div class="meta"><span class="pill accent">Featured</span>` +
    (dur ? `<span class="pill">${escapeHtml(dur)}</span>` : "") +
    (v.isLive ? `<span class="pill">Live</span>` : "") +
    `</div>` +
    `<h1>${escapeHtml(v.title || "")}</h1>` +
    (meta ? `<p>${escapeHtml(meta)}</p>` : "") +
    `<div class="btns"><a class="btn primary" href="#/watch/${escapeHtml(v.id)}">${icon("play", 16)} Watch now</a>` +
    (v.channelId ? `<a class="btn" href="#/channel/${escapeHtml(v.channelId)}">Channel</a>` : "") +
    `</div>`
  );
}

/** Chip row; chips carry backend continuation tokens. */
export function renderChips(chips, activeIndex = 0) {
  const list = Array.isArray(chips) ? chips : [];
  if (!list.length) return "";
  return (
    `<div class="yt-chips" role="tablist">` +
    list
      .map(
        (c, i) =>
          `<button type="button" class="yt-chip${i === activeIndex ? " active" : ""}" data-chip-index="${i}" data-chip-params="${escapeHtml(c.params || "")}">${escapeHtml(c.label)}</button>`
      )
      .join("") +
    `</div>`
  );
}

/** The whole home page. */
export function renderHomePage(page, continueEntries = []) {
  const p = page || {};
  const shelves = Array.isArray(p.shelves) ? p.shelves : [];
  const slides = heroSlides(p);
  const shelfHtml = shelves.map((s, i) => renderShelf(s, i)).filter(Boolean).join("");
  const body = shelfHtml || emptyState({ iconName: "compass", title: "No videos to show", sub: "The feed came back empty. Try again in a moment." });
  const more = p.continuation ? `<button type="button" class="yt-more" id="yt-home-more">Load more</button>` : "";
  return (
    `<div class="yt-home">` +
    renderHero(slides) +
    renderChips(p.chips) +
    `<div id="yt-home-feed">${renderContinueShelf(continueEntries)}${body}</div>` +
    more +
    `</div>`
  );
}

/* --------------------------- hover preview -------------------------- */
// 320ms rest on a card opens a floating panel with the real
// thumbnail, title, channel and meta, plus Watch / Save actions
// (Save only when the caller wires the backend action). No fake
// video preview: the backend has no preview stream.

export function wireHoverPreview(root, { onSave } = {}) {
  let timer = null;
  let panel = null;
  const close = () => {
    clearTimeout(timer);
    panel?.remove();
    panel = null;
  };
  root.querySelectorAll("[data-hover-preview]").forEach((card) => {
    if (card.dataset.hoverWired) return;
    card.dataset.hoverWired = "1";
    card.addEventListener("mouseenter", () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        close();
        const title = card.querySelector(".yt-card-title")?.textContent || "";
        const channel = card.querySelector(".yt-card-channel")?.textContent || "";
        const meta = card.querySelector(".yt-card-meta")?.textContent || "";
        const thumb = card.querySelector(".yt-card-thumb img")?.src || "";
        panel = document.createElement("div");
        panel.className = "yt-hover-preview";
        panel.innerHTML =
          (thumb ? `<img src="${escapeHtml(thumb)}" alt="" />` : "") +
          `<div class="yt-hover-body"><div class="yt-card-title">${escapeHtml(title)}</div>` +
          (channel ? `<div class="yt-card-channel">${escapeHtml(channel)}</div>` : "") +
          (meta ? `<div class="yt-card-meta">${escapeHtml(meta)}</div>` : "") +
          `<div class="yt-hover-actions"><a class="btn primary" href="${escapeHtml(card.getAttribute("href"))}">${icon("play", 14)} Watch</a>` +
          (onSave ? `<button type="button" class="btn" data-hover-save>Save</button>` : "") +
          `</div></div>`;
        document.body.append(panel);
        const r = card.getBoundingClientRect();
        const w = Math.min(340, window.innerWidth - 24);
        panel.style.width = w + "px";
        panel.style.left = Math.max(12, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - 12)) + "px";
        panel.style.top = Math.max(64, Math.min(r.top - 12, window.innerHeight - panel.offsetHeight - 12)) + "px";
        panel.addEventListener("mouseleave", close);
        panel.querySelector("[data-hover-save]")?.addEventListener("click", () => {
          onSave(card.dataset.videoId);
          close();
        });
      }, 320);
    });
    card.addEventListener("mouseleave", () => {
      clearTimeout(timer);
      setTimeout(() => {
        if (panel && !panel.matches(":hover")) close();
      }, 120);
    });
  });
  return close;
}

/* ------------------------------- mount ------------------------------ */

function skeletonFeedOnly() {
  return `<div class="section"><div class="sk-line title"></div><div class="yt-shelf-row">${Array.from(
    { length: 5 },
    () => `<div class="yt-card sk"><div class="sk-thumb"></div><div class="sk-line"></div><div class="sk-line short"></div></div>`
  ).join("")}</div></div>`;
}

/** Mounts the home view into `root`. Returns a cleanup function. */
export async function mountHome(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonHome();
  let page;
  try {
    page = await api.home();
  } catch (e) {
    root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "", offline: isOfflineError(e) })}</div>`;
    wireStateActions(root, { onRetry: () => mountHome(root, deps) });
    deps.onError?.(e);
    return () => {};
  }

  root.innerHTML = renderHomePage(page, listContinue());
  paintPage(root);

  const cleanups = [];
  const slides = heroSlides(page);
  if (slides.length) cleanups.push(wireHero(root, slides, deps));
  cleanups.push(wireHoverPreview(root, { onSave: deps.onSave }));

  // Chips: a chip's params token is a browse continuation; the first
  // chip (usually "All") restores the original feed.
  const originalFeed = root.querySelector("#yt-home-feed")?.innerHTML || "";
  let chipBusy = false;
  root.querySelectorAll("[data-chip-index]").forEach((chip) => {
    chip.addEventListener("click", async () => {
      const index = Number(chip.dataset.chipIndex);
      const params = chip.dataset.chipParams;
      root.querySelectorAll("[data-chip-index]").forEach((c) => c.classList.toggle("active", c === chip));
      const feed = root.querySelector("#yt-home-feed");
      if (!feed || chipBusy) return;
      if (index === 0 || !params) {
        feed.innerHTML = originalFeed;
        paintPage(root);
        cleanups.push(wireHoverPreview(feed, { onSave: deps.onSave }));
        return;
      }
      chipBusy = true;
      feed.innerHTML = skeletonFeedOnly();
      try {
        const shelf = await api.homeContinue(params);
        const videos = Array.isArray(shelf?.videos) ? shelf.videos : [];
        feed.innerHTML = videos.length
          ? renderShelf({ title: chip.textContent.trim(), videos }, 0)
          : emptyState({ iconName: "compass", title: "Nothing here yet", sub: "This topic has no videos right now." });
        paintPage(root);
        cleanups.push(wireHoverPreview(feed, { onSave: deps.onSave }));
      } catch (e) {
        feed.innerHTML = errorState({ message: e?.message || "", offline: isOfflineError(e) });
        wireStateActions(feed, { onRetry: () => chip.click() });
      } finally {
        chipBusy = false;
      }
    });
  });

  let continuation = page.continuation || null;
  const moreBtn = root.querySelector("#yt-home-more");
  moreBtn?.addEventListener("click", async () => {
    if (!continuation) return;
    moreBtn.disabled = true;
    moreBtn.textContent = "Loading…";
    try {
      const shelf = await api.homeContinue(continuation);
      const feed = root.querySelector("#yt-home-feed");
      feed?.insertAdjacentHTML("beforeend", renderShelf(shelf, 1));
      paintPage(root);
      if (feed) cleanups.push(wireHoverPreview(feed, { onSave: deps.onSave }));
      continuation = shelf.continuation || null;
      if (!continuation) moreBtn.remove();
      else {
        moreBtn.disabled = false;
        moreBtn.textContent = "Load more";
      }
    } catch (e) {
      moreBtn.disabled = false;
      moreBtn.textContent = "Try again";
      deps.onError?.(e);
    }
  });

  return () => cleanups.forEach((fn) => fn?.());
}

/** Hero rotation: 7s auto, arrows/dots, backdrop follows the slide. */
function wireHero(root, slides, deps) {
  const hero = root.querySelector("#yt-hero");
  if (!hero) return () => {};
  const bgs = hero.querySelectorAll(".hero-bg");
  const info = hero.querySelector("#yt-hero-info");
  let index = 0;
  let front = 0;
  let timer = null;
  const reduced = document.body.classList.contains("reduce-motion");

  const show = (next) => {
    index = (next + slides.length) % slides.length;
    const video = slides[index];
    const thumb = bestThumbnail(video.thumbnails, 1280);
    const back = bgs[1 - front];
    if (back && thumb) {
      back.style.backgroundImage = `url("${thumb.replace(/"/g, "%22")}")`;
      back.classList.add("on");
      bgs[front]?.classList.remove("on");
      front = 1 - front;
    }
    if (info) {
      info.innerHTML = renderHeroInfo(video);
      info.classList.remove("hero-in");
      void info.offsetWidth;
      info.classList.add("hero-in");
    }
    hero.querySelectorAll("[data-hero-dot]").forEach((d, i) => d.classList.toggle("on", i === index));
    deps.onHeroSlide?.(video, thumb);
  };
  const restart = () => {
    clearInterval(timer);
    if (slides.length > 1 && !reduced) timer = setInterval(() => show(index + 1), 7000);
  };
  show(0);
  restart();
  hero.querySelector("#yt-hero-prev")?.addEventListener("click", () => { show(index - 1); restart(); });
  hero.querySelector("#yt-hero-next")?.addEventListener("click", () => { show(index + 1); restart(); });
  hero.querySelectorAll("[data-hero-dot]").forEach((dot) =>
    dot.addEventListener("click", () => { show(Number(dot.dataset.heroDot)); restart(); })
  );
  hero.addEventListener("mouseenter", () => clearInterval(timer));
  hero.addEventListener("mouseleave", restart);
  return () => clearInterval(timer);
}
