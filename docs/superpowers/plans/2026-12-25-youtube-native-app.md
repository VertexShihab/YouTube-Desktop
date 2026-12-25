# Native YouTube in the YouTube Shell — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A native Windows YouTube desktop app (Tauri v2, Rust) that keeps the exact shell look and replaces the anime pages with full YouTube (home, search, watch, comments, subscriptions, library, channel, downloads, SponsorBlock, ad-free), using the APK's `ANDROID` client identity plus the `VISIONOS` client for stream URLs and the ytm-rs WebView2 Google sign-in.

**Architecture:** Add a pure-Rust crate `youtube-core` next to `youtube-core` in the Tauri workspace (InnerTube client, session/signing, QuickJS player solver, media proxy, models, ad sanitizer, SponsorBlock, downloads). `src-tauri/src/main.rs` exposes `yt_*` Tauri commands. The existing static renderer in `src/renderer/` keeps its CSS/fonts/theme/sidebar/topbar and swaps anime views for YouTube views calling `window.desktop.yt*`.

**Tech Stack:** Rust 2021, Tauri 2.13, reqwest 0.12 (rustls), tokio 1, serde/serde_json, sha1, rquickjs 0.15, base64, url, anyhow; renderer = vanilla ES modules (no framework), static HTML/CSS; build = GitHub Actions `windows-latest` (`cargo tauri build`).

**Spec:** [2026-12-25-youtube-native-app-design.md](../specs/2026-12-25-youtube-native-app-design.md)

## Global Constraints

- Exact YouTube look is kept: existing `src/renderer/styles*.css`, fonts in `src/renderer/assets/fonts/`, `theme.js`, `accent.js`, sidebar/topbar markup and brand "YouTube" stay.
- No YouTube website embedded in a webview. Only the Google sign-in page opens in a WebView2 window.
- APK `rvx-app-anddea-v21.45.90.apk` is probe-only; never execute/link its dex/native code.
- Client identities (verbatim from the probe):
  - `ANDROID`: header name `3`, version `21.45.90`, UA `com.google.android.youtube/21.45.90 (Linux; U; Android 14; en_US) gzip`, context `{"clientName":"ANDROID","clientVersion":"21.45.90","androidSdkVersion":34,"osName":"Android","osVersion":"14","hl":"en","gl":"US","userAgent":"com.google.android.youtube/21.45.90 (Linux; U; Android 14; en_US) gzip"}`
  - `VISIONOS`: header name `101`, version `1.02`, UA `Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15`, context `{"clientName":"VISIONOS","clientVersion":"1.02","deviceMake":"Apple","deviceModel":"RealityDevice17,1","userAgent":"<UA>","osName":"visionOS","osVersion":"26.5.23O471","hl":"en","gl":"US"}`
  - `WEB`: header name `1`, version fetched from youtube.com `INNERTUBE_CLIENT_VERSION` (fallback `2.20261201.00.00`), UA `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36`
  - `TVHTML5`: header name `7`, version `5.20260707`, Cobalt UA `Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version`
- InnerTube origin: `https://www.youtube.com`; endpoints `POST https://www.youtube.com/youtubei/v1/{player,browse,search,next}` with `?prettyPrint=false`, `Origin`/`X-Origin` headers as ytm-rs uses them.
- Ad sanitization: every response stripped of ad/promoted renderers before it reaches the renderer; SponsorBlock auto-skip.
- No Rust toolchain on this machine; compile/test verification happens in GitHub Actions or code review. Renderer JS can be tested with Node (`node --test`).
- Ported ytm-rs code is GPL-3.0: add `LICENSE` from ytm-rs and a NOTICE line in README (project becomes GPL-3.0).
- Reply to the user in Bangla.

## Review Focus

- A YouTube response for a video with no H.264 format, or a response where all formats are ciphered/SABR-only, must produce a typed error from `youtube-core::player::resolve_stream` (`PlayerError::NoPlayableFormat`) and the watch UI must show it, not hang.
- VisionOS/HLS URLs expire: when the proxy receives 403/410 from googlevideo mid-playback, it must return a JSON error marker (`{"yt_error":"stream_expired"}`) so the renderer re-resolves rather than freezing.
- Sign-in cancellation or closed login window must never leave a pending login hanging (always resolves `Outcome::Cancelled`/`Failed`, ytm-rs `login.rs` pattern).
- Malformed/partial InnerTube JSON (missing `title`, `thumbnail`, `runs`) must not panic any parser; every parser returns empty/default fields or a `PlayerError`, never `unwrap()`.
- `SAPISIDHASH` must never be logged; logs must not contain cookie values or stream URLs with `sig=`/`lsig=` params.

---

## File Structure

Created in `YouTube-Desktop/`:

```
youtube-core/
  Cargo.toml
  src/lib.rs
  src/error.rs            # YtError enum
  src/clients.rs          # Client struct + ANDROID/VISIONOS/WEB/TVHTML5 constants
  src/innertube.rs        # InnertubeClient: call(), visitor_data(), init visitor
  src/session.rs          # Session: cookie string, SAPISIDHASH, sign(), save/load, rotate
  src/models.rs           # Video, VideoPage, Comment, Shelf, HomePage, SearchPage, Channel, Playlist, StreamChoice
  src/sanitize.rs         # strip_ads(&mut Value), is_ad_renderer_key()
  src/parse.rs            # rendering parsing helpers (text runs, thumbnails, aria labels)
  src/home.rs             # home(), feed continuation
  src/search.rs           # search(), suggestions()
  src/watch.rs            # watch(video_id), related via continuation
  src/comments.rs         # comments(continuation), replies, comment actions
  src/subscriptions.rs    # subscriptions(), subscribe/unsubscribe
  src/library.rs         # history, playlists, liked, watch later, your videos
  src/channel.rs          # channel(handle/id)
  src/actions.rs          # like/dislike, add-to-playlist, watch later, history consent
  src/player.rs           # player responses per client, pick_streams(), resolve_stream()
  src/jsc.rs              # QuickJS EJS solver (ported from ytm-rs src/jsc.rs)
  src/assets/ejs/yt.solver.core.js
  src/assets/ejs/yt.solver.lib.min.js
  src/sponsorblock.rs     # segments(http, video_id) (ported from ytm-rs)
  src/proxy.rs            # loopback media proxy with Range/206/HEAD/CORS + stream refresh
  src/downloads.rs        # save_stream(), mux_mp4()
  src/probe_report.rs     # constants from the APK probe
src-tauri/src/main.rs     # registers yt_* commands + --yt-login child mode
src/renderer/
  yt-bridge.js            # window.youtube = { ... } wrapping desktop.yt*
  yt-state.js             # app state, router cache, formatting helpers
  yt-home.js              # Home view
  yt-search.js            # Search results + suggestions
  yt-watch.js             # Watch view (video, metadata, actions, comments, related)
  yt-player.js            # video+audio/HLS playback via proxy, quality, speed, SponsorBlock
  yt-library.js          # Library (history, playlists, liked, watch later, downloads)
  yt-channel.js          # Channel view
  yt-settings.js         # Settings (account, playback, SponsorBlock, downloads, language, theme)
  yt.css                   # YouTube page styles layered on YouTube styles
  index.html             # nav + scripts swapped to YouTube views
```

---

### Task 1: Create the `youtube-core` crate skeleton with error, clients and InnerTube call

**Files:**
- Create: `youtube-core/Cargo.toml`, `youtube-core/src/lib.rs`, `youtube-core/src/error.rs`, `youtube-core/src/clients.rs`, `youtube-core/src/innertube.rs`
- Modify: `Cargo.toml` (workspace members)

**Interfaces:**
- Produces: `youtube_core::clients::{Client, ANDROID, VISIONOS, WEB, TVHTML5}`, `youtube_core::innertube::InnertubeClient` with `new(http: reqwest::Client) -> Self`, `call(&self, client: &Client, endpoint: &str, mut body: serde_json::Value, session: Option<&Session>) -> Result<serde_json::Value, YtError>`, `visitor_data(&self) -> String`; `youtube_core::error::YtError` (`#[derive(Debug, thiserror::Error)]`).

- [x] **Step 1: Add crate files**

`youtube-core/Cargo.toml`:
```toml
[package]
name = "youtube-core"
version = "0.1.0"
edition = "2021"
description = "Native YouTube InnerTube client"
license = "GPL-3.0-only"

[dependencies]
anyhow = "1"
base64 = "0.22"
crossbeam-channel = "0.5"
directories = "6"
log = "0.4"
rquickjs = "0.15"
reqwest = { version = "0.12", default-features = false, features = ["rustls-tls", "rustls-tls-native-roots", "gzip", "json"] }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
sha1 = "0.10"
sha2 = "0.10"
thiserror = "2"
tokio = { version = "1", features = ["rt-multi-thread", "macros", "sync", "time", "fs"] }
url = "2"

[dev-dependencies]
tokio = { version = "1", features = ["macros", "rt", "time"] }
```

`Cargo.toml` workspace members: `members = ["youtube-core", "youtube-core", "src-tauri"]`.

`youtube-core/src/clients.rs`:
```rust
#[derive(Clone, Copy, Debug)]
pub struct Client {
    pub name: &'static str,
    pub header_id: &'static str, // X-YouTube-Client-Name
    pub version: &'static str,  // X-YouTube-Client-Version
    pub user_agent: &'static str,
    pub device_make: Option<&'static str>,
    pub device_model: Option<&'static str>,
    pub os_name: &'static str,
    pub os_version: &'static str,
    pub android_sdk: Option<u32>,
}

impl Client {
    /// Body for `context.client` (hl/gl/visitorData are filled by InnertubeClient::call).
    pub fn context(&self) -> serde_json::Value { /* name/version/ua/device/os per constants */ }
}
pub const ANDROID: Client = ...;   // exact values from Global Constraints
pub const VISIONOS: Client = ...;
pub const WEB: Client = ...;
pub const TVHTML5: Client = ...;
```

`innertube.rs`:
```rust
pub struct InnertubeClient { http: reqwest::Client, visitor: Mutex<Option<String>>, locale: Mutex<(String, String)> }
impl InnertubeClient {
    pub fn new(http: reqwest::Client) -> Self;                  // locale ("en", "US")
    pub fn set_locale(&self, hl: &str, gl: &str);
    pub fn visitor_data(&self) -> String;                     // cached or "Cgt..."; set_visitor(&self, v: &str)
    pub fn set_visitor(&self, visitor: &str);
    pub async fn call(&self, client: &Client, endpoint: &str, body: serde_json::Value, session: Option<&Session>) -> Result<serde_json::Value, YtError>;
}
```
`call` does: build URL `https://www.youtube.com/youtubei/v1/{endpoint}?prettyPrint=false`; headers `Content-Type: application/json`, `User-Agent: client.user_agent`, `X-YouTube-Client-Name`, `X-YouTube-Client-Version`, `X-Goog-Visitor-Id` when visitor known, `Origin` + `X-Origin: https://www.youtube.com`; if `session` given, add `session.sign(req, "https://www.youtube.com")?` headers; body gets `context.client = client.context()` + `hl`/`gl`/`visitorData`, keeping caller fields; POST JSON; on non-2xx return `YtError::Http(status, body_excerpt_max_300_chars)`; parse JSON; capture `responseContext.visitorData` into the cache; return Value. No cookie or URL with `sig` is ever logged.

`error.rs`:
```rust
#[derive(Debug, thiserror::Error)]
pub enum YtError {
    #[error("network error: {0}")] Network(String),
    #[error("HTTP {0}")] Http(u16, String),
    #[error("invalid response: {0}")] Parse(String),
    #[error("not signed in")] NotSignedIn,
    #[error("sign in needed: {0}")] SignInRequired(String),
    #[error("no playable format: {0}")] NoPlayableFormat(String),
    #[error("stream expired")] StreamExpired,
    #[error("player error: {0}")] Player(String),
    #[error("{0}")] Other(String),
}
```

- [x] **Step 2: Write unit tests** in `youtube-core/src/clients.rs` and `innertube.rs` (`#[cfg(test)] mod tests`):
```rust
#[test] fn android_identity_matches_probe() {
    assert_eq!(ANDROID.name, "ANDROID"); assert_eq!(ANDROID.header_id, "3"); assert_eq!(ANDROID.version, "21.45.90");
    let c = ANDROID.context(); assert_eq!(c["clientName"], "ANDROID"); assert_eq!(c["androidSdkVersion"], 34);
}
#[test] fn visionos_identity_matches_probe() {
    assert_eq!(VISIONOS.header_id, "101"); assert_eq!(VISIONOS.version, "1.02"); assert_eq!(VISIONOS.name, "VISIONOS");
}
#[tokio::test] async fn call_adds_context_and_locale() { /* use a mock via wiremock-free local tokio TcpListener returning fixed JSON; assert body sent contains context.client.clientName and hl/gl */ }
#[tokio::test] async fn http_error_becomes_yt_error() { /* local server returns 403; expect YtError::Http(403, ..) */ }
```

- [x] **Step 3: Run `cargo test -p youtube-core`** in CI/local shell; expected: all pass.

- [x] **Step 4: Commit** `git add Cargo.toml youtube-core && git commit -m "add youtube-core crate with InnerTube clients"`

---

### Task 2: Session (cookies, SAPISIDHASH, persistence, rotation) ported from ytm-rs `webmusic.rs`

**Files:**
- Create: `youtube-core/src/session.rs`, `youtube-core/src/assets/ejs/yt.solver.core.js`, `youtube-core/src/assets/ejs/yt.solver.lib.min.js` (copied verbatim from `ytm-rs-main/assets/ejs/`), `youtube-core/LICENSE` (copied from `ytm-rs-main/LICENSE`)

**Interfaces:**
- Produces: `youtube_core::session::Session` with `new(cookie: String, session_index: u32, page_id: Option<String>) -> Self`, `has_auth_cookie(&self) -> bool`, `authorization(&self, origin: &str) -> Result<String, YtError>`, `sign(&self, req: reqwest::RequestBuilder, origin: &str) -> Result<reqwest::RequestBuilder, YtError>`, `updated<'a>(&self, set_cookies: impl IntoIterator<Item = &'a str>) -> Option<Self>`, `save(&self, dir: &Path) -> bool`, `load(dir: &Path) -> Option<Self>`, `remove(dir: &Path)`, `cookie(&self) -> &str`.

- [x] **Step 1: Port** ytm-rs `webmusic.rs` lines 49–270 (`Session`, `authorization`, `sign`, `updated`, `save`, `load`, `remove`) filtering `WebMusic`-specific bits; file name `session.json` inside `dir.join("youtube")`; adjust `une file` imports (`sha1::Sha1`, `sha2::Digest`).
- [x] **Step 2: Write tests** ported from ytm-rs `webmusic.rs` tests: `has("SID=x; SAPISID=abc") == true`, `has("SID=x; SAPISID=") == false`, `authorization("https://www.youtube.com")` starts with `"SAPISIDHASH "` and contains `SAPISID1PHASH` and `SAPISID3PHASH` when those cookies exist, `updated` keeps only youtube.com-wide non-deleted cookies, `save/load` round trip in a temp dir, `same_login` returns false when SAPISID changes.
- [x] **Step 3: Run `cargo test -p youtube-core session`**; expected: pass.
- [x] **Step 4: Commit** `add Session with SAPISIDHASH signing`

---

### Task 3: Models and response parser helpers (`models.rs`, `parse.rs`)

**Files:**
- Create: `youtube-core/src/models.rs`, `youtube-core/src/parse.rs`

**Interfaces:**
- Produces (all `Serialize, Deserialize, Clone, Debug`, camelCase JSON via `#[serde(rename_all = "camelCase")]`):
```rust
pub struct Thumbnail { pub url: String, pub width: u32, pub height: u32 }
pub struct Video {
    pub id: String, pub title: String, pub channel_id: String, pub channel_name: String,
    pub thumbnails: Vec<Thumbnail>, pub duration_secs: u64, pub view_count: Option<u64>,
    pub published_time: String, pub description: String, pub is_live: bool, pub is_short: bool,
}
pub struct VideoDetails { pub id: String, pub title: String, pub description: String, pub channel_id: String, pub channel_name: String, pub channel_thumbnails: Vec<Thumbnail>, pub subscriber_count: String, pub view_count: u64, pub like_count: Option<u64>, pub published_time: String, pub thumbnails: Vec<Thumbnail>, pub duration_secs: u64, pub category: String, pub keywords: Vec<String> }
pub struct Subtitle { pub url: String, pub language_code: String, pub name: String, pub is_default: bool }
pub struct StreamChoice { pub kind: String /* "hls" | "progressive" | "dash_pair" */, pub url: String, pub audio_url: Option<String>, pub label: String, pub height: u32, pub mime: String, pub expires_at: Option<u64> }
pub struct WatchPage { pub details: VideoDetails, pub related: Vec<Video>, pub comments_continuation: Option<String>, pub comments_title: String, pub subtitles: Vec<Subtitle>, pub streams: Vec<StreamChoice>, pub sponsor_segments: Vec<SponsorSegment> }
pub struct Comment { pub id: String, pub author: String, pub author_channel_id: String, pub author_thumbnails: Vec<Thumbnail>, pub text: String, pub like_count: String, pub published_time: String, pub is_pinned: bool, pub is_owner: bool, pub replies_continuation: Option<String>, pub replies: Vec<Comment>, pub reply_count: Option<u64> }
pub struct CommentsPage { pub comments: Vec<Comment>, pub continuation: Option<String>, pub comment_count: String }
pub struct Shelf { pub title: String, pub videos: Vec<Video>, pub playlists: Vec<Playlist>, pub channels: Vec<Channel>, pub continuation: Option<String> }
pub struct HomePage { pub shelves: Vec<Shelf>, pub chips: Vec<Chip>, pub continuation: Option<String> }
pub struct Chip { pub label: String, pub params: String }
pub struct SearchPage { pub videos: Vec<Video>, pub playlists: Vec<Playlist>, pub channels: Vec<Channel>, pub continuation: Option<String>, pub corrections: Vec<String> }
pub struct Playlist { pub id: String, pub title: String, pub thumbnails: Vec<Thumbnail>, pub video_count: u64, pub author: String }
pub struct Channel { pub id: String, pub title: String, pub thumbnails: Vec<Thumbnail>, pub subscribers: String, pub handle: String, pub description: String }
pub struct LibraryPage { pub history: Vec<Video>, pub playlists: Vec<Playlist>, pub liked: Vec<Video>, pub watch_later: Vec<Video>, pub your_videos: Vec<Video>, pub continuation: Option<String> }
pub struct SponsorSegment { pub start: f64, pub end: f64, pub category: String, pub video_duration: f64 }
pub struct ProbeReport { pub apk_package: String, pub apk_version: String, pub android_client: ... , ... }
```
- Produces helpers in `parse.rs`: `pub fn runs_text(node: &Value) -> String` (joins `runs[].text` or `simpleText`), `pub fn thumbnails(node: &Value) -> Vec<Thumbnail>` (normalizes `//` to `https://`, picks `thumbnails` array from any renderer), `pub fn duration_secs(label: &str) -> u64` (handles `H:MM:SS`, `MM:SS`, and live labels → 0), `pub fn parse_count(label: &str) -> Option<u64>` (handles `1.2M views`, `1.234.567 views`, `12K`).

- [x] **Step 1: Implement models + helpers** as above.
- [x] **Step 2: Tests** in `parse.rs`: `runs_text` on `{"simpleText":"Hi"}` → `"Hi"`, `{"runs":[{"text":"A"},{"text":"B"}]}` → `"AB"`, missing → `""`; `duration_secs("1:02:03")==3723`, `("4:05")==245`, `("")==0`; `parse_count("1.2M views")==Some(1_200_000)`, `("1,234 views")==Some(1234)`, `("123K views")==Some(123_000)`, `("No views")==None`; `thumbnails` with `//i.ytimg.com/...` → `https://i.ytimg.com/...`; empty object → empty vec, no panic.
- [x] **Step 3: Run `cargo test -p youtube-core parse`**; expected: pass.
- [x] **Step 4: Commit** `add youtube-core models and parse helpers`

---

### Task 4: Ad sanitizer (`sanitize.rs`)

**Files:**
- Create: `youtube-core/src/sanitize.rs`

**Interfaces:**
- Produces: `pub fn is_ad_key(key: &str) -> bool`, `pub fn strip_ads(value: &mut serde_json::Value) -> usize` (returns count removed), `pub fn has_ad_renderer(v: &serde_json::Value) -> bool`.

Key list (case-insensitive substring match on object keys): `adPlacements`, `adSlots`, `adSlotRenderer`, `playerAds`, `adBreakHeartbeatParams`, `promotedVideoRenderer`, `promotedSparklesWebRenderer`, `promotedSparklesTextSearchRenderer`, `statementBannerRenderer`, `compactPromotedVideoRenderer`, `compactPromotedVideoRenderer`, `displayAdRenderer`, `inFeedAdLayoutRenderer`, `searchPyvRenderer`, `bannerPromoRenderer`, `brandVideoShelfRenderer`, `brandVideoSingletonRenderer`, `videoMastheadAdV3Renderer`, `adsEngagementPanelContentRenderer`, `adPlacementRenderer`, `adSlotMetadata`, `adBreakServiceRenderer`, `sparklesWebRenderer`, `featuredPromoRenderer`, `buttonContainerRenderer` only when inside a removed ad node (not used standalone), `merchandiseShelfRenderer`, `videoRenderer` whose JSON contains `adPlacements` or `paidPromotion` (when true).

- [x] **Step 1: Implement** recursive walk over objects and arrays removing any key for which `is_ad_key` is true; also remove array elements whose only key is an ad renderer key. Return count.
- [x] **Step 2: Tests**: `strip_ads` on `{"adPlacements":[{"adPlacementRenderer":{}}],"streamingData":{"formats":[{"itag":18}]}}` returns 1 and leaves `streamingData` intact; nested `{"contents":{"items":[{"adSlotRenderer":{}},{"videoRenderer":{"title":"V"}}]}}` → only the video remains; on a real-shaped watch response with `engagementPanels` containing `adsEngagementPanelContentRenderer` → removed; input with no ads → 0 changes; `is_ad_key("playerAds")==true`, `is_ad_key("playerConfig")==false`.
- [x] **Step 3: Run `cargo test -p youtube-core sanitize`**; expected: pass.
- [x] **Step 4: Commit** `add ad renderer sanitizer`

---

### Task 5: QuickJS player solver (`jsc.rs`) ported from ytm-rs

**Files:**
- Create: `youtube-core/src/jsc.rs` (copy from `ytm-rs-main/src/jsc.rs`, changing `crate::cache::trim` and `crate::unix_secs` usages to local helpers)

**Interfaces:**
- Produces: `pub enum Script { Web, Tv }`, `pub struct Player { pub id: String, pub sts: u32, script: Script }`, `pub struct Solver` with `new(data_dir: &Path) -> Self`, `pub async fn player(&self, http: &reqwest::Client, script: Script) -> anyhow::Result<Player>`, `pub async fn solve(&self, player: &Player, n: Option<String>, sig: Option<String>) -> anyhow::Result<(Option<String>, Option<String>)>`.

- [x] **Step 1: Copy** `ytm-rs-main/src/jsc.rs` and assets to `youtube-core/src/jsc.rs` and `youtube-core/src/assets/ejs/`; replace `crate::cache::trim(&dir, ".sts", u64::MAX, |_, _| false)` with a local `trim_sts(&dir)` that removes `.sts` files other than the newest; replace `crate::unix_secs()` with a local fn.
- [x] **Step 2: Tests** (port from ytm-rs `jsc.rs` tests): `signature_timestamp` parsing on a fixture string, `player_id` parsing from iframe_api fixture. If ytm-rs has no test for these, add:
```rust
#[test] fn player_id_from_iframe_api() {
    let html = r#"yt.player.scriptUrl = "/s/player/abc123/player_ias.vflset/en_US/base.js";"#;
    assert_eq!(player_id(html).as_deref(), Some("abc123"));
}
```
- [x] **Step 3: Run `cargo test -p youtube-core jsc`**; expected: pass.
- [x] **Step 4: Commit** `port QuickJS EJS player solver`

---

### Task 6: Player module (`player.rs`): player calls, stream picking and resolution

**Files:**
- Create: `youtube-core/src/player.rs`

**Interfaces:**
- Consumes: `InnertubeClient::call`, `clients::{ANDROID, VISIONOS, WEB, TVHTML5}`, `models::{StreamChoice, Subtitle}`, `jsc::Solver`.
- Produces:
```rust
pub struct PlayerInfo { pub video_id: String, pub streams: Vec<StreamChoice>, pub subtitles: Vec<Subtitle>, pub playability_status: String, pub reason: Option<String>, pub details: Option<models::VideoDetails>, pub ad_count_stripped: usize }
pub async fn player_raw(client: &InnertubeClient, which: &Client, video_id: &str, session: Option<&Session>) -> Result<serde_json::Value, YtError>;
pub fn pick_streams(resp: &serde_json::Value, video_id: &str) -> Result<Vec<StreamChoice>, YtError>;
pub fn extract_subtitles(resp: &serde_json::Value) -> Vec<Subtitle>;
pub async fn resolve_stream(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, max_height: u32) -> Result<PlayerInfo, YtError>;
```
Strategy inside `resolve_stream`: (1) call `player_raw` with `VISIONOS`; require `playabilityStatus.status == "OK"`; `pick_streams` selects H.264 (`video/mp4; codecs="avc1...`) adaptive formats up to `max_height` (default 1080) + AAC audio (`140` preferred, then `139`), returns `StreamChoice { kind: "dash_pair", url: video.url, audio_url: Some(audio.url), height, label: qualityLabel, mime }`, and if `hlsManifestUrl` exists also appends `StreamChoice { kind: "hls", url: hlsManifestUrl, label: "HLS", .. }`; (2) if visionOS not OK → call `ANDROID` (APK identity); if `streamingData.formats` has a progressive mp4 (itag 18 or 22) with `url` → `progressive`; if only `signatureCipher` → solve via `solver` + `WEB` player script (`Script::Web`) and build URL; (3) if still nothing → `WEB` (`session` required if signed in needed) with solver; (4) `TVHTML5` with `solver.player(http, Script::Tv).sts` and ytm-rs `tv.rs` body; else `Err(YtError::NoPlayableFormat(reason))`. `playabilityStatus != OK` with reason containing "Sign in" → `YtError::SignInRequired(reason)`.

`extract_subtitles`: from `captions.playerCaptionsTracklistRenderer.captionTracks[]` → `Subtitle { url: baseUrl + "&fmt=vtt", language_code, name: runs_text(name), is_default }`.

- [x] **Step 1: Write failing tests** with fixture JSON in `youtube-core/src/testdata/`:
  - `visionos_player.json`: trimmed version of the live visionOS response with 2 H.264 video formats (`itag 137`, `136`), audio 140, `hlsManifestUrl` → `pick_streams` returns 3 choices: 1080 dash_pair, 720 dash_pair, hls; URLs equal fixture URLs.
  - `android_player.json`: trimmed response with `formats: [{"itag":18,"url":"https://x/itag18","mimeType":"video/mp4; codecs=\"avc1.42001E, mp4a.40.2\""}]` and adaptive formats without url → `pick_streams` returns 1 progressive choice.
  - `blocked_player.json`: `{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you're not a bot"}}` → `player_raw` + `playability_status` path gives `YtError::SignInRequired` containing the reason.
  - `no_formats.json`: OK status, formats only VP9 → `pick_streams` gives `Err(YtError::NoPlayableFormat(_))`.
  - `cipher_player.json`: `signatureCipher` form ⇒ URL solver applied; test the pure helper `solved_url(raw_url, sig, n_js)` by splitting: `pub fn apply_challenge(raw: &str, sig: Option<&str>, n: Option<&str>) -> String`.
- [x] **Step 2: Run tests** `cargo test -p youtube-core player`; expected FAIL (missing module).
- [x] **Step 3: Implement** `player.rs`.
- [x] **Step 4: Run tests**; expected PASS.
- [x] **Step 5: Commit** `add player module with stream picking from visionOS/ANDROID/WEB/TV`

---

### Task 7: Home feed (`home.rs`)

**Files:** Create `youtube-core/src/home.rs`

**Interfaces:** `pub async fn home(client: &InnertubeClient, session: Option<&Session>) -> Result<HomePage, YtError>`, `pub async fn home_continue(client: &InnertubeClient, token: &str, session: Option<&Session>) -> Result<Shelf, YtError>`.

- [x] **Step 1: Write tests** with fixtures:
  - `home_web_signed_in.json`: WEB `browse` `FEwhat_to_watch` with `richGridRenderer.contents` containing `richItemRenderer -> videoRenderer` (2 videos) and `richSectionRenderer` shelves, plus `chipCloudChipRenderer` chips `All / Music / Gaming` → `home` returns 2 shelves/videos with titles, ids, channel names, thumbnails, view counts.
  - `home_android_classic.json`: classic `twoColumnBrowseResultsRenderer`/`richGridRenderer` with an `adSlotRenderer` item → ad item is absent from the returned `HomePage`.
  - `home_element.json`: the new `elementRenderer` shape (as returned by ANDROID today: `searchBarEntryPointViewModel` and `feedNudgeModel`) → returns empty shelves, no panic, `continuation: None`.
- [x] **Step 2: Implement** the parser handling `contents` → `richGridRenderer.contents` | `twoColumnBrowseResultsRenderer.tabs[].tabRenderer.content.richGridRenderer` | `sectionListRenderer.contents[]`, mapping `richItemRenderer.content.videoRenderer`, `richItemRenderer.content.reelShelfRenderer` (as shorts shelf), `shelfRenderer`, `richSectionRenderer`, `compactVideoRenderer`. Must call `sanitize::strip_ads` on the response first. Home request: `WEB` client (classic renderers) with session when signed in; if signed-out WEB home is empty, fall back to `ANDROID` browse `FEtrending` (`browseId: "FEtrending"`) for a non-empty home.
- [x] **Step 3: Run tests**; expected PASS.
- [x] **Step 4: Commit** `add home feed parsing`

---

### Task 8: Search and suggestions (`search.rs`)

**Files:** Create `youtube-core/src/search.rs`

**Interfaces:** `pub async fn search(client: &InnertubeClient, query: &str, continuation: Option<&str>, session: Option<&Session>) -> Result<SearchPage, YtError>`, `pub async fn suggestions(client: &InnertubeClient, query: &str) -> Result<Vec<String>, YtError>`.

- [x] **Step 1: Tests** with fixtures:
  - `search_web.json`: WEB `/search` result containing 2 `videoRenderer` (with title, channel, views, lengthText, thumbnails), 1 `channelRenderer`, 1 `playlistRenderer`, 1 `reelShelfRenderer` → parser returns 2 videos (is_short false), 1 channel, 1 playlist, plus continuations.
  - `search_android_compact.json`: ANDROID `/search` result with `compactVideoRenderer` → parsed as videos.
  - `search_empty.json`: `{"contents":{}}` → empty page, no panic.
  - `suggest.json`: `{"query":"bang","suggestions":[{"tooltipType":"YT_SUGGESTION","id":"videos","data":["bangla song","bangla movie"]}]}` → `["bangla song","bangla movie"]`.
- [x] **Step 2: Implement**: `search` calls `WEB` `/search` with `{"query": q, "continuation": token, "params": None}`; if signed in uses session; parses `contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[]` (`itemSectionRenderer.contents[]`), handling `videoRenderer`, `compactVideoRenderer`, `channelRenderer`, `playlistRenderer`, `reelShelfRenderer` (`items[].reelItemRenderer`), `richItemRenderer`. `suggestions` calls `https://suggestqueries.google.com/complete/search?client=firefox&hl=en&q=<encoded>` (plain JSON array) — fallback to YouTube's `youtubei/v1/complete` if non-200.
- [x] **Step 3: Run tests**; expected PASS.
- [x] **Step 4: Commit** `add search and suggestions`

---

### Task 9: Watch page (`watch.rs`)

**Files:** Create `youtube-core/src/watch.rs`

**Interfaces:**
- Consumes: `player::resolve_stream`, `sanitize::strip_ads`.
- Produces: `pub async fn watch(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, max_height: u32) -> Result<WatchPage, YtError>`.

- [x] **Step 1: Tests** with fixtures:
  - `watch_web.json`: WEB `/next` classic `twoColumnWatchNextResults.results.results.contents` containing `videoPrimaryInfoRenderer` (title, viewCount, dateText), `videoSecondaryInfoRenderer` (owner `videoOwnerRenderer` with channel name/id/thumbnails/subscriberCountText, description), `secondaryResults` with `compactVideoRenderer` related videos, `engagementPanels[]` with `engagement-panel-comments-section` whose continuation token is `"TOKEN123"` → parsed details, 2 related, `comments_continuation: Some("TOKEN123")`.
  - `watch_android_element.json`: ANDROID `/next` new `elementRenderer` shape → parser doesn't panic; title from first `title.content`; comments continuation from engagement panel if present (note: ANDROID comments panel exists with continuation).
  - `player_ok.json` (visionOS fixture from Task 6) → `streams` non-empty and contains an hls + 1080p dash_pair.
  - `player_login_required.json` → `Err(YtError::SignInRequired(_))`.
- [x] **Step 2: Implement**: call `/next` with `WEB` client (session when signed in) and `{"videoId": id}`; sanitize; parse primary/secondary info + related (`secondaryResults.results[]` → `compactVideoRenderer` | `lockupViewModel` | `reelShelfRenderer`); find comments continuation: any `engagementPanels[].engagementPanelSectionListRenderer` with `panelIdentifier == "engagement-panel-comments-section"` → first string `continuation` found recursively; call `player::resolve_stream` for streams; extract subtitles; fetch SponsorBlock segments if `session`/setting enabled (default true) via `sponsorblock::segments(http, id)` ignoring errors; assemble `WatchPage`.
- [x] **Step 3: Run tests**; expected PASS.
- [x] **Step 4: Commit** `add watch page parsing`

---

### Task 10: Comments (`comments.rs`) and SponsorBlock port (`sponsorblock.rs`)

**Files:** Create `youtube-core/src/comments.rs`, `youtube-core/src/sponsorblock.rs`

**Interfaces:** `pub async fn comments(client: &InnertubeClient, continuation: &str, session: Option<&Session>) -> Result<CommentsPage, YtError>`, `pub async fn replies(client: &InnertubeClient, continuation: &str, session: Option<&Session>) -> Result<CommentsPage, YtError>`; `pub async fn segments(http: &reqwest::Client, video_id: &str) -> anyhow::Result<Vec<models::SponsorSegment>>`.

- [x] **Step 1: Copy** `ytm-rs-main/src/sponsorblock.rs` → `youtube-core/src/sponsorblock.rs`, change `CATEGORIES` to `r#"["sponsor","selfpromo","interaction","intro","outro","preview","music_offtopic"]"#`, return `Vec<models::SponsorSegment>` with `category` included (raw JSON has `category` field — add it to `Raw`).
- [x] **Step 2: Tests** for SponsorBlock: parse a fixture `[{"videoID":"dQw4w9WgXcQ","segments":[{"segment":[0.0,5.0],"category":"intro","actionType":"skip","videoDuration":213.0}]}]` → 1 segment with category `"intro"`; 404 → empty; hash prefix `Sha256(video_id)` first 4 hex digits = `sha256("dQw4w9WgXcQ")[0..4]` (calculate in test via `Sha256::digest`).
- [x] **Step 3: Tests** for comments with fixture `comments_web.json` (response from WEB `/next` continuation): `commentThreadRenderer.commentViewModel.commentViewModel` → `commentEntityPayload` with `properties.content.content`, `author.displayName`, `author.avatar.thumbnails`, `toolbar.likeCountNotliked`, `publishedTime`, plus `replies.commentRepliesRenderer.contents[].continuationItemRenderer.button.buttonRenderer.command.continuationCommand.token`; response also has next `continuationItemRenderer` at `contents.sectionListRenderer.contents[].commentThreadRenderer...` or `onResponseReceivedEndpoints[].appendContinuationItemsAction.continuationItems[]` → parser returns 2 comments with text/authors/likes, `continuation: Some(...)` and comment_count from `commentsHeaderRenderer.countText`.
- [x] **Step 4: Implement** parser: collect `commentEntityPayload[]` from `frameworkUpdates.entityBatchUpdate.mutations[]` (keyed by `payload.commentEntityPayload.properties.commentId`), and `commentViewModel.commentViewModel` nodes (from `onResponseReceivedEndpoints[].reloadContinuationItemsCommand.continuationItems` / `appendContinuationItemsAction.continuationItems` / `contents.sectionListRenderer.contents[]`) to get order, pinned/owner state, reply tokens. Robust fallback: also parse classic `commentRenderer` (older shape) into the same `Comment`.
- [x] **Step 5: Run tests** `cargo test -p youtube-core comments sponsorblock`; expected PASS.
- [x] **Step 6: Commit** `add comments and SponsorBlock`

---

### Task 11: Subscriptions, Library, Channel, Actions (`subscriptions.rs`, `library.rs`, `channel.rs`, `actions.rs`)

**Files:** Create the four modules.

**Interfaces:**
- `pub async fn subscriptions(client: &InnertubeClient, http: &reqwest::Client, session: &Session) -> Result<Vec<Video>, YtError>` — browse `FEsubscriptions` with `WEB` signed-in; fallback to `/feed/subscriptions` via `browseId: "FEsubscriptions"`; if not signed in → `Err(YtError::NotSignedIn)`.
- `pub async fn library(client: &InnertubeClient, session: &Session) -> Result<LibraryPage, YtError>` — browse `FElibrary` (or `FEhistory` + `FEplaylists` + `FEliked` + `FEwatch_later` individually, signed-in WEB).
- `pub async fn playlist_items(client: &InnertubeClient, playlist_id: &str, continuation: Option<&str>, session: Option<&Session>) -> Result<Vec<Video>, YtError>` — browse `VL{playlist_id}` (`WL` for watch later, `LL` for liked).
- `pub async fn channel(client: &InnertubeClient, channel_id: &str, tab: Option<&str>, continuation: Option<&str>, session: Option<&Session>) -> Result<ChannelPage, YtError>` where `pub struct ChannelPage { pub channel: Channel, pub videos: Vec<Video>, pub shorts: Vec<Video>, pub playlists: Vec<Playlist>, pub continuation: Option<String> }` — browse `UC...` (`UC` id) and tab params (`EgZ2aWRlb3PyBgQKAjoA` videos, `EgZzaG9ydHPyBgUKA5oBAA%3D%3D` shorts, `EglwbGF5bGlzdHM%3D` playlists).
- `pub enum Action { Like, Dislike, Unlike, Subscribe { channel_id: String }, Unsubscribe { channel_id: String }, AddToWatchLater { video_id: String }, AddToPlaylist { video_id: String, playlist_id: String }, RemoveFromWatchLater { video_id: String } }`, `pub async fn act(client: &InnertubeClient, session: &Session, action: Action) -> Result<(), YtError>` — calls `/youtubei/v1/like/like`, `/like/dislike`, `/subscription/subscribe`, `/subscription/unsubscribe`, `/browse/edit_playlist` with signed-in WEB session.
- `pub async fn save_to_history(client: &InnertubeClient, session: &Session, video_id: &str) -> Result<(), YtError>` — `/youtubei/v1/history` or `/feedback` using `{"videoId": id}`; if API rejects, log and return Ok (history is best-effort).

- [x] **Step 1: Tests** with fixtures: `subscriptions_web.json` (WEB `FEsubscriptions` grid with 2 videos) → 2 videos; `library_web.json` with sections History/Playlists/Watch later/Liked → parsed; `channel_web.json` (header `pageHeaderViewModel` with channel title `"Test Channel"`, videos tab with 2 `videoRenderer`) → parsed; no session → `subscriptions` returns `Err(YtError::NotSignedIn)`; `act` body assertions via a mock server: Like sends `{"videoId":"abc","target":{"videoId":"abc"}}` to `/youtubei/v1/like/like`, Subscribe sends `{"channelIds":["UC1"]}` to `/subscription/subscribe`.
- [x] **Step 2: Implement** modules using `client.call(&WEB, ...)` + `session.sign` and parsers reusing `parse.rs`.
- [x] **Step 3: Run tests**; expected PASS.
- [x] **Step 4: Commit** `add subscriptions, library, channel and actions`

---

### Task 12: Loopback media proxy with Range/HEAD/CORS and stream URLs (`proxy.rs`)

**Files:** Create `youtube-core/src/proxy.rs`

**Interfaces:**
- Produces: `pub struct MediaProxy` with `pub fn start() -> std::io::Result<MediaProxy>`, `pub fn base_url(&self) -> String` (e.g. `http://127.0.0.1:53112`), `pub fn media_url(&self, encoded_target: &str) -> String`, `pub fn register_stream(&self, id: &str, targets: Vec<ProxyTarget>)`; `pub struct ProxyTarget { pub url: String, pub user_agent: String, pub referer: Option<String> }`.
- Route: `GET/HEAD {base}/media?u=<percent-encoded target url>&ua=<percent-encoded ua id>`; reverse lookup of UA from registered targets by `ua id`; headers added: `User-Agent`, `Origin: https://www.youtube.com`, `Referer: https://www.youtube.com/`; forwards request `Range`; forwards upstream `Content-Type`, `Content-Length`, `Content-Range`, `Accept-Ranges`; status passes through (200/206/416); CORS `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Headers: *`, `Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, Content-Type`, `Access-Control-Allow-Methods: GET, HEAD, OPTIONS`; on upstream 403/410 returns HTTP 410 with JSON body `{"yt_error":"stream_expired"}` and header `X-Yt-Error: stream_expired`; OPTIONS → 204 with CORS headers; streams body in 64 KiB chunks without buffering the whole file.
- For HLS (`kind: "hls"`): `GET {base}/hls?u=<manifest url>&ua=<id>` fetches master, rewrites every URI (`#EXT-X-MEDIA:URI="..."` and segment lines) to go through `/media?u=...`, returns rewritten playlist with `Content-Type: application/vnd.apple.mpegurl`; hls.js in the renderer can also play MPEG-TS segments through it (a `<video>` cannot play YouTube's TS groups directly).

- [x] **Step 1: Tests** using a local `tokio::net::TcpListener` upstream: upstream returns 206 with `Content-Range: bytes 0-99/1000` for a Range request → proxy response is 206 with same Content-Range and 100 bytes; upstream returns 403 → proxy returns 410 and body contains `"stream_expired"`; OPTIONS returns 204 with CORS headers; HEAD returns headers without body and upstream receives HEAD; `rewrite_master_playlist` turns `#EXT-X-MEDIA:URI="https://a/x.m3u8",TYPE=AUDIO` and `https://a/seg.ts` into proxy URLs; query `u` percent-encoding round trip.
- [x] **Step 2: Implement** with `std::net::TcpListener` on a background thread + blocking reqwest (like `youtube-core/src/proxy.rs`) or tokio `TcpListener` with reqwest async (prefer async reqwest since youtube-core already has reqwest with rustls; no extra dep).
- [x] **Step 3: Run tests** `cargo test -p youtube-core proxy`; expected PASS.
- [x] **Step 4: Commit** `add Range-capable loopback media proxy`

---

### Task 13: Downloads (`downloads.rs`)

**Files:** Create `youtube-core/src/downloads.rs`

**Interfaces:**
- Produces: `pub async fn download_video(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, dir: &Path, quality: u32, session: Option<&Session>, progress: impl Fn(u64, u64) + Send + 'static) -> Result<PathBuf, YtError>` — resolves streams, downloads video (H.264) and audio (AAC) with `Range` requests, writes `{id}.mp4`. `pub fn mux_mp4(video_init_and_segments: &[u8], audio: &[u8]) -> Result<Vec<u8>, YtError>` or — simpler and preferred — save two files `{id}.video.mp4` + `{id}.audio.m4a` and play them synchronized in the offline player, avoiding a full MP4 muxer. Decision: **store `.video.mp4` + `.audio.m4a` pair** and list as a single offline item; the offline player syncs `<video>` with `<audio>` exactly like online playback. Document in README that files are a pair.

- [x] **Step 1: Tests**: `download_targets(&stream: &StreamChoice) -> (String, Option<String>)` pure helper: dash_pair → (video url, Some(audio url)); progressive → (url, None); hls → error `YtError::NoPlayableFormat("HLS not downloadable")`. Progress callback receives increasing bytes. Test via local mock upstream serving 200 bytes, verifying pair files created with correct sizes.
- [x] **Step 2: Implement** using streaming reqwest response chunks → tokio fs writes; partial files removed on error; `cancel` flag via `Arc<AtomicBool>`.
- [x] **Step 3: Run tests**; expected PASS.
- [x] **Step 4: Commit** `add downloads`

---

### Task 14: Probe report module (`probe_report.rs`) + docs

**Files:** Create `youtube-core/src/probe_report.rs`; Create `YouTube-Desktop/docs/youtube-apk-probe.md`

**Interfaces:** `pub const PROBE: ProbeReport` with all constants from the probe (package, version, versionCode, client identity strings, endpoints, ad patch keys, spoof client choices). `pub fn ad_patch_keys() -> Vec<&'static str>` returning `["hide_ads","hide_video_ads","hide_general_ads","hide_player_popup_ads","hide_fullscreen_ads","hide_stop_ads_button","offline_sponsorblock_include"]`.

- [x] **Step 1: Write** `docs/youtube-apk-probe.md` containing the exact probe commands and outputs from the design doc's "APK probe findings" section.
- [x] **Step 2: Test**: `ad_patch_keys()` contains `"hide_ads"`; `PROBE.apk_package == "anddea.youtube"`, `PROBE.apk_version == "21.45.90"`, `PROBE.android_client_version == "21.45.90"`, `PROBE.visionos_client_version == "1.02"`.
- [x] **Step 3: Commit** `add APK probe report and docs`

---

### Task 15: Tauri commands and login child process in `src-tauri/src/main.rs`

**Files:**
- Modify: `YouTube-Desktop/src-tauri/Cargo.toml` (add `youtube-core = { path = "../youtube-core" }`, `base64 = "0.22"`, `tauri-plugin-single-instance` already there, `wry`/`tao` for login window)
- Modify: `YouTube-Desktop/src-tauri/src/main.rs`

**Interfaces (commands):** `yt_status() -> YtStatus { signed_in: bool, title: Option<String> }`, `yt_home() -> Result<HomePage, String>`, `yt_home_continue(token: String) -> Result<Shelf, String>`, `yt_search(query: String, continuation: Option<String>) -> Result<SearchPage, String>`, `yt_suggest(query: String) -> Result<Vec<String>, String>`, `yt_watch(video_id: String, max_height: Option<u32>) -> Result<WatchPage, String>`, `yt_comments(continuation: String) -> Result<CommentsPage, String>`, `yt_replies(continuation: String) -> Result<CommentsPage, String>`, `yt_subscriptions() -> Result<Vec<Video>, String>`, `yt_library() -> Result<LibraryPage, String>`, `yt_playlist(playlist_id: String, continuation: Option<String>) -> Result<Vec<Video>, String>`, `yt_channel(channel_id: String, tab: Option<String>, continuation: Option<String>) -> Result<ChannelPage, String>`, `yt_action(action: serde_json::Value) -> Result<(), String>`, `yt_login_start() -> Result<(), String>`, `yt_login_cancel() -> Result<(), String>`, `yt_logout() -> Result<(), String>`, `yt_stream_proxy(stream: StreamChoice) -> Result<String, String>` (registers target(s) on the proxy and returns the proxy URL), `yt_proxy_base() -> String`, `yt_download_start(video_id: String, quality: Option<u32>) -> Result<String, String>`, `yt_download_list() -> Result<Vec<DownloadItem>, String>`, `yt_download_remove(id: String) -> Result<(), String>`, `yt_sponsorblock(video_id: String) -> Result<Vec<SponsorSegment>, String>`, `yt_probe_report() -> ProbeReport`.

- [x] **Step 1: Add `--yt-login` child mode** at the very top of `main()`: `if std::env::args().nth(1).as_deref() == Some("--yt-login") { youtube_core::login::child_main(profile_dir); return; }` (login window code in `youtube-core/src/login.rs`, ported from `ytm-rs-main/src/login.rs`, with `Site::Google` `start() = "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F"`, `home() = "https://www.youtube.com/"`, `session_cookie() = "SAPISID"`). `yt_login_start` spawns `current_exe --yt-login <profile_dir>` and waits for stdout `cookie <cookies>` / `cancelled` / `failed <e>`; on `cookie`, parse cookies into `Session::new(cookie, 0, None)` and save to `<app_data>/youtube/session.json`.
- [x] **Step 2: Add managed state** `YtState { client: Arc<InnertubeClient>, http: reqwest::Client, solver: Arc<Solver>, session: Arc<Mutex<Option<Session>>>, media_proxy: Arc<MediaProxy> }` in `main()`, load saved session at startup, start `MediaProxy::start()`.
- [x] **Step 3: Register all `yt_*` commands** in `generate_handler![...]`; map `YtError` to `String` via `e.to_string()`.
- [x] **Step 4: Verify** with `cargo check` in CI (GitHub Actions) and unit tests `cargo test -p youtube-core`; expected compile + tests pass.
- [x] **Step 5: Commit** `add yt_* Tauri commands and Google login window`

---

### Task 16: Renderer bridge (`yt-bridge.js`) + state/router (`yt-state.js`)

**Files:**
- Create: `YouTube-Desktop/src/renderer/yt-bridge.js`, `YouTube-Desktop/src/renderer/yt-state.js`
- Modify: `YouTube-Desktop/src/renderer/index.html` (load `yt-bridge.js` before `app.js`-replacement), `src/renderer/tauri-bridge.js` (no change needed if yt-bridge invokes directly)

**Interfaces:**
- `yt-bridge.js` defines `window.youtube = { status, home, homeContinue, search, suggest, watch, comments, replies, subscriptions, library, playlist, channel, action, loginStart, loginCancel, logout, streamProxy, proxyBase, downloadStart, downloadList, downloadRemove, sponsorblock, probeReport, onDownloadProgress, onDownloadDone, onDownloadError }` wrapping `window.__TAURI__.core.invoke('yt_*', ...)` with a no-Tauri fallback rejecting like `tauri-bridge.js`.
- `yt-state.js` exports `state` (signedIn, currentVideo, watchData, playback, quality, sponsorBlock, history stack) and helpers `formatViews(n)`, `formatDuration(s)`, `timeAgo(iso)`.

- [x] **Step 1: Write Node tests** (`src/renderer/yt-bridge.test.mjs` using `node:test`): with `globalThis.window = { __TAURI__: { core: { invoke: async (cmd, args) => ({cmd, args}) } } }`, `youtube.search("x")` calls invoke with `"yt_search", { query: "x", continuation: null }`; `youtube.watch("abc")` calls `"yt_watch", { videoId: "abc", maxHeight: null }`; without `__TAURI__`, `youtube.home()` rejects with `"Tauri backend unavailable"`.
- [x] **Step 2: Run** `node --test YouTube-Desktop/src/renderer/yt-bridge.test.mjs`; expected FAIL.
- [x] **Step 3: Implement** `yt-bridge.js` (must run as a classic script, sets `window.youtube`, no ES imports) and `yt-state.js` (ES module).
- [x] **Step 4: Run tests**; expected PASS.
- [x] **Step 5: Commit** `add youtube renderer bridge and state`

---

### Task 17: Replace YouTube renderer pages with YouTube views (HTML shell + Home + Search)

**Files:**
- Modify: `YouTube-Desktop/src/renderer/index.html` (sidebar nav: Home `#/`, Shorts `#/shorts`, Subscriptions `#/subscriptions`, Library `#/library`, Downloads `#/downloads`, Profile `#/profile`; search placeholder `Search YouTube…`; script tags → `tauri-bridge.js`, `yt-bridge.js`, `yt-app.js`; keep all stylesheets)
- Create: `src/renderer/yt-app.js` (router + view mounting, sidebar, topbar, search box with suggestions, theme settings hook), `src/renderer/yt-home.js`, `src/renderer/yt-search.js`, `src/renderer/yt.css`
- Remove (or unwire) old script/module references: `app.js`, `anime.js`, `watchparty.js` etc. stay in repo unused or get deleted in a later cleanup task.

**Interfaces:** `yt-app.js` handles `hashchange` routes: `#/`, `#/search/<q>`, `#/watch/<id>`, `#/shorts`, `#/subscriptions`, `#/library`, `#/playlist/<id>`, `#/channel/<id>`, `#/downloads`, `#/profile`, `#/settings`; renders into `#view` using the existing `#sidebar`/`#topbar` DOM ids so `styles*.css` continue to apply; uses `icons.js` functions (`icon(name)` returns SVG string) for nav icons.

- [x] **Step 1: Write DOM test** (`yt-home.test.mjs`) with a minimal fake DOM (or `jsdom` if installed via npm; prefer zero-dependency check of exported pure functions `renderVideoCard(video) -> string` HTML containing title, channel, thumbnail url, duration). Test: `renderVideoCard({id:"abc",title:"T",channelName:"C",thumbnails:[{url:"https://i/x.jpg"}],durationSecs:125,viewCount:1200})` contains `href="#/watch/abc"`, `T`, `C`, `2:05`.
- [x] **Step 2: Implement** `yt-home.js` with `export function renderVideoCard(video)` and `export function renderShelf(shelf)`, `export function renderHomePage(page)`; `yt-search.js` with `renderSearchPage(page, query)`; `yt.css` adds grid/shelf/card styles using YouTube CSS variables (`--bg`, `--fg`, `--accent`, glass variables from `styles-glass.css`).
- [x] **Step 3: Implement** `yt-app.js`: load home on `#/`, search with debounce + suggestion dropdown, navigate on card click.
- [x] **Step 4: Run** `node --test YouTube-Desktop/src/renderer/*.test.mjs`; expected PASS.
- [x] **Step 5: Commit** `replace youtube views with youtube home and search in youtube shell`

---

### Task 18: Watch page + player (`yt-watch.js`, `yt-player.js`, `yt-comments.js`)

**Files:** Create `src/renderer/yt-watch.js`, `src/renderer/yt-player.js`, `src/renderer/yt-comments.js`; Modify `src/renderer/yt-app.js`, `yt.css`

**Interfaces:**
- `yt-watch.js`: `export async function mountWatch(root, videoId)` — calls `youtube.watch(videoId)`, renders `<video id="yt-video">` + optional `<audio id="yt-audio">`, title, channel row with subscribe button, like/dislike buttons, description (expandable), quality `<select>`, speed `<select>`, subtitles `<track>` if any, SponsorBlock toggle, related video list, comments section with load-more.
- `yt-player.js`: `export async function attachPlayer(videoEl, audioEl, streams, opts)` — chooses stream: prefer `dash_pair` with height ≤ selected quality (default 1080p or max available); calls `youtube.streamProxy(stream)` for video and audio URLs; sets `videoEl.src`, `audioEl.src`; syncs `audioEl.currentTime = videoEl.currentTime` on play/seek/ratechange, keeps drift < 0.25s; if `hls`, loads hls.js equivalent via HLS through proxy (bundle a tiny loader: use `window.Hls` if present; else use YouTube's HLS via `<video src=proxyHlsUrl>` fallback — note Chromium/WebView2 on Windows does NOT natively play HLS, so use `hls.js` bundled from an existing local vendor: fetch `hls.min.js` from npm at build time? **Decision**: copy `hls.min.js` (v1.5.x, Apache-2.0) into `src/renderer/vendor/hls.min.js` in Task 18 and load via `<script>`; test in Node only that `rewriteMasterPlaylist` URIs are proxy URLs).
  - Quality switch: re-resolves stream via `youtube.streamProxy` with chosen height (calls `youtube.watch` again with `maxHeight` or `yt_stream_proxy`).
  - SponsorBlock: on `timeupdate`, if `t` is inside a segment (start-0.3 <= t <= end-0.3) → `currentTime = end`, show toast `Skipped: <category>`.
  - On video or audio `error` event: inspect proxy response (fetch HEAD or catch `src` reload) → if stream expired, call `youtube.watch(videoId)` again and resume at same time.
  - MediaSession: set `navigator.mediaSession.metadata` (title, artist, artwork) and action handlers play/pause/seek/next.
- `yt-comments.js`: `export async function mountComments(root, continuation)` — loads `youtube.comments(token)`, renders list with author, avatar, text (safe textContent, no innerHTML for user text), likes, time, replies button loading `youtube.replies(token)`; "Load more" via `continuation`.

- [x] **Step 1: Unit tests** (`yt-player.test.mjs`): `pickQuality(streams, 720)` returns the dash_pair with height 720 when available, else nearest below, else smallest; `segmentsToSkip(segments, t)` returns the segment covering `t`; `formatTime(s)` → `"1:05"`. Run `node --test`; expected FAIL.
- [x] **Step 2: Implement** `yt-player.js` pure helpers + DOM wiring, `yt-watch.js`, `yt-comments.js`.
- [x] **Step 3: Run tests**; expected PASS.
- [x] **Step 4: Commit** `add watch page, player with SponsorBlock skip and comments`

---

### Task 19: Library, Subscriptions, Channel, Downloads, Profile/Settings views

**Files:** Create `yt-library.js`, `yt-channel.js`, `yt-settings.js`; Modify `yt-app.js`, `yt.css`, `index.html`

**Interfaces:**
- `yt-library.js`: tabs History / Playlists / Watch later / Liked / Your videos; lists from `youtube.library()`; playlist click loads `youtube.playlist(id)`; offline downloads list from `youtube.downloadList()` with play/remove/reveal.
- `yt-channel.js`: `mountChannel(root, channelId)` renders header (banner thumb, name, subscribers), tabs Videos/Shorts/Playlists, subscribe button.
- `yt-settings.js`: sections: Account (signed-in status, Sign in with Google → `youtube.loginStart()`, Sign out → `youtube.logout()`, external link), Playback (default quality select 144p..2160p; autoplay related toggle; remember speed), SponsorBlock (enable toggle + categories checkboxes), Downloads (folder path read-only, quality), Language (hl/gl persists via localStorage and passed to backend? backend uses `set_locale`), Theme (existing YouTube theme + accent pickers — reuse `theme.js`/`accent.js`), About (version from `appVersion`, APK probe report viewer calling `youtube.probeReport()`).
- `yt-app.js` nav: `#/subscriptions` → `youtube.subscriptions()`, `#/downloads` → downloads list, `#/profile` → account/settings shortcut, `#/settings` → settings sheet.
- Add "Download" button on watch page metadata that calls `youtube.downloadStart(id, quality)` and listens progress events.

- [x] **Step 1: Node tests** (`yt-library.test.mjs`): `renderPlaylistCard({id:"PL1",title:"P",videoCount:5,thumbnails:[...]})` contains `href="#/playlist/PL1"`, `5`; `renderSettingsPage(state)` contains `Sign in with Google` button id `yt-sign-in` when signed out, `Sign out` when signed in; `renderProbeReport(report)` includes `anddea.youtube` and `21.45.90`. Run; expected FAIL.
- [x] **Step 2: Implement** the three modules + styles.
- [x] **Step 3: Run tests**; expected PASS.
- [x] **Step 4: Commit** `add library, subscriptions, channel, downloads and settings views`

---

### Task 20: CI, version stamp, docs, and final integration checks

**Files:** Modify `YouTube-Desktop/Cargo.lock` (regenerated by CI; do not hand-edit), `YouTube-Desktop/README.md` (YouTube section, GPL-3.0 notice and ytm-rs attribution), `YouTube-Desktop/.github/workflows/build.yml` (add `cargo test --workspace --locked` step before build).

- [x] **Step 1: Update README** with credit to ytm-rs (Aeri, GPL-3.0) and the probe doc link.
- [x] **Step 2: Add CI test step**:
```yaml
      - name: Run tests
        run: cargo test --workspace --locked
```
- [x] **Step 3: Run local Node test suite** `node --test YouTube-Desktop/src/renderer/*.test.mjs`; expected all pass.
- [x] **Step 4: Verify all files listed in File Structure exist** and `youtube-core/src/lib.rs` exports all modules (`pub mod clients; pub mod error; pub mod innertube; pub mod session; pub mod models; pub mod parse; pub mod sanitize; pub mod home; pub mod search; pub mod watch; pub mod comments; pub mod subscriptions; pub mod library; pub mod channel; pub mod actions; pub mod player; pub mod jsc; pub mod sponsorblock; pub mod proxy; pub mod downloads; pub mod login; pub mod probe_report;`) via a Node/PowerShell check script.
- [x] **Step 5: Commit** `wire CI tests and document youtube-core`

---

## Self-review notes

- Spec coverage: Approach A (desktop shell) → Tasks 16–19; APK probe → Tasks 1, 14; InnerTube clients → Task 1; sign-in → Task 15 (login) ; player/streams → Tasks 6, 7; proxy → Task 12; ads → Task 4 + DESIGN; SponsorBlock → Task 10; comments → Task 10; home/search/watch/subscriptions/library/channel → Tasks 7–11; downloads → Task 13; settings/theme → Task 19; build/CI → Task 23.
- Known CI-only verification: Rust compilation/tests run in GitHub Actions (`windows-latest`); local Node tests cover renderer helpers.

---

## Structure change after approval (2026-12-25, user request)

The YouTube backend was later merged from the separate `youtube-core` crate into
`youtube-core/src/youtube/` and the project moved to its own folder
(`YouTube-Desktop/`). All paths written as `youtube-core/src/X` in the tasks
above are now `youtube-core/src/youtube/X`; `youtube_core::*` is
`youtube_core::youtube::*`. See the design doc's "Structure change after approval".
