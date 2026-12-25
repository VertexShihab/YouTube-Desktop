//! The subscriptions feed (`FEsubscriptions`), signed in only.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::Video;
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
}
