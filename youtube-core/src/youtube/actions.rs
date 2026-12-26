//! Actions on a signed-in account: like/dislike, subscribe/unsubscribe,
//! watch later, adding to a playlist, saving to history.
//!
//! Endpoints are the web clients' ones:
//! - like: `POST /youtubei/v1/like/like` `{"target":{"videoId":"..."}}`
//! - dislike: `POST /youtubei/v1/like/dislike` `{"target":{"videoId":"..."}}`
//! - remove like: `POST /youtubei/v1/like/removelike` `{"target":{"videoId":"..."}}`
//! - subscribe: `POST /youtubei/v1/subscription/subscribe` `{"channelIds":["UC..."]}`
//! - unsubscribe: `POST /youtubei/v1/subscription/unsubscribe` `{"channelIds":["UC..."]}`
//! - playlist edit: `POST /youtubei/v1/browse/edit_playlist`
//!   `{"playlistId":"...", "actions":[{"action":"ACTION_ADD_VIDEO","addedVideoId":"..."}]}`
//! - history: `POST /youtubei/v1/feedback` / the watchtime endpoint is not needed;
//!   watching a video while signed in records history on YouTube itself.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::session::Session;

/// Watch later playlist id on YouTube.
pub const WATCH_LATER: &str = "WL";

/// Liked videos playlist id on YouTube.
pub const LIKED: &str = "LL";

/// One action, as sent by the renderer (JSON `{"kind": "...", ...}`).
#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Like { video_id: String },
    RemoveLike { video_id: String },
    Dislike { video_id: String },
    Subscribe { channel_id: String },
    Unsubscribe { channel_id: String },
    AddToWatchLater { video_id: String },
    RemoveFromWatchLater { video_id: String },
    AddToPlaylist { video_id: String, playlist_id: String },
    LikeComment { comment_id: String },
    RemoveLikeComment { comment_id: String },
    DislikeComment { comment_id: String },
    RemoveFromPlaylist { video_id: String, playlist_id: String, set_video_id: Option<String> },
}

impl Action {
    /// Reads an action from the JSON the renderer sends.
    pub fn from_json(v: &Value) -> Result<Self, YtError> {
        let kind = v.get("kind").and_then(Value::as_str).ok_or_else(|| YtError::Parse("action has no kind".into()))?;
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_owned);
        let need = |k: &str| s(k).ok_or_else(|| YtError::Parse(format!("action {kind} needs {k}")));
        Ok(match kind {
            // The comments panel sends {"kind":"like","commentId":...}:
            // a commentId means the comment, a videoId the video.
            "like" if s("commentId").is_some() => Action::LikeComment { comment_id: need("commentId")? },
            "like" => Action::Like { video_id: need("videoId")? },
            "likeComment" => Action::LikeComment { comment_id: need("commentId")? },
            "removeLikeComment" | "unlikeComment" => Action::RemoveLikeComment { comment_id: need("commentId")? },
            "dislikeComment" => Action::DislikeComment { comment_id: need("commentId")? },
            "removeLike" | "unlike" if s("commentId").is_some() => Action::RemoveLikeComment { comment_id: need("commentId")? },
            "removeLike" | "unlike" => Action::RemoveLike { video_id: need("videoId")? },
            "dislike" => Action::Dislike { video_id: need("videoId")? },
            "subscribe" => Action::Subscribe { channel_id: need("channelId")? },
            "unsubscribe" => Action::Unsubscribe { channel_id: need("channelId")? },
            "addToWatchLater" => Action::AddToWatchLater { video_id: need("videoId")? },
            "removeFromWatchLater" => Action::RemoveFromWatchLater { video_id: need("videoId")? },
            "addToPlaylist" => Action::AddToPlaylist { video_id: need("videoId")?, playlist_id: need("playlistId")? },
            "removeFromPlaylist" => Action::RemoveFromPlaylist {
                video_id: need("videoId")?,
                playlist_id: need("playlistId")?,
                set_video_id: s("setVideoId"),
            },
            other => return Err(YtError::Parse(format!("unknown action kind: {other}"))),
        })
    }

    /// The `(endpoint, body)` this action calls.
    pub fn request(&self) -> (&'static str, Value) {
        match self {
            Action::Like { video_id } => ("like/like", json!({"target": {"videoId": video_id}})),
            Action::LikeComment { comment_id } => ("like/like", json!({"target": {"commentId": comment_id}})),
            Action::RemoveLikeComment { comment_id } => ("like/removelike", json!({"target": {"commentId": comment_id}})),
            Action::DislikeComment { comment_id } => ("like/dislike", json!({"target": {"commentId": comment_id}})),
            Action::RemoveLike { video_id } => ("like/removelike", json!({"target": {"videoId": video_id}})),
            Action::Dislike { video_id } => ("like/dislike", json!({"target": {"videoId": video_id}})),
            Action::Subscribe { channel_id } => ("subscription/subscribe", json!({"channelIds": [channel_id]})),
            Action::Unsubscribe { channel_id } => ("subscription/unsubscribe", json!({"channelIds": [channel_id]})),
            Action::AddToWatchLater { video_id } => ("browse/edit_playlist", json!({"playlistId": WATCH_LATER, "actions": [{"action": "ACTION_ADD_VIDEO", "addedVideoId": video_id}]})),
            Action::RemoveFromWatchLater { video_id } => ("browse/edit_playlist", json!({"playlistId": WATCH_LATER, "actions": [{"action": "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", "removedVideoId": video_id}]})),
            Action::AddToPlaylist { video_id, playlist_id } => ("browse/edit_playlist", json!({"playlistId": playlist_id, "actions": [{"action": "ACTION_ADD_VIDEO", "addedVideoId": video_id}]})),
            Action::RemoveFromPlaylist { video_id, playlist_id, set_video_id } => {
                let mut action = json!({"action": "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", "removedVideoId": video_id});
                if let Some(sv) = set_video_id {
                    action["setVideoId"] = json!(sv);
                }
                ("browse/edit_playlist", json!({"playlistId": playlist_id, "actions": [action]}))
            }
        }
    }
}

/// Runs an action as the signed-in account.
pub async fn act(client: &InnertubeClient, session: Option<&Session>, action: &Action) -> Result<(), YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let (endpoint, body) = action.request();
    client.call(&WEB, endpoint, body, Some(session)).await?;
    Ok(())
}

/// Runs an action given as JSON.
pub async fn act_json(client: &InnertubeClient, session: Option<&Session>, action: &Value) -> Result<(), YtError> {
    let action = Action::from_json(action)?;
    act(client, session, &action).await
}

/// Records a video in the signed-in watch history.
///
/// YouTube itself records a watched video when the signed-in watch page is opened
/// (the `/next` call in [`crate::youtube::watch::watch`] with a session does it); there is
/// no separate history endpoint to call, so this is a no-op kept for the renderer's
/// "watched" hook.
pub fn save_to_history(_client: &InnertubeClient, _session: Option<&Session>, _video_id: &str) -> Result<(), YtError> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn action_requests_match_youtube_endpoints() {
        let like = Action::Like { video_id: "abc".into() };
        let (ep, body) = like.request();
        assert_eq!(ep, "like/like");
        assert_eq!(body, json!({"target": {"videoId": "abc"}}));

        let (ep, body) = Action::Dislike { video_id: "abc".into() }.request();
        assert_eq!(ep, "like/dislike");
        assert_eq!(body, json!({"target": {"videoId": "abc"}}));

        let (ep, body) = Action::RemoveLike { video_id: "abc".into() }.request();
        assert_eq!(ep, "like/removelike");
        assert_eq!(body, json!({"target": {"videoId": "abc"}}));
    }

    #[test]
    fn subscribe_requests() {
        let (ep, body) = Action::Subscribe { channel_id: "UC1".into() }.request();
        assert_eq!(ep, "subscription/subscribe");
        assert_eq!(body, json!({"channelIds": ["UC1"]}));
        let (ep, body) = Action::Unsubscribe { channel_id: "UC1".into() }.request();
        assert_eq!(ep, "subscription/unsubscribe");
        assert_eq!(body, json!({"channelIds": ["UC1"]}));
    }

    #[test]
    fn watch_later_and_playlist_edits() {
        let (ep, body) = Action::AddToWatchLater { video_id: "v1".into() }.request();
        assert_eq!(ep, "browse/edit_playlist");
        assert_eq!(body, json!({"playlistId": "WL", "actions": [{"action": "ACTION_ADD_VIDEO", "addedVideoId": "v1"}]}));
        let (ep, body) = Action::RemoveFromWatchLater { video_id: "v1".into() }.request();
        assert_eq!(ep, "browse/edit_playlist");
        assert_eq!(body, json!({"playlistId": "WL", "actions": [{"action": "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", "removedVideoId": "v1"}]}));
        let (_, body) = Action::AddToPlaylist { video_id: "v1".into(), playlist_id: "PL1".into() }.request();
        assert_eq!(body, json!({"playlistId": "PL1", "actions": [{"action": "ACTION_ADD_VIDEO", "addedVideoId": "v1"}]}));
        let (_, body) = Action::RemoveFromPlaylist { video_id: "v1".into(), playlist_id: "PL1".into(), set_video_id: Some("SV1".into()) }.request();
        assert_eq!(body, json!({"playlistId": "PL1", "actions": [{"action": "ACTION_REMOVE_VIDEO_BY_VIDEO_ID", "removedVideoId": "v1", "setVideoId": "SV1"}]}));
    }

    #[test]
    fn action_from_json() {
        assert_eq!(Action::from_json(&json!({"kind": "like", "videoId": "v"})).unwrap(), Action::Like { video_id: "v".into() });
        assert_eq!(Action::from_json(&json!({"kind": "unlike", "videoId": "v"})).unwrap(), Action::RemoveLike { video_id: "v".into() });
        assert_eq!(Action::from_json(&json!({"kind": "subscribe", "channelId": "UC"})).unwrap(), Action::Subscribe { channel_id: "UC".into() });
        assert!(Action::from_json(&json!({"kind": "like"})).is_err());
        assert!(Action::from_json(&json!({})).is_err());
        assert!(Action::from_json(&json!({"kind": "nope"})).is_err());
    }

    #[tokio::test]
    async fn act_without_session_is_not_signed_in() {
        let client = InnertubeClient::new(reqwest::Client::new());
        let err = act(&client, None, &Action::Like { video_id: "v".into() }).await.unwrap_err();
        assert!(matches!(err, YtError::NotSignedIn));
    }

    #[test]
    fn comment_like_from_frontend_shape() {
        // The comments panel sends {"kind":"like","commentId":...}.
        let action = Action::from_json(&json!({"kind": "like", "commentId": "c1"})).unwrap();
        assert_eq!(action, Action::LikeComment { comment_id: "c1".into() });
        let (ep, body) = action.request();
        assert_eq!(ep, "like/like");
        assert_eq!(body, json!({"target": {"commentId": "c1"}}));
        // Video like is unchanged, explicit kinds work too.
        assert_eq!(Action::from_json(&json!({"kind": "like", "videoId": "v"})).unwrap(), Action::Like { video_id: "v".into() });
        assert_eq!(Action::from_json(&json!({"kind": "likeComment", "commentId": "c2"})).unwrap(), Action::LikeComment { comment_id: "c2".into() });
        let (ep, body) = Action::RemoveLikeComment { comment_id: "c1".into() }.request();
        assert_eq!(ep, "like/removelike");
        assert_eq!(body, json!({"target": {"commentId": "c1"}}));
    }
}
