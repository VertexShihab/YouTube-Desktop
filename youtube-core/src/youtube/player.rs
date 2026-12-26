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

use serde_json::{json, Value};

use crate::youtube::clients::{Client, ANDROID, TVHTML5, VISIONOS, WEB};
use crate::youtube::error::YtError;
use crate::youtube::innertube::{is_login_required, playability_reason, InnertubeClient};
use crate::youtube::jsc::{Player, Script, Solver};
use crate::youtube::models::{StreamChoice, Subtitle, VideoDetails};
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
pub fn extract_subtitles(resp: &Value) -> Vec<Subtitle> {
    let tracks = resp
        .pointer("/captions/playerCaptionsTracklistRenderer/captionTracks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    tracks
        .iter()
        .filter_map(|t| {
            let url = t.get("baseUrl").and_then(Value::as_str)?;
            let sep = if url.contains('?') { '&' } else { '?' };
            Some(Subtitle {
                url: format!("{url}{sep}fmt=vtt"),
                language_code: t.get("languageCode").and_then(Value::as_str).unwrap_or("en").to_owned(),
                name: parse::runs_text(&t["name"]),
                is_default: t.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
            })
        })
        .collect()
}

/// Whether a format's mime type is H.264 video.
pub fn is_h264(f: &Value) -> bool {
    f.get("mimeType").and_then(Value::as_str).is_some_and(|m| m.starts_with("video/mp4") && m.contains("avc1"))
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

/// Picks the best H.264 video format at most `max_height` tall and the best AAC
/// audio format from a player response, as `dash_pair` choices (one per video
/// height available), plus an `hls` choice when `hlsManifestUrl` exists.
///
/// `Err(YtError::NoPlayableFormat)` when nothing playable was found.
pub fn pick_streams(resp: &Value, max_height: u32) -> Result<Vec<StreamChoice>, YtError> {
    let sd = &resp["streamingData"];
    let formats = sd["adaptiveFormats"].as_array().cloned().unwrap_or_default();
    let progressive = sd["formats"].as_array().cloned().unwrap_or_default();
    let expires_at = expires_at(resp);

    let mut out: Vec<StreamChoice> = Vec::new();

    // Audio: AAC-LC (140) first, then 139.
    let audio = formats
        .iter()
        .filter(|f| is_aac(f) && f.get("url").and_then(Value::as_str).is_some())
        .filter(|f| f.get("audioTrack").and_then(|t| t.get("audioIsDefault")).and_then(Value::as_bool).unwrap_or(true))
        .max_by_key(|f| {
            let itag = f["itag"].as_u64().unwrap_or(0);
            let preferred = if itag == 140 { 2 } else if itag == 139 { 1 } else { 0 };
            (preferred, f["bitrate"].as_u64().unwrap_or(0))
        });
    let audio_url = audio.and_then(|f| f["url"].as_str()).map(str::to_owned);

    // Adaptive H.264 video with direct URLs, one per height, best bitrate per height.
    let mut videos: Vec<&Value> = formats
        .iter()
        .filter(|f| is_h264(f) && f.get("url").and_then(Value::as_str).is_some())
        .filter(|f| {
            let h = f["height"].as_u64().unwrap_or(0) as u32;
            h > 0 && h <= max_height
        })
        .collect();
    videos.sort_by(|a, b| {
        let ha = a["height"].as_u64().unwrap_or(0);
        let hb = b["height"].as_u64().unwrap_or(0);
        hb.cmp(&ha).then_with(|| b["bitrate"].as_u64().unwrap_or(0).cmp(&a["bitrate"].as_u64().unwrap_or(0)))
    });
    let mut seen_heights: Vec<u32> = Vec::new();
    // Without an audio format the adaptive video would play silent: don't offer it
    // (the HLS choice below has video and audio together).
    if audio_url.is_some() {
        for f in videos {
            let h = f["height"].as_u64().unwrap_or(0) as u32;
            if seen_heights.contains(&h) {
                continue;
            }
            seen_heights.push(h);
            let url = f["url"].as_str().unwrap_or_default().to_owned();
            if url.is_empty() {
                continue;
            }
            out.push(StreamChoice {
                kind: "dash_pair".to_owned(),
                url,
                audio_url: audio_url.clone(),
                label: f["qualityLabel"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{h}p")),
                height: h,
                mime: f["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                expires_at,
            });
        }
    }
    // No adaptive H.264: fall back to progressive MP4 formats (video+audio together).
    if out.is_empty() {
        let mut prog: Vec<&Value> = progressive.iter().filter(|f| is_progressive_mp4(f) && f.get("url").and_then(Value::as_str).is_some()).collect();
        prog.sort_by(|a, b| b["height"].as_u64().unwrap_or(0).cmp(&a["height"].as_u64().unwrap_or(0)));
        if let Some(f) = prog.first() {
            let h = f["height"].as_u64().unwrap_or(0) as u32;
            out.push(StreamChoice {
                kind: "progressive".to_owned(),
                url: f["url"].as_str().unwrap_or_default().to_owned(),
                audio_url: None,
                label: f["qualityLabel"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{h}p")),
                height: h,
                mime: f["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                expires_at,
            });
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
        });
    }
    if out.is_empty() {
        return Err(YtError::NoPlayableFormat("no H.264 video or HLS in the player response".to_owned()));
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
        published_time: micro["publishDate"].as_str().unwrap_or_default().to_owned(),
        thumbnails: thumbs,
        duration_secs: vd["lengthSeconds"].as_str().and_then(|s| s.parse().ok()).unwrap_or(0),
        category: micro["category"].as_str().unwrap_or_default().to_owned(),
        keywords,
    }
}

/// Resolves playable streams for `video_id`, trying the clients in order
/// (VISIONOS → ANDROID → WEB → TVHTML5).
///
/// Returns `Err(YtError::SignInRequired)` when YouTube only offers the video after
/// sign-in, and `Err(YtError::NoPlayableFormat)` when no client produced a format.
pub async fn resolve_stream(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, max_height: u32) -> Result<PlayerInfo, YtError> {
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
    let mut vos_call = player_raw(client, &VISIONOS, video_id, None).await;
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
                match pick_streams(&resp, max_height) {
                    Ok(streams) => {
                        info.streams = streams;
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
                if let Ok(streams) = pick_streams(&resp, max_height) {
                    // Only progressive / HLS streams from ANDROID (its adaptive formats are SABR).
                    let usable: Vec<StreamChoice> = streams.into_iter().filter(|s| s.kind != "dash_pair").collect();
                    if !usable.is_empty() {
                        info.playability_status = status;
                        info.streams = usable;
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
            // Ask for the web script only if some format needs it.
            let needs_solver = needs_solve(&resp);
            let web_player: Option<Player> = if needs_solver { solver.player(http, Script::Web).await.ok() } else { None };
            if let Some(streams) = solved_streams(&resp, web_player.as_ref(), solver).await {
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
                        if let Some(streams) = solved_streams(&second, Some(&p), solver).await {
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
                if let Some(streams) = solved_streams(&resp, Some(&tv_player), solver).await {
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

/// Whether any playable format of a player response needs the EJS solver: it
/// has a `signatureCipher` (signature challenge) or an `n` parameter in its URL.
pub fn needs_solve(resp: &Value) -> bool {
    let sd = &resp["streamingData"];
    let formats = sd["adaptiveFormats"].as_array().into_iter().flatten().chain(sd["formats"].as_array().into_iter().flatten());
    for f in formats {
        if !(is_h264(f) || is_aac(f) || is_progressive_mp4(f)) {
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
async fn solved_streams(resp: &Value, player: Option<&Player>, solver: &Solver) -> Option<Vec<StreamChoice>> {
    let sd = &resp["streamingData"];
    let formats = sd["adaptiveFormats"].as_array().cloned().unwrap_or_default();
    let progressive = sd["formats"].as_array().cloned().unwrap_or_default();
    let expires_at = expires_at(resp);
    let mut out: Vec<StreamChoice> = Vec::new();

    // Adaptive H.264 + AAC, both with a url or a signatureCipher.
    let mut videos: Vec<&Value> = formats.iter().filter(|f| is_h264(f) && (f.get("url").is_some() || f.get("signatureCipher").is_some())).collect();
    videos.sort_by(|a, b| b["height"].as_u64().unwrap_or(0).cmp(&a["height"].as_u64().unwrap_or(0)));
    let audio = formats
        .iter()
        .filter(|f| is_aac(f) && (f.get("url").is_some() || f.get("signatureCipher").is_some()))
        .max_by_key(|f| {
            let itag = f["itag"].as_u64().unwrap_or(0);
            (if itag == 140 { 2 } else if itag == 139 { 1 } else { 0 }, f["bitrate"].as_u64().unwrap_or(0))
        });
    if let (Some(v), Some(a)) = (videos.first(), audio) {
        if let (Some(vu), Some(au)) = (solve_format_url(v, player, solver).await, solve_format_url(a, player, solver).await) {
            let h = v["height"].as_u64().unwrap_or(0) as u32;
            out.push(StreamChoice {
                kind: "dash_pair".to_owned(),
                url: vu,
                audio_url: Some(au),
                label: v["qualityLabel"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{h}p")),
                height: h,
                mime: v["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                expires_at,
            });
        }
    }
    if out.is_empty() {
        if let Some(f) = progressive.iter().find(|f| is_progressive_mp4(f) && (f.get("url").is_some() || f.get("signatureCipher").is_some())) {
            if let Some(u) = solve_format_url(f, player, solver).await {
                let h = f["height"].as_u64().unwrap_or(0) as u32;
                out.push(StreamChoice {
                    kind: "progressive".to_owned(),
                    url: u,
                    audio_url: None,
                    label: f["qualityLabel"].as_str().map(str::to_owned).unwrap_or_else(|| format!("{h}p")),
                    height: h,
                    mime: f["mimeType"].as_str().unwrap_or("video/mp4").to_owned(),
                    expires_at,
                });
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
                    {"itag": 137, "mimeType": "video/mp4; codecs=\"avc1.640028\"", "url": "https://rr1---sn-x.googlevideo.com/videoplayback?itag=137&expire=1999999999", "height": 1080, "bitrate": 4000000, "qualityLabel": "1080p", "contentLength": "800"},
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
        let only_vp9 = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 248, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://x/v?n=ABC"}
        ]}});
        assert!(!needs_solve(&only_vp9));
    }

    #[test]
    fn pick_streams_visionos_dash_pair_and_hls() {
        let resp = visionos_fixture();
        let streams = pick_streams(&resp, 1080).unwrap();
        let dash: Vec<&StreamChoice> = streams.iter().filter(|s| s.kind == "dash_pair").collect();
        assert_eq!(dash.len(), 2);
        assert_eq!((dash[0].height, dash[0].label.as_str()), (1080, "1080p"));
        assert!(dash[0].url.contains("itag=137"));
        assert!(dash[0].audio_url.as_deref().unwrap().contains("itag=140"));
        assert_eq!(dash[1].height, 720);
        // HLS choice present.
        let hls = streams.iter().find(|s| s.kind == "hls").unwrap();
        assert!(hls.url.contains("hls_variant"));
        assert_eq!(dash[0].expires_at, Some(1999999999));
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
        let resp = json!({"streamingData": {"adaptiveFormats": [
            {"itag": 248, "mimeType": "video/webm; codecs=\"vp9\"", "url": "https://x/vp9", "height": 1080}
        ]}});
        let err = pick_streams(&resp, 1080).unwrap_err();
        assert!(matches!(err, YtError::NoPlayableFormat(_)));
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
}
