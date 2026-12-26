//! SponsorBlock (`sponsor.ajay.app`): parts of videos the community marked as
//! sponsor, self-promotion, interaction, intro, outro, preview, off-topic
//! music or filler, to skip during playback.
//!
//! Ported from `ytm-rs/src/sponsorblock.rs`, extended to keep each segment's
//! category and to use the full YouTube category list.

use sha2::{Digest, Sha256};

use crate::youtube::models::SponsorSegment;

const API: &str = "https://sponsor.ajay.app/api/skipSegments";

/// Categories fetched by default (the YouTube SponsorBlock category names).
pub const CATEGORIES: &str = r#"["sponsor","selfpromo","interaction","intro","outro","preview","music_offtopic","filler"]"#;

#[derive(serde::Deserialize)]
struct Video {
    #[serde(rename = "videoID")]
    video_id: String,
    segments: Vec<Raw>,
}

#[derive(serde::Deserialize)]
struct Raw {
    segment: [f64; 2],
    #[serde(rename = "actionType")]
    action: String,
    #[serde(default)]
    category: String,
    /// Length of the video the segment was marked on; 0 when unknown.
    #[serde(rename = "videoDuration", default)]
    duration: f64,
}

/// The URL prefix for `video_id`: `API/<first 4 hex digits of sha256(video_id)>`.
pub fn hash_url(video_id: &str) -> String {
    let hash = Sha256::digest(video_id.as_bytes());
    format!("{API}/{:02x}{:02x}", hash[0], hash[1])
}

/// Parses the JSON body of the SponsorBlock API answer into segments, sorted
/// by start time.
pub fn parse_segments(body: &serde_json::Value, video_id: &str) -> Vec<SponsorSegment> {
    let videos: Vec<Video> = serde_json::from_value(body.clone()).unwrap_or_default();
    let mut out: Vec<SponsorSegment> = videos
        .into_iter()
        .filter(|v| v.video_id == video_id)
        .flat_map(|v| v.segments)
        .filter(|s| s.action == "skip" && s.segment[1] > s.segment[0] + 0.5)
        .map(|s| SponsorSegment { start: s.segment[0], end: s.segment[1], category: s.category, video_duration: s.duration })
        .collect();
    out.sort_by(|a, b| a.start.total_cmp(&b.start));
    out
}

/// Whether a segment's length matches the video's actual length.
pub fn segment_fits(seg: &SponsorSegment, duration_secs: f64) -> bool {
    seg.video_duration <= 0.0 || (seg.video_duration - duration_secs).abs() < 3.0
}

/// Fetches the SponsorBlock segments of `video_id`. A 404 (no segments) is an
/// empty list, not an error.
pub async fn segments(http: &reqwest::Client, video_id: &str) -> anyhow::Result<Vec<SponsorSegment>> {
    let url = url::Url::parse_with_params(&hash_url(video_id), [("categories", CATEGORIES), ("actionType", "skip")])?;
    let resp = http.get(url).send().await?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(Vec::new());
    }
    let body: serde_json::Value = resp.error_for_status()?.json().await?;
    Ok(parse_segments(&body, video_id))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hash_prefix_is_first_four_hex_of_sha256() {
        let h = Sha256::digest(b"dQw4w9WgXcQ");
        let expected = format!("https://sponsor.ajay.app/api/skipSegments/{:02x}{:02x}", h[0], h[1]);
        assert_eq!(hash_url("dQw4w9WgXcQ"), expected);
    }

    #[test]
    fn parses_and_sorts_segments() {
        let body = json!([
            {"videoID": "dQw4w9WgXcQ", "segments": [
                {"segment": [30.0, 40.0], "category": "sponsor", "actionType": "skip", "videoDuration": 213.0},
                {"segment": [0.0, 5.0], "category": "intro", "actionType": "skip", "videoDuration": 213.0},
                {"segment": [10.0, 10.2], "category": "sponsor", "actionType": "skip", "videoDuration": 213.0},
                {"segment": [50.0, 51.5], "category": "sponsor", "actionType": "mute", "videoDuration": 213.0}
            ]},
            {"videoID": "other", "segments": [{"segment": [0.0, 100.0], "category": "sponsor", "actionType": "skip", "videoDuration": 100.0}]}
        ]);
        let segs = parse_segments(&body, "dQw4w9WgXcQ");
        assert_eq!(segs.len(), 2);
        assert_eq!((segs[0].start, segs[0].end, segs[0].category.as_str()), (0.0, 5.0, "intro"));
        assert_eq!((segs[1].start, segs[1].end, segs[1].category.as_str()), (30.0, 40.0, "sponsor"));
    }

    #[test]
    fn bad_body_is_empty() {
        assert!(parse_segments(&json!({"not": "a list"}), "x").is_empty());
    }

    #[test]
    fn segment_fits_checks_duration() {
        let seg = SponsorSegment { start: 0.0, end: 5.0, category: "intro".into(), video_duration: 213.0 };
        assert!(segment_fits(&seg, 213.0));
        assert!(segment_fits(&seg, 215.0));
        assert!(!segment_fits(&seg, 300.0));
        let unknown = SponsorSegment { video_duration: 0.0, ..seg };
        assert!(segment_fits(&unknown, 999.0));
    }
}
