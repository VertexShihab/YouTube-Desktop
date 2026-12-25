//! The InnerTube client identities this app speaks as.
//!
//! The values come from the APK probe (see `probe_report.rs` and
//! `docs/youtube-apk-probe.md`): `ANDROID` is the identity of the patched
//! YouTube APK `anddea.youtube` 21.45.90, which is the primary catalog and
//! metadata client; `VISIONOS` is the client that returns direct stream URLs
//! for video and audio (as `ytm-rs` uses it); `WEB` is used for signed-in
//! pages, comments and as fallback; `TVHTML5` is the last streaming fallback.

use serde_json::{json, Value};

/// A client the InnerTube API is called as.
#[derive(Clone, Copy, Debug)]
pub struct Client {
    /// `clientName` in the request body, e.g. `ANDROID`.
    pub name: &'static str,
    /// `X-YouTube-Client-Name` header: the client's numeric id.
    pub header_id: &'static str,
    /// `clientVersion` in the body and `X-YouTube-Client-Version` header.
    pub version: &'static str,
    /// `User-Agent` header and `client.userAgent`.
    pub user_agent: &'static str,
    /// `deviceMake`, when the client sends one.
    pub device_make: Option<&'static str>,
    /// `deviceModel`, when the client sends one.
    pub device_model: Option<&'static str>,
    /// `osName`.
    pub os_name: &'static str,
    /// `osVersion`.
    pub os_version: &'static str,
    /// `androidSdkVersion`, for Android-based clients.
    pub android_sdk: Option<u32>,
}

impl Client {
    /// The `context.client` object, without the per-request `hl`, `gl` and
    /// `visitorData` (filled in by `InnertubeClient::call`).
    pub fn context(&self) -> Value {
        let mut c = json!({
            "clientName": self.name,
            "clientVersion": self.version,
            "userAgent": self.user_agent,
            "osName": self.os_name,
            "osVersion": self.os_version,
        });
        if let Some(m) = self.device_make {
            c["deviceMake"] = json!(m);
        }
        if let Some(m) = self.device_model {
            c["deviceModel"] = json!(m);
        }
        if let Some(s) = self.android_sdk {
            c["androidSdkVersion"] = json!(s);
        }
        c
    }
}

/// User-Agent of the patched YouTube APK, version 21.45.90.
pub const ANDROID_UA: &str = "com.google.android.youtube/21.45.90 (Linux; U; Android 14; en_US) gzip";

/// The identity of the patched APK `anddea.youtube` 21.45.90.
pub const ANDROID: Client = Client {
    name: "ANDROID",
    header_id: "3",
    version: "21.45.90",
    user_agent: ANDROID_UA,
    device_make: None,
    device_model: None,
    os_name: "Android",
    os_version: "14",
    android_sdk: Some(34),
};

/// Safari 26.0's user agent on macOS, which the visionOS client is asked as.
pub const VISIONOS_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";

/// Chrome on Windows, used by the WEB client.
pub const WEB_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/// Cobalt user agent, used by the TVHTML5 fallback (as `ytm-rs/src/tv.rs`).
pub const TV_UA: &str = "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version";

/// The visionOS client (id 101), the one that returns direct video+audio URLs.
pub const VISIONOS: Client = Client {
    name: "VISIONOS",
    header_id: "101",
    version: "1.02",
    user_agent: VISIONOS_UA,
    device_make: Some("Apple"),
    device_model: Some("RealityDevice17,1"),
    os_name: "visionOS",
    os_version: "26.5.23O471",
    android_sdk: None,
};

/// The web client (id 1). Its version is refreshed from youtube.com when
/// possible; `WEB_VERSION_FALLBACK` is used until then.
pub const WEB: Client = Client {
    name: "WEB",
    header_id: "1",
    version: "2.20261201.00.00",
    user_agent: WEB_UA,
    device_make: None,
    device_model: None,
    os_name: "Windows",
    os_version: "10.0",
    android_sdk: None,
};

/// The initial version string of the WEB client when youtube.com can't be read.
pub const WEB_VERSION_FALLBACK: &str = "2.20261201.00.00";

/// The TV client (id 7), last streaming fallback.
pub const TVHTML5: Client = Client {
    name: "TVHTML5",
    header_id: "7",
    version: "5.20260707",
    user_agent: TV_UA,
    device_make: None,
    device_model: None,
    os_name: "Tizen",
    os_version: "2.4.0",
    android_sdk: None,
};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn android_identity_matches_probe() {
        assert_eq!(ANDROID.name, "ANDROID");
        assert_eq!(ANDROID.header_id, "3");
        assert_eq!(ANDROID.version, "21.45.90");
        let c = ANDROID.context();
        assert_eq!(c["clientName"], "ANDROID");
        assert_eq!(c["clientVersion"], "21.45.90");
        assert_eq!(c["androidSdkVersion"], 34);
        assert_eq!(c["osName"], "Android");
        assert_eq!(c["osVersion"], "14");
        assert_eq!(c["userAgent"], ANDROID_UA);
    }

    #[test]
    fn visionos_identity_matches_probe() {
        assert_eq!(VISIONOS.name, "VISIONOS");
        assert_eq!(VISIONOS.header_id, "101");
        assert_eq!(VISIONOS.version, "1.02");
        let c = VISIONOS.context();
        assert_eq!(c["clientName"], "VISIONOS");
        assert_eq!(c["deviceMake"], "Apple");
        assert_eq!(c["deviceModel"], "RealityDevice17,1");
        assert_eq!(c["osName"], "visionOS");
        assert_eq!(c["osVersion"], "26.5.23O471");
        assert!(c.get("androidSdkVersion").is_none());
    }

    #[test]
    fn web_and_tv_identities() {
        assert_eq!(WEB.header_id, "1");
        assert_eq!(TVHTML5.header_id, "7");
        assert_eq!(TVHTML5.version, "5.20260707");
        assert_eq!(TVHTML5.user_agent, TV_UA);
    }
}
