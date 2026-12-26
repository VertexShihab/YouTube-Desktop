//! The Shorts player feed: YouTube's reel sequence, not a home shelf.
//!
//! Shapes (probed by other InnerTube clients, 2026; re-verify on a
//! signed-in PC — this module is fixture-tested only):
//! - Seedless (sidebar Shorts): `POST reel/reel_item_watch` with the
//!   guide entry's `params: "CA8%3D"` and
//!   `inputType: "REEL_WATCH_INPUT_TYPE_SEEDLESS"`,
//!   `disablePlayerResponse: true`. The answer carries
//!   `replacementEndpoint.reelWatchEndpoint` (the first Short) and a
//!   `sequenceContinuation` for the rest. `FEshorts` browse is a 400.
//! - Seeded (a Short was clicked): the same endpoint with
//!   `playerRequest: { videoId }`; the answer's overlay describes
//!   that Short and its sequence continues after it.
//! - More: `POST reel/reel_watch_sequence` with
//!   `{ sequenceParams: <token> }`. Entries are
//!   `entries[].command.reelWatchEndpoint.videoId`; the next token is
//!   the top-level `continuationEndpoint.continuationCommand.token`.
//!   Only some entries carry
//!   `unserializedPrefetchData.playerResponse.videoDetails`, so most
//!   items arrive as a bare id and the renderer fills title/channel
//!   from the watch payload it already loads for playback.
//!
//! The overlay parse is deliberately tolerant (classic
//! `reelPlayerOverlayRenderer` and the newer view-model shapes):
//! every field it cannot find stays empty/`None`, never guessed.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{ShortItem, ShortsFeed};
use crate::youtube::parse;
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;

/// The Shorts guide entry's params, as served (URL-encoded form).
pub const SEEDLESS_PARAMS: &str = "CA8%3D";

pub fn seedless_body() -> Value {
    json!({
        "params": SEEDLESS_PARAMS,
        "inputType": "REEL_WATCH_INPUT_TYPE_SEEDLESS",
        "disablePlayerResponse": true,
    })
}

pub fn seed_body(video_id: &str) -> Value {
    json!({
        "playerRequest": { "videoId": video_id },
        "disablePlayerResponse": true,
    })
}

pub fn sequence_body(token: &str) -> Value {
    json!({ "sequenceParams": token })
}

fn blank_item(id: &str) -> ShortItem {
    ShortItem {
        id: id.to_owned(),
        thumbnails: parse::derived_thumbnails(id, true),
        ..Default::default()
    }
}

/// Every node under `v` stored under `key`, in document order.
fn collect_key<'a>(v: &'a Value, key: &str, out: &mut Vec<&'a Value>) {
    match v {
        Value::Object(map) => {
            for (k, child) in map {
                if k == key {
                    out.push(child);
                }
                collect_key(child, key, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|x| collect_key(x, key, out)),
        _ => {}
    }
}

fn first_key<'a>(v: &'a Value, key: &str) -> Option<&'a Value> {
    let mut out = Vec::new();
    collect_key(v, key, &mut out);
    out.into_iter().next()
}

/// All human text strings under `v` (runs / simpleText / content /
/// title), in document order. Used only inside small overlay
/// subtrees, never on a whole response.
fn texts(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::Object(map) => {
            for (k, child) in map {
                match k.as_str() {
                    "simpleText" | "content" => {
                        if let Some(s) = child.as_str() {
                            if !s.trim().is_empty() {
                                out.push(s.trim().to_owned());
                            }
                        }
                    }
                    "runs" => {
                        if let Some(runs) = child.as_array() {
                            let joined: String = runs
                                .iter()
                                .filter_map(|r| r.get("text").and_then(Value::as_str))
                                .collect();
                            if !joined.trim().is_empty() {
                                out.push(joined.trim().to_owned());
                            }
                        }
                    }
                    _ => texts(child, out),
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|x| texts(x, out)),
        _ => {}
    }
}

fn subtree_texts(v: &Value) -> Vec<String> {
    let mut out = Vec::new();
    texts(v, &mut out);
    out
}

/// "342K" / "1,086" / "1.2M" — a bare count label, nothing else.
fn is_count_label(s: &str) -> bool {
    let s = s.trim();
    if s.is_empty() || s.len() > 12 || !s.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        return false;
    }
    let (digits, suffix) = match s.chars().last() {
        Some(c @ ('K' | 'M' | 'B' | 'k' | 'm' | 'b')) => (&s[..s.len() - c.len_utf8()], true),
        _ => (s, false),
    };
    let _ = suffix;
    !digits.is_empty()
        && digits.chars().all(|c| c.is_ascii_digit() || c == ',' || c == '.')
        && digits.chars().any(|c| c.is_ascii_digit())
}

/// The count label inside a like/comment button subtree. The newer
/// view models put it in a button `title`; classic renderers in
/// `toggledText`/`defaultText`; accessibility labels carry the full
/// number ("…along with 342,000 other people") as a last resort.
fn count_in(subtree: &Value) -> String {
    for key in ["title", "toggledText", "defaultText", "text"] {
        let mut nodes = Vec::new();
        collect_key(subtree, key, &mut nodes);
        for node in nodes {
            let label = match node {
                Value::String(s) => s.trim().to_owned(),
                other => parse::runs_text(other),
            };
            if is_count_label(&label) {
                return label;
            }
        }
    }
    for label in subtree_texts(subtree) {
        if is_count_label(&label) {
            return label;
        }
    }
    // Accessibility phrasing with a grouped number.
    let mut labels = Vec::new();
    collect_key(subtree, "label", &mut labels);
    for node in labels {
        if let Some(s) = node.as_str() {
            for word in s.split(|c: char| !(c.is_ascii_digit() || c == ',' || c == '.')) {
                if word.contains(',') && is_count_label(word) {
                    return word.to_owned();
                }
            }
        }
    }
    String::new()
}

fn count_from_keys(resp: &Value, keys: &[&str]) -> String {
    for key in keys {
        let mut nodes = Vec::new();
        collect_key(resp, key, &mut nodes);
        for node in nodes {
            let count = count_in(node);
            if !count.is_empty() {
                return count;
            }
        }
    }
    String::new()
}

/// The sequence token a reel answer hands back, in whichever of the
/// served spots it put it.
pub fn sequence_token(resp: &Value) -> Option<String> {
    let clean = |s: &str| {
        let s = s.trim();
        if s.is_empty() { None } else { Some(s.to_owned()) }
    };
    if let Some(s) = resp.get("sequenceContinuation").and_then(Value::as_str) {
        return clean(s);
    }
    if let Some(sc) = resp.get("sequenceContinuation") {
        if let Some(t) = sc
            .pointer("/continuationEndpoint/continuationCommand/token")
            .or_else(|| sc.get("token"))
            .or_else(|| sc.get("sequenceParams"))
            .and_then(Value::as_str)
        {
            return clean(t);
        }
    }
    if let Some(t) = resp
        .pointer("/continuationEndpoint/continuationCommand/token")
        .and_then(Value::as_str)
    {
        return clean(t);
    }
    if let Some(t) = resp
        .pointer("/replacementEndpoint/reelWatchEndpoint/sequenceParams")
        .and_then(Value::as_str)
    {
        return clean(t);
    }
    None
}

/// Fills an item from a `videoDetails` block (prefetch / player).
fn apply_video_details(item: &mut ShortItem, details: &Value) {
    if item.title.is_empty() {
        item.title = details.get("title").and_then(Value::as_str).unwrap_or_default().to_owned();
    }
    if item.channel_name.is_empty() {
        item.channel_name = details.get("author").and_then(Value::as_str).unwrap_or_default().to_owned();
    }
    if item.channel_id.is_empty() {
        item.channel_id = details.get("channelId").and_then(Value::as_str).unwrap_or_default().to_owned();
    }
    if item.view_count.is_none() {
        item.view_count = details
            .get("viewCount")
            .and_then(|v| v.as_str().map(str::to_owned).or_else(|| v.as_u64().map(|n| n.to_string())))
            .and_then(|s| parse::parse_count(&s));
    }
    let thumbs = parse::thumbnails(&details["thumbnail"]);
    if !thumbs.is_empty() {
        item.thumbnails = thumbs;
    }
}

/// One sequence entry -> a Short item (bare id unless prefetch data
/// rode along). Ads / non-reel entries return `None`.
fn parse_sequence_entry(entry: &Value) -> Option<ShortItem> {
    let endpoint = entry
        .pointer("/command/reelWatchEndpoint")
        .or_else(|| entry.get("reelWatchEndpoint"))?;
    let id = endpoint.get("videoId").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let mut item = blank_item(id);
    let thumbs = parse::thumbnails(&endpoint["thumbnail"]);
    if !thumbs.is_empty() {
        item.thumbnails = thumbs;
    }
    if let Some(details) = entry.pointer("/unserializedPrefetchData/playerResponse/videoDetails") {
        apply_video_details(&mut item, details);
    }
    Some(item)
}

/// Parses a `reel/reel_watch_sequence` answer.
pub fn parse_sequence(resp: &Value) -> ShortsFeed {
    let mut items: Vec<ShortItem> = Vec::new();
    if let Some(entries) = resp.get("entries").and_then(Value::as_array) {
        for entry in entries {
            if let Some(item) = parse_sequence_entry(entry) {
                if !items.iter().any(|x| x.id == item.id) {
                    items.push(item);
                }
            }
        }
    }
    ShortsFeed { items, continuation: sequence_token(resp) }
}

/// Parses a `reel/reel_item_watch` answer into the Short it describes
/// (overlay: channel, handle, subscribe state, like/comment counts,
/// suggested-search chip, comments token). `fallback_id` is the
/// clicked Short when the answer does not name one.
pub fn parse_reel_item(resp: &Value, fallback_id: &str) -> ShortItem {
    let id = resp
        .pointer("/replacementEndpoint/reelWatchEndpoint/videoId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(fallback_id)
        .to_owned();
    let mut item = blank_item(&id);

    if let Some(details) = first_key(resp, "videoDetails") {
        apply_video_details(&mut item, details);
    }
    // Structured-description header carries the seed's title/views.
    if let Some(header) = first_key(resp, "videoDescriptionHeaderRenderer") {
        if item.title.is_empty() {
            item.title = parse::runs_text(&header["title"]);
        }
        if item.view_count.is_none() {
            item.view_count = parse::parse_count(&parse::runs_text(&header["views"]));
        }
    }

    // Channel header (classic + view-model spellings).
    for key in ["reelPlayerHeaderRenderer", "reelPlayerHeaderViewModel"] {
        if let Some(header) = first_key(resp, key) {
            if item.channel_name.is_empty() {
                item.channel_name = parse::runs_text(&header["channelTitle"]);
                if item.channel_name.is_empty() {
                    item.channel_name = parse::text_of(&header["channelTitle"]);
                }
            }
            if item.channel_id.is_empty() {
                item.channel_id = header
                    .pointer("/channelNavigationEndpoint/browseEndpoint/browseId")
                    .or_else(|| header.pointer("/navigationEndpoint/browseEndpoint/browseId"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
            }
            if item.channel_thumbnails.is_empty() {
                item.channel_thumbnails = parse::thumbnails(&header["channelThumbnail"]);
                if item.channel_thumbnails.is_empty() {
                    item.channel_thumbnails = parse::renderer_thumbnails(header);
                }
            }
            if item.channel_handle.is_empty() {
                item.channel_handle = subtree_texts(header)
                    .into_iter()
                    .find(|t| t.starts_with('@') && t.len() < 40)
                    .unwrap_or_default();
            }
            break;
        }
    }
    if item.channel_handle.is_empty() {
        // The handle also rides the subscribe sheet / byline in some
        // shapes; only trust a bare "@handle" text near a subscribe
        // button, not any @mention in a description.
        for key in ["subscribeButtonViewModel", "subscribeButtonRenderer"] {
            if let Some(node) = first_key(resp, key) {
                if let Some(handle) = subtree_texts(node).into_iter().find(|t| t.starts_with('@') && t.len() < 40) {
                    item.channel_handle = handle;
                    break;
                }
            }
        }
    }
    if item.channel_id.is_empty() {
        if let Some(node) = first_key(resp, "subscribeButtonViewModel") {
            item.channel_id = node.get("channelId").and_then(Value::as_str).unwrap_or_default().to_owned();
        }
    }

    // Subscribe state: only when the overlay actually says so.
    if let Some(node) = first_key(resp, "subscribeButtonRenderer") {
        if let Some(subscribed) = node.get("subscribed").and_then(Value::as_bool) {
            item.subscribed = Some(subscribed);
        }
        if item.channel_id.is_empty() {
            item.channel_id = node.get("channelId").and_then(Value::as_str).unwrap_or_default().to_owned();
        }
    }
    if item.subscribed.is_none() {
        if let Some(node) = first_key(resp, "subscribeButtonViewModel") {
            let state = node
                .get("subscribeState")
                .or_else(|| node.get("state"))
                .and_then(Value::as_str)
                .unwrap_or_default();
            item.subscribed = match state {
                s if s.contains("SUBSCRIBED") && !s.contains("UNSUBSCRIBED") => Some(true),
                s if s.contains("UNSUBSCRIBED") => Some(false),
                _ => None,
            };
        }
    }

    item.like_count = count_from_keys(
        resp,
        &["likeButtonViewModel", "likeButtonRenderer", "segmentedLikeDislikeButtonViewModel", "likeButton"],
    );
    item.comment_count = count_from_keys(
        resp,
        &["commentsEntryPointViewModel", "commentButtonRenderer", "commentButtonViewModel", "commentButton"],
    );

    // Suggested-search chip: a served search endpoint's query, or a
    // `Search "…"` label. Nothing served = empty (the renderer may
    // still offer its own title search, labelled as such there).
    if let Some(node) = first_key(resp, "searchEndpoint") {
        item.search_query = node.get("query").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
    }
    if item.search_query.is_empty() {
        if let Some(overlay) = first_key(resp, "reelPlayerOverlayRenderer") {
            for text in subtree_texts(overlay) {
                if let Some(rest) = text.strip_prefix("Search ") {
                    let q = rest.trim().trim_matches('"').trim();
                    if !q.is_empty() {
                        item.search_query = q.to_owned();
                        break;
                    }
                }
            }
        }
    }

    item.comments_continuation = crate::youtube::comments::comments_continuation(resp);
    item
}

async fn sequence_page(
    client: &InnertubeClient,
    session: Option<&Session>,
    token: &str,
) -> Result<ShortsFeed, YtError> {
    let mut resp = client.call(&WEB, "reel/reel_watch_sequence", sequence_body(token), session).await?;
    strip_ads(&mut resp);
    Ok(parse_sequence(&resp))
}

/// The Shorts feed. Exactly one of `seed_video_id` (a clicked Short
/// leads, its sequence follows) / `continuation` (the next sequence
/// batch) / neither (seedless, sidebar entry).
pub async fn shorts_feed(
    client: &InnertubeClient,
    session: Option<&Session>,
    seed_video_id: Option<&str>,
    continuation: Option<&str>,
) -> Result<ShortsFeed, YtError> {
    if let Some(token) = continuation.filter(|t| !t.trim().is_empty()) {
        return sequence_page(client, session, token).await;
    }
    let seed = seed_video_id.filter(|s| !s.trim().is_empty());
    let body = match seed {
        Some(id) => seed_body(id),
        None => seedless_body(),
    };
    let resp = match client.call(&WEB, "reel/reel_item_watch", body, session).await {
        Ok(mut resp) => {
            strip_ads(&mut resp);
            resp
        }
        Err(e) => {
            // A clicked Short must still open: the watch payload
            // fills everything the overlay would have, and the
            // renderer falls back to home Shorts for "next". A
            // seedless failure has nothing to show, so it errors.
            return match seed {
                Some(id) => Ok(ShortsFeed { items: vec![blank_item(id)], continuation: None }),
                None => Err(e),
            };
        }
    };
    let first = parse_reel_item(&resp, seed.unwrap_or_default());
    let mut items = Vec::new();
    if !first.id.is_empty() {
        items.push(first);
    }
    let mut next = sequence_token(&resp);
    if let Some(token) = next.clone() {
        // One sequence batch right away so scrolling never waits on
        // the first "next". A failed batch keeps the first Short and
        // hands the token back for a retry on scroll.
        if let Ok(page) = sequence_page(client, session, &token).await {
            for item in page.items {
                if !items.iter().any(|x| x.id == item.id) {
                    items.push(item);
                }
            }
            next = page.continuation;
        }
    }
    if items.is_empty() {
        return Err(YtError::Parse("Shorts feed returned no items".into()));
    }
    Ok(ShortsFeed { items, continuation: next })
}

/// Overlay detail for one Short (handle, counts, subscribe state,
/// search chip, comments token). Best-effort by design: callers
/// merge it over the watch payload and keep working when it errors.
pub async fn shorts_item(
    client: &InnertubeClient,
    session: Option<&Session>,
    video_id: &str,
) -> Result<ShortItem, YtError> {
    let mut resp = client.call(&WEB, "reel/reel_item_watch", seed_body(video_id), session).await?;
    strip_ads(&mut resp);
    Ok(parse_reel_item(&resp, video_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_bodies_match_the_reel_endpoints() {
        assert_eq!(
            seedless_body(),
            json!({"params": "CA8%3D", "inputType": "REEL_WATCH_INPUT_TYPE_SEEDLESS", "disablePlayerResponse": true})
        );
        assert_eq!(
            seed_body("abc123"),
            json!({"playerRequest": {"videoId": "abc123"}, "disablePlayerResponse": true})
        );
        assert_eq!(sequence_body("TOK"), json!({"sequenceParams": "TOK"}));
    }

    #[test]
    fn parses_sequence_entries_prefetch_and_next_token() {
        let resp = json!({
            "entries": [
                {"command": {"reelWatchEndpoint": {"videoId": "short000001", "params": "P1"}},
                 "unserializedPrefetchData": {"playerResponse": {"videoDetails": {
                     "title": "First", "author": "Chan", "channelId": "UC1",
                     "viewCount": "1200000",
                     "thumbnail": {"thumbnails": [{"url": "https://i/s1.jpg", "width": 405, "height": 720}]}
                 }}}},
                {"command": {"reelWatchEndpoint": {"videoId": "short000002"}}},
                {"command": {"reelWatchEndpoint": {"videoId": "short000001"}}},
                {"adPlacementRenderer": {}},
                {"command": {"watchEndpoint": {"videoId": "not-a-short"}}}
            ],
            "continuationEndpoint": {"continuationCommand": {"token": "NEXT_SEQ"}}
        });
        let feed = parse_sequence(&resp);
        assert_eq!(feed.items.len(), 2);
        assert_eq!(feed.items[0].title, "First");
        assert_eq!(feed.items[0].channel_name, "Chan");
        assert_eq!(feed.items[0].view_count, Some(1_200_000));
        assert_eq!(feed.items[0].thumbnails[0].url, "https://i/s1.jpg");
        // Bare entry: id + derived portrait cover only, nothing invented.
        assert_eq!(feed.items[1].id, "short000002");
        assert_eq!(feed.items[1].title, "");
        assert!(!feed.items[1].thumbnails.is_empty());
        assert_eq!(feed.continuation.as_deref(), Some("NEXT_SEQ"));
    }

    #[test]
    fn parses_seedless_replacement_and_sequence_continuation() {
        let resp = json!({
            "status": "REEL_ITEM_WATCH_STATUS_SUCCEEDED",
            "replacementEndpoint": {"reelWatchEndpoint": {"videoId": "seed1", "sequenceParams": "SEQ0"}},
            "sequenceContinuation": {"continuationEndpoint": {"continuationCommand": {"token": "SEQ1"}}},
            "engagementPanels": [{
                "engagementPanelSectionListRenderer": {
                    "panelIdentifier": "engagement-panel-comments-section",
                    "content": {"sectionListRenderer": {"contents": [
                        {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "CMT1"}}}}
                    ]}}
                }
            }]
        });
        let item = parse_reel_item(&resp, "");
        assert_eq!(item.id, "seed1");
        assert_eq!(item.comments_continuation.as_deref(), Some("CMT1"));
        // sequenceContinuation wins over the endpoint's sequenceParams.
        assert_eq!(sequence_token(&resp).as_deref(), Some("SEQ1"));
        assert_eq!(sequence_token(&json!({"sequenceContinuation": "RAW"})).as_deref(), Some("RAW"));
        assert_eq!(sequence_token(&json!({})), None);
    }

    #[test]
    fn parses_classic_overlay_counts_channel_and_search_chip() {
        let resp = json!({
            "overlay": {"reelPlayerOverlayRenderer": {
                "reelPlayerHeaderRenderer": {
                    "channelTitle": {"runs": [{"text": "Khaleesi Clips"}]},
                    "channelNavigationEndpoint": {"browseEndpoint": {"browseId": "UC9"}},
                    "channelThumbnail": {"thumbnails": [{"url": "https://i/ava.jpg", "width": 88, "height": 88}]},
                    "channelHandleText": {"simpleText": "@IndxKhaleesi"}
                },
                "likeButton": {"likeButtonRenderer": {
                    "likeCount": 342000,
                    "toggledText": {"simpleText": "342K"},
                    "accessibility": {"label": "like this video along with 342,000 other people"}
                }},
                "commentButton": {"commentButtonRenderer": {"text": {"simpleText": "1,086"}}},
                "metapanel": {"metapanelViewModel": {"metadataItems": [
                    {"text": {"content": "Search \"iron man 2 arc reactor scene\""}}
                ]}},
                "subscribeButton": {"subscribeButtonRenderer": {"channelId": "UC9", "subscribed": false}}
            }},
            "playerResponse": {"videoDetails": {"title": "Tony's greatest Creation", "author": "Khaleesi Clips", "channelId": "UC9", "viewCount": "9000000"}}
        });
        let item = parse_reel_item(&resp, "s9");
        assert_eq!(item.id, "s9");
        assert_eq!(item.title, "Tony's greatest Creation");
        assert_eq!(item.channel_id, "UC9");
        assert_eq!(item.channel_handle, "@IndxKhaleesi");
        assert_eq!(item.channel_thumbnails[0].url, "https://i/ava.jpg");
        assert_eq!(item.like_count, "342K");
        assert_eq!(item.comment_count, "1,086");
        assert_eq!(item.search_query, "iron man 2 arc reactor scene");
        assert_eq!(item.subscribed, Some(false));
        assert_eq!(item.view_count, Some(9_000_000));
    }

    #[test]
    fn parses_view_model_overlay_and_unknown_subscribe_state() {
        let resp = json!({
            "overlay": {"reelPlayerOverlayRenderer": {
                "buttonBar": {
                    "likeButtonViewModel": {"likeButtonViewModel": {"toggleButtonViewModel": {"toggleButtonViewModel": {
                        "defaultButtonViewModel": {"buttonViewModel": {"title": "12K"}}
                    }}}},
                    "commentsEntryPointViewModel": {"commentsEntryPointViewModel": {"commentCount": {"content": "345"}}}
                },
                "subscribeButtonViewModel": {"channelId": "UC2", "subscribeState": "SUBSCRIBED"}
            }}
        });
        let item = parse_reel_item(&resp, "s2");
        assert_eq!(item.like_count, "12K");
        assert_eq!(item.comment_count, "345");
        assert_eq!(item.channel_id, "UC2");
        assert_eq!(item.subscribed, Some(true));

        // No overlay at all: id only, subscribed unknown (not false).
        let bare = parse_reel_item(&json!({}), "s3");
        assert_eq!(bare.id, "s3");
        assert_eq!(bare.subscribed, None);
        assert_eq!(bare.like_count, "");
        assert_eq!(bare.search_query, "");
    }

    #[test]
    fn count_labels_are_strict() {
        assert!(is_count_label("342K"));
        assert!(is_count_label("1,086"));
        assert!(is_count_label("1.2M"));
        assert!(!is_count_label("Like"));
        assert!(!is_count_label("1,086 comments"));
        assert!(!is_count_label(""));
    }
}
