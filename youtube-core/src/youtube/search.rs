//! Search (`/youtubei/v1/search`) and search suggestions.
//!
//! Live probes (2026-12-25): WEB `/search` returns classic `videoRenderer` items
//! (plus `channelRenderer`, `playlistRenderer`, `shortsLockupViewModel`);
//! ANDROID 21.45.90 returns `compactVideoRenderer` items. Both are parsed.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::SearchPage;
use crate::youtube::parse;
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;

/// Parses a `/search` response from WEB or ANDROID.
pub fn parse_search(resp: &Value) -> SearchPage {
    let mut page = SearchPage::default();
    // WEB: contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents[].itemSectionRenderer.contents[]
    // ANDROID: contents.sectionListRenderer.contents[].itemSectionRenderer.contents[]
    let sections = resp
        .pointer("/contents/twoColumnSearchResultsRenderer/primaryContents/sectionListRenderer/contents")
        .or_else(|| resp.pointer("/contents/sectionListRenderer/contents"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for section in &sections {
        let items = section.get("itemSectionRenderer").and_then(|s| s.get("contents")).and_then(Value::as_array).cloned().unwrap_or_default();
        for it in &items {
            // Continuations: the last item is a continuationItemRenderer.
            if let Some(token) = it.pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token").and_then(Value::as_str) {
                if !token.is_empty() {
                    page.continuation = Some(token.to_owned());
                }
                continue;
            }
            if let Some(token) = it.pointer("/continuationItemRenderer/button/buttonRenderer/command/continuationCommand/token").and_then(Value::as_str) {
                if !token.is_empty() {
                    page.continuation = Some(token.to_owned());
                }
                continue;
            }
            // Shorts shelf: items are shorts.
            if let Some(reel) = it.get("reelShelfRenderer") {
                for ri in reel.get("items").and_then(Value::as_array).into_iter().flatten() {
                    if let Some(v) = parse::parse_video_item(ri) {
                        page.videos.push(v);
                    }
                }
                continue;
            }
            if let Some(v) = parse::parse_video_item(it) {
                page.videos.push(v);
                continue;
            }
            if let Some(p) = parse::parse_playlist_item(it) {
                page.playlists.push(p);
                continue;
            }
            if let Some(c) = parse::parse_channel_item(it) {
                page.channels.push(c);
            }
            // "did you mean" correction renderer.
            if let Some(r) = it.get("didYouMeanRenderer") {
                let t = parse::runs_text(&r["correctedQuery"]);
                if !t.is_empty() {
                    page.corrections.push(t);
                }
            }
            if let Some(r) = it.get("showingResultsForRenderer") {
                let t = parse::runs_text(&r["correctedQuery"]);
                if !t.is_empty() {
                    page.corrections.push(t);
                }
            }
        }
    }
    page
}

/// Runs a YouTube search. `continuation` loads the next page.
pub async fn search(client: &InnertubeClient, query: &str, continuation: Option<&str>, session: Option<&Session>) -> Result<SearchPage, YtError> {
    let mut body = if let Some(token) = continuation {
        json!({"continuation": token})
    } else {
        json!({"query": query})
    };
    body["context"] = json!({});
    let mut resp = client.call(&WEB, "search", body, session).await?;
    strip_ads(&mut resp);
    Ok(parse_search(&resp))
}

/// Parses a Google suggest response (`client=firefox` shape:
/// `["query",["suggestion 1","suggestion 2"]]`) or YouTube's `complete` shape.
pub fn parse_suggestions(resp: &Value, original_query: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    // client=firefox: [query, [s1, s2, ...]]
    if let Some(list) = resp.get(1).and_then(Value::as_array) {
        for item in list {
            if let Some(s) = item.as_str() {
                if !s.is_empty() && !out.contains(&s.to_owned()) {
                    out.push(s.to_owned());
                }
            }
        }
        return out;
    }
    // youtubei complete: suggestions[].data[]
    if let Some(list) = resp.pointer("/suggestions").and_then(Value::as_array) {
        for group in list {
            for item in group.get("data").and_then(Value::as_array).into_iter().flatten() {
                if let Some(s) = item.as_str() {
                    if !s.is_empty() && !out.contains(&s.to_owned()) {
                        out.push(s.to_owned());
                    }
                }
            }
        }
    }
    let _ = original_query;
    out
}

/// Search suggestions for what the user has typed so far. Never fails for a
/// network problem: an empty list is returned instead.
pub async fn suggestions(client: &InnertubeClient, query: &str) -> Result<Vec<String>, YtError> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(Vec::new());
    }
    let url = format!(
        "https://suggestqueries.google.com/complete/search?client=firefox&hl=en&ds=yt&q={}",
        url::form_urlencoded::byte_serialize(q.as_bytes()).collect::<String>()
    );
    match client.http().get(&url).header("User-Agent", crate::youtube::clients::WEB_UA).send().await {
        Ok(resp) if resp.status().is_success() => {
            let text = resp.text().await.unwrap_or_default();
            let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
            Ok(parse_suggestions(&v, q))
        }
        _ => Ok(Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_web_search_results() {
        let resp = json!({"contents": {"twoColumnSearchResultsRenderer": {"primaryContents": {"sectionListRenderer": {"contents": [
            {"itemSectionRenderer": {"contents": [
                {"videoRenderer": {"videoId": "v1", "title": {"runs": [{"text": "Song 1"}]}, "ownerText": {"runs": [{"text": "Ch1", "navigationEndpoint": {"browseEndpoint": {"browseId": "UC1"}}}]}, "lengthText": {"simpleText": "3:03"}, "viewCountText": {"simpleText": "1,000 views"}, "thumbnail": {"thumbnails": []}}},
                {"videoRenderer": {"videoId": "v2", "title": {"runs": [{"text": "Song 2"}]}, "thumbnail": {"thumbnails": []}}},
                {"channelRenderer": {"channelId": "UC9", "title": {"simpleText": "Chan"}, "thumbnail": {"thumbnails": []}}},
                {"playlistRenderer": {"playlistId": "PL9", "title": {"simpleText": "List"}, "videoCountText": {"simpleText": "5 videos"}, "thumbnail": {"thumbnails": []}}},
                {"reelShelfRenderer": {"title": {"simpleText": "Shorts"}, "items": [{"reelItemRenderer": {"videoId": "sh1", "headline": {"simpleText": "Short"}, "thumbnail": {"thumbnails": []}}}]}},
                {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "MORE"}}}}
            ]}},
            {"itemSectionRenderer": {"contents": [
                {"didYouMeanRenderer": {"correctedQuery": {"simpleText": "bangla songs"}}}
            ]}}
        ]}}}}});
        let page = parse_search(&resp);
        assert_eq!(page.videos.len(), 3);
        assert_eq!(page.videos[0].id, "v1");
        assert_eq!(page.videos[0].title, "Song 1");
        assert_eq!(page.videos[0].channel_id, "UC1");
        assert_eq!(page.videos[0].duration_secs, 183);
        assert_eq!(page.videos[1].id, "v2");
        assert!(page.videos[2].is_short);
        assert_eq!(page.videos[2].id, "sh1");
        assert_eq!(page.channels.len(), 1);
        assert_eq!(page.channels[0].id, "UC9");
        assert_eq!(page.playlists.len(), 1);
        assert_eq!(page.playlists[0].id, "PL9");
        assert_eq!(page.continuation.as_deref(), Some("MORE"));
        assert_eq!(page.corrections, vec!["bangla songs".to_string()]);
    }

    #[test]
    fn parses_android_compact_search() {
        let resp = json!({"contents": {"sectionListRenderer": {"contents": [{"itemSectionRenderer": {"contents": [
            {"compactVideoRenderer": {"videoId": "c1", "title": {"simpleText": "Compact"}, "shortBylineText": {"runs": [{"text": "Ch"}]}, "lengthText": {"simpleText": "4:05"}, "thumbnail": {"thumbnails": []}}},
            {"compactRadioRenderer": {}},
            {"compactVideoRenderer": {"videoId": "c2", "title": {"simpleText": "Compact 2"}, "thumbnail": {"thumbnails": []}}}
        ]}}]}}});
        let page = parse_search(&resp);
        assert_eq!(page.videos.len(), 2);
        assert_eq!(page.videos[0].id, "c1");
        assert_eq!(page.videos[0].channel_name, "Ch");
        assert_eq!(page.videos[0].duration_secs, 245);
    }

    #[test]
    fn empty_search_does_not_panic() {
        let page = parse_search(&json!({"contents": {}}));
        assert!(page.videos.is_empty() && page.channels.is_empty() && page.playlists.is_empty() && page.continuation.is_none());
        let page = parse_search(&json!({}));
        assert!(page.videos.is_empty());
    }

    #[test]
    fn parses_google_firefox_suggestions() {
        let resp = json!(["bang", ["bangla song", "bangla movie", "bangla song", ""]]);
        assert_eq!(parse_suggestions(&resp, "bang"), vec!["bangla song".to_string(), "bangla movie".to_string()]);
    }

    #[test]
    fn parses_youtube_complete_suggestions() {
        let resp = json!({"query": "bang", "suggestions": [{"tooltipType": "YT_SUGGESTION", "id": "videos", "data": ["bangla song", "bangla movie"]}]});
        assert_eq!(parse_suggestions(&resp, "bang"), vec!["bangla song".to_string(), "bangla movie".to_string()]);
    }

    #[test]
    fn empty_suggestions() {
        assert!(parse_suggestions(&json!([]), "x").is_empty());
        assert!(parse_suggestions(&json!({}), "x").is_empty());
    }
}
