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
//   #/shorts[/<id>]    Shorts snap player (seedless, or seeded by a Short)
//   #/subscriptions    Channel row + subscription videos feed
//   #/subscriptions/channels  All subscribed channels (See all)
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
import { applyDefaultTint, reapplyStoredTint, applyVideoAccent, samplePosterMeta, setTint, setBackdrop } from "./accent.js";
import "./themes.js"; // preset surfaces reapply at boot
import {
  state, loadSettings, setMaxHeight, setSponsorBlock, escapeHtml,
  installQueueGlobal, isIncognito, setIncognito, suggestionCache,
  readSessionState, writeSessionState, markSessionClean, crashedSession,
  markStartup,
} from "./yt-state.js";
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
  autoCheckForUpdates,
  confirmModal,
} from "./yt-shell.js";
import { mountHome, clearHomeSession } from "./yt-home.js";
import { installDiagnostics } from "./diagnostics.js";
import { createScrollStore, classifyNavigation } from "./yt-cache.js";

// Route modules load on first navigation (and warm at idle after
// boot), so startup parses the shell + home only. Settings and
// downloads have shell-level entry points, wrapped below.
const loadSearch = () => import("./yt-search.js");
const loadWatch = () => import("./yt-watch.js");
const loadLibrary = () => import("./yt-library.js");
const loadDownloads = () => import("./yt-downloads.js");
const loadShorts = () => import("./yt-shorts.js");
const loadSubscriptions = () => import("./yt-subscriptions.js");
const loadChannel = () => import("./yt-channel.js");
const loadProfile = () => import("./yt-profile.js");
let settingsMod = null;
let settingsLoading = null;
function loadSettingsMod() {
  if (!settingsLoading) {
    settingsLoading = import("./yt-settings.js").then((mod) => {
      settingsMod = mod;
      return mod;
    });
  }
  return settingsLoading;
}
function closeSettings() {
  settingsMod?.closeSettings();
}
function isSettingsOpen() {
  return settingsMod ? settingsMod.isSettingsOpen() : false;
}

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
// Aeri profile system: the notch button is the account photo (or
// the name's initial, or a guest glyph signed out); clicking opens
// the account menu — header with photo/name/handle, profile and
// library shortcuts, channel switch when the Google account has
// more than one channel, settings, sign out. Name/photo/channels
// come from yt_account (account_menu + accounts_list).

function paintAccount() {
  const account = document.getElementById("account");
  if (!account) return;
  const signedIn = !!state.signedIn;
  const info = state.account;
  account.classList.toggle("on", signedIn);
  if (signedIn && info?.photo) {
    account.innerHTML = `<img class="ac-mini" src="${escapeHtml(info.photo)}" alt="" />`;
  } else if (signedIn) {
    account.innerHTML = initialDisc(info?.name || "YouTube", "ac-mini fallback");
  } else {
    account.innerHTML = `<span class="ac-mini guest">${icon("user", 16)}</span>`;
  }
  account.title = signedIn ? info?.name || "Account" : "Sign in";
  account.setAttribute("aria-label", account.title);
}

function paintIncognito() {
  document.body.classList.toggle("incognito", isIncognito());
  const chip = document.getElementById("incognito-chip");
  if (chip) chip.hidden = !isIncognito();
}
function toggleIncognito() {
  const on = setIncognito(!isIncognito());
  paintIncognito();
  toast(on ? "Incognito on — nothing will be recorded" : "Incognito off");
  clearHomeSession();
  route({ freshScroll: true });
}

/* Account disk copy: the notch paints the last known photo/name in
   the first frame instead of guest -> photo swapping after the
   status round trip. Refreshed/cleared by refreshStatus below. */
const ACCOUNT_DISK_KEY = "youtube.account-disk.v1";
function paintAccountFromDisk() {
  try {
    const data = JSON.parse(localStorage.getItem(ACCOUNT_DISK_KEY) || "null");
    if (data?.photo || data?.name) {
      state.signedIn = true;
      state.account = data;
      paintAccount();
    }
  } catch { /* best-effort */ }
}
function writeAccountDisk() {
  try {
    if (state.signedIn && state.account) {
      const { name, handle, photo } = state.account;
      localStorage.setItem(ACCOUNT_DISK_KEY, JSON.stringify({ name, handle, photo }));
    } else {
      localStorage.removeItem(ACCOUNT_DISK_KEY);
    }
  } catch { /* best-effort */ }
}

async function refreshAccount() {
  if (!state.signedIn || !api.account) {
    state.account = null;
    paintAccount();
    return null;
  }
  try {
    const info = await api.account();
    state.account = info?.signedIn ? info : null;
    if (info?.name) state.channel = info.name;
  } catch {
    state.account = null; // menu still works with the initial disc
  }
  paintAccount();
  return state.account;
}

async function refreshStatus() {
  try {
    const status = await api.status();
    state.signedIn = !!status.signedIn;
    paintAccount();
    await refreshAccount();
    return status;
  } catch {
    state.signedIn = false;
    state.account = null;
    paintAccount();
    writeAccountDisk();
    return { signedIn: false };
  }
  writeAccountDisk();
}

async function doSignIn() {
  try {
    const status = await api.loginStart();
    state.signedIn = !!status.signedIn;
    paintAccount();
    if (state.signedIn) await refreshAccount();
    toast(status.signedIn ? "Signed in" : "Sign-in was not completed");
  } catch (e) {
    toast(e?.message || "Sign-in failed");
  }
  clearHomeSession();
  await route({ freshScroll: true });
}

async function doSignOut() {
  try {
    await api.logout();
  } catch { /* ignore */ }
  state.signedIn = false;
  state.channel = null;
  state.account = null;
  paintAccount();
  toast("Signed out");
  clearHomeSession();
  await route({ freshScroll: true });
}

async function doSwitchChannel(channel) {
  try {
    const info = await api.switchChannel(channel.pageId ?? null);
    state.account = info?.signedIn ? info : state.account;
    if (info?.name) state.channel = info.name;
    paintAccount();
    toast(`Switched to ${channel.name}`);
  } catch (e) {
    toast(e?.message || "Could not switch channel");
  }
  clearHomeSession();
  await route({ freshScroll: true });
}

function openAccountMenu(anchor) {
  if (!state.signedIn) {
    openMenu(anchor, [
      { header: { name: "You're not signed in", sub: "Sign in for your feed, subscriptions and history" } },
      { label: "Sign in with Google", icon: "user", onClick: () => doSignIn() },
      { label: isIncognito() ? "Turn off incognito" : "Turn on incognito", icon: "shield", hint: isIncognito() ? "On" : "", onClick: () => toggleIncognito() },
      { label: "Settings", icon: "gear", hint: "Ctrl+,", onClick: () => openSettingsSheet() },
    ], { width: 300 });
    return;
  }
  const info = state.account || {};
  const items = [
    {
      header: {
        name: info.name || "YouTube account",
        sub: info.handle || info.email || "Signed in with Google",
        photo: info.photo || "",
      },
    },
    { label: "Profile", icon: "user", onClick: () => { location.hash = "#/profile"; } },
    { label: "Library", icon: "bookmark", onClick: () => { location.hash = "#/library"; } },
    { label: "History", icon: "clock", onClick: () => { location.hash = "#/history"; } },
    { label: "Downloads", icon: "download", onClick: () => { location.hash = "#/downloads"; } },
    { label: isIncognito() ? "Turn off incognito" : "Turn on incognito", icon: "shield", hint: isIncognito() ? "On" : "", onClick: () => toggleIncognito() },
    { label: "Settings", icon: "gear", hint: "Ctrl+,", onClick: () => openSettingsSheet() },
  ];
  const channels = Array.isArray(info.channels) ? info.channels : [];
  if (channels.length > 1) {
    items.push({ divider: true }, { section: "Switch channel" });
    for (const ch of channels) {
      items.push({
        label: ch.name,
        icon: ch.selected ? "check" : "switchAccount",
        hint: ch.selected ? "Current" : ch.handle || (ch.hasChannel ? "" : "No channel"),
        onClick: () => { if (!ch.selected) doSwitchChannel(ch); },
      });
    }
  }
  items.push({ divider: true }, { label: "Sign out", icon: "logOut", danger: true, onClick: () => doSignOut() });
  openMenu(anchor, items, { width: 300 });
}

/* ------------------------------ settings ---------------------------- */

function settingsDeps() {
  return {
    youtube: api,
    state,
    appVersion: () => window.desktop?.appVersion?.() || Promise.resolve(""),
    onSignIn: async (status) => {
      state.signedIn = !!status.signedIn;
      paintAccount();
      await refreshAccount();
      clearHomeSession();
      route({ freshScroll: true });
    },
    onSignOut: () => {
      state.signedIn = false;
      state.channel = null;
      state.account = null;
      paintAccount();
      clearHomeSession();
      route({ freshScroll: true });
    },
    onSwitchChannel: () => refreshStatus(),
    setMaxHeight,
    setSponsorBlock,
    onBackupImported: () => { loadSettings(); applyReduceMotion(); },
    onIncognitoToggle: () => { paintIncognito(); clearHomeSession(); },
    onDataImported: () => { clearHomeSession(); },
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
  loadSettingsMod()
    .then((mod) => mod.openSettings(settingsDeps(), page))
    .catch(() => toast("Settings could not load"));
}

/* ------------------------------- router ----------------------------- */

/* Scroll restore: positions are remembered per hash. Only
   back/forward (popstate) restores; a fresh navigation click
   starts at the top, and a same-hash re-route (reload, online
   retry) preserves the place. Page data comes from the bridge
   SWR cache / home session, so back paints instantly. */
const scrollStore = createScrollStore();
let popstatePending = false;
let routing = false;
let restoringScroll = false; // suppress store saves mid-restore
let cancelScrollRestore = null;

async function route(opts = {}) {
  routing = true;
  try {
    await routeInner(opts);
  } finally {
    routing = false;
  }
}

/* Home hero accent: sample the palette first, then paint tint +
   backdrop once. applyVideoAccent paints a synchronous fallback
   tint and replaces it when sampling lands, so the whole page
   recoloured twice on first load (and again on the hi-res thumb
   callback). Coalesced per slide; a newer slide supersedes. */
let heroAccentSeq = 0;
let heroAccentKey = "";
function applyHeroAccent(video, thumb) {
  const key = `${video?.id || ""}|${thumb || ""}`;
  if (!thumb || key === heroAccentKey) return;
  heroAccentKey = key;
  const seq = ++heroAccentSeq;
  samplePosterMeta(thumb, { title: video?.title || "" })
    .then((palette) => {
      if (seq !== heroAccentSeq || !palette) return;
      setBackdrop(thumb);
      setTint(palette.accent, palette);
    })
    .catch(() => {});
}

async function routeInner(opts = {}) {
  const hash = location.hash || "#/";
  // Settings is a sheet over the current page, not a page itself:
  // #/settings opens it and the hash returns to the page under it.
  if (hash === "#/settings" || hash.startsWith("#/settings?")) {
    openSettingsSheet();
    history.replaceState(null, "", lastHash === "#/settings" ? "#/" : lastHash);
    return;
  }
  const prevHash = lastHash;
  const navKind = opts.freshScroll
    ? "fresh"
    : classifyNavigation({ viaPopstate: !!opts.viaPopstate, hash, lastHash: prevHash });
  cancelScrollRestore?.();
  // Remember where the outgoing page was scrolled to.
  scrollStore.save(prevHash, view.scrollTop);
  const restoreTop =
    navKind === "restore"
      ? scrollStore.get(hash)
      : navKind === "preserve"
        ? view.scrollTop
        : null;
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
  const restoreScroll = () => {
    if (restoreTop === null || !isCurrent()) return;
    // Home restores by card anchor (exact card + offset); the
    // stored pixel position no longer maps to that card after
    // model-HTML re-materialisation, so do not overwrite it.
    if (activeCleanup?.scrollRestored) return;
    cancelScrollRestore?.();
    // Late layout (async shelves, thumbs, virtual-window spacers,
    // content-visibility estimates) can clamp the first set before
    // the page reaches full height, and one rAF was not enough:
    // re-apply over a short window until the position sticks.
    // Any real user scroll input cancels at once, and store saves
    // are suppressed meanwhile so an intermediate clamped value
    // cannot overwrite the remembered position for the next back.
    let cancelled = false;
    const timers = [];
    const finish = () => {
      cancelled = true;
      restoringScroll = false;
      for (const t of timers) clearTimeout(t);
      for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
        view.removeEventListener(type, finish);
      }
      if (cancelScrollRestore === finish) cancelScrollRestore = null;
    };
    cancelScrollRestore = finish;
    restoringScroll = true;
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      view.addEventListener(type, finish, { passive: true });
    }
    const apply = () => {
      if (cancelled || !isCurrent()) return;
      if (Math.abs(view.scrollTop - restoreTop) > 1) view.scrollTop = restoreTop;
    };
    apply();
    requestAnimationFrame(apply);
    for (const delay of [60, 180, 400]) timers.push(setTimeout(apply, delay));
    timers.push(setTimeout(finish, 450));
  };
  const onSave = async (videoId) => {
    try {
      await api.action({ kind: "addToWatchLater", videoId });
      toast("Saved to Watch later");
    } catch {
      toast("Sign in to save videos");
    }
  };

  if (page === "watch" && arg) {
    const { mountWatch } = await loadWatch();
    if (!isCurrent()) return;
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
    restoreScroll();
    return;
  }
  document.title = "YouTube";
  let cleanup = null;
  if (page === "search") {
    const { mountSearch } = await loadSearch();
    if (!isCurrent()) return;
    await mountSearch(view, arg, { youtube: api });
  } else if (page === "subscriptions") {
    const { mountSubscriptionsPage, mountAllChannels } = await loadSubscriptions();
    if (!isCurrent()) return;
    cleanup = arg === "channels"
      ? await mountAllChannels(view, { youtube: api, onSignIn: doSignIn, onSave })
      : await mountSubscriptionsPage(view, { youtube: api, onSignIn: doSignIn, onSave });
  } else if (page === "library") {
    const { mountLibrary } = await loadLibrary();
    if (!isCurrent()) return;
    await mountLibrary(view, { youtube: api, onSignIn: doSignIn, onSave }, params.get("tab") || "");
  } else if (page === "history") {
    const { mountHistory } = await loadLibrary();
    if (!isCurrent()) return;
    await mountHistory(view, { youtube: api, onSignIn: doSignIn, onSave });
  } else if (page === "playlist" && arg) {
    const { mountPlaylist } = await loadLibrary();
    if (!isCurrent()) return;
    await mountPlaylist(view, arg, { youtube: api });
  } else if (page === "channel" && arg) {
    const { mountChannel } = await loadChannel();
    if (!isCurrent()) return;
    await mountChannel(view, arg, params.get("tab") || "videos", { youtube: api, onSave });
  } else if (page === "downloads" && arg === "play" && parts[2]) {
    const { mountOfflineWatch } = await loadDownloads();
    if (!isCurrent()) return;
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
    restoreScroll();
    return;
  } else if (page === "downloads") {
    const { mountDownloads } = await loadDownloads();
    if (!isCurrent()) return;
    cleanup = await mountDownloads(view, { youtube: api });
  } else if (page === "profile") {
    const { mountProfile } = await loadProfile();
    if (!isCurrent()) return;
    await mountProfile(view, { youtube: api, onSignIn: doSignIn, onSignOut: () => refreshStatus(), onSwitchChannel: () => refreshStatus(), onIncognitoToggle: () => { paintIncognito(); clearHomeSession(); } });
  } else if (page === "shorts") {
    const { mountShortsPlayer } = await loadShorts();
    if (!isCurrent()) return;
    cleanup = await mountShortsPlayer(view, { youtube: api, seedId: arg || "" });
  } else {
    cleanup = await mountHome(view, {
      youtube: api,
      signedIn: state.signedIn,
      onSave,
      isCurrent,
      restoreScroll: restoreTop !== null,
      forceRefresh: !!opts.forceRefresh,
      onHeroSlide: (video, thumb) => applyHeroAccent(video, thumb),
    });
  }
  if (!isCurrent()) {
    cleanup?.();
    return;
  }
  activeCleanup = cleanup;
  paintPage(view);
  restoreScroll();
  armOfflineRetryIfNeeded();
}

/* Explicit reload / back-online / offline retry: drop cached
   page reads first so the re-route really refetches, keeping the
   scroll place. */
async function reloadRoute() {
  try { await api.invalidateCache?.(); } catch { /* ignore */ }
  route({ forceRefresh: true });
}

/* Idle warm-up: route modules deferred at startup parse here,
   after first paint, so first navigation to them is instant. */
function scheduleWarm() {
  const idle =
    typeof window.requestIdleCallback === "function"
      ? (fn) => window.requestIdleCallback(fn, { timeout: 3000 })
      : (fn) => setTimeout(fn, 1500);
  idle(() => {
    loadWatch().catch(() => {});
    loadLibrary().catch(() => {});
    loadSearch().catch(() => {});
    loadShorts().catch(() => {});
    loadSubscriptions().catch(() => {});
    idle(() => {
      loadSettingsMod().catch(() => {});
      loadDownloads().catch(() => {});
      loadChannel().catch(() => {});
      loadProfile().catch(() => {});
    });
  });
}

/* ------------------------------- offline ---------------------------- */
// Offline chip in the topbar + auto-retry countdown on the offline
// state (AniFam round 14: 5/10/15/20/30s, ends on a newer route).

let offlineTimer = null;
let offlineCount = 0;

function paintNet() {
  const offline = navigator.onLine === false;
  state.offline = offline;
  document.body.classList.toggle("offline", offline);
  const net = document.getElementById("net");
  if (net) net.hidden = !offline;
  const banner = document.getElementById("offline-banner");
  if (banner) banner.hidden = !offline;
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
      reloadRoute();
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
  document.getElementById("nav-reload")?.addEventListener("click", () => reloadRoute());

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
    reloadRoute();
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
    const recent = isIncognito() ? [] : listRecentSearches();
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
      el.addEventListener("pointerenter", () => warmSearch(el.textContent.trim()));
    });
  }

  // Hovering a suggestion warms that search's results + thumbs, so
  // the click paints instantly instead of skeleton -> blank art.
  const warmSearch = (q) => {
    if (!q) return;
    loadSearch().then((m) => m.prefetchSearch?.(api, q)).catch(() => {});
  };

  let suggestTimer = null;
  let suggestGen = 0;
  let suggestAbort = null;
  const paintSuggestions = (suggestions) => {
    if (!suggestBox) return;
    if (!suggestions.length) {
      hideSuggest();
      return;
    }
    suggestBox.innerHTML = suggestions
      .map(
        (item) =>
          `<div class="yt-suggest-item" role="option"><span class="yt-suggest-ico">${icon("search", 15)}</span><span>${escapeHtml(item)}</span></div>`
      )
      .join("");
    suggestBox.hidden = false;
    suggestBox.querySelectorAll(".yt-suggest-item").forEach((el) => {
      el.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        searchBox.value = el.textContent.trim();
        goSearch(searchBox.value);
      });
      el.addEventListener("pointerenter", () => warmSearch(el.textContent.trim()));
    });
  };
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
    // Cached suggestions paint at once; a fresh query aborts and
    // supersedes the previous request (generation guard, since the
    // backend invoke itself cannot be aborted).
    const cached = suggestionCache.get(q);
    if (cached) paintSuggestions(cached);
    suggestTimer = setTimeout(async () => {
      const gen = ++suggestGen;
      suggestAbort?.abort();
      suggestAbort = typeof AbortController !== "undefined" ? new AbortController() : null;
      let suggestions = [];
      try {
        suggestions = await api.suggest(q, { signal: suggestAbort?.signal });
      } catch {
        suggestions = [];
      }
      if (gen !== suggestGen || !suggestBox || searchBox.value.trim() !== q) return;
      if (Array.isArray(suggestions)) suggestionCache.set(q, suggestions);
      paintSuggestions(Array.isArray(suggestions) ? suggestions : []);
    }, cached ? 60 : 180);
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
      reloadRoute();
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

let downloadsMod = null;
let downloadsLoading = null;
function noteDownload(name, arg) {
  if (downloadsMod) {
    downloadsMod[name]?.(arg);
    return;
  }
  if (!downloadsLoading) {
    downloadsLoading = loadDownloads()
      .then((mod) => {
        downloadsMod = mod;
        return mod;
      })
      .catch(() => null);
  }
  downloadsLoading.then((mod) => mod?.[name]?.(arg));
}

function wireDownloadEvents() {
  if (!api || typeof api.onDownloadProgress !== "function") return;
  api.onDownloadProgress((p) => {
    noteDownload("noteDownloadProgress", p);
    const el = document.getElementById("yt-dl-progress");
    if (!el || !p) return;
    if (state.videoId && p.videoId && p.videoId !== state.videoId) return;
    const pct = p.total > 0 ? Math.round((p.done / p.total) * 100) : 0;
    el.textContent = p.total > 0 ? `Downloading… ${pct}%` : "Downloading…";
  });
  api.onDownloadDone((item) => {
    noteDownload("noteDownloadDone", item);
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
    noteDownload("noteDownloadError", e);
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

markStartup("boot");
installDiagnostics();
/* Native context menu suppressed in boot.js (first paint, every
   surface); PiP window suppresses in pip.js. */
loadSettings();
installQueueGlobal();
applyReduceMotion();
paintIncognito();
// Re-apply stored general prefs to the backend (autostart/tray are
// Rust-side state; the stored preference is the source of truth).
if (getPref(PREF_KEYS.autostart)) window.desktop?.setAutostart?.(true).catch(() => {});
if (getPref(PREF_KEYS.closeToTray)) window.desktop?.setCloseToTray?.(true).catch(() => {});
paintAccountFromDisk();
wireShell();
/* Any Short card (home shelf, channel Shorts tab, search) opens the
   Shorts snap player seeded with that Short, not the watch page.
   The card's own menu button keeps its menu. */
document.addEventListener("click", (e) => {
  const card = e.target.closest?.("a.yt-short-card");
  if (!card || e.target.closest("[data-card-menu]")) return;
  const id = card.dataset.videoId;
  if (!id) return;
  e.preventDefault();
  location.hash = `#/shorts/${encodeURIComponent(id)}`;
});
wireDownloadEvents();
/* Earliest watch intent: pointerdown on any watch link parses the
   watch module before the click navigates (idle warm may not have
   run yet on a fast first click). */
document.addEventListener("pointerdown", (e) => {
  if (e.target.closest?.('a[href^="#/watch/"]')) loadWatch().catch(() => {});
}, { passive: true });
wireScrollBlur();
refreshStatus();
markStartup("shell-wired");
window.addEventListener("popstate", () => {
  popstatePending = true;
});
window.addEventListener("hashchange", () => {
  const viaPopstate = popstatePending;
  popstatePending = false;
  route({ viaPopstate });
});
view.addEventListener(
  "scroll",
  () => {
    if (!routing && !restoringScroll) scrollStore.save(lastHash, view.scrollTop);
  },
  { passive: true }
);

/* Scroll blur-off (Speed 13): while scrolling, body.is-scrolling
   pauses the glass blur layers (styles-glass.css) and the settings
   sheet drops its backdrop blur (.stg-scrolling, styles-settings.css);
   both restore 140 ms after scrolling stops. */
function wireScrollBlur() {
  let viewTimer = null;
  let liftRaf = 0;
  const topbar = document.getElementById("topbar");
  view.addEventListener(
    "scroll",
    () => {
      document.body.classList.add("is-scrolling");
      clearTimeout(viewTimer);
      viewTimer = setTimeout(() => document.body.classList.remove("is-scrolling"), 140);
      /* Integrated title bar (AniFam Round 90): no fill at rest, the
         frost fades in behind the row once the page scrolls under
         it and melts out below — never a strip edge. This toggle
         was missing here, so scrolled content slid under a fully
         transparent bar and the title bar read as separate. */
      if (!liftRaf) {
        liftRaf = requestAnimationFrame(() => {
          liftRaf = 0;
          topbar?.classList.toggle("lifted", view.scrollTop > 6);
        });
      }
    },
    { passive: true }
  );
  let sheetTimer = null;
  document.addEventListener(
    "scroll",
    (e) => {
      const sheet = e.target?.closest?.(".stg-sheet");
      if (!sheet) return;
      sheet.classList.add("stg-scrolling");
      clearTimeout(sheetTimer);
      sheetTimer = setTimeout(() => sheet.classList.remove("stg-scrolling"), 140);
    },
    { passive: true, capture: true }
  );
}

/* Crash recovery (Speed 26, frontend): persist route + video +
   position every 5 s and on route change; a clean unload marks
   the session clean. A previous session without that mark is
   offered for restore once, after first paint. */
const previousSession = crashedSession(readSessionState());
function persistSession() {
  const video = document.getElementById("video");
  writeSessionState({
    route: location.hash || "#/",
    videoId: state.videoId || null,
    position: video && !video.paused ? video.currentTime || 0 : undefined,
    title: document.title || "",
    cleanUnload: false,
  });
}
persistSession();
setInterval(persistSession, 5000);
window.addEventListener("hashchange", persistSession);
window.addEventListener("pagehide", () => markSessionClean());
window.addEventListener("beforeunload", () => markSessionClean());

route().then(() => {
  markStartup("first-route");
  // Backend startup mark after the first painted frame (double rAF
  // so the route DOM has actually reached the screen).
  requestAnimationFrame(() => requestAnimationFrame(() => {
    markStartup("first_paint");
    (window.desktop?.startupMark?.("first_paint") ||
      window.youtube?.startupMark?.("first_paint") ||
      Promise.resolve()).catch(() => {});
  }));
  scheduleWarm();
  autoCheckForUpdates();
  if (previousSession) {
    const label = previousSession.title && previousSession.title !== "YouTube"
      ? previousSession.title.replace(/ — YouTube$/, "")
      : previousSession.route;
    confirmModal({
      title: "Restore your last session?",
      body: `YouTube closed unexpectedly last time. Restore ${label}?`,
      confirmLabel: "Restore",
      cancelLabel: "Not now",
    }).then((ok) => {
      if (!ok) return;
      let target = previousSession.route;
      if (previousSession.videoId && previousSession.position > 10 && !target.includes("?t=")) {
        target += `${target.includes("?") ? "&" : "?"}t=${Math.floor(previousSession.position)}`;
      }
      location.hash = target;
    });
  }
});

// Exposed for the live-use test harness (layer count only).
window.__ytShell = { layerCount, toast };
