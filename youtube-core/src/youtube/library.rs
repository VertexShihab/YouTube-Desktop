//! The library: history, playlists, liked videos, watch later, your videos,
//! and playlist items. Signed in only (the account's library).

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{HistoryGroup, LibraryPage, LibrarySectionPage, Playlist, PlaylistPage, Video};
use crate::youtube::parse;
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;

/// The signed-in library. Each area is a browse id:
/// - history: `FEhistory`
/// - playlists: `FEplaylist_aggregation` (all playlists, including WL/LL)
/// - liked: playlist `LL`
/// - watch later: playlist `WL`
/// - your videos: `FEmy_videos`
pub async fn library(client: &InnertubeClient, session: Option<&Session>) -> Result<LibraryPage, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let mut page = LibraryPage::default();

    // The five areas are independent browse calls: ask for them at once
    // instead of paying five latencies in a row. Each section stays
    // tolerant exactly as before — a failing area comes back empty and
    // never fails the page — and results land in the same fields in the
    // same order, whatever order the answers arrive in.
    let (history, liked, watch_later, playlists, your_videos) = tokio::join!(
        client.call(&WEB, "browse", json!({"browseId": "FEhistory"}), Some(session)),
        client.call(&WEB, "browse", json!({"browseId": "VLLL"}), Some(session)),
        client.call(&WEB, "browse", json!({"browseId": "VLWL"}), Some(session)),
        client.call(&WEB, "browse", json!({"browseId": "FEplaylist_aggregation"}), Some(session)),
        client.call(&WEB, "browse", json!({"browseId": "FEmy_videos"}), Some(session)),
    );
    if let Ok(mut resp) = history {
        strip_ads(&mut resp);
        page.history = videos_in(&resp);
    }
    if let Ok(mut resp) = liked {
        strip_ads(&mut resp);
        page.liked = videos_in(&resp);
    }
    if let Ok(mut resp) = watch_later {
        strip_ads(&mut resp);
        page.watch_later = videos_in(&resp);
    }
    if let Ok(mut resp) = playlists {
        strip_ads(&mut resp);
        page.playlists = playlists_in(&resp);
        page.continuation = parse::first_string(&resp["contents"], "token");
    }
    if let Ok(mut resp) = your_videos {
        strip_ads(&mut resp);
        page.your_videos = videos_in(&resp);
    }
    Ok(page)
}

/// The account's watch history (`FEhistory` only), newest first, each video
/// once. Resume progress rides along on each video (see
/// [`parse::resume_progress`]), which is what Continue Watching renders.
pub async fn history(client: &InnertubeClient, session: Option<&Session>) -> Result<Vec<Video>, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let mut resp = client.call(&WEB, "browse", json!({"browseId": "FEhistory"}), Some(session)).await?;
    strip_ads(&mut resp);
    Ok(videos_in(&resp))
}

/// The browse id behind each library section key the renderer uses.
/// `None` for anything else — the section name is an allowlist, never
/// passed through as a browse id of the caller's choosing.
pub fn section_browse_id(section: &str) -> Option<&'static str> {
    match section {
        "history" => Some("FEhistory"),
        "playlists" => Some("FEplaylist_aggregation"),
        "liked" => Some("VLLL"),
        "watchLater" => Some("VLWL"),
        "yourVideos" => Some("FEmy_videos"),
        _ => None,
    }
}

/// The continuation token of a browse response: the
/// `continuationItemRenderer`'s command token, wherever it sits
/// (first page under `contents`, later pages under
/// `onResponseReceivedActions`). Deliberately not "the first token
/// string anywhere" — chips and menus carry tokens of their own.
pub fn continuation_token(resp: &Value) -> Option<String> {
    fn walk(v: &Value) -> Option<String> {
        match v {
            Value::Object(map) => {
                if let Some(item) = map.get("continuationItemRenderer") {
                    let token = item
                        .pointer("/continuationEndpoint/continuationCommand/token")
                        .or_else(|| item.pointer("/button/buttonRenderer/command/continuationCommand/token"))
                        .and_then(Value::as_str)
                        .filter(|t| !t.is_empty());
                    if let Some(t) = token {
                        return Some(t.to_owned());
                    }
                }
                map.values().find_map(walk)
            }
            Value::Array(items) => items.iter().find_map(walk),
            _ => None,
        }
    }
    walk(resp)
}

/// History groups: one per titled `itemSectionRenderer` ("Today",
/// "Yesterday", …), videos in page order, each video once across
/// groups. No titled sections (older/other shapes) = one untitled
/// group with everything, so the page still renders flat.
pub fn history_groups(resp: &Value) -> Vec<HistoryGroup> {
    fn sections(v: &Value, out: &mut Vec<Value>) {
        match v {
            Value::Object(map) => {
                if let Some(section) = map.get("itemSectionRenderer") {
                    out.push(section.clone());
                    return; // a section's own contents hold no nested sections
                }
                for c in map.values() {
                    sections(c, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|x| sections(x, out)),
            _ => {}
        }
    }
    let mut raw = Vec::new();
    sections(resp, &mut raw);
    let mut seen: Vec<String> = Vec::new();
    let mut groups: Vec<HistoryGroup> = Vec::new();
    for section in &raw {
        let title = parse::runs_text(&section["header"]["itemSectionHeaderRenderer"]["title"]);
        let title = if title.is_empty() {
            parse::text_of(&section["header"]["itemSectionHeaderRenderer"]["title"])
        } else {
            title
        };
        let videos: Vec<Video> = videos_in(section)
            .into_iter()
            .filter(|v| {
                if seen.contains(&v.id) {
                    false
                } else {
                    seen.push(v.id.clone());
                    true
                }
            })
            .collect();
        if videos.is_empty() {
            continue;
        }
        // Same heading again (continuation pages repeat it): merge.
        if let Some(last) = groups.last_mut().filter(|g: &&mut HistoryGroup| g.title == title) {
            last.videos.extend(videos);
        } else {
            groups.push(HistoryGroup { title, videos });
        }
    }
    if groups.iter().all(|g| g.title.is_empty()) {
        let videos = videos_in(resp);
        return if videos.is_empty() { Vec::new() } else { vec![HistoryGroup { title: String::new(), videos }] };
    }
    groups.retain(|g| !g.title.is_empty() || !g.videos.is_empty());
    groups
}

/// Remove-from-history feedback tokens, keyed by video id. YouTube
/// puts a "Remove from watch history" menu item on each history
/// video; its `feedbackEndpoint.feedbackToken` is what the feedback
/// call needs. Only that menu item counts — other feedback items
/// (not interested, …) are not history removal.
pub fn history_remove_tokens(resp: &Value) -> std::collections::HashMap<String, String> {
    fn walk(v: &Value, out: &mut std::collections::HashMap<String, String>) {
        match v {
            Value::Object(map) => {
                for key in ["videoRenderer", "compactVideoRenderer", "gridVideoRenderer"] {
                    if let Some(r) = map.get(key) {
                        if let Some(id) = r.get("videoId").and_then(Value::as_str).filter(|i| !i.is_empty()) {
                            if let Some(token) = remove_token_in(r) {
                                out.entry(id.to_owned()).or_insert(token);
                            }
                        }
                    }
                }
                for c in map.values() {
                    walk(c, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    fn remove_token_in(node: &Value) -> Option<String> {
        match node {
            Value::Object(map) => {
                if let Some(item) = map.get("menuServiceItemRenderer") {
                    let text = parse::runs_text(&item["text"]).to_lowercase();
                    if text.contains("remove from watch history") || text.contains("remove from history") {
                        if let Some(token) = item
                            .pointer("/serviceEndpoint/feedbackEndpoint/feedbackToken")
                            .and_then(Value::as_str)
                            .filter(|t| !t.is_empty())
                        {
                            return Some(token.to_owned());
                        }
                    }
                }
                map.values().find_map(remove_token_in)
            }
            Value::Array(items) => items.iter().find_map(remove_token_in),
            _ => None,
        }
    }
    let mut out = std::collections::HashMap::new();
    walk(resp, &mut out);
    out
}

/// Parses one library section's browse response.
pub fn parse_library_section(resp: &Value, section: &str) -> LibrarySectionPage {
    let mut page = LibrarySectionPage {
        section: section.to_owned(),
        continuation: continuation_token(resp),
        ..Default::default()
    };
    if section == "playlists" {
        page.playlists = playlists_in(resp);
    } else {
        page.videos = videos_in(resp);
    }
    if section == "history" {
        page.groups = history_groups(resp);
        if page.videos.is_empty() {
            page.videos = page.groups.iter().flat_map(|g| g.videos.clone()).collect();
        }
        page.remove_tokens = history_remove_tokens(resp);
    }
    page
}

/// Loads one library section (first page, or the page behind
/// `continuation`). Signed in only, like the whole library.
pub async fn library_section(
    client: &InnertubeClient,
    session: Option<&Session>,
    section: &str,
    continuation: Option<&str>,
) -> Result<LibrarySectionPage, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let browse_id = section_browse_id(section)
        .ok_or_else(|| YtError::Other(format!("unknown library section: {section}")))?;
    let body = match continuation.filter(|t| !t.is_empty()) {
        Some(token) => json!({"continuation": token}),
        None => json!({"browseId": browse_id}),
    };
    let mut resp = client.call(&WEB, "browse", body, Some(session)).await?;
    strip_ads(&mut resp);
    Ok(parse_library_section(&resp, section))
}

/// Removes one video from watch history with the feedback token its
/// history entry carried (`POST feedback`). The renderer only offers
/// this when a token was parsed; a rejected token errors honestly.
pub async fn remove_from_history(
    client: &InnertubeClient,
    session: Option<&Session>,
    feedback_token: &str,
) -> Result<(), YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let token = feedback_token.trim();
    if token.is_empty() {
        return Err(YtError::Other("no remove token for this history entry".into()));
    }
    client
        .call(&WEB, "feedback", json!({"feedbackTokens": [token], "isFeedbackTokenUnencrypted": false}), Some(session))
        .await?;
    Ok(())
}

/// Parses a playlist page (`VL<id>`, `LL`, `WL`).
pub fn parse_playlist_page(resp: &Value) -> PlaylistPage {
    let header = resp.pointer("/header/playlistHeaderRenderer").cloned().unwrap_or(Value::Null);
    let page_header = resp.pointer("/header/pageHeaderViewModel").cloned().unwrap_or(Value::Null);
    let title = {
        let t = parse::runs_text(&header["title"]);
        if !t.is_empty() {
            t
        } else {
            parse::text_of(&page_header["title"])
        }
    };
    let video_count = header.get("numVideosText").map(parse::runs_text).and_then(|t| parse::parse_count(&t)).unwrap_or(0);
    let thumbs = parse::thumbnails(&resp["metadata"]["playlistMetadataRenderer"]["thumbnail"]);
    let playlist = Playlist { id: String::new(), title, thumbnails: thumbs, video_count, author: parse::runs_text(&header["ownerText"]) };
    let mut videos = videos_in(resp);
    // A playlist page can list `playlistVideoRenderer` items.
    if videos.is_empty() {
        collect_renderers(resp, "playlistVideoRenderer", &mut videos);
    }
    let continuation = continuation_token(resp);
    PlaylistPage { playlist, videos, continuation }
}

/// Loads a playlist's items (`playlist_id` = `PL...`, `WL`, `LL`, `LL...`).
pub async fn playlist(client: &InnertubeClient, playlist_id: &str, continuation: Option<&str>, session: Option<&Session>) -> Result<PlaylistPage, YtError> {
    let browse_id = if playlist_id.starts_with("VL") || playlist_id == "WL" || playlist_id == "LL" || playlist_id.starts_with("LL") {
        playlist_id.to_owned()
    } else {
        format!("VL{playlist_id}")
    };
    let body = if let Some(token) = continuation {
        json!({"continuation": token})
    } else {
        json!({"browseId": browse_id})
    };
    let mut resp = client.call(&WEB, "browse", body, session).await?;
    strip_ads(&mut resp);
    let mut page = parse_playlist_page(&resp);
    if page.playlist.id.is_empty() {
        page.playlist.id = playlist_id.to_owned();
    }
    Ok(page)
}

/// The signed-in account's own playlists, for the playlist picker
/// (`FEplaylist_aggregation`, the same list the library shows).
pub async fn user_playlists(client: &InnertubeClient, session: Option<&Session>) -> Result<Vec<Playlist>, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let mut resp = client.call(&WEB, "browse", json!({"browseId": "FEplaylist_aggregation"}), Some(session)).await?;
    strip_ads(&mut resp);
    Ok(playlists_in(&resp))
}

/// The `(endpoint, body)` of a playlist creation. `privacy` is
/// `public` | `unlisted` | `private` (anything else = private, the
/// safe default); `video_id` seeds the new playlist when given.
pub fn create_playlist_request(title: &str, privacy: &str, video_id: Option<&str>) -> (&'static str, Value) {
    let privacy_status = match privacy.to_lowercase().as_str() {
        "public" => "PUBLIC",
        "unlisted" => "UNLISTED",
        _ => "PRIVATE",
    };
    let mut body = json!({"title": title, "privacyStatus": privacy_status});
    if let Some(video_id) = video_id.filter(|v| !v.is_empty()) {
        body["videoIds"] = json!([video_id]);
    }
    ("playlist/create", body)
}

/// Creates a playlist and returns it (id + title; counts/thumbnails
/// fill in on the next library load).
pub async fn create_playlist(client: &InnertubeClient, session: Option<&Session>, title: &str, privacy: &str, video_id: Option<&str>) -> Result<Playlist, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let title = title.trim();
    if title.is_empty() {
        return Err(YtError::Other("playlist title is empty".into()));
    }
    let (endpoint, body) = create_playlist_request(title, privacy, video_id);
    let resp = client.call(&WEB, endpoint, body, Some(session)).await?;
    let id = resp
        .get("playlistId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| YtError::Parse("playlist/create answer carried no playlistId".into()))?
        .to_owned();
    Ok(Playlist { id, title: title.to_owned(), ..Default::default() })
}

/// Deletes a playlist of the signed-in account (`playlist/delete`).
/// Watch Later / Liked (`WL`/`LL`) are refused locally — YouTube
/// cannot delete them and the error would be opaque.
pub async fn delete_playlist(client: &InnertubeClient, session: Option<&Session>, playlist_id: &str) -> Result<(), YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    if playlist_id.is_empty() || playlist_id == "WL" || playlist_id == "LL" {
        return Err(YtError::Other("that playlist cannot be deleted".into()));
    }
    client.call(&WEB, "playlist/delete", json!({"playlistId": playlist_id}), Some(session)).await?;
    Ok(())
}

/// All videos in a response, in order (videoRenderer / compactVideoRenderer /
/// lockupViewModel / playlistVideoRenderer / gridVideoRenderer).
fn videos_in(resp: &Value) -> Vec<Video> {
    let mut out = Vec::new();
    collect_videos(resp, &mut out);
    if out.is_empty() {
        collect_renderers(resp, "playlistVideoRenderer", &mut out);
    }
    out
}

fn collect_videos(v: &Value, out: &mut Vec<Video>) {
    match v {
        Value::Object(map) => {
            for key in ["videoRenderer", "compactVideoRenderer", "gridVideoRenderer", "lockupViewModel"] {
                if let Some(child) = map.get(key) {
                    if let Some(video) = parse::parse_video_child(key, child) {
                        if !out.iter().any(|x: &Video| x.id == video.id) {
                            out.push(video);
                        }
                    }
                }
            }
            for (k, child) in map {
                if matches!(k.as_str(), "videoRenderer" | "compactVideoRenderer" | "gridVideoRenderer" | "lockupViewModel") {
                    continue;
                }
                collect_videos(child, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|x| collect_videos(x, out)),
        _ => {}
    }
}

fn collect_renderers(v: &Value, key: &str, out: &mut Vec<Video>) {
    match v {
        Value::Object(map) => {
            if let Some(child) = map.get(key) {
                if let Some(video) = parse::parse_video_item(&json!({"videoRenderer": child})) {
                    if !out.iter().any(|x: &Video| x.id == video.id) {
                        out.push(video);
                    }
                }
            }
            for c in map.values() {
                collect_renderers(c, key, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|x| collect_renderers(x, key, out)),
        _ => {}
    }
}

fn playlists_in(resp: &Value) -> Vec<Playlist> {
    fn walk(v: &Value, out: &mut Vec<Playlist>) {
        match v {
            Value::Object(map) => {
                for key in ["playlistRenderer", "gridPlaylistRenderer", "lockupViewModel"] {
                    if let Some(child) = map.get(key) {
                        let item = parse::parse_playlist_child(key, child);
                        if let Some(p) = item {
                            if !out.iter().any(|x: &Playlist| x.id == p.id) {
                                out.push(p);
                            }
                        }
                    }
                }
                for c in map.values() {
                    walk(c, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(resp, &mut out);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_library_sections() {
        let resp = json!({"contents": {"twoColumnBrowseResultsRenderer": {"tabs": [
            {"tabRenderer": {"content": {"sectionListRenderer": {"contents": [
                {"itemSectionRenderer": {"contents": [
                    {"videoRenderer": {"videoId": "h1", "title": {"simpleText": "History 1"}, "thumbnail": {"thumbnails": []}}},
                    {"videoRenderer": {"videoId": "h2", "title": {"simpleText": "History 2"}, "thumbnail": {"thumbnails": []}}}
                ]}}
            ]}}}}
        ]}}});
        assert_eq!(videos_in(&resp).len(), 2);
        assert_eq!(videos_in(&resp)[0].id, "h1");
    }

    #[test]
    fn parses_playlist_page_with_playlist_video_renderers() {
        let resp = json!({
            "header": {"playlistHeaderRenderer": {"title": {"simpleText": "My List"}, "numVideosText": {"runs": [{"text": "3 videos"}]}, "ownerText": {"runs": [{"text": "Me"}]}}},
            "contents": {"twoColumnBrowseResultsRenderer": {"tabs": [{"tabRenderer": {"content": {"sectionListRenderer": {"contents": [{"itemSectionRenderer": {"contents": [
                {"playlistVideoRenderer": {"videoId": "p1", "title": {"runs": [{"text": "First"}]}, "lengthText": {"simpleText": "1:00"}, "thumbnail": {"thumbnails": []}}},
                {"playlistVideoRenderer": {"videoId": "p2", "title": {"runs": [{"text": "Second"}]}, "lengthText": {"simpleText": "2:00"}, "thumbnail": {"thumbnails": []}}},
                {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "MORE"}}}}
            ]}}]}}}}]}}
        });
        let page = parse_playlist_page(&resp);
        assert_eq!(page.playlist.title, "My List");
        assert_eq!(page.playlist.video_count, 3);
        assert_eq!(page.playlist.author, "Me");
        assert_eq!(page.videos.len(), 2);
        assert_eq!(page.videos[0].id, "p1");
        assert_eq!(page.videos[1].title, "Second");
        assert_eq!(page.continuation.as_deref(), Some("MORE"));
    }

    #[test]
    fn parses_playlists_renderers() {
        let resp = json!({"contents": [
            {"gridPlaylistRenderer": {"playlistId": "PL1", "title": {"simpleText": "List 1"}, "thumbnail": {"thumbnails": []}}},
            {"gridPlaylistRenderer": {"playlistId": "PL2", "title": {"simpleText": "List 2"}, "thumbnail": {"thumbnails": []}}},
            {"gridPlaylistRenderer": {"playlistId": "PL1", "title": {"simpleText": "List 1"}, "thumbnail": {"thumbnails": []}}}
        ]});
        let lists = playlists_in(&resp);
        assert_eq!(lists.len(), 2);
        assert_eq!(lists[0].id, "PL1");
        assert_eq!(lists[1].title, "List 2");
    }

    #[tokio::test]
    async fn library_without_session_is_not_signed_in() {
        let client = InnertubeClient::new(reqwest::Client::new());
        let err = library(&client, None).await.unwrap_err();
        assert!(matches!(err, YtError::NotSignedIn));
        let err = history(&client, None).await.unwrap_err();
        assert!(matches!(err, YtError::NotSignedIn));
    }

    #[tokio::test]
    async fn library_sections_load_in_parallel_and_tolerate_one_failure() {
        use crate::youtube::innertube::test_server;
        use std::time::{Duration, Instant};
        // Every section answers after 300 ms; the liked section fails.
        // Serial loading would take 1.5 s; parallel takes ~one delay.
        let (origin, count) = test_server::serve_loop(Duration::from_millis(300), |_, req| {
            let id = ["FEhistory", "VLLL", "VLWL", "FEplaylist_aggregation", "FEmy_videos"]
                .iter()
                .find(|id| req.contains(**id))
                .copied()
                .unwrap_or("?");
            if id == "VLLL" {
                return test_server::json_response("403 Forbidden", r#"{"error":{}}"#, "");
            }
            let body = json!({"contents": {"sectionListRenderer": {"contents": [
                {"itemSectionRenderer": {"contents": [
                    {"videoRenderer": {"videoId": id, "title": {"simpleText": id}, "thumbnail": {"thumbnails": []}}}
                ]}}
            ]}}})
            .to_string();
            test_server::json_response("200 OK", &body, "")
        })
        .await;
        let http = reqwest::Client::builder().timeout(Duration::from_secs(10)).build().unwrap();
        let client = InnertubeClient::with_origin(http, &origin);
        let session = Session::new("SID=a; SAPISID=k".into(), 0, None);
        let started = Instant::now();
        let page = library(&client, Some(&session)).await.unwrap();
        assert!(started.elapsed() < Duration::from_millis(1200), "took {:?}", started.elapsed());
        assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 5);
        assert_eq!(page.history[0].id, "FEhistory");
        assert!(page.liked.is_empty(), "the failing section is empty, the page survives");
        assert_eq!(page.watch_later[0].id, "VLWL");
        assert_eq!(page.your_videos[0].id, "FEmy_videos");
    }

    #[test]
    fn history_videos_keep_order_dedupe_and_resume() {
        let item = |id: &str, percent: u64| {
            json!({"videoRenderer": {"videoId": id, "title": {"simpleText": id}, "thumbnail": {"thumbnails": []},
                "thumbnailOverlays": [{"thumbnailOverlayResumePlaybackRenderer": {"percentDurationWatched": percent}}]}})
        };
        let resp = json!({"contents": {"sectionListRenderer": {"contents": [
            {"itemSectionRenderer": {"contents": [item("h1", 30), item("h2", 80), item("h1", 30)]}}
        ]}}});
        let videos = videos_in(&resp);
        assert_eq!(videos.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["h1", "h2"]);
        assert_eq!(videos[0].resume_progress, Some(0.3));
        assert_eq!(videos[1].resume_progress, Some(0.8));
    }

    #[test]
    fn section_browse_ids_are_an_allowlist() {
        assert_eq!(section_browse_id("history"), Some("FEhistory"));
        assert_eq!(section_browse_id("watchLater"), Some("VLWL"));
        assert_eq!(section_browse_id("liked"), Some("VLLL"));
        assert_eq!(section_browse_id("playlists"), Some("FEplaylist_aggregation"));
        assert_eq!(section_browse_id("yourVideos"), Some("FEmy_videos"));
        assert_eq!(section_browse_id("FEhistory"), None);
        assert_eq!(section_browse_id(""), None);
    }

    #[test]
    fn parses_history_section_groups_tokens_and_continuation() {
        let item = |id: &str, token: &str| {
            json!({"videoRenderer": {"videoId": id, "title": {"simpleText": id}, "thumbnail": {"thumbnails": []},
                "menu": {"menuRenderer": {"items": [
                    {"menuServiceItemRenderer": {"text": {"runs": [{"text": "Not interested"}]},
                        "serviceEndpoint": {"feedbackEndpoint": {"feedbackToken": "WRONG"}}}},
                    {"menuServiceItemRenderer": {"text": {"runs": [{"text": "Remove from watch history"}]},
                        "serviceEndpoint": {"feedbackEndpoint": {"feedbackToken": token}}}}
                ]}}}})
        };
        let resp = json!({"contents": {"sectionListRenderer": {"contents": [
            {"itemSectionRenderer": {
                "header": {"itemSectionHeaderRenderer": {"title": {"simpleText": "Today"}}},
                "contents": [item("h1", "TOK1"), item("h2", "TOK2")]}},
            {"itemSectionRenderer": {
                "header": {"itemSectionHeaderRenderer": {"title": {"simpleText": "Yesterday"}}},
                "contents": [item("h2", "TOK2"), item("h3", "TOK3")]}},
            {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "NEXT"}}}}
        ]}}});
        let page = parse_library_section(&resp, "history");
        assert_eq!(page.section, "history");
        assert_eq!(page.groups.len(), 2);
        assert_eq!(page.groups[0].title, "Today");
        assert_eq!(page.groups[0].videos.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["h1", "h2"]);
        assert_eq!(page.groups[1].title, "Yesterday");
        assert_eq!(page.groups[1].videos.iter().map(|v| v.id.as_str()).collect::<Vec<_>>(), ["h3"], "dupe across groups dropped");
        assert_eq!(page.remove_tokens.get("h1").map(String::as_str), Some("TOK1"));
        assert_eq!(page.remove_tokens.get("h3").map(String::as_str), Some("TOK3"));
        assert_eq!(page.continuation.as_deref(), Some("NEXT"));
    }

    #[test]
    fn parses_section_continuation_page_and_playlists() {
        // Continuation answers nest items under onResponseReceivedActions.
        let resp = json!({"onResponseReceivedActions": [{"appendContinuationItemsAction": {"continuationItems": [
            {"itemSectionRenderer": {"contents": [
                {"videoRenderer": {"videoId": "w1", "title": {"simpleText": "Saved"}, "thumbnail": {"thumbnails": []}}}
            ]}},
            {"continuationItemRenderer": {"button": {"buttonRenderer": {"command": {"continuationCommand": {"token": "MORE2"}}}}}}
        ]}}]});
        let page = parse_library_section(&resp, "watchLater");
        assert_eq!(page.videos.len(), 1);
        assert_eq!(page.videos[0].id, "w1");
        assert_eq!(page.continuation.as_deref(), Some("MORE2"));

        let resp = json!({"contents": [
            {"gridPlaylistRenderer": {"playlistId": "PL1", "title": {"simpleText": "List 1"}, "videoCountText": {"simpleText": "4 videos"}, "thumbnail": {"thumbnails": [{"url": "https://i/p.jpg", "width": 360, "height": 202}]}}},
            {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "PLNEXT"}}}}
        ]});
        let page = parse_library_section(&resp, "playlists");
        assert_eq!(page.playlists.len(), 1);
        assert_eq!(page.playlists[0].video_count, 4);
        assert_eq!(page.continuation.as_deref(), Some("PLNEXT"));
        assert!(page.videos.is_empty());
    }

    #[tokio::test]
    async fn section_and_remove_without_session_or_token_fail_honestly() {
        let client = InnertubeClient::new(reqwest::Client::new());
        assert!(matches!(library_section(&client, None, "history", None).await.unwrap_err(), YtError::NotSignedIn));
        let session = Session::new("SID=a; SAPISID=k".into(), 0, None);
        assert!(library_section(&client, Some(&session), "nope", None).await.is_err());
        assert!(matches!(remove_from_history(&client, None, "TOK").await.unwrap_err(), YtError::NotSignedIn));
        assert!(remove_from_history(&client, Some(&session), "  ").await.is_err());
    }

    #[test]
    fn create_playlist_request_privacy_and_seed() {
        let (ep, body) = create_playlist_request("My list", "unlisted", Some("v1"));
        assert_eq!(ep, "playlist/create");
        assert_eq!(body, json!({"title": "My list", "privacyStatus": "UNLISTED", "videoIds": ["v1"]}));
        let (_, body) = create_playlist_request("Mine", "whatever", None);
        assert_eq!(body, json!({"title": "Mine", "privacyStatus": "PRIVATE"}));
    }
}
