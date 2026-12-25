//! The constants learned by probing `rvx-app-anddea-v21.45.90.apk`.
//!
//! The full probe commands and raw outputs are in `docs/youtube-apk-probe.md`.
//! The APK is `anddea.youtube` 21.45.90 (ReVanced-anddea patched YouTube, built
//! on ReVanced's Morphe extension). Its dex code is never executed; only its
//! client identity, endpoints and patch list are reused.

use crate::youtube::clients::{ANDROID, ANDROID_UA, TVHTML5, VISIONOS, WEB};
use serde::{Deserialize, Serialize};

/// Probe constants, also exposed to the renderer for the About screen.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProbeReport {
    pub apk_file: String,
    pub apk_package: String,
    pub apk_version: String,
    pub apk_version_code: u64,
    pub apk_compile_sdk: u32,
    pub apk_min_sdk: u32,
    pub apk_target_sdk: u32,
    pub apk_application_class: String,
    pub apk_patcher: String,
    pub android_client_name: String,
    pub android_client_header_id: String,
    pub android_client_version: String,
    pub android_user_agent: String,
    pub visionos_client_name: String,
    pub visionos_client_header_id: String,
    pub visionos_client_version: String,
    pub web_client_header_id: String,
    pub tv_client_header_id: String,
    pub tv_client_version: String,
    pub probed_on: String,
    pub ad_patch_keys: Vec<String>,
    pub spoof_client_type_default: String,
    pub spoof_client_types: Vec<String>,
    pub endpoints: Vec<String>,
}

/// The probed values.
pub fn probe() -> ProbeReport {
    ProbeReport {
    apk_file: "rvx-app-anddea-v21.45.90.apk".to_string(),
    apk_package: "anddea.youtube".to_string(),
    apk_version: "21.45.90".to_string(),
    apk_version_code: 1_561_311_076,
    apk_compile_sdk: 37,
    apk_min_sdk: 29,
    apk_target_sdk: 37,
    apk_application_class: "com.google.android.apps.youtube.app.YouTubeTikTokRoot_Application".to_string(),
    apk_patcher: "ReVanced anddea patches (Morphe extension)".to_string(),
    android_client_name: "ANDROID".to_string(),
    android_client_header_id: "3".to_string(),
    android_client_version: "21.45.90".to_string(),
    android_user_agent: ANDROID_UA.to_string(),
    visionos_client_name: "VISIONOS".to_string(),
    visionos_client_header_id: "101".to_string(),
    visionos_client_version: "1.02".to_string(),
    web_client_header_id: "1".to_string(),
    tv_client_header_id: "7".to_string(),
    tv_client_version: "5.20260707".to_string(),
    probed_on: "2026-12-25".to_string(),
    ad_patch_keys: vec![
        "hide_ads".to_string(),
        "hide_video_ads".to_string(),
        "hide_general_ads".to_string(),
        "hide_player_popup_ads".to_string(),
        "hide_fullscreen_ads".to_string(),
        "hide_stop_ads_button".to_string(),
        "offline_sponsorblock_include".to_string(),
    ],
    spoof_client_type_default: "TV_SABR".to_string(),
    spoof_client_types: vec![
        "ANDROID_CREATOR".to_string(),
        "ANDROID_VR_SABR".to_string(),
        "ANDROID_VR_DASH".to_string(),
        "ANDROID_VR_EXPERIMENTAL".to_string(),
        "MWEB".to_string(),
        "TV_SABR".to_string(),
        "TV_SIMPLY".to_string(),
        "VISIONOS_1_02".to_string(),
        "VISIONOS_1_06".to_string(),
    ],
    endpoints: vec![
        "POST https://www.youtube.com/youtubei/v1/player?prettyPrint=false".to_string(),
        "POST https://www.youtube.com/youtubei/v1/browse?prettyPrint=false".to_string(),
        "POST https://www.youtube.com/youtubei/v1/search?prettyPrint=false".to_string(),
        "POST https://www.youtube.com/youtubei/v1/next?prettyPrint=false".to_string(),
        "POST https://www.youtube.com/youtubei/v1/like/like".to_string(),
        "POST https://www.youtube.com/youtubei/v1/like/dislike".to_string(),
        "POST https://www.youtube.com/youtubei/v1/subscription/subscribe".to_string(),
        "POST https://www.youtube.com/youtubei/v1/subscription/unsubscribe".to_string(),
        "POST https://www.youtube.com/youtubei/v1/browse/edit_playlist".to_string(),
        "https://youtubei.googleapis.com/youtubei/v1/player".to_string(),
    ],
    }
}

/// The probe report as JSON (what the renderer's About screen reads).
pub fn report_json() -> ProbeReport {
    probe()
}

/// The ad-hiding patch keys found in the APK's
/// `assets/reseam/rvx-patches/settings.json`, whose behavior the ad sanitizer mirrors.
pub fn ad_patch_keys() -> Vec<&'static str> {
    vec![
        "hide_ads",
        "hide_video_ads",
        "hide_general_ads",
        "hide_player_popup_ads",
        "hide_fullscreen_ads",
        "hide_stop_ads_button",
        "offline_sponsorblock_include",
    ]
}

/// Sanity check that the client constants match the probe constants.
pub fn client_constants_match() -> bool {
    ANDROID.name == probe().android_client_name
        && ANDROID.header_id == probe().android_client_header_id
        && ANDROID.version == probe().android_client_version
        && VISIONOS.name == probe().visionos_client_name
        && VISIONOS.header_id == probe().visionos_client_header_id
        && VISIONOS.version == probe().visionos_client_version
        && WEB.header_id == probe().web_client_header_id
        && TVHTML5.header_id == probe().tv_client_header_id
        && TVHTML5.version == probe().tv_client_version
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ad_patch_keys_contains_hide_ads() {
        let keys = ad_patch_keys();
        assert!(keys.contains(&"hide_ads"));
        assert!(keys.contains(&"hide_video_ads"));
        assert!(keys.contains(&"hide_general_ads"));
        assert_eq!(keys, probe().ad_patch_keys);
    }

    #[test]
    fn probe_constants_match_manifest_and_client() {
        assert_eq!(probe().apk_package, "anddea.youtube");
        assert_eq!(probe().apk_version, "21.45.90");
        assert_eq!(probe().android_client_version, "21.45.90");
        assert_eq!(probe().visionos_client_version, "1.02");
        assert!(client_constants_match());
    }

    #[test]
    fn probe_report_serializes_camel_case() {
        let v = serde_json::to_value(&probe()).unwrap();
        assert_eq!(v["apkPackage"], "anddea.youtube");
        assert_eq!(v["androidClientVersion"], "21.45.90");
        assert!(v["adPatchKeys"].is_array());
    }
}
