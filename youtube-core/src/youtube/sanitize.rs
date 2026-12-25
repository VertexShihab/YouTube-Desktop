//! Ad and promotion stripping for InnerTube responses.
//!
//! The equivalent of the ReVanced hide-ads patches found in the probed APK
//! (`hide_ads`, `hide_video_ads`, `hide_general_ads`, `hide_player_popup_ads`,
//! `hide_fullscreen_ads`, `hide_stop_ads_button`): every ad/promoted renderer
//! is removed from the JSON before any parser or the renderer sees it.
//!
//! `strip_ads` walks the whole tree and returns how many nodes it removed.

use serde_json::Value;

/// Object keys whose value is an ad or a promotion. Matched case-insensitively
/// as an exact key name.
const AD_KEYS: &[&str] = &[
    // Player ads
    "adPlacements",
    "adPlacementRenderer",
    "adSlots",
    "adSlotRenderer",
    "adSlotMetadata",
    "playerAds",
    "adBreakHeartbeatParams",
    "adBreakServiceRenderer",
    "adsEngagementPanelContentRenderer",
    // Feed / search / watch ads
    "promotedVideoRenderer",
    "compactPromotedVideoRenderer",
    "promotedSparklesWebRenderer",
    "promotedSparklesTextSearchRenderer",
    "promotedSparklesWebRenderer",
    "promotedSparklesWebCompactRenderer",
    "sparklesWebRenderer",
    "statementBannerRenderer",
    "displayAdRenderer",
    "inFeedAdLayoutRenderer",
    "searchPyvRenderer",
    "bannerPromoRenderer",
    "brandVideoShelfRenderer",
    "brandVideoSingletonRenderer",
    "videoMastheadAdV3Renderer",
    "featuredPromoRenderer",
    "compactPromoVideoRenderer",
    "merchandiseShelfRenderer",
    "carouselAdRenderer",
    "adsEngagementPanelRenderer",
    "adEngagementPanelRenderer",
    "adCardRenderer",
    "adThumbnailOverlayRenderer",
    "adProgressTextRenderer",
    "adActionButtonRenderer",
    "adSkipButtonRenderer",
    "adCountdownRenderer",
    "adLayoutRenderer",
    "adPromoRenderer",
    "adFeedRenderer",
    "adCtaRenderer",
    "companionAdRenderer",
];

/// Whether `key` names an ad/promotion node.
pub fn is_ad_key(key: &str) -> bool {
    AD_KEYS.iter().any(|k| k.eq_ignore_ascii_case(key))
}

/// Whether an object is an ad node by one of its keys.
pub fn has_ad_renderer(v: &Value) -> bool {
    match v {
        Value::Object(map) => map.keys().any(|k| is_ad_key(k)),
        Value::Array(items) => items.iter().any(has_ad_renderer),
        _ => false,
    }
}

/// Whether a `videoRenderer`-style node is itself marked as a paid promotion.
fn is_paid_promotion(obj: &serde_json::Map<String, Value>) -> bool {
    if obj.get("paidPromotion").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    if obj.get("adPlacements").is_some() {
        return true;
    }
    false
}

/// Remove every ad/promoted node from `value` in place. Returns the number of
/// removed keys/elements.
pub fn strip_ads(value: &mut Value) -> usize {
    match value {
        Value::Object(map) => {
            let keys: Vec<String> = map.keys().cloned().collect();
            let mut removed = 0;
            for key in keys {
                if is_ad_key(&key) {
                    map.remove(&key);
                    removed += 1;
                    continue;
                }
                if let Some(child) = map.get_mut(&key) {
                    removed += strip_ads(child);
                }
            }
            if is_paid_promotion(map) && map.contains_key("videoId") {
                map.clear();
                removed += 1;
            }
            removed
        }
        Value::Array(items) => {
            let mut removed = 0;
            let mut kept = Vec::with_capacity(items.len());
            for mut item in items.drain(..) {
                if has_ad_renderer(&item) && is_only_ad_object(&item) {
                    removed += 1;
                    continue;
                }
                let stripped = strip_ads(&mut item);
                removed += stripped;
                // An item that was only a wrapper around an ad (e.g.
                // `{"richItemRenderer": {"content": {"adSlotRenderer": {}}}}`)
                // is now an empty shell: drop it too.
                if stripped > 0 && is_empty_shell(&item) {
                    continue;
                }
                kept.push(item);
            }
            *items = kept;
            removed
        }
        _ => 0,
    }
}

/// A list item like `{"adSlotRenderer": {...}}` whose only key is an ad key.
/// An item that also has real content (`{"videoRenderer": ..., "adSlotRenderer": ...}`)
/// only loses the ad key.
fn is_only_ad_object(v: &Value) -> bool {
    match v {
        Value::Object(map) => !map.is_empty() && map.keys().all(|k| is_ad_key(k)),
        _ => false,
    }
}

/// An object with no content left: `{}`, or a wrapper whose values are all
/// empty objects/arrays/nulls (e.g. `{"richItemRenderer": {"content": {}}}`).
fn is_empty_shell(v: &Value) -> bool {
    match v {
        Value::Object(map) => map.values().all(is_empty_shell),
        Value::Array(items) => items.is_empty(),
        Value::Null => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn is_ad_key_cases() {
        assert!(is_ad_key("playerAds"));
        assert!(is_ad_key("adPlacements"));
        assert!(is_ad_key("ADSLOTRENDERER"));
        assert!(!is_ad_key("playerConfig"));
        assert!(!is_ad_key("adBreaks"));
    }

    #[test]
    fn strips_top_level_player_ads() {
        let mut v = json!({
            "adPlacements": [{"adPlacementRenderer": {}}],
            "adSlots": [{"adSlotRenderer": {}}],
            "playerAds": [{"playerLegacyDesktopWatchAdsRenderer": {}}],
            "streamingData": {"formats": [{"itag": 18}]}
        });
        let n = strip_ads(&mut v);
        assert_eq!(n, 3);
        assert!(v.get("adPlacements").is_none());
        assert!(v.get("adSlots").is_none());
        assert!(v.get("playerAds").is_none());
        assert_eq!(v["streamingData"]["formats"][0]["itag"], 18);
    }

    #[test]
    fn strips_nested_list_items() {
        let mut v = json!({"contents": {"items": [
            {"adSlotRenderer": {"x": 1}},
            {"videoRenderer": {"title": "V"}},
            {"promotedVideoRenderer": {"title": "Ad"}},
            {"richItemRenderer": {"content": {"adSlotRenderer": {}}}},
            {"richItemRenderer": {"content": {"videoRenderer": {"title": "W"}}}}
        ]}});
        let n = strip_ads(&mut v);
        let items = v["contents"]["items"].as_array().unwrap();
        assert_eq!(n, 3);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["videoRenderer"]["title"], "V");
        assert_eq!(items[1]["richItemRenderer"]["content"]["videoRenderer"]["title"], "W");
    }

    #[test]
    fn strips_ad_panel_and_sparkles() {
        let mut v = json!({
            "engagementPanels": [
                {"engagementPanelSectionListRenderer": {"content": {"adsEngagementPanelContentRenderer": {}}}},
                {"engagementPanelSectionListRenderer": {"panelIdentifier": "engagement-panel-comments-section"}}
            ],
            "items": [{"sparklesWebRenderer": {}}, {"displayAdRenderer": {}}]
        });
        let n = strip_ads(&mut v);
        // engagementPanels[0].content.adsEngagementPanelContentRenderer + 2 items removed
        assert_eq!(n, 3);
        // The ads panel is an empty shell once its content is stripped, so
        // the whole panel is dropped; only the comments panel remains.
        assert_eq!(v["engagementPanels"].as_array().unwrap().len(), 1);
        assert_eq!(v["engagementPanels"][0]["engagementPanelSectionListRenderer"]["panelIdentifier"], "engagement-panel-comments-section");
        assert_eq!(v["items"], json!([]));
    }

    #[test]
    fn no_ads_returns_zero() {
        let mut v = json!({"streamingData": {"adaptiveFormats": [{"itag": 137}]}, "videoDetails": {"title": "x"}});
        let before = v.clone();
        assert_eq!(strip_ads(&mut v), 0);
        assert_eq!(v, before);
    }

    #[test]
    fn paid_promotion_video_is_removed() {
        let mut v = json!({"contents": [{"videoRenderer": {"videoId": "ad1", "paidPromotion": true, "title": {"simpleText": "Promo"}}}, {"videoRenderer": {"videoId": "ok1", "title": {"simpleText": "Real"}}}]});
        let n = strip_ads(&mut v);
        assert_eq!(n, 1);
        assert_eq!(v["contents"].as_array().unwrap().len(), 1);
        assert_eq!(v["contents"][0]["videoRenderer"]["videoId"], "ok1");
    }

    #[test]
    fn mixed_object_loses_only_ad_key() {
        let mut v = json!({"videoRenderer": {"videoId": "ok"}, "adSlotRenderer": {"bad": true}});
        assert_eq!(strip_ads(&mut v), 1);
        assert!(v.get("adSlotRenderer").is_none());
        assert_eq!(v["videoRenderer"]["videoId"], "ok");
    }

    #[test]
    fn has_ad_renderer_checks_keys() {
        assert!(has_ad_renderer(&json!({"adSlotRenderer": {}})));
        assert!(has_ad_renderer(&json!([{"x": 1}, {"playerAds": []}])));
        assert!(!has_ad_renderer(&json!({"videoRenderer": {}})));
    }
}
