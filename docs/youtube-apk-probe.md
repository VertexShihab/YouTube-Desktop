# APK probe: `rvx-app-anddea-v21.45.90.apk`

Probed on 2026-12-25 from this Windows machine. The APK is a **probe source only**:
its dex/native code is never run or linked. What is reused is its client identity,
endpoint list and the list of ad-hiding patches, reimplemented in Rust in
`youtube-core/src/youtube/`.

## 1. Package manifest

Decoded `AndroidManifest.xml` (binary AXML, read by the probe script (`axml.js`)):

```
manifest: versionCode=1561311076 versionName=21.45.90 compileSdkVersion=37 package=anddea.youtube
uses-sdk: minSdkVersion=29 targetSdkVersion=37
application: name=com.google.android.apps.youtube.app.YouTubeTikTokRoot_Application
```

## 2. Client identity (ANDROID)

Strings found in `classes*.dex`:

```
com.google.android.youtube/%s(Linux; U; Android %s; %s; %s Build/%s)
com.google.android.youtube/20.05.46 (Linux; U; Android ...
com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip
X-YouTube-Client-Name
```

The APK's package/version is `anddea.youtube` 21.45.90, so the ANDROID identity is:

| field | value |
|---|---|
| `clientName` | `ANDROID` |
| `X-YouTube-Client-Name` | `3` |
| `clientVersion` / `X-YouTube-Client-Version` | `21.45.90` |
| `User-Agent` | `com.google.android.youtube/21.45.90 (Linux; U; Android 14; en_US) gzip` |
| `androidSdkVersion` | `34` (Android 14) |

Endpoints found in dex:

```
https://www.youtube.com/youtubei/v1/player?prettyPrint=false
https://youtubei.googleapis.com/youtubei/v1/player
/youtubei/v1/player/ad_break
/youtubei/v1/feedback
/youtubei/v1/log_event
/api/stats/watchtime
```

## 3. Ad-hiding and spoof settings

From `assets/reseam/rvx-patches/settings.json` (ReVanced-anddea patch settings):

- Ad toggles: `hide_ads`, `hide_video_ads`, `hide_general_ads`,
  `hide_player_popup_ads`, `hide_fullscreen_ads`, `hide_stop_ads_button`,
  `offline_sponsorblock_include`
- `revanced_spoof_video_streams` (default `true`) with
  `revanced_spoof_video_streams_client_type` default `TV_SABR`; choices:
  `ANDROID_CREATOR`, `ANDROID_VR_SABR`, `ANDROID_VR_DASH`,
  `ANDROID_VR_EXPERIMENTAL`, `MWEB`, `TV_SABR`, `TV_SIMPLY`, `VISIONOS_1_02`,
  `VISIONOS_1_06`
- Patch classes seen in dex: `app/morphe/extension/youtube/patches/ads/AdsPatch`,
  `.../patches/FullscreenAdsPatch`, `.../shared/spoof/SpoofVideoStreamsPatch`,
  `.../patches/components/LithoFilterPatch`, etc.

`youtube-core/src/youtube/sanitize.rs` removes the equivalent ad nodes from every InnerTube
response, and `youtube-core/src/youtube/sponsorblock.rs` skips the SponsorBlock segments.

## 4. Live InnerTube probes

| client | request | result |
|---|---|---|
| `ANDROID` 21.45.90 (id 3) | `POST /youtubei/v1/player` `{"videoId":"dQw4w9WgXcQ"}` | HTTP 200, `playabilityStatus: OK`, 30 formats, 0 `adPlacements`/`adSlots`/`playerAds`; only itag 18 had a direct `url`, adaptive formats had no URL (SABR / `serverAbrStreamingUrl` only) |
| `ANDROID` 21.45.90 | `POST /youtubei/v1/browse` `{"browseId":"FEwhat_to_watch"}` | HTTP 200; signed out only `elementRenderer` search bar + `feedNudgeModel` ("Try searching to get started") |
| `ANDROID` 21.45.90 | `POST /youtubei/v1/search` `{"query":"bangla music"}` | HTTP 200; classic `compactVideoRenderer` results |
| `ANDROID` 21.45.90 | `POST /youtubei/v1/next` `{"videoId":"dQw4w9WgXcQ"}` | HTTP 200; new `elementRenderer`/`viewModel` watch page; engagement panel `comment-item-section`, `tabletop-controls`, `engagement-panel-searchable-transcript` |
| `ANDROID_VR` 1.71.26 (id 28, Quest 3) | `/player` | HTTP 200, OK, 27 formats, only itag 18 had a `url` |
| `VISIONOS` 1.02 (id 101) | `/player` | HTTP 200, OK, 27 formats, **all 27 with direct `url`** (H.264 video itags 137/136/135/134/133/160, AAC audio 139/140), plus `hlsManifestUrl`; `serverAbrStreamingUrl` also present |
| `TVHTML5` 5.20260707 (id 7) | `/player` without `signatureTimestamp` | `UNPLAYABLE` — "The page needs to be reloaded." |
| `TVHTML5_SIMPLY_EMBEDDED_PLAYER` 2.0 (id 85) | `/player` | HTTP 403 |
| `WEB` 2.20261201.00.00 (id 1) | `/next`, `/search` | HTTP 200; classic `videoPrimaryInfoRenderer`/`videoSecondaryInfoRenderer`/`videoRenderer` renderers; comments panel `engagement-panel-comments-section` present and its continuation returns `commentThreadRenderer` + `commentEntityPayload` |
| `WEB` | `/browse` `FEwhat_to_watch` signed out | HTTP 200, tiny shell (`richSectionRenderer` only) |

Stream fetch checks for the `VISIONOS` URLs:

- `Range: bytes=0-2097151` → HTTP 206, 2,097,152 bytes
- `Range: bytes=5242880-7340031` (past 1 MiB) → HTTP 206, 2,097,152 bytes
- HLS master: 17 `#EXT-X-STREAM-INF` variants, audio groups `233`/`234`, subtitle group
- 1080p video variant playlist: 38 segments; first segment downloaded (1,384,056 bytes,
  MPEG-TS sync byte `0x47`)

## 5. Conclusion used in the design

- `VISIONOS` is the streaming client (direct H.264 + AAC URLs and HLS).
- `ANDROID` 21.45.90 is the APK identity used for catalog calls where it works
  (search) and as the second player fallback (progressive itag 18).
- `WEB` (signed-in cookie when present) is used for home, watch metadata,
  comments, subscriptions, library and actions, and as the third player fallback
  with the QuickJS EJS solver (`jsc.rs`) for ciphered URLs.
- `TVHTML5` is the last fallback, with the TV player's `signatureTimestamp`
  (`ytm-rs/src/tv.rs` approach).
