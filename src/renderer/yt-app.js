// YouTube app: router, sidebar, topbar, search box
// with suggestions, theme/window controls.
//
// The YouTube look (styles.css, styles-glass.css, styles-r22-*.css,
// styles-settings.css, theme.js, accent.js, fonts.js, icons.js) stays; only
// the pages are YouTube now:
//   #/                 Home feed
//   #/search/<query> Search results
//   #/watch/<id>     Watch page (player, details, comments, related)
//   #/shorts          Shorts feed (videos of shorts)
//   #/subscriptions   Subscriptions feed
//   #/library         Library (history, playlists, liked, watch later, yours)
//   #/playlist/<id>  A playlist
//   #/channel/<id>?tab=videos|shorts|playlists
//   #/downloads       Offline downloads
//   #/profile         Account shortcut
//   #/settings        Settings

import { icon, winGlyph } from "./icons.js";
import { setTheme, resolvedTheme, onThemeChange } from "./theme.js";
import { applyDefaultTint, reapplyStoredTint } from "./accent.js";
import { state, loadSettings, setMaxHeight, setSponsorBlock, escapeHtml } from "./yt-state.js";
import { mountHome } from "./yt-home.js";
import { mountSearch } from "./yt-search.js";
import { mountWatch } from "./yt-watch.js";
import { mountLibrary, mountSubscriptions, mountPlaylist, mountDownloads } from "./yt-library.js";
import { mountChannel } from "./yt-channel.js";
import { mountSettings } from "./yt-settings.js";

const api = window.youtube;
const view = document.getElementById("view");
const searchBox = document.getElementById("searchbox");
const suggestBox = document.getElementById("suggest");

let activeWatch = null; // controller of the watch page's player
let routeToken = 0;

/** Leaves the current page (stops playback if on a watch page). */
function teardown() {
  if (activeWatch) {
    try { activeWatch.stop(); } catch { /* ignore */ }
    activeWatch = null;
  }
}

function setNavActive(hash) {
  document.querySelectorAll("#nav a").forEach((a) => {
    const target = a.getAttribute("data-nav") || "";
    const active = target === "#/" ? hash === "#/" : hash.startsWith(target);
    a.classList.toggle("active", active);
  });
}

/** Updates the top-bar account chip and title. */
function paintAccount(status) {
  const account = document.getElementById("account");
  if (!account) return;
  const signedIn = !!(status && status.signedIn);
  account.innerHTML = icon(signedIn ? "user" : "user", 18);
  account.title = signedIn ? "Signed in" : "Not signed in";
}

async function refreshStatus() {
  try {
    const status = await api.status();
    state.signedIn = !!status.signedIn;
    state.channel = status.channel || null;
    paintAccount(status);
    return status;
  } catch {
    return { signedIn: false };
  }
}

async function doSignIn() {
  try {
    const status = await api.loginStart();
    state.signedIn = !!status.signedIn;
    state.channel = status.channel || null;
    paintAccount(status);
  } catch (e) {
    console.warn("sign-in:", e);
  }
  await route();
}

/** The router. */
async function route() {
  const token = ++routeToken;
  const hash = location.hash || "#/";
  teardown();
  setNavActive(hash);
  const [pathPart, queryPart] = hash.slice(2).split("?");
  const parts = pathPart.split("/").filter(Boolean);
  const params = new URLSearchParams(queryPart || "");
  const page = parts[0] || "home";
  const arg = parts[1] ? decodeURIComponent(parts[1]) : "";
  view.scrollTop = 0;

  const isCurrent = () => token === routeToken;

  if (page === "watch" && arg) {
    activeWatch = await mountWatch(view, arg, {
      youtube: api,
      onTitle: (details) => { document.title = `${details.title || "Watch"} — YouTube`; },
    });
    if (!isCurrent()) {
      // A newer route started while loading: stop this one.
      if (activeWatch) {
        try { activeWatch.stop(); } catch { /* ignore */ }
        activeWatch = null;
      }
    }
    return;
  }
  document.title = "YouTube";
  if (page === "search") {
    await mountSearch(view, decodeURIComponent(arg || ""), { youtube: api });
  } else if (page === "subscriptions") {
    await mountSubscriptions(view, { youtube: api, onSignIn: doSignIn });
  } else if (page === "library" || page === "profile") {
    await mountLibrary(view, { youtube: api, onSignIn: doSignIn });
  } else if (page === "playlist" && arg) {
    await mountPlaylist(view, arg, { youtube: api });
  } else if (page === "channel" && arg) {
    await mountChannel(view, arg, params.get("tab") || "videos", { youtube: api });
  } else if (page === "downloads") {
    await mountDownloads(view, { youtube: api });
  } else if (page === "settings") {
    await mountSettings(view, {
      youtube: api,
      state,
      appVersion: () => window.desktop?.appVersion?.() || Promise.resolve(""),
      onSignIn: (status) => { state.signedIn = !!status.signedIn; paintAccount(status); },
      onSignOut: () => { state.signedIn = false; paintAccount({ signedIn: false }); },
      setMaxHeight,
      setSponsorBlock,
    });
  } else if (page === "shorts") {
    // Shorts: search results of the shorts feed via trending videos marked short.
    await mountShorts(view);
  } else {
    await mountHome(view, { youtube: api });
  }
}

/** The Shorts view: shows short videos from the home feed (isShort). */
async function mountShorts(rootEl) {
  rootEl.innerHTML = `<div class="yt-page"><div class="loader">Loading…</div></div>`;
  try {
    const page = await api.home();
    const shorts = [];
    for (const shelf of page.shelves || []) {
      for (const v of shelf.videos || []) {
        if (v.isShort && !shorts.find((x) => x.id === v.id)) shorts.push(v);
      }
    }
    if (!shorts.length) {
      rootEl.innerHTML = `<div class="yt-page"><div class="yt-empty">No shorts in your feed right now.</div></div>`;
      return;
    }
    rootEl.innerHTML =
      `<div class="yt-page yt-shorts">` +
      `<h1 class="yt-page-title">Shorts</h1>` +
      `<div class="yt-shorts-grid">` +
      shorts
        .map((v) => `<a class="yt-short-card" href="#/watch/${escapeHtml(v.id)}"><div class="yt-short-thumb">${v.thumbnails && v.thumbnails.length ? `<img src="${escapeHtml(v.thumbnails[v.thumbnails.length - 1].url)}" alt="" loading="lazy" />` : ""}</div><div class="yt-card-title">${escapeHtml(v.title)}</div></a>`)
        .join("") +
      `</div></div>`;
  } catch (e) {
    rootEl.innerHTML = `<div class="yt-page"><div class="yt-error">${escapeHtml(e && e.message ? e.message : String(e))}</div></div>`;
  }
}

// ---------------------------------------------------------------- shell wiring

function wireShell() {
  // Top-bar navigation.
  document.getElementById("nav-back")?.addEventListener("click", () => history.back());
  document.getElementById("nav-fwd")?.addEventListener("click", () => history.forward());
  document.getElementById("nav-reload")?.addEventListener("click", () => route());

  // Icons.
  document.querySelectorAll("#nav a[data-icon]").forEach((a) => {
    const ico = a.querySelector(".nav-ico");
    if (ico) ico.innerHTML = icon(a.dataset.icon, 20);
  });
  const setIco = (id, name, size = 18) => {
    const n = document.getElementById(id);
    if (n) n.innerHTML = icon(name, size);
  };
  setIco("nav-back", "chevronLeft");
  setIco("nav-fwd", "chevronRight");
  setIco("nav-reload", "refresh");
  setIco("settings-ico", "gear", 20);
  const winMin = document.getElementById("win-min");
  if (winMin) winMin.innerHTML = winGlyph("minimize");
  const winMax = document.getElementById("win-max");
  if (winMax) winMax.innerHTML = winGlyph("maximize");
  const winClose = document.getElementById("win-close");
  if (winClose) winClose.innerHTML = winGlyph("close");

  // Window controls.
  document.getElementById("win-min")?.addEventListener("click", () => window.desktop?.windowMinimize?.());
  document.getElementById("win-max")?.addEventListener("click", async () => {
    await window.desktop?.windowMaximize?.();
    const btn = document.getElementById("win-max");
    if (!btn) return;
    try {
      const max = await window.desktop?.windowIsMaximized?.();
      btn.innerHTML = winGlyph(max ? "restore" : "maximize");
    } catch { /* ignore */ }
  });
  document.getElementById("win-close")?.addEventListener("click", () => window.desktop?.windowClose?.());
  document.getElementById("account")?.addEventListener("click", () => { location.hash = "#/settings"; });

  // Theme button (Light <-> Dark flip), same as YouTube.
  const themeBtn = document.getElementById("theme-btn");
  const paintThemeBtn = () => {
    const resolved = resolvedTheme();
    if (themeBtn) {
      themeBtn.innerHTML = icon(resolved === "dark" ? "sun" : "moon", 16);
      themeBtn.title = `Theme: ${resolved} (click or Ctrl+D for ${resolved === "dark" ? "light" : "dark"})`;
    }
    if (!reapplyStoredTint()) applyDefaultTint();
  };
  themeBtn?.addEventListener("click", () => setTheme(resolvedTheme() === "dark" ? "light" : "dark"));
  onThemeChange(paintThemeBtn);
  paintThemeBtn();

  // Sidebar collapse toggle (YouTube behavior).
  const sidebarToggle = document.getElementById("sidebar-toggle");
  const paintSidebarToggle = () => {
    const collapsed = document.documentElement.classList.contains("sidebar-collapsed");
    const ico = document.getElementById("sidebar-toggle-ico");
    if (ico) ico.innerHTML = icon(collapsed ? "chevronRight" : "chevronLeft", 18);
    if (sidebarToggle) {
      sidebarToggle.title = collapsed ? "Expand sidebar (Ctrl+B)" : "Collapse sidebar (Ctrl+B)";
      sidebarToggle.setAttribute("aria-label", collapsed ? "Expand sidebar" : "Collapse sidebar");
      sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
      const label = sidebarToggle.querySelector(".nav-label");
      if (label) label.textContent = collapsed ? "Expand" : "Collapse";
    }
  };
  paintSidebarToggle();
  sidebarToggle?.addEventListener("click", () => {
    const collapsed = document.documentElement.classList.toggle("sidebar-collapsed");
    try { localStorage.setItem("youtube.sidebar-state", collapsed ? "collapsed" : "expanded"); } catch { /* ignore */ }
    paintSidebarToggle();
  });
  document.getElementById("settings-btn")?.addEventListener("click", () => {
    location.hash = "#/settings";
  });

  // Brand click -> home.
  document.querySelector(".side-brand")?.addEventListener("click", (e) => {
    if (e.target.closest(".side-brand")) location.hash = "#/";
  });

  // Search box: open/close pill (YouTube behavior), suggestions dropdown, submit.
  const searchForm = document.getElementById("searchform");
  const searchToggle = document.getElementById("search-toggle");
  const searchCloseBtn = document.getElementById("search-close");
  if (searchToggle) searchToggle.innerHTML = icon("search", 18);
  if (searchCloseBtn) searchCloseBtn.innerHTML = icon("close", 14);
  const openSearch = () => {
    if (!searchForm) return;
    searchForm.classList.add("open");
    searchBox?.focus();
    searchBox?.select();
  };
  const closeSearch = () => {
    if (!searchForm) return;
    searchForm.classList.remove("open");
    if (suggestBox) suggestBox.hidden = true;
    searchBox?.blur();
  };
  searchToggle?.addEventListener("click", () => {
    if (searchForm?.classList.contains("open")) closeSearch();
    else openSearch();
  });
  if (searchForm && searchBox) {
    searchBox.setAttribute("placeholder", "Search YouTube…");
    let suggestTimer = null;
    let lastSuggestions = [];
    const hideSuggest = () => { if (suggestBox) suggestBox.hidden = true; };
    searchBox.addEventListener("input", () => {
      const q = searchBox.value.trim();
      clearTimeout(suggestTimer);
      if (!q) { hideSuggest(); return; }
      suggestTimer = setTimeout(async () => {
        try {
          lastSuggestions = await api.suggest(q);
        } catch {
          lastSuggestions = [];
        }
        if (!suggestBox) return;
        if (!lastSuggestions.length) { hideSuggest(); return; }
        suggestBox.innerHTML = lastSuggestions
          .map((s) => `<div class="yt-suggest-item" role="option">${escapeHtml(s)}</div>`)
          .join("");
        suggestBox.hidden = false;
        suggestBox.querySelectorAll(".yt-suggest-item").forEach((el) => {
          el.addEventListener("mousedown", (ev) => {
            ev.preventDefault();
            searchBox.value = el.textContent;
            hideSuggest();
            location.hash = `#/search/${encodeURIComponent(searchBox.value.trim())}`;
          });
        });
      }, 180);
    });
    searchBox.addEventListener("blur", () => setTimeout(hideSuggest, 120));
    searchForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const q = searchBox.value.trim();
      hideSuggest();
      if (q) location.hash = `#/search/${encodeURIComponent(q)}`;
    });
    searchCloseBtn?.addEventListener("click", () => {
      searchBox.value = "";
      hideSuggest();
      closeSearch();
    });
  }

  // Keyboard shortcuts (YouTube style).
  window.addEventListener("keydown", (e) => {
    if (e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.isContentEditable)) {
      if (e.key === "Escape") {
        if (suggestBox && !suggestBox.hidden) suggestBox.hidden = true;
        else if (e.target === searchBox) closeSearch();
        else e.target.blur();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openSearch();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
      e.preventDefault();
      sidebarToggle?.click();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
      e.preventDefault();
      themeBtn?.click();
    } else if ((e.ctrlKey || e.metaKey) && e.key === ",") {
      e.preventDefault();
      location.hash = "#/settings";
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r") {
      e.preventDefault();
      route();
    }
  });
}

// Download progress toasts.
function wireDownloadEvents() {
  if (!api || typeof api.onDownloadProgress !== "function") return;
  api.onDownloadProgress((p) => {
    const el = document.getElementById("yt-dl-progress");
    if (!el || !p) return;
    if (state.videoId && p.videoId && p.videoId !== state.videoId) return;
    const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
    el.textContent = p.total > 0 ? `Downloading… ${pct}%` : "Downloading…";
  });
  api.onDownloadDone((item) => {
    const el = document.getElementById("yt-dl-progress");
    if (el) el.textContent = `Downloaded: ${item && item.title ? item.title : ""}`;
    const btn = document.getElementById("yt-download");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Downloaded";
    }
  });
  api.onDownloadError((e) => {
    const el = document.getElementById("yt-dl-progress");
    if (el) el.textContent = `Download failed: ${e && e.error ? e.error : ""}`;
    const btn = document.getElementById("yt-download");
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Download";
    }
  });
}

// Bootstrap.
loadSettings();
wireShell();
wireDownloadEvents();
refreshStatus();
window.addEventListener("hashchange", route);
route();
