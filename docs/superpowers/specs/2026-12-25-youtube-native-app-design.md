# Native YouTube for Windows — design

Date: 2026-12-25

## Intent and why

The user wants a native Windows YouTube desktop app: full YouTube (video,
Shorts, subscriptions, playlists, comments, search, history, downloads), ads
blocked, low RAM, no browser-in-the-middle. The UI must look and feel exactly
like the desktop app (Tauri v2 shell, custom titlebar, glass sidebar,
Liquid Glass styles, light/dark themes, accent colors). Backend features come
from `ytm-rs` (Aeri, GPL-3.0): YouTube sign-in, InnerTube calls, player
solving, SponsorBlock, DASH/HLS, comments, downloads.

The APK `rvx-app-anddea-v21.45.90.apk` is a **probe source only**. The user
said: "convert na rebuild boltechi" — do not try to run the APK; extract its
client identity, endpoints and ad-block behaviour, then reimplement in Rust.
Its dex/Java code cannot run on Windows.

## Decisions already made by the user

1. Approach A: keep the desktop shell, add a new `youtube-core` Rust crate.
2. Option 1: exact YouTube look and layout; only the pages become YouTube.
3. Full YouTube, not music-only.
4. Build happens on GitHub Actions (YouTube's `build.yml`, `windows-latest`,
   `cargo tauri build`). Do **not** install Rust/cargo on this machine.
5. Reply in Bangla (Banglish acceptable).
6. Sign-in: embedded WebView2 Google login (same pattern as ytm-rs `login.rs`,
   captures `SAPISID` cookie) — proposed by the agent, not objected.

## APK probe findings (evidence)

Package `anddea.youtube`, versionName `21.45.90`, versionCode `1561311076`,
compileSdk 37, minSdk 29, targetSdk 37, application class
`com.google.android.apps.youtube.app.YouTubeTikTokRoot_Application`.
It is a ReVanced-anddea patch built on ReVanced's "Morphe" extension
(`app/morphe/extension/...` classes, `app/reseam/kotlin/rvx_patches/...`,
`assets/reseam/rvx-patches/settings.json`).

### Client identity (ANDROID client)
- `clientName`: `ANDROID` — `X-YouTube-Client-Name: 3`
- `clientVersion`: `21.45.90` — `X-YouTube-Client-Version: 21.45.90`
- User-Agent template found in dex: `com.google.android.youtube/%s(Linux; U; Android %s; %s; %s Build/%s)`
  and versioned samples `com.google.android.youtube/20.x ... gzip`.
- Endpoints found in dex: `https://www.youtube.com/youtubei/v1/player?prettyPrint=false`,
  `https://youtubei.googleapis.com/youtubei/v1/player`, `/youtubei/v1/player/ad_break`,
  `/youtubei/v1/feedback`, `/youtubei/v1/log_event`, `/api/stats/watchtime`.

### Ad-block / patch settings found in `assets/reseam/rvx-patches/settings.json`
`hide_ads`, `hide_video_ads`, `hide_general_ads`, `hide_player_popup_ads`,
`hide_fullscreen_ads`, `hide_stop_ads_button`, `offline_sponsorblock_include`,
`revanced_spoof_video_streams` (default true) with `revanced_spoof_video_streams_client_type`
(default `TV_SABR`; choices `ANDROID_CREATOR`, `ANDROID_VR_SABR`, `ANDROID_VR_DASH`,
`ANDROID_VR_EXPERIMENTAL`, `MWEB`, `TV_SABR`, `TV_SIMPLY`, `VISIONOS_1_02`, `VISIONOS_1_06`),
`revanced_native_downloads`, `revanced_in_app_downloader`, `revanced_drc_audio`, etc.

### Live probes from this machine (2026-12-25)
- **ANDROID 21.45.90 `/youtubei/v1/player`**: HTTP 200, `playabilityStatus: OK`,
  30 formats, 0 `adPlacements`/`adSlots`/`playerAds` for the test video, but only
  itag 18 (360p progressive) had a direct `url`; the 29 adaptive formats had no URL
  (SABR / `serverAbrStreamingUrl` only). So the ANDROID client alone cannot supply
  separate video+audio URLs without SABR.
- **ANDROID 21.45.90 `/youtubei/v1/browse` (home)**: HTTP 200, but home for this
  logged-out client returns only `elementRenderer` search-bar + feed nudge.
- **ANDROID 21.45.90 `/youtubei/v1/search`**: HTTP 200, classic
  `compactVideoRenderer` items (search works).
- **ANDROID 21.45.90 `/youtubei/v1/next` (watch)**: HTTP 200, new
  `elementRenderer` / `viewModel` style for the watch page; engagement panels for
  comments exist but comments are not in the initial payload.
- **ANDROID_VR 1.71.26 (Oculus Quest 3)**: HTTP 200, OK, same direct-URL situation
  (only itag 18 had url).
- **VISIONOS 1.02 (client id 101, UA Safari 26.0 macOS)** as used by ytm-rs
  `innertube.rs`: HTTP 200, `OK`, 27 formats, **all 27 with direct URLs**, including
  H.264 video (itags 137/136/135/134/133/160) and AAC audio (139/140), plus
  `hlsManifestUrl`. Range fetch on googlevideo returned 206 for 0–2 MiB and
  5–7 MiB (works past 1 MiB from this network). HLS master (17 variants, audio
  groups 233/234, subtitle groups) and a 1080p variant playlist (38 MPEG-TS
  segments) fetched OK; a video segment downloaded (1.38 MB, MPEG-TS).
- **TVHTML5 5.20260707**: `UNPLAYABLE — The page needs to be reloaded.` without
  the right `signatureTimestamp` (ytm-rs passes the script's `sts`).
- **TVHTML5_SIMPLY_EMBEDDED_PLAYER 2.0 (id 85)**: HTTP 403.
- **WEB 2.20261201.00.00**: `/next` returns classic `videoPrimaryInfoRenderer` /
  `videoSecondaryInfoRenderer` and `engagement-panel-comments-section`; `/search`
  returns classic `videoRenderer`; `/browse` home without cookies returned a tiny
  shell (richSectionRenderer only); `/next` comments continuation returned
  `commentThreadRenderer` + `commentEntityPayload`.

Conclusion: use **VISIONOS 1.02** for stream URLs (video+audio direct URLs or HLS,
both proven here), **ANDROID 21.45.90** (the APK's identity) as the primary client
for catalog/search/watch metadata where it works, and **WEB** (with the signed-in
cookie when available) for pages where the ANDROID client's new
`elementRenderer` shape or signed-in data is needed. All response renderers are
normalized into one internal model in Rust so the UI never sees raw YouTube JSON.

## Goals

- Native Tauri v2 desktop app on Windows, same look/theme/sidebar/topbar as
  YouTube, UI text in the user's language (Bangla + English), no embedded YouTube
  website.
- Full YouTube: Home feed, Search + suggestions, Watch page (video player, title,
  channel, subscribe, like/dislike, description, comments + replies + likes, quality
  selector, speed, subtitles, autoplay related videos), Subscriptions feed, Library
  (History, Playlists, Watch later, Liked videos, Your videos), Channel pages,
  Trending/Explore, Shorts (vertical player), Downloads (offline video), SponsorBlock
  auto-skip, ad filtering everywhere.
- Google sign-in via embedded WebView2 window (ytm-rs pattern) — real cookies,
  `SAPISIDHASH` signing, `X-Goog-AuthUser`, `X-Goog-PageId`; session persisted in
  the app data dir; rotate cookies from `Set-Cookie`.
- Ads blocked: sanitize every InnerTube response before it reaches the UI (strip
  `adPlacements`, `adSlots`, `playerAds`, `adSlotRenderer`, `promotedVideoRenderer`,
  `videoRenderer` ads, `paidPromotion` renderers, `statementBannerRenderer`, etc.
  — the equivalents of the ReVanced hide-ads patches) + SponsorBlock segments
  skipped during playback.
- Low RAM: Rust backend, no Electron; the renderer is the existing static HTML/JS.

## Non-goals

- Running or linking the APK's dex/native code.
- Re-styling the app (exact YouTube look is kept).
- Building on the local machine / installing Rust locally.
- YouTube Music-specific UI (music mode is only a link, if any).
- Live chat / premieres / live streams in v1 unless free — noted, not required.

## Constraints

- GPL-3.0 code from ytm-rs must be carried into the new project (whole app then
  GPL-3.0); keep attribution/LICENSE.
- No YouTube website embedding (except Google login page inside WebView2).
- GitHub Actions build: `windows-latest`, Rust stable, `cargo tauri build`,
  Tauri CLI 2.13.1 prebuilt zip.
- Existing YouTube deps: Tauri 2.13, wry 0.58.2, tao 0.38.0, reqwest 0.12.28.
- Local machine has Node v26, Java 25, WebView2 159, no Rust/git/gh/Python.

## Approaches considered

- **A. Desktop shell + new `youtube-core` crate** (chosen): UI stays the shell
  (HTML/CSS/JS + Tauri), backend calls Rust InnerTube code ported from ytm-rs.
  Pros: exact look, low RAM, full YouTube possible. Cons: the YouTube page UI
  (JS) + backend ports are new code.
- **B. ytm-rs as base, replace egui UI with Tauri shell**: ytm-rs is deeply
  egui-coupled (157k lines), music-only, no video watch pipeline. Rejected:
  more rewrite risk, no video.
- **C. Keep ytm-rs and restyle**: does not use the desktop shell, music-only.
  Rejected.

## Design (Approach A)

### Repository layout

Keep `YouTube-Desktop/` as the app repo (rename product later; the user may
push it to GitHub as a new repo). Add a crate `youtube-core/` beside `youtube-core/`
in the workspace, so `Cargo.toml` workspace members become
`["youtube-core", "youtube-core", "src-tauri"]`.

```
YouTube-Desktop/
  youtube-core/            # pure-Rust, no Tauri dep (testable on its own)
    Cargo.toml             # reqwest 0.12 (rustls), tokio, serde_json, sha1,
                             # rquickjs, base64, url, anyhow, thiserror,
                             # directories, webmusic-like session, ...
    src/lib.rs
    src/clients.rs         # ANDROID (APK identity), VISIONOS, WEB, TV definitions
    src/innertube.rs       # generic POST /youtubei/v1/<endpoint>, context builder,
                             # visitorData, headers, error mapping
    src/session.rs         # cookie store, SAPISIDHASH signing, X-Goog-AuthUser/PageId,
                             # Set-Cookie rotation, persistence (JSON in app data)
    src/login.rs           # WebView2 Google login (ytm-rs login.rs pattern)
    src/jsc.rs             # QuickJS EJS solver (yt-dlp/ejs assets, from ytm-rs)
    src/assets/ejs/yt.solver.core.js, yt.solver.lib.min.js
    src/player.rs          # /player calls per client; format picking; URL/cipher solve
    src/models.rs          # Video, VideoDetails, Stream, Channel, Playlist, Comment,
                             # SearchResult, HomeSection, Continuation
    src/home.rs            # FEwhat_to_watch, trending, continuation
    src/search.rs          # search, suggestions, continuation, filters
    src/watch.rs           # /next watch data, metadata, related, continuation
    src/comments.rs        # comments continuation pagination, reply, like actions
    src/subscriptions.rs   # feed, subscriptions list, subscribe/unsubscribe
    src/library.rs         # history, playlists, liked, watch later, channel playlists
    src/channel.rs         # channel browse (videos, shorts, playlists, about)
    src/actions.rs         # like/dislike/add to playlist/watch later/history/subscribe
    src/sanitize.rs        # ad/tracker renderer stripping; ad-less traversal
    src/sponsorblock.rs    # SponsorBlock API (from ytm-rs)
    src/proxy.rs           # loopback media proxy for video+audio (DASH or HLS)
    src/downloads.rs       # offline download (mux video+audio to m4a/mp4, thumbnails)
    src/report.rs          # APK probe report constants (from the probe above)
  src-tauri/src/main.rs    # Tauri commands calling youtube-core:
                             # yt_home, yt_search, yt_suggest, yt_watch, yt_comments,
                             # yt_subscriptions, yt_library, yt_channel, yt_action,
                             # yt_login_start, yt_login_cancel, yt_logout, yt_status,
                             # yt_stream_info, yt_download_start/pause/resume/remove/list,
                             # yt_sponsorblock, plus kept window/tray/pip/settings commands
  src/renderer/             # YouTube CSS/fonts/theme/accent/base structure kept;
                             # new YouTube views replacing anime views
```

### Client identities (from the probes)

| purpose | client | id | version | UA |
|---|---|---|---|---|
| catalog/search/watch metadata (primary, APK) | `ANDROID` | `3` | `21.45.90` | `com.google.android.youtube/21.45.90 (Linux; U; Android 14; en_US) gzip` |
| stream URLs (video+audio) + HLS | `VISIONOS` | `101` | `1.02` | Safari 26.0 macOS UA (`ytm-rs/src/innertube.rs`) |
| signed-in web data / comments / fallback | `WEB` | `1` | latest `INNERTUBE_CLIENT_VERSION` from `youtube.com` (fallback `2.20261201.00.00`) | Chrome 140 UA |
| fallback streaming if visionOS blocked | `TVHTML5` (ytm-rs `tv.rs`) | `7` | `5.20260707` with `signatureTimestamp` | Cobalt UA |

### API strategy

- Every API call goes through `innertube::call(client, endpoint, body, signed)`:
  - headers: `Content-Type: application/json`, `User-Agent` of client,
    `X-YouTube-Client-Name`, `X-YouTube-Client-Version`, `X-Goog-Visitor-Id` when
    known, `Origin: https://www.youtube.com`, `X-Origin` for player, and when
    signed in `Cookie`, `Authorization: SAPISIDHASH ...`, `X-Goog-AuthUser`,
    optional `X-Goog-PageId`.
  - body: `context.client` = client fields + locale `hl`/`gl` + visitorData, plus
    `contentCheckOk: true`, `racyCheckOk: true` for player.
- `visitorData` is taken from the first response's `responseContext.visitorData`
  and persisted.
- Responses are normalized in Rust (`models.rs`) and ad-filtered (`sanitize.rs`).
  Raw JSON is never passed to the renderer.
- The ANDROID client's new `elementRenderer` payloads are supported for the
  routes where they occur (watch, home) or those routes use WEB; the decision is
  per-route and recorded in tests against recorded fixtures.

### Playback

- `<video>` in the renderer plays through the Rust loopback media proxy
  (`youtube-core/src/proxy.rs`) to allow setting `User-Agent`/`Range` headers and
  to serve the H.264/AAC streams.
- Strategy (in order): (1) VISIONOS player call, pick best H.264 video + AAC
  audio; if direct URLs → proxy serves both (two tracks, renderer syncs via
  `<video>` + `<audio>` elements, or a single HLS master through the proxy when
  the client prefers HLS); (2) HLS manifest through the proxy (video+audio groups
  together, verified working); (3) signed-in WEB player + EJS `jsc.rs` solving
  if needed; (4) TVHTML5 fallback with `sts`. Signed-in real cookies for
  age-restricted / Premium.
- The loopback proxy from `youtube-core::proxy` lacks Range forwarding; extend it
  (or add a dedicated one in youtube-core) with `Range`, `206`, `Content-Range`,
  `Accept-Ranges`, `HEAD`, OPTIONS, and streaming body passthrough.
- Seek bar, quality selector, playback speed, volume, fullscreen, PiP (keep
  YouTube's `pip_*` commands), keyboard shortcuts, subtitle track (VTT from
  `player.captions` or HLS `timedtext`).

### Sign-in

- `yt_login_start` opens an embedded WebView2 window (login.rs pattern: tao window
  + wry WebView with persistent profile dir, loads
  `https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F`),
  waits for `https://www.youtube.com/` finished and `SAPISID` cookie, then reads all
  cookies via `WebView::cookies_for_url` and writes the cookie header to the
  session file in the app data dir. `yt_login_cancel` cancels. `yt_logout` removes
  the session file.
- On Windows this is WebView2; `wry` 0.58.2 is already in YouTube's Cargo.lock, `tao`
  0.38.0 too. The login window runs in a child process of the same exe with a
  `--yt-login` flag (ytm-rs pattern) to avoid tao/winit re-entrancy.

### UI (YouTube look kept)

Keep: `index.html` structure, `styles.css`, `styles-glass.css`,
`styles-r22-*.css`, `styles-settings.css`, `styles-watch.css`, `theme.js`,
`accent.js`, `fonts.js`, `icons.js`, `tauri-bridge.js` shape, sidebar/topbar
markup, fonts.
Change: sidebar nav items → Home, Shorts, Subscriptions, Search (top bar),
Library, History, Playlists, Downloads, Settings; home view → YouTube home feed
(shelves/chips); mylist → Library; player/watch → YouTube watch page (video
element, title, channel, actions, description, comments); search → YouTube
results with tabs (All, Videos, Channels, Playlists, Shorts); profile → Google
account; settings → YouTube settings (account/sign in-out, playback quality,
SponsorBlock, downloads, language, theme). Existing anime-only modules
(`anime.js`, `watchparty.js`, etc.) are removed from the page wiring or left
unreferenced; new modules `yt.js` (+ `yt-home.js`, `yt-search.js`, `yt-watch.js`,
`yt-comments.js`, `yt-player.js`, `yt-library.js`, `yt-channel.js`,
`yt-settings.js`) implement the views against `window.desktop.*` calls
(`ytHome`, `ytSearch`, ...) defined in `tauri-bridge.js`.

### Ads and SponsorBlock

- Server-side minimization: use client identities that return no ads where
  possible; the ANDROID client returned 0 ad placements in the probe.
- Client-side sanitize (`sanitize.rs`): remove any ad/promoted renderer from all
  responses (home, search, watch, related, comments) and player (`adPlacements`,
  `adSlots`, `playerAds`); never surface ad cards in the UI.
- SponsorBlock (`sponsorblock.rs` from ytm-rs): hash vid, fetch segments
  (`sponsor`, `selfpromo`, `interaction`, `intro`, `outro`, `preview`, `music_offtopic`),
  skip on playback, show a toast; per-category toggles in Settings.

### Downloads

- `yt_download_start` resolves the stream and saves the H.264 video + AAC audio
  into an MP4 (muxing: use the existing ytm-rs `m4a.rs`/`mp4` box helpers or a
  small fMP4 muxer; simplest reliable path is yt-dlp-compatible fragmented MP4
  merge in Rust). Saved in the YouTube downloads folder, listed in Downloads,
  playable offline (served by the local file server already in `youtube-core`).

### Build and CI

- `.github/workflows/build.yml` already runs `cargo tauri build` on
  `windows-latest` with Rust stable and Tauri CLI 2.13.1; keep it. Add
  `cargo test --workspace` step optional. `scripts/verify-version.sh` checks
  `src-tauri/Cargo.toml`, `tauri.conf.json`, `Cargo.lock`.
- Product name/identifier: keep `YouTube` shell look but the app name may become
  e.g. "AniTube"/"YouTube Desktop" — the user decides; default: keep "YouTube"
  branding (the shell is kept) and add "YouTube" title in the
  top bar? Default: keep "YouTube" brand exactly (option 1 = exact look).

## Risks and limitations

- YouTube changes InnerTube responses often; client identities (esp. VISIONOS)
  can change; the probe report and tests with recorded fixtures guard this.
- Unsigned ANDROID gives no adaptive URLs (SABR only); the visionOS+HLS path works
  today and is the primary, with TV/WEB fallbacks.
- Google sign-in in a WebView2 may hit captchas; the window lets the user solve
  them. Device-bound session cookies are avoided by the ytm-rs webview tweaks.
- The APK's dex is not executed; "rebuild" means reimplementing in Rust.
- GPL-3.0: ported ytm-rs code requires the project to be GPL-3.0 with attribution.
- Local machine can't compile Rust; all compile/test verification happens in
  GitHub Actions or in code review (Node-based tests only for renderer JS).

## What is left to the builder

- Exact command/API signatures and serde models.
- Renderer module split and page templates.
- Which routes use ANDROID vs WEB after fixture tests.
- Test fixtures captured from the live API (small JSON samples).
- Installer naming/version bump in the three version files.

## Decisions made during implementation (2026-12-25)

After the design was approved, a builder-check review raised six open points. The
decisions, and why:

1. **Renderer swap**: replace the old YouTube anime views with new YouTube views
   (`yt-*.js`) in `src/renderer/`, keeping `index.html`'s sidebar/topbar markup,
   all YouTube stylesheets, fonts, `theme.js`, `accent.js`, `fonts.js`, `icons.js`
   and `tauri-bridge.js`. Old modules (`app.js`, `anime.js`, `player.js`,
   `settings.js`, ...) are left in the repo unreferenced rather than deleted, so
   nothing is lost while the new UI grows. `index.html` now loads
   `vendor/hls.min.js` (hls.js 1.7.4, already vendored), `tauri-bridge.js`,
   `yt-bridge.js` (classic script → `window.youtube.*`) and `yt-app.js`.
2. **Kept from YouTube**: window controls, sidebar collapse, topbar search pill,
   theme flip, tray/close-to-tray Rust commands, PiP commands, update checker,
   downloads folder concept (new `youtube-downloads` folder beside
   `youtube-core`'s `downloads`).
   **Dropped from the new UI (code still present, unreferenced)**: YouTube
   account login (`social_login` / `youtube-app://`), community/watchparty,
   Chromecast UI, gamepad, family mode, backup/restore. They depend on the
   YouTube API and have no YouTube counterpart in this version.
3. **Branding**: keep "YouTube" product name, identifier `net.youtube.desktop`
   and the `YouTube` title (the user chose "exact YouTube look"). The updater
   still points at the YouTube releases; the user's new repo should either
   change `youtube-core/src/update.rs` URLs or disable auto-update. Recorded as
   a known follow-up, not changed here.
4. **Language of the app UI**: English (YouTube's UI language), YouTube content
   and the user's assistant replies in Bangla. `hl`/`gl` can be changed through
   `InnertubeClient::set_locale`; no Bangla UI translation layer was added.
5. **Sign-in**: embedded WebView2 sign-in window as a child process
   (`<exe> --yt-login <profile dir>`) using `tao`/`wry` (versions already in
   YouTube's Cargo.lock: tao 0.38.0, wry 0.58.2), with Windows args that
   disable Google's device-bound sessions. Session is saved as JSON in
   `<app_data>/youtube/session.json` (not the OS credential store), because
   ytm-rs's vault module is not ported and the file lives in the user's own
   profile dir; cookies are never logged (`Session`'s Debug is redacted).
6. **Client per route**: live probes show ANDROID 21.45.90 serves `/search`
   with classic renderers, but `/browse` home and `/next` watch with the new
   `elementRenderer` shape (home signed out is a feed nudge only). So:
   - `/search`: WEB (classic `videoRenderer`; ANDROID's `compactVideoRenderer`
     is also parsed).
   - `/browse` home: WEB (`FEwhat_to_watch`); if empty (signed out), trending
     (`FEtrending`).
   - `/next` watch + comments: WEB (classic primary/secondary renderers and
     `engagement-panel-comments-section`); the `elementRenderer` shape is
     tolerated by the parsers (no panic, empty fields).
   - `/player`: VISIONOS 1.02 first (direct H.264 + AAC URLs and HLS, proven
     live), then ANDROID 21.45.90 (progressive itag 18 fallback), then WEB
     with the QuickJS EJS solver, then TVHTML5 with the TV `signatureTimestamp`.
   - ANDROID 21.45.90 stays the identity of the probed APK and the second
     streaming fallback, and the `probe_report` documents it.
   - Live-fixture-driven development with CI-only Rust compile/test is accepted
     (no Rust toolchain on this machine). Renderer JS is tested with Node.
7. **Downloads**: H.264 video file + AAC audio file saved as a pair
   (`{id}.video.mp4`, `{id}.audio.m4a`) with `{id}.json` metadata and optional
   `{id}.thumb.jpg`, in `<app_data>/youtube-downloads`; no MP4 muxer. HLS-only
   streams are not downloadable.
8. **GPL-3.0**: `youtube-core` ports `jsc.rs` + `assets/ejs/` from ytm-rs and
   carries `youtube-core/LICENSE` (ytm-rs's GPL-3.0 text). The README notes the
   combined work is GPL-3.0. YouTube's own files stay MIT as they were.
9. **Proxy**: new streaming proxy in `youtube-core/src/proxy.rs` (the existing
   `youtube-core::proxy` buffers whole bodies and is HLS-only). It supports
   `Range`/`206`/`Content-Range`/`Accept-Ranges`/`HEAD`/`OPTIONS`, CORS, HLS
   master playlist rewriting, and answers upstream 403/410 with `410` + body
   `{"yt_error":"stream_expired"}`.

## Structure change after approval (2026-12-25, user request)

The user asked for the project to live in its own folder (`YouTube-Desktop/`,
not inside `YouTube-Desktop/`) and for the separate `youtube-core` crate to
be merged into `youtube-core`, so there is only **one** Rust backend crate:

- The YouTube backend is now `youtube-core/src/youtube/` (modules `clients`,
  `error`, `innertube`, `session`, `models`, `parse`, `sanitize`, `home`,
  `search`, `watch`, `comments`, `subscriptions`, `library`, `channel`,
  `actions`, `player`, `jsc`, `sponsorblock`, `proxy`, `downloads`, `login`,
  `probe_report`, plus `assets/ejs/`).
- Its dependencies (`anyhow`, `crossbeam-channel`, `log`, `sha1`, `thiserror`,
  `rquickjs`, `tao`, `wry`) are in `youtube-core/Cargo.toml`.
- `src-tauri/src/yt_commands.rs` calls `youtube_core::youtube::*`.
- Workspace members: `["youtube-core", "src-tauri"]` (no `youtube-core` crate).
- `ytm-rs`'s GPL-3.0 `LICENSE` is at the repository root (`LICENSE`).
- `YouTube-Desktop/` and `ytm-rs-main/` are reference-only, unchanged.

## Final structure (after user rename request, 2026-12-25)

The user asked to remove the old app name everywhere and call the app
**YouTube**. What was done:

- The app folder is `YouTube-Desktop/` (the project lives in its own folder,
  beside the unchanged reference folders).
- Every occurrence of the old app name in `YouTube-Desktop/` became
  `YouTube`/`youtube`: window/product name `YouTube`, identifier
  `net.youtube.desktop`, deep-link scheme `youtube-app`, installer names
  `YouTube_<ver>_x64-setup.exe` / `YouTube_<ver>_x64_en-US.msi`, data dir
  `%APPDATA%\.youtube` style app-data folder, log prefix `youtube-log-`,
  localStorage keys `youtube.*`, the sidebar brand text and title,
  native media session metadata, and the Tauri command crate names.
- The single Rust backend crate is `youtube-core` (`youtube-core/src/`
  with `src/youtube/` for the InnerTube modules); the Tauri binary crate
  is `youtube-tauri`.
- Renderer logo images (`src/renderer/logo-dark.png`, `logo-light.png`,
  `src-tauri/icons/icon.png`, `icon.ico`) were regenerated as a
  YouTube-style red play button.
- Legacy modules that are no longer referenced by the UI
  (`app.js`, `anime.js`, `player.js`, `settings.js`, `pip.js`,
  `tauri-bridge.js`'s old surface, etc.) are still in `src/renderer/` but
  not loaded by `index.html`; the app shell is `yt-app.js` + `yt-*.js`.
