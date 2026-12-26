//! Chapters and the most-replayed heatmap, from a WEB `/next` response.
//!
//! Sources, in order of trust:
//! 1. `frameworkUpdates` `macroMarkersListEntity` mutations —
//!    `markerType: MARKER_TYPE_CHAPTERS` / `MARKER_TYPE_HEATMAP`, markers
//!    with `startMillis`/`durationMillis`, chapter `title`, heatmap
//!    `intensityScoreNormalized`, and a `timedMarkerDecorations` entry
//!    labelling the peak "Most replayed".
//! 2. The chapters engagement panel (`macroMarkersListItemRenderer`).
//! 3. `markersMap` `DESCRIPTION_CHAPTERS` (`chapterRenderer`) in the
//!    player overlay.
//! 4. Description timestamps (`0:00 Intro` lines), validated the way
//!    YouTube validates them: first at 0:00, at least three, ascending,
//!    each at least 10 s. Only used when no marker source answered.

use serde_json::Value;

use crate::youtube::models::{Chapter, HeatmapPoint};
use crate::youtube::parse;

/// Chapters + heatmap + peak of one watch response.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Markers {
    pub chapters: Vec<Chapter>,
    pub heatmap: Vec<HeatmapPoint>,
    pub most_replayed_peak_secs: Option<f64>,
}

fn millis(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64().map(|ms| ms / 1000.0),
        Value::String(s) => s.parse::<f64>().ok().map(|ms| ms / 1000.0),
        _ => None,
    }
}

fn marker_title(marker: &Value) -> String {
    let t = parse::runs_text(&marker["title"]);
    if !t.is_empty() {
        return t;
    }
    marker
        .pointer("/title/simpleText")
        .or_else(|| marker.pointer("/title/content"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn marker_thumbnail(marker: &Value) -> Option<String> {
    let thumbs = parse::thumbnails(&marker["thumbnailDetails"]);
    let thumbs = if thumbs.is_empty() { parse::thumbnails(&marker["thumbnail"]) } else { thumbs };
    thumbs.into_iter().max_by_key(|t| t.width).map(|t| t.url).filter(|u| !u.is_empty())
}

/// Every `macroMarkersListEntity` object in the response, wherever the
/// framework-update mutations put it.
fn macro_entities(resp: &Value, out: &mut Vec<Value>) {
    match resp {
        Value::Object(map) => {
            if let Some(entity) = map.get("macroMarkersListEntity") {
                out.push(entity.clone());
            }
            for child in map.values() {
                macro_entities(child, out);
            }
        }
        Value::Array(items) => items.iter().for_each(|x| macro_entities(x, out)),
        _ => {}
    }
}

fn entity_markers(entity: &Value) -> (String, Vec<Value>) {
    // Shapes seen: {markersList:{markerType,markers}}, {markerType,markersList:{markers}},
    // {markersList:{markers}} with the type on a sibling.
    let list = entity.get("markersList").unwrap_or(entity);
    let kind = list
        .get("markerType")
        .or_else(|| entity.get("markerType"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let markers = list.get("markers").and_then(Value::as_array).cloned().unwrap_or_default();
    (kind, markers)
}

fn chapters_from_markers(markers: &[Value]) -> Vec<Chapter> {
    let mut out: Vec<Chapter> = markers
        .iter()
        .filter_map(|m| {
            let start = millis(m.get("startMillis")?)?;
            let title = marker_title(m);
            if title.is_empty() {
                return None;
            }
            Some(Chapter { title, start_secs: start, end_secs: None, thumbnail_url: marker_thumbnail(m) })
        })
        .collect();
    out.sort_by(|a, b| a.start_secs.total_cmp(&b.start_secs));
    out.dedup_by(|a, b| (a.start_secs - b.start_secs).abs() < 0.001);
    out
}

fn heatmap_from_markers(markers: &[Value]) -> Vec<HeatmapPoint> {
    let mut out: Vec<HeatmapPoint> = markers
        .iter()
        .filter_map(|m| {
            let start = millis(m.get("startMillis")?)?;
            let intensity = m.get("intensityScoreNormalized").and_then(Value::as_f64)?;
            let duration = m.get("durationMillis").and_then(millis).unwrap_or(0.0);
            Some(HeatmapPoint {
                start_secs: start,
                duration_secs: duration,
                end_secs: start + duration,
                intensity: intensity.clamp(0.0, 1.0),
            })
        })
        .collect();
    out.sort_by(|a, b| a.start_secs.total_cmp(&b.start_secs));
    out
}

/// The labelled peak ("Most replayed") of a heatmap entity, when the
/// decorations carry one; else the highest-intensity bucket.
fn heatmap_peak(entity: &Value, points: &[HeatmapPoint]) -> Option<f64> {
    fn find_decoration(v: &Value) -> Option<f64> {
        match v {
            Value::Object(map) => {
                if let Some(decorations) = map.get("timedMarkerDecorations").and_then(Value::as_array) {
                    for d in decorations {
                        let label = parse::runs_text(&d["label"]);
                        let label = if label.is_empty() {
                            d.pointer("/label/simpleText").and_then(Value::as_str).unwrap_or_default().to_owned()
                        } else {
                            label
                        };
                        if label.to_lowercase().contains("most replayed") {
                            if let Some(start) = d.get("visibleTimeRangeStartMillis").and_then(millis) {
                                return Some(start);
                            }
                        }
                    }
                }
                map.values().find_map(find_decoration)
            }
            Value::Array(items) => items.iter().find_map(find_decoration),
            _ => None,
        }
    }
    find_decoration(entity).or_else(|| {
        points
            .iter()
            .max_by(|a, b| a.intensity.total_cmp(&b.intensity))
            .filter(|p| p.intensity > 0.0)
            .map(|p| p.start_secs)
    })
}

/// Chapters from the engagement panel's `macroMarkersListItemRenderer`s.
fn chapters_from_panel(resp: &Value) -> Vec<Chapter> {
    fn walk(v: &Value, out: &mut Vec<Chapter>) {
        match v {
            Value::Object(map) => {
                if let Some(item) = map.get("macroMarkersListItemRenderer") {
                    let start = item
                        .pointer("/onTap/watchEndpoint/startTimeSeconds")
                        .and_then(Value::as_f64)
                        .or_else(|| {
                            let label = parse::runs_text(&item["timeDescription"]);
                            parse_timestamp(&label)
                        });
                    let title = marker_title(item);
                    if let (Some(start), false) = (start, title.is_empty()) {
                        out.push(Chapter { title, start_secs: start, end_secs: None, thumbnail_url: marker_thumbnail(item) });
                    }
                    return;
                }
                for child in map.values() {
                    walk(child, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(resp, &mut out);
    out.sort_by(|a, b| a.start_secs.total_cmp(&b.start_secs));
    out.dedup_by(|a, b| (a.start_secs - b.start_secs).abs() < 0.001);
    out
}

/// Chapters from `markersMap` `DESCRIPTION_CHAPTERS` (`chapterRenderer`).
fn chapters_from_markers_map(resp: &Value) -> Vec<Chapter> {
    fn walk(v: &Value, out: &mut Vec<Chapter>) {
        match v {
            Value::Object(map) => {
                if let Some(chapters) = map
                    .get("value")
                    .and_then(|value| value.get("chapters"))
                    .and_then(Value::as_array)
                    .filter(|_| map.get("key").and_then(Value::as_str) == Some("DESCRIPTION_CHAPTERS"))
                {
                    for c in chapters {
                        let r = &c["chapterRenderer"];
                        if let Some(start) = r.get("timeRangeStartMillis").and_then(millis) {
                            let title = marker_title(r);
                            if !title.is_empty() {
                                out.push(Chapter { title, start_secs: start, end_secs: None, thumbnail_url: marker_thumbnail(r) });
                            }
                        }
                    }
                    return;
                }
                for child in map.values() {
                    walk(child, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|x| walk(x, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(resp, &mut out);
    out.sort_by(|a, b| a.start_secs.total_cmp(&b.start_secs));
    out
}

/// `m:ss` / `h:mm:ss` at the start of `text` -> seconds.
fn parse_timestamp(text: &str) -> Option<f64> {
    let token = text.trim().split_whitespace().next()?;
    let parts: Vec<&str> = token.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return None;
    }
    let mut secs = 0f64;
    for (i, part) in parts.iter().enumerate() {
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let n: f64 = part.parse().ok()?;
        if i > 0 && n >= 60.0 {
            return None;
        }
        secs = secs * 60.0 + n;
    }
    Some(secs)
}

/// Chapters from description timestamp lines, YouTube's own rules:
/// first line at 0:00, at least three, ascending, ≥10 s apart.
/// Lines may be `0:00 Title`, `Title 0:00` or `(0:00) Title`.
pub fn chapters_from_description(description: &str, duration_secs: f64) -> Vec<Chapter> {
    let mut out: Vec<Chapter> = Vec::new();
    for line in description.lines() {
        let line = line.trim().trim_start_matches(['-', '•', '*', ' ']);
        // Timestamp first.
        let (start, title) = if let Some(start) = parse_timestamp(line.trim_start_matches('(')) {
            let rest = line
                .trim_start_matches('(')
                .splitn(2, char::is_whitespace)
                .nth(1)
                .unwrap_or_default()
                .trim()
                .trim_start_matches(['-', '–', ':', ')', ' '])
                .trim()
                .to_owned();
            (start, rest)
        } else if let Some((title, stamp)) = line.rsplit_once(char::is_whitespace) {
            match parse_timestamp(stamp.trim_matches(|c| c == '(' || c == ')')) {
                Some(start) => (start, title.trim().trim_end_matches(['-', '–', ':']).trim().to_owned()),
                None => continue,
            }
        } else {
            continue;
        };
        if title.is_empty() || (duration_secs > 0.0 && start >= duration_secs) {
            continue;
        }
        out.push(Chapter { title, start_secs: start, end_secs: None, thumbnail_url: None });
    }
    if out.len() < 3 || out[0].start_secs != 0.0 {
        return Vec::new();
    }
    if out.windows(2).any(|w| w[1].start_secs - w[0].start_secs < 10.0) {
        return Vec::new();
    }
    out
}

/// Fills `end_secs` from the next chapter / the duration.
fn finish_chapters(mut chapters: Vec<Chapter>, duration_secs: f64) -> Vec<Chapter> {
    for i in 0..chapters.len() {
        chapters[i].end_secs = if i + 1 < chapters.len() {
            Some(chapters[i + 1].start_secs)
        } else if duration_secs > chapters[i].start_secs {
            Some(duration_secs)
        } else {
            None
        };
    }
    chapters
}

/// Chapters + heatmap of a `/next` response. `description` and
/// `duration_secs` feed the timestamp fallback and chapter ends.
pub fn parse_markers(resp: &Value, description: &str, duration_secs: f64) -> Markers {
    let mut markers = Markers::default();
    let mut entities = Vec::new();
    macro_entities(resp, &mut entities);
    for entity in &entities {
        let (kind, list) = entity_markers(entity);
        if kind.contains("HEATMAP") && markers.heatmap.is_empty() {
            markers.heatmap = heatmap_from_markers(&list);
            if !markers.heatmap.is_empty() {
                markers.most_replayed_peak_secs = heatmap_peak(entity, &markers.heatmap);
            }
        } else if kind.contains("CHAPTER") && markers.chapters.is_empty() {
            markers.chapters = chapters_from_markers(&list);
        } else if kind.is_empty() {
            // Untyped entity: classify by the fields its markers carry.
            if markers.heatmap.is_empty() && list.iter().any(|m| m.get("intensityScoreNormalized").is_some()) {
                markers.heatmap = heatmap_from_markers(&list);
                markers.most_replayed_peak_secs = heatmap_peak(entity, &markers.heatmap);
            } else if markers.chapters.is_empty() && list.iter().any(|m| !marker_title(m).is_empty()) {
                markers.chapters = chapters_from_markers(&list);
            }
        }
    }
    if markers.chapters.is_empty() {
        markers.chapters = chapters_from_panel(resp);
    }
    if markers.chapters.is_empty() {
        markers.chapters = chapters_from_markers_map(resp);
    }
    if markers.chapters.is_empty() && !description.is_empty() {
        markers.chapters = chapters_from_description(description, duration_secs);
    }
    markers.chapters = finish_chapters(markers.chapters, duration_secs);
    markers
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn next_fixture() -> Value {
        json!({
            "frameworkUpdates": {"entityBatchUpdate": {"mutations": [
                {"payload": {"macroMarkersListEntity": {"markersList": {
                    "markerType": "MARKER_TYPE_CHAPTERS",
                    "markers": [
                        {"startMillis": "0", "durationMillis": "60000", "title": {"simpleText": "Intro"}},
                        {"startMillis": "60000", "durationMillis": "120000", "title": {"runs": [{"text": "Main part"}]},
                         "thumbnailDetails": {"thumbnails": [{"url": "https://i/ch2.jpg", "width": 168, "height": 94}]}}
                    ]
                }}}},
                {"payload": {"macroMarkersListEntity": {"markersList": {
                    "markerType": "MARKER_TYPE_HEATMAP",
                    "markers": [
                        {"startMillis": "0", "durationMillis": "10000", "intensityScoreNormalized": 0.2},
                        {"startMillis": 10000, "durationMillis": 10000, "intensityScoreNormalized": 0.95},
                        {"startMillis": "20000", "durationMillis": "10000", "intensityScoreNormalized": 1.4}
                    ],
                    "timedMarkerDecorations": [
                        {"visibleTimeRangeStartMillis": "10000", "label": {"simpleText": "Most replayed"}}
                    ]
                }}}}
            ]}}
        })
    }

    #[test]
    fn parses_chapters_and_heatmap_entities() {
        let m = parse_markers(&next_fixture(), "", 300.0);
        assert_eq!(m.chapters.len(), 2);
        assert_eq!(m.chapters[0].title, "Intro");
        assert_eq!(m.chapters[0].end_secs, Some(60.0));
        assert_eq!(m.chapters[1].start_secs, 60.0);
        assert_eq!(m.chapters[1].end_secs, Some(300.0));
        assert_eq!(m.chapters[1].thumbnail_url.as_deref(), Some("https://i/ch2.jpg"));
        assert_eq!(m.heatmap.len(), 3);
        assert_eq!(m.heatmap[1].intensity, 0.95);
        assert_eq!(m.heatmap[2].intensity, 1.0, "clamped");
        assert_eq!(m.most_replayed_peak_secs, Some(10.0));
    }

    #[test]
    fn parses_panel_and_markers_map_chapters() {
        let panel = json!({"engagementPanels": [{"engagementPanelSectionListRenderer": {
            "panelIdentifier": "engagement-panel-macro-markers-description-chapters",
            "content": {"sectionListRenderer": {"contents": [{"macroMarkersListRenderer": {"contents": [
                {"macroMarkersListItemRenderer": {"title": {"runs": [{"text": "Start"}]}, "timeDescription": {"simpleText": "0:00"},
                    "onTap": {"watchEndpoint": {"startTimeSeconds": 0}}}},
                {"macroMarkersListItemRenderer": {"title": {"runs": [{"text": "Later"}]}, "timeDescription": {"simpleText": "2:30"}}}
            ]}}]}}
        }}]});
        let m = parse_markers(&panel, "", 0.0);
        assert_eq!(m.chapters.iter().map(|c| c.start_secs).collect::<Vec<_>>(), vec![0.0, 150.0]);

        let map = json!({"playerOverlays": {"playerOverlayRenderer": {"decoratedPlayerBarRenderer": {"playerBar": {
            "multiMarkersPlayerBarRenderer": {"markersMap": [
                {"key": "DESCRIPTION_CHAPTERS", "value": {"chapters": [
                    {"chapterRenderer": {"title": {"simpleText": "A"}, "timeRangeStartMillis": 0}},
                    {"chapterRenderer": {"title": {"simpleText": "B"}, "timeRangeStartMillis": 45000}}
                ]}}
            ]}
        }}}}});
        let m = parse_markers(&map, "", 90.0);
        assert_eq!(m.chapters.len(), 2);
        assert_eq!(m.chapters[1].end_secs, Some(90.0));
    }

    #[test]
    fn description_timestamps_fallback_with_youtube_rules() {
        let desc = "About this video\n0:00 Intro\n1:30 - Middle part\n12:05 Ending\nLinks below";
        let chapters = chapters_from_description(desc, 900.0);
        assert_eq!(chapters.len(), 3);
        assert_eq!(chapters[1].title, "Middle part");
        assert_eq!(chapters[2].start_secs, 725.0);
        // Not starting at 0:00, too few, or too close: no chapters.
        assert!(chapters_from_description("0:10 A\n1:00 B\n2:00 C", 900.0).is_empty());
        assert!(chapters_from_description("0:00 A\n1:00 B", 900.0).is_empty());
        assert!(chapters_from_description("0:00 A\n0:05 B\n1:00 C", 900.0).is_empty());
        assert!(chapters_from_description("no stamps here", 900.0).is_empty());
    }

    #[test]
    fn empty_response_is_empty() {
        let m = parse_markers(&json!({}), "", 0.0);
        assert!(m.chapters.is_empty() && m.heatmap.is_empty() && m.most_replayed_peak_secs.is_none());
    }
}
