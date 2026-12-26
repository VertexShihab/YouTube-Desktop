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
    /// The channel's avatar thumbnails, when the renderer gave them.
    #[serde(default)]
    pub channel_thumbnails: Vec<Thumbnail>,
    /// How much of the video was already watched, 0..1, when YouTube
    /// reported a resume position (history / continue watching).
    #[serde(default)]
    pub resume_progress: Option<f64>,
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
    /// Signed-in toggle state from the /next response (false signed out).
    #[serde(default)]
    pub is_liked: bool,
    #[serde(default)]
    pub is_disliked: bool,
    #[serde(default)]
    pub is_subscribed: bool,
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
    /// "" for a manual track, "asr" for auto-generated captions,
    /// "asr-translated" for an auto-translated ASR track.
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub is_auto_generated: bool,
}

/// Inclusive byte range `[start, end]` inside a stream file, as the
/// player response's `initRange` / `indexRange` describe them.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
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
    /// The audio track `audioUrl` belongs to (`AudioTrack.id`), when the
    /// video has named tracks. `None` for progressive/HLS/single-track.
    #[serde(default)]
    pub audio_track_id: Option<String>,
    /// Language code of that track (e.g. `en-US`, `hi`), when known.
    #[serde(default)]
    pub audio_language: Option<String>,
    /// Video width in px (0 when the response did not say).
    #[serde(default)]
    pub width: u32,
    /// Declared bitrate in bits/s, when known.
    #[serde(default)]
    pub bitrate: Option<u64>,
    /// File size in bytes (`contentLength`), when known.
    #[serde(default)]
    pub content_length: Option<u64>,
    /// Media duration in ms (`approxDurationMs`), when known.
    #[serde(default)]
    pub approx_duration_ms: Option<u64>,
    /// fMP4 initialisation segment (`ftyp`+`moov`) byte range. With
    /// `index_range` this is what lets the renderer play a
    /// `dash_pair` video through MSE segment by segment (seamless
    /// quality switching) instead of swapping the element `src`.
    #[serde(default)]
    pub init_range: Option<ByteRange>,
    /// `sidx` segment-index byte range (segment sizes + durations).
    #[serde(default)]
    pub index_range: Option<ByteRange>,
}

/// One audio track of a video (original, manual dub, AI auto-dub or
/// descriptive), from the player response's `adaptiveFormats[].audioTrack`.
///
/// Flags are derived only from fields YouTube sends: `audioTrack.id`
/// (`<language>.<discriminator>`, e.g. `en-US.4`), `displayName`
/// (e.g. "English (US) original"), `audioIsDefault`, and the format's
/// `xtags` (`acont=original|dubbed|dubbed-auto`). A video with a single
/// unnamed track gets one synthetic track: id `default`, `isOriginal` and
/// `isDefault` true.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrack {
    pub id: String,
    /// BCP-47-ish language tag from the id (`en-US`, `zh-Hans`); "" if unknown.
    pub language_code: String,
    /// Same tag under the name the player frontend reads.
    #[serde(default)]
    pub language: String,
    /// YouTube's label, e.g. "English (US) original", "Hindi".
    pub display_name: String,
    pub is_original: bool,
    /// A dubbed track (manual or AI). False for the original/descriptive.
    pub is_dubbed: bool,
    /// AI auto-dubbed (`xtags` `acont=dubbed-auto`); false when YouTube
    /// does not say so — never guessed from the language alone.
    pub is_auto_dubbed: bool,
    pub is_descriptive: bool,
    /// YouTube's `audioIsDefault` (may be a dub matching the account locale;
    /// this app still defaults playback to the original track).
    pub is_default: bool,
}

/// One storyboard detail level (a sprite sheet grid of seek-preview stills).
///
/// Sheet URL: `urlTemplate` with `$N` replaced by `M<sheetIndex>`
/// (0-based). Frame for time `t`: `frame = floor(t*1000/intervalMs)`
/// (when `intervalMs` is 0, spread `frameCount` evenly over the duration);
/// `sheet = frame / framesPerSheet`, position inside the sheet is
/// `col = (frame % framesPerSheet) % columns`,
/// `row = (frame % framesPerSheet) / columns`, each tile `width`×`height`.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StoryboardLevel {
    pub level: u32,
    pub width: u32,
    pub height: u32,
    pub frame_count: u32,
    pub columns: u32,
    pub rows: u32,
    pub interval_ms: u64,
    pub frames_per_sheet: u32,
    pub sheet_count: u32,
    /// Signed sheet URL template; replace `$N` with `M0`, `M1`, ...
    pub url_template: String,
}

/// The storyboard (seek-preview sprite sheets) of a video.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Storyboard {
    pub levels: Vec<StoryboardLevel>,
    /// YouTube's recommended level index, when sent.
    pub recommended_level: Option<u32>,
}

/// One chapter of a video.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chapter {
    pub title: String,
    pub start_secs: f64,
    /// Start of the next chapter (or the duration for the last), when known.
    pub end_secs: Option<f64>,
    pub thumbnail_url: Option<String>,
}

/// One most-replayed heatmap bucket.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HeatmapPoint {
    pub start_secs: f64,
    pub duration_secs: f64,
    /// `start_secs + duration_secs` (the player frontend reads this).
    #[serde(default)]
    pub end_secs: f64,
    /// 0..1, YouTube's `intensityScoreNormalized`.
    pub intensity: f64,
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
    /// All audio tracks (original first); one entry for single-track videos.
    #[serde(default)]
    pub audio_tracks: Vec<AudioTrack>,
    /// Seek-preview storyboard, when the player response carried one.
    #[serde(default)]
    pub storyboard: Option<Storyboard>,
    /// Chapters (YouTube markers, else description timestamps), in order.
    #[serde(default)]
    pub chapters: Vec<Chapter>,
    /// Most-replayed heatmap buckets, in order; empty when none.
    #[serde(default)]
    pub heatmap: Vec<HeatmapPoint>,
    /// Start (s) of the "Most replayed" peak bucket, when labelled.
    #[serde(default)]
    pub most_replayed_peak_secs: Option<f64>,
    /// First comments page, fetched in parallel with the player when the
    /// `/next` answer carried a comments token. `None` when comments are
    /// off or that fetch failed (retry with `commentsContinuation`).
    #[serde(default)]
    pub comments: Option<CommentsPage>,
    /// Alias of `storyboard` under the name the player frontend reads.
    #[serde(default)]
    pub storyboard_spec: Option<Storyboard>,
    /// Alias of `heatmap` under the name the player frontend reads.
    #[serde(default)]
    pub most_replayed: Vec<HeatmapPoint>,
    /// Comments sort continuations from the first page's header.
    #[serde(default)]
    pub comments_continuation_top: Option<String>,
    #[serde(default)]
    pub comments_continuation_newest: Option<String>,
}

/// A stream resolution on its own (audio-track switch / 403 recovery):
/// fresh stream choices for the requested audio track, plus the track
/// list and storyboard so the player can rebuild its menus.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct StreamResolution {
    pub video_id: String,
    pub streams: Vec<StreamChoice>,
    pub audio_tracks: Vec<AudioTrack>,
    pub storyboard: Option<Storyboard>,
    pub subtitles: Vec<Subtitle>,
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

/// One comments sort choice from the section header ("Top", "Newest"):
/// load it by passing `token` to `yt_comments`.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommentSortOption {
    pub label: String,
    pub token: String,
    pub selected: bool,
}

/// One page of comments.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommentsPage {
    pub comments: Vec<Comment>,
    pub continuation: Option<String>,
    pub comment_count: String,
    /// Sort choices from the header (first page only, usually).
    #[serde(default)]
    pub sort_options: Vec<CommentSortOption>,
    /// `createCommentParams` for posting a top-level comment
    /// (`yt_comment_post`); present on the first page when signed in and
    /// comments are open. `None` = posting not offered by YouTube here.
    #[serde(default)]
    pub create_comment_params: Option<String>,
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
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Shelf {
    pub title: String,
    pub videos: Vec<Video>,
    pub playlists: Vec<Playlist>,
    pub channels: Vec<Channel>,
    pub continuation: Option<String>,
    /// `"videos"` for a normal row, `"shorts"` for a Shorts shelf.
    #[serde(default = "default_shelf_kind")]
    pub kind: String,
}

fn default_shelf_kind() -> String {
    "videos".to_owned()
}

impl Default for Shelf {
    fn default() -> Self {
        Self {
            title: String::new(),
            videos: Vec::new(),
            playlists: Vec::new(),
            channels: Vec::new(),
            continuation: None,
            kind: default_shelf_kind(),
        }
    }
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

/// One dated run of history videos ("Today", "Yesterday", a date…),
/// as YouTube's history page sections them. Empty title = ungrouped.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct HistoryGroup {
    pub title: String,
    pub videos: Vec<Video>,
}

/// One library section's page (history / watchLater / liked /
/// playlists / yourVideos), loaded on its own so the section page can
/// page through its continuation instead of the all-sections fetch.
/// `groups` is history-only; `remove_tokens` maps a history video id
/// to the feedback token YouTube gave for removing it (only present
/// when the response carried one — no token, no remove control).
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySectionPage {
    pub section: String,
    pub videos: Vec<Video>,
    pub playlists: Vec<Playlist>,
    #[serde(default)]
    pub groups: Vec<HistoryGroup>,
    #[serde(default)]
    pub remove_tokens: std::collections::HashMap<String, String>,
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

/// The signed-in account's profile, as its account menu shows it, plus the
/// channels it can act as. Signed out: `signed_in` false, everything else empty.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    pub signed_in: bool,
    pub name: Option<String>,
    pub handle: Option<String>,
    pub email: Option<String>,
    /// Avatar photo URL (largest the menu offered).
    pub photo: Option<String>,
    pub channel_id: Option<String>,
    pub channels: Vec<AccountChannel>,
}

/// One channel the signed-in Google account can act as: its own channel
/// (`page_id` `None`) or a brand channel it manages.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountChannel {
    pub name: String,
    pub handle: Option<String>,
    /// False when the Google account itself has no YouTube channel yet.
    pub has_channel: bool,
    /// Brand channel page id to act as; `None` for the account's own channel.
    pub page_id: Option<String>,
    /// Whether the session currently acts as this channel.
    pub selected: bool,
    pub photo: Option<String>,
}

/// Search filters for `yt_search` (all optional; `None`/empty = any).
/// Encoded into InnerTube's `params` (the web `sp` protobuf) by
/// `search::encode_params`. Accepted values:
/// - `sort`: `relevance` | `rating` | `date` | `views`
/// - `uploadDate`: `hour` | `today` | `week` | `month` | `year`
/// - `type`: `video` | `channel` | `playlist` | `shorts` | `live`
/// - `duration`: `short` (<4 min) | `medium` (4–20) | `long` (>20)
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SearchFilters {
    #[serde(default)]
    pub sort: Option<String>,
    /// Frontend sends this as `date`; `uploadDate` also accepted.
    #[serde(default, alias = "date")]
    pub upload_date: Option<String>,
    #[serde(default, rename = "type")]
    pub kind: Option<String>,
    #[serde(default)]
    pub duration: Option<String>,
}

/// One DeArrow community title/thumbnail candidate.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DearrowTitle {
    pub title: String,
    pub original: bool,
    pub locked: bool,
    pub votes: i64,
}

/// DeArrow branding for a video (opt-in; fetched only when asked).
/// `title`/`thumbnailTimestamp` are the top community picks (first
/// non-original entry), `None` when DeArrow has nothing better.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DearrowBranding {
    pub video_id: String,
    pub title: Option<String>,
    pub thumbnail_timestamp: Option<f64>,
    pub titles: Vec<DearrowTitle>,
    pub random_time: Option<f64>,
    pub video_duration: Option<f64>,
}

/// One subscribed channel, for export/import.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportedChannel {
    pub channel_id: String,
    pub title: String,
    pub handle: String,
    pub url: String,
}

/// The subscriptions export document (frontend writes it to a file).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionsExport {
    /// Unix seconds when the export was made.
    pub exported_at: u64,
    pub channels: Vec<ExportedChannel>,
}

/// Result of a subscriptions import.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionsImport {
    pub subscribed: u32,
    pub failed_channel_ids: Vec<String>,
}

/// One Short in the Shorts player feed. Counts are YouTube's own
/// display text ("342K", "1,086") when the reel overlay gave them;
/// empty means not offered, never invented. `subscribed` is `None`
/// when the overlay did not say. `search_query` is the overlay's
/// suggested-search chip text ("" when none was served).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShortItem {
    pub id: String,
    pub title: String,
    pub channel_id: String,
    pub channel_name: String,
    pub channel_handle: String,
    pub thumbnails: Vec<Thumbnail>,
    pub channel_thumbnails: Vec<Thumbnail>,
    pub view_count: Option<u64>,
    pub like_count: String,
    pub comment_count: String,
    #[serde(default)]
    pub subscribed: Option<bool>,
    #[serde(default)]
    pub search_query: String,
    /// Comments continuation from the reel overlay, when served.
    #[serde(default)]
    pub comments_continuation: Option<String>,
}

/// One page of the Shorts feed; `continuation` is the opaque
/// sequence token for the next `reel/reel_watch_sequence` batch.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ShortsFeed {
    pub items: Vec<ShortItem>,
    pub continuation: Option<String>,
}

/// The served `modifyChannelNotificationPreferenceEndpoint.params`
/// per bell level. These are minted by YouTube per channel/level;
/// the app only sends back the one it was served, never builds one.
/// Empty string = that level was not offered for this channel.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationParams {
    pub all: String,
    pub personalized: String,
    pub none: String,
}

/// One channel the account subscribes to, as the Subscriptions page
/// shows it. `notification_level` is `"all"` / `"personalized"` /
/// `"none"` when YouTube reported the bell state, else `None`.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubscribedChannel {
    pub id: String,
    pub title: String,
    pub handle: String,
    pub thumbnails: Vec<Thumbnail>,
    pub subscribers: String,
    #[serde(default)]
    pub notification_level: Option<String>,
    #[serde(default)]
    pub notification_params: NotificationParams,
}

/// One page of subscribed channels (`FEchannels`).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubscribedChannelsPage {
    pub channels: Vec<SubscribedChannel>,
    pub continuation: Option<String>,
}

/// One page of subscription videos (`FEsubscriptions`).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionsFeed {
    pub videos: Vec<Video>,
    pub continuation: Option<String>,
}

/// Result of a bell-level write. `verified` is true only when
/// YouTube's reply carried a bell standing at the level asked for;
/// false means the write was accepted but the reply did not confirm
/// the level, so the UI must not claim more than "sent".
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPreferenceResult {
    pub channel_id: String,
    pub level: String,
    pub verified: bool,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_video_and_shelf_json_still_parse() {
        let v: Video = serde_json::from_str(r#"{"id":"a","title":"A","channelId":"","channelName":"","thumbnails":[],"durationSecs":0,"viewCount":null,"publishedTime":"","description":"","isLive":false,"isShort":false}"#).unwrap();
        assert!(v.channel_thumbnails.is_empty());
        assert_eq!(v.resume_progress, None);
        let s: Shelf = serde_json::from_str(r#"{"title":"Row","videos":[],"playlists":[],"channels":[],"continuation":null}"#).unwrap();
        assert_eq!(s.kind, "videos");
        assert_eq!(Shelf::default().kind, "videos");
    }

    #[test]
    fn new_fields_serialize_camel_case() {
        let v = Video { resume_progress: Some(0.5), channel_thumbnails: vec![Thumbnail { url: "https://x/a.jpg".into(), width: 1, height: 1 }], ..Default::default() };
        let json = serde_json::to_value(&v).unwrap();
        assert_eq!(json["resumeProgress"], 0.5);
        assert_eq!(json["channelThumbnails"][0]["url"], "https://x/a.jpg");
        let account = AccountInfo { signed_in: true, channels: vec![AccountChannel { name: "Ada".into(), has_channel: true, selected: true, ..Default::default() }], ..Default::default() };
        let json = serde_json::to_value(&account).unwrap();
        assert_eq!(json["signedIn"], true);
        assert_eq!(json["channels"][0]["hasChannel"], true);
        assert_eq!(json["channels"][0]["pageId"], serde_json::Value::Null);
    }
}
