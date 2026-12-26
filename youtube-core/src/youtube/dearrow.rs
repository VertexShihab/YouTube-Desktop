//! DeArrow (`sponsor.ajay.app/api/branding`): community titles and
//! thumbnail timestamps that replace clickbait. Opt-in only — nothing
//! here runs unless the frontend setting asks for it, and the request
//! goes through the backend so the renderer needs no CSP exception
//! for sponsor.ajay.app.

use serde_json::Value;

use crate::youtube::error::YtError;
use crate::youtube::models::{DearrowBranding, DearrowTitle};

const API: &str = "https://sponsor.ajay.app/api/branding";

/// Parses a DeArrow branding answer. The top pick is the first
/// non-original title / thumbnail; originals stay listed so the UI
/// can show what was replaced.
pub fn parse_branding(body: &Value, video_id: &str) -> DearrowBranding {
    let titles: Vec<DearrowTitle> = body
        .get("titles")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|t| {
                    let title = t.get("title").and_then(Value::as_str)?.to_owned();
                    Some(DearrowTitle {
                        title,
                        original: t.get("original").and_then(Value::as_bool).unwrap_or(false),
                        locked: t.get("locked").and_then(Value::as_bool).unwrap_or(false),
                        votes: t.get("votes").and_then(Value::as_i64).unwrap_or(0),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let thumbnail_timestamp = body
        .get("thumbnails")
        .and_then(Value::as_array)
        .and_then(|list| {
            list.iter()
                .find(|t| !t.get("original").and_then(Value::as_bool).unwrap_or(false))
                .and_then(|t| t.get("timestamp").and_then(Value::as_f64))
        });
    DearrowBranding {
        video_id: video_id.to_owned(),
        title: titles.iter().find(|t| !t.original).map(|t| t.title.clone()),
        thumbnail_timestamp,
        titles,
        random_time: body.get("randomTime").and_then(Value::as_f64),
        video_duration: body.get("videoDuration").and_then(Value::as_f64),
    }
}

/// Fetches DeArrow branding for `video_id`. A 404 (nothing submitted)
/// is an empty branding, not an error.
pub async fn branding(http: &reqwest::Client, video_id: &str) -> Result<DearrowBranding, YtError> {
    let video_id = video_id.trim();
    if video_id.is_empty() || !video_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(YtError::Other("bad video id".into()));
    }
    let url = url::Url::parse_with_params(API, [("videoID", video_id)])
        .map_err(|e| YtError::Other(format!("dearrow url: {e}")))?;
    let resp = http.get(url).send().await?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(DearrowBranding { video_id: video_id.to_owned(), ..Default::default() });
    }
    if !resp.status().is_success() {
        return Err(YtError::Http(resp.status().as_u16(), "dearrow branding".into()));
    }
    let body: Value = resp.json().await.map_err(|e| YtError::Parse(format!("dearrow: {e}")))?;
    Ok(parse_branding(&body, video_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_branding_and_picks_community_title() {
        let body = json!({
            "titles": [
                {"title": "Honest title", "original": false, "votes": 12, "locked": false, "UUID": "a"},
                {"title": "YOU WON'T BELIEVE", "original": true, "votes": 0, "locked": false, "UUID": "b"}
            ],
            "thumbnails": [
                {"timestamp": 42.5, "original": false, "votes": 3, "locked": false, "UUID": "c"}
            ],
            "randomTime": 10.0,
            "videoDuration": 600.0
        });
        let b = parse_branding(&body, "vid1");
        assert_eq!(b.title.as_deref(), Some("Honest title"));
        assert_eq!(b.thumbnail_timestamp, Some(42.5));
        assert_eq!(b.titles.len(), 2);
        assert!(b.titles[1].original);
    }

    #[test]
    fn empty_branding_has_no_pick() {
        let b = parse_branding(&json!({"titles": [], "thumbnails": []}), "vid1");
        assert!(b.title.is_none() && b.thumbnail_timestamp.is_none());
    }
}
