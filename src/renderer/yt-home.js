// Home feed view: chips, shelves and video cards.
//
// Pure render functions return HTML strings and are unit tested with Node;
// mountHome renders into the given root element and wires clicks.

import { escapeHtml, formatDuration, formatViews, bestThumbnail } from "./yt-state.js";

/** One video card (a link to the watch page). */
export function renderVideoCard(video) {
  const v = video || {};
  const thumb = bestThumbnail(v.thumbnails, 480);
  const dur = v.durationSecs ? formatDuration(v.durationSecs) : "";
  const views = formatViews(v.viewCount);
  const meta = [views ? `${views} views` : "", v.publishedTime || ""].filter(Boolean).join(" · ");
  return (
    `<a class="yt-card" href="#/watch/${escapeHtml(v.id)}" data-video-id="${escapeHtml(v.id)}">` +
    `<div class="yt-card-thumb">` +
    (thumb ? `<img src="${escapeHtml(thumb)}" alt="" loading="lazy" />` : `<div class="yt-card-thumb-empty"></div>`) +
    (dur ? `<span class="yt-card-dur">${escapeHtml(dur)}</span>` : "") +
    `</div>` +
    `<div class="yt-card-title">${escapeHtml(v.title || "")}</div>` +
    `<div class="yt-card-channel">${escapeHtml(v.channelName || "")}</div>` +
    (meta ? `<div class="yt-card-meta">${escapeHtml(meta)}</div>` : "") +
    `</a>`
  );
}

/** A horizontal row of videos (a shelf). */
export function renderShelf(shelf) {
  const s = shelf || {};
  const videos = Array.isArray(s.videos) ? s.videos : [];
  if (videos.length === 0) return "";
  const title = s.title ? `<h2 class="yt-shelf-title">${escapeHtml(s.title)}</h2>` : "";
  return (
    `<section class="yt-shelf">` +
    title +
    `<div class="yt-row">` +
    videos.map(renderVideoCard).join("") +
    `</div>` +
    `</section>`
  );
}

/** The whole home page: chip row, shelves and a "load more" button when there is a continuation. */
export function renderHomePage(page) {
  const p = page || {};
  const chips = Array.isArray(p.chips) ? p.chips : [];
  const shelves = Array.isArray(p.shelves) ? p.shelves : [];
  const chipHtml = chips.length
    ? `<div class="yt-chips">` + chips.map((c, i) => `<button class="yt-chip${i === 0 ? " active" : ""}" data-chip-params="${escapeHtml(c.params || "")}">${escapeHtml(c.label)}</button>`).join("") + `</div>`
    : "";
  const shelfHtml = shelves.map(renderShelf).filter(Boolean).join("");
  const empty = shelfHtml ? "" : `<div class="yt-empty">No videos to show.</div>`;
  const more = p.continuation ? `<button class="yt-more" id="yt-home-more">Load more</button>` : "";
  return chipHtml + shelfHtml + empty + more;
}

/** Mounts the home view into `root`. */
export async function mountHome(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = `<div class="yt-page"><div class="loader">Loading…</div></div>`;
  try {
    const page = await api.home();
    root.innerHTML = `<div class="yt-page">${renderHomePage(page)}</div>`;
    let continuation = page.continuation || null;
    const moreBtn = root.querySelector("#yt-home-more");
    if (moreBtn) {
      moreBtn.addEventListener("click", async () => {
        if (!continuation) return;
        moreBtn.disabled = true;
        moreBtn.textContent = "Loading…";
        try {
          const shelf = await api.homeContinue(continuation);
          const container = root.querySelector(".yt-page");
          const shelfEl = document.createElement("div");
          shelfEl.innerHTML = renderShelf(shelf);
          container.insertBefore(shelfEl, moreBtn);
          continuation = shelf.continuation || null;
          if (!continuation) moreBtn.remove();
          else {
            moreBtn.disabled = false;
            moreBtn.textContent = "Load more";
          }
        } catch (e) {
          moreBtn.disabled = false;
          moreBtn.textContent = "Try again";
          deps.onError && deps.onError(e);
        }
      });
    }
  } catch (e) {
    root.innerHTML = `<div class="yt-page"><div class="yt-error">${escapeHtml(e && e.message ? e.message : String(e))}</div></div>`;
    deps.onError && deps.onError(e);
  }
}
