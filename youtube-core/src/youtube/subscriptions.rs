//! Subscriptions, signed in only: the videos feed
//! (`FEsubscriptions`, with continuation), the channel list
//! (`FEchannels`, with each channel's bell state), and the bell
//! write (`notification/modify_channel_preference`).
//!
//! Bell shapes (probed by other InnerTube clients, 2026; re-verify
//! signed in — fixture-tested only here): `FEchannels` rows carry a
//! `subscriptionNotificationToggleButtonRenderer` — `currentStateId`
//! 2 = All, 3 = Personalized, 0 = None, and a popup menu of
//! `menuServiceItemRenderer`s whose icon (`NOTIFICATIONS_ACTIVE` /
//! `_NONE` / `_OFF` = All / Personalized / None) names the level and
//! whose `modifyChannelNotificationPreferenceEndpoint.params` is the
//! served write token for it. The newer `subscribeButtonViewModel`
//! sheet uses `listItemViewModel`s with the same icons/params and an
//! `isSelected` flag. Params are minted per channel and level: this
//! module only ever sends back a params string YouTube served, and
//! a channel served without one gets an honest error, not a
//! home-built token. A bell write counts as verified only when the
//! reply's fresh bell stands at the level asked for.

use serde_json::{json, Value};

use crate::youtube::clients::WEB;
use crate::youtube::error::YtError;
use crate::youtube::innertube::InnertubeClient;
use crate::youtube::models::{
    ExportedChannel, NotificationParams, NotificationPreferenceResult, SubscribedChannel,
    SubscribedChannelsPage, SubscriptionsExport, SubscriptionsFeed, SubscriptionsImport, Video,
};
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

/// The next-page token: a `continuationItemRenderer`'s token,
/// wherever the browse/continuation answer put it. (Chip-bar
/// continuations are deliberately not this: they reload a tab.)
pub fn parse_continuation(resp: &Value) -> Option<String> {
    fn walk(v: &Value) -> Option<String> {
        match v {
            Value::Object(map) => {
                if let Some(item) = map.get("continuationItemRenderer") {
                    let token = item
                        .pointer("/continuationEndpoint/continuationCommand/token")
                        .or_else(|| item.pointer("/button/buttonRenderer/command/continuationCommand/token"))
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty());
                    if let Some(token) = token {
                        return Some(token.to_owned());
                    }
                }
                map.values().find_map(walk)
            }
            Value::Array(items) => items.iter().find_map(walk),
            _ => None,
        }
    }
    walk(resp)
}

/// Parses one feed page, first page (`contents`) or continuation
/// (`onResponseReceivedActions` append items / `continuationContents`).
pub fn parse_subscriptions_page(resp: &Value) -> SubscriptionsFeed {
    let mut videos = parse_subscriptions(resp);
    if videos.is_empty() {
        for key in ["onResponseReceivedActions", "onResponseReceivedEndpoints", "continuationContents"] {
            if let Some(root) = resp.get(key) {
                collect(root, &mut videos);
            }
        }
    }
    SubscriptionsFeed { videos, continuation: parse_continuation(resp) }
}

/// One page of the subscriptions feed. `continuation: None` is the
/// first page. Returns `Err(YtError::NotSignedIn)` with no session.
pub async fn subscriptions_feed(
    client: &InnertubeClient,
    session: Option<&Session>,
    continuation: Option<&str>,
) -> Result<SubscriptionsFeed, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let body = match continuation.filter(|t| !t.trim().is_empty()) {
        Some(token) => json!({"continuation": token}),
        None => json!({"browseId": "FEsubscriptions"}),
    };
    let mut resp = client.call(&WEB, "browse", body, Some(session)).await?;
    strip_ads(&mut resp);
    let page = parse_subscriptions_page(&resp);
    if page.videos.is_empty() && continuation.is_none() {
        // Some first-page responses use a `feedFilterChipBarRenderer`
        // with a continuation-backed tab and no videos inline.
        if let Some(token) = crate::youtube::parse::first_string(&resp["contents"], "continuationCommand") {
            let mut next = client.call(&WEB, "browse", json!({"continuation": token}), Some(session)).await?;
            strip_ads(&mut next);
            return Ok(parse_subscriptions_page(&next));
        }
    }
    Ok(page)
}

/// The subscriptions feed: videos from the channels the account follows.
/// Returns `Err(YtError::NotSignedIn)` when there is no session.
pub async fn subscriptions(client: &InnertubeClient, session: Option<&Session>) -> Result<Vec<Video>, YtError> {
    Ok(subscriptions_feed(client, session, None).await?.videos)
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

/* ------------------------- bell state ------------------------- */

/// Bell level names the renderer uses.
pub const BELL_LEVELS: [&str; 3] = ["all", "personalized", "none"];

pub fn bell_level_from_state_id(state_id: i64) -> Option<&'static str> {
    match state_id {
        2 => Some("all"),
        3 => Some("personalized"),
        0 => Some("none"),
        _ => None,
    }
}

/// Icon names are the level key, never the (localised) label:
/// `NOTIFICATIONS_ACTIVE` = All, `_NONE` = Personalized (outline
/// bell), `_OFF` = None.
pub fn bell_level_from_icon(icon: &str) -> Option<&'static str> {
    match icon {
        "NOTIFICATIONS_ACTIVE" => Some("all"),
        "NOTIFICATIONS_NONE" => Some("personalized"),
        "NOTIFICATIONS_OFF" => Some("none"),
        _ => None,
    }
}

pub fn bell_level_from_state(state: &str) -> Option<&'static str> {
    match state {
        "SUBSCRIPTION_NOTIFICATION_STATE_ALL" => Some("all"),
        "SUBSCRIPTION_NOTIFICATION_STATE_OCCASIONAL" => Some("personalized"),
        "SUBSCRIPTION_NOTIFICATION_STATE_OFF" => Some("none"),
        _ => None,
    }
}

fn set_bell_param(params: &mut NotificationParams, level: &str, value: &str) {
    if value.is_empty() {
        return;
    }
    match level {
        "all" => params.all = value.to_owned(),
        "personalized" => params.personalized = value.to_owned(),
        "none" => params.none = value.to_owned(),
        _ => {}
    }
}

/// The bell icon naming a menu/list item's level, searched in its
/// subtree (iconType fields and view-model image names alike).
fn bell_icon_in(v: &Value) -> Option<&'static str> {
    match v {
        Value::Object(map) => map.values().find_map(bell_icon_in),
        Value::Array(items) => items.iter().find_map(bell_icon_in),
        Value::String(s) => bell_level_from_icon(s),
        _ => None,
    }
}

/// Current bell level + served write params inside one channel
/// renderer's subtree, from either bell shape.
fn parse_bell(subtree: &Value) -> (Option<String>, NotificationParams) {
    fn walk(v: &Value, level: &mut Option<String>, params: &mut NotificationParams) {
        match v {
            Value::Object(map) => {
                if let Some(toggle) = map.get("subscriptionNotificationToggleButtonRenderer") {
                    if let Some(id) = toggle.get("currentStateId").and_then(Value::as_i64) {
                        if let Some(found) = bell_level_from_state_id(id) {
                            *level = Some(found.to_owned());
                        }
                    }
                }
                for key in ["menuServiceItemRenderer", "listItemViewModel"] {
                    if let Some(item) = map.get(key) {
                        if let Some(item_level) = bell_icon_in(item) {
                            if let Some(p) = find_modify_params(item) {
                                set_bell_param(params, item_level, &p);
                            }
                            if item.get("isSelected").and_then(Value::as_bool) == Some(true) && level.is_none() {
                                *level = Some(item_level.to_owned());
                            }
                        }
                    }
                }
                if let Some(state) = map.get("notificationState").and_then(Value::as_str) {
                    if let Some(found) = bell_level_from_state(state) {
                        if level.is_none() {
                            *level = Some(found.to_owned());
                        }
                    }
                }
                for child in map.values() {
                    walk(child, level, params);
                }
            }
            Value::Array(items) => items.iter().for_each(|x| walk(x, level, params)),
            _ => {}
        }
    }
    let mut level = None;
    let mut params = NotificationParams::default();
    walk(subtree, &mut level, &mut params);
    (level, params)
}

/// The `params` of the first modify-preference endpoint under `v`.
fn find_modify_params(v: &Value) -> Option<String> {
    match v {
        Value::Object(map) => {
            if let Some(endpoint) = map.get("modifyChannelNotificationPreferenceEndpoint") {
                if let Some(p) = endpoint.get("params").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    return Some(p.to_owned());
                }
            }
            map.values().find_map(find_modify_params)
        }
        Value::Array(items) => items.iter().find_map(find_modify_params),
        _ => None,
    }
}

/// The bell level a write reply stands at, when it carries one.
pub fn parse_bell_reply(resp: &Value) -> Option<String> {
    parse_bell(resp).0
}

/// Parses subscribed channels with avatars and bell state from a
/// `FEchannels` response (grid/channel renderers + channel lockups).
pub fn parse_subscribed_channel_list(resp: &Value) -> Vec<SubscribedChannel> {
    fn push(out: &mut Vec<SubscribedChannel>, channel: SubscribedChannel) {
        if channel.id.is_empty() {
            return;
        }
        if let Some(existing) = out.iter_mut().find(|c| c.id == channel.id) {
            // A later copy may carry the bell the first one lacked.
            if existing.notification_level.is_none() {
                existing.notification_level = channel.notification_level;
            }
            for (slot, value) in [
                (&mut existing.notification_params.all, channel.notification_params.all),
                (&mut existing.notification_params.personalized, channel.notification_params.personalized),
                (&mut existing.notification_params.none, channel.notification_params.none),
            ] {
                if slot.is_empty() {
                    *slot = value;
                }
            }
            if existing.thumbnails.is_empty() {
                existing.thumbnails = channel.thumbnails;
            }
            if existing.handle.is_empty() {
                existing.handle = channel.handle;
            }
            return;
        }
        out.push(channel);
    }
    fn walk(v: &Value, out: &mut Vec<SubscribedChannel>) {
        match v {
            Value::Object(map) => {
                for key in ["gridChannelRenderer", "channelRenderer"] {
                    if let Some(child) = map.get(key) {
                        if let Some(channel) = crate::youtube::parse::parse_channel_item(&json!({key: child})) {
                            let (level, params) = parse_bell(child);
                            push(
                                out,
                                SubscribedChannel {
                                    id: channel.id,
                                    title: channel.title,
                                    handle: channel.handle,
                                    thumbnails: channel.thumbnails,
                                    subscribers: channel.subscribers,
                                    notification_level: level,
                                    notification_params: params,
                                },
                            );
                        }
                    }
                }
                if let Some(lockup) = map.get("lockupViewModel") {
                    if lockup.get("contentType").and_then(Value::as_str) == Some("LOCKUP_CONTENT_TYPE_CHANNEL") {
                        if let Some(id) = lockup.get("contentId").and_then(Value::as_str) {
                            let (level, params) = parse_bell(lockup);
                            push(
                                out,
                                SubscribedChannel {
                                    id: id.to_owned(),
                                    title: crate::youtube::parse::text_of(
                                        &lockup["metadata"]["lockupMetadataViewModel"]["title"],
                                    ),
                                    thumbnails: crate::youtube::parse::renderer_thumbnails(lockup),
                                    notification_level: level,
                                    notification_params: params,
                                    ..Default::default()
                                },
                            );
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
    let mut out = Vec::new();
    // First page lives under contents; continuation pages under the
    // append actions. Walk both (dedupe merges repeats).
    walk(&resp["contents"], &mut out);
    for key in ["onResponseReceivedActions", "onResponseReceivedEndpoints", "continuationContents"] {
        if let Some(root) = resp.get(key) {
            walk(root, &mut out);
        }
    }
    out
}

/// One page of subscribed channels (`FEchannels`).
pub async fn subscribed_channels(
    client: &InnertubeClient,
    session: Option<&Session>,
    continuation: Option<&str>,
) -> Result<SubscribedChannelsPage, YtError> {
    let session = session.ok_or(YtError::NotSignedIn)?;
    let body = match continuation.filter(|t| !t.trim().is_empty()) {
        Some(token) => json!({"continuation": token}),
        None => json!({"browseId": "FEchannels"}),
    };
    let mut resp = client.call(&WEB, "browse", body, Some(session)).await?;
    strip_ads(&mut resp);
    Ok(SubscribedChannelsPage {
        channels: parse_subscribed_channel_list(&resp),
        continuation: parse_continuation(&resp),
    })
}

/// The bell write body: only the params YouTube served.
pub fn notification_preference_body(params: &str) -> Value {
    json!({"params": params})
}

/// Sets one channel's bell level using the served `params` for that
/// level. Honest failures: unknown level, no served params (the
/// channel offered no bell options), not signed in, or a reply bell
/// standing at a different level than asked.
pub async fn set_notification_preference(
    client: &InnertubeClient,
    session: Option<&Session>,
    channel_id: &str,
    level: &str,
    params: &str,
) -> Result<NotificationPreferenceResult, YtError> {
    if !BELL_LEVELS.contains(&level) {
        return Err(YtError::Parse(format!("unknown notification level: {level}")));
    }
    if params.trim().is_empty() {
        return Err(YtError::Other(
            "YouTube did not offer notification options for this channel".into(),
        ));
    }
    let session = session.ok_or(YtError::NotSignedIn)?;
    let resp = client
        .call(&WEB, "notification/modify_channel_preference", notification_preference_body(params), Some(session))
        .await?;
    match parse_bell_reply(&resp) {
        Some(found) if found != level => Err(YtError::Other(format!(
            "YouTube kept notifications at {found} for this channel"
        ))),
        Some(_) => Ok(NotificationPreferenceResult {
            channel_id: channel_id.to_owned(),
            level: level.to_owned(),
            verified: true,
        }),
        None => Ok(NotificationPreferenceResult {
            channel_id: channel_id.to_owned(),
            level: level.to_owned(),
            verified: false,
        }),
    }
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

    fn bell_menu_item(icon: &str, params: &str) -> Value {
        json!({"menuServiceItemRenderer": {
            "text": {"simpleText": "label"},
            "icon": {"iconType": icon},
            "serviceEndpoint": {
                "commandMetadata": {"webCommandMetadata": {"sendPost": true, "apiUrl": "/youtubei/v1/notification/modify_channel_preference"}},
                "modifyChannelNotificationPreferenceEndpoint": {"params": params}
            }
        }})
    }

    #[test]
    fn parses_channel_row_bell_level_and_served_params() {
        let resp = json!({"contents": {"sectionListRenderer": {"contents": [
            {"itemSectionRenderer": {"contents": [
                {"gridChannelRenderer": {
                    "channelId": "UC1",
                    "title": {"simpleText": "One"},
                    "channelHandleText": {"simpleText": "@one"},
                    "thumbnail": {"thumbnails": [{"url": "//yt3.ggpht.com/one.jpg", "width": 88, "height": 88}]},
                    "subscriberCountText": {"simpleText": "1.2M subscribers"},
                    "subscriptionButton": {"subscribeButtonRenderer": {
                        "channelId": "UC1", "subscribed": true,
                        "notificationPreferenceButton": {"subscriptionNotificationToggleButtonRenderer": {
                            "currentStateId": 3,
                            "states": [{"stateId": 3, "state": {"buttonRenderer": {"icon": {"iconType": "NOTIFICATIONS_NONE"}}}}],
                            "command": {"openPopupAction": {"popup": {"menuPopupRenderer": {"items": [
                                bell_menu_item("NOTIFICATIONS_ACTIVE", "PARAMS_ALL"),
                                bell_menu_item("NOTIFICATIONS_NONE", "PARAMS_PERS"),
                                bell_menu_item("NOTIFICATIONS_OFF", "PARAMS_NONE")
                            ]}}}}
                        }}
                    }}
                }},
                {"gridChannelRenderer": {"channelId": "UC2", "title": {"simpleText": "Two"}}},
                {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "CHAN_NEXT"}}}}
            ]}}
        ]}}});
        let channels = parse_subscribed_channel_list(&resp);
        assert_eq!(channels.len(), 2);
        assert_eq!(channels[0].handle, "@one");
        assert_eq!(channels[0].subscribers, "1.2M subscribers");
        assert!(channels[0].thumbnails[0].url.contains("one.jpg"));
        // currentStateId 3 = Personalized; params kept per level.
        assert_eq!(channels[0].notification_level.as_deref(), Some("personalized"));
        assert_eq!(channels[0].notification_params.all, "PARAMS_ALL");
        assert_eq!(channels[0].notification_params.personalized, "PARAMS_PERS");
        assert_eq!(channels[0].notification_params.none, "PARAMS_NONE");
        // No bell served: level unknown, no params invented.
        assert_eq!(channels[1].notification_level, None);
        assert_eq!(channels[1].notification_params, NotificationParams::default());
        assert_eq!(parse_continuation(&resp).as_deref(), Some("CHAN_NEXT"));
    }

    #[test]
    fn parses_view_model_bell_sheet() {
        let item = |icon: &str, params: &str, selected: bool| {
            json!({"listItemViewModel": {
                "title": {"content": "label"},
                "leadingImage": {"image": {"sources": [{"clientResource": {"imageName": icon}}]}},
                "isSelected": selected,
                "rendererContext": {"commandContext": {"onTap": {"innertubeCommand": {
                    "modifyChannelNotificationPreferenceEndpoint": {"params": params}
                }}}}
            }})
        };
        let resp = json!({"contents": {"contents": [
            {"channelRenderer": {
                "channelId": "UC3", "title": {"simpleText": "Three"},
                "subscribeButtonViewModel": {"channelId": "UC3", "onShowSubscriptionOptions": {"sheetViewModel": {"content": {"listViewModel": {"listItems": [
                    item("NOTIFICATIONS_ACTIVE", "VM_ALL", true),
                    item("NOTIFICATIONS_NONE", "VM_PERS", false),
                    item("NOTIFICATIONS_OFF", "VM_NONE", false)
                ]}}}}}
            }}
        ]}});
        let channels = parse_subscribed_channel_list(&resp);
        assert_eq!(channels.len(), 1);
        assert_eq!(channels[0].notification_level.as_deref(), Some("all"));
        assert_eq!(channels[0].notification_params.all, "VM_ALL");
        assert_eq!(channels[0].notification_params.none, "VM_NONE");
    }

    #[test]
    fn bell_level_mappings_and_reply_parse() {
        assert_eq!(bell_level_from_state_id(2), Some("all"));
        assert_eq!(bell_level_from_state_id(3), Some("personalized"));
        assert_eq!(bell_level_from_state_id(0), Some("none"));
        assert_eq!(bell_level_from_state_id(9), None);
        assert_eq!(bell_level_from_icon("NOTIFICATIONS_NONE"), Some("personalized"));
        assert_eq!(bell_level_from_state("SUBSCRIPTION_NOTIFICATION_STATE_OCCASIONAL"), Some("personalized"));
        let reply = json!({"actions": [{"updateToggleButtonAction": {"toggled": true}}],
            "subscriptionNotificationToggleButtonRenderer": {"currentStateId": 2}});
        assert_eq!(parse_bell_reply(&reply).as_deref(), Some("all"));
        assert_eq!(parse_bell_reply(&json!({})), None);
        assert_eq!(notification_preference_body("P"), json!({"params": "P"}));
    }

    #[tokio::test]
    async fn bell_write_honest_errors() {
        let client = InnertubeClient::new(reqwest::Client::new());
        // Unknown level and unserved params fail before any network.
        let err = set_notification_preference(&client, None, "UC1", "loud", "P").await.unwrap_err();
        assert!(matches!(err, YtError::Parse(_)));
        let err = set_notification_preference(&client, None, "UC1", "all", "").await.unwrap_err();
        assert!(err.to_string().contains("did not offer notification options"));
        let err = set_notification_preference(&client, None, "UC1", "all", "P").await.unwrap_err();
        assert!(matches!(err, YtError::NotSignedIn));
        let err = subscribed_channels(&client, None, None).await.unwrap_err();
        assert!(matches!(err, YtError::NotSignedIn));
        let err = subscriptions_feed(&client, None, Some("TOK")).await.unwrap_err();
        assert!(matches!(err, YtError::NotSignedIn));
    }

    #[test]
    fn parses_feed_continuation_page_and_token() {
        let first = json!({"contents": {"richGridRenderer": {"contents": [
            {"richItemRenderer": {"content": {"videoRenderer": {"videoId": "v1", "title": {"simpleText": "One"}, "thumbnail": {"thumbnails": []}}}}},
            {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "FEED_NEXT"}}}}
        ]}}});
        let page = parse_subscriptions_page(&first);
        assert_eq!(page.videos.len(), 1);
        assert_eq!(page.continuation.as_deref(), Some("FEED_NEXT"));

        let next = json!({"onResponseReceivedActions": [{"appendContinuationItemsAction": {"continuationItems": [
            {"richItemRenderer": {"content": {"videoRenderer": {"videoId": "v2", "title": {"simpleText": "Two"}, "thumbnail": {"thumbnails": []}}}}},
            {"continuationItemRenderer": {"continuationEndpoint": {"continuationCommand": {"token": "FEED_NEXT_2"}}}}
        ]}}]});
        let page = parse_subscriptions_page(&next);
        assert_eq!(page.videos.len(), 1);
        assert_eq!(page.videos[0].id, "v2");
        assert_eq!(page.continuation.as_deref(), Some("FEED_NEXT_2"));
    }
}
