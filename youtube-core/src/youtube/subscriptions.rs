//! The subscriptions feed (`FEsubscriptions`), signed in only.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{ExportedChannel, SubscriptionsExport, SubscriptionsImport, Video};
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;

/// Parses a `FEsubscriptions` response into videos, in order.
pub fn parse_subscriptions(resp: &Value) -> Vec<Video> {
    let mut out = Vec::new();
    collect(&resp["contents"], &mut out);
    out
}

fn collect(v: &Value, out: &mut Vec<Video>) {
    match v {
        Value::Object(map) => {
            for key in ["videoRenderer", "compactVideoRenderer", "gridVideoRenderer", "lockupViewModel"] {
                if let Some(child) = map.get(key) {
                    if let Some(video) = crate::youtube::parse::parse_video_child(key, child) {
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
                collect(child, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|x| collect(x, out)),
        _ => {}
    }
}

/// The subscriptions feed: videos from the channels the account follows.
/// Returns `Err(YtError::NotSignedIn)` when there is no session.
pub async fn subscriptions(client: &InnertubeClient, session: Option<&Session>) -> Result<Vec<Video>, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let mut resp = client.call(&WEB, "browse", json!({"browseId": "FEsubscriptions"}), Some(session)).await?;
    strip_ads(&mut resp);
    let videos = parse_subscriptions(&resp);
    if videos.is_empty() {
        // Some responses use a `feedFilterChipBarRenderer` with a continuation-backed tab.
        if let Some(token) = crate::youtube::parse::first_string(&resp["contents"], "continuationCommand") {
            let mut next = client.call(&WEB, "browse", json!({"continuation": token}), Some(session)).await?;
            strip_ads(&mut next);
            return Ok(parse_subscriptions(&next));
        }
    }
    Ok(videos)
}

/// Parses subscribed channels from a `FEchannels` response
/// (`gridChannelRenderer` / `channelRenderer` / channel lockups).
pub fn parse_subscribed_channels(resp: &Value) -> Vec<ExportedChannel> {
    fn walk(v: &Value, out: &mut Vec<ExportedChannel>) {
        match v {
            Value::Object(map) => {
                for key in ["gridChannelRenderer", "channelRenderer"] {
                    if let Some(child) = map.get(key) {
                        if let Some(channel) = crate::youtube::parse::parse_channel_item(&json!({key: child})) {
                            push_channel(out, channel.id, channel.title, channel.handle);
                        }
                    }
                }
                if let Some(lockup) = map.get("lockupViewModel") {
                    if lockup.get("contentType").and_then(Value::as_str) == Some("LOCKUP_CONTENT_TYPE_CHANNEL") {
                        if let Some(id) = lockup.get("contentId").and_then(Value::as_str) {
                            let title = crate::youtube::parse::text_of(&lockup["metadata"]["lockupMetadataViewModel"]["title"]);
                            push_channel(out, id.to_owned(), title, String::new());
                        }
                    }
                }
                for (k, child) in map {
                    if matches!(k.as_str(), "gridChannelRenderer" | "channelRenderer" | "lockupViewModel") {
                        continue;
                    }
                    walk(child, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    fn push_channel(out: &mut Vec<ExportedChannel>, id: String, title: String, handle: String) {
        if id.is_empty() || out.iter().any(|c| c.channel_id == id) {
            return;
        }
        let url = format!("https://www.youtube.com/channel/{id}");
        out.push(ExportedChannel { channel_id: id, title, handle, url });
    }
    let mut out = Vec::new();
    walk(&resp["contents"], &mut out);
    out
}

/// The signed-in account's subscribed channels, as an export document
/// the frontend can save to a file (import/export, feature 33).
pub async fn export_subscriptions(client: &InnertubeClient, session: Option<&Session>) -> Result<SubscriptionsExport, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let mut resp = client.call(&WEB, "browse", json!({"browseId": "FEchannels"}), Some(session)).await?;
    strip_ads(&mut resp);
    let exported_at = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    Ok(SubscriptionsExport { exported_at, channels: parse_subscribed_channels(&resp) })
}

/// Subscribes the account to `channel_ids` (an import file's list).
/// Sent in batches; a failed batch's ids are reported, not hidden,
/// and the rest still go through.
pub async fn import_subscriptions(client: &InnertubeClient, session: Option<&Session>, channel_ids: &[String]) -> Result<SubscriptionsImport, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let mut ids: Vec<String> = Vec::new();
    for id in channel_ids {
        let id = id.trim().to_owned();
        if !id.is_empty() && !ids.contains(&id) {
            ids.push(id);
        }
    }
    let mut result = SubscriptionsImport::default();
    for batch in ids.chunks(20) {
        match client.call(&WEB, "subscription/subscribe", json!({"channelIds": batch}), Some(session)).await {
            Ok(_) => result.subscribed += batch.len() as u32,
            Err(_) => result.failed_channel_ids.extend(batch.iter().cloned()),
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_grid_videos() {
        let resp = json!({"contents": {"twoColumnBrowseResultsRenderer": {"tabs": [{"tabRenderer": {"content": {"sectionListRenderer": {"contents": [
            {"itemSectionRenderer": {"contents": [
                {"videoRenderer": {"videoId": "v1", "title": {"simpleText": "One"}, "thumbnail": {"thumbnails": []}}},
                {"videoRenderer": {"videoId": "v2", "title": {"simpleText": "Two"}, "thumbnail": {"thumbnails": []}}}
            ]}}
        ]}}}}]}}});
        let vids = parse_subscriptions(&resp);
        assert_eq!(vids.len(), 2);
        assert_eq!(vids[0].id, "v1");
        assert_eq!(vids[1].title, "Two");
    }

    #[test]
    fn parses_rich_grid_and_dedupes() {
        let resp = json!({"contents": {"richGridRenderer": {"contents": [
            {"richItemRenderer": {"content": {"videoRenderer": {"videoId": "v1", "title": {"simpleText": "One"}, "thumbnail": {"thumbnails": []}}}}},
            {"richItemRenderer": {"content": {"videoRenderer": {"videoId": "v1", "title": {"simpleText": "One"}}}, "adSlotRenderer": {}}},
            {"richItemRenderer": {"content": {"compactVideoRenderer": {"videoId": "v2", "thumbnail": {"thumbnails": []}}}}}
        ]}}});
        let vids = parse_subscriptions(&resp);
        assert_eq!(vids.len(), 2);
        assert_eq!(vids[0].id, "v1");
        assert_eq!(vids[1].id, "v2");
    }

    #[test]
    fn empty_response_is_empty() {
        assert!(parse_subscriptions(&json!({})).is_empty());
    }

    #[tokio::test]
    async fn without_session_is_not_signed_in() {
        let client = InnertubeClient::new(reqwest::Client::new());
        let err = subscriptions(&client, None).await.unwrap_err();
        assert!(matches!(err, YtError::NotSignedIn));
    }

    #[test]
    fn parses_subscribed_channels_for_export() {
        let resp = json!({"contents": {"sectionListRenderer": {"contents": [
            {"itemSectionRenderer": {"contents": [
                {"gridChannelRenderer": {"channelId": "UC1", "title": {"simpleText": "One"}}},
                {"channelRenderer": {"channelId": "UC2", "title": {"simpleText": "Two"}, "channelHandleText": {"simpleText": "@two"}}},
                {"gridChannelRenderer": {"channelId": "UC1", "title": {"simpleText": "One again"}}}
            ]}}
        ]}}});
        let channels = parse_subscribed_channels(&resp);
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0].channel_id, "UC1");
        assert_eq!(channels[0].url, "https://www.youtube.com/channel/UC1");
        assert_eq!(channels[1].handle, "@two");
    }
}
