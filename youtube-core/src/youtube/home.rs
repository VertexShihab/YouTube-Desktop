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
    dedupe_page(&mut page);
    page
}

/// Drops duplicate videos within a page (by id, first one wins) and any
/// shelf that ends up empty.
fn dedupe_page(page: &mut HomePage) {
    let mut seen = std::collections::HashSet::new();
    for shelf in &mut page.shelves {
        shelf.videos.retain(|v| v.id.is_empty() || seen.insert(v.id.clone()));
    }
    page.shelves.retain(|s| !s.videos.is_empty() || !s.playlists.is_empty() || !s.channels.is_empty());
}

fn shelf_has_items(s: &Shelf) -> bool {
    !s.videos.is_empty() || !s.playlists.is_empty() || !s.channels.is_empty()
}

/// Marks a shelf `"shorts"` when its title says so or every video in it is a
/// short; otherwise it stays `"videos"`.
fn finish_shelf(mut s: Shelf) -> Shelf {
    if s.title.trim().eq_ignore_ascii_case("shorts") || (!s.videos.is_empty() && s.videos.iter().all(|v| v.is_short)) {
        s.kind = "shorts".to_owned();
    }
    s
}

fn parse_rich_grid(grid: &serde_json::Value, page: &mut HomePage, shelves: &mut Vec<Shelf>) {
    let items = grid.get("contents").and_then(serde_json::Value::as_array).cloned().unwrap_or_default();
    process_items(&items, page, shelves);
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

/// Walks grid/continuation items in feed order: loose videos collect into
/// their own untitled shelf in place (flushed when a section arrives and at
/// the end), sections and shelves keep their position.
fn process_items(items: &[serde_json::Value], page: &mut HomePage, shelves: &mut Vec<Shelf>) {
    fn flush(loose: &mut Vec<Video>, shelves: &mut Vec<Shelf>) {
        if !loose.is_empty() {
            shelves.push(Shelf { title: String::new(), videos: std::mem::take(loose), ..Default::default() });
        }
    }
    let mut loose: Vec<Video> = Vec::new();
    for item in items {
        // The feed token item, bare or wrapped one level deep
        // (richItemRenderer / richSectionRenderer content, or inside
        // an itemSectionRenderer) — all shapes seen from WEB.
        let token = [
            "/continuationItemRenderer/continuationEndpoint/continuationCommand/token",
            "/continuationItemRenderer/button/buttonRenderer/command/continuationCommand/token",
            "/richItemRenderer/content/continuationItemRenderer/continuationEndpoint/continuationCommand/token",
            "/richSectionRenderer/content/continuationItemRenderer/continuationEndpoint/continuationCommand/token",
        ]
        .iter()
        .find_map(|ptr| item.pointer(ptr))
        .or_else(|| {
            item.pointer("/itemSectionRenderer/contents")
                .and_then(serde_json::Value::as_array)
                .and_then(|contents| {
                    contents.iter().find_map(|c| {
                        c.pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token")
                    })
                })
        })
        .and_then(serde_json::Value::as_str);
        if let Some(cont) = token {
            if !cont.is_empty() {
                page.continuation = Some(cont.to_owned());
            }
            // An itemSection can carry videos beside its token;
            // only a token-only item is skipped whole.
            let section_has_more = item
                .pointer("/itemSectionRenderer/contents")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|c| c.iter().any(|x| x.get("continuationItemRenderer").is_none()));
            if !section_has_more {
                continue;
            }
        }
        if let Some(r) = item.get("richSectionRenderer") {
            flush(&mut loose, shelves);
            for s in parse_rich_section(r, page) {
                if shelf_has_items(&s) {
                    shelves.push(s);
                }
            }
            continue;
        }
        if let Some(r) = item.get("richShelfRenderer") {
            flush(&mut loose, shelves);
            if let Some(s) = parse_rich_shelf(r) {
                if shelf_has_items(&s) {
                    shelves.push(s);
                }
            }
            continue;
        }
        if let Some(reel) = item.get("reelShelfRenderer") {
            flush(&mut loose, shelves);
            if let Some(s) = parse_reel_shelf(reel) {
                if shelf_has_items(&s) {
                    shelves.push(s);
                }
            }
            continue;
        }
        if let Some(grid) = item.get("gridShelfViewModel") {
            flush(&mut loose, shelves);
            if let Some(s) = parse_grid_shelf(grid) {
                if shelf_has_items(&s) {
                    shelves.push(s);
                }
            }
            continue;
        }
        if item.get("itemSectionRenderer").is_some() {
            flush(&mut loose, shelves);
            if let Some(s) = parse_section(item) {
                if shelf_has_items(&s) {
                    shelves.push(s);
                }
            }
            continue;
        }
        if let Some(r) = item.get("richItemRenderer") {
            let content = &r["content"];
            // Shorts shelf inside a rich item?
            if let Some(reel) = content.get("reelShelfRenderer") {
                flush(&mut loose, shelves);
                if let Some(s) = parse_reel_shelf(reel) {
                    if shelf_has_items(&s) {
                        shelves.push(s);
                    }
                }
                continue;
            }
            if let Some(grid) = content.get("gridShelfViewModel") {
                flush(&mut loose, shelves);
                if let Some(s) = parse_grid_shelf(grid) {
                    if shelf_has_items(&s) {
                        shelves.push(s);
                    }
                }
                continue;
            }
            if let Some(v) = parse::parse_video_item(content) {
                loose.push(v);
            }
            continue;
        }
        // A bare video renderer (section-list style continuation items).
        if let Some(v) = parse::parse_video_item(item) {
            loose.push(v);
        }
    }
    flush(&mut loose, shelves);
}

/// A `reelShelfRenderer`: always a Shorts shelf.
fn parse_reel_shelf(reel: &serde_json::Value) -> Option<Shelf> {
    let videos: Vec<Video> = reel.get("items").and_then(serde_json::Value::as_array).map(|a| a.iter().filter_map(parse::parse_video_item).collect()).unwrap_or_default();
    Some(Shelf { title: parse::runs_text(&reel["title"]), videos, kind: "shorts".to_owned(), ..Default::default() })
}

/// A `gridShelfViewModel`: the newer Shorts shelf shape
/// (`contents[]` of `shortsLockupViewModel`). Kind is decided by the
/// items, so a non-Shorts grid shelf still renders as videos.
fn parse_grid_shelf(grid: &serde_json::Value) -> Option<Shelf> {
    let videos: Vec<Video> = grid
        .get("contents")
        .and_then(serde_json::Value::as_array)
        .map(|a| a.iter().filter_map(parse::parse_video_item).collect())
        .unwrap_or_default();
    let title = {
        let t = parse::runs_text(&grid["title"]);
        if t.is_empty() {
            parse::text_of(&grid["header"]["shelfHeaderViewModel"]["title"])
        } else {
            t
        }
    };
    Some(finish_shelf(Shelf { title, videos, ..Default::default() }))
}

fn parse_rich_section(r: &serde_json::Value, page: &mut HomePage) -> Vec<Shelf> {
    let Some(content) = r.get("content") else { return Vec::new() };
    if let Some(shelf) = content.get("richShelfRenderer") {
        return parse_rich_shelf(shelf).into_iter().collect();
    }
    if let Some(shelf) = content.get("shelfRenderer") {
        return parse_shelf_renderer(shelf).into_iter().collect();
    }
    if let Some(reel) = content.get("reelShelfRenderer") {
        return parse_reel_shelf(reel).into_iter().collect();
    }
    if let Some(grid) = content.get("gridShelfViewModel") {
        return parse_grid_shelf(grid).into_iter().collect();
    }
    if let Some(grid) = content.get("richGridRenderer") {
        let mut shelves = Vec::new();
        parse_rich_grid(grid, page, &mut shelves);
        return shelves;
    }
    Vec::new()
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
        } else if let Some(v) = parse::parse_video_item(c) {
            s.videos.push(v);
        }
    }
    Some(finish_shelf(s))
}

fn parse_shelf_renderer(shelf: &serde_json::Value) -> Option<Shelf> {
    let title = parse::runs_text(&shelf["title"]);
    let items = shelf.get("content").and_then(|c| c.get("verticalListRenderer")?.get("items").or_else(|| c.get("horizontalListRenderer")?.get("items")));
    let videos = items.and_then(serde_json::Value::as_array).map(|a| a.iter().filter_map(parse::parse_video_item).collect()).unwrap_or_default();
    Some(finish_shelf(Shelf { title, videos, ..Default::default() }))
}

fn parse_section(section: &serde_json::Value) -> Option<Shelf> {
    let isr = section.get("itemSectionRenderer")?;
    let title = parse::runs_text(&isr["header"]);
    let items = isr.get("contents").and_then(serde_json::Value::as_array).cloned().unwrap_or_default();
    let mut s = Shelf { title, ..Default::default() };
    for it in &items {
        if let Some(reel) = it.get("reelShelfRenderer") {
            if let Some(reel_shelf) = parse_reel_shelf(reel) {
                s.videos.extend(reel_shelf.videos);
            }
            continue;
        }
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
    Some(finish_shelf(s))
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

/// Parses a home continuation response into a [`HomePage`].
///
/// Infinite-scroll answers append items:
/// `onResponseReceivedActions[].appendContinuationItemsAction.continuationItems`
/// (or the same under `onResponseReceivedEndpoints`). Chip answers often
/// return a whole new rich grid (with header chips) or a
/// `reloadContinuationItemsCommand` instead; both shapes are parsed and
/// merged, duplicates dropped. Chips are empty for a plain append.
pub fn parse_home_continuation(resp: &serde_json::Value) -> HomePage {
    // Full-grid shape (chip click): shelves, chips and token from parse_home.
    let mut page = parse_home(resp);
    let mut extra: Vec<Shelf> = Vec::new();
    for key in ["onResponseReceivedActions", "onResponseReceivedEndpoints"] {
        for action in resp.get(key).and_then(serde_json::Value::as_array).into_iter().flatten() {
            for cmd in ["appendContinuationItemsAction", "reloadContinuationItemsCommand"] {
                if let Some(items) = action.pointer(&format!("/{cmd}/continuationItems")).and_then(serde_json::Value::as_array) {
                    process_items(items, &mut page, &mut extra);
                }
            }
        }
    }
    // Older continuationContents shapes.
    if let Some(cc) = resp.get("continuationContents") {
        if let Some(grid) = cc.get("richGridRenderer") {
            parse_rich_grid(grid, &mut page, &mut extra);
        }
        if let Some(items) = cc.pointer("/richGridContinuation/contents").and_then(serde_json::Value::as_array) {
            process_items(items, &mut page, &mut extra);
        }
        for list_key in ["sectionListRenderer", "sectionListContinuation"] {
            if let Some(sections) = cc.pointer(&format!("/{list_key}/contents")).and_then(serde_json::Value::as_array) {
                for section in sections {
                    if let Some(s) = parse_section(section) {
                        if shelf_has_items(&s) {
                            extra.push(s);
                        }
                    }
                }
            }
        }
    }
    page.shelves.extend(extra);
    dedupe_page(&mut page);
    page
}

/// The next page of the home feed by its continuation token (also used for
/// filter-chip tokens). Returns a full [`HomePage`]: shelves in feed order,
/// the next continuation token, and chips when the answer carried them.
pub async fn home_continue(client: &InnertubeClient, token: &str, session: Option<&Session>) -> Result<HomePage, YtError> {
    let mut resp = client.call(&WEB, "browse", json!({"continuation": token}), session).await?;
    strip_ads(&mut resp);
    Ok(parse_home_continuation(&resp))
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
        assert_eq!(page.shelves[0].kind, "videos");
        assert_eq!(page.shelves[2].kind, "shorts");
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

    fn rich_video(id: &str) -> serde_json::Value {
        json!({"richItemRenderer": {"content": {"videoRenderer": {"videoId": id, "title": {"simpleText": id}, "thumbnail": {"thumbnails": []}}}}})
    }

    #[test]
    fn loose_videos_keep_feed_order_around_shelves() {
        let resp = json!({"contents": {"richGridRenderer": {"contents": [
            rich_video("v1"),
            {"richSectionRenderer": {"content": {"richShelfRenderer": {"title": {"simpleText": "Trending"}, "contents": [rich_video("v2")]}}}},
            rich_video("v3"),
            rich_video("v3"),
            {"richItemRenderer": {"content": {"reelShelfRenderer": {"title": {"simpleText": "Shorts"}, "items": [
                {"reelItemRenderer": {"videoId": "sh1", "headline": {"simpleText": "S"}, "thumbnail": {"thumbnails": []}}}
            ]}}}},
            rich_video("v4")
        ]}}});
        let page = parse_home(&resp);
        let shape: Vec<(&str, &str, Vec<&str>)> = page
            .shelves
            .iter()
            .map(|s| (s.title.as_str(), s.kind.as_str(), s.videos.iter().map(|v| v.id.as_str()).collect()))
            .collect();
        assert_eq!(
            shape,
            vec![
                ("", "videos", vec!["v1"]),
                ("Trending", "videos", vec!["v2"]),
                ("", "videos", vec!["v3"]),
                ("Shorts", "shorts", vec!["sh1"]),
                ("", "videos", vec!["v4"]),
            ]
        );
    }

    #[test]
    fn grid_shelf_shorts_section_parses_with_thumbnails() {
        // Newer home Shorts shelf: richSection -> gridShelfViewModel ->
        // shortsLockupViewModel with prefixed entityId and the cover at
        // thumbnailViewModel.thumbnailViewModel.image.sources.
        let resp = json!({"contents": {"richGridRenderer": {"contents": [
            rich_video("v1"),
            {"richSectionRenderer": {"content": {"gridShelfViewModel": {"contents": [
                {"shortsLockupViewModel": {
                    "entityId": "shortsshelfitemRN3o6JFqKP0",
                    "overlayMetadata": {"primaryText": {"content": "Nine"}, "secondaryText": {"content": "2M views"}},
                    "thumbnailViewModel": {"thumbnailViewModel": {"image": {"sources": [
                        {"url": "https://i.ytimg.com/vi/RN3o6JFqKP0/oar2.jpg", "width": 405, "height": 720}
                    ]}}}
                }}
            ]}}}}
        ]}}});
        let page = parse_home(&resp);
        let shorts = page.shelves.iter().find(|s| s.kind == "shorts").expect("shorts shelf");
        assert_eq!(shorts.videos[0].id, "RN3o6JFqKP0");
        assert_eq!(shorts.videos[0].thumbnails[0].url, "https://i.ytimg.com/vi/RN3o6JFqKP0/oar2.jpg");
    }

    #[test]
    fn continuation_append_with_shorts_section_and_next_token() {
        let resp = json!({"onResponseReceivedActions": [{"appendContinuationItemsAction": {"continuationItems": [
            rich_video("n1"),
            rich_video("n1"),
            {"richSectionRenderer": {"content": {"richShelfRenderer": {"title": {"simpleText": "Shorts"}, "contents": [
                {"richItemRenderer": {"content": {"shortsLockupViewModel": {"entityId": "sh9", "overlayMetadata": {"primaryText": {"content": "Nine"}, "secondaryText": {"content": "2M views"}}, "thumbnail": {"thumbnailViewModel": {"image": {"sources": []}}}}}}}
            ]}}}},
            rich_video("n2"),
            {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "PAGE_3"}}}}
        ]}}]});
        let page = parse_home_continuation(&resp);
        assert!(page.chips.is_empty());
        assert_eq!(page.continuation.as_deref(), Some("PAGE_3"));
        let shape: Vec<(&str, &str, Vec<&str>)> = page
            .shelves
            .iter()
            .map(|s| (s.title.as_str(), s.kind.as_str(), s.videos.iter().map(|v| v.id.as_str()).collect()))
            .collect();
        assert_eq!(shape, vec![("", "videos", vec!["n1"]), ("Shorts", "shorts", vec!["sh9"]), ("", "videos", vec!["n2"])]);
        assert_eq!(page.shelves[1].videos[0].view_count, Some(2_000_000));
    }

    #[test]
    fn continuation_chip_full_grid_and_endpoints_shape() {
        // Chip answer: a whole rich grid with header chips.
        let chip = json!({"contents": {"twoColumnBrowseResultsRenderer": {"tabs": [{"tabRenderer": {"content": {"richGridRenderer": {
            "header": {"feedFilterChipBarRenderer": {"contents": [
                {"chipCloudChipRenderer": {"text": {"simpleText": "Music"}, "navigationEndpoint": {"continuationCommand": {"token": "CHIP_MUSIC"}}}}
            ]}},
            "contents": [rich_video("m1"), {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "MUSIC_2"}}}}]
        }}}}]}}});
        let page = parse_home_continuation(&chip);
        assert_eq!(page.chips.len(), 1);
        assert_eq!(page.shelves[0].videos[0].id, "m1");
        assert_eq!(page.continuation.as_deref(), Some("MUSIC_2"));
        // Same append under onResponseReceivedEndpoints.
        let endpoints = json!({"onResponseReceivedEndpoints": [{"appendContinuationItemsAction": {"continuationItems": [
            rich_video("e1"),
            {"continuationItemRenderer": {"button": {"buttonRenderer": {"command": {"continuationCommand": {"token": "E_2"}}}}}}
        ]}}]});
        let page = parse_home_continuation(&endpoints);
        assert_eq!(page.shelves[0].videos[0].id, "e1");
        assert_eq!(page.continuation.as_deref(), Some("E_2"));
    }
    #[test]
    fn continuation_token_wrapped_one_level_deep() {
        // WEB sometimes wraps the token item; missing it ends the
        // feed after one page even though YouTube offered more.
        for wrapped in [
            json!({"richItemRenderer": {"content": {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "W1"}}}}}}),
            json!({"richSectionRenderer": {"content": {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "W2"}}}}}}),
            json!({"itemSectionRenderer": {"contents": [{"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "W3"}}}}]}}),
        ] {
            let resp = json!({"onResponseReceivedActions": [{"appendContinuationItemsAction": {"continuationItems": [
                rich_video("n1"), wrapped
            ]}}]});
            let page = parse_home_continuation(&resp);
            assert_eq!(page.shelves[0].videos[0].id, "n1");
            assert!(page.continuation.is_some(), "wrapped token lost: {resp}");
        }
    }
}
