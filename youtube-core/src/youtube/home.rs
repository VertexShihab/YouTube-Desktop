//! The home feed (`FEwhat_to_watch`) and its continuations.
//!
//! Live probes (2026-12-25): signed out, both the ANDROID and the WEB home feed
//! only return a search bar and a "Try searching to get started" nudge. Signed
//! in, WEB returns the rich grid with shelves. When the home feed has no items,
//! [`home`] falls back to the trending feed (`FEtrending`) so a signed-out user
//! still sees something.

use serde_json::json;

use crate::youtube::clients::{ANDROID, WEB};
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{Chip, HomePage, Shelf, Video};
use crate::youtube::parse;
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;

/// Parses a `browse` response of the home feed.
pub fn parse_home(resp: &serde_json::Value) -> HomePage {
    let mut page = HomePage::default();
    // Tabs (classic WEB): pick the first tab with a rich grid.
    let tabs = resp
        .pointer("/contents/twoColumnBrowseResultsRenderer/tabs")
        .or_else(|| resp.pointer("/contents/singleColumnBrowseResultsRenderer/tabs"))
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut grids: Vec<&serde_json::Value> = Vec::new();
    for t in &tabs {
        if let Some(grid) = t.pointer("/tabRenderer/content/richGridRenderer") {
            grids.push(grid);
            break;
        }
    }
    // Fallback: contents directly as a richGridRenderer.
    if grids.is_empty() {
        if let Some(grid) = resp.get("contents").and_then(|c| c.get("richGridRenderer")) {
            grids.push(grid);
        }
    }
    let mut shelves: Vec<Shelf> = Vec::new();
    for grid in grids {
        parse_rich_grid(grid, &mut page, &mut shelves);
    }
    if shelves.is_empty() {
        // sectionListRenderer shape (some clients).
        if let Some(list) = resp.pointer("/contents/sectionListRenderer/contents").and_then(serde_json::Value::as_array) {
            for section in list {
                if let Some(s) = parse_section(section) {
                    if !s.videos.is_empty() || !s.playlists.is_empty() || !s.channels.is_empty() {
                        shelves.push(s);
                    }
                }
            }
        }
    }
    page.shelves = shelves;
    page
}

fn parse_rich_grid(grid: &serde_json::Value, page: &mut HomePage, shelves: &mut Vec<Shelf>) {
    let items = grid.get("contents").and_then(serde_json::Value::as_array).cloned().unwrap_or_default();
    let mut loose: Vec<Video> = Vec::new();
    for item in &items {
        if let Some(cont) = item.pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token").and_then(serde_json::Value::as_str) {
            if !cont.is_empty() {
                page.continuation = Some(cont.to_owned());
            }
            continue;
        }
        if let Some(r) = item.get("richSectionRenderer") {
            if let Some(s) = parse_rich_section(r) {
                if !s.videos.is_empty() || !s.playlists.is_empty() || !s.channels.is_empty() {
                    shelves.push(s);
                }
            }
            continue;
        }
        if let Some(r) = item.get("richItemRenderer") {
            let content = &r["content"];
            // Shorts shelf inside a rich item?
            if let Some(reel) = content.get("reelShelfRenderer") {
                let videos: Vec<Video> = reel.get("items").and_then(serde_json::Value::as_array).map(|a| a.iter().filter_map(parse::parse_video_item).collect()).unwrap_or_default();
                if !videos.is_empty() {
                    shelves.push(Shelf { title: parse::runs_text(&reel["title"]), videos, ..Default::default() });
                }
                continue;
            }
            if let Some(v) = parse::parse_video_item(content) {
                loose.push(v);
            }
            continue;
        }
        if let Some(r) = item.get("richShelfRenderer") {
            if let Some(s) = parse_rich_shelf(r) {
                if !s.videos.is_empty() || !s.playlists.is_empty() || !s.channels.is_empty() {
                    shelves.push(s);
                }
            }
        }
    }
    if !loose.is_empty() {
        shelves.insert(0, Shelf { title: String::new(), videos: loose, ..Default::default() });
    }
    if let Some(chips) = grid.get("header").and_then(|h| h.get("feedFilterChipBarRenderer")).and_then(|c| c.get("contents")).and_then(serde_json::Value::as_array) {
        for c in chips {
            let cc = &c["chipCloudChipRenderer"];
            let label = parse::runs_text(&cc["text"]);
            if !label.is_empty() {
                page.chips.push(Chip { label, params: cc["navigationEndpoint"]["continuationCommand"]["token"].as_str().unwrap_or_default().to_owned() });
            }
        }
    }
}

fn parse_rich_section(r: &serde_json::Value) -> Option<Shelf> {
    let content = r.get("content")?;
    if let Some(shelf) = content.get("richShelfRenderer") {
        return parse_rich_shelf(shelf);
    }
    if let Some(shelf) = content.get("shelfRenderer") {
        return parse_shelf_renderer(shelf);
    }
    if let Some(grid) = content.get("richGridRenderer") {
        let mut page = HomePage::default();
        let mut shelves = Vec::new();
        parse_rich_grid(grid, &mut page, &mut shelves);
        return shelves.into_iter().next();
    }
    None
}

fn parse_rich_shelf(shelf: &serde_json::Value) -> Option<Shelf> {
    let title = parse::runs_text(&shelf["title"]);
    let mut s = Shelf { title, ..Default::default() };
    let contents = shelf.get("contents").and_then(serde_json::Value::as_array).cloned().unwrap_or_default();
    for c in &contents {
        if let Some(r) = c.get("richItemRenderer") {
            if let Some(v) = parse::parse_video_item(&r["content"]) {
                s.videos.push(v);
            }
        }
    }
    Some(s)
}

fn parse_shelf_renderer(shelf: &serde_json::Value) -> Option<Shelf> {
    let title = parse::runs_text(&shelf["title"]);
    let items = shelf.get("content").and_then(|c| c.get("verticalListRenderer")?.get("items").or_else(|| c.get("horizontalListRenderer")?.get("items")));
    let videos = items.and_then(serde_json::Value::as_array).map(|a| a.iter().filter_map(parse::parse_video_item).collect()).unwrap_or_default();
    Some(Shelf { title, videos, ..Default::default() })
}

fn parse_section(section: &serde_json::Value) -> Option<Shelf> {
    let isr = section.get("itemSectionRenderer")?;
    let title = parse::runs_text(&isr["header"]);
    let items = isr.get("contents").and_then(serde_json::Value::as_array).cloned().unwrap_or_default();
    let mut s = Shelf { title, ..Default::default() };
    for it in &items {
        if let Some(v) = parse::parse_video_item(it) {
            s.videos.push(v);
        }
        if let Some(p) = parse::parse_playlist_item(it) {
            s.playlists.push(p);
        }
        if let Some(c) = parse::parse_channel_item(it) {
            s.channels.push(c);
        }
    }
    Some(s)
}

/// The trending feed, used when the home feed is empty (signed out).
pub async fn trending(client: &InnertubeClient, session: Option<&Session>) -> Result<HomePage, YtError> {
    let mut resp = client.call(&WEB, "browse", json!({"browseId": "FEtrending"}), session).await?;
    strip_ads(&mut resp);
    Ok(parse_home(&resp))
}

/// The home feed: the signed-in feed for WEB when available, else trending.
pub async fn home(client: &InnertubeClient, session: Option<&Session>) -> Result<HomePage, YtError> {
    let mut resp = client.call(&WEB, "browse", json!({"browseId": "FEwhat_to_watch"}), session).await?;
    strip_ads(&mut resp);
    let page = parse_home(&resp);
    let has_items = page.shelves.iter().any(|s| !s.videos.is_empty() || !s.playlists.is_empty() || !s.channels.is_empty());
    if has_items {
        return Ok(page);
    }
    // Signed out: WEB (and ANDROID) show only a feed nudge. Trending is the feed then.
    match trending(client, session).await {
        Ok(trending) if trending.shelves.iter().any(|s| !s.videos.is_empty()) => Ok(trending),
        _ => Ok(page),
    }
}

/// The next page of the home feed by its continuation token.
pub async fn home_continue(client: &InnertubeClient, token: &str, session: Option<&Session>) -> Result<Shelf, YtError> {
    let mut resp = client.call(&WEB, "browse", json!({"continuation": token}), session).await?;
    strip_ads(&mut resp);
    let mut videos = Vec::new();
    collect_videos(&resp, &mut videos);
    Ok(Shelf { title: String::new(), videos, ..Default::default() })
}

/// Depth-first collection of every video renderer in a response, in order.
fn collect_videos(v: &serde_json::Value, out: &mut Vec<Video>) {
    match v {
        serde_json::Value::Object(map) => {
            for key in ["videoRenderer", "compactVideoRenderer", "lockupViewModel", "gridVideoRenderer"] {
                if let Some(child) = map.get(key) {
                    if let Some(video) = parse::parse_video_child(key, child) {
                        out.push(video);
                    }
                }
            }
            for (k, child) in map {
                if matches!(k.as_str(), "videoRenderer" | "compactVideoRenderer" | "lockupViewModel" | "gridVideoRenderer") {
                    continue;
                }
                collect_videos(child, out);
            }
        }
        serde_json::Value::Array(items) => items.iter().for_each(|x| collect_videos(x, out)),
        _ => {}
    }
}

/// Also used by the search fallback: parse an ANDROID browse response's
/// discovery areas when present.
pub async fn android_home_raw(client: &InnertubeClient) -> Result<serde_json::Value, YtError> {
    let mut resp = client.call(&ANDROID, "browse", json!({"browseId": "FEwhat_to_watch"}), None).await?;
    strip_ads(&mut resp);
    Ok(resp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_rich_grid_home_with_shelf_and_chips() {
        let resp = json!({
          "contents": {"twoColumnBrowseResultsRenderer": {"tabs": [{"tabRenderer": {"title": "Home", "content": {"richGridRenderer": {
            "header": {"feedFilterChipBarRenderer": {"contents": [
              {"chipCloudChipRenderer": {"text": {"simpleText": "All"}, "navigationEndpoint": {"continuationCommand": {"token": "CHIP_ALL"}}}},
              {"chipCloudChipRenderer": {"text": {"simpleText": "Music"}}}
            ]}},
            "contents": [
              {"richItemRenderer": {"content": {"videoRenderer": {"videoId": "v1", "title": {"runs": [{"text": "First"}]}, "ownerText": {"runs": [{"text": "Chan"}]}, "lengthText": {"simpleText": "3:00"}, "viewCountText": {"simpleText": "10 views"}, "thumbnail": {"thumbnails": [{"url": "https://i/1.jpg", "width": 1, "height": 1}]}}}}},
              {"richItemRenderer": {"content": {"videoRenderer": {"videoId": "v2", "title": {"runs": [{"text": "Second"}]}, "thumbnail": {"thumbnails": []}}}}},
              {"richSectionRenderer": {"content": {"richShelfRenderer": {"title": {"runs": [{"text": "Trending"}]}, "contents": [
                {"richItemRenderer": {"content": {"videoRenderer": {"videoId": "v3", "title": {"runs": [{"text": "Shelf video"}]}, "thumbnail": {"thumbnails": []}}}}}
              ]}}}},
              {"richItemRenderer": {"content": {"reelShelfRenderer": {"title": {"simpleText": "Shorts"}, "items": [
                {"reelItemRenderer": {"videoId": "sh1", "headline": {"simpleText": "Short 1"}, "thumbnail": {"thumbnails": []}, "lengthText": {"simpleText": "0:20"}}}
              ]}}}},
              {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "NEXT_PAGE"}}}}
            ]
          }}}}]}},
          "adPlacements": [{"adPlacementRenderer": {}}]
        });
        let page = parse_home(&resp);
        assert_eq!(page.chips.len(), 2);
        assert_eq!(page.chips[0].label, "All");
        assert_eq!(page.chips[1].label, "Music");
        assert_eq!(page.continuation.as_deref(), Some("NEXT_PAGE"));
        // First shelf: loose videos (v1, v2), then "Trending" (v3), then "Shorts" (sh1).
        let titles: Vec<&str> = page.shelves.iter().map(|s| s.title.as_str()).collect();
        assert_eq!(titles, vec!["", "Trending", "Shorts"]);
        assert_eq!(page.shelves[0].videos.len(), 2);
        assert_eq!(page.shelves[0].videos[0].id, "v1");
        assert_eq!(page.shelves[0].videos[0].title, "First");
        assert_eq!(page.shelves[0].videos[0].channel_name, "Chan");
        assert_eq!(page.shelves[0].videos[0].duration_secs, 180);
        assert_eq!(page.shelves[1].videos[0].id, "v3");
        assert_eq!(page.shelves[2].videos[0].id, "sh1");
        assert!(page.shelves[2].videos[0].is_short);
    }

    #[test]
    fn parses_section_list_home() {
        let resp = json!({"contents": {"sectionListRenderer": {"contents": [
            {"itemSectionRenderer": {"header": {"simpleText": "Recommended"}, "contents": [
                {"videoRenderer": {"videoId": "a", "title": {"simpleText": "A"}, "thumbnail": {"thumbnails": []}}},
                {"playlistRenderer": {"playlistId": "PL1", "title": {"simpleText": "P"}, "videoCountText": {"simpleText": "3 videos"}, "thumbnail": {"thumbnails": []}}}
            ]}}
        ]}}});
        let page = parse_home(&resp);
        assert_eq!(page.shelves.len(), 1);
        assert_eq!(page.shelves[0].title, "Recommended");
        assert_eq!(page.shelves[0].videos[0].id, "a");
        assert_eq!(page.shelves[0].playlists[0].id, "PL1");
    }

    #[test]
    fn parses_classic_two_column_with_chip_bar_and_ads() {
        let mut resp = json!({"contents": {"twoColumnBrowseResultsRenderer": {"tabs": [{"tabRenderer": {"title": "Home", "content": {"richGridRenderer": {"contents": [
            {"richItemRenderer": {"content": {"videoRenderer": {"videoId": "ok1", "title": {"simpleText": "Real"}, "thumbnail": {"thumbnails": []}}}}},
            {"richItemRenderer": {"content": {"adSlotRenderer": {"adLayoutMetadata": {}}}}},
            {"richSectionRenderer": {"content": {"richShelfRenderer": {"title": {"simpleText": "S"}, "contents": []}}}}
        ]}}}}]}}});
        strip_ads(&mut resp);
        let page = parse_home(&resp);
        let vids: Vec<&Video> = page.shelves.iter().flat_map(|s| s.videos.iter()).collect();
        assert_eq!(vids.len(), 1);
        assert_eq!(vids[0].id, "ok1");
    }

    #[test]
    fn element_renderer_home_is_empty_not_panicking() {
        let resp = json!({"contents": {"singleColumnBrowseResultsRenderer": {"tabs": [{"tabRenderer": {"content": {"sectionListRenderer": {"contents": [
            {"itemSectionRenderer": {"contents": [{"elementRenderer": {"newElement": {"type": {"model": {"youtubeModel": {"viewModel": {"searchBarEntryPointViewModel": {"placeholderText": "Search YouTube"}}}}}}}}]}},
            {"itemSectionRenderer": {"contents": [{"elementRenderer": {"newElement": {"type": {"componentType": {"model": {"feedNudgeModel": {"nudgeData": {"title": {"content": "Try searching to get started"}}}}}}}}}]}}
        ]}}}}]}}});
        let page = parse_home(&resp);
        assert!(page.shelves.is_empty());
        assert!(page.continuation.is_none());
    }

    #[test]
    fn collect_videos_finds_nested_renderers_in_order() {
        let resp = json!({"contents": {
            "first": {"videoRenderer": {"videoId": "a", "title": {"simpleText": "A"}}},
            "list": [{"compactVideoRenderer": {"videoId": "b"}}, {"lockupViewModel": {"contentId": "c", "contentType": "LOCKUP_CONTENT_TYPE_VIDEO", "metadata": {"lockupMetadataViewModel": {"title": {"content": "C"}}}}}]
        }});
        let mut out = Vec::new();
        collect_videos(&resp, &mut out);
        let ids: Vec<&str> = out.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "b", "c"]);
    }
}
