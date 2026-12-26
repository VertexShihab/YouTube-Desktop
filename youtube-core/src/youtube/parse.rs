//! Small helpers to read YouTube's renderer JSON safely.
//!
//! YouTube sends text either as `{"simpleText": "..."}` or as
//! `{"runs": [{"text": "..."}]}`, thumbnails with `//` URLs, and numbers
//! formatted for humans ("1.2M views", "1,234 views"). Nothing here panics on a
//! missing or wrongly-typed field.

use serde_json::Value;

use crate::youtube::models::{Channel, Playlist, Thumbnail, Video};

/// The text of a YouTube text node (`simpleText`, `runs[].text`, or
/// `content` as the newer view-model shape uses). Missing → `""`.
pub fn runs_text(node: &Value) -> String {
    if let Some(s) = node.as_str() {
        return s.to_owned();
    }
    if let Some(s) = node.get("simpleText").and_then(Value::as_str) {
        return s.to_owned();
    }
    if let Some(s) = node.get("content").and_then(Value::as_str) {
        return s.to_owned();
    }
    if let Some(runs) = node.get("runs").and_then(Value::as_array) {
        let mut out = String::new();
        for r in runs {
            if let Some(t) = r.get("text").and_then(Value::as_str) {
                out.push_str(t);
            }
        }
        return out;
    }
    String::new()
}

/// Normalize a protocol-relative or bare URL to `https://`.
pub fn absolute_url(url: &str) -> String {
    let u = url.trim();
    if u.starts_with("//") {
        format!("https:{u}")
    } else if u.starts_with("http://") || u.starts_with("https://") {
        u.to_owned()
    } else if u.is_empty() {
        String::new()
    } else {
        format!("https://{u}")
    }
}

/// The thumbnails array of a renderer (`thumbnails: [{url,width,height}]`),
/// with URLs normalized. Missing → empty.
pub fn thumbnails(node: &Value) -> Vec<Thumbnail> {
    let list = node.get("thumbnails").and_then(Value::as_array).cloned().unwrap_or_default();
    list.iter()
        .filter_map(|t| {
            let url = absolute_url(t.get("url").and_then(Value::as_str)?);
            if url.is_empty() {
                return None;
            }
            Some(Thumbnail {
                url,
                width: t.get("width").and_then(Value::as_u64).unwrap_or(0) as u32,
                height: t.get("height").and_then(Value::as_u64).unwrap_or(0) as u32,
            })
        })
        .collect()
}

/// The thumbnails of a renderer that nests them under `thumbnail.thumbnails`
/// (e.g. `videoRenderer.thumbnail`). Missing → empty.
pub fn thumbnails_of(node: &Value) -> Vec<Thumbnail> {
    thumbnails(&node["thumbnail"])
}

/// Thumbnails from a view-model `sources` array (`[{url,width,height}]`).
/// Missing → empty.
pub fn sources_thumbnails(node: &Value) -> Vec<Thumbnail> {
    node.as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|t| {
                    let url = absolute_url(t.get("url").and_then(Value::as_str)?);
                    if url.is_empty() {
                        return None;
                    }
                    Some(Thumbnail { url, width: t["width"].as_u64().unwrap_or(0) as u32, height: t["height"].as_u64().unwrap_or(0) as u32 })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// First non-empty thumbnail list found at any of `paths` (JSON pointers
/// to a `sources` or `thumbnails` array) inside `node`.
fn thumbnails_at(node: &Value, paths: &[&str]) -> Vec<Thumbnail> {
    for path in paths {
        if let Some(list) = node.pointer(path) {
            let thumbs = sources_thumbnails(list);
            if !thumbs.is_empty() {
                return thumbs;
            }
        }
    }
    Vec::new()
}

/// A classic renderer's thumbnails, whichever shape it carries:
/// `thumbnail.thumbnails` (classic), `thumbnail.sources` (newer
/// view-model-ish), or `thumbnail.thumbnailViewModel.image.sources`.
pub fn renderer_thumbnails(node: &Value) -> Vec<Thumbnail> {
    let classic = thumbnails_of(node);
    if !classic.is_empty() {
        return classic;
    }
    thumbnails_at(node, &["/thumbnail/sources", "/thumbnail/thumbnailViewModel/image/sources", "/thumbnailViewModel/image/sources"])
}

/// The bare video id inside a `shortsLockupViewModel.entityId`. Real
/// payloads glue a prefix on (`shortsshelfitem<id>`,
/// `shorts-shelf-item-<id>`); the id itself is the tail. Anything that
/// does not look like a video id after stripping is returned as-is so
/// the caller can still decide.
pub fn shorts_entity_video_id(entity_id: &str) -> String {
    for prefix in ["shorts-shelf-item-", "shortsshelfitem"] {
        if let Some(rest) = entity_id.strip_prefix(prefix) {
            if !rest.is_empty() {
                return rest.to_owned();
            }
        }
    }
    entity_id.to_owned()
}

/// True when `id` is shaped like a YouTube video id (the charset and a
/// plausible length), so a derived ytimg URL is worth building.
pub fn is_video_id(id: &str) -> bool {
    (6..=20).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Derived ytimg thumbnail for a video whose renderer carried none:
/// the portrait cover for a Short (`sardefault`, the renderer falls
/// back through `oardefault`/`hq720`/`hqdefault` if it 404s), the
/// landscape `hqdefault` otherwise. Empty for a non-video id.
pub fn derived_thumbnails(id: &str, is_short: bool) -> Vec<Thumbnail> {
    if !is_video_id(id) {
        return Vec::new();
    }
    if is_short {
        vec![Thumbnail { url: format!("https://i.ytimg.com/vi/{id}/sardefault.jpg"), width: 405, height: 720 }]
    } else {
        vec![Thumbnail { url: format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg"), width: 480, height: 360 }]
    }
}

/// `thumbs` when the renderer gave some, else the derived ytimg thumb.
fn or_derived(thumbs: Vec<Thumbnail>, id: &str, is_short: bool) -> Vec<Thumbnail> {
    if thumbs.is_empty() {
        derived_thumbnails(id, is_short)
    } else {
        thumbs
    }
}

/// First numeric value found under `key` anywhere inside `node` (depth-first).
fn first_number(node: &Value, key: &str) -> Option<f64> {
    match node {
        Value::Object(map) => {
            if let Some(n) = map.get(key).and_then(Value::as_f64) {
                return Some(n);
            }
            map.values().find_map(|v| first_number(v, key))
        }
        Value::Array(items) => items.iter().find_map(|v| first_number(v, key)),
        _ => None,
    }
}

/// How much of a video was already watched (0..1), from a resume-playback
/// overlay anywhere inside the item: the classic
/// `thumbnailOverlayResumePlaybackRenderer.percentDurationWatched`, or a
/// lockup progress bar's `startPercent` (`progressBarViewModel` /
/// `thumbnailOverlayProgressBarViewModel`). Both are percents, 0-100.
pub fn resume_progress(node: &Value) -> Option<f64> {
    let percent = first_number(node, "percentDurationWatched").or_else(|| first_number(node, "startPercent"))?;
    if percent.is_finite() {
        Some((percent / 100.0).clamp(0.0, 1.0))
    } else {
        None
    }
}

/// Avatar thumbnails under one avatar-shaped node, whichever nesting
/// it carries: `thumbnail.thumbnails` (classic), `image.sources`
/// (view model), or the bare `thumbnails` / `sources` arrays.
fn avatar_node_thumbnails(node: &Value) -> Vec<Thumbnail> {
    for path in ["/thumbnail", "/image", ""] {
        let Some(n) = node.pointer(path) else { continue };
        let thumbs = thumbnails(n);
        if !thumbs.is_empty() {
            return thumbs;
        }
        if let Some(sources) = n.get("sources") {
            let thumbs = sources_thumbnails(sources);
            if !thumbs.is_empty() {
                return thumbs;
            }
        }
    }
    Vec::new()
}

/// Deep search for a channel avatar anywhere inside one item: any
/// `avatarViewModel`, `decoratedAvatarViewModel`,
/// `channelThumbnailWithLinkRenderer`, `channelThumbnail` or
/// `ownerThumbnail` node, at any wrapper depth. Real payloads move
/// the avatar between wrappers (richItem content, history lockups
/// whose metadata image is a bare decorated avatar, compact items
/// with a direct channelThumbnail); reading only the two known
/// paths left those cards with an initial-letter disc while the
/// avatar sat elsewhere in the same item. Only avatar-shaped keys
/// match, so the video's own thumbnail is never picked up.
fn deep_channel_thumbnails(node: &Value, depth: u32) -> Vec<Thumbnail> {
    if depth > 8 {
        return Vec::new();
    }
    match node {
        Value::Object(map) => {
            for key in [
                "avatarViewModel",
                "decoratedAvatarViewModel",
                "channelThumbnailWithLinkRenderer",
                "channelThumbnail",
                "ownerThumbnail",
            ] {
                if let Some(child) = map.get(key) {
                    // decoratedAvatarViewModel wraps the real avatar
                    // one level down (`.avatar.avatarViewModel`), and
                    // sometimes carries the image directly.
                    let thumbs = avatar_node_thumbnails(child);
                    if !thumbs.is_empty() {
                        return thumbs;
                    }
                    let thumbs = deep_channel_thumbnails(child, depth + 1);
                    if !thumbs.is_empty() {
                        return thumbs;
                    }
                }
            }
            for child in map.values() {
                let thumbs = deep_channel_thumbnails(child, depth + 1);
                if !thumbs.is_empty() {
                    return thumbs;
                }
            }
            Vec::new()
        }
        Value::Array(items) => items
            .iter()
            .map(|item| deep_channel_thumbnails(item, depth + 1))
            .find(|thumbs| !thumbs.is_empty())
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

/// The channel avatar thumbnails of a classic renderer
/// (`channelThumbnailSupportedRenderers.channelThumbnailWithLinkRenderer`),
/// falling back to a deep avatar search of the whole item.
fn classic_channel_thumbnails(r: &Value) -> Vec<Thumbnail> {
    for path in [
        "/channelThumbnailSupportedRenderers/channelThumbnailWithLinkRenderer/thumbnail",
        "/channelThumbnailWithLinkRenderer/thumbnail",
        "/channelThumbnail/thumbnail",
        "/channelThumbnail",
    ] {
        if let Some(t) = r.pointer(path) {
            let thumbs = avatar_node_thumbnails(t);
            if !thumbs.is_empty() {
                return thumbs;
            }
        }
    }
    deep_channel_thumbnails(r, 0)
}

/// The channel avatar thumbnails of a lockup's metadata image
/// (`avatarViewModel`, possibly under `decoratedAvatarViewModel.avatar`),
/// falling back to a deep avatar search of the whole lockup.
fn lockup_channel_thumbnails(md: &Value, whole: &Value) -> Vec<Thumbnail> {
    for path in [
        "/image/avatarViewModel/image/sources",
        "/image/decoratedAvatarViewModel/avatar/avatarViewModel/image/sources",
        "/image/decoratedAvatarViewModel/avatar/image/sources",
        "/image/decoratedAvatarViewModel/image/sources",
        "/image/image/sources",
        "/image/sources",
    ] {
        if let Some(sources) = md.pointer(path) {
            let thumbs = sources_thumbnails(sources);
            if !thumbs.is_empty() {
                return thumbs;
            }
        }
    }
    deep_channel_thumbnails(whole, 0)
}

/// Pick a thumbnail URL from a list: the one closest to `want_width`, else the
/// largest, else empty.
pub fn best_thumb(thumbs: &[Thumbnail], want_width: u32) -> String {
    if thumbs.is_empty() {
        return String::new();
    }
    thumbs
        .iter()
        .min_by_key(|t| (t.width as i64 - want_width as i64).abs())
        .map(|t| t.url.clone())
        .unwrap_or_default()
}

/// Parse a human duration label (`H:MM:SS`, `M:SS`, `SS`) into seconds.
/// Live labels or empty strings → 0.
pub fn duration_secs(label: &str) -> u64 {
    let parts: Vec<&str> = label.trim().split(':').collect();
    match parts.as_slice() {
        [h, m, s] => {
            let h: u64 = h.parse().unwrap_or(0);
            let m: u64 = m.parse().unwrap_or(0);
            let s: u64 = s.parse().unwrap_or(0);
            h * 3600 + m * 60 + s
        }
        [m, s] => {
            let m: u64 = m.parse().unwrap_or(0);
            let s: u64 = s.parse().unwrap_or(0);
            m * 60 + s
        }
        [s] => s.parse().unwrap_or(0),
        _ => 0,
    }
}

/// Parse a human view/like count ("1.2M views", "1,234 views", "123K", "12K",
/// "1.2B", "1.234.567 views") into a number. Unknown → `None`.
pub fn parse_count(label: &str) -> Option<u64> {
    let text = label.trim();
    if text.is_empty() {
        return None;
    }
    // Find the first token that looks like a number with optional K/M/B suffix.
    for token in text.split_whitespace() {
        let t = token.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != ',');
        if t.is_empty() {
            continue;
        }
        let (num_part, suffix) = match t.chars().last() {
            Some(c) if c.eq_ignore_ascii_case(&'k') => (&t[..t.len() - 1], 1_000u64),
            Some(c) if c.eq_ignore_ascii_case(&'m') => (&t[..t.len() - 1], 1_000_000u64),
            Some(c) if c.eq_ignore_ascii_case(&'b') => (&t[..t.len() - 1], 1_000_000_000u64),
            _ => (t, 1u64),
        };
        if !num_part.chars().any(|c| c.is_ascii_digit()) {
            continue;
        }
        // "1.234.567" (dots as thousand separators) vs "1.2" (decimal).
        let cleaned = if num_part.contains(',') {
            num_part.replace(',', "")
        } else if num_part.matches('.').count() > 1 {
            num_part.replace('.', "")
        } else {
            num_part.to_owned()
        };
        if let Ok(v) = cleaned.parse::<f64>() {
            if v.is_finite() && v >= 0.0 {
                return Some((v * suffix as f64).round() as u64);
            }
        }
    }
    None
}

/// First string value found under `key` anywhere inside `node` (depth-first,
/// declaration order). Used for continuation tokens.
pub fn first_string(node: &Value, key: &str) -> Option<String> {
    match node {
        Value::Object(map) => {
            if let Some(Value::String(s)) = map.get(key) {
                if !s.is_empty() {
                    return Some(s.clone());
                }
            }
            for v in map.values() {
                if let Some(s) = first_string(v, key) {
                    return Some(s);
                }
            }
            None
        }
        Value::Array(items) => items.iter().find_map(|v| first_string(v, key)),
        _ => None,
    }
}

/// All string values found under `key`, depth-first.
pub fn all_strings(node: &Value, key: &str) -> Vec<String> {
    fn walk(node: &Value, key: &str, out: &mut Vec<String>) {
        match node {
            Value::Object(map) => {
                if let Some(Value::String(s)) = map.get(key) {
                    if !s.is_empty() {
                        out.push(s.clone());
                    }
                }
                for v in map.values() {
                    walk(v, key, out);
                }
            }
            Value::Array(items) => items.iter().for_each(|v| walk(v, key, out)),
            _ => {}
        }
    }
    let mut out = Vec::new();
    walk(node, key, &mut out);
    out
}

/// The text of a `text`-style node that may be either a string or an object
/// with `content` / `simpleText` / `runs` (the view-model shapes).
pub fn text_of(node: &Value) -> String {
    node.as_str().map(str::to_owned).unwrap_or_else(|| runs_text(node))
}

/// The channel id and name from a classic renderer's byline/owner text.
fn channel_from_runs(node: &Value) -> (String, String) {
    let mut id = String::new();
    let mut name = String::new();
    for r in node.get("runs").and_then(Value::as_array).into_iter().flatten() {
        if name.is_empty() {
            if let Some(t) = r.get("text").and_then(Value::as_str) {
                name = t.to_owned();
            }
        }
        if id.is_empty() {
            if let Some(b) = r.pointer("/navigationEndpoint/browseEndpoint/browseId").and_then(Value::as_str) {
                id = b.to_owned();
            }
        }
    }
    (id, name)
}

/// The length text of a classic renderer (`lengthText` or a thumbnail overlay).
fn length_text(node: &Value) -> String {
    let direct = runs_text(&node["lengthText"]);
    if !direct.is_empty() {
        return direct;
    }
    if let Some(overlays) = node.get("thumbnailOverlays").and_then(Value::as_array) {
        for o in overlays {
            let t = runs_text(&o["thumbnailOverlayTimeStatusRenderer"]["text"]);
            if !t.is_empty() {
                return t;
            }
        }
    }
    String::new()
}


/// Live right now, from the shapes real payloads use: a LIVE badge
/// (metadataBadgeRenderer label/style, thumbnail overlay time
/// status LIVE, lockup thumbnail badge text "LIVE") or a
/// watching-now view text. Substring-matching the whole renderer
/// for "LIVE" both missed badge-text shapes and could fire on a
/// title; a live video also carries an elapsed-duration badge,
/// which is why cards showed LIVE + duration together.
fn badge_is_live(node: &Value) -> bool {
    fn text_is_live(t: &str) -> bool {
        let t = t.trim();
        t.eq_ignore_ascii_case("live") || t.to_lowercase().contains("watching")
    }
    for b in node.get("badges").and_then(Value::as_array).into_iter().flatten() {
        let m = &b["metadataBadgeRenderer"];
        if text_is_live(&runs_text(&m["label"]))
            || m["style"].as_str().is_some_and(|st| st.contains("LIVE"))
        {
            return true;
        }
    }
    for o in node.get("thumbnailOverlays").and_then(Value::as_array).into_iter().flatten() {
        let t = &o["thumbnailOverlayTimeStatusRenderer"];
        if text_is_live(&runs_text(&t["text"]))
            || t["style"].as_str().is_some_and(|st| st.eq_ignore_ascii_case("LIVE"))
        {
            return true;
        }
    }
    false
}

/// Parses a classic `videoRenderer` (search, home classic) into [`Video`].
pub fn parse_video_renderer(r: &Value) -> Option<Video> {
    let id = r.get("videoId").and_then(Value::as_str)?.to_owned();
    if id.is_empty() {
        return None;
    }
    let (channel_id, channel_name) = {
        let (id1, n1) = channel_from_runs(&r["ownerText"]);
        let (id2, n2) = channel_from_runs(&r["longBylineText"]);
        let (id3, n3) = channel_from_runs(&r["shortBylineText"]);
        (
            if !id1.is_empty() { id1 } else if !id2.is_empty() { id2 } else { id3 },
            if !n1.is_empty() { n1 } else if !n2.is_empty() { n2 } else { n3 },
        )
    };
    let view_text = runs_text(&r["viewCountText"]);
    let is_live = view_text.to_lowercase().contains("watching") || badge_is_live(r);
    let snippet = r
        .get("detailedMetadataSnippets")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .map(|s| runs_text(&s["snippetText"]))
        .or_else(|| r.get("descriptionSnippet").map(runs_text))
        .unwrap_or_default();
    Some(Video {
        thumbnails: or_derived(renderer_thumbnails(r), &id, false),
        id,
        title: runs_text(&r["title"]),
        channel_id,
        channel_name,
        duration_secs: if is_live { 0 } else { duration_secs(&length_text(r)) },
        view_count: parse_count(&view_text),
        published_time: runs_text(&r["publishedTimeText"]),
        description: snippet,
        is_live,
        is_short: false,
        channel_thumbnails: classic_channel_thumbnails(r),
        resume_progress: resume_progress(r),
    })
}

/// Parses a `compactVideoRenderer` (search in the ANDROID client, related) into [`Video`].
pub fn parse_compact_video_renderer(r: &Value) -> Option<Video> {
    let id = r.get("videoId").and_then(Value::as_str)?.to_owned();
    if id.is_empty() {
        return None;
    }
    let (channel_id, channel_name) = {
        let (id1, n1) = channel_from_runs(&r["shortBylineText"]);
        let (id2, n2) = channel_from_runs(&r["longBylineText"]);
        (
            if !id1.is_empty() { id1 } else { id2 },
            if !n1.is_empty() { n1 } else { n2 },
        )
    };
    let view_text = runs_text(&r["viewCountText"]);
    let is_live = view_text.to_lowercase().contains("watching") || badge_is_live(r);
    Some(Video {
        thumbnails: or_derived(renderer_thumbnails(r), &id, false),
        id,
        title: runs_text(&r["title"]),
        channel_id,
        channel_name,
        duration_secs: if is_live { 0 } else { duration_secs(&length_text(r)) },
        view_count: parse_count(&view_text),
        published_time: runs_text(&r["publishedTimeText"]),
        description: String::new(),
        is_live,
        is_short: false,
        channel_thumbnails: classic_channel_thumbnails(r),
        resume_progress: resume_progress(r),
    })
}

/// Parses a `lockupViewModel` (the newer related/watch-next and search item shape)
/// into [`Video`].
pub fn parse_lockup_view_model(l: &Value) -> Option<Video> {
    let content_id = l.get("contentId").and_then(Value::as_str)?;
    let content_type = l.get("contentType").and_then(Value::as_str).unwrap_or("");
    if !content_type.contains("VIDEO") || content_type.contains("PLAYLIST") || content_type.contains("PODCAST") {
        return None;
    }
    let md = &l["metadata"]["lockupMetadataViewModel"];
    let title = text_of(&md["title"]);
    if title.is_empty() && content_id.is_empty() {
        return None;
    }
    // Thumbnails: contentImage.thumbnailViewModel.image.sources, or the
    // collection shape the home feed now uses
    // (contentImage.collectionThumbnailViewModel.primaryThumbnail.…).
    // Reading only the first shape left home cards thumbnail-less.
    let thumbnails: Vec<Thumbnail> = or_derived(
        thumbnails_at(
            l,
            &[
                "/contentImage/thumbnailViewModel/image/sources",
                "/contentImage/collectionThumbnailViewModel/primaryThumbnail/thumbnailViewModel/image/sources",
                "/contentImage/primaryThumbnail/thumbnailViewModel/image/sources",
                "/contentImage/collectionThumbnailViewModel/thumbnailViewModel/image/sources",
            ],
        ),
        content_id,
        false,
    );
    // Duration: a thumbnailBadgeViewModel text that looks like a duration.
    let mut duration = 0u64;
    let mut badge_live = false;
    let overlays_node = l
        .pointer("/contentImage/thumbnailViewModel/overlays")
        .or_else(|| l.pointer("/contentImage/collectionThumbnailViewModel/primaryThumbnail/thumbnailViewModel/overlays"))
        .or_else(|| l.pointer("/contentImage/primaryThumbnail/thumbnailViewModel/overlays"));
    if let Some(overlays) = overlays_node.and_then(Value::as_array) {
        for o in overlays {
            for b in o.pointer("/thumbnailBottomOverlayViewModel/badges").and_then(Value::as_array).into_iter().flatten() {
                if let Some(t) = b.pointer("/thumbnailBadgeViewModel/text").and_then(Value::as_str) {
                    if t.trim().eq_ignore_ascii_case("live") {
                        badge_live = true;
                    } else if t.contains(':') && t.chars().all(|c| c.is_ascii_digit() || c == ':') {
                        duration = duration_secs(t);
                    }
                }
            }
        }
    }
    // Metadata rows: first row = channel, later rows = views/age.
    let rows = md.pointer("/metadata/contentMetadataViewModel/metadataRows").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut channel_name = String::new();
    if let Some(parts) = rows.first().and_then(|r| r.get("metadataParts")).and_then(Value::as_array) {
        channel_name = parts.iter().map(|p| text_of(&p["text"])).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    }
    let mut view_count = None;
    let mut published_time = String::new();
    for row in rows.iter().skip(1) {
        let texts: Vec<String> = row.get("metadataParts").and_then(Value::as_array).map(|a| a.iter().map(|p| text_of(&p["text"])).collect()).unwrap_or_default();
        for t in texts {
            if view_count.is_none() && parse_count(&t).is_some() && (t.contains("view") || t.contains("K") || t.contains("M") || t.contains("B") || t.chars().all(|c| c.is_ascii_digit() || c == ',')) {
                view_count = parse_count(&t);
            } else if published_time.is_empty() && (t.contains("ago") || t.len() <= 16) {
                published_time = t;
            }
        }
    }
    // Channel id from any browseEndpoint in the metadata.
    let channel_id = first_string(&md["image"], "browseId").unwrap_or_default();
    let is_live = badge_live
        || published_time.to_lowercase().contains("watching")
        || rows.iter().any(|row| {
            row.get("metadataParts").and_then(Value::as_array).is_some_and(|parts| {
                parts.iter().any(|part| text_of(&part["text"]).to_lowercase().contains("watching"))
            })
        });
    if is_live {
        duration = 0;
    }
    Some(Video {
        id: content_id.to_owned(),
        title,
        channel_id,
        channel_name,
        thumbnails,
        duration_secs: duration,
        view_count,
        published_time,
        description: String::new(),
        is_live,
        is_short: false,
        channel_thumbnails: lockup_channel_thumbnails(md, l),
        resume_progress: resume_progress(l),
    })
}

/// Parses a `reelItemRenderer` / `shortsLockupViewModel` into a short [`Video`].
pub fn parse_shorts_item(r: &Value) -> Option<Video> {
    if let Some(reel) = r.get("reelItemRenderer") {
        let id = reel.get("videoId").and_then(Value::as_str)?.to_owned();
        return Some(Video {
            thumbnails: or_derived(renderer_thumbnails(reel), &id, true),
            id,
            title: runs_text(&reel["headline"]),
            duration_secs: duration_secs(&runs_text(&reel["lengthText"])),
            view_count: parse_count(&runs_text(&reel["viewCountText"])),
            is_short: true,
            resume_progress: resume_progress(reel),
            ..Default::default()
        });
    }
    if let Some(lockup) = r.get("shortsLockupViewModel") {
        // entityId is NOT the video id ("shortsshelfitem<id>"); only the
        // stripped tail is. Prefer the tap endpoint's real videoId.
        let id = lockup
            .pointer("/onTap/innertubeCommand/reelWatchEndpoint/videoId")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .or_else(|| lockup.get("entityId").and_then(Value::as_str).map(shorts_entity_video_id))?;
        let title = lockup.pointer("/overlayMetadata/primaryText/content").and_then(Value::as_str).unwrap_or_default().to_owned();
        // Real payloads put the cover at
        // thumbnailViewModel.thumbnailViewModel.image.sources (home /
        // search shelves) or thumbnail.sources (channel Shorts tab);
        // thumbnail.thumbnailViewModel.… was the only shape read before,
        // which parsed every Short thumbnail-less (black cards).
        let thumbnails = or_derived(
            thumbnails_at(
                lockup,
                &[
                    "/thumbnailViewModel/thumbnailViewModel/image/sources",
                    "/thumbnail/thumbnailViewModel/image/sources",
                    "/thumbnail/sources",
                    "/thumbnailViewModel/image/sources",
                    "/onTap/innertubeCommand/reelWatchEndpoint/thumbnail/thumbnails",
                ],
            ),
            &id,
            true,
        );
        // Views: overlayMetadata.secondaryText ("1.2M views").
        let view_count = parse_count(&text_of(&lockup["overlayMetadata"]["secondaryText"]));
        return Some(Video { id, title, thumbnails, view_count, is_short: true, resume_progress: resume_progress(lockup), ..Default::default() });
    }
    None
}

/// Parses a `channelRenderer` into [`Channel`].
pub fn parse_channel_renderer(r: &Value) -> Option<Channel> {
    let id = r.get("channelId").and_then(Value::as_str)?.to_owned();
    Some(Channel {
        id,
        title: runs_text(&r["title"]),
        thumbnails: renderer_thumbnails(r),
        subscribers: runs_text(&r["subscriberCountText"]),
        handle: runs_text(&r["channelHandleText"]),
        description: runs_text(&r["descriptionSnippet"]),
    })
}

/// Parses a `playlistRenderer` (search / channel playlists) into [`Playlist`].
pub fn parse_playlist_renderer(r: &Value) -> Option<Playlist> {
    let id = r.get("playlistId").and_then(Value::as_str)?.to_owned();
    let count_text = runs_text(&r["videoCountText"]);
    Some(Playlist {
        id,
        title: runs_text(&r["title"]),
        thumbnails: renderer_thumbnails(r),
        video_count: count_text.chars().filter(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0),
        author: runs_text(&r["shortBylineText"]),
    })
}

/// Parses a `gridPlaylistRenderer` into [`Playlist`]. The count rides
/// in `videoCountText` or the thumbnail overlay badge ("4 videos").
pub fn parse_grid_playlist_renderer(r: &Value) -> Option<Playlist> {
    let id = r.get("playlistId").and_then(Value::as_str)?.to_owned();
    let mut count_text = runs_text(&r["videoCountText"]);
    if count_text.is_empty() {
        if let Some(overlays) = r.get("thumbnailOverlays").and_then(Value::as_array) {
            for o in overlays {
                let t = runs_text(&o["thumbnailOverlayBottomPanelRenderer"]["text"]);
                if t.to_lowercase().contains("video") {
                    count_text = t;
                    break;
                }
            }
        }
    }
    Some(Playlist {
        id,
        title: runs_text(&r["title"]),
        thumbnails: renderer_thumbnails(r),
        video_count: parse_count(&count_text).unwrap_or(0),
        author: runs_text(&r["shortBylineText"]),
    })
}

/// Parses a playlist `lockupViewModel` (the library's playlist
/// aggregation shape) into [`Playlist`]: contentId, metadata title,
/// count/author from the metadata rows, collection thumbnail.
pub fn parse_lockup_playlist(l: &Value) -> Option<Playlist> {
    let content_id = l.get("contentId").and_then(Value::as_str).filter(|i| !i.is_empty())?;
    let content_type = l.get("contentType").and_then(Value::as_str).unwrap_or("");
    if !content_type.contains("PLAYLIST") {
        return None;
    }
    let md = &l["metadata"]["lockupMetadataViewModel"];
    let title = text_of(&md["title"]);
    let thumbnails = thumbnails_at(
        l,
        &[
            "/contentImage/collectionThumbnailViewModel/primaryThumbnail/thumbnailViewModel/image/sources",
            "/contentImage/thumbnailViewModel/image/sources",
            "/contentImage/primaryThumbnail/thumbnailViewModel/image/sources",
        ],
    );
    let rows = md.pointer("/metadata/contentMetadataViewModel/metadataRows").and_then(Value::as_array).cloned().unwrap_or_default();
    let mut video_count = 0u64;
    let mut author = String::new();
    for row in &rows {
        let texts: Vec<String> = row
            .get("metadataParts")
            .and_then(Value::as_array)
            .map(|a| a.iter().map(|p| text_of(&p["text"])).filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        for t in texts {
            if t.to_lowercase().contains("video") && video_count == 0 {
                video_count = parse_count(&t).unwrap_or(0);
            } else if author.is_empty() && !t.to_lowercase().contains("updated") {
                author = t;
            }
        }
    }
    Some(Playlist { id: content_id.to_owned(), title, thumbnails, video_count, author })
}

/// Wraps `child` under the dynamic key `key` as `{ "<key>": child }`.
pub fn wrap(key: &str, child: &Value) -> Value {
    let mut map = serde_json::Map::new();
    map.insert(key.to_owned(), child.clone());
    Value::Object(map)
}

/// Parses any video-like item object: whichever renderer key it holds.
pub fn parse_video_item(item: &Value) -> Option<Video> {
    if let Some(r) = item.get("videoRenderer") {
        return parse_video_renderer(r);
    }
    if let Some(r) = item.get("compactVideoRenderer") {
        return parse_compact_video_renderer(r);
    }
    if let Some(r) = item.get("gridVideoRenderer") {
        return parse_video_renderer(r);
    }
    if let Some(l) = item.get("lockupViewModel") {
        return parse_lockup_view_model(l);
    }
    if let Some(r) = item.get("richItemRenderer") {
        return parse_video_item(&r["content"]);
    }
    if let Some(r) = item.get("reelItemRenderer") {
        return parse_shorts_item(&wrap("reelItemRenderer", r));
    }
    if item.get("shortsLockupViewModel").is_some() {
        return parse_shorts_item(item);
    }
    None
}

/// Parses a video-like child object known to be under `key`
/// (`"videoRenderer"`, `"compactVideoRenderer"`, `"lockupViewModel"`, ...).
pub fn parse_video_child(key: &str, child: &Value) -> Option<Video> {
    parse_video_item(&wrap(key, child))
}

/// Parses a playlist-like child object known to be under `key`.
pub fn parse_playlist_child(key: &str, child: &Value) -> Option<Playlist> {
    parse_playlist_item(&wrap(key, child))
}

/// Parses any playlist-like item object.
pub fn parse_playlist_item(item: &Value) -> Option<Playlist> {
    if let Some(r) = item.get("playlistRenderer") {
        return parse_playlist_renderer(r);
    }
    if let Some(r) = item.get("gridPlaylistRenderer") {
        return parse_grid_playlist_renderer(r);
    }
    if let Some(l) = item.get("lockupViewModel") {
        return parse_lockup_playlist(l);
    }
    if let Some(r) = item.get("richItemRenderer") {
        return parse_playlist_item(&r["content"]);
    }
    None
}

/// Parses any channel-like item object.
pub fn parse_channel_item(item: &Value) -> Option<Channel> {
    if let Some(r) = item.get("channelRenderer") {
        return parse_channel_renderer(r);
    }
    if let Some(r) = item.get("gridChannelRenderer") {
        return parse_channel_renderer(r);
    }
    if let Some(r) = item.get("richItemRenderer") {
        return parse_channel_item(&r["content"]);
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn runs_text_shapes() {
        assert_eq!(runs_text(&json!("plain")), "plain");
        assert_eq!(runs_text(&json!({"simpleText": "Hi"})), "Hi");
        assert_eq!(runs_text(&json!({"runs": [{"text": "A"}, {"text": "B"}]})), "AB");
        assert_eq!(runs_text(&json!({"content": "content text"})), "content text");
        assert_eq!(runs_text(&json!({})), "");
        assert_eq!(runs_text(&Value::Null), "");
    }


    #[test]
    fn live_badge_shapes_zero_duration() {
        // Classic: LIVE badge + elapsed lengthText together.
        let v = parse_video_renderer(&json!({
            "videoId": "live1234567",
            "title": {"simpleText": "Stream"},
            "lengthText": {"simpleText": "8:05"},
            "badges": [{"metadataBadgeRenderer": {"label": "LIVE", "style": "BADGE_STYLE_TYPE_LIVE_NOW"}}]
        })).unwrap();
        assert!(v.is_live);
        assert_eq!(v.duration_secs, 0);
        // Lockup: LIVE thumbnail badge + duration badge together.
        let v = parse_lockup_view_model(&json!({
            "contentId": "live1234567",
            "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
            "metadata": {"lockupMetadataViewModel": {"title": {"content": "Stream"}}},
            "contentImage": {"thumbnailViewModel": {"overlays": [
                {"thumbnailBottomOverlayViewModel": {"badges": [
                    {"thumbnailBadgeViewModel": {"text": "LIVE"}},
                    {"thumbnailBadgeViewModel": {"text": "8:05"}}
                ]}}
            ]}}
        })).unwrap();
        assert!(v.is_live);
        assert_eq!(v.duration_secs, 0);
        // Title containing LIVE is not a live badge.
        let v = parse_video_renderer(&json!({
            "videoId": "vod12345678",
            "title": {"simpleText": "LIVE concert replay"},
            "lengthText": {"simpleText": "8:05"}
        })).unwrap();
        assert!(!v.is_live);
        assert_eq!(v.duration_secs, 485);
    }

    #[test]
    fn duration_formats() {
        assert_eq!(duration_secs("1:02:03"), 3723);
        assert_eq!(duration_secs("4:05"), 245);
        assert_eq!(duration_secs("59"), 59);
        assert_eq!(duration_secs(""), 0);
        assert_eq!(duration_secs("LIVE"), 0);
    }

    #[test]
    fn count_formats() {
        assert_eq!(parse_count("1.2M views"), Some(1_200_000));
        assert_eq!(parse_count("1,234 views"), Some(1234));
        assert_eq!(parse_count("123K views"), Some(123_000));
        assert_eq!(parse_count("2.5B"), Some(2_500_000_000));
        assert_eq!(parse_count("1.234.567 views"), Some(1_234_567));
        assert_eq!(parse_count("No views"), None);
        assert_eq!(parse_count(""), None);
        assert_eq!(parse_count("Liked"), None);
    }

    #[test]
    fn thumbnail_urls_absolute() {
        let node = json!({"thumbnails": [{"url": "//i.ytimg.com/vi/x/hq.jpg", "width": 480, "height": 360}, {"url": "https://i.ytimg.com/vi/x/sd.jpg", "width": 640, "height": 480}]});
        let t = thumbnails(&node);
        assert_eq!(t.len(), 2);
        assert_eq!(t[0].url, "https://i.ytimg.com/vi/x/hq.jpg");
        assert_eq!(t[1].url, "https://i.ytimg.com/vi/x/sd.jpg");
        assert_eq!(best_thumb(&t, 400), "https://i.ytimg.com/vi/x/hq.jpg");
        assert_eq!(best_thumb(&t, 600), "https://i.ytimg.com/vi/x/sd.jpg");
        assert_eq!(best_thumb(&[], 100), "");
        assert!(thumbnails(&json!({})).is_empty());
    }

    #[test]
    fn thumbnails_of_reads_nested() {
        let node = json!({"thumbnail": {"thumbnails": [{"url": "https://a/b.jpg", "width": 1, "height": 1}]}});
        assert_eq!(thumbnails_of(&node)[0].url, "https://a/b.jpg");
    }

    #[test]
    fn first_string_finds_nested_token() {
        let node = json!({"a": {"b": [{"continuation": "TOKEN1"}, {"continuation": "TOKEN2"}]}});
        assert_eq!(first_string(&node, "continuation").as_deref(), Some("TOKEN1"));
        assert_eq!(all_strings(&node, "continuation"), vec!["TOKEN1".to_string(), "TOKEN2".to_string()]);
        assert_eq!(first_string(&json!({}), "continuation"), None);
    }

    #[test]
    fn absolute_url_variants() {
        assert_eq!(absolute_url("//x/y.png"), "https://x/y.png");
        assert_eq!(absolute_url("http://x/y.png"), "http://x/y.png");
        assert_eq!(absolute_url("https://x/y.png"), "https://x/y.png");
        assert_eq!(absolute_url(""), "");
    }

    #[test]
    fn video_renderer_from_live_search_shape() {
        let r = json!({
            "videoId": "O7WnA8AU4O8",
            "title": {"runs": [{"text": "Du Haatey Mutho Bhore"}]},
            "ownerText": {"runs": [{"text": "banci", "navigationEndpoint": {"browseEndpoint": {"browseId": "UC4xKm7ap_d2ivQ97KKdN-Jw"}}}]},
            "longBylineText": {"runs": [{"text": "banci", "navigationEndpoint": {"browseEndpoint": {"browseId": "UC4xKm7ap_d2ivQ97KKdN-Jw"}}}]},
            "viewCountText": {"simpleText": "14,467,923 views"},
            "publishedTimeText": {"simpleText": "8 months ago"},
            "lengthText": {"simpleText": "3:03"},
            "thumbnail": {"thumbnails": [{"url": "https://i.ytimg.com/vi/O7WnA8AU4O8/hq720.jpg", "width": 360, "height": 202}]},
            "detailedMetadataSnippets": [{"snippetText": {"runs": [{"text": "snippet text"}]}}]
        });
        let v = parse_video_renderer(&r).unwrap();
        assert_eq!(v.id, "O7WnA8AU4O8");
        assert_eq!(v.title, "Du Haatey Mutho Bhore");
        assert_eq!(v.channel_id, "UC4xKm7ap_d2ivQ97KKdN-Jw");
        assert_eq!(v.channel_name, "banci");
        assert_eq!(v.duration_secs, 183);
        assert_eq!(v.view_count, Some(14_467_923));
        assert_eq!(v.published_time, "8 months ago");
        assert_eq!(v.thumbnails[0].url, "https://i.ytimg.com/vi/O7WnA8AU4O8/hq720.jpg");
        assert_eq!(v.description, "snippet text");
        assert!(!v.is_short);
    }

    #[test]
    fn video_renderer_from_thumbnail_overlay_duration() {
        let r = json!({
            "videoId": "abc",
            "title": {"simpleText": "T"},
            "thumbnailOverlays": [{"thumbnailOverlayTimeStatusRenderer": {"text": {"simpleText": "1:02:03"}}}],
            "viewCountText": {"simpleText": "No views"}
        });
        let v = parse_video_renderer(&r).unwrap();
        assert_eq!(v.duration_secs, 3723);
        assert_eq!(v.view_count, None);
        assert!(parse_video_renderer(&json!({"title": {"simpleText": "no id"}})).is_none());
    }

    #[test]
    fn compact_video_renderer() {
        let r = json!({
            "videoId": "c1",
            "title": {"simpleText": "Compact"},
            "shortBylineText": {"runs": [{"text": "Ch", "navigationEndpoint": {"browseEndpoint": {"browseId": "UCX"}}}]},
            "lengthText": {"simpleText": "4:05"},
            "viewCountText": {"simpleText": "1.2M views"},
            "publishedTimeText": {"simpleText": "2 days ago"},
            "thumbnail": {"thumbnails": [{"url": "//i.ytimg.com/a.jpg", "width": 1, "height": 1}]}
        });
        let v = parse_compact_video_renderer(&r).unwrap();
        assert_eq!((v.id.as_str(), v.title.as_str(), v.channel_id.as_str(), v.channel_name.as_str()), ("c1", "Compact", "UCX", "Ch"));
        assert_eq!(v.duration_secs, 245);
        assert_eq!(v.view_count, Some(1_200_000));
        assert_eq!(v.thumbnails[0].url, "https://i.ytimg.com/a.jpg");
    }

    #[test]
    fn lockup_view_model_from_watch_next_shape() {
        let l = json!({
            "contentId": "EHnVhvGk9Mc",
            "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
            "contentImage": {"thumbnailViewModel": {
                "image": {"sources": [{"url": "https://i.ytimg.com/vi/EHnVhvGk9Mc/hqdefault.jpg", "width": 336, "height": 188}]},
                "overlays": [{"thumbnailBottomOverlayViewModel": {"badges": [
                    {"thumbnailBadgeViewModel": {"text": "Now playing"}},
                    {"thumbnailBadgeViewModel": {"text": "1:22:05"}}
                ]}}]
            }},
            "metadata": {"lockupMetadataViewModel": {
                "title": {"content": "I Ate The World"},
                "image": {"decoratedAvatarViewModel": {"rendererContext": {"commandContext": {"onTap": {"innertubeCommand": {"browseEndpoint": {"browseId": "UC523GIiSr5L48lBSTB1nubg"}}}}}}},
                "metadata": {"contentMetadataViewModel": {"metadataRows": [
                    {"metadataParts": [{"text": {"content": "Chef Nick"}}]},
                    {"metadataParts": [{"text": {"content": "23M"}}, {"text": {"content": "3d ago"}}]}
                ]}}
            }}
        });
        let v = parse_lockup_view_model(&l).unwrap();
        assert_eq!(v.id, "EHnVhvGk9Mc");
        assert_eq!(v.title, "I Ate The World");
        assert_eq!(v.channel_name, "Chef Nick");
        assert_eq!(v.channel_id, "UC523GIiSr5L48lBSTB1nubg");
        assert_eq!(v.duration_secs, 4925);
        assert_eq!(v.view_count, Some(23_000_000));
        assert_eq!(v.published_time, "3d ago");
        assert_eq!(v.thumbnails[0].url, "https://i.ytimg.com/vi/EHnVhvGk9Mc/hqdefault.jpg");
    }

    #[test]
    fn lockup_playlist_is_not_a_video() {
        let l = json!({"contentId": "PL1", "contentType": "LOCKUP_CONTENT_TYPE_PLAYLIST", "metadata": {"lockupMetadataViewModel": {"title": {"content": "P"}}}});
        assert!(parse_lockup_view_model(&l).is_none());
    }

    #[test]
    fn parse_video_item_dispatches() {
        assert_eq!(parse_video_item(&json!({"videoRenderer": {"videoId": "a", "title": {"simpleText": "A"}}})).unwrap().id, "a");
        assert_eq!(parse_video_item(&json!({"richItemRenderer": {"content": {"compactVideoRenderer": {"videoId": "b"}}}})).unwrap().id, "b");
        assert!(parse_video_item(&json!({"channelRenderer": {"channelId": "UC1"}})).is_none());
    }

    #[test]
    fn channel_and_playlist_renderers() {
        let c = parse_channel_renderer(&json!({"channelId": "UC1", "title": {"simpleText": "Chan"}, "subscriberCountText": {"simpleText": "@chan"}, "videoCountText": {"simpleText": "1.2K videos"}, "thumbnail": {"thumbnails": [{"url": "https://x/y.jpg", "width": 1, "height": 1}]}})).unwrap();
        assert_eq!((c.id.as_str(), c.title.as_str()), ("UC1", "Chan"));
        let p = parse_playlist_renderer(&json!({"playlistId": "PL1", "title": {"simpleText": "List"}, "videoCountText": {"simpleText": "12 videos"}, "shortBylineText": {"simpleText": "Me"}, "thumbnail": {"thumbnails": []}})).unwrap();
        assert_eq!((p.id.as_str(), p.title.as_str(), p.video_count), ("PL1", "List", 12));
        let g = parse_grid_playlist_renderer(&json!({"playlistId": "PL2", "title": {"simpleText": "Grid"}})).unwrap();
        assert_eq!(g.id, "PL2");
    }

    #[test]
    fn shorts_items() {
        let reel = json!({"reelItemRenderer": {"videoId": "sh1", "headline": {"simpleText": "Short"}, "thumbnail": {"thumbnails": []}, "lengthText": {"simpleText": "0:30"}, "viewCountText": {"simpleText": "3.4M views"}}});
        let v = parse_video_item(&reel).unwrap();
        assert_eq!((v.id.as_str(), v.is_short), ("sh1", true));
        assert_eq!(v.duration_secs, 30);
        assert_eq!(v.view_count, Some(3_400_000));
        let lockup = json!({"shortsLockupViewModel": {"entityId": "sh2", "overlayMetadata": {"primaryText": {"content": "S2"}, "secondaryText": {"content": "1.2M views"}}, "thumbnail": {"thumbnailViewModel": {"image": {"sources": [{"url": "https://i/s.jpg", "width": 1, "height": 1}]}}}}});
        let v = parse_shorts_item(&lockup).unwrap();
        assert_eq!((v.id.as_str(), v.title.as_str(), v.is_short), ("sh2", "S2", true));
        assert_eq!(v.view_count, Some(1_200_000));
        // Also reachable through the generic dispatch (rich shelves).
        assert_eq!(parse_video_item(&lockup).unwrap().id, "sh2");
    }

    #[test]
    fn shorts_lockup_real_thumbnail_shapes_and_entity_id() {
        // Home/search shelf shape: top-level thumbnailViewModel nested
        // twice, entityId prefixed, tap endpoint carries the real id.
        let shelf = json!({"shortsLockupViewModel": {
            "entityId": "shortsshelfitemRN3o6JFqKP0",
            "overlayMetadata": {"primaryText": {"content": "S"}, "secondaryText": {"content": "3M views"}},
            "onTap": {"innertubeCommand": {"reelWatchEndpoint": {"videoId": "RN3o6JFqKP0",
                "thumbnail": {"thumbnails": [{"url": "https://i.ytimg.com/vi/RN3o6JFqKP0/frame0.jpg?usqp=CCk", "width": 1080, "height": 1920}]}}}},
            "thumbnailViewModel": {"thumbnailViewModel": {"image": {"sources": [
                {"url": "https://i.ytimg.com/vi/RN3o6JFqKP0/oar2.jpg?sqp=x&rs=y", "width": 405, "height": 720},
                {"url": "https://i.ytimg.com/vi/RN3o6JFqKP0/oar2.jpg?sqp=z&rs=w", "width": 405, "height": 608}
            ]}}}
        }});
        let v = parse_shorts_item(&shelf).unwrap();
        assert_eq!(v.id, "RN3o6JFqKP0");
        assert_eq!(v.thumbnails.len(), 2);
        assert!(v.thumbnails[0].url.contains("oar2.jpg"));
        // Channel Shorts tab shape: thumbnail.sources, no tap endpoint —
        // the id comes from stripping the entityId prefix.
        let channel = json!({"shortsLockupViewModel": {
            "entityId": "shorts-shelf-item-abc123XYZ_-",
            "overlayMetadata": {"primaryText": {"content": "C"}, "secondaryText": {"content": "1K views"}},
            "thumbnail": {"sources": [{"url": "https://i.ytimg.com/vi/abc123XYZ_-/oardefault.jpg", "width": 405, "height": 720}]}
        }});
        let v = parse_shorts_item(&channel).unwrap();
        assert_eq!(v.id, "abc123XYZ_-");
        assert_eq!(v.thumbnails[0].width, 405);
        // No thumbnail anywhere: derived portrait cover, never empty.
        let bare = json!({"shortsLockupViewModel": {
            "entityId": "shortsshelfitemabc123XYZ_-",
            "overlayMetadata": {"primaryText": {"content": "B"}}
        }});
        let v = parse_shorts_item(&bare).unwrap();
        assert_eq!(v.thumbnails[0].url, "https://i.ytimg.com/vi/abc123XYZ_-/sardefault.jpg");
        assert_eq!(shorts_entity_video_id("plainId1234"), "plainId1234");
    }

    #[test]
    fn lockup_collection_thumbnail_and_derived_fallback() {
        let l = json!({
            "contentId": "EHnVhvGk9Mc",
            "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
            "contentImage": {"collectionThumbnailViewModel": {"primaryThumbnail": {"thumbnailViewModel": {
                "image": {"sources": [{"url": "https://i.ytimg.com/vi/EHnVhvGk9Mc/hq720.jpg", "width": 360, "height": 202}]},
                "overlays": [{"thumbnailBottomOverlayViewModel": {"badges": [{"thumbnailBadgeViewModel": {"text": "8:00"}}]}}]
            }}}},
            "metadata": {"lockupMetadataViewModel": {"title": {"content": "T"}}}
        });
        let v = parse_lockup_view_model(&l).unwrap();
        assert_eq!(v.thumbnails[0].url, "https://i.ytimg.com/vi/EHnVhvGk9Mc/hq720.jpg");
        assert_eq!(v.duration_secs, 480);
        // Renderer with no thumbnails at all: derived hqdefault.
        let bare = json!({"videoId": "EHnVhvGk9Mc", "title": {"simpleText": "T"}, "thumbnail": {"thumbnails": []}});
        let v = parse_video_renderer(&bare).unwrap();
        assert_eq!(v.thumbnails[0].url, "https://i.ytimg.com/vi/EHnVhvGk9Mc/hqdefault.jpg");
        // A non-video id derives nothing.
        assert!(derived_thumbnails("not a video!", false).is_empty());
    }

    #[test]
    fn resume_progress_and_channel_thumbnails_classic() {
        let r = json!({
            "videoId": "h1",
            "title": {"simpleText": "Watched"},
            "thumbnail": {"thumbnails": []},
            "thumbnailOverlays": [
                {"thumbnailOverlayTimeStatusRenderer": {"text": {"simpleText": "10:00"}}},
                {"thumbnailOverlayResumePlaybackRenderer": {"percentDurationWatched": 42}}
            ],
            "channelThumbnailSupportedRenderers": {"channelThumbnailWithLinkRenderer": {
                "thumbnail": {"thumbnails": [{"url": "//yt3/avatar.jpg", "width": 68, "height": 68}]},
                "navigationEndpoint": {"browseEndpoint": {"browseId": "UC1"}}
            }}
        });
        let v = parse_video_renderer(&r).unwrap();
        assert_eq!(v.resume_progress, Some(0.42));
        assert_eq!(v.channel_thumbnails[0].url, "https://yt3/avatar.jpg");
        // Out-of-range percents clamp; absent overlay stays None.
        assert_eq!(resume_progress(&json!({"x": {"percentDurationWatched": 140}})), Some(1.0));
        assert_eq!(resume_progress(&json!({"x": {}})), None);
    }

    #[test]
    fn resume_progress_and_channel_thumbnails_lockup() {
        let l = json!({
            "contentId": "h2",
            "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
            "contentImage": {"thumbnailViewModel": {
                "image": {"sources": [{"url": "https://i/h2.jpg", "width": 336, "height": 188}]},
                "overlays": [{"thumbnailBottomOverlayViewModel": {
                    "badges": [{"thumbnailBadgeViewModel": {"text": "8:00"}}],
                    "progressBar": {"thumbnailOverlayProgressBarViewModel": {"startPercent": 25}}
                }}]
            }},
            "metadata": {"lockupMetadataViewModel": {
                "title": {"content": "Half watched"},
                "image": {"decoratedAvatarViewModel": {"avatar": {"avatarViewModel": {"image": {"sources": [{"url": "https://yt3/a2.jpg", "width": 68, "height": 68}]}}}}},
                "metadata": {"contentMetadataViewModel": {"metadataRows": [{"metadataParts": [{"text": {"content": "Chan"}}]}]}}
            }}
        });
        let v = parse_lockup_view_model(&l).unwrap();
        assert_eq!(v.resume_progress, Some(0.25));
        assert_eq!(v.channel_thumbnails[0].url, "https://yt3/a2.jpg");
        // Plain avatarViewModel shape too.
        let mut l2 = l.clone();
        l2["metadata"]["lockupMetadataViewModel"]["image"] = json!({"avatarViewModel": {"image": {"sources": [{"url": "https://yt3/a3.jpg", "width": 1, "height": 1}]}}});
        assert_eq!(parse_lockup_view_model(&l2).unwrap().channel_thumbnails[0].url, "https://yt3/a3.jpg");
    }

    #[test]
    fn channel_avatar_deep_shapes() {
        // History lockup: decorated avatar carrying the image
        // directly, no `.avatar.avatarViewModel` wrapper.
        let hist = json!({
            "contentId": "hist1234567",
            "contentType": "LOCKUP_CONTENT_TYPE_VIDEO",
            "contentImage": {"thumbnailViewModel": {"image": {"sources": [{"url": "https://i/h.jpg", "width": 336, "height": 188}]}}},
            "metadata": {"lockupMetadataViewModel": {
                "title": {"content": "Watched"},
                "image": {"decoratedAvatarViewModel": {"image": {"sources": [{"url": "https://yt3/hist.jpg", "width": 68, "height": 68}]}}},
                "metadata": {"contentMetadataViewModel": {"metadataRows": [{"metadataParts": [{"text": {"content": "Chan"}}]}]}}
            }}
        });
        assert_eq!(parse_lockup_view_model(&hist).unwrap().channel_thumbnails[0].url, "https://yt3/hist.jpg");
        // Lockup metadata image as bare sources.
        let mut bare = hist.clone();
        bare["metadata"]["lockupMetadataViewModel"]["image"] =
            json!({"image": {"sources": [{"url": "https://yt3/bare.jpg", "width": 68, "height": 68}]}});
        assert_eq!(parse_lockup_view_model(&bare).unwrap().channel_thumbnails[0].url, "https://yt3/bare.jpg");
        // Avatar nested outside the metadata image entirely
        // (deep search of the whole lockup).
        let mut deep = hist.clone();
        deep["metadata"]["lockupMetadataViewModel"]["image"] = json!({});
        deep["rendererContext"] = json!({"avatarViewModel": {"image": {"sources": [{"url": "https://yt3/deep.jpg", "width": 68, "height": 68}]}}});
        assert_eq!(parse_lockup_view_model(&deep).unwrap().channel_thumbnails[0].url, "https://yt3/deep.jpg");
        // Classic compact item with a direct channelThumbnail.
        let compact = json!({
            "videoId": "compact1234",
            "title": {"simpleText": "C"},
            "channelThumbnail": {"thumbnails": [{"url": "//yt3/compact.jpg", "width": 68, "height": 68}]}
        });
        assert_eq!(parse_compact_video_renderer(&compact).unwrap().channel_thumbnails[0].url, "https://yt3/compact.jpg");
        // Classic item whose avatar sits under an unknown wrapper.
        let wrapped = json!({
            "videoId": "wrapped1234",
            "title": {"simpleText": "W"},
            "thumbnail": {"thumbnails": [{"url": "https://i/w.jpg", "width": 336, "height": 188}]},
            "owner": {"avatarViewModel": {"image": {"sources": [{"url": "https://yt3/wrapped.jpg", "width": 68, "height": 68}]}}}
        });
        let v = parse_video_renderer(&wrapped).unwrap();
        assert_eq!(v.channel_thumbnails[0].url, "https://yt3/wrapped.jpg");
        // The video thumbnail itself is never taken as the avatar.
        let no_avatar = json!({
            "videoId": "noavatar123",
            "title": {"simpleText": "N"},
            "thumbnail": {"thumbnails": [{"url": "https://i/n.jpg", "width": 336, "height": 188}]}
        });
        assert!(parse_video_renderer(&no_avatar).unwrap().channel_thumbnails.is_empty());
    }
}
