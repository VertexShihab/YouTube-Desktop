//! Comments: the comments panel's continuation, replies, and the parsing of
//! YouTube's comment response shapes.
//!
//! Two shapes are handled:
//! - The current WEB shape (probed 2026-12-25): `commentThreadRenderer` items hold a
//!   `commentViewModel` (with `commentKey` and `commentId`) and the text lives in
//!   `frameworkUpdates.entityBatchUpdate.mutations[].payload.commentEntityPayload`,
//!   whose `properties.commentId` matches, with author, toolbar and reply count.
//!   Reply threads are a `replies.commentRepliesRenderer.contents[]` list of
//!   `continuationItemRenderer`s with a token.
//! - The older `commentRenderer` shape (some clients / older responses), also handled.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{Comment, CommentsPage, Thumbnail};
use crate::youtube::sanitize::strip_ads;
use crate::youtube::session::Session;

/// Index of `commentEntityPayload` entries by `commentId`.
fn payloads_by_id(resp: &Value) -> std::collections::HashMap<String, Value> {
    let mut map = std::collections::HashMap::new();
    let mutations = resp.pointer("/frameworkUpdates/entityBatchUpdate/mutations").and_then(Value::as_array).cloned().unwrap_or_default();
    for m in mutations {
        if let Some(p) = m.pointer("/payload/commentEntityPayload") {
            if let Some(id) = p.pointer("/properties/commentId").and_then(Value::as_str) {
                map.insert(id.to_owned(), p.clone());
            }
        }
    }
    map
}

/// Builds a [`Comment`] from a `commentEntityPayload`.
pub fn comment_from_payload(payload: &Value, reply_count: Option<u64>, reply_token: Option<String>) -> Comment {
    let props = &payload["properties"];
    let author = &payload["author"];
    let toolbar = &payload["toolbar"];
    let avatar: Vec<Thumbnail> = author
        .get("avatarThumbnailUrl")
        .and_then(Value::as_str)
        .filter(|u| !u.is_empty())
        .map(|u| vec![Thumbnail { url: crate::youtube::parse::absolute_url(u), width: 88, height: 88 }])
        .unwrap_or_default();
    let like_count = toolbar
        .get("likeCountNotliked")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| toolbar.get("likeCountLiked").and_then(Value::as_str))
        .unwrap_or("")
        .to_owned();
    let reply_count_text = toolbar.get("replyCount").and_then(Value::as_str);
    Comment {
        id: props.get("commentId").and_then(Value::as_str).unwrap_or_default().to_owned(),
        author: author.get("displayName").and_then(Value::as_str).unwrap_or_default().to_owned(),
        author_channel_id: author.get("channelId").and_then(Value::as_str).unwrap_or_default().to_owned(),
        author_thumbnails: avatar,
        text: props.pointer("/content/content").and_then(Value::as_str).unwrap_or_default().to_owned(),
        like_count,
        published_time: props.get("publishedTime").and_then(Value::as_str).unwrap_or_default().to_owned(),
        is_pinned: false,
        is_owner: author.get("isCreator").and_then(Value::as_bool).unwrap_or(false),
        replies_continuation: reply_token,
        replies: Vec::new(),
        reply_count: reply_count.or_else(|| reply_count_text.and_then(crate::youtube::parse::parse_count)),
    }
}

/// Builds a [`Comment`] from an older `commentRenderer`.
fn comment_from_renderer(r: &Value) -> Comment {
    let thumbnails = crate::youtube::parse::thumbnails(&r["authorThumbnail"]);
    Comment {
        id: r.get("commentId").and_then(Value::as_str).unwrap_or_default().to_owned(),
        author: crate::youtube::parse::runs_text(&r["authorText"]),
        author_channel_id: r.pointer("/authorEndpoint/browseEndpoint/browseId").and_then(Value::as_str).unwrap_or_default().to_owned(),
        author_thumbnails: thumbnails,
        text: crate::youtube::parse::runs_text(&r["contentText"]),
        like_count: r.get("voteCount").map(crate::youtube::parse::runs_text).unwrap_or_default(),
        published_time: crate::youtube::parse::runs_text(&r["publishedTimeText"]),
        is_pinned: r.get("pinnedCommentBadge").is_some(),
        is_owner: r.get("authorIsChannelOwner").and_then(Value::as_bool).unwrap_or(false),
        replies_continuation: None,
        replies: Vec::new(),
        reply_count: None,
    }
}

/// The reply continuation token of a `commentThreadRenderer` (under
/// `replies.commentRepliesRenderer.contents[]`).
fn reply_token(thread: &Value) -> Option<String> {
    let contents = thread.pointer("/replies/commentRepliesRenderer/contents").and_then(Value::as_array)?;
    for c in contents {
        if let Some(t) = c.pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token").and_then(Value::as_str) {
            if !t.is_empty() {
                return Some(t.to_owned());
            }
        }
        if let Some(t) = c.pointer("/continuationItemRenderer/button/buttonRenderer/command/continuationCommand/token").and_then(Value::as_str) {
            if !t.is_empty() {
                return Some(t.to_owned());
            }
        }
    }
    None
}

/// All `commentThreadRenderer` items inside a response, in order, from the
/// usual places: `onResponseReceivedEndpoints[]` and `contents`.
fn thread_items(resp: &Value) -> Vec<Value> {
    let mut items: Vec<Value> = Vec::new();
    if let Some(endpoints) = resp.get("onResponseReceivedEndpoints").and_then(Value::as_array) {
        for e in endpoints {
            for key in ["reloadContinuationItemsCommand", "appendContinuationItemsAction"] {
                if let Some(list) = e.pointer(&format!("/{key}/continuationItems")).and_then(Value::as_array) {
                    items.extend(list.iter().cloned());
                }
            }
        }
    }
    if items.is_empty() {
        if let Some(list) = resp.pointer("/contents/sectionListRenderer/contents").and_then(Value::as_array) {
            items.extend(list.iter().cloned());
        } else if let Some(list) = resp.get("contents").and_then(Value::as_array) {
            items.extend(list.iter().cloned());
        }
    }
    items
}

/// Parses a comments response (initial or continuation).
pub fn parse_comments(resp: &Value) -> CommentsPage {
    let payloads = payloads_by_id(resp);
    let items = thread_items(resp);
    let mut page = CommentsPage::default();
    for item in &items {
        if let Some(h) = item.get("commentsHeaderRenderer") {
            let count = crate::youtube::parse::runs_text(&h["countText"]);
            if !count.is_empty() {
                page.comment_count = count;
            }
            continue;
        }
        if let Some(token) = item.pointer("/continuationItemRenderer/continuationEndpoint/continuationCommand/token").and_then(Value::as_str) {
            if !token.is_empty() {
                page.continuation = Some(token.to_owned());
            }
            continue;
        }
        let Some(thread) = item.get("commentThreadRenderer") else { continue };
        // Legacy shape: commentThreadRenderer.comment.commentRenderer
        if let Some(r) = thread.pointer("/comment/commentRenderer") {
            let mut c = comment_from_renderer(r);
            if let Some(token) = reply_token(thread) {
                c.replies_continuation = Some(token);
            }
            if !c.id.is_empty() || !c.text.is_empty() {
                page.comments.push(c);
            }
            continue;
        }
        // Current shape: commentViewModel.commentViewModel.commentId (+ payload map)
        let Some(vm) = thread.pointer("/commentViewModel/commentViewModel") else { continue };
        let id = vm.get("commentId").and_then(Value::as_str).unwrap_or_default();
        let Some(payload) = payloads.get(id) else { continue };
        let mut c = comment_from_payload(payload, None, reply_token(thread));
        c.is_pinned = thread.get("isPinned").and_then(Value::as_bool).unwrap_or(false);
        // Inline replies already in the thread.
        if let Some(contents) = thread.pointer("/replies/commentRepliesRenderer/contents").and_then(Value::as_array) {
            for rc in contents {
                if let Some(rvm) = rc.pointer("/commentViewModel/commentViewModel") {
                    if let Some(rid) = rvm.get("commentId").and_then(Value::as_str) {
                        if let Some(rp) = payloads.get(rid) {
                            c.replies.push(comment_from_payload(rp, None, None));
                        }
                    }
                }
                if let Some(rr) = rc.pointer("/comment/commentRenderer") {
                    c.replies.push(comment_from_renderer(rr));
                }
            }
        }
        page.comments.push(c);
    }
    page
}

/// Loads a page of comments by its continuation token.
pub async fn comments(client: &InnertubeClient, continuation: &str, session: Option<&Session>) -> Result<CommentsPage, YtError> {
    let mut resp = client.call(&WEB, "next", json!({"continuation": continuation}), session).await?;
    strip_ads(&mut resp);
    Ok(parse_comments(&resp))
}

/// Loads the replies to a comment by its reply continuation token.
pub async fn replies(client: &InnertubeClient, continuation: &str, session: Option<&Session>) -> Result<CommentsPage, YtError> {
    comments(client, continuation, session).await
}

/// Extracts the comments continuation token from a watch-page (`next`) response.
pub fn comments_continuation(watch_resp: &Value) -> Option<String> {
    let panels = watch_resp.get("engagementPanels").and_then(Value::as_array)?;
    for p in panels {
        let panel = p.get("engagementPanelSectionListRenderer")?;
        if panel.get("panelIdentifier").and_then(Value::as_str) == Some("engagement-panel-comments-section") {
            // Prefer the panel's content continuation token; fall back to any token in the panel.
            if let Some(t) = crate::youtube::parse::first_string(&panel["content"], "token") {
                return Some(t);
            }
            if let Some(t) = crate::youtube::parse::first_string(panel, "token") {
                return Some(t);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_response() -> Value {
        json!({
            "onResponseReceivedEndpoints": [{"reloadContinuationItemsCommand": {"continuationItems": [
                {"commentsHeaderRenderer": {"countText": {"runs": [{"text": "1,234 Comments"}]}}},
                {"commentThreadRenderer": {
                    "commentViewModel": {"commentViewModel": {"commentId": "c1", "commentKey": "k1"}},
                    "replies": {"commentRepliesRenderer": {"contents": [
                        {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "REPLY_TOKEN_1"}}}}
                    ]}}
                }},
                {"commentThreadRenderer": {
                    "commentViewModel": {"commentViewModel": {"commentId": "c2", "commentKey": "k2"}},
                    "isPinned": true
                }},
                {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "NEXT_COMMENTS"}}}}
            ]}}],
            "frameworkUpdates": {"entityBatchUpdate": {"mutations": [
                {"payload": {"commentEntityPayload": {
                    "properties": {"commentId": "c1", "content": {"content": "First comment"}, "publishedTime": "7 years ago (edited)"},
                    "author": {"channelId": "UC1", "displayName": "@one", "avatarThumbnailUrl": "https://yt3/a=s88", "isCreator": false},
                    "toolbar": {"likeCountNotliked": "112K", "replyCount": "798"}
                }}},
                {"payload": {"commentEntityPayload": {
                    "properties": {"commentId": "c2", "content": {"content": "Pinned comment"}, "publishedTime": "1 day ago"},
                    "author": {"channelId": "UC2", "displayName": "@two", "avatarThumbnailUrl": "https://yt3/b=s88", "isCreator": true},
                    "toolbar": {"likeCountLiked": "5"}
                }}}
            ]}}
        })
    }

    #[test]
    fn parses_current_comment_shape() {
        let page = parse_comments(&sample_response());
        assert_eq!(page.comment_count, "1,234 Comments");
        assert_eq!(page.comments.len(), 2);
        let c = &page.comments[0];
        assert_eq!(c.id, "c1");
        assert_eq!(c.author, "@one");
        assert_eq!(c.author_channel_id, "UC1");
        assert_eq!(c.author_thumbnails[0].url, "https://yt3/a=s88");
        assert_eq!(c.text, "First comment");
        assert_eq!(c.like_count, "112K");
        assert_eq!(c.published_time, "7 years ago (edited)");
        assert!(!c.is_owner);
        assert!(!c.is_pinned);
        assert_eq!(c.replies_continuation.as_deref(), Some("REPLY_TOKEN_1"));
        assert_eq!(c.reply_count, Some(798));
        let p = &page.comments[1];
        assert!(p.is_pinned);
        assert!(p.is_owner);
        assert_eq!(p.like_count, "5");
        assert_eq!(page.continuation.as_deref(), Some("NEXT_COMMENTS"));
    }

    #[test]
    fn parses_replies_endpoint_items() {
        let resp = json!({
            "onResponseReceivedEndpoints": [{"appendContinuationItemsAction": {"continuationItems": [
                {"commentThreadRenderer": {"commentViewModel": {"commentViewModel": {"commentId": "r1"}}}},
                {"commentThreadRenderer": {"comment": {"commentRenderer": {"commentId": "old1", "authorText": {"simpleText": "Old"}, "contentText": {"runs": [{"text": "Legacy comment"}]}, "voteCount": {"simpleText": "3"}, "publishedTimeText": {"simpleText": "2 years ago"}}}}}
            ]}}],
            "frameworkUpdates": {"entityBatchUpdate": {"mutations": [
                {"payload": {"commentEntityPayload": {"properties": {"commentId": "r1", "content": {"content": "Reply"}}, "author": {"displayName": "@r"}, "toolbar": {}}}}
            ]}}
        });
        let page = parse_comments(&resp);
        assert_eq!(page.comments.len(), 2);
        assert_eq!(page.comments[0].text, "Reply");
        assert_eq!(page.comments[1].text, "Legacy comment");
        assert_eq!(page.comments[1].author, "Old");
    }

    #[test]
    fn comments_continuation_found_in_watch_response() {
        let watch = json!({"engagementPanels": [
            {"engagementPanelSectionListRenderer": {"panelIdentifier": "engagement-panel-searchable-transcript", "content": {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "TRANSCRIPT"}}}}}},
            {"engagementPanelSectionListRenderer": {"panelIdentifier": "engagement-panel-comments-section", "content": {"sectionListRenderer": {"contents": [{"itemSectionRenderer": {"contents": [{"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "COMMENTS_TOKEN"}}}}]}}]}}}}
        ]});
        assert_eq!(comments_continuation(&watch).as_deref(), Some("COMMENTS_TOKEN"));
    }

    #[test]
    fn no_comments_panel_is_none() {
        let watch = json!({"engagementPanels": [{"engagementPanelSectionListRenderer": {"panelIdentifier": "engagement-panel-searchable-transcript"}}]});
        assert_eq!(comments_continuation(&watch), None);
        assert_eq!(comments_continuation(&json!({})), None);
    }
}
