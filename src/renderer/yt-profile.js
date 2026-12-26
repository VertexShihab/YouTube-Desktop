// Profile page (round 3): AniFam profile layout (hero card, menu
// rows) dressed with the Google account. The backend status carries
// the channel name only — no avatar URL, email or handle — so the
// hero uses the initial disc and only real data is shown. Signed
// out, the page is the sign-in gate. Library shortcuts use the
// library counts when the library loads.

import { escapeHtml } from "./yt-state.js";
import {
  initialDisc,
  skeletonProfile,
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
  { hash: "#/library?tab=history", iconName: "clock", label: "History", hint: "Videos you watched", countKey: "history" },
  { hash: "#/library?tab=playlists", iconName: "listView", label: "Playlists", hint: "Created and saved playlists", countKey: "playlists" },
  { hash: "#/library?tab=liked", iconName: "thumbUp", label: "Liked videos", hint: "Videos you liked", countKey: "liked" },
  { hash: "#/library?tab=watchLater", iconName: "bookmark", label: "Watch later", hint: "Saved for later", countKey: "watchLater" },
  { hash: "#/subscriptions", iconName: "users", label: "Subscriptions", hint: "Channels you follow" },
  { hash: "#/downloads", iconName: "download", label: "Downloads", hint: "Offline videos on this computer" },
  { hash: "#/settings", iconName: "gear", label: "Settings", hint: "Appearance, playback and more" },
];

/** Profile markup. status: {signedIn, channel}; counts optional. */
export function renderProfilePage(status, counts = {}) {
  const s = status || {};
  const name = s.channel || "YouTube account";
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
    initialDisc(name, "yt-initial yt-initial-hero") +
    `<div class="yt-profile-info"><h1 class="yt-page-title">${escapeHtml(name)}</h1>` +
    `<div class="yt-watch-meta">Signed in with Google</div></div>` +
    `<button type="button" class="yt-btn" id="yt-profile-signout">Sign out</button>` +
    `</div>` +
    `<div class="menu">${rows}</div>` +
    `</div>`
  );
}

/** Mounts the profile page. deps: {youtube, onSignIn, onSignOut} */
export async function mountProfile(root, deps = {}) {
  const api = deps.youtube || window.youtube;
  root.innerHTML = skeletonProfile();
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
  // library fetch fails.
  let counts = {};
  try {
    const lib = await api.library();
    counts = {
      history: (lib.history || []).length,
      playlists: (lib.playlists || []).length,
      liked: (lib.liked || []).length,
      watchLater: (lib.watchLater || []).length,
    };
  } catch { /* counts stay empty */ }
  root.innerHTML = renderProfilePage(status, counts);
  paintPage(root);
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
