//! The watch page: metadata, related videos, comments entry, subtitles,
//! streams and SponsorBlock segments for one video.
//!
//! The `/next` call is made as `WEB` (the classic renderer shape: probe
//! 2026-12-25), with the session when signed in. Streams come from
//! [`crate::youtube::player::resolve_stream`]. Related videos are `compactVideoRenderer` or
//! the newer `lockupViewModel` items in `twoColumnWatchNextResults.secondaryResults`.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::{is_login_required, playability_reason, InnertubeClient};
use crate::youtube::jsc::Solver;
use crate::youtube::models::{Comment, Video, VideoDetails, WatchPage};
use crate::youtube::parse;
use crate::youtube::player::{resolve_stream_with_audio, DEFAULT_MAX_HEIGHT};
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;
use crate::youtube::sponsorblock;

/// Parses video details from a `/next` (watch) response.
pub fn parse_watch_details(resp: &Value, video_id: &str) -> VideoDetails {
    let mut details = VideoDetails { id: video_id.to_owned(), ..Default::default() };
    let contents = resp
        .pointer("/contents/twoColumnWatchNextResults/results/results/contents")
        .or_else(|| resp.pointer("/contents/singleColumnWatchNextResults/results/results/contents"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for item in &contents {
        if let Some(p) = item.get("videoPrimaryInfoRenderer") {
            details.title = parse::runs_text(&p["title"]);
            // Views: exact viewCount, else the compact
            // shortViewCount ("349M views") some shapes serve alone.
            let view = parse::runs_text(&p["viewCount"]["videoViewCountRenderer"]["viewCount"]);
            let view = if view.is_empty() {
                parse::runs_text(&p["viewCount"]["videoViewCountRenderer"]["shortViewCount"])
            } else {
                view
            };
            if let Some(n) = parse::parse_count(&view) {
                details.view_count = n;
            }
            // Date: dateText ("Premiered Sep 18, 2026"), else the
            // relative spelling.
            let date = parse::runs_text(&p["dateText"]);
            let date = if date.is_empty() { parse::runs_text(&p["relativeDateText"]) } else { date };
            if !date.is_empty() {
                details.published_time = date;
            }
            // Like count + toggle state live in videoActions, in one
            // of several renderer generations. Dislike counts are not
            // served by YouTube any more, so only the state is read.
            if let Some((count, liked, disliked)) = parse_like_state(p) {
                details.like_count = count;
                details.is_liked = liked;
                details.is_disliked = disliked;
            }
        }
        if let Some(s) = item.get("videoSecondaryInfoRenderer") {
            let owner = &s["owner"]["videoOwnerRenderer"];
            details.channel_id = owner
                .pointer("/title/runs/0/navigationEndpoint/browseEndpoint/browseId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned();
            details.channel_name = parse::runs_text(&owner["title"]);
            details.channel_thumbnails = parse::thumbnails_of(owner);
            details.subscriber_count = parse::runs_text(&owner["subscriberCountText"]);
            if details.subscriber_count.is_empty() {
                details.subscriber_count = parse::runs_text(&owner["subscriberCount"]);
            }
            let desc = parse::runs_text(&s["attributedDescription"]);
            details.description = if desc.is_empty() { parse::runs_text(&s["description"]) } else { desc };
            details.is_subscribed = parse_subscribed_state(s);
        }
    }
    details
}

/// Deep-searches `v` for the first object stored under any of `keys`.
fn find_key<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    match v {
        Value::Object(map) => {
            for key in keys {
                if let Some(child) = map.get(*key) {
                    return Some(child);
                }
            }
            map.values().find_map(|child| find_key(child, keys))
        }
        Value::Array(items) => items.iter().find_map(|child| find_key(child, keys)),
        _ => None,
    }
}

/// Every node stored under `key`, depth-first.
fn collect_key<'a>(v: &'a Value, key: &str, out: &mut Vec<&'a Value>) {
    match v {
        Value::Object(map) => {
            if let Some(child) = map.get(key) {
                out.push(child);
            }
            for child in map.values() {
                collect_key(child, key, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|x| collect_key(x, key, out)),
        _ => {}
    }
}

/// `isToggled` of a toggleButtonViewModel / toggleButtonRenderer node,
/// searching through the double-wrapped view-model layers.
fn toggle_state(v: &Value) -> bool {
    find_key(v, &["isToggled"]).and_then(Value::as_bool).unwrap_or(false)
}

/// Like count from a like-button node (never a whole segmented
/// node: its dislike branch must not be read). Shapes, in order:
/// numeric/string `likeCount`, the exact accessibility number
/// ("…along with 1,234,567 other people", in `accessibilityText`
/// or `accessibility.label`), `likeCountText`, then a compact
/// title/default/toggled text ("342K"). Exact beats compact.
fn like_count_of(v: &Value) -> Option<u64> {
    if let Some(n) = find_key(v, &["likeCount"]) {
        if let Some(n) = n.as_u64() {
            return Some(n);
        }
        if let Some(n) = n.as_str().and_then(parse::parse_count) {
            return Some(n);
        }
        let text = parse::runs_text(n);
        if let Some(n) = parse::parse_count(&text) {
            return Some(n);
        }
    }
    for key in ["accessibilityText", "accessibilityLabel", "label"] {
        if let Some(text) = find_key(v, &[key]).and_then(Value::as_str) {
            // Only trust an accessibility string that is about
            // liking; a bare label elsewhere could name anything.
            let lower = text.to_lowercase();
            if lower.contains("like") {
                if let Some(n) = parse::parse_count(text) {
                    return Some(n);
                }
            }
        }
    }
    for key in ["likeCountText", "title", "defaultText", "toggledText", "text"] {
        if let Some(node) = find_key(v, &[key]) {
            let text = node.as_str().map(str::to_owned).unwrap_or_else(|| parse::runs_text(node));
            // Count labels only ("342K", "1,086"): a title like
            // "Like" or a sentence must not yield a number.
            let t = text.trim();
            if t.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                if let Some(n) = parse::parse_count(t) {
                    return Some(n);
                }
            }
        }
    }
    None
}

/// `likeStatus: "LIKE" | "DISLIKE" | "INDIFFERENT"` (classic
/// likeButtonRenderer), when present.
fn like_status(v: &Value) -> Option<(bool, bool)> {
    match find_key(v, &["likeStatus"]).and_then(Value::as_str) {
        Some(s) if s.eq_ignore_ascii_case("LIKE") => Some((true, false)),
        Some(s) if s.eq_ignore_ascii_case("DISLIKE") => Some((false, true)),
        Some(_) => Some((false, false)),
        None => None,
    }
}

/// (like count, is liked, is disliked) from videoPrimaryInfoRenderer.
fn parse_like_state(primary: &Value) -> Option<(Option<u64>, bool, bool)> {
    let actions = primary.get("videoActions").unwrap_or(primary);
    // Current WEB: segmentedLikeDislikeButtonViewModel with separate
    // like/dislike toggle view models.
    if let Some(seg) = find_key(actions, &["segmentedLikeDislikeButtonViewModel"]) {
        let like = find_key(seg, &["likeButtonViewModel"]);
        let dislike = find_key(seg, &["dislikeButtonViewModel"]);
        return Some((
            like.and_then(like_count_of),
            like.map(toggle_state).unwrap_or(false),
            dislike.map(toggle_state).unwrap_or(false),
        ));
    }
    // Older segmented renderer: like/dislike branches each wrap a
    // toggleButtonRenderer. Scope every read to its own branch —
    // a whole-node search can land on the dislike side first.
    if let Some(seg) = find_key(actions, &["segmentedLikeDislikeButtonRenderer"]) {
        let like = find_key(seg, &["likeButton"]);
        let dislike = find_key(seg, &["dislikeButton"]);
        let (liked, disliked) = like_status(seg).unwrap_or((
            like.map(toggle_state).unwrap_or(false),
            dislike.map(toggle_state).unwrap_or(false),
        ));
        return Some((like.and_then(like_count_of), liked, disliked));
    }
    // Classic likeButtonRenderer: numeric count + liked flag /
    // likeStatus.
    if let Some(btn) = find_key(actions, &["likeButtonRenderer"]) {
        let (liked, disliked) = like_status(btn).unwrap_or((
            btn.get("isLiked")
                .or_else(|| btn.get("liked"))
                .and_then(Value::as_bool)
                .unwrap_or_else(|| toggle_state(btn)),
            btn.get("isDisliked").and_then(Value::as_bool).unwrap_or(false),
        ));
        return Some((like_count_of(btn), liked, disliked));
    }
    // Bare likeButtonViewModel / likeButton wrapper.
    if let Some(like) = find_key(actions, &["likeButtonViewModel", "likeButton"]) {
        let dislike = find_key(actions, &["dislikeButtonViewModel", "dislikeButton"]);
        return Some((
            like_count_of(like),
            toggle_state(like),
            dislike.map(toggle_state).unwrap_or(false),
        ));
    }
    // Bare toggleButtonViewModel(s): tell like from dislike by the
    // accessibility/title wording, never by position alone. A
    // toggle carrying likeCount/likeCountText is the like side.
    let mut toggles = Vec::new();
    collect_key(actions, "toggleButtonViewModel", &mut toggles);
    let mut found: Option<(Option<u64>, bool, bool)> = None;
    for t in toggles {
        let label = ["accessibilityText", "accessibilityLabel", "label", "title"]
            .iter()
            .filter_map(|k| find_key(t, &[k]).and_then(Value::as_str))
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        let has_count = find_key(t, &["likeCount", "likeCountText"]).is_some();
        if label.contains("dislike") {
            let entry = found.get_or_insert((None, false, false));
            entry.2 = toggle_state(t);
        } else if has_count || label.contains("like") {
            let entry = found.get_or_insert((None, false, false));
            entry.0 = like_count_of(t);
            entry.1 = toggle_state(t);
        }
    }
    found
}

/// Subscribed state from videoSecondaryInfoRenderer's subscribe button.
fn parse_subscribed_state(secondary: &Value) -> bool {
    if let Some(btn) = find_key(secondary, &["subscribeButtonRenderer"]) {
        if let Some(b) = btn.get("subscribed").and_then(Value::as_bool) {
            return b;
        }
    }
    if let Some(btn) = find_key(secondary, &["subscribeButtonViewModel"]) {
        for key in ["subscribed", "isSubscribed"] {
            if let Some(b) = find_key(btn, &[key]).and_then(Value::as_bool) {
                return b;
            }
        }
        // The view model names its state in the button title.
        if let Some(title) = find_key(btn, &["title"]).and_then(Value::as_str) {
            return title.eq_ignore_ascii_case("subscribed");
        }
    }
    false
}

/// Parses related videos from a `/next` response. The secondary
/// results subtree is walked deeply: current WEB answers wrap the
/// items in itemSectionRenderer / richItemRenderer layers and mix
/// lockupViewModel, compactVideoRenderer and reel shelves, which a
/// shallow results[] scan misses (empty Up next on the PC test).
pub fn parse_related(resp: &Value) -> Vec<Video> {
    parse_related_for(resp, "")
}

pub fn parse_related_for(resp: &Value, current_id: &str) -> Vec<Video> {
    let mut out: Vec<Video> = Vec::new();
    let secondary = resp
        .pointer("/contents/twoColumnWatchNextResults/secondaryResults")
        .or_else(|| resp.pointer("/contents/singleColumnWatchNextResults/secondaryResults"));
    if let Some(sec) = secondary {
        collect_related_deep(sec, current_id, &mut out);
    }
    if out.is_empty() {
        // Some responses put a `secondaryResults` item in the primary list.
        let primary = resp
            .pointer("/contents/twoColumnWatchNextResults/results/results/contents")
            .or_else(|| resp.pointer("/contents/singleColumnWatchNextResults/results/results/contents"))
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for item in &primary {
            if let Some(sec) = item.get("secondaryResults") {
                collect_related_deep(sec, current_id, &mut out);
            }
        }
    }
    out.truncate(40);
    out
}

fn collect_related_deep(v: &Value, current_id: &str, out: &mut Vec<Video>) {
    match v {
        Value::Object(map) => {
            for key in ["compactVideoRenderer", "videoRenderer", "lockupViewModel", "gridVideoRenderer"] {
                if let Some(child) = map.get(key) {
                    if let Some(video) = parse::parse_video_child(key, child) {
                        push_related(video, current_id, out);
                    }
                    return;
                }
            }
            if let Some(reel) = map.get("reelShelfRenderer") {
                for ri in reel.get("items").and_then(Value::as_array).into_iter().flatten() {
                    if let Some(video) = parse::parse_video_item(ri) {
                        push_related(video, current_id, out);
                    }
                }
                return;
            }
            if map.contains_key("reelItemRenderer") || map.contains_key("shortsLockupViewModel") {
                if let Some(video) = parse::parse_video_item(v) {
                    push_related(video, current_id, out);
                }
                return;
            }
            for child in map.values() {
                collect_related_deep(child, current_id, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|x| collect_related_deep(x, current_id, out)),
        _ => {}
    }
}

fn push_related(video: Video, current_id: &str, out: &mut Vec<Video>) {
    if video.id.is_empty() || video.id == current_id {
        return;
    }
    if !out.iter().any(|x: &Video| x.id == video.id) {
        out.push(video);
    }
}

/// Parses the comments continuation token from a watch response (engagement panel).
pub fn parse_comments_token(resp: &Value) -> Option<String> {
    crate::youtube::comments::comments_continuation(resp)
}

/// Loads the `/next` watch response as WEB, ad-stripped.
pub async fn fetch_next(client: &InnertubeClient, video_id: &str, session: Option<&Session>) -> Result<Value, YtError> {
    let mut resp = client.call(&WEB, "next", json!({"videoId": video_id}), session).await?;
    strip_ads(&mut resp);
    Ok(resp)
}

/// Everything the watch page needs.
///
/// `max_height` is the highest video quality to offer (see [`DEFAULT_MAX_HEIGHT`]).
/// When `sponsorblock` is true, SponsorBlock segments are fetched (errors ignored).
/// Options of [`watch_with_options`].
#[derive(Clone, Debug, Default)]
pub struct WatchOptions {
    /// Audio track to resolve streams for (`AudioTrack.id`);
    /// `None` = the original track.
    pub audio_track_id: Option<String>,
    /// Skip the stream cache (403 / expired-URL recovery).
    pub refresh_stream: bool,
}

pub async fn watch(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, max_height: u32, sponsorblock: bool) -> Result<WatchPage, YtError> {
    watch_with_options(client, http, solver, video_id, session, max_height, sponsorblock, &WatchOptions::default()).await
}

/// [`watch`] with an audio-track choice / cache refresh.
pub async fn watch_with_options(client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, session: Option<&Session>, max_height: u32, sponsorblock: bool, options: &WatchOptions) -> Result<WatchPage, YtError> {
    let height = if max_height == 0 { DEFAULT_MAX_HEIGHT } else { max_height };
    // Streams, the /next metadata and the SponsorBlock segments are
    // independent chains: run them at once. The comments first page
    // is NOT fetched here: nothing in the renderer reads
    // `watch.comments` (the comments panel loads its first page from
    // `commentsContinuation` itself, in parallel with playback, and
    // learns the sort continuations from that page), so chaining it
    // off /next only put a second sequential InnerTube round trip
    // between the click and the first frame.
    // A sign-in-required or unplayable stream answer is still the error reported.
    let (streams_res, next_res, sponsor_segments) = tokio::join!(
        resolve_stream_with_audio(client, http, solver, video_id, session, height, options.audio_track_id.as_deref(), options.refresh_stream),
        fetch_next(client, video_id, session),
        async {
            if sponsorblock {
                // SponsorBlock is a third-party extra: never let a
                // slow answer hold the first frame hostage.
                tokio::time::timeout(std::time::Duration::from_millis(1500), sponsorblock::segments(http, video_id))
                    .await
                    .ok()
                    .and_then(|r| r.ok())
                    .unwrap_or_default()
            } else {
                Vec::new()
            }
        }
    );
    let info = streams_res?;
    let next = next_res?;
    let comments: Option<crate::youtube::models::CommentsPage> = None;

    if is_login_required(&next) {
        return Err(YtError::SignInRequired(playability_reason(&next).unwrap_or_else(|| "Sign in required".into())));
    }

    let mut details = parse_watch_details(&next, video_id);
    // Fill missing fields from the player details.
    if let Some(pd) = info.details {
        if details.title.is_empty() {
            details.title = pd.title;
        }
        if details.description.is_empty() {
            details.description = pd.description;
        }
        if details.channel_id.is_empty() {
            details.channel_id = pd.channel_id;
        }
        if details.channel_name.is_empty() {
            details.channel_name = pd.channel_name;
        }
        if details.thumbnails.is_empty() {
            details.thumbnails = pd.thumbnails;
        }
        if details.duration_secs == 0 {
            details.duration_secs = pd.duration_secs;
        }
        if details.view_count == 0 {
            details.view_count = pd.view_count;
        }
        if details.published_time.is_empty() {
            details.published_time = pd.published_time;
        }
    }

    let mut related = parse_related_for(&next, video_id);
    if related.is_empty() {
        // Never a blank Up next column: fall back to the home feed,
        // but bounded — Up next must not delay the first frame.
        let home_res = tokio::time::timeout(
            std::time::Duration::from_millis(2500),
            crate::youtube::home::home(client, session),
        )
        .await;
        if let Ok(Ok(home)) = home_res {
            for shelf in home.shelves {
                for v in shelf.videos {
                    if !v.is_short {
                        push_related(v, video_id, &mut related);
                    }
                }
                if related.len() >= 20 {
                    break;
                }
            }
            related.truncate(20);
        }
    }
    let comments_continuation = parse_comments_token(&next);
    let comments_title = "Comments".to_owned();
    // Sort continuations stay None here: the comments panel learns
    // them from its own first page (see the join above).

    let mut streams = info.streams;
    // Keep only streams we can hand to the proxy; sort dash_pair by height, HLS last.
    streams.sort_by_key(|s| (s.kind == "hls", std::cmp::Reverse(s.height)));

    let markers = crate::youtube::markers::parse_markers(&next, &details.description, details.duration_secs as f64);
    let sort_token = |label: &str| {
        comments.as_ref().and_then(|page| {
            page.sort_options
                .iter()
                .find(|o| o.label.to_lowercase().contains(label))
                .map(|o| o.token.clone())
        })
    };
    let comments_continuation_top = sort_token("top");
    let comments_continuation_newest = sort_token("new");
    Ok(WatchPage {
        details,
        related,
        comments_continuation,
        comments_title,
        subtitles: info.subtitles,
        streams,
        sponsor_segments,
        audio_tracks: info.audio_tracks,
        storyboard: info.storyboard.clone(),
        chapters: markers.chapters,
        heatmap: markers.heatmap.clone(),
        most_replayed_peak_secs: markers.most_replayed_peak_secs,
        storyboard_spec: info.storyboard.clone(),
        most_replayed: markers.heatmap.clone(),
        comments_continuation_top,
        comments_continuation_newest,
        comments,
    })
}

/// A comment list placeholder for the watch page's comments panel, shaped so the
/// renderer can load the first page with `yt_comments(commentsContinuation)`.
pub fn empty_comments_page() -> crate::youtube::models::CommentsPage {
    crate::youtube::models::CommentsPage::default()
}

/// Extracts the first comment from a parsed page (test helper).
#[allow(dead_code)]
fn first_comment(page: &crate::youtube::models::CommentsPage) -> Option<&Comment> {
    page.comments.first()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn web_watch_fixture() -> Value {
        json!({
            "contents": {"twoColumnWatchNextResults": {
                "results": {"results": {"contents": [
                    {"videoPrimaryInfoRenderer": {
                        "title": {"runs": [{"text": "Rick Astley - Never Gonna Give You Up"}]},
                        "viewCount": {"videoViewCountRenderer": {"viewCount": {"simpleText": "1,849,770,595 views"}}},
                        "dateText": {"simpleText": "Oct 24, 2009"},
                        "videoActions": {"menuRenderer": {"topLevelButtons": [
                            {"segmentedLikeDislikeButtonViewModel": {
                                "likeButtonViewModel": {"likeButtonViewModel": {"toggleButtonViewModel": {"toggleButtonViewModel": {
                                    "defaultButtonViewModel": {"buttonViewModel": {"title": "17M", "accessibilityText": "like this video along with 17,123,456 other people"}},
                                    "isToggled": true
                                }}}},
                                "dislikeButtonViewModel": {"dislikeButtonViewModel": {"toggleButtonViewModel": {"toggleButtonViewModel": {
                                    "defaultButtonViewModel": {"buttonViewModel": {"title": "Dislike"}},
                                    "isToggled": false
                                }}}}
                            }}
                        ]}}
                    }},
                    {"videoSecondaryInfoRenderer": {
                        "owner": {"videoOwnerRenderer": {
                            "title": {"runs": [{"text": "Rick Astley", "navigationEndpoint": {"browseEndpoint": {"browseId": "UCuAXFkgsw1L7xaCfnd5JJOw"}}}]},
                            "subscriberCountText": {"simpleText": "4.57M subscribers"},
                            "thumbnail": {"thumbnails": [{"url": "https://yt3/avatar.jpg", "width": 88, "height": 88}]}
                        }},
                        "attributedDescription": {"content": "The official video for Rick Astley."},
                        "subscribeButton": {"subscribeButtonRenderer": {"subscribed": true}}
                    }},
                    {"itemSectionRenderer": {"contents": []}}
                ]}},
                "secondaryResults": {"secondaryResults": {"results": [
                    {"compactVideoRenderer": {"videoId": "rel1", "title": {"simpleText": "Related 1"}, "shortBylineText": {"runs": [{"text": "Ch1"}]}, "lengthText": {"simpleText": "1:22:05"}, "thumbnail": {"thumbnails": [{"url": "https://i/rel1.jpg", "width": 1, "height": 1}]}}},
                    {"compactVideoRenderer": {"videoId": "rel2", "title": {"simpleText": "Related 2"}, "thumbnail": {"thumbnails": []}}},
                    {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "RELATED_MORE"}}}}
                ]}}
            }},
            "engagementPanels": [
                {"engagementPanelSectionListRenderer": {"panelIdentifier": "engagement-panel-searchable-transcript"}},
                {"engagementPanelSectionListRenderer": {"panelIdentifier": "engagement-panel-comments-section", "content": {"sectionListRenderer": {"contents": [{"itemSectionRenderer": {"contents": [{"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "TOKEN123"}}}}]}}]}}}}
            ]
        })
    }

    #[test]
    fn parses_watch_details_from_web_shape() {
        let d = parse_watch_details(&web_watch_fixture(), "dQw4w9WgXcQ");
        assert_eq!(d.id, "dQw4w9WgXcQ");
        assert_eq!(d.title, "Rick Astley - Never Gonna Give You Up");
        assert_eq!(d.channel_id, "UCuAXFkgsw1L7xaCfnd5JJOw");
        assert_eq!(d.channel_name, "Rick Astley");
        assert_eq!(d.subscriber_count, "4.57M subscribers");
        assert_eq!(d.view_count, 1_849_770_595);
        assert_eq!(d.published_time, "Oct 24, 2009");
        assert_eq!(d.description, "The official video for Rick Astley.");
        assert_eq!(d.channel_thumbnails[0].url, "https://yt3/avatar.jpg");
        // Exact count from the accessibility text beats compact "17M".
        assert_eq!(d.like_count, Some(17_123_456));
        assert!(d.is_liked);
        assert!(!d.is_disliked);
        assert!(d.is_subscribed);
    }

    #[test]
    fn parses_like_state_older_shapes() {
        let wrap = |primary: Value| json!({"contents": {"twoColumnWatchNextResults": {"results": {"results": {"contents": [
            {"videoPrimaryInfoRenderer": primary}
        ]}}}}});
        // Numeric likeButtonRenderer.
        let d = parse_watch_details(&wrap(json!({"videoActions": {"menuRenderer": {"topLevelButtons": [
            {"likeButtonRenderer": {"likeCount": 342000, "isLiked": false, "isDisliked": true}}
        ]}}})), "x");
        assert_eq!(d.like_count, Some(342000));
        assert!(!d.is_liked);
        assert!(d.is_disliked);
        // Compact title only, no accessibility text.
        let d = parse_watch_details(&wrap(json!({"videoActions": {"menuRenderer": {"topLevelButtons": [
            {"segmentedLikeDislikeButtonViewModel": {
                "likeButtonViewModel": {"likeButtonViewModel": {"toggleButtonViewModel": {"toggleButtonViewModel": {
                    "defaultButtonViewModel": {"buttonViewModel": {"title": "1.2K"}},
                    "isToggled": false
                }}}},
                "dislikeButtonViewModel": {"dislikeButtonViewModel": {"toggleButtonViewModel": {"toggleButtonViewModel": {"isToggled": true}}}}
            }}
        ]}}})), "x");
        assert_eq!(d.like_count, Some(1200));
        assert!(d.is_disliked);
        // No actions at all: count stays unknown, never invented.
        let d = parse_watch_details(&wrap(json!({"title": {"runs": [{"text": "T"}]}})), "x");
        assert_eq!(d.like_count, None);
        assert!(!d.is_liked && !d.is_disliked && !d.is_subscribed);
    }

    #[test]
    fn parses_like_state_toggle_and_segmented_renderer_shapes() {
        let wrap = |primary: Value| json!({"contents": {"twoColumnWatchNextResults": {"results": {"results": {"contents": [
            {"videoPrimaryInfoRenderer": primary}
        ]}}}}});
        // Bare toggleButtonViewModels carrying likeCountText; the
        // dislike toggle is told apart by its accessibility text.
        let d = parse_watch_details(&wrap(json!({"videoActions": {"menuRenderer": {"topLevelButtons": [
            {"toggleButtonViewModel": {"toggleButtonViewModel": {
                "likeCountText": {"simpleText": "342K"}, "isToggled": true,
                "defaultButtonViewModel": {"buttonViewModel": {"title": "342K", "accessibilityText": "like this video"}}
            }}},
            {"toggleButtonViewModel": {"toggleButtonViewModel": {
                "isToggled": false,
                "defaultButtonViewModel": {"buttonViewModel": {"title": "Dislike", "accessibilityText": "dislike this video"}}
            }}}
        ]}}})), "x");
        assert_eq!(d.like_count, Some(342_000));
        assert!(d.is_liked && !d.is_disliked);
        // toggleButtonViewModel with numeric likeCount.
        let d = parse_watch_details(&wrap(json!({"videoActions": {"menuRenderer": {"topLevelButtons": [
            {"toggleButtonViewModel": {"toggleButtonViewModel": {"likeCount": 1086, "isToggled": false}}}
        ]}}})), "x");
        assert_eq!(d.like_count, Some(1086));
        // Segmented renderer: counts/state scoped per branch, exact
        // number from accessibility.label; dislike branch first in
        // the object must not leak into the like side.
        let d = parse_watch_details(&wrap(json!({"videoActions": {"menuRenderer": {"topLevelButtons": [
            {"segmentedLikeDislikeButtonRenderer": {
                "dislikeButton": {"toggleButtonRenderer": {
                    "isToggled": true,
                    "defaultText": {"simpleText": "Dislike"},
                    "accessibility": {"label": "dislike this video along with 999 other people"}
                }},
                "likeButton": {"toggleButtonRenderer": {
                    "isToggled": false,
                    "defaultText": {"simpleText": "342K"},
                    "accessibility": {"label": "like this video along with 342,123 other people"}
                }}
            }}
        ]}}})), "x");
        assert_eq!(d.like_count, Some(342_123));
        assert!(!d.is_liked && d.is_disliked);
        // likeStatus on the classic renderer.
        let d = parse_watch_details(&wrap(json!({"videoActions": {"menuRenderer": {"topLevelButtons": [
            {"likeButtonRenderer": {"likeCount": "12,345", "likeStatus": "LIKE"}}
        ]}}})), "x");
        assert_eq!(d.like_count, Some(12_345));
        assert!(d.is_liked && !d.is_disliked);
        // Meta fallbacks: shortViewCount + relativeDateText.
        let d = parse_watch_details(&wrap(json!({
            "viewCount": {"videoViewCountRenderer": {"shortViewCount": {"simpleText": "349M views"}}},
            "relativeDateText": {"simpleText": "2 days ago"}
        })), "x");
        assert_eq!(d.view_count, 349_000_000);
        assert_eq!(d.published_time, "2 days ago");
    }

    #[test]
    fn parses_related_videos_in_order() {
        let rel = parse_related(&web_watch_fixture());
        assert_eq!(rel.len(), 2);
        assert_eq!(rel[0].id, "rel1");
        assert_eq!(rel[0].title, "Related 1");
        assert_eq!(rel[0].duration_secs, 4925);
        assert_eq!(rel[1].id, "rel2");
    }

    #[test]
    fn parses_related_lockups() {
        let resp = json!({"contents": {"twoColumnWatchNextResults": {"secondaryResults": {"secondaryResults": {"results": [
            {"lockupViewModel": {"contentId": "lk1", "contentType": "LOCKUP_CONTENT_TYPE_VIDEO", "metadata": {"lockupMetadataViewModel": {"title": {"content": "Lockup Video"}, "metadata": {"contentMetadataViewModel": {"metadataRows": [{"metadataParts": [{"text": {"content": "Chan"}}]}, {"metadataParts": [{"text": {"content": "23M"}}, {"text": {"content": "3d ago"}}]}]}}}}}},
            {"lockupViewModel": {"contentId": "PL1", "contentType": "LOCKUP_CONTENT_TYPE_PLAYLIST", "metadata": {"lockupMetadataViewModel": {"title": {"content": "Playlist"}}}}}
        ]}}}}});
        let rel = parse_related(&resp);
        assert_eq!(rel.len(), 1);
        assert_eq!(rel[0].id, "lk1");
        assert_eq!(rel[0].title, "Lockup Video");
    }

    #[test]
    fn parses_related_wrapped_in_item_sections() {
        // Current WEB shape: results wrapped in itemSectionRenderer,
        // richItemRenderer around lockups, current video excluded.
        let resp = json!({"contents": {"twoColumnWatchNextResults": {"secondaryResults": {"secondaryResults": {"results": [
            {"itemSectionRenderer": {"contents": [
                {"richItemRenderer": {"content": {"lockupViewModel": {"contentId": "cur", "contentType": "LOCKUP_CONTENT_TYPE_VIDEO", "metadata": {"lockupMetadataViewModel": {"title": {"content": "Current"}}}}}}},
                {"richItemRenderer": {"content": {"lockupViewModel": {"contentId": "n1", "contentType": "LOCKUP_CONTENT_TYPE_VIDEO", "metadata": {"lockupMetadataViewModel": {"title": {"content": "Next 1"}}}}}}},
                {"compactVideoRenderer": {"videoId": "n2", "title": {"simpleText": "Next 2"}, "thumbnail": {"thumbnails": []}}}
            ]}},
            {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "MORE"}}}}
        ]}}}}});
        let rel = parse_related_for(&resp, "cur");
        let ids: Vec<&str> = rel.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(ids, vec!["n1", "n2"]);
    }

    #[test]
    fn parses_comments_token() {
        assert_eq!(parse_comments_token(&web_watch_fixture()).as_deref(), Some("TOKEN123"));
        assert_eq!(parse_comments_token(&json!({})), None);
    }

    #[test]
    fn android_element_shape_does_not_panic() {
        let resp = json!({"contents": {"singleColumnWatchNextResults": {"results": {"results": {"contents": [
            {"elementRenderer": {"newElement": {"type": {"componentType": {"model": {"videoMetadataModel": {"title": {"content": "New Shape Title"}}}}}}}}
        ]}}}}});
        let d = parse_watch_details(&resp, "x");
        assert_eq!(d.id, "x");
        assert!(d.title.is_empty());
        assert!(parse_related(&resp).is_empty());
    }

    #[tokio::test]
    async fn watch_returns_sign_in_required_when_player_refuses() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let body = r#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you're not a bot"}}"#;
        let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let mut buf = vec![0u8; 65536];
                let _ = sock.read(&mut buf).await;
                let _ = sock.write_all(reply.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        let client = InnertubeClient::with_origin(http.clone(), &format!("http://{addr}"));
        let solver = Solver::new(&std::env::temp_dir().join(format!("ytcore-watch-test-{}", std::process::id())));
        let err = watch(&client, &http, &solver, "abc", None, 1080, false).await.unwrap_err();
        assert!(matches!(err, YtError::SignInRequired(_)));
    }

    #[tokio::test]
    async fn watch_does_not_fetch_comments_on_the_critical_path() {
        // Mock InnerTube: /player answers OK with streams, /next
        // answers the watch fixture (which carries a comments
        // token). The watch payload must return after those two
        // calls — no chained comments fetch behind /next.
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let player_body = json!({
            "playabilityStatus": {"status": "OK"},
            "videoDetails": {"videoId": "vidwatch1", "title": "T", "author": "C", "channelId": "UCx", "lengthSeconds": "100", "viewCount": "5"},
            "captions": {"playerCaptionsTracklistRenderer": {"captionTracks": [
                {"baseUrl": "https://www.youtube.com/api/timedtext?v=vidwatch1&lang=en&kind=asr", "languageCode": "en", "kind": "asr", "name": {"runs": [{"text": "English (auto-generated)"}]}}
            ]}},
            "streamingData": {"adaptiveFormats": [
                {"itag": 136, "mimeType": "video/mp4; codecs=\"avc1.4D401F\"", "url": "https://x/v720", "height": 720, "bitrate": 2000000, "qualityLabel": "720p"},
                {"itag": 140, "mimeType": "audio/mp4; codecs=\"mp4a.40.2\"", "url": "https://x/a140", "bitrate": 128000}
            ]}
        })
        .to_string();
        let next_body = web_watch_fixture().to_string();
        let player_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let next_calls = std::sync::Arc::new(AtomicUsize::new(0));
        let (pc, nc) = (player_calls.clone(), next_calls.clone());
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let (pc, nc) = (pc.clone(), nc.clone());
                let (player_body, next_body) = (player_body.clone(), next_body.clone());
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 8192];
                    loop {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        let text = String::from_utf8_lossy(&buf).to_string();
                        if let Some(head_end) = text.find("\r\n\r\n") {
                            let cl = text[..head_end]
                                .lines()
                                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                                .unwrap_or(0);
                            if buf.len() >= head_end + 4 + cl {
                                break;
                            }
                        }
                    }
                    let req = String::from_utf8_lossy(&buf).to_string();
                    let body = if req.contains("/youtubei/v1/player") {
                        pc.fetch_add(1, Ordering::SeqCst);
                        player_body
                    } else {
                        nc.fetch_add(1, Ordering::SeqCst);
                        next_body
                    };
                    let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
                    let _ = sock.write_all(reply.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        let client = InnertubeClient::with_origin(http.clone(), &format!("http://{addr}"));
        let solver = Solver::new(&std::env::temp_dir().join(format!("ytcore-watch-test2-{}", std::process::id())));
        let started = std::time::Instant::now();
        let page = watch(&client, &http, &solver, "vidwatch1", None, 1080, false).await.unwrap();
        assert!(!page.streams.is_empty());
        assert!(page.comments.is_none(), "comments page is loaded by the panel, not watch");
        assert_eq!(page.comments_continuation.as_deref(), Some("TOKEN123"));
        assert_eq!(player_calls.load(Ordering::SeqCst), 2, "VISIONOS + parallel WEB VP9 player calls");
        assert_eq!(next_calls.load(Ordering::SeqCst), 1, "exactly one /next: no chained comments call");
        assert!(started.elapsed() < std::time::Duration::from_secs(4));
    }
}
