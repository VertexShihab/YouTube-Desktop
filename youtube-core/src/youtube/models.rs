//! Data shapes exchanged between the YouTube backend and the renderer.
//!
//! Everything is `Serialize`/`Deserialize` with camelCase JSON, and the Tauri
//! commands return these directly. Parsers in the other modules turn YouTube's
//! InnerTube JSON (several shapes, old and new) into these structs.
//!
//! `Default` is derived everywhere so a missing field never panics a parser.

use serde::{Deserialize, Serialize};

/// An image at a size.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Thumbnail {
    pub url: String,
    pub width: u32,
    pub height: u32,
}

/// A video as it appears in lists, shelves, search results and related lists.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Video {
    pub id: String,
    pub title: String,
    pub channel_id: String,
    pub channel_name: String,
    pub thumbnails: Vec<Thumbnail>,
    /// Length in seconds; 0 for live streams.
    pub duration_secs: u64,
    pub view_count: Option<u64>,
    /// Human text from YouTube, e.g. "2 days ago".
    pub published_time: String,
    /// Short description or snippet, when the renderer gave one.
    pub description: String,
    pub is_live: bool,
    pub is_short: bool,
}

/// Full metadata of the watched video.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct VideoDetails {
    pub id: String,
    pub title: String,
    pub description: String,
    pub channel_id: String,
    pub channel_name: String,
    pub channel_thumbnails: Vec<Thumbnail>,
    pub subscriber_count: String,
    pub view_count: u64,
    pub like_count: Option<u64>,
    pub published_time: String,
    pub thumbnails: Vec<Thumbnail>,
    pub duration_secs: u64,
    pub category: String,
    pub keywords: Vec<String>,
}

/// A caption track of the watched video.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Subtitle {
    pub url: String,
    pub language_code: String,
    pub name: String,
    pub is_default: bool,
}

/// One way to play the video.
///
/// - `kind: "dash_pair"`: `url` is the video stream, `audioUrl` the audio stream;
///   both are separate HTTP files the player syncs.
/// - `kind: "progressive"`: `url` is one file with video and audio together.
/// - `kind: "hls"`: `url` is an HLS master playlist with every quality.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct StreamChoice {
    pub kind: String,
    pub url: String,
    pub audio_url: Option<String>,
    pub label: String,
    pub height: u32,
    pub mime: String,
    /// Unix time (s) the URL expires, when known.
    pub expires_at: Option<u64>,
}

/// A SponsorBlock segment.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SponsorSegment {
    pub start: f64,
    pub end: f64,
    pub category: String,
    pub video_duration: f64,
}

/// Everything the watch page needs.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct WatchPage {
    pub details: VideoDetails,
    pub related: Vec<Video>,
    pub comments_continuation: Option<String>,
    pub comments_title: String,
    pub subtitles: Vec<Subtitle>,
    pub streams: Vec<StreamChoice>,
    pub sponsor_segments: Vec<SponsorSegment>,
}

/// A comment (or reply).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    pub id: String,
    pub author: String,
    pub author_channel_id: String,
    pub author_thumbnails: Vec<Thumbnail>,
    pub text: String,
    pub like_count: String,
    pub published_time: String,
    pub is_pinned: bool,
    pub is_owner: bool,
    /// Token to load the replies, when it has any.
    pub replies_continuation: Option<String>,
    pub replies: Vec<Comment>,
    pub reply_count: Option<u64>,
}

/// One page of comments.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommentsPage {
    pub comments: Vec<Comment>,
    pub continuation: Option<String>,
    pub comment_count: String,
}

/// A playlist card.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub title: String,
    pub thumbnails: Vec<Thumbnail>,
    pub video_count: u64,
    pub author: String,
}

/// A channel card.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Channel {
    pub id: String,
    pub title: String,
    pub thumbnails: Vec<Thumbnail>,
    pub subscribers: String,
    pub handle: String,
    pub description: String,
}

/// A filter chip above the home feed.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chip {
    pub label: String,
    pub params: String,
}

/// A shelf (row) of content.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Shelf {
    pub title: String,
    pub videos: Vec<Video>,
    pub playlists: Vec<Playlist>,
    pub channels: Vec<Channel>,
    pub continuation: Option<String>,
}

/// The home feed.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HomePage {
    pub shelves: Vec<Shelf>,
    pub chips: Vec<Chip>,
    pub continuation: Option<String>,
}

/// Search results.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub videos: Vec<Video>,
    pub playlists: Vec<Playlist>,
    pub channels: Vec<Channel>,
    pub continuation: Option<String>,
    pub corrections: Vec<String>,
}

/// The library page.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibraryPage {
    pub history: Vec<Video>,
    pub playlists: Vec<Playlist>,
    pub liked: Vec<Video>,
    pub watch_later: Vec<Video>,
    pub your_videos: Vec<Video>,
    pub continuation: Option<String>,
}

/// A channel page.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ChannelPage {
    pub channel: Channel,
    pub videos: Vec<Video>,
    pub shorts: Vec<Video>,
    pub playlists: Vec<Playlist>,
    pub continuation: Option<String>,
}

/// A playlist's items.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct PlaylistPage {
    pub playlist: Playlist,
    pub videos: Vec<Video>,
    pub continuation: Option<String>,
}

/// Sign-in state.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct YtStatus {
    pub signed_in: bool,
    pub channel: Option<String>,
}

/// One offline download.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DownloadItem {
    pub id: String,
    pub title: String,
    pub channel: String,
    pub path: String,
    pub audio_path: Option<String>,
    pub thumbnail_path: Option<String>,
    pub duration_secs: u64,
    pub bytes: u64,
    pub complete: bool,
}
