# YouTube — Windows (Tauri v2 / Rust)

A native YouTube desktop app for Windows, built with Rust + Tauri v2.
It keeps the Liquid Glass shell (custom titlebar, glass sidebar, light/dark
themes, accent colors) and plays full YouTube:
Home, Search, Watch (video + audio), Comments, Subscriptions, Library,
Channels, Playlists and Downloads — with ads filtered out and
SponsorBlock skipping.

## Features

- **Home feed** with chips and shelves, **Search** with suggestions,
  **Watch page** with player, quality selector, speed, description,
  related videos and comments.
- **Subscriptions**, **Library** (history, playlists, liked, watch later,
  your videos), **Channel** pages, **Playlist** pages, **Shorts**,
  **Downloads** (offline video).
- **Google sign-in** through an embedded WebView2 window
  ("Sign in with Google"), giving your feed, subscriptions, likes and
  history. Browsing and search work signed out too.
- **No ads**: every InnerTube response is ad-stripped before the UI sees
  it (the equivalent of the ReVanced hide-ads patches), and SponsorBlock
  segments are skipped automatically during playback.
- **Native backend**: Rust + Tauri calls YouTube's InnerTube API directly
  (`youtubei/v1/{player,browse,search,next}`). No YouTube website is
  loaded in a webview; only Google's sign-in page opens in a WebView2
  window to capture the session cookies.

## How it works

- Backend crate: `youtube-core/` with `src/youtube/` holding the
  InnerTube client (`clients.rs`, `innertube.rs`), session signing
  (`session.rs`, `SAPISIDHASH`), the QuickJS EJS player solver (`jsc.rs`
  + `assets/ejs/`), stream resolution (`player.rs`), loopback media proxy
  (`proxy.rs`), pages (`home.rs`, `search.rs`, `watch.rs`, `comments.rs`,
  `subscriptions.rs`, `library.rs`, `channel.rs`, `actions.rs`), the ad
  sanitizer (`sanitize.rs`), SponsorBlock (`sponsorblock.rs`), downloads
  (`downloads.rs`), the sign-in window (`login.rs`) and the probe report
  (`probe_report.rs`).
- Tauri commands: `src-tauri/src/yt_commands.rs` (registered in `main.rs`).
- Renderer: `src/renderer/yt-app.js` (router), `yt-bridge.js`
  (`window.youtube.*`), `yt-home.js`, `yt-search.js`, `yt-watch.js`,
  `yt-player.js`, `yt-comments.js`, `yt-library.js`, `yt-channel.js`,
  `yt-settings.js`, `yt-state.js`, `yt.css`; the shell styles are the
  original `styles*.css` / `theme.js` / `accent.js` / `fonts.js`.
- APK probe: `rvx-app-anddea-v21.45.90.apk` (`anddea.youtube` 21.45.90,
  ReVanced-anddea patched YouTube) was probed for its client identity,
  endpoints and ad-hiding patch list — see
  [`docs/youtube-apk-probe.md`](docs/youtube-apk-probe.md). Its code is
  not executed; it is reimplemented in Rust.

## Build

```sh
cargo test --workspace
cargo tauri build
```

Renderer tests run with Node:

```sh
node --test src/renderer/yt-bridge.test.mjs src/renderer/yt-state.test.mjs \
  src/renderer/yt-home.test.mjs src/renderer/yt-player.test.mjs \
  src/renderer/yt-watch.test.mjs src/renderer/yt-library.test.mjs
```

Windows installers are built by GitHub Actions (`.github/workflows/build.yml`)
on pushes to `main`/`master` and on `v*` tags.

Before any release, run `bash scripts/verify-version.sh [vX.Y.Z]` — it fails
unless `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` and `Cargo.lock`
all carry the same version (and the tag, when given).

## Credits

- **ytm-rs / Aeri** by grapedjuice (GPL-3.0): the QuickJS EJS player solver
  (`youtube-core/src/jsc.rs` + `assets/ejs/`) and the `SAPISIDHASH` session
  pattern come from it. Its GPL-3.0 `LICENSE` is at the repository root.
- **Liquid Glass shell**: the glass sidebar, topbar and theme system the UI
  is built on.
- **SponsorBlock** (`sponsor.ajay.app`) for the skip-segment data.
- **hls.js** (Apache-2.0) for HLS playback in the renderer
  (`src/renderer/vendor/hls.min.js`).

## License

GPL-3.0 (because of the ytm-rs GPL-3.0 code ported into `youtube-core`).
