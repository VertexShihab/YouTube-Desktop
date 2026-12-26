// Profile page: AniFam profile layout (hero card, menu rows)
// dressed with the Google account. Name, handle, email, photo and
// the channel list come from yt_account (Aeri's account_menu +
// accounts_list system); signed out, the page is the sign-in gate.

import { escapeHtml, isIncognito, setIncognito, youtubeQueue } from "./yt-state.js";
import {
  initialDisc,
  emptyState,
  errorState,
  wireStateActions,
  isOfflineError,
  paintPage,
  toast,
  confirmModal,
} from "./yt-shell.js";
import { icon } from "./icons.js";

const MENU = [
  { hash: "#/history", iconName: "clock", label: "History", hint: "Videos you watched", countKey: "history" },
  { hash: "#/library?tab=watchLater", iconName: "bookmark", label: "Watch later", hint: "Saved for later", countKey: "watchLater" },
  { hash: "#/library?tab=playlists", iconName: "listView", label: "Playlists", hint: "Created and saved playlists", countKey: "playlists" },
  { hash: "#/library?tab=liked", iconName: "thumbUp", label: "Liked videos", hint: "Videos you liked", countKey: "liked" },
  { hash: "#/library?tab=yourVideos", iconName: "film", label: "Your videos", hint: "Videos from your channel", countKey: "yourVideos" },
  { hash: "#/subscriptions", iconName: "users", label: "Subscriptions", hint: "Channels you follow" },
  { hash: "#/downloads", iconName: "download", label: "Downloads", hint: "Offline videos on this computer" },
];

const STATS = [
  { hash: "#/history", label: "History", countKey: "history" },
  { hash: "#/library?tab=watchLater", label: "Watch later", countKey: "watchLater" },
  { hash: "#/library?tab=playlists", label: "Playlists", countKey: "playlists" },
  { hash: "#/library?tab=liked", label: "Liked", countKey: "liked" },
];

/** Profile markup. account: yt_account info; counts optional. */
export function renderProfilePage(account, counts = {}, opts = {}) {
  const s = account || {};
  const name = s.name || s.channel || "YouTube account";
  const sub = [s.handle || "", s.email || ""].filter(Boolean).join(" · ") || "Signed in with Google";
  const channels = Array.isArray(s.channels) ? s.channels : [];
  const switchRows =
    channels.length > 1
      ? `<div class="yt-profile-group"><div class="yt-profile-group-title">Switch channel</div>` +
        `<div class="menu yt-profile-menu">` +
        channels
          .map(
            (ch, i) =>
              `<button type="button" class="menu-item" data-switch-channel="${i}" ${ch.selected ? "disabled" : ""}>` +
              (ch.photo
                ? `<img class="yt-chan-ava" src="${escapeHtml(ch.photo)}" alt="" decoding="async" referrerpolicy="no-referrer" data-ava-name="${escapeHtml(ch.name || "?")}" />`
                : initialDisc(ch.name)) +
              `<span class="mi-body"><span class="mi-label">${escapeHtml(ch.name)}</span>` +
              `<span class="mi-hint">${escapeHtml(ch.selected ? "Current channel" : ch.handle || (ch.hasChannel ? "" : "No channel"))}</span></span>` +
              (ch.selected ? `<span class="mi-arrow">${icon("check", 16)}</span>` : `<span class="mi-arrow">${icon("chevronRight", 16)}</span>`) +
              `</button>`
          )
          .join("") +
        `</div></div>`
      : "";
  const stats = STATS.filter((st) => Number.isFinite(counts[st.countKey]))
    .map(
      (st) =>
        `<a class="yt-profile-stat" href="${st.hash}"><span class="yt-profile-stat-num">${counts[st.countKey]}</span>` +
        `<span class="yt-profile-stat-label">${escapeHtml(st.label)}</span></a>`
    )
    .join("");
  const rows = MENU.map((item) => {
    const count = item.countKey && Number.isFinite(counts[item.countKey]) ? counts[item.countKey] : null;
    return (
      `<a class="menu-item" href="${item.hash}">` +
      `<span class="mi-ico">${icon(item.iconName, 18)}</span>` +
      `<span class="mi-body"><span class="mi-label">${escapeHtml(item.label)}</span>` +
      `<span class="mi-hint">${escapeHtml(item.hint)}</span></span>` +
      (count !== null ? `<span class="yt-profile-count">${count}</span>` : "") +
      `<span class="mi-arrow">${icon("chevronRight", 16)}</span></a>`
    );
  }).join("");
  return (
    `<div class="yt-page yt-profile">` +
    `<div class="yt-profile-hero">` +
    (s.photo
      ? `<img class="yt-profile-photo" src="${escapeHtml(s.photo)}" alt="" decoding="async" referrerpolicy="no-referrer" data-ava-name="${escapeHtml(name)}" data-ava-hero="1" />`
      : initialDisc(name, "yt-initial yt-initial-hero")) +
    `<div class="yt-profile-info"><h1 class="yt-page-title yt-profile-name">${escapeHtml(name)}</h1>` +
    `<div class="yt-watch-meta">${escapeHtml(sub)}</div>` +
    (opts.incognito ? `<div class="yt-profile-incognito-note">${icon("shield", 13)} Incognito is on</div>` : "") +
    `</div>` +
    `<button type="button" class="yt-btn" id="yt-profile-signout">Sign out</button>` +
    `</div>` +
    (stats ? `<div class="yt-profile-stats">${stats}</div>` : "") +
    switchRows +
    `<div class="yt-profile-group"><div class="yt-profile-group-title">Your library</div>` +
    `<div class="menu yt-profile-menu">${rows}</div></div>` +
    `<div class="yt-profile-group"><div class="yt-profile-group-title">Account</div>` +
    `<div class="menu yt-profile-menu yt-profile-toggles">` +
    `<a class="menu-item" href="#/settings"><span class="mi-ico">${icon("gear", 18)}</span>` +
    `<span class="mi-body"><span class="mi-label">Settings</span>` +
    `<span class="mi-hint">Appearance, playback and more</span></span>` +
    `<span class="mi-arrow">${icon("chevronRight", 16)}</span></a>` +
    `<button type="button" class="menu-item" id="yt-profile-incognito" aria-pressed="${!!opts.incognito}">` +
    `<span class="mi-ico">${icon("shield", 18)}</span>` +
    `<span class="mi-body"><span class="mi-label">Incognito</span>` +
    `<span class="mi-hint">${opts.incognito ? "On — history, searches and resume positions are not recorded" : "Off — watch without recording history"}</span></span>` +
    `<span class="yt-switch${opts.incognito ? " on" : ""}" aria-hidden="true"><i></i></span></button>` +
    (opts.queueCount
      ? `<div class="menu-item"><span class="mi-ico">${icon("listView", 18)}</span>` +
        `<span class="mi-body"><span class="mi-label">Queue</span><span class="mi-hint">${opts.queueCount} video${opts.queueCount === 1 ? "" : "s"} queued</span></span>` +
        `<button type="button" class="btn small" id="yt-profile-queue-clear">Clear</button></div>`
      : "") +
    `</div></div>` +
    `</div>`
  );
}

/* ----------------------------- skeleton ----------------------------- */
// Exact-geometry skeleton (audit 2026-12-26): the shared
// skeletonProfile was three generic blocks (684px) vs the real
// 1139px page, hero block 220px vs the 150px hero. This mirrors
// hero / stats / menu groups at final heights; the grey-alpha
// shimmer reads in both themes. Switch-channel group is omitted
// (only multi-channel accounts have it).
const SK_BG = "background:linear-gradient(100deg,rgb(128 128 128/.16) 30%,rgb(128 128 128/.30) 50%,rgb(128 128 128/.16) 70%);background-size:200% 100%";
const skLine = (w, h = 12, mt = 8) =>
  `<div class="sk-line" style="width:${w};height:${h}px;margin-top:${mt}px;${SK_BG}"></div>`;
const skMenuGroup = (rows) =>
  `<div class="yt-profile-group"><div class="yt-profile-group-title">${skLine("110px", 11, 0)}</div>` +
  `<div class="menu yt-profile-menu">` +
  Array.from({ length: rows }, () =>
    `<div class="menu-item sk" aria-hidden="true"><span class="mi-ico" style="${SK_BG}"></span>` +
    `<span class="mi-body" style="flex:1">${skLine("150px", 13, 0)}${skLine("210px", 11, 7)}</span></div>`).join("") +
  `</div></div>`;

export function skeletonProfilePage() {
  return (
    `<div class="yt-page yt-profile" aria-busy="true">` +
    `<div class="yt-profile-hero">` +
    `<div style="width:96px;height:96px;flex:none;border-radius:50%;${SK_BG}"></div>` +
    `<div class="yt-profile-info">${skLine("260px", 26, 0)}${skLine("320px", 13, 10)}</div>` +
    `<div style="width:92px;height:38px;border-radius:999px;${SK_BG}"></div></div>` +
    `<div class="yt-profile-stats">` +
    Array.from({ length: 4 }, () =>
      `<div class="yt-profile-stat sk" aria-hidden="true" style="min-height:86px;box-sizing:border-box;justify-content:center">${skLine("34px", 22, 0)}${skLine("64px", 12, 8)}</div>`).join("") +
    `</div>` +
    skMenuGroup(7) +
    skMenuGroup(2) +
    `</div>`
  );
}

/** A served photo URL can still 404: swap for the initial disc
 *  instead of a blank circle. Inline onerror is CSP-blocked. */
export function wireProfileAvatarFallback(root) {
  root?.querySelectorAll?.("img[data-ava-name]:not([data-ava-wired])").forEach((img) => {
    img.dataset.avaWired = "1";
    const swap = () => {
      const holder = document.createElement("span");
      holder.innerHTML = img.dataset.avaHero
        ? initialDisc(img.dataset.avaName || "?", "yt-initial yt-initial-hero")
        : initialDisc(img.dataset.avaName || "?");
      img.replaceWith(holder.firstElementChild);
    };
    if (img.complete && img.naturalWidth === 0 && img.src) swap();
    else img.addEventListener("error", swap, { once: true });
  });
}

/** Mounts the profile page. deps: {youtube, onSignIn, onSignOut} */
export async function mountProfile(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  // Incognito/queue/sign-out/switch re-mount in place: keep the
  // painted profile until the fresh one lands, no skeleton flash.
  const keepPainted = !!root.querySelector?.(".yt-profile-hero");
  if (!keepPainted) root.innerHTML = skeletonProfilePage();
  let status;
  try {
    status = await api.status();
  } catch (e) {
    root.innerHTML = `<div class="yt-page">${errorState({ message: e?.message || "", offline: isOfflineError(e) })}</div>`;
    wireStateActions(root, { onRetry: () => mountProfile(root, deps) });
    return;
  }
  if (!status.signedIn) {
    root.innerHTML = `<div class="yt-page">${emptyState({
      iconName: "user",
      title: "You're not signed in",
      sub: "Sign in with Google to get your feed, subscriptions, likes and history.",
      actionLabel: "Sign in with Google",
    })}</div>`;
    wireStateActions(root, { onAction: () => deps.onSignIn?.() });
    return;
  }
  // Counts are a nicety; the page renders without them if the
  // library fetch fails. Counts and account fetch in parallel
  // (they were serial, holding the skeleton for both round trips).
  const [libResult, accountResult] = await Promise.allSettled([
    api.library(),
    api.account ? api.account() : Promise.resolve(null),
  ]);
  let counts = {};
  if (libResult.status === "fulfilled") {
    const lib = libResult.value || {};
    counts = {
      history: (lib.history || []).length,
      playlists: (lib.playlists || []).length,
      liked: (lib.liked || []).length,
      watchLater: (lib.watchLater || []).length,
      yourVideos: (lib.yourVideos || []).length,
    };
  }
  const account = accountResult.status === "fulfilled" ? accountResult.value : null;
  root.innerHTML = renderProfilePage(account?.signedIn ? account : status, counts, { incognito: isIncognito(), queueCount: youtubeQueue.length });
  if (keepPainted && root.firstElementChild) root.firstElementChild.dataset.pageEntered = "1";
  paintPage(root);
  wireProfileAvatarFallback(root);
  root.querySelectorAll("[data-switch-channel]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const ch = (account?.channels || [])[Number(btn.dataset.switchChannel)];
      if (!ch || ch.selected) return;
      btn.disabled = true;
      try {
        await api.switchChannel(ch.pageId ?? null);
        toast(`Switched to ${ch.name}`);
        deps.onSwitchChannel?.();
        mountProfile(root, deps);
      } catch (e) {
        btn.disabled = false;
        toast(e?.message || "Could not switch channel");
      }
    });
  });
  root.querySelector("#yt-profile-incognito")?.addEventListener("click", () => {
    const on = setIncognito(!isIncognito());
    toast(on ? "Incognito on — nothing will be recorded" : "Incognito off");
    deps.onIncognitoToggle?.(on);
    mountProfile(root, deps);
  });
  root.querySelector("#yt-profile-queue-clear")?.addEventListener("click", () => {
    youtubeQueue.clear();
    toast("Queue cleared");
    mountProfile(root, deps);
  });
  root.querySelector("#yt-profile-signout")?.addEventListener("click", async () => {
    const ok = await confirmModal({
      title: "Sign out?",
      body: "Your feed, subscriptions and history will need sign-in again. Downloads stay on this computer.",
      confirmLabel: "Sign out",
    });
    if (!ok) return;
    try {
      await api.logout();
    } catch { /* ignore */ }
    deps.onSignOut?.();
    toast("Signed out");
    mountProfile(root, deps);
  });
}
