//! The signed-in Google session: the youtube.com cookies the sign-in window
//! captured, plus which signed-in account/channel they belong to.
//!
//! Ported from `ytm-rs/src/webmusic.rs` (`Session`): the `SAPISIDHASH`
//! authorization header the web clients send, the cookie rotation Google expects
//! when it replaces cookies with `Set-Cookie`, and saving/loading.
//!
//! Secrets never appear in log lines or error messages.

use sha1::{Digest, Sha1};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::youtube::error::YtError;

/// File inside the app's youtube data directory.
const FILE: &str = "session.json";

/// The signed-in session.
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub struct Session {
    /// The `Cookie` header value: `name=value; name=value; ...`.
    pub cookie: String,
    /// Which Google account slot this is (`X-Goog-AuthUser`), 0 for the first.
    session_index: u32,
    /// Brand channel to act as (`X-Goog-PageId`), when it isn't the account's own.
    #[serde(default)]
    page_id: Option<String>,
    /// Cookies Google replaced while answering requests made from here (from
    /// `Set-Cookie` headers), for [`Session::updated`] to fold in.
    #[serde(skip)]
    replaced: Arc<Mutex<Vec<String>>>,
}

impl std::fmt::Debug for Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never print cookies or tokens.
        f.debug_struct("Session")
            .field("cookie", &"<redacted>")
            .field("session_index", &self.session_index)
            .field("page_id", &self.page_id)
            .finish()
    }
}

impl Session {
    /// A fresh session from the sign-in window's cookie header.
    pub fn new(cookie: String, session_index: u32, page_id: Option<String>) -> Self {
        Self { cookie, session_index, page_id, replaced: Default::default() }
    }

    /// The raw `Cookie` header value.
    pub fn cookie(&self) -> &str {
        &self.cookie
    }

    /// The brand channel this session acts as; `None` for the Google account's own.
    pub fn channel(&self) -> Option<&str> {
        self.page_id.as_deref()
    }

    /// The same sign-in acting as another channel (`None`: the account's own).
    pub fn on_channel(&self, page_id: Option<String>) -> Self {
        Self { page_id, ..self.clone() }
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.cookie.split(';').find_map(|kv| kv.trim().strip_prefix(name)?.strip_prefix('='))
    }

    /// Whether the cookie header carries a first-party SAPISID cookie, needed for
    /// `SAPISIDHASH` authorization.
    pub fn has_auth_cookie(&self) -> bool {
        ["SAPISID", "__Secure-1PAPISID"].iter().any(|name| self.get(name).is_some_and(|v| !v.trim().is_empty()))
    }

    /// `SAPISIDHASH` authorization, as the web clients send it:
    /// `SAPISIDHASH <ts>_<sha1("<ts> <SAPISID> <origin>")>` (plus the 1P/3P variants).
    pub fn authorization(&self, origin: &str) -> Result<String, YtError> {
        let ts = SystemTime::now().duration_since(UNIX_EPOCH).map_err(|e| YtError::Other(e.to_string()))?.as_secs();
        let parts: Vec<String> = [("SAPISIDHASH", "SAPISID"), ("SAPISID1PHASH", "__Secure-1PAPISID"), ("SAPISID3PHASH", "__Secure-3PAPISID")]
            .iter()
            .filter_map(|(scheme, cookie)| {
                let sid = self.get(cookie)?;
                let hash = Sha1::digest(format!("{ts} {sid} {origin}"));
                Some(format!("{scheme} {ts}_{hash:x}"))
            })
            .collect();
        if parts.is_empty() {
            return Err(YtError::NotSignedIn);
        }
        Ok(parts.join(" "))
    }

    /// Add the signed-in headers for a request to `origin`: `Cookie`,
    /// `Authorization`, `X-Goog-AuthUser` and optional `X-Goog-PageId`.
    pub fn sign(&self, req: reqwest::RequestBuilder, origin: &str) -> Result<reqwest::RequestBuilder, YtError> {
        let mut req = req
            .header("Cookie", &self.cookie)
            .header("Authorization", self.authorization(origin)?)
            .header("X-Goog-AuthUser", self.session_index.to_string());
        if let Some(p) = &self.page_id {
            req = req.header("X-Goog-PageId", p);
        }
        Ok(req)
    }

    /// Remember the `Set-Cookie` values Google sent back, so the caller can fold them
    /// in with [`Session::updated`].
    pub fn note_replaced(&self, set_cookies: impl IntoIterator<Item = String>) {
        if let Ok(mut list) = self.replaced.lock() {
            list.extend(set_cookies);
        }
    }

    /// The pending `Set-Cookie` values, drained.
    pub fn take_replaced(&self) -> Vec<String> {
        self.replaced.lock().map(|mut l| std::mem::take(&mut *l)).unwrap_or_default()
    }

    /// The session with these `Set-Cookie` headers applied, when they change anything.
    /// Only youtube.com-wide cookies count, and deletions are left out: a revoked
    /// session is noticed by the signed-out answers instead.
    pub fn updated<'a>(&self, set_cookies: impl IntoIterator<Item = &'a str>) -> Option<Self> {
        let year = 1970 + unix_secs() / 31_556_952;
        let mut jar: Vec<(String, String)> = self
            .cookie
            .split(';')
            .filter_map(|kv| kv.trim().split_once('=').map(|(k, v)| (k.to_owned(), v.to_owned())))
            .collect();
        let mut changed = false;
        for line in set_cookies {
            let mut parts = line.split(';');
            let Some((name, value)) = parts.next().and_then(|kv| kv.trim().split_once('=')) else { continue };
            let attr = |key: &str| parts.clone().find_map(|a| a.trim().split_once('=').filter(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.trim()));
            let wide = attr("domain").is_some_and(|d| d.trim_start_matches('.').eq_ignore_ascii_case("youtube.com"));
            let gone = value.is_empty()
                || attr("max-age").is_some_and(|a| a.parse::<i64>().is_ok_and(|a| a <= 0))
                || attr("expires").and_then(|e| e.split(|c: char| !c.is_ascii_digit()).find(|t| t.len() == 4)?.parse::<u64>().ok()).is_some_and(|y| y < year);
            if !wide || gone {
                continue;
            }
            let name = name.trim();
            if let Some(existing) = jar.iter_mut().find(|(k, _)| k == name) {
                if existing.1 != value {
                    existing.1 = value.to_owned();
                    changed = true;
                }
            } else {
                jar.push((name.to_owned(), value.to_owned()));
                changed = true;
            }
        }
        if !changed {
            return None;
        }
        let cookie = jar.into_iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("; ");
        Some(Self { cookie, session_index: self.session_index, page_id: self.page_id.clone(), replaced: Default::default() })
    }

    /// Save to `dir/session.json`. Returns whether it was written.
    pub fn save(&self, dir: &Path) -> bool {
        let target = dir.join(FILE);
        if let Err(e) = std::fs::create_dir_all(dir) {
            log::warn!("couldn't create session directory {}: {e}", dir.display());
            return false;
        }
        match serde_json::to_vec(self) {
            Ok(bytes) => {
                if let Err(e) = std::fs::write(&target, bytes) {
                    log::warn!("couldn't write session file: {e}");
                    false
                } else {
                    true
                }
            }
            Err(e) => {
                log::warn!("couldn't encode session: {e}");
                false
            }
        }
    }

    /// Load `dir/session.json`, if present and valid.
    pub fn load(dir: &Path) -> Option<Self> {
        let bytes = std::fs::read(dir.join(FILE)).ok()?;
        serde_json::from_slice::<Self>(&bytes).ok()
    }

    /// Delete the saved session.
    pub fn remove(dir: &Path) {
        let _ = std::fs::remove_file(dir.join(FILE));
    }

    /// Whether two sessions are the same login (same `SAPISID`), even if Google
    /// rotated other cookies.
    pub fn same_login(&self, other: &Self) -> bool {
        self.get("SAPISID") == other.get("SAPISID") && self.page_id == other.page_id
    }
}

fn unix_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The `Set-Cookie` header values of a response, as strings.
pub fn set_cookies(headers: &reqwest::header::HeaderMap) -> Vec<String> {
    headers
        .get_all("set-cookie")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .map(str::to_owned)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn has_auth_cookie_checks_sapisid() {
        assert!(Session::new("SID=x; SAPISID=abc".into(), 0, None).has_auth_cookie());
        assert!(!Session::new("SID=x; SAPISID=".into(), 0, None).has_auth_cookie());
        assert!(!Session::new("SAPISID= ; __Secure-1PAPISID=".into(), 0, None).has_auth_cookie());
        assert!(Session::new("SID=x; __Secure-1PAPISID=abc".into(), 0, None).has_auth_cookie());
    }

    #[test]
    fn authorization_format_and_variants() {
        let s = Session::new("SID=a; SAPISID=k; __Secure-1PAPISID=k1; __Secure-3PAPISID=k3".into(), 0, None);
        let auth = s.authorization("https://www.youtube.com").unwrap();
        assert!(auth.starts_with("SAPISIDHASH "));
        assert!(auth.contains(" SAPISID1PHASH "));
        assert!(auth.contains(" SAPISID3PHASH "));
    }

    #[test]
    fn authorization_requires_sapisid() {
        let s = Session::new("SID=a".into(), 0, None);
        assert!(matches!(s.authorization("https://www.youtube.com"), Err(YtError::NotSignedIn)));
    }

    #[test]
    fn updated_keeps_only_youtube_wide_new_cookies() {
        let s = Session::new("SID=a; __Secure-1PSIDTS=old; SAPISID=k".into(), 0, None);
        let next = s
            .updated([
                "SID=b; Domain=.google.com",
                "SAPISID=; Domain=.youtube.com",
                "SAPISID=x; Domain=.youtube.com; Max-Age=0",
                "__Secure-1PSIDTS=new; Domain=.youtube.com",
                "SIDCC=c; Domain=.youtube.com",
            ])
            .unwrap();
        assert_eq!(next.cookie, "SID=a; __Secure-1PSIDTS=new; SAPISID=k; SIDCC=c");
    }

    #[test]
    fn updated_returns_none_when_nothing_changes() {
        let s = Session::new("SID=a; SAPISID=k".into(), 0, None);
        assert!(s.updated(["SAPISID=k; Domain=.youtube.com"]).is_none());
        assert!(s.updated(["SID=b; Domain=.google.com"]).is_none());
    }

    #[test]
    fn same_login_compares_sapisid() {
        let s = Session::new("SID=a; SAPISID=k".into(), 0, None);
        assert!(s.same_login(&Session::new("SID=b; SAPISID=k".into(), 0, None)));
        assert!(!s.same_login(&Session::new("SID=a; SAPISID=other".into(), 0, None)));
    }

    #[test]
    fn save_load_remove_round_trip() {
        let dir = std::env::temp_dir().join(format!("ytcore-session-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let s = Session::new("SID=a; SAPISID=k".into(), 1, Some("brand".into()));
        assert!(s.save(&dir));
        let loaded = Session::load(&dir).unwrap();
        assert_eq!((loaded.cookie(), loaded.session_index, loaded.channel()), ("SID=a; SAPISID=k", 1, Some("brand")));
        Session::remove(&dir);
        assert!(Session::load(&dir).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn debug_does_not_leak_cookies() {
        let s = Session::new("SID=secret; SAPISID=secret".into(), 0, None);
        let text = format!("{s:?}");
        assert!(!text.contains("secret"));
        assert!(text.contains("<redacted>"));
    }
}
