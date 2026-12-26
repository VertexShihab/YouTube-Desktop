// YouTube app shell (rounds 1-3): router, sidebar, topbar, search
// with suggestions + recent searches, account avatar/menu in the
// notch, offline chip with auto-retry, global toast/modal/menu
// layers (Esc + Ctrl+W), Ctrl+1..7 shortcuts, F11 whole-window
// fullscreen, settings sheet, poster backdrop from the hero /
// playing thumbnail.
//
// Routes:
//   #/                 Home feed
//   #/search/<query>   Search results
//   #/watch/<id>?t=&list=  Watch page (AniFam chrome, mini on leave)
//   #/shorts           Shorts portrait grid
//   #/subscriptions    Subscriptions feed
//   #/library?tab=     Library (history/playlists/liked/watchLater/yourVideos)
//   #/history          History
//   #/playlist/<id>    A playlist (Play all)
//   #/channel/<id>?tab=videos|shorts|playlists|about
//   #/downloads        Offline downloads
//   #/downloads/play/<id>  Offline playback (downloads queue)
//   #/profile          Google account page
//   #/settings         Settings sheet over the current page

import { icon, winGlyph } from "./icons.js";
import { setTheme, getTheme, resolvedTheme, onThemeChange } from "./theme.js";
import { applyDefaultTint, reapplyStoredTint, applyVideoAccent } from "./accent.js";
import "./themes.js"; // preset surfaces reapply at boot
import { state, loadSettings, setMaxHeight, setSponsorBlock, escapeHtml } from "./yt-state.js";
import {
  toast,
  openMenu,
  closeTopLayer,
  closeAllLayers,
  layerCount,
  shortcutAction,
  listRecentSearches,
  addRecentSearch,
  clearRecentSearches,
  OFFLINE_RETRY_DELAYS,
  applyReduceMotion,
  getPref,
  PREF_KEYS,
  initialDisc,
  paintPage,
} from "./yt-shell.js";
import { mountHome } from "./yt-home.js";
import { mountSearch } from "./yt-search.js";
import { mountWatch } from "./yt-watch.js";
import { mountLibrary, mountHistory, mountSubscriptions, mountPlaylist, mountShorts } from "./yt-library.js";
import { mountDownloads, mountOfflineWatch, noteDownloadProgress, noteDownloadDone, noteDownloadError } from "./yt-downloads.js";
import { installDiagnostics } from "./diagnostics.js";
import { mountChannel } from "./yt-channel.js";
import { mountProfile } from "./yt-profile.js";
import { openSettings, closeSettings, isSettingsOpen } from "./yt-settings.js";

const api = window.youtube;
const view = document.getElementById("view");
const searchBox = document.getElementById("searchbox");
const suggestBox = document.getElementById("suggest");

let activeCleanup = null; // cleanup of the current page (watch stop, hero timer…)
let routeToken = 0;
let lastHash = "#/";

function teardown(mini = false) {
  if (activeCleanup) {
    try { activeCleanup(mini); } catch { /* ignore */ }
    activeCleanup = null;
  }
}

function setNavActive(hash) {
  document.querySelectorAll("#nav a").forEach((a) => {
    const target = a.getAttribute("data-nav") || "";
    const active = target === "#/" ? hash === "#/" || hash === "" : hash.startsWith(target);
    a.classList.toggle("active", active);
  });
}

/* ------------------------------ account ----------------------------- */

/** Notch account chip: initial disc when signed in, guest glyph out. */
function paintAccount(status) {
  const account = document.getElementById("account");
  if (!account) return;
  const signedIn = !!(status && status.signedIn);
  account.classList.toggle("on", signedIn);
  account.innerHTML = signedIn
    ? initialDisc(status.channel || "YouTube", "ac-mini fallback")
    : `<span class="ac-mini guest">${icon("user", 16)}</span>`;
  account.title = signedIn ? status.channel || "Account" : "Sign in";
  account.setAttribute("aria-label", account.title);
}

async function refreshStatus() {
  try {
    const status = await api.status();
    state.signedIn = !!status.signedIn;
    state.channel = status.channel || null;
    paintAccount(status);
    return status;
  } catch {
    paintAccount({ signedIn: false });
    return { signedIn: false };
  }
}

async function doSignIn() {
  try {
    const status = await api.loginStart();
    state.signedIn = !!status.signedIn;
    state.channel = status.channel || null;
    paintAccount(status);
    toast(status.signedIn ? "Signed in" : "Sign-in was not completed");
  } catch (e) {
    toast(e?.message || "Sign-in failed");
  }
  await route();
}

async function doSignOut() {
  try {
    await api.logout();
  } catch { /* ignore */ }
  state.signedIn = false;
  state.channel = null;
  paintAccount({ signedIn: false });
  toast("Signed out");
  await route();
}

function openAccountMenu(anchor) {
  if (!state.signedIn) {
    doSignIn();
    return;
  }
  openMenu(anchor, [
    { label: state.channel || "Profile", icon: "user", hint: "Profile", onClick: () => { location.hash = "#/profile"; } },
    { label: "Library", icon: "bookmark", onClick: () => { location.hash = "#/library"; } },
    { label: "History", icon: "clock", onClick: () => { location.hash = "#/history"; } },
    { label: "Downloads", icon: "download", onClick: () => { location.hash = "#/downloads"; } },
    { label: "Settings", icon: "gear", hint: "Ctrl+,", onClick: () => openSettingsSheet() },
    { divider: true },
    { label: "Sign out", icon: "close", danger: true, onClick: () => doSignOut() },
  ]);
}

/* ------------------------------ settings ---------------------------- */

function settingsDeps() {
  return {
    youtube: api,
    state,
    appVersion: () => window.desktop?.appVersion?.() || Promise.resolve(""),
    onSignIn: (status) => {
      state.signedIn = !!status.signedIn;
      state.channel = status.channel || null;
      paintAccount(status);
      route();
    },
    onSignOut: () => {
      state.signedIn = false;
      state.channel = null;
      paintAccount({ signedIn: false });
      route();
    },
    setMaxHeight,
    setSponsorBlock,
    onBackupImported: () => { loadSettings(); applyReduceMotion(); },
    onSidebarToggle: (collapsed) => setSidebarCollapsed(collapsed),
    onReset: () => {
      setTheme("auto");
      setSidebarCollapsed(false);
      state.maxHeight = 1080;
      state.sponsorBlock = true;
      window.desktop?.setAutostart?.(false).catch(() => {});
      window.desktop?.setCloseToTray?.(false).catch(() => {});
    },
  };
}

function openSettingsSheet(page) {
  openSettings(settingsDeps(), page);
}

/* ------------------------------- router ----------------------------- */

async function route() {
  const hash = location.hash || "#/";
  // Settings is a sheet over the current page, not a page itself:
  // #/settings opens it and the hash returns to the page under it.
  if (hash === "#/settings" || hash.startsWith("#/settings?")) {
    openSettingsSheet();
    history.replaceState(null, "", lastHash === "#/settings" ? "#/" : lastHash);
    return;
  }
  const prevHash = lastHash;
  lastHash = hash;
  const token = ++routeToken;
  // Leaving a watch page for anywhere else drops the live session
  // into the mini card (playback continues); watch -> watch replaces
  // the session in mountWatch instead.
  const isPlayerRoute = (h) => h.startsWith("#/watch/") || h.startsWith("#/downloads/play/");
  const leavingWatch = isPlayerRoute(prevHash) && !isPlayerRoute(hash);
  teardown(leavingWatch);
  closeAllLayers();
  stopOfflineRetry();
  setNavActive(hash);
  const [pathPart, queryPart] = hash.slice(2).split("?");
  const parts = pathPart.split("/").filter(Boolean);
  const params = new URLSearchParams(queryPart || "");
  const page = parts[0] || "home";
  const arg = parts[1] ? decodeURIComponent(parts[1]) : "";
  view.scrollTop = 0;
  const isCurrent = () => token === routeToken;
  const onSave = async (videoId) => {
    try {
      await api.action({ kind: "addToWatchLater", videoId });
      toast("Saved to Watch later");
    } catch {
      toast("Sign in to save videos");
    }
  };

  if (page === "watch" && arg) {
    const controller = await mountWatch(view, arg, {
      youtube: api,
      startAt: Number(params.get("t")) || 0,
      listId: params.get("list") || "",
      onTitle: (details) => { document.title = `${details.title || "Watch"} — YouTube`; },
      onBackdrop: (video) => applyVideoAccent(video),
    });
    if (!isCurrent()) {
      controller?.stop?.();
      return;
    }
    activeCleanup = (mini) => controller?.stop?.({ mini: !!mini });
    paintPage(view);
    return;
  }
  document.title = "YouTube";
  let cleanup = null;
  if (page === "search") {
    await mountSearch(view, arg, { youtube: api });
  } else if (page === "subscriptions") {
    await mountSubscriptions(view, { youtube: api, onSignIn: doSignIn, onSave });
  } else if (page === "library") {
    await mountLibrary(view, { youtube: api, onSignIn: doSignIn, onSave }, params.get("tab") || "history");
  } else if (page === "history") {
    await mountHistory(view, { youtube: api, onSignIn: doSignIn, onSave });
  } else if (page === "playlist" && arg) {
    await mountPlaylist(view, arg, { youtube: api });
  } else if (page === "channel" && arg) {
    await mountChannel(view, arg, params.get("tab") || "videos", { youtube: api, onSave });
  } else if (page === "downloads" && arg === "play" && parts[2]) {
    const controller = await mountOfflineWatch(view, decodeURIComponent(parts[2]), {
      youtube: api,
      onTitle: (details) => { document.title = `${details.title || "Downloads"} — YouTube`; },
    });
    if (!isCurrent()) {
      controller?.stop?.();
      return;
    }
    activeCleanup = (mini) => controller?.stop?.({ mini: !!mini });
    paintPage(view);
    return;
  } else if (page === "downloads") {
    cleanup = await mountDownloads(view, { youtube: api });
  } else if (page === "profile") {
    await mountProfile(view, { youtube: api, onSignIn: doSignIn, onSignOut: () => refreshStatus() });
  } else if (page === "shorts") {
    await mountShorts(view, { youtube: api });
  } else {
    cleanup = await mountHome(view, {
      youtube: api,
      onSave,
      onHeroSlide: (video, thumb) => applyVideoAccent({ title: video.title, thumbnail: thumb }),
    });
  }
  if (!isCurrent()) {
    cleanup?.();
    return;
  }
  activeCleanup = cleanup;
  paintPage(view);
  armOfflineRetryIfNeeded();
}

/* ------------------------------- offline ---------------------------- */
// Offline chip in the topbar + auto-retry countdown on the offline
// state (AniFam round 14: 5/10/15/20/30s, ends on a newer route).

let offlineTimer = null;
let offlineCount = 0;

function paintNet() {
  const net = document.getElementById("net");
  if (net) net.hidden = navigator.onLine !== false;
}

function stopOfflineRetry() {
  if (offlineTimer !== null) {
    clearInterval(offlineTimer);
    offlineTimer = null;
  }
  offlineCount = 0;
}

function armOfflineRetryIfNeeded() {
  const line = view.querySelector("[data-retry-countdown]");
  if (!line) return;
  const delay = OFFLINE_RETRY_DELAYS[Math.min(offlineCount, OFFLINE_RETRY_DELAYS.length - 1)];
  let left = delay;
  const paint = () => {
    line.textContent = `Retrying in ${left}s…`;
  };
  paint();
  offlineTimer = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(offlineTimer);
      offlineTimer = null;
      offlineCount += 1;
      route();
    } else {
      paint();
    }
  }, 1000);
}

/* ------------------------------- sidebar ---------------------------- */

function setSidebarCollapsed(collapsed) {
  document.documentElement.classList.toggle("sidebar-collapsed", collapsed);
  try { localStorage.setItem("youtube.sidebar-state", collapsed ? "collapsed" : "expanded"); } catch { /* ignore */ }
  paintSidebarToggle();
}

function paintSidebarToggle() {
  const collapsed = document.documentElement.classList.contains("sidebar-collapsed");
  const ico = document.getElementById("sidebar-toggle-ico");
  if (ico) ico.innerHTML = icon(collapsed ? "chevronRight" : "chevronLeft", 18);
  const toggle = document.getElementById("sidebar-toggle");
  if (toggle) {
    toggle.title = collapsed ? "Expand sidebar (Ctrl+B)" : "Collapse sidebar (Ctrl+B)";
    toggle.setAttribute("aria-label", collapsed ? "Expand sidebar" : "Collapse sidebar");
    toggle.setAttribute("aria-expanded", String(!collapsed));
    const label = toggle.querySelector(".nav-label");
    if (label) label.textContent = collapsed ? "Expand" : "Collapse";
  }
}

/* ------------------------------ shell wiring ------------------------ */

function wireShell() {
  document.getElementById("nav-back")?.addEventListener("click", () => history.back());
  document.getElementById("nav-fwd")?.addEventListener("click", () => history.forward());
  document.getElementById("nav-reload")?.addEventListener("click", () => route());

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
  document.getElementById("account")?.addEventListener("click", (e) => openAccountMenu(e.currentTarget));

  // Theme button flips dark/light; Auto lives in Settings.
  const themeBtn = document.getElementById("theme-btn");
  const paintThemeBtn = () => {
    const resolved = resolvedTheme();
    if (themeBtn) {
      themeBtn.innerHTML = icon(resolved === "dark" ? "sun" : "moon", 16);
      themeBtn.title = `Theme: ${getTheme()} (${resolved}) — click or Ctrl+D for ${resolved === "dark" ? "light" : "dark"}`;
    }
    if (!reapplyStoredTint()) applyDefaultTint();
  };
  themeBtn?.addEventListener("click", () => setTheme(resolvedTheme() === "dark" ? "light" : "dark"));
  onThemeChange(paintThemeBtn);
  paintThemeBtn();

  paintSidebarToggle();
  document.getElementById("sidebar-toggle")?.addEventListener("click", () => {
    setSidebarCollapsed(!document.documentElement.classList.contains("sidebar-collapsed"));
  });
  document.getElementById("settings-btn")?.addEventListener("click", () => {
    if (isSettingsOpen()) closeSettings();
    else openSettingsSheet();
  });
  document.querySelector(".side-brand")?.addEventListener("click", () => {
    location.hash = "#/";
  });

  wireSearch();
  wireKeyboard();
  paintNet();
  window.addEventListener("online", () => {
    paintNet();
    toast("Back online");
    route();
  });
  window.addEventListener("offline", paintNet);
}

/* -------------------------------- search ---------------------------- */

let openSearchFn = () => {};
let closeSearchFn = () => {};

function wireSearch() {
  const searchForm = document.getElementById("searchform");
  const searchToggle = document.getElementById("search-toggle");
  const searchCloseBtn = document.getElementById("search-close");
  if (searchToggle) searchToggle.innerHTML = icon("search", 18);
  if (searchCloseBtn) searchCloseBtn.innerHTML = icon("close", 14);
  const hideSuggest = () => { if (suggestBox) suggestBox.hidden = true; };
  openSearchFn = () => {
    if (!searchForm) return;
    searchForm.classList.add("open");
    searchBox?.focus();
    searchBox?.select();
    if (!searchBox?.value.trim()) showRecent();
  };
  closeSearchFn = () => {
    if (!searchForm) return;
    searchForm.classList.remove("open");
    hideSuggest();
    searchBox?.blur();
  };
  searchToggle?.addEventListener("click", () => {
    if (searchForm?.classList.contains("open")) closeSearchFn();
    else openSearchFn();
  });
  if (!searchForm || !searchBox) return;

  const goSearch = (q) => {
    const query = String(q || "").trim();
    if (!query) return;
    addRecentSearch(query);
    hideSuggest();
    location.hash = `#/search/${encodeURIComponent(query)}`;
  };

  function showRecent() {
    const recent = listRecentSearches();
    if (!suggestBox || !recent.length) {
      hideSuggest();
      return;
    }
    suggestBox.innerHTML =
      `<div class="yt-suggest-head"><span>Recent searches</span><button type="button" class="yt-suggest-clear">Clear</button></div>` +
      recent
        .map(
          (s) =>
            `<div class="yt-suggest-item" role="option"><span class="yt-suggest-ico">${icon("clock", 15)}</span><span>${escapeHtml(s)}</span></div>`
        )
        .join("");
    suggestBox.hidden = false;
    suggestBox.querySelector(".yt-suggest-clear")?.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
      clearRecentSearches();
      hideSuggest();
    });
    suggestBox.querySelectorAll(".yt-suggest-item").forEach((el) => {
      el.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        searchBox.value = el.textContent.trim();
        goSearch(searchBox.value);
      });
    });
  }

  let suggestTimer = null;
  searchBox.addEventListener("focus", () => {
    if (!searchBox.value.trim()) showRecent();
  });
  searchBox.addEventListener("input", () => {
    const q = searchBox.value.trim();
    clearTimeout(suggestTimer);
    if (!q) {
      showRecent();
      return;
    }
    suggestTimer = setTimeout(async () => {
      let suggestions = [];
      try {
        suggestions = await api.suggest(q);
      } catch {
        suggestions = [];
      }
      if (!suggestBox || searchBox.value.trim() !== q) return;
      if (!suggestions.length) {
        hideSuggest();
        return;
      }
      suggestBox.innerHTML = suggestions
        .map(
          (s) =>
            `<div class="yt-suggest-item" role="option"><span class="yt-suggest-ico">${icon("search", 15)}</span><span>${escapeHtml(s)}</span></div>`
        )
        .join("");
      suggestBox.hidden = false;
      suggestBox.querySelectorAll(".yt-suggest-item").forEach((el) => {
        el.addEventListener("mousedown", (ev) => {
          ev.preventDefault();
          searchBox.value = el.textContent.trim();
          goSearch(searchBox.value);
        });
      });
    }, 180);
  });
  searchBox.addEventListener("blur", () => setTimeout(hideSuggest, 120));
  searchForm.addEventListener("submit", (e) => {
    e.preventDefault();
    goSearch(searchBox.value);
  });
  searchCloseBtn?.addEventListener("click", () => {
    searchBox.value = "";
    hideSuggest();
    closeSearchFn();
  });
}

/* ------------------------------- keyboard --------------------------- */

function wireKeyboard() {
  window.addEventListener("keydown", (e) => {
    const inField =
      e.target && (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT" || e.target.isContentEditable);
    if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Esc layers: menu/modal/settings first, then suggestions,
      // then the search pill, then blur the field.
      if (closeTopLayer()) {
        e.preventDefault();
        return;
      }
      if (suggestBox && !suggestBox.hidden) {
        suggestBox.hidden = true;
        e.preventDefault();
        return;
      }
      if (e.target === searchBox) {
        closeSearchFn();
        e.preventDefault();
        return;
      }
      if (inField) e.target.blur();
      return;
    }
    const action = shortcutAction(e);
    if (!action) return;
    // Ctrl/Cmd combos and F11 are shell shortcuts, not typing, so
    // they work from inside fields too (AniFam app.js).
    e.preventDefault();
    if (action.startsWith("nav:")) {
      location.hash = action.slice(4);
    } else if (action === "settings") {
      if (isSettingsOpen()) closeSettings();
      else openSettingsSheet();
    } else if (action === "theme") {
      setTheme(resolvedTheme() === "dark" ? "light" : "dark");
    } else if (action === "reload") {
      route();
    } else if (action === "sidebar") {
      setSidebarCollapsed(!document.documentElement.classList.contains("sidebar-collapsed"));
    } else if (action === "search") {
      openSearchFn();
    } else if (action === "close-layer") {
      // Ctrl+W closes the top layer; with none open it does nothing
      // (never closes the window).
      closeTopLayer();
    } else if (action === "fullscreen") {
      // F11 whole-window fullscreen; Rust restores size/position.
      window.desktop?.windowToggleFullscreen?.().catch(() => {});
    }
  });
}

/* ---------------------------- download events ----------------------- */

function wireDownloadEvents() {
  if (!api || typeof api.onDownloadProgress !== "function") return;
  api.onDownloadProgress((p) => {
    noteDownloadProgress(p);
    const el = document.getElementById("yt-dl-progress");
    if (!el || !p) return;
    if (state.videoId && p.videoId && p.videoId !== state.videoId) return;
    const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
    el.textContent = p.total > 0 ? `Downloading… ${pct}%` : "Downloading…";
  });
  api.onDownloadDone((item) => {
    noteDownloadDone(item);
    const el = document.getElementById("yt-dl-progress");
    if (el) el.textContent = `Downloaded: ${item && item.title ? item.title : ""}`;
    const btn = document.getElementById("yt-download");
    if (btn) {
      btn.disabled = false;
      const label = btn.querySelector(".wp-pill-label");
      if (label) label.textContent = "Downloaded";
    }
    toast(`Downloaded: ${item && item.title ? item.title : "video"}`);
  });
  api.onDownloadError((e) => {
    noteDownloadError(e);
    const el = document.getElementById("yt-dl-progress");
    if (el) el.textContent = `Download failed: ${e && e.error ? e.error : ""}`;
    const btn = document.getElementById("yt-download");
    if (btn) {
      btn.disabled = false;
      const label = btn.querySelector(".wp-pill-label");
      if (label) label.textContent = "Download";
    }
    toast("Download failed");
  });
}

/* ------------------------------- bootstrap -------------------------- */

installDiagnostics();
loadSettings();
applyReduceMotion();
// Re-apply stored general prefs to the backend (autostart/tray are
// Rust-side state; the stored preference is the source of truth).
if (getPref(PREF_KEYS.autostart)) window.desktop?.setAutostart?.(true).catch(() => {});
if (getPref(PREF_KEYS.closeToTray)) window.desktop?.setCloseToTray?.(true).catch(() => {});
wireShell();
wireDownloadEvents();
refreshStatus();
window.addEventListener("hashchange", route);
route();

// Exposed for the live-use test harness (layer count only).
window.__ytShell = { layerCount, toast };
