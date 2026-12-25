//! Channel pages: header (name, avatar, subscribers, handle, description) and
//! the Videos / Shorts / Playlists tabs.
//!
//! The page is a `browse` of the channel id (`UC...`) or `VL` playlist-style
//! browse ids for tabs. Tab params (as the web client sends them):
//! - Videos: `EgZ2aWRlb3PyBgQKAjoA`
//! - Shorts: `EgZzaG9ydHPyBgUKA5oBAA%3D%3D`
//! - Playlists: `EglwbGF5bGlzdHM%3D`

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{Channel, ChannelPage, Playlist, Video};
use crate::youtube::parse;
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;

/// Tab params for a channel's tabs.
pub const TAB_VIDEOS: &str = "EgZ2aWRlb3PyBgQKAjoA";
pub const TAB_SHORTS: &str = "EgZzaG9ydHPyBgUKA5oBAA%3D%3D";
pub const TAB_PLAYLISTS: &str = "EglwbGF5bGlzdHM%3D";

/// Parses the channel header.
pub fn parse_channel_header(resp: &Value, channel_id: &str) -> Channel {
    let mut ch = Channel { id: channel_id.to_owned(), ..Default::default() };
    // Newer shape: header.pageHeaderViewModel
    if let Some(h) = resp.pointer("/header/pageHeaderViewModel") {
        ch.title = parse::text_of(&h["title"]);
        ch.description = parse::text_of(&h["description"]);
        ch.handle = parse::text_of(&h["metadata"]["contentMetadataViewModel"]);
        ch.thumbnails = sources_to_thumbs(&h["image"]["decoratedAvatarViewModel"]["avatar"]["avatarViewModel"]["image"]["sources"]);
        ch.subscribers = metadata_contains_subscribers(h);
        return ch;
    }
    // Classic shape: header.c4TabbedHeaderRenderer
    if let Some(h) = resp.pointer("/header/c4TabbedHeaderRenderer") {
        ch.title = parse::runs_text(&h["title"]);
        ch.thumbnails = parse::thumbnails(&h["avatar"]);
        ch.subscribers = parse::runs_text(&h["subscriberCountText"]);
        ch.handle = parse::runs_text(&h["channelHandleText"]);
        return ch;
    }
    // Microformat fallback.
    if let Some(m) = resp.pointer("/microformat/microformatDataRenderer") {
        ch.title = m.get("title").and_then(Value::as_str).unwrap_or_default().to_owned();
        ch.description = m.get("description").and_then(Value::as_str).unwrap_or_default().to_owned();
        ch.thumbnails = parse::thumbnails(&m["thumbnail"]);
    }
    ch
}

fn sources_to_thumbs(sources: &Value) -> Vec<crate::youtube::models::Thumbnail> {
    sources
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| {
                    let url = parse::absolute_url(t.get("url")?.as_str()?);
                    if url.is_empty() {
                        return None;
                    }
                    Some(crate::youtube::models::Thumbnail { url, width: t["width"].as_u64().unwrap_or(0) as u32, height: t["height"].as_u64().unwrap_or(0) as u32 })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The first metadata part containing "subscriber" (or a local number) in a page header.
fn metadata_contains_subscribers(h: &Value) -> String {
    let rows = h.pointer("/metadata/contentMetadataViewModel/metadataRows").and_then(Value::as_array).cloned().unwrap_or_default();
    for row in rows {
        for part in row.get("metadataParts").and_then(Value::as_array).into_iter().flatten() {
            let t = parse::text_of(&part["text"]);
            if t.to_lowercase().contains("subscriber") || t.to_lowercase().contains("সাবস্ক্রাইবার") {
                return t;
            }
        }
    }
    String::new()
}

/// Parses all videos on a channel page.
pub fn parse_channel_videos(resp: &Value) -> Vec<Video> {
    let mut out = Vec::new();
    collect_videos(resp, &mut out);
    out
}

fn collect_videos(v: &Value, out: &mut Vec<Video>) {
    match v {
        Value::Object(map) => {
            for key in ["videoRenderer", "compactVideoRenderer", "gridVideoRenderer", "lockupViewModel", "reelItemRenderer", "shortsLockupViewModel"] {
                if let Some(child) = map.get(key) {
                    if let Some(video) = parse::parse_video_child(key, child) {
                        if !out.iter().any(|x: &Video| x.id == video.id) {
                            out.push(video);
                        }
                    }
                }
            }
            for (k, child) in map {
                if matches!(k.as_str(), "videoRenderer" | "compactVideoRenderer" | "gridVideoRenderer" | "lockupViewModel" | "reelItemRenderer" | "shortsLockupViewModel") {
                    continue;
                }
                collect_videos(child, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|x| collect_videos(x, out)),
        _ => {}
    }
}

/// Parses playlists on a channel page.
pub fn parse_channel_playlists(resp: &Value) -> Vec<Playlist> {
    let mut out = Vec::new();
    fn walk(v: &Value, out: &mut Vec<Playlist>) {
        match v {
            Value::Object(map) => {
                for key in ["gridPlaylistRenderer", "playlistRenderer"] {
                    if let Some(child) = map.get(key) {
                        if let Some(p) = parse::parse_playlist_child(key, child) {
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
    walk(resp, &mut out);
    out
}

/// Parses a channel page response (`tab` decides which tab field gets the videos).
pub fn parse_channel(resp: &Value, channel_id: &str, tab: Option<&str>) -> ChannelPage {
    let channel = parse_channel_header(resp, channel_id);
    let mut page = ChannelPage { channel, ..Default::default() };
    match tab {
        Some("shorts") => page.shorts = parse_channel_videos(resp),
        Some("playlists") => page.playlists = parse_channel_playlists(resp),
        _ => page.videos = parse_channel_videos(resp),
    }
    page.continuation = parse::first_string(&resp["contents"], "token");
    page
}

/// Loads a channel page. `tab` is `None`/`"videos"`, `"shorts"` or `"playlists"`.
pub async fn channel(client: &InnertubeClient, channel_id: &str, tab: Option<&str>, continuation: Option<&str>, session: Option<&Session>) -> Result<ChannelPage, YtError> {
    let body = if let Some(token) = continuation {
        json!({"continuation": token})
    } else {
        let params = match tab {
            Some("shorts") => Some(TAB_SHORTS),
            Some("playlists") => Some(TAB_PLAYLISTS),
            Some("videos") | None => Some(TAB_VIDEOS),
            _ => Some(TAB_VIDEOS),
        };
        let mut b = json!({"browseId": channel_id});
        if let Some(p) = params {
            b["params"] = json!(p);
        }
        b
    };
    let mut resp = client.call(&WEB, "browse", body, session).await?;
    strip_ads(&mut resp);
    let mut page = parse_channel(&resp, channel_id, tab);
    if page.channel.title.is_empty() && continuation.is_none() {
        // Tab params on a channel home can hide the header in some responses; retry plain.
        let mut plain = client.call(&WEB, "browse", json!({"browseId": channel_id}), session).await?;
        strip_ads(&mut plain);
        let base = parse_channel(&plain, channel_id, tab);
        if !base.channel.title.is_empty() {
            page.channel = base.channel;
        }
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_page_header_vm_and_videos() {
        let resp = json!({
            "header": {"pageHeaderViewModel": {
                "title": {"content": "Test Channel"},
                "description": {"content": "channel desc"},
                "image": {"decoratedAvatarViewModel": {"avatar": {"avatarViewModel": {"image": {"sources": [{"url": "https://yt3/avatar.jpg", "width": 160, "height": 160}]}}}}},
                "metadata": {"contentMetadataViewModel": {"metadataRows": [
                    {"metadataParts": [{"text": {"content": "@testchannel"}}, {"text": {"content": "1.2M subscribers"}}]}
                ]}}
            }},
            "contents": {"twoColumnBrowseResultsRenderer": {"tabs": [{"tabRenderer": {"content": {"sectionListRenderer": {"contents": [
                {"itemSectionRenderer": {"contents": [
                    {"videoRenderer": {"videoId": "v1", "title": {"simpleText": "First"}, "thumbnail": {"thumbnails": []}}},
                    {"videoRenderer": {"videoId": "v2", "title": {"simpleText": "Second"}, "thumbnail": {"thumbnails": []}}}
                ]}},
                {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "MORE"}}}}
            ]}}}}]}}
        });
        let page = parse_channel(&resp, "UCtest", None);
        assert_eq!(page.channel.id, "UCtest");
        assert_eq!(page.channel.title, "Test Channel");
        assert_eq!(page.channel.description, "channel desc");
        assert_eq!(page.channel.thumbnails[0].url, "https://yt3/avatar.jpg");
        assert_eq!(page.channel.subscribers, "1.2M subscribers");
        assert_eq!(page.videos.len(), 2);
        assert_eq!(page.videos[0].id, "v1");
        assert_eq!(page.videos[1].title, "Second");
        assert_eq!(page.continuation.as_deref(), Some("MORE"));
    }

    #[test]
    fn parses_classic_tabbed_header() {
        let resp = json!({"header": {"c4TabbedHeaderRenderer": {
            "title": "Classic Channel",
            "avatar": {"thumbnails": [{"url": "https://yt3/a.jpg", "width": 1, "height": 1}]},
            "subscriberCountText": {"simpleText": "10K subscribers"},
            "channelHandleText": {"runs": [{"text": "@classic"}]}
        }}});
        let ch = parse_channel_header(&resp, "UCc");
        assert_eq!(ch.title, "Classic Channel");
        assert_eq!(ch.subscribers, "10K subscribers");
        assert_eq!(ch.handle, "@classic");
    }

    #[test]
    fn parses_shorts_and_playlists_tabs() {
        let shorts = json!({"contents": [{"reelItemRenderer": {"videoId": "s1", "headline": {"simpleText": "Short"}, "thumbnail": {"thumbnails": []}}}]});
        let page = parse_channel(&shorts, "UC1", Some("shorts"));
        assert_eq!(page.shorts.len(), 1);
        assert!(page.shorts[0].is_short);
        let playlists = json!({"contents": [{"gridPlaylistRenderer": {"playlistId": "PL1", "title": {"simpleText": "P"}, "thumbnail": {"thumbnails": []}}}]});
        let page = parse_channel(&playlists, "UC1", Some("playlists"));
        assert_eq!(page.playlists.len(), 1);
        assert_eq!(page.playlists[0].id, "PL1");
    }

    #[test]
    fn missing_header_does_not_panic() {
        let page = parse_channel(&json!({}), "UCx", None);
        assert_eq!(page.channel.id, "UCx");
        assert!(page.channel.title.is_empty());
        assert!(page.videos.is_empty());
    }
}
