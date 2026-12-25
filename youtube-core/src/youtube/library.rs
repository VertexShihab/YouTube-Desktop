//! The library: history, playlists, liked videos, watch later, your videos,
//! and playlist items. Signed in only (the account's library).

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{LibraryPage, Playlist, PlaylistPage, Video};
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

    // History.
    if let Ok(mut resp) = client.call(&WEB, "browse", json!({"browseId": "FEhistory"}), Some(session)).await {
        strip_ads(&mut resp);
        page.history = videos_in(&resp);
    }
    // Liked videos (playlist LL).
    if let Ok(mut resp) = client.call(&WEB, "browse", json!({"browseId": "VLLL"}), Some(session)).await {
        strip_ads(&mut resp);
        page.liked = videos_in(&resp);
    }
    // Watch later (playlist WL).
    if let Ok(mut resp) = client.call(&WEB, "browse", json!({"browseId": "VLWL"}), Some(session)).await {
        strip_ads(&mut resp);
        page.watch_later = videos_in(&resp);
    }
    // Playlists.
    if let Ok(mut resp) = client.call(&WEB, "browse", json!({"browseId": "FEplaylist_aggregation"}), Some(session)).await {
        strip_ads(&mut resp);
        page.playlists = playlists_in(&resp);
        page.continuation = parse::first_string(&resp["contents"], "token");
    }
    // Your videos.
    if let Ok(mut resp) = client.call(&WEB, "browse", json!({"browseId": "FEmy_videos"}), Some(session)).await {
        strip_ads(&mut resp);
        page.your_videos = videos_in(&resp);
    }
    Ok(page)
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
    let continuation = parse::first_string(&resp["contents"], "token");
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
    }
}
