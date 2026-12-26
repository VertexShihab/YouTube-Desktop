//! Playable streams for a video.
//!
//! Strategy (proved by live probes on 2026-12-25, see `docs/youtube-apk-probe.md`):
//! 1. `VISIONOS` 1.02 (client 101) — returns direct URLs for H.264 video and AAC
//!    audio, plus an HLS master playlist. Primary.
//! 2. `ANDROID` 21.45.90 (client 3, the probed APK identity) — gives a progressive
//!    stream (itag 18) for many videos; adaptive formats are SABR-only and skipped.
//! 3. `WEB` with the signed-in session (if any) and the QuickJS EJS solver for
//!    `signatureCipher` URLs.
//! 4. `TVHTML5` with the TV player's `signatureTimestamp`, as `ytm-rs/src/tv.rs`.
//!
//! Every response is ad-stripped before reading.
//!
//! Codec ladder: the probed VISIONOS response carries H.264 only
//! (itags 137/136/135/134/133/160 + AAC, `docs/youtube-apk-probe.md`),
//! so the primary path is unchanged by codec choice. WEB/TVHTML5
//! responses also carry VP9 (`video/webm`) and AV1 (`av01`) adaptive
//! formats, which youtube.com plays in preference to H.264: at the
//! same height the VP9 encode is visibly sharper than the H.264 one
//! (the "720p looks like 480p" report), usually at a lower bitrate.
//! Those formats are therefore kept, ordered per height VP9 (SDR) →
//! H.264 → AV1 → HDR, one entry per (height, codec). The renderer
//! picks the first entry at a height, so VP9 wins where it exists;
//! the H.264 entry stays in the list as the MSE-eligible fallback
//! (the renderer's segment engine parses fMP4 `sidx`, so VP9/WebM
//! plays through the plain `src` path and a quality switch to/from
//! it is a src swap, not a segment switch). AV1 ranks below H.264
//! because the backend cannot know whether this machine decodes
//! AV1 in hardware — promoting it needs a renderer capability check
//! (`MediaSource.isTypeSupported` / `canPlayType`) over these same
//! duplicate entries. AV1/VP9-only heights (e.g. 1440p+, which has
//! no H.264 encode) now appear in the ladder instead of vanishing.

use serde_json::{json, Value};

use crate::youtube::clients::{Client, ANDROID, TVHTML5, VISIONOS, WEB};
use crate::youtube::error::YtError;
use crate::youtube::innertube::{is_login_required, playability_reason, InnertubeClient};
use crate::youtube::jsc::{Player, Script, Solver};
use crate::youtube::models::{AudioTrack, ByteRange, Storyboard, StoryboardLevel, StreamChoice, Subtitle, VideoDetails};
use crate::youtube::parse;
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;

/// Default maximum video height when the user has no preference: 1080p.
pub const DEFAULT_MAX_HEIGHT: u32 = 1080;

/// What the player call found.
#[derive(Clone, Debug, Default)]
pub struct PlayerInfo {
    pub video_id: String,
    pub streams: Vec<StreamChoice>,
    pub subtitles: Vec<Subtitle>,
    pub playability_status: String,
    pub reason: Option<String>,
    pub details: Option<VideoDetails>,
    pub ad_count_stripped: usize,
    /// All audio tracks of the video (original first).
    pub audio_tracks: Vec<AudioTrack>,
    /// Seek-preview storyboard, when the winning response carried one.
    pub storyboard: Option<Storyboard>,
}

/// Calls `/youtubei/v1/player` as `client`, with ad stripping applied.
/// The `playbackContext` (HTML5 preference, signature timestamp) is only sent
/// for the WEB and TVHTML5 clients, which use it; VISIONOS and ANDROID don't.
pub async fn player_raw(client: &InnertubeClient, which: &Client, video_id: &str, session: Option<&Session>) -> Result<Value, YtError> {
    let mut body = json!({
        "videoId": video_id,
        "contentCheckOk": true,
        "racyCheckOk": true,
    });
    if which.name == "WEB" || which.name == "TVHTML5" {
        body["playbackContext"] = json!({"contentPlaybackContext": {"html5Preference": "HTML5_PREF_WANTS"}});
    }
    let mut resp = client.call(which, "player", body, session).await?;
    strip_ads(&mut resp);
    Ok(resp)
}

/// The status text of a player response (`OK`, `LOGIN_REQUIRED`, `UNPLAYABLE`...).
pub fn playability_status(resp: &Value) -> String {
    resp.pointer("/playabilityStatus/status").and_then(Value::as_str).unwrap_or("UNKNOWN").to_owned()
}

/// Turns a non-OK player response into the matching [`YtError`].
fn refusal(resp: &Value) -> YtError {
    let status = playability_status(resp);
    let reason = playability_reason(resp).unwrap_or_else(|| status.clone());
    if is_login_required(resp) || reason.to_lowercase().contains("sign in") {
        YtError::SignInRequired(reason)
    } else {
        YtError::NoPlayableFormat(format!("{status}: {reason}"))
    }
}

/// Extracts the caption tracks of a player response as WebVTT URLs.
///
/// Manual tracks AND auto-generated (ASR, `kind: "asr"`) tracks are
/// kept — most videos only have ASR, and dropping it left the
/// subtitle toggle with nothing to turn on. When the response
/// offers auto-translation (`translationLanguages`), translated
/// variants of the ASR track are appended (`tlang=`), the way
/// youtube.com's Subtitles menu lists them. Order: manual, ASR,
/// auto-translated, so the default pick is never a translation.
pub fn extract_subtitles(resp: &Value) -> Vec<Subtitle> {
    let renderer = resp.pointer("/captions/playerCaptionsTracklistRenderer");
    let tracks = renderer
        .and_then(|r| r.get("captionTracks"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut manual: Vec<Subtitle> = Vec::new();
    let mut asr: Vec<Subtitle> = Vec::new();
    for t in &tracks {
        let Some(url) = t.get("baseUrl").and_then(Value::as_str) else { continue };
        let sep = if url.contains('?') { '&' } else { '?' };
        let kind = t.get("kind").and_then(Value::as_str).unwrap_or("").to_owned();
        let auto = kind == "asr";
        let mut name = parse::runs_text(&t["name"]);
        if name.is_empty() {
            name = t.pointer("/name/simpleText").and_then(Value::as_str).unwrap_or("").to_owned();
        }
        let lang = t.get("languageCode").and_then(Value::as_str).unwrap_or("en").to_owned();
        if name.is_empty() {
            name = lang.clone();
        }
        if auto && !name.to_lowercase().contains("auto") {
            name = format!("{name} (auto-generated)");
        }
        let sub = Subtitle {
            url: format!("{url}{sep}fmt=vtt"),
            language_code: lang,
            name,
            is_default: t.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
            kind,
            is_auto_generated: auto,
        };
        if auto { asr.push(sub) } else { manual.push(sub) }
    }
    let mut out = manual;
    // Auto-translated variants hang off the ASR track.
    let mut translated: Vec<Subtitle> = Vec::new();
    if let Some(source) = asr.first() {
        if let Some(langs) = renderer
            .and_then(|r| r.get("translationLanguages"))
            .and_then(Value::as_array)
        {
            for l in langs {
                let Some(code) = l.get("languageCode").and_then(Value::as_str) else { continue };
                if code == source.language_code {
                    continue;
                }
                let mut name = parse::runs_text(&l["languageName"]);
                if name.is_empty() {
                    name = l.pointer("/languageName/simpleText")
                        .and_then(Value::as_str).unwrap_or(code).to_owned();
                }
                translated.push(Subtitle {
                    url: format!("{}&tlang={code}", source.url),
                    language_code: code.to_owned(),
                    name: format!("{name} (auto-translated)"),
                    is_default: false,
                    kind: "asr-translated".to_owned(),
                    is_auto_generated: true,
                });
            }
        }
    }
    out.extend(asr);
    out.extend(translated);
    out
}

/// Merges caption lists from two clients (VISIONOS streams often
/// carry no ASR track; the WEB response does), deduped by
/// language + kind, manual first, then ASR, then translations.
pub fn merge_subtitles(existing: Vec<Subtitle>, extra: Vec<Subtitle>) -> Vec<Subtitle> {
    let rank = |s: &Subtitle| match s.kind.as_str() {
        "asr" => 1,
        "asr-translated" => 2,
        _ => 0,
    };
    let mut out: Vec<Subtitle> = Vec::new();
    for sub in existing.into_iter().chain(extra) {
        if !out.iter().any(|o: &Subtitle| {
            o.language_code == sub.language_code && o.kind == sub.kind
        }) {
            out.push(sub);
        }
    }
    out.sort_by_key(rank);
    out
}

/// The winning stream client (VISIONOS/ANDROID) often returns no
/// auto-generated caption track, so the subtitle toggle had
/// nothing to enable on most videos. When no ASR track is present,
/// ask the WEB client for its caption list and merge it in. One
/// extra player call, only in that case; failures keep whatever
/// captions already exist.
async fn supplement_captions(
    client: &InnertubeClient,
    video_id: &str,
    session: Option<&Session>,
    info: &mut PlayerInfo,
) {
    if info.subtitles.iter().any(|s| s.kind == "asr") {
        return;
    }
    if let Ok(resp) = player_raw(client, &WEB, video_id, session).await {
        if playability_status(&resp) == "OK" {
            let extra = extract_subtitles(&resp);
            if !extra.is_empty() {
                info.subtitles = merge_subtitles(std::mem::take(&mut info.subtitles), extra);
            }
        }
    }
}


/// Codec rank of a resolved stream from its mime (VP9 0, H.264 1,
/// AV1 2, other 3), matching `codec_rank` for raw formats.
fn stream_codec_rank(s: &StreamChoice) -> u8 {
    let m = s.mime.as_str();
    if m.starts_with("video/webm") && (m.contains("vp9") || m.contains("vp09")) {
        if m.contains("vp9.2") || m.contains("vp09.02") { 3 } else { 0 }
    } else if m.contains("avc1") {
        1
    } else if m.contains("av01") {
        2
    } else {
        3
    }
}

/// Merges WEB VP9/AV1 ladder entries into the VISIONOS H.264 ladder. Existing
/// entries are all kept (H.264 stays the MSE fallback at every
/// height); a WEB entry is added only when it is VP9/AV1 or a
/// height the primary ladder lacks. Added entries reuse the
/// primary ladder's audio URL (VISIONOS AAC, direct) so only the
/// video half comes from the solved WEB response. Result is
/// re-sorted height desc, codec rank, bitrate desc, with
/// non-dash entries (HLS/progressive) last.
pub fn merge_vp9_streams(existing: Vec<StreamChoice>, web: Vec<StreamChoice>) -> Vec<StreamChoice> {
    let primary_audio = existing.iter()
        .find(|s| s.kind == "dash_pair")
        .and_then(|s| s.audio_url.clone());
    let mut out = existing;
    for mut s in web {
        if s.kind != "dash_pair" {
            continue;
        }
        let rank = stream_codec_rank(&s);
        let height_known = out.iter().any(|o| o.kind == "dash_pair" && o.height == s.height);
        if rank == 1 && height_known {
            continue; // primary H.264 already covers this height
        }
        if out.iter().any(|o| o.kind == "dash_pair" && o.height == s.height && stream_codec_rank(o) == rank) {
            continue;
        }
        if let Some(au) = &primary_audio {
            s.audio_url = Some(au.clone());
        }
        out.push(s);
    }
    out.sort_by(|a, b| {
        let ad = a.kind == "dash_pair";
        let bd = b.kind == "dash_pair";
        bd.cmp(&ad)
            .then_with(|| b.height.cmp(&a.height))
            .then_with(|| stream_codec_rank(a).cmp(&stream_codec_rank(b)))
            .then_with(|| b.bitrate.unwrap_or(0).cmp(&a.bitrate.unwrap_or(0)))
    });
    out
}

/// After a VISIONOS/ANDROID win (H.264 only),
/// ask WEB for its VP9/AV1 ladder and merge it in. One extra
/// player call plus solver work, capped at 4s; any failure or
/// timeout keeps the primary ladder untouched, so playback never
/// depends on this succeeding. Captions from the same WEB
/// response are merged too, saving the separate caption call.
async fn fetch_vp9(
    client: &InnertubeClient,
    http: &reqwest::Client,
    solver: &Solver,
    video_id: &str,
    session: Option<&Session>,
    max_height: u32,
    audio_track_id: Option<&str>,
) -> Option<(Vec<StreamChoice>, Vec<Subtitle>)> {
    if std::env::var_os("YT_NO_VP9").is_some() { return None; }
    let work = async {
        let resp = player_raw(client, &WEB, video_id, session).await.ok()?;
        if playability_status(&resp) != "OK" {
            return None;
        }
        let captions = extract_subtitles(&resp);
        let needs = needs_solve(&resp);
        let web_player: Option<Player> = if needs { solver.player(http, Script::Web).await.ok() } else { None };
        let mut streams = solved_streams_filtered(&resp, web_player.as_ref(), solver, audio_track_id, max_height, true).await;
        if streams.as_ref().is_none_or(|s| s.iter().all(|x| stream_codec_rank(x) != 0)) && needs {
            if let Ok(pl) = solver.player(http, Script::Web).await {
                let body = json!({
                    "videoId": video_id,
                    "contentCheckOk": true,
                    "racyCheckOk": true,
                    "playbackContext": {"contentPlaybackContext": {"html5Preference": "HTML5_PREF_WANTS", "signatureTimestamp": pl.sts}},
                });
                if let Ok(mut second) = client.call(&WEB, "player", body, session).await {
                    strip_ads(&mut second);
                    if playability_status(&second) == "OK" {
                        streams = solved_streams_filtered(&second, Some(&pl), solver, audio_track_id, max_height, true).await;
                    }
                }
            }
        }
        streams.map(|s| (s, captions))
    };
    tokio::time::timeout(std::time::Duration::from_secs(4), work).await.ok().flatten()
}

fn apply_vp9(info: &mut PlayerInfo, fetched: Option<(Vec<StreamChoice>, Vec<Subtitle>)>) {
    if info.streams.iter().any(|s| stream_codec_rank(s) == 0) { return; }
    if let Some((web_streams, captions)) = fetched {
        info.streams = merge_vp9_streams(std::mem::take(&mut info.streams), web_streams);
        if !captions.is_empty() {
            info.subtitles = merge_subtitles(std::mem::take(&mut info.subtitles), captions);
        }
    }
}

async fn supplement_vp9(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, info: &mut PlayerInfo, max_height: u32, audio_track_id: Option<&str>) {
    if info.streams.iter().any(|s| stream_codec_rank(s) == 0) { return; }
    let fetched = fetch_vp9(client, http, solver, video_id, session, max_height, audio_track_id).await;
    apply_vp9(info, fetched);
}

/// Whether a format's mime type is H.264 video.
pub fn is_h264(f: &Value) -> bool {
    f.get("mimeType").and_then(Value::as_str).is_some_and(|m| m.starts_with("video/mp4") && m.contains("avc1"))
}

/// Whether a format's mime type is VP9 video (WebM; the codec token
/// is `vp9` on older responses, `vp09.…` on newer ones).
pub fn is_vp9(f: &Value) -> bool {
    f.get("mimeType").and_then(Value::as_str).is_some_and(|m| {
        m.starts_with("video/webm") && (m.contains("vp9") || m.contains("vp09"))
    })
}

/// Whether a format's mime type is AV1 video (MP4 `av01` on
/// YouTube; WebM AV1 is classified the same way).
pub fn is_av1(f: &Value) -> bool {
    f.get("mimeType").and_then(Value::as_str).is_some_and(|m| {
        (m.starts_with("video/mp4") || m.starts_with("video/webm")) && m.contains("av01")
    })
}

/// Whether a format is an adaptive video format the ladder can use
/// (H.264, VP9 or AV1; audio and storyboard images excluded).
pub fn is_adaptive_video(f: &Value) -> bool {
    is_h264(f) || is_vp9(f) || is_av1(f)
}

/// Whether a format is an HDR encode: VP9 profile 2 (`vp9.2` /
/// `vp09.02.…`) or a BT.2020 / PQ / HLG `colorInfo`. HDR renditions
/// rank last — WebView2 tone-mapping of them is unverified and an
/// SDR encode at the same height is the safer picture.
fn is_hdr(f: &Value) -> bool {
    let mime = f.get("mimeType").and_then(Value::as_str).unwrap_or_default();
    if mime.contains("vp9.2") || mime.contains("vp09.02") {
        return true;
    }
    let ci = &f["colorInfo"];
    let primaries = ci["primaries"].as_str().unwrap_or_default();
    let transfer = ci["transferCharacteristics"].as_str().unwrap_or_default();
    primaries.contains("BT2020")
        || transfer.contains("SMPTEST2084")
        || transfer.contains("ARIB_STD_B67")
}

/// Ladder rank of a video format within its height (lower first):
/// SDR VP9 (sharper than H.264 at the same height, decodes in every
/// Chromium), then H.264 (the MSE segment-switchable fallback),
/// then SDR AV1 (best compression, but decode support/CPU cost on
/// this machine is unknown to the backend), then HDR anything.
fn codec_rank(f: &Value) -> u8 {
    if is_hdr(f) {
        3
    } else if is_vp9(f) {
        0
    } else if is_h264(f) {
        1
    } else {
        // AV1 (the only other adaptive video codec admitted).
        2
    }
}

/// Sorts adaptive video formats into ladder order: height
/// descending, then [`codec_rank`], then bitrate descending (within
/// a codec that keeps the 60 fps / enhanced-bitrate encode, whose
/// bitrate is the higher one, exactly as the H.264-only ladder did).
fn sort_video_ladder(videos: &mut [&Value]) {
    videos.sort_by(|a, b| {
        b["height"].as_u64().unwrap_or(0).cmp(&a["height"].as_u64().unwrap_or(0))
            .then_with(|| codec_rank(a).cmp(&codec_rank(b)))
            .then_with(|| b["bitrate"].as_u64().unwrap_or(0).cmp(&a["bitrate"].as_u64().unwrap_or(0)))
    });
}

/// Whether a format's mime type is AAC audio.
pub fn is_aac(f: &Value) -> bool {
    f.get("mimeType").and_then(Value::as_str).is_some_and(|m| m.starts_with("audio/mp4") && m.contains("mp4a"))
}

/// Whether a format is progressive MP4 (video + audio in one file).
pub fn is_progressive_mp4(f: &Value) -> bool {
    f.get("mimeType").and_then(Value::as_str).is_some_and(|m| m.starts_with("video/mp4") && m.contains("avc1"))
        && f.get("audioQuality").is_some()
}

/// Whether a format is an audio-only adaptive format we can pair
/// (AAC preferred by the picker; Opus kept so a track with no AAC
/// rendition is still listed and playable).
fn is_audio_format(f: &Value) -> bool {
    f.get("mimeType").and_then(Value::as_str).is_some_and(|m| m.starts_with("audio/"))
}

/// The `acont` value of a format's `xtags` (`original`, `dubbed`,
/// `dubbed-auto`), when present. `xtags` is either the plain
/// `acont=dubbed-auto:lang=hi` form or URL-safe base64 of a protobuf of
/// key/value pairs; both are read, nothing is inferred beyond the value.
pub fn xtags_acont(f: &Value) -> Option<String> {
    let raw = f.get("xtags").and_then(Value::as_str).map(str::to_owned).or_else(|| {
        // Some clients only carry it inside the stream URL query.
        let url = f.get("url").and_then(Value::as_str)?;
        url::Url::parse(url).ok()?.query_pairs().find(|(k, _)| k == "xtags").map(|(_, v)| v.into_owned())
    })?;
    acont_from_xtags(&raw)
}

fn acont_from_xtags(raw: &str) -> Option<String> {
    if let Some(pos) = raw.find("acont=") {
        let rest = &raw[pos + "acont=".len()..];
        let value: String = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
        if !value.is_empty() {
            return Some(value);
        }
    }
    // Base64 protobuf form: decode and look for the literal pair bytes
    // (`acont` key, then a length-prefixed value).
    use base64::Engine;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(raw.trim_end_matches('='))
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(raw))
        .ok()?;
    let needle = b"acont";
    let pos = bytes.windows(needle.len()).position(|w| w == needle)?;
    let tail = &bytes[pos + needle.len()..];
    // Skip protobuf field tag + length bytes before the value text.
    let start = tail.iter().position(|b| b.is_ascii_alphabetic())?;
    let value: String = tail[start..].iter().take_while(|b| b.is_ascii_alphanumeric() || **b == b'-').map(|b| *b as char).collect();
    if value.is_empty() {
        None
    } else {
        Some(value)
    }
}

/// All audio tracks of a player response, original first, then
/// YouTube's default, then the rest in response order.
///
/// A response whose audio formats carry no `audioTrack` (single-track
/// video) yields one synthetic `default` track marked original+default,
/// so the player menu always has exactly the choices that exist.
pub fn extract_audio_tracks(resp: &Value) -> Vec<AudioTrack> {
    let formats = resp.pointer("/streamingData/adaptiveFormats").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut tracks: Vec<AudioTrack> = Vec::new();
    for f in formats.iter().filter(|f| is_audio_format(f)) {
        let Some(track) = f.get("audioTrack") else { continue };
        let id = track.get("id").and_then(Value::as_str).unwrap_or_default().to_owned();
        if id.is_empty() {
            continue;
        }
        let display_name = track.get("displayName").and_then(Value::as_str).unwrap_or_default().to_owned();
        let acont = xtags_acont(f);
        let lower = display_name.to_lowercase();
        let is_original = acont.as_deref() == Some("original") || lower.contains("original");
        let is_descriptive = lower.contains("descriptive") || lower.contains("audio description");
        let is_auto_dubbed = acont.as_deref() == Some("dubbed-auto");
        let is_dubbed = !is_original && !is_descriptive && acont.as_deref().is_some_and(|a| a.starts_with("dubbed"));
        let language_code = id.split('.').next().unwrap_or_default().to_owned();
        let entry = AudioTrack {
            id: id.clone(),
            language: language_code.clone(),
            language_code,
            display_name,
            is_original,
            is_dubbed,
            is_auto_dubbed,
            is_descriptive,
            is_default: track.get("audioIsDefault").and_then(Value::as_bool).unwrap_or(false),
        };
        match tracks.iter_mut().find(|t| t.id == id) {
            // Same track at another bitrate: merge flags (xtags may only
            // ride on some renditions).
            Some(existing) => {
                existing.is_original |= entry.is_original;
                existing.is_auto_dubbed |= entry.is_auto_dubbed;
                existing.is_dubbed |= entry.is_dubbed;
                existing.is_default |= entry.is_default;
                if existing.display_name.is_empty() {
                    existing.display_name = entry.display_name;
                }
            }
            None => tracks.push(entry),
        }
    }
    if tracks.is_empty() {
        return vec![AudioTrack {
            id: "default".to_owned(),
            display_name: "Original".to_owned(),
            is_original: true,
            is_default: true,
            ..Default::default()
        }];
    }
    // In a multi-track set, a track that is neither the original nor
    // descriptive is a dub even when xtags is absent (manual or AI —
    // `is_auto_dubbed` stays false unless xtags said so).
    if tracks.len() > 1 && tracks.iter().any(|t| t.is_original) {
        for t in tracks.iter_mut() {
            if !t.is_original && !t.is_descriptive {
                t.is_dubbed = true;
            }
        }
    }
    tracks.sort_by_key(|t| (!t.is_original, !t.is_default));
    tracks
}

/// The track playback should start with: the original when identified,
/// else YouTube's default, else the first.
pub fn default_audio_track(tracks: &[AudioTrack]) -> Option<&AudioTrack> {
    tracks.iter().find(|t| t.is_original).or_else(|| tracks.iter().find(|t| t.is_default)).or_else(|| tracks.first())
}

/// Parses `storyboards.playerStoryboardSpecRenderer.spec`:
/// `<url template with $L/$N>|<w>#<h>#<count>#<cols>#<rows>#<intervalMs>#<name>#<sigh>|...`
/// one segment per level. Returns `None` when absent/unparseable.
pub fn extract_storyboard(resp: &Value) -> Option<Storyboard> {
    let renderer = resp.pointer("/storyboards/playerStoryboardSpecRenderer")?;
    let spec = renderer.get("spec").and_then(Value::as_str)?;
    parse_storyboard_spec(spec, renderer.get("recommendedLevel").and_then(Value::as_u64).map(|v| v as u32))
}

/// Parses a storyboard spec string (see [`extract_storyboard`]).
pub fn parse_storyboard_spec(spec: &str, recommended_level: Option<u32>) -> Option<Storyboard> {
    let mut parts = spec.split('|');
    let template = parts.next()?.trim();
    if template.is_empty() || !template.contains("$N") {
        return None;
    }
    let mut levels = Vec::new();
    for (i, part) in parts.enumerate() {
        let fields: Vec<&str> = part.split('#').collect();
        if fields.len() < 6 {
            continue;
        }
        let num = |idx: usize| fields.get(idx).and_then(|s| s.trim().parse::<u64>().ok()).unwrap_or(0);
        let (width, height, count, cols, rows, interval) = (num(0) as u32, num(1) as u32, num(2) as u32, num(3) as u32, num(4) as u32, num(5));
        if width == 0 || height == 0 || count == 0 || cols == 0 || rows == 0 {
            continue;
        }
        let sigh = fields.get(7).map(|s| s.trim()).filter(|s| !s.is_empty());
        // Sheet files are M0.jpg, M1.jpg...: put the M in the template
        // so replacing $N with the bare sheet index yields the name.
        let template = if template.contains("M$N") { template.to_owned() } else { template.replace("$N", "M$N") };
        let mut url_template = template.replace("$L", &i.to_string());
        if let Some(sigh) = sigh {
            let sep = if url_template.contains('?') { '&' } else { '?' };
            url_template = format!("{url_template}{sep}sigh={sigh}");
        }
        let frames_per_sheet = cols * rows;
        levels.push(StoryboardLevel {
            level: i as u32,
            width,
            height,
            frame_count: count,
            columns: cols,
            rows,
            interval_ms: interval,
            frames_per_sheet,
            sheet_count: count.div_ceil(frames_per_sheet),
            url_template,
        });
    }
    if levels.is_empty() {
        None
    } else {
        Some(Storyboard { levels, recommended_level })
    }
}

/// The best audio format of track `track_id` (AAC-LC 140 first, then
/// 139, then any AAC, then Opus) among formats passing `usable`
/// (direct URL, or URL/signatureCipher on the solved path). A format
/// with no `audioTrack` belongs to the synthetic `default` track.
/// Falls back to any track's best format when the wanted track has no
/// usable rendition, so playback never goes silent over a missing dub.
fn pick_audio_format<'a>(formats: &'a [Value], track_id: Option<&str>, usable: impl Fn(&Value) -> bool) -> Option<&'a Value> {
    let rank = |f: &Value| {
        let itag = f["itag"].as_u64().unwrap_or(0);
        let preferred = if itag == 140 {
            4
        } else if itag == 139 {
            3
        } else if is_aac(f) {
            2
        } else {
            1
        };
        (preferred, f["bitrate"].as_u64().unwrap_or(0))
    };
    let of_track = |f: &Value| match track_id {
        None | Some("default") => f.get("audioTrack").is_none(),
        Some(id) => f.pointer("/audioTrack/id").and_then(Value::as_str) == Some(id),
    };
    formats
        .iter()
        .filter(|f| is_audio_format(f) && usable(f) && of_track(f))
        .max_by_key(|f| rank(f))
        .or_else(|| formats.iter().filter(|f| is_audio_format(f) && usable(f)).max_by_key(|f| rank(f)))
}

/// A player-response number that may arrive as a JSON number or a
/// decimal string (`contentLength`, `approxDurationMs`, range ends).
fn value_u64(v: &Value) -> Option<u64> {
    v.as_u64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok()))
}

/// An `initRange` / `indexRange` object (`{start, end}`, inclusive),
/// or `None` when absent or inverted.
fn byte_range(v: &Value) -> Option<ByteRange> {
    let start = value_u64(&v["start"])?;
    let end = value_u64(&v["end"])?;
    (end >= start).then_some(ByteRange { start, end })
}

/// Fills a stream choice with the format's segment-level facts
/// (width, bitrate, size, duration, init/index ranges) so the
/// renderer can play it through MSE and switch quality at segment
/// boundaries. Fields the response does not carry stay empty.
fn with_format_info(mut s: StreamChoice, f: &Value) -> StreamChoice {
    s.width = value_u64(&f["width"]).unwrap_or(0) as u32;
    s.bitrate = value_u64(&f["bitrate"]).filter(|b| *b > 0);
    s.content_length = value_u64(&f["contentLength"]).filter(|b| *b > 0);
    s.approx_duration_ms = value_u64(&f["approxDurationMs"]).filter(|b| *b > 0);
    s.init_range = byte_range(&f["initRange"]);
    s.index_range = byte_range(&f["indexRange"]);
    s
}

/// Picks the adaptive video formats at most `max_height` tall and the best
/// audio format from a player response, as `dash_pair` choices (one per
/// (height, codec), ladder-ordered — see the module header), plus an `hls`
/// choice when `hlsManifestUrl` exists.
///
/// `Err(YtError::NoPlayableFormat)` when nothing playable was found.
/// The audio is the original track (see [`pick_streams_with_audio`]).
pub fn pick_streams(resp: &Value, max_height: u32) -> Result<Vec<StreamChoice>, YtError> {
    pick_streams_with_audio(resp, max_height, None)
}

/// [`pick_streams`] with a chosen audio track (`AudioTrack.id`).
/// `None` (or an id the response does not carry) means the original
/// track, falling back to YouTube's default — never silently a dub
/// just because the account locale prefers one.
pub fn pick_streams_with_audio(resp: &Value, max_height: u32, audio_track_id: Option<&str>) -> Result<Vec<StreamChoice>, YtError> {
    let sd = &resp["streamingData"];
    let formats = sd["adaptiveFormats"].as_array().cloned().unwrap_or_default();
    let progressive = sd["formats"].as_array().cloned().unwrap_or_default();
    let expires_at = expires_at(resp);

    let mut out: Vec<StreamChoice> = Vec::new();

    let tracks = extract_audio_tracks(resp);
    let wanted = audio_track_id
        .and_then(|id| tracks.iter().find(|t| t.id == id))
        .or_else(|| default_audio_track(&tracks));
    let audio = pick_audio_format(&formats, wanted.map(|t| t.id.as_str()), |f| f.get("url").and_then(Value::as_str).is_some());
    let audio_url = audio.and_then(|f| f["url"].as_str()).map(str::to_owned);
    let (audio_track_id_out, audio_language) = match (audio, wanted) {
        (Some(_), Some(t)) if t.id != "default" => (Some(t.id.clone()), Some(t.language_code.clone()).filter(|l| !l.is_empty())),
        _ => (None, None),
    };

    // Adaptive video (VP9/H.264/AV1) with direct URLs, one entry per
    // (height, codec) in ladder order. Duplicate heights are safe for
    // the renderer: its quality menu dedupes by height and every
    // pick (auto/start/downshift/manual) takes the first entry at a
    // height, i.e. the preferred codec; later entries at the same
    // height are the fallbacks.
    let mut videos: Vec<&Value> = formats
        .iter()
        .filter(|f| is_adaptive_video(f) && f.get("url").and_then(Value::as_str).is_some())
        .filter(|f| {
            let h = f["height"].as_u64().unwrap_or(0) as u32;
            h > 0 && h <= max_height
        })
        .collect();
    sort_video_ladder(&mut videos);
    let mut seen: Vec<(u32, u8)> = Vec::new();
    // Without an audio format the adaptive video would play silent: don't offer it
    // (the HLS choice below has video and audio together).
    if audio_url.is_some() {
        for f in videos {
            let h = f["height"].as_u64().unwrap_or(0) as u32;
            let key = (h, codec_rank(f));
            if seen.contains(&key) {
                continue;
            }
            let url = f["url"].as_str().unwrap_or_default().to_owned();
            if url.is_empty() {
                continue;
            }
            seen.push(key);
            out.push(with_format_info(StreamChoice {
                kind: "dash_pair".to_owned(),
                url,
                audio_url: audio_url.clone(),
                label: f["qualityLabel"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{h}p")),
                height: h,
                mime: f["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                expires_at,
                audio_track_id: audio_track_id_out.clone(),
                audio_language: audio_language.clone(),
                ..Default::default()
            }, f));
        }
    }
    // No adaptive video: fall back to progressive MP4 formats (video+audio together).
    if out.is_empty() {
        let mut prog: Vec<&Value> = progressive.iter().filter(|f| is_progressive_mp4(f) && f.get("url").and_then(Value::as_str).is_some()).collect();
        prog.sort_by(|a, b| b["height"].as_u64().unwrap_or(0).cmp(&a["height"].as_u64().unwrap_or(0)));
        if let Some(f) = prog.first() {
            let h = f["height"].as_u64().unwrap_or(0) as u32;
            out.push(with_format_info(StreamChoice {
                kind: "progressive".to_owned(),
                url: f["url"].as_str().unwrap_or_default().to_owned(),
                audio_url: None,
                label: f["qualityLabel"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{h}p")),
                height: h,
                mime: f["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                expires_at,
                audio_track_id: None,
                audio_language: None,
                ..Default::default()
            }, f));
        }
    }
    if let Some(hls) = sd["hlsManifestUrl"].as_str().filter(|u| !u.is_empty()) {
        out.push(StreamChoice {
            kind: "hls".to_owned(),
            url: hls.to_owned(),
            audio_url: None,
            label: "HLS".to_owned(),
            height: 0,
            mime: "application/vnd.apple.mpegurl".to_owned(),
            expires_at,
            audio_track_id: None,
            audio_language: None,
            ..Default::default()
        });
    }
    if out.is_empty() {
        return Err(YtError::NoPlayableFormat("no playable video or HLS in the player response".to_owned()));
    }
    Ok(out)
}

/// The expiry time of a googlevideo URL (`expire=` query parameter), in Unix seconds.
fn expires_at(resp: &Value) -> Option<u64> {
    let url = resp.pointer("/streamingData/adaptiveFormats")?.as_array()?.iter().find_map(|f| f["url"].as_str())
        .or_else(|| resp.pointer("/streamingData/hlsManifestUrl").and_then(Value::as_str))?;
    let parsed = url::Url::parse(url).ok()?;
    parsed.query_pairs().find(|(k, _)| k == "expire").and_then(|(_, v)| v.parse().ok())
}

/// Decodes a `signatureCipher` string (`s=...&sp=...&url=...`) into `(url, signature, sig_param)`.
pub fn split_cipher(cipher: &str) -> Result<(String, String, String), YtError> {
    let parsed = url::Url::parse(&format!("http://x/?{cipher}")).map_err(|e| YtError::Parse(format!("signatureCipher: {e}")))?;
    let pairs: Vec<(String, String)> = parsed.query_pairs().into_owned().collect();
    let get = |k: &str| pairs.iter().find(|(key, _)| key == k).map(|(_, v)| v.clone());
    let url = get("url").ok_or_else(|| YtError::Parse("signatureCipher has no url".into()))?;
    let s = get("s").ok_or_else(|| YtError::Parse("signatureCipher has no s".into()))?;
    Ok((url, s, get("sp").unwrap_or_else(|| "signature".into())))
}

/// Applies the solved `n` and `sig` to a URL (signature parameter named `sig`).
pub fn apply_challenge(raw: &str, sig: Option<&str>, n: Option<&str>) -> String {
    apply_challenge_with_param(raw, sig, "sig", n)
}

/// Applies the solved `n` and `sig` to a URL, the signature under `sig_param`
/// (`sp` from the cipher, `"sig"` by default).
pub fn apply_challenge_with_param(raw: &str, sig: Option<&str>, sig_param: &str, n: Option<&str>) -> String {
    let Ok(mut url) = url::Url::parse(raw) else { return raw.to_owned() };
    let mut pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
    if let Some(n_out) = n {
        let mut found = false;
        for (k, v) in pairs.iter_mut() {
            if k == "n" {
                *v = n_out.to_owned();
                found = true;
            }
        }
        if !found {
            pairs.push(("n".to_owned(), n_out.to_owned()));
        }
    }
    if let Some(sig_out) = sig {
        pairs.push((sig_param.to_owned(), sig_out.to_owned()));
    }
    url.query_pairs_mut().clear().extend_pairs(pairs);
    url.into()
}

/// Extracts video details from a player response (`videoDetails` + `microformat`).
pub fn player_details(resp: &Value, video_id: &str) -> VideoDetails {
    let vd = &resp["videoDetails"];
    let micro = &resp["microformat"]["playerMicroformatRenderer"];
    let thumbs = parse::thumbnails(&vd["thumbnail"]);
    let channel_id = vd["channelId"].as_str().map(str::to_owned).unwrap_or_else(|| micro["externalChannelId"].as_str().unwrap_or_default().to_owned());
    let keywords: Vec<String> = vd["keywords"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default();
    VideoDetails {
        id: vd["videoId"].as_str().unwrap_or(video_id).to_owned(),
        title: vd["title"].as_str().unwrap_or_default().to_owned(),
        description: vd["shortDescription"].as_str().unwrap_or_default().to_owned(),
        channel_id,
        channel_name: vd["author"].as_str().unwrap_or_default().to_owned(),
        channel_thumbnails: Vec::new(),
        subscriber_count: String::new(),
        view_count: vd["viewCount"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0),
        like_count: None,
        is_liked: false,
        is_disliked: false,
        is_subscribed: false,
        published_time: micro["publishDate"].as_str().unwrap_or_default().to_owned(),
        thumbnails: thumbs,
        duration_secs: vd["lengthSeconds"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0),
        category: micro["category"].as_str().unwrap_or_default().to_owned(),
        keywords,
    }
}

/// Records the audio tracks / storyboard of an OK player response on
/// `info`, keeping the richest track list seen across client fallbacks
/// (a later client may name tracks an earlier one hid, or vice versa).
fn note_player_response(info: &mut PlayerInfo, resp: &Value) {
    let tracks = extract_audio_tracks(resp);
    if tracks.len() > info.audio_tracks.len() {
        info.audio_tracks = tracks;
    }
    if info.storyboard.is_none() {
        info.storyboard = extract_storyboard(resp);
    }
}

/// Longest a resolved stream set is reused, however far out its URLs
/// expire. Short on purpose: googlevideo URLs are also IP/visitor
/// bound, and a stale entry costs a 403 round trip.
pub const STREAM_CACHE_TTL_SECS: u64 = 600;
/// Safety margin before the URL `expire` time.
const STREAM_CACHE_EXPIRY_MARGIN_SECS: u64 = 60;
/// Cap on cached videos (oldest evicted first).
const STREAM_CACHE_MAX_ENTRIES: usize = 32;

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Identity of a cached resolution: origin (test servers differ),
/// video, quality cap, audio track and signed-in-ness (age-gated
/// answers differ). Never persisted — signed URLs stay in memory.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct StreamCacheKey {
    origin: String,
    video_id: String,
    max_height: u32,
    audio_track_id: String,
    signed_in: bool,
}

impl StreamCacheKey {
    pub fn new(origin: &str, video_id: &str, max_height: u32, audio_track_id: Option<&str>, signed_in: bool) -> Self {
        Self {
            origin: origin.to_owned(),
            video_id: video_id.to_owned(),
            max_height,
            audio_track_id: audio_track_id.unwrap_or_default().to_owned(),
            signed_in,
        }
    }
}

struct CachedStreams {
    info: PlayerInfo,
    /// Unix seconds after which the entry must not be served.
    valid_until: u64,
    inserted_at: u64,
}

/// Short-TTL in-memory cache of resolved streams, keyed by
/// video+quality+audio track. Expiry is the earlier of
/// [`STREAM_CACHE_TTL_SECS`] and the stream URL's `expire` minus a
/// margin. Errors are never cached.
#[derive(Default)]
pub struct StreamCache {
    entries: std::sync::Mutex<std::collections::HashMap<StreamCacheKey, CachedStreams>>,
}

impl StreamCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// The cached resolution, when present and still valid at `now`.
    pub fn get(&self, key: &StreamCacheKey, now: u64) -> Option<PlayerInfo> {
        let mut entries = self.entries.lock().ok()?;
        match entries.get(key) {
            Some(entry) if now < entry.valid_until => Some(entry.info.clone()),
            Some(_) => {
                entries.remove(key);
                None
            }
            None => None,
        }
    }

    /// Stores a resolution; its validity ends at the TTL cap or the
    /// earliest stream `expires_at` minus the margin, whichever first.
    /// A resolution already inside the margin is not stored.
    pub fn put(&self, key: StreamCacheKey, info: PlayerInfo, now: u64) {
        if info.streams.is_empty() {
            return;
        }
        let url_expiry = info.streams.iter().filter_map(|s| s.expires_at).min();
        let valid_until = match url_expiry {
            Some(expire) => (now + STREAM_CACHE_TTL_SECS).min(expire.saturating_sub(STREAM_CACHE_EXPIRY_MARGIN_SECS)),
            None => now + STREAM_CACHE_TTL_SECS,
        };
        if valid_until <= now {
            return;
        }
        if let Ok(mut entries) = self.entries.lock() {
            entries.retain(|_, e| now < e.valid_until);
            if entries.len() >= STREAM_CACHE_MAX_ENTRIES && !entries.contains_key(&key) {
                if let Some(oldest) = entries.iter().min_by_key(|(_, e)| e.inserted_at).map(|(k, _)| k.clone()) {
                    entries.remove(&oldest);
                }
            }
            entries.insert(key, CachedStreams { info, valid_until, inserted_at: now });
        }
    }

    /// Drops one entry (403 recovery for that exact resolution).
    pub fn invalidate(&self, key: &StreamCacheKey) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.remove(key);
        }
    }

    /// Drops every entry whose streams contain `url` (video, audio
    /// or HLS). The media proxy calls this on an upstream 403/410:
    /// the renderer then re-resolves and must mint fresh URLs, not
    /// be handed the same dead ones back from this cache (the
    /// recovery path does not pass `refresh`). Returns entries dropped.
    pub fn invalidate_url(&self, url: &str) -> usize {
        if url.is_empty() {
            return 0;
        }
        match self.entries.lock() {
            Ok(mut entries) => {
                let before = entries.len();
                entries.retain(|_, e| {
                    !e.info.streams.iter().any(|s| s.url == url || s.audio_url.as_deref() == Some(url))
                });
                before - entries.len()
            }
            Err(_) => 0,
        }
    }

    /// Drops every entry for a video (any quality/track/session).
    pub fn invalidate_video(&self, video_id: &str) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.retain(|k, _| k.video_id != video_id);
        }
    }

    /// Drops everything (sign-in/out, channel switch).
    pub fn clear(&self) {
        if let Ok(mut entries) = self.entries.lock() {
            entries.clear();
        }
    }
}

/// The process-wide stream cache.
pub fn stream_cache() -> &'static StreamCache {
    static CACHE: std::sync::OnceLock<StreamCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(StreamCache::new)
}

/// Resolves playable streams for `video_id`, trying the clients in order
/// (VISIONOS → ANDROID → WEB → TVHTML5).
///
/// Returns `Err(YtError::SignInRequired)` when YouTube only offers the video after
/// sign-in, and `Err(YtError::NoPlayableFormat)` when no client produced a format.
pub async fn resolve_stream(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, max_height: u32) -> Result<PlayerInfo, YtError> {
    resolve_stream_with_audio(client, http, solver, video_id, session, max_height, None, false).await
}

/// [`resolve_stream`] for a chosen audio track, through the in-memory
/// stream cache. `refresh` skips (and replaces) the cached entry — the
/// 403/expired-URL recovery path must pass it, or it would be handed
/// the same dead URLs back.
pub async fn resolve_stream_with_audio(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, max_height: u32, audio_track_id: Option<&str>, refresh: bool) -> Result<PlayerInfo, YtError> {
    let key = StreamCacheKey::new(client.origin(), video_id, max_height, audio_track_id, session.is_some());
    if refresh {
        stream_cache().invalidate(&key);
    } else if let Some(cached) = stream_cache().get(&key, now_secs()) {
        return Ok(cached);
    }
    let info = resolve_stream_uncached(client, http, solver, video_id, session, max_height, audio_track_id).await?;
    stream_cache().put(key, info.clone(), now_secs());
    Ok(info)
}

async fn resolve_stream_uncached(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, max_height: u32, audio_track_id: Option<&str>) -> Result<PlayerInfo, YtError> {
    let mut info = PlayerInfo { video_id: video_id.to_owned(), ..Default::default() };
    // Assigned on every VISIONOS path below that does not return early.
    let mut last_refusal: Option<YtError>;

    // 1. VISIONOS: direct URLs for video + audio, plus HLS.
    // The player is asked with a visitor minted by VISIONOS itself (see
    // `InnertubeClient::visitor_for`): googlevideo range-limits VISIONOS URLs
    // minted with a WEB/account visitor, so the open-ended `Range: bytes=0-`
    // a <video> element sends first gets 403. The first call has no VISIONOS
    // visitor yet and is refused with LOGIN_REQUIRED, carrying the visitorData
    // in `responseContext`; the retry with that visitor answers OK.
    // VP9 fetch runs in parallel with VISIONOS: total is max(), not sum.
    let (mut vos_call, vp9_fetched) = tokio::join!(
        player_raw(client, &VISIONOS, video_id, None),
        fetch_vp9(client, http, solver, video_id, session, max_height, audio_track_id)
    );
    if let Ok(resp) = &vos_call {
        if playability_status(resp) != "OK" && !client.visionos_visitor_data().is_empty() {
            vos_call = player_raw(client, &VISIONOS, video_id, None).await;
        }
    }
    match vos_call {
        Ok(resp) => {
            let status = playability_status(&resp);
            if status == "OK" {
                info.playability_status = status;
                info.subtitles = extract_subtitles(&resp);
                info.details = Some(player_details(&resp, video_id));
                note_player_response(&mut info, &resp);
                match pick_streams_with_audio(&resp, max_height, audio_track_id) {
                    Ok(streams) => {
                        info.streams = streams;
                        apply_vp9(&mut info, vp9_fetched);
                        supplement_captions(client, video_id, session, &mut info).await;
                        return Ok(info);
                    }
                    Err(e) => last_refusal = Some(e),
                }
            } else {
                last_refusal = Some(refusal(&resp));
            }
        }
        Err(e) => last_refusal = Some(e),
    }

    // 2. ANDROID (the APK's own identity): progressive stream when offered.
    match player_raw(client, &ANDROID, video_id, None).await {
        Ok(resp) => {
            let status = playability_status(&resp);
            if status == "OK" {
                if info.details.is_none() {
                    info.details = Some(player_details(&resp, video_id));
                }
                if info.subtitles.is_empty() {
                    info.subtitles = extract_subtitles(&resp);
                }
                note_player_response(&mut info, &resp);
                if let Ok(streams) = pick_streams_with_audio(&resp, max_height, audio_track_id) {
                    // Only progressive / HLS streams from ANDROID (its adaptive formats are SABR).
                    let usable: Vec<StreamChoice> = streams.into_iter().filter(|s| s.kind != "dash_pair").collect();
                    if !usable.is_empty() {
                        info.playability_status = status;
                        info.streams = usable;
                        supplement_vp9(client, http, solver, video_id, session, &mut info, max_height, audio_track_id).await;
                        supplement_captions(client, video_id, session, &mut info).await;
                        return Ok(info);
                    }
                }
            } else if last_refusal.is_none() {
                last_refusal = Some(refusal(&resp));
            }
        }
        Err(e) => {
            if last_refusal.is_none() {
                last_refusal = Some(e);
            }
        }
    }

    // When YouTube said the video needs sign-in and there is no session, the
    // signed-in fallbacks can't succeed either: report it straight away.
    if matches!(&last_refusal, Some(YtError::SignInRequired(_))) && session.is_none() {
        return Err(last_refusal.take().unwrap());
    }

    // 3. WEB (signed in when possible): the player response is asked first; the
    // EJS solver is only prepared when a format's URL actually needs solving
    // (a `signatureCipher` or an `n` parameter), so a plain answer costs nothing.
    let mut body = json!({
        "videoId": video_id,
        "contentCheckOk": true,
        "racyCheckOk": true,
        "playbackContext": {"contentPlaybackContext": {"html5Preference": "HTML5_PREF_WANTS"}},
    });
    if let Ok(mut resp) = client.call(&WEB, "player", body.clone(), session).await {
        strip_ads(&mut resp);
        if playability_status(&resp) == "OK" {
            if info.details.is_none() {
                info.details = Some(player_details(&resp, video_id));
            }
            if info.subtitles.is_empty() {
                info.subtitles = extract_subtitles(&resp);
            }
            note_player_response(&mut info, &resp);
            // Ask for the web script only if some format needs it.
            let needs_solver = needs_solve(&resp);
            let web_player: Option<Player> = if needs_solver { solver.player(http, Script::Web).await.ok() } else { None };
            if let Some(streams) = solved_streams(&resp, web_player.as_ref(), solver, audio_track_id, max_height).await {
                if !streams.is_empty() {
                    info.playability_status = "OK".to_owned();
                    info.streams = streams;
                    return Ok(info);
                }
            }
            if needs_solver {
                // Solve the web player's signature timestamp and ask again with it.
                if let Ok(p) = solver.player(http, Script::Web).await {
                    body["playbackContext"]["contentPlaybackContext"]["signatureTimestamp"] = json!(p.sts);
                    if let Ok(mut second) = client.call(&WEB, "player", body, session).await {
                        strip_ads(&mut second);
                        note_player_response(&mut info, &second);
                        if let Some(streams) = solved_streams(&second, Some(&p), solver, audio_track_id, max_height).await {
                            if !streams.is_empty() {
                                info.playability_status = "OK".to_owned();
                                info.streams = streams;
                                return Ok(info);
                            }
                        }
                    }
                }
            }
        } else if last_refusal.is_none() {
            last_refusal = Some(refusal(&resp));
        }
    }

    // 4. TVHTML5 with the TV script's signature timestamp (ytm-rs/src/tv.rs).
    if let Ok(tv_player) = solver.player(http, Script::Tv).await {
        let body = json!({
            "videoId": video_id,
            "contentCheckOk": true,
            "racyCheckOk": true,
            "playbackContext": {"contentPlaybackContext": {"html5Preference": "HTML5_PREF_WANTS", "signatureTimestamp": tv_player.sts}},
        });
        if let Ok(mut resp) = client.call(&TVHTML5, "player", body, session).await {
            strip_ads(&mut resp);
            if playability_status(&resp) == "OK" {
                if info.details.is_none() {
                    info.details = Some(player_details(&resp, video_id));
                }
                note_player_response(&mut info, &resp);
                if let Some(streams) = solved_streams(&resp, Some(&tv_player), solver, audio_track_id, max_height).await {
                    if !streams.is_empty() {
                        info.playability_status = "OK".to_owned();
                        info.streams = streams;
                        return Ok(info);
                    }
                }
            }
        }
    }

    // Nothing worked: prefer a sign-in error over a generic one.
    match last_refusal {
        Some(YtError::SignInRequired(reason)) => Err(YtError::SignInRequired(reason)),
        Some(e @ YtError::NoPlayableFormat(_)) => Err(e),
        Some(YtError::Network(e)) => Err(YtError::Network(e)),
        Some(YtError::Http(c, b)) => Err(YtError::Http(c, b)),
        _ => Err(YtError::NoPlayableFormat("no client returned a playable stream; sign in may be required".to_owned())),
    }
}

/// Picks the hover-preview stream from resolved choices: the lowest-height
/// `dash_pair` with its audio stripped (previews are muted, and the video
/// file alone is the cheap half), else the lowest progressive, else HLS.
pub fn pick_preview(streams: &[StreamChoice]) -> Option<StreamChoice> {
    // Lowest height; at that height H.264 first, then VP9, then AV1:
    // a muted hover preview wants the cheapest, most compatible
    // decode, not the sharpest encode. (Plain `min_by_key` on height
    // would return the *last* duplicate-height entry — the AV1 one.)
    let preview_rank = |s: &StreamChoice| {
        if s.mime.contains("avc1") {
            0
        } else if s.mime.contains("vp9") || s.mime.contains("vp09") {
            1
        } else {
            2
        }
    };
    let lowest = |kind: &str| {
        streams
            .iter()
            .filter(|s| s.kind == kind)
            .min_by_key(|s| (if s.height == 0 { u32::MAX } else { s.height }, preview_rank(s)))
    };
    if let Some(dash) = lowest("dash_pair") {
        let mut preview = dash.clone();
        preview.audio_url = None;
        return Some(preview);
    }
    if let Some(progressive) = lowest("progressive") {
        return Some(progressive.clone());
    }
    streams.iter().find(|s| s.kind == "hls").cloned()
}

/// Resolves a muted hover-preview stream for `video_id`: streams capped at
/// 360p, then [`pick_preview`].
pub async fn preview_stream(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>) -> Result<StreamChoice, YtError> {
    let info = resolve_stream(client, http, solver, video_id, session, 360).await?;
    pick_preview(&info.streams).ok_or_else(|| YtError::NoPlayableFormat("no preview stream".to_owned()))
}

/// Whether any playable format of a player response needs the EJS solver: it
/// has a `signatureCipher` (signature challenge) or an `n` parameter in its URL.
pub fn needs_solve(resp: &Value) -> bool {
    let sd = &resp["streamingData"];
    let formats = sd["adaptiveFormats"].as_array().into_iter().flatten().chain(sd["formats"].as_array().into_iter().flatten());
    for f in formats {
        // VP9/AV1 count too: they are ladder entries now, and an
        // unsolved `n` on the preferred VP9 format would throttle
        // it (or drop a ciphered one) while H.264 played fine.
        if !(is_adaptive_video(f) || is_aac(f) || is_progressive_mp4(f)) {
            continue;
        }
        if f.get("signatureCipher").is_some() {
            return true;
        }
        if let Some(u) = f.get("url").and_then(Value::as_str) {
            if url::Url::parse(u).ok().is_some_and(|u| u.query_pairs().any(|(k, _)| k == "n")) {
                return true;
            }
        }
    }
    false
}

/// Turns a WEB/TV player response into stream choices, solving ciphers with `player`.
///
/// Every adaptive-video (height, codec) at/under `max_height`
/// becomes a `dash_pair` in ladder order (one shared solved audio
/// URL), like [`pick_streams_with_audio`]: the renderer needs the ladder for
/// its start/ramp/downshift choices. This path used to return only
/// the single highest format — ignoring the quality cap — so a
/// WEB/TV-resolved video started at the top with no way down when
/// it buffered.
async fn solved_streams(resp: &Value, player: Option<&Player>, solver: &Solver, audio_track_id: Option<&str>, max_height: u32) -> Option<Vec<StreamChoice>> { solved_streams_filtered(resp, player, solver, audio_track_id, max_height, false).await }
async fn solved_streams_filtered(resp: &Value, player: Option<&Player>, solver: &Solver, audio_track_id: Option<&str>, max_height: u32, vp9_only: bool) -> Option<Vec<StreamChoice>> {
    let sd = &resp["streamingData"];
    let formats = sd["adaptiveFormats"].as_array().cloned().unwrap_or_default();
    let progressive = sd["formats"].as_array().cloned().unwrap_or_default();
    let expires_at = expires_at(resp);
    let mut out: Vec<StreamChoice> = Vec::new();

    // Adaptive video (VP9/H.264/AV1) + audio, both with a url or a
    // signatureCipher. Every kept entry is solved individually, so
    // a full three-codec ladder costs roughly 3x the solver calls
    // of the old H.264-only one on this fallback path.
    let mut videos: Vec<&Value> = formats
        .iter()
        .filter(|f| is_adaptive_video(f) && (!vp9_only || codec_rank(f) == 0) && (f.get("url").is_some() || f.get("signatureCipher").is_some()))
        .filter(|f| {
            let h = f["height"].as_u64().unwrap_or(0) as u32;
            h > 0 && (max_height == 0 || h <= max_height)
        })
        .collect();
    sort_video_ladder(&mut videos);
    let tracks = extract_audio_tracks(resp);
    let wanted = audio_track_id
        .and_then(|id| tracks.iter().find(|t| t.id == id))
        .or_else(|| default_audio_track(&tracks));
    let audio = pick_audio_format(&formats, wanted.map(|t| t.id.as_str()), |f| f.get("url").is_some() || f.get("signatureCipher").is_some());
    let (track_out, language_out) = match wanted {
        Some(t) if t.id != "default" => (Some(t.id.clone()), Some(t.language_code.clone()).filter(|l| !l.is_empty())),
        _ => (None, None),
    };
    if let Some(a) = audio {
        if let Some(au) = solve_format_url(a, player, solver).await {
            let mut seen: Vec<(u32, u8)> = Vec::new();
            for v in videos {
                let h = v["height"].as_u64().unwrap_or(0) as u32;
                let key = (h, codec_rank(v));
                if seen.contains(&key) {
                    continue;
                }
                // Mark seen only after a successful solve: a format
                // whose cipher fails must not block the next encode
                // of the same codec/height (or, via its rank, the
                // fallback codec below it).
                if let Some(vu) = solve_format_url(v, player, solver).await {
                    seen.push(key);
                    out.push(with_format_info(StreamChoice {
                        kind: "dash_pair".to_owned(),
                        url: vu,
                        audio_url: Some(au.clone()),
                        label: v["qualityLabel"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{h}p")),
                        height: h,
                        mime: v["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                        expires_at,
                        audio_track_id: track_out.clone(),
                        audio_language: language_out.clone(),
                        ..Default::default()
                    }, v));
                }
            }
        }
    }
    if out.is_empty() {
        let mut prog: Vec<&Value> = progressive
            .iter()
            .filter(|f| is_progressive_mp4(f) && (f.get("url").is_some() || f.get("signatureCipher").is_some()))
            .filter(|f| max_height == 0 || (f["height"].as_u64().unwrap_or(0) as u32) <= max_height)
            .collect();
        prog.sort_by(|a, b| b["height"].as_u64().unwrap_or(0).cmp(&a["height"].as_u64().unwrap_or(0)));
        if let Some(f) = prog.first() {
            if let Some(u) = solve_format_url(f, player, solver).await {
                let h = f["height"].as_u64().unwrap_or(0) as u32;
                out.push(with_format_info(StreamChoice {
                    kind: "progressive".to_owned(),
                    url: u,
                    audio_url: None,
                    label: f["qualityLabel"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{h}p")),
                    height: h,
                    mime: f["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                    expires_at,
                    audio_track_id: None,
                    audio_language: None,
                    ..Default::default()
                }, f));
            }
        }
    }
    if let Some(hls) = sd["hlsManifestUrl"].as_str().filter(|u| !u.is_empty()) {
        out.push(StreamChoice {
            kind: "hls".to_owned(),
            url: hls.to_owned(),
            audio_url: None,
            label: "HLS".to_owned(),
            height: 0,
            mime: "application/vnd.apple.mpegurl".to_owned(),
            expires_at,
            audio_track_id: None,
            audio_language: None,
            ..Default::default()
        });
    }
    Some(out)
}

/// The URL of one format, solving its `signatureCipher`/`n` challenges if needed.
async fn solve_format_url(f: &Value, player: Option<&Player>, solver: &Solver) -> Option<String> {
    let (raw, sig, sp) = match f.get("url").and_then(Value::as_str) {
        Some(u) => (u.to_owned(), None, "sig".to_owned()),
        None => {
            let cipher = f.get("signatureCipher").and_then(Value::as_str)?;
            let (url, s, sp) = split_cipher(cipher).ok()?;
            (url, Some(s), sp)
        }
    };
    let n = url::Url::parse(&raw).ok().and_then(|u| u.query_pairs().find(|(k, _)| k == "n").map(|(_, v)| v.into_owned()));
    if sig.is_none() && n.is_none() {
        return Some(raw);
    }
    let Some(p) = player else {
        // No solver available: only usable if nothing has to be solved.
        return if sig.is_none() { Some(raw) } else { None };
    };
    match solver.solve(p, n, sig).await {
        Ok((n_out, sig_out)) => Some(apply_challenge_with_param(&raw, sig_out.as_deref(), &sp, n_out.as_deref())),
        Err(e) => {
            log::warn!("could not solve stream challenge: {e:#}");
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn visionos_fixture() -> Value {
        json!({
            "playabilityStatus": {"status": "OK"},
            "videoDetails": {"videoId": "vid1", "title": "Test Video", "author": "Test Channel", "channelId": "UCtest", "lengthSeconds": "213", "viewCount": "1200", "shortDescription": "desc"},
            "microformat": {"playerMicroformatRenderer": {"publishDate": "2020-01-01", "category": "Music", "externalChannelId": "UCtest"}},
            "captions": {"playerCaptionsTracklistRenderer": {"captionTracks": [
                {"baseUrl": "https://www.youtube.com/api/timedtext?v=vid1&lang=en", "languageCode": "en", "name": {"runs": [{"text": "English"}]}, "isDefault": true}
            ]}},
            "streamingData": {
                "hlsManifestUrl": "https://manifest.googlevideo.com/api/manifest/hls_variant/x/file/index.m3u8",
                "adaptiveFormats": [
                    {"itag": 137, "mimeType": "video/mp4; codecs=\"avc1.640028\"", "url": "https://rr1---sn-x.googlevideo.com/videoplayback?itag=137&expire=1999999999", "width": 1920, "height": 1080, "bitrate": 4000000, "qualityLabel": "1080p", "contentLength": "800", "approxDurationMs": "213000", "initRange": {"start": "0", "end": "740"}, "indexRange": {"start": "741", "end": "999"}},
                    {"itag": 136, "mimeType": "video/mp4; codecs=\"avc1.4D401F\"", "url": "https://rr1---sn-x.googlevideo.com/videoplayback?itag=136&expire=1999999999", "height": 720, "bitrate": 2000000, "qualityLabel": "720p", "contentLength": "400"},
                    {"itag": 248, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://rr1---sn-x.googlevideo.com/videoplayback?itag=248", "height": 1080, "bitrate": 3000000},
                    {"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "url": "https://rr1---sn-x.googlevideo.com/videoplayback?itag=140&expire=1999999999", "bitrate": 128000, "contentLength": "300"},
                    {"itag": 251, "mimeType": "audio/webm; codecs=\"opus\"", "url": "https://rr1---sn-x.googlevideo.com/videoplayback?itag=251", "bitrate": 160000}
                ]
            }
        })
    }

    #[test]
    fn needs_solve_detects_cipher_or_n_param() {
        let plain = visionos_fixture();
        assert!(!needs_solve(&plain));
        let cipher = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 137, "mimeType": "video/mp4; codecs=\"avc1.640028\"", "signatureCipher": "s=ABC&sp=sig&url=https%3A%2F%2Fx%2Fv"}
        ]}});
        assert!(needs_solve(&cipher));
        let with_n = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "url": "https://x/a?n=ABC&itag=140"}
        ]}});
        assert!(needs_solve(&with_n));
        // VP9/AV1 are ladder entries now: their challenges count too,
        // or the preferred VP9 URL would ship throttled/unsolved.
        let only_vp9 = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 248, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://x/v?n=ABC"}
        ]}});
        assert!(needs_solve(&only_vp9));
        let av1_cipher = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 399, "mimeType": "video/mp4; codecs=\"av01.0.08M.08\"", "signatureCipher": "s=ABC&sp=sig&url=https%3A%2F%2Fx%2Fv"}
        ]}});
        assert!(needs_solve(&av1_cipher));
    }

    #[test]
    fn pick_streams_visionos_dash_pair_and_hls() {
        let resp = visionos_fixture();
        let streams = pick_streams(&resp, 1080).unwrap();
        let dash: Vec<&StreamChoice> = streams.iter().filter(|s| s.kind == "dash_pair").collect();
        // One entry per (height, codec): 1080p VP9 first (preferred
        // encode), the H.264 1080p kept behind it as the MSE
        // fallback, then 720p H.264 (no VP9 720 in this fixture).
        assert_eq!(dash.len(), 3);
        assert_eq!((dash[0].height, dash[0].label.as_str()), (1080, "1080p"));
        assert!(dash[0].url.contains("itag=248"), "VP9 wins its height");
        assert!(dash[0].mime.starts_with("video/webm"));
        assert!(dash[1].url.contains("itag=137"), "H.264 fallback retained");
        assert!(dash[0].audio_url.as_deref().unwrap().contains("itag=140"));
        assert_eq!(dash[2].height, 720);
        // HLS choice present.
        let hls = streams.iter().find(|s| s.kind == "hls").unwrap();
        assert!(hls.url.contains("hls_variant"));
        assert_eq!(dash[0].expires_at, Some(1999999999));
        // Segment-level facts ride along for the renderer's MSE path.
        assert_eq!(dash[1].width, 1920);
        assert_eq!(dash[1].bitrate, Some(4000000));
        assert_eq!(dash[1].content_length, Some(800));
        assert_eq!(dash[1].approx_duration_ms, Some(213000));
        assert_eq!(dash[1].init_range, Some(ByteRange { start: 0, end: 740 }));
        assert_eq!(dash[1].index_range, Some(ByteRange { start: 741, end: 999 }));
        // A format without ranges stays empty, never invented.
        assert_eq!(dash[2].init_range, None);
        assert_eq!(dash[2].index_range, None);
    }

    #[test]
    fn pick_streams_respects_max_height() {
        let resp = visionos_fixture();
        let streams = pick_streams(&resp, 720).unwrap();
        let dash: Vec<&StreamChoice> = streams.iter().filter(|s| s.kind == "dash_pair").collect();
        assert_eq!(dash.len(), 1);
        assert_eq!(dash[0].height, 720);
    }

    #[test]
    fn pick_streams_progressive_fallback() {
        let resp = json!({
            "streamingData": {"formats": [
                {"itag": 18, "mimeType": "video/mp4; codecs=\"avc1.42001E, mp4a.40.2\"", "url": "https://x/itag18", "height": 360, "qualityLabel": "360p", "audioQuality": "AUDIO_QUALITY_LOW"}
            ]}
        });
        let streams = pick_streams(&resp, 1080).unwrap();
        assert_eq!(streams.len(), 1);
        assert_eq!(streams[0].kind, "progressive");
        assert!(streams[0].audio_url.is_none());
    }

    #[test]
    fn pick_streams_no_video_is_no_playable_format() {
        // VP9 video with no audio at all: adaptive video would play
        // silent, so still no playable format.
        let resp = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 248, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://x/vp9", "height": 1080}
        ]}});
        let err = pick_streams(&resp, 1080).unwrap_err();
        assert!(matches!(err, YtError::NoPlayableFormat(_)));
        // The same VP9 format with an audio format is playable now
        // (it used to be discarded for not being H.264).
        let resp = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 248, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://x/vp9", "height": 1080, "bitrate": 3000000},
            {"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "url": "https://x/a140", "bitrate": 128000}
        ]}});
        let streams = pick_streams(&resp, 1080).unwrap();
        assert_eq!(streams.len(), 1);
        assert_eq!(streams[0].kind, "dash_pair");
        assert!(streams[0].mime.contains("vp9"));
    }

    /// A WEB-style response carrying all three codecs. Bitrates are
    /// fixture values in the usual YouTube proportions (VP9 below
    /// H.264 at the same height, AV1 below VP9); 1440p has no H.264
    /// encode and 2160p here is AV1-only.
    fn codec_ladder_fixture() -> Value {
        let v = |itag: u64, mime: &str, height: u64, bitrate: u64, label: &str| {
            json!({"itag": itag, "mimeType": mime,
                   "url": format!("https://x/v{itag}?expire=1999999999"),
                   "height": height, "bitrate": bitrate, "qualityLabel": label})
        };
        json!({"streamingData": {"adaptiveFormats": [
            v(401, "video/mp4; codecs=\"av01.0.12M.08\"", 2160, 9000000, "2160p"),
            v(271, "video/webm; codecs=\"vp9\"", 1440, 9000000, "1440p"),
            v(400, "video/mp4; codecs=\"av01.0.12M.08\"", 1440, 5000000, "1440p"),
            v(137, "video/mp4; codecs=\"avc1.640028\"", 1080, 4000000, "1080p"),
            // A second, weaker H.264 1080p encode: deduped away.
            v(137, "video/mp4; codecs=\"avc1.640028\"", 1080, 2000000, "1080p"),
            v(248, "video/webm; codecs=\"vp9\"", 1080, 3000000, "1080p"),
            v(399, "video/mp4; codecs=\"av01.0.08M.08\"", 1080, 1800000, "1080p"),
            v(136, "video/mp4; codecs=\"avc1.4D401F\"", 720, 2000000, "720p"),
            v(247, "video/webm; codecs=\"vp9\"", 720, 1500000, "720p"),
            v(398, "video/mp4; codecs=\"av01.0.05M.08\"", 720, 1000000, "720p"),
            v(135, "video/mp4; codecs=\"avc1.4D401E\"", 480, 1000000, "480p"),
            v(244, "video/webm; codecs=\"vp09.00.31.08\"", 480, 800000, "480p"),
            {"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "url": "https://x/a140", "bitrate": 128000}
        ]}})
    }

    #[test]
    fn codec_ladder_prefers_vp9_keeps_avc_then_av1() {
        let streams = pick_streams(&codec_ladder_fixture(), 2160).unwrap();
        let ladder: Vec<(u32, &str, u64)> = streams
            .iter()
            .filter(|s| s.kind == "dash_pair")
            .map(|s| {
                let codec = if s.mime.contains("vp9") || s.mime.contains("vp09") {
                    "vp9"
                } else if s.mime.contains("avc1") {
                    "avc1"
                } else {
                    "av01"
                };
                (s.height, codec, s.bitrate.unwrap_or(0))
            })
            .collect();
        assert_eq!(ladder, vec![
            (2160, "av01", 9000000), // AV1-only height now offered
            (1440, "vp9", 9000000),  // no H.264 exists above 1080p
            (1440, "av01", 5000000),
            (1080, "vp9", 3000000),  // preferred: sharper, 25% less bitrate than H.264
            (1080, "avc1", 4000000), // MSE fallback, best H.264 encode kept
            (1080, "av01", 1800000), // retained for a capability-aware renderer
            (720, "vp9", 1500000),
            (720, "avc1", 2000000),
            (720, "av01", 1000000),
            (480, "vp9", 800000),
            (480, "avc1", 1000000),
        ]);
        // The renderer's first-entry-per-height pick is the VP9 one.
        let first_720 = streams.iter().find(|s| s.height == 720).unwrap();
        assert!(first_720.url.contains("v247"));
        // Under the default 1080 cap the taller heights vanish whole.
        let capped = pick_streams(&codec_ladder_fixture(), 1080).unwrap();
        assert!(capped.iter().all(|s| s.height <= 1080));
        assert_eq!(capped.iter().filter(|s| s.kind == "dash_pair").count(), 8);
    }

    #[test]
    fn hdr_vp9_does_not_outrank_sdr() {
        // HDR VP9 profile 2 + SDR H.264 at 720p, HDR AV1 (BT.2020
        // colorInfo) + SDR VP9 at 1080p: SDR wins both heights, HDR
        // entries stay behind as last resorts.
        let resp = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 302, "mimeType": "video/webm; codecs=\"vp09.02.31.10\"", "url": "https://x/hdr720", "height": 720, "bitrate": 4000000, "qualityLabel": "720p HDR"},
            {"itag": 136, "mimeType": "video/mp4; codecs=\"avc1.4D401F\"", "url": "https://x/avc720", "height": 720, "bitrate": 2000000, "qualityLabel": "720p"},
            {"itag": 399, "mimeType": "video/mp4; codecs=\"av01.0.08M.10\"", "url": "https://x/hdr1080", "height": 1080, "bitrate": 3000000, "qualityLabel": "1080p HDR",
             "colorInfo": {"primaries": "COLOR_PRIMARIES_BT2020", "transferCharacteristics": "COLOR_TRANSFER_CHARACTERISTICS_SMPTEST2084"}},
            {"itag": 248, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://x/vp91080", "height": 1080, "bitrate": 3000000, "qualityLabel": "1080p"},
            {"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "url": "https://x/a140", "bitrate": 128000}
        ]}});
        let streams = pick_streams(&resp, 1080).unwrap();
        let urls: Vec<&str> = streams.iter().map(|s| s.url.as_str()).collect();
        assert_eq!(urls, vec!["https://x/vp91080", "https://x/hdr1080", "https://x/avc720", "https://x/hdr720"]);
    }

    #[test]
    fn extract_subtitles_makes_vtt_urls() {
        let resp = visionos_fixture();
        let subs = extract_subtitles(&resp);
        assert_eq!(subs.len(), 1);
        assert_eq!(subs[0].language_code, "en");
        assert_eq!(subs[0].name, "English");
        assert_eq!(subs[0].url, "https://www.youtube.com/api/timedtext?v=vid1&lang=en&fmt=vtt");
        assert!(subs[0].is_default);
    }

    #[test]
    fn extract_subtitles_keeps_asr_and_translations() {
        // ASR-only video (the common case): no manual track, one
        // auto-generated Hindi track, translation languages offered.
        let resp = json!({
            "captions": {"playerCaptionsTracklistRenderer": {
                "captionTracks": [
                    {"baseUrl": "https://www.youtube.com/api/timedtext?v=vid2&lang=hi&kind=asr",
                     "languageCode": "hi", "kind": "asr",
                     "name": {"runs": [{"text": "Hindi"}]}}
                ],
                "translationLanguages": [
                    {"languageCode": "hi", "languageName": {"runs": [{"text": "Hindi"}]}},
                    {"languageCode": "en", "languageName": {"runs": [{"text": "English"}]}},
                    {"languageCode": "bn", "languageName": {"simpleText": "Bengali"}}
                ]
            }}
        });
        let subs = extract_subtitles(&resp);
        assert_eq!(subs.len(), 3, "ASR + 2 translations, source language skipped");
        assert_eq!(subs[0].kind, "asr");
        assert!(subs[0].is_auto_generated);
        assert_eq!(subs[0].name, "Hindi (auto-generated)");
        assert!(subs[0].url.contains("kind=asr") && subs[0].url.ends_with("fmt=vtt"));
        assert_eq!(subs[1].kind, "asr-translated");
        assert_eq!(subs[1].language_code, "en");
        assert_eq!(subs[1].name, "English (auto-translated)");
        assert!(subs[1].url.contains("&tlang=en"));
        assert_eq!(subs[2].language_code, "bn");
        // Merge: VISIONOS manual-only + WEB ASR keeps both, manual first.
        let manual = extract_subtitles(&visionos_fixture());
        let merged = merge_subtitles(manual, subs);
        assert_eq!(merged[0].kind, "");
        assert_eq!(merged[1].kind, "asr");
        assert_eq!(merged.len(), 4);
    }

    #[test]
    fn split_cipher_reads_parts() {
        let (url, sig, sp) = split_cipher("s=ABCDEF&sp=sig&url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback%3Fitag%3D137%26n%3DXYZ").unwrap();
        assert_eq!(url, "https://rr1.googlevideo.com/videoplayback?itag=137&n=XYZ");
        assert_eq!(sig, "ABCDEF");
        assert_eq!(sp, "sig");
    }

    #[test]
    fn apply_challenge_replaces_n_and_adds_sig() {
        let out = apply_challenge("https://rr1.googlevideo.com/videoplayback?itag=137&n=old&expire=1", Some("SIG"), Some("NEWN"));
        assert!(out.contains("n=NEWN"));
        assert!(out.contains("sig=SIG"));
        assert!(out.contains("itag=137"));
        assert!(out.contains("expire=1"));
        assert!(!out.contains("n=old"));
    }

    #[test]
    fn player_details_reads_video_details() {
        let resp = visionos_fixture();
        let d = player_details(&resp, "vid1");
        assert_eq!(d.title, "Test Video");
        assert_eq!(d.channel_id, "UCtest");
        assert_eq!(d.channel_name, "Test Channel");
        assert_eq!(d.duration_secs, 213);
        assert_eq!(d.view_count, 1200);
        assert_eq!(d.category, "Music");
    }

    #[test]
    fn pick_preview_lowest_dash_without_audio() {
        let stream = |kind: &str, height: u32| StreamChoice {
            kind: kind.to_owned(),
            url: format!("https://x/{kind}{height}"),
            audio_url: if kind == "dash_pair" { Some("https://x/audio".to_owned()) } else { None },
            label: format!("{height}p"),
            height,
            mime: "video/mp4".to_owned(),
            expires_at: None,
            audio_track_id: None,
            audio_language: None,
            ..Default::default()
        };
        let streams = vec![stream("dash_pair", 360), stream("dash_pair", 144), stream("progressive", 360), stream("hls", 0)];
        let preview = pick_preview(&streams).unwrap();
        assert_eq!((preview.kind.as_str(), preview.height), ("dash_pair", 144));
        assert_eq!(preview.audio_url, None);
        // No dash pair: lowest progressive wins over HLS.
        let streams = vec![stream("progressive", 360), stream("progressive", 240), stream("hls", 0)];
        let preview = pick_preview(&streams).unwrap();
        assert_eq!((preview.kind.as_str(), preview.height), ("progressive", 240));
        // HLS only, and nothing at all.
        assert_eq!(pick_preview(&[stream("hls", 0)]).unwrap().kind, "hls");
        assert!(pick_preview(&[]).is_none());
        // Duplicate heights (codec ladder order VP9, H.264, AV1):
        // the preview takes H.264 at the lowest height, not the
        // last duplicate (AV1) a plain min-by-height would return.
        let codec_stream = |mime: &str| StreamChoice {
            kind: "dash_pair".to_owned(),
            url: format!("https://x/{mime}"),
            audio_url: Some("https://x/audio".to_owned()),
            label: "144p".to_owned(),
            height: 144,
            mime: mime.to_owned(),
            ..Default::default()
        };
        let streams = vec![
            codec_stream("video/webm; codecs=\"vp9\""),
            codec_stream("video/mp4; codecs=\"avc1.4D400C\""),
            codec_stream("video/mp4; codecs=\"av01.0.00M.08\""),
        ];
        let preview = pick_preview(&streams).unwrap();
        assert!(preview.mime.contains("avc1"));
        assert_eq!(preview.audio_url, None);
    }


    fn multi_audio_fixture() -> Value {
        // 24-language style video: original + AI dub + manual dub +
        // descriptive, each at itag 140; YouTube marks the Hindi dub
        // default (account locale), the original must still win.
        let audio = |id: &str, name: &str, is_default: bool, xtags: &str| {
            json!({"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"",
                   "url": format!("https://rr1.googlevideo.com/videoplayback?itag=140&expire=1999999999&track={id}"),
                   "bitrate": 128000, "xtags": xtags,
                   "audioTrack": {"id": id, "displayName": name, "audioIsDefault": is_default}})
        };
        json!({
            "playabilityStatus": {"status": "OK"},
            "storyboards": {"playerStoryboardSpecRenderer": {
                "spec": "https://i.ytimg.com/sb/vid1/storyboard3_L$L/$N.jpg?sqp=abc|48#27#100#10#10#0#default#sigh0|80#45#100#10#10#2000#M#sigh1|160#90#25#5#5#10000#M#sigh2",
                "recommendedLevel": 1
            }},
            "streamingData": {"adaptiveFormats": [
                {"itag": 137, "mimeType": "video/mp4; codecs=\"avc1.640028\"", "url": "https://rr1.googlevideo.com/videoplayback?itag=137&expire=1999999999", "height": 1080, "bitrate": 4000000, "qualityLabel": "1080p"},
                audio("hi.5", "Hindi", true, "acont=dubbed-auto:lang=hi"),
                audio("en-US.4", "English (US) original", false, "acont=original:lang=en"),
                audio("es.5", "Spanish", false, "acont=dubbed:lang=es"),
                audio("en-US.3", "English (US) descriptive", false, "acont=descriptive:lang=en")
            ]}
        })
    }

    #[test]
    fn audio_tracks_original_ai_dub_and_descriptive() {
        let tracks = extract_audio_tracks(&multi_audio_fixture());
        assert_eq!(tracks.len(), 4);
        // Original first even though the dub is audioIsDefault.
        assert_eq!(tracks[0].id, "en-US.4");
        assert!(tracks[0].is_original && !tracks[0].is_dubbed && !tracks[0].is_auto_dubbed);
        assert_eq!(tracks[0].language_code, "en-US");
        let hindi = tracks.iter().find(|t| t.id == "hi.5").unwrap();
        assert!(hindi.is_dubbed && hindi.is_auto_dubbed && hindi.is_default && !hindi.is_original);
        let spanish = tracks.iter().find(|t| t.id == "es.5").unwrap();
        assert!(spanish.is_dubbed && !spanish.is_auto_dubbed, "manual dub is not AI");
        let descriptive = tracks.iter().find(|t| t.id == "en-US.3").unwrap();
        assert!(descriptive.is_descriptive && !descriptive.is_dubbed);
        assert_eq!(default_audio_track(&tracks).unwrap().id, "en-US.4");
    }

    #[test]
    fn pick_streams_defaults_to_original_and_honours_choice() {
        let resp = multi_audio_fixture();
        let streams = pick_streams(&resp, 1080).unwrap();
        let dash = streams.iter().find(|s| s.kind == "dash_pair").unwrap();
        assert!(dash.audio_url.as_deref().unwrap().contains("track=en-US.4"), "original, not the default dub");
        assert_eq!(dash.audio_track_id.as_deref(), Some("en-US.4"));
        assert_eq!(dash.audio_language.as_deref(), Some("en-US"));

        let streams = pick_streams_with_audio(&resp, 1080, Some("hi.5")).unwrap();
        let dash = streams.iter().find(|s| s.kind == "dash_pair").unwrap();
        assert!(dash.audio_url.as_deref().unwrap().contains("track=hi.5"));
        assert_eq!(dash.audio_language.as_deref(), Some("hi"));

        // Unknown track id falls back to the original, never silent.
        let streams = pick_streams_with_audio(&resp, 1080, Some("xx.9")).unwrap();
        let dash = streams.iter().find(|s| s.kind == "dash_pair").unwrap();
        assert!(dash.audio_url.as_deref().unwrap().contains("track=en-US.4"));
    }

    #[test]
    fn single_track_video_gets_synthetic_original() {
        let tracks = extract_audio_tracks(&visionos_fixture());
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].id, "default");
        assert!(tracks[0].is_original && tracks[0].is_default);
        let streams = pick_streams(&visionos_fixture(), 1080).unwrap();
        let dash = streams.iter().find(|s| s.kind == "dash_pair").unwrap();
        assert_eq!(dash.audio_track_id, None);
    }

    #[test]
    fn xtags_base64_protobuf_form() {
        // acont=dubbed-auto as a base64 protobuf pair.
        use base64::Engine;
        let mut raw = vec![0x0a, 5];
        raw.extend_from_slice(b"acont");
        raw.extend_from_slice(&[0x12, 11]);
        raw.extend_from_slice(b"dubbed-auto");
        let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
        let f = json!({"xtags": encoded});
        assert_eq!(xtags_acont(&f).as_deref(), Some("dubbed-auto"));
    }

    #[test]
    fn storyboard_spec_parses_levels() {
        let sb = extract_storyboard(&multi_audio_fixture()).unwrap();
        assert_eq!(sb.recommended_level, Some(1));
        assert_eq!(sb.levels.len(), 3);
        let l2 = &sb.levels[2];
        assert_eq!((l2.width, l2.height, l2.frame_count, l2.columns, l2.rows), (160, 90, 25, 5, 5));
        assert_eq!(l2.interval_ms, 10000);
        assert_eq!(l2.frames_per_sheet, 25);
        assert_eq!(l2.sheet_count, 1);
        assert_eq!(l2.url_template, "https://i.ytimg.com/sb/vid1/storyboard3_L2/M$N.jpg?sqp=abc&sigh=sigh2");
        assert_eq!(sb.levels[0].sheet_count, 1);
        assert!(parse_storyboard_spec("not a spec", None).is_none());
        assert!(extract_storyboard(&json!({})).is_none());
    }

    #[test]
    fn stream_cache_expiry_and_invalidation() {
        let cache = StreamCache::new();
        let key = StreamCacheKey::new("https://www.youtube.com", "vid1", 1080, None, false);
        let info = |expires_at: Option<u64>| PlayerInfo {
            video_id: "vid1".into(),
            streams: vec![StreamChoice { kind: "dash_pair".into(), url: "https://x/v".into(), expires_at, ..Default::default() }],
            ..Default::default()
        };
        // URL expires in 120 s: margin cuts validity to +60 s.
        cache.put(key.clone(), info(Some(1120)), 1000);
        assert!(cache.get(&key, 1059).is_some());
        assert!(cache.get(&key, 1061).is_none(), "inside the expiry margin");
        // Far expiry: the 600 s TTL cap applies.
        cache.put(key.clone(), info(Some(999_999)), 1000);
        assert!(cache.get(&key, 1599).is_some());
        assert!(cache.get(&key, 1601).is_none());
        // Already inside the margin: never stored.
        cache.put(key.clone(), info(Some(1030)), 1000);
        assert!(cache.get(&key, 1001).is_none());
        // Invalidation by video (403 recovery).
        cache.put(key.clone(), info(Some(999_999)), 1000);
        cache.invalidate_video("vid1");
        assert!(cache.get(&key, 1001).is_none());
        // A different audio track is a different entry.
        let dub_key = StreamCacheKey::new("https://www.youtube.com", "vid1", 1080, Some("hi.5"), false);
        cache.put(key.clone(), info(Some(999_999)), 1000);
        assert!(cache.get(&dub_key, 1001).is_none());
        // Invalidation by dead URL (proxy saw the upstream 403): the
        // entry holding that URL goes, unrelated entries stay.
        let other_key = StreamCacheKey::new("https://www.youtube.com", "vid2", 1080, None, false);
        cache.put(other_key.clone(), PlayerInfo {
            video_id: "vid2".into(),
            streams: vec![StreamChoice { kind: "dash_pair".into(), url: "https://x/other".into(), audio_url: Some("https://x/a".into()), ..Default::default() }],
            ..Default::default()
        }, 1000);
        assert_eq!(cache.invalidate_url("https://x/v"), 1);
        assert!(cache.get(&key, 1001).is_none());
        assert!(cache.get(&other_key, 1001).is_some());
        assert_eq!(cache.invalidate_url("https://x/a"), 1, "audio URL match");
        assert_eq!(cache.invalidate_url(""), 0);
    }

    #[tokio::test]
    async fn solved_streams_returns_the_height_ladder_under_the_cap() {
        // Plain URLs (nothing to solve): every (height, codec)
        // at/under the cap becomes a dash_pair in ladder order,
        // sharing the one audio URL. VP9/AV1 used to be dropped
        // here exactly as in pick_streams.
        let resp = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 137, "mimeType": "video/mp4; codecs=\"avc1.640028\"", "url": "https://x/avc1080", "height": 1080, "bitrate": 4000000, "qualityLabel": "1080p"},
            {"itag": 248, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://x/vp91080", "height": 1080, "bitrate": 3000000, "qualityLabel": "1080p"},
            {"itag": 136, "mimeType": "video/mp4; codecs=\"avc1.4D401F\"", "url": "https://x/avc720", "height": 720, "bitrate": 2000000, "qualityLabel": "720p"},
            {"itag": 247, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://x/vp9720", "height": 720, "bitrate": 1500000, "qualityLabel": "720p"},
            {"itag": 398, "mimeType": "video/mp4; codecs=\"av01.0.05M.08\"", "url": "https://x/av1720", "height": 720, "bitrate": 1000000, "qualityLabel": "720p"},
            {"itag": 135, "mimeType": "video/mp4; codecs=\"avc1.4D401E\"", "url": "https://x/avc480", "height": 480, "bitrate": 1000000, "qualityLabel": "480p"},
            {"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "url": "https://x/a140", "bitrate": 128000}
        ]}});
        let solver = Solver::new(&std::env::temp_dir().join(format!("ytcore-solved-test-{}", std::process::id())));
        let streams = solved_streams(&resp, None, &solver, None, 720).await.unwrap();
        let urls: Vec<&str> = streams.iter().filter(|s| s.kind == "dash_pair").map(|s| s.url.as_str()).collect();
        assert_eq!(urls, vec!["https://x/vp9720", "https://x/avc720", "https://x/av1720", "https://x/avc480"]);
        assert!(streams.iter().all(|s| s.audio_url.as_deref() == Some("https://x/a140")));
    }

    #[tokio::test]
    async fn resolve_stream_uses_visionos_when_ok() {
        // Local InnerTube mock: VISIONOS player returns OK with the fixture.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let resp_body = visionos_fixture().to_string();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = vec![0u8; 65536];
                let _ = sock.read(&mut buf).await;
                let body = resp_body.clone();
                let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                let _ = sock.write_all(reply.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        let client = InnertubeClient::with_origin(http.clone(), &format!("http://{addr}"));
        let solver = Solver::new(&std::env::temp_dir().join(format!("ytcore-player-test-{}", std::process::id())));
        let info = resolve_stream(&client, &http, &solver, "vid1", None, DEFAULT_MAX_HEIGHT).await.unwrap();
        assert_eq!(info.playability_status, "OK");
        assert!(!info.streams.is_empty());
        assert_eq!(info.details.unwrap().title, "Test Video");
        assert_eq!(info.subtitles.len(), 1);
    }
    #[test]
    fn merge_vp9_keeps_h264_fallback_and_reuses_primary_audio() {
        let mk = |kind: &str, height: u32, mime: &str, url: &str, audio: Option<&str>| StreamChoice {
            kind: kind.to_owned(),
            height,
            mime: mime.to_owned(),
            url: url.to_owned(),
            audio_url: audio.map(str::to_owned),
            label: format!("{height}p"),
            ..Default::default()
        };
        let primary = vec![
            mk("dash_pair", 1080, "video/mp4; codecs=\"avc1.640028\"", "h264-1080", Some("aac-primary")),
            mk("dash_pair", 720, "video/mp4; codecs=\"avc1.4D401F\"", "h264-720", Some("aac-primary")),
            mk("hls", 0, "application/vnd.apple.mpegurl", "hls", None),
        ];
        let web = vec![
            mk("dash_pair", 1440, "video/webm; codecs=\"vp9\"", "vp9-1440", Some("web-audio")),
            mk("dash_pair", 1080, "video/webm; codecs=\"vp9\"", "vp9-1080", Some("web-audio")),
            mk("dash_pair", 720, "video/webm; codecs=\"vp9\"", "vp9-720", Some("web-audio")),
            mk("dash_pair", 720, "video/mp4; codecs=\"avc1.4D401F\"", "web-h264-720", Some("web-audio")),
            mk("dash_pair", 1080, "video/mp4; codecs=\"av01.0.08M.08\"", "av1-1080", Some("web-audio")),
        ];
        let merged = merge_vp9_streams(primary, web);
        let urls: Vec<&str> = merged.iter().map(|s| s.url.as_str()).collect();
        assert_eq!(urls, vec!["vp9-1440", "vp9-1080", "h264-1080", "av1-1080", "vp9-720", "h264-720", "hls"]);
        // Added VP9 entries carry the primary AAC audio, not WEB audio.
        assert_eq!(merged[1].audio_url.as_deref(), Some("aac-primary"));
        // No duplicate height+codec, WEB H.264 duplicate dropped.
        assert!(!urls.contains(&"web-h264-720"));
    }

}
