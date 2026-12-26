//! The signed-in Google session: the youtube.com cookies the sign-in window
//! captured, plus which signed-in account/channel they belong to.
//!
//! Ported from `ytm-rs/src/webmusic.rs` (`Session`): the `SAPISIDHASH`
//! authorization header the web clients send, the cookie rotation Google expects
//! when it replaces cookies with `Set-Cookie`, and saving/loading.
//!
//! Secrets never appear in log lines or error messages.
//!
//! At rest (research item 27) the file is encrypted on Windows with DPAPI
//! (`CryptProtectData`, current-user scope, app-specific entropy), stored
//! as a small JSON envelope `{"v":1,"protected":"dpapi","data":"<base64>"}`.
//! The FFI is declared directly against `crypt32.dll`/`kernel32.dll`, so
//! no extra crate is needed. A legacy plaintext `session.json` still
//! loads and is rewritten in protected form on that same load
//! (migration), and if DPAPI itself fails the save falls back to
//! plaintext rather than losing the sign-in. On non-Windows builds there
//! is no OS keyring wired up: the file stays plaintext JSON, written
//! atomically with `0600` permissions on Unix — that is the stated limit
//! of the fallback, not encryption.

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use sha1::{Digest, Sha1};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::youtube::error::YtError;

/// File inside the app's youtube data directory.
const FILE: &str = "session.json";

/// On-disk envelope for a protected session (see module docs). The inner
/// payload is the same JSON a plaintext file held, so the sign-in shape
/// is unchanged once decoded.
#[derive(serde::Serialize, serde::Deserialize)]
struct Envelope {
    v: u32,
    protected: String,
    data: String,
}

/// Encode session JSON for disk: DPAPI envelope on Windows when the OS
/// call succeeds, the plain bytes otherwise (non-Windows, or DPAPI
/// failure — sign-in must keep working either way).
fn encode_stored(plain: &[u8]) -> Vec<u8> {
    #[cfg(windows)]
    {
        if let Some(cipher) = dpapi::protect(plain) {
            let envelope = Envelope { v: 1, protected: "dpapi".to_string(), data: BASE64.encode(cipher) };
            if let Ok(bytes) = serde_json::to_vec(&envelope) {
                return bytes;
            }
        }
        log::warn!("DPAPI protection failed; session file left unprotected");
    }
    plain.to_vec()
}

/// Decode bytes read from disk. Returns the session JSON and whether it
/// was stored unprotected (legacy plaintext, or a non-Windows save), so
/// the caller can migrate it. `None` when the bytes are neither a valid
/// envelope nor plausible session JSON, or DPAPI refuses to unprotect
/// (e.g. the file was copied from another Windows user) — the file is
/// left in place in that case, never deleted on a decode failure.
fn decode_stored(bytes: &[u8]) -> Option<(Vec<u8>, bool)> {
    if let Ok(envelope) = serde_json::from_slice::<Envelope>(bytes) {
        if envelope.v == 1 && envelope.protected == "dpapi" {
            let cipher = BASE64.decode(envelope.data.as_bytes()).ok()?;
            #[cfg(windows)]
            {
                return dpapi::unprotect(&cipher).map(|plain| (plain, false));
            }
            #[cfg(not(windows))]
            {
                let _ = cipher;
                log::warn!("session file is DPAPI-protected; cannot read it on this OS");
                return None;
            }
        }
    }
    // Legacy / fallback plaintext: only accept it if it parses as a
    // session, so random corruption is not mistaken for a login.
    serde_json::from_slice::<Session>(bytes).ok()?;
    Some((bytes.to_vec(), true))
}

/// Windows DPAPI via raw FFI — `crypt32.dll` is always present on
/// Windows, and declaring the two calls directly avoids a `windows`
/// crate dependency (and its build weight) for one feature.
#[cfg(windows)]
mod dpapi {
    use std::ffi::c_void;

    /// `DATA_BLOB` from `wincrypt.h`.
    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    /// Never show DPAPI UI; this runs unattended at save/load time.
    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    /// App-specific optional entropy: another app (or a generic DPAPI
    /// dump tool) running as this user still cannot unprotect the blob
    /// without knowing this value. It is not a secret key — DPAPI's
    /// per-user master key is the actual protection.
    const ENTROPY: &[u8] = b"net.youtube.desktop/session/v1";

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            description: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            data_in: *const DataBlob,
            description: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(mem: *mut c_void) -> *mut c_void;
    }

    fn blob(bytes: &[u8]) -> DataBlob {
        DataBlob { cb_data: bytes.len() as u32, pb_data: bytes.as_ptr() as *mut u8 }
    }

    /// Copy a DPAPI output blob into a `Vec` and free the original.
    ///
    /// # Safety
    /// `out` must be a blob DPAPI filled in on a successful call.
    unsafe fn take_blob(out: &DataBlob) -> Vec<u8> {
        let bytes = std::slice::from_raw_parts(out.pb_data, out.cb_data as usize).to_vec();
        LocalFree(out.pb_data as *mut c_void);
        bytes
    }

    pub fn protect(plain: &[u8]) -> Option<Vec<u8>> {
        let input = blob(plain);
        let entropy = blob(ENTROPY);
        let mut out = DataBlob { cb_data: 0, pb_data: std::ptr::null_mut() };
        // SAFETY: all pointers are valid for the call; DPAPI allocates
        // `out.pb_data`, freed in take_blob. Description is null.
        let ok = unsafe {
            CryptProtectData(&input, std::ptr::null(), &entropy, std::ptr::null_mut(), std::ptr::null_mut(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        };
        if ok == 0 || out.pb_data.is_null() {
            return None;
        }
        Some(unsafe { take_blob(&out) })
    }

    pub fn unprotect(cipher: &[u8]) -> Option<Vec<u8>> {
        let input = blob(cipher);
        let entropy = blob(ENTROPY);
        let mut out = DataBlob { cb_data: 0, pb_data: std::ptr::null_mut() };
        // SAFETY: as in protect; description out-param is null (we do
        // not need the description string DPAPI would allocate).
        let ok = unsafe {
            CryptUnprotectData(&input, std::ptr::null_mut(), &entropy, std::ptr::null_mut(), std::ptr::null_mut(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
        };
        if ok == 0 || out.pb_data.is_null() {
            return None;
        }
        Some(unsafe { take_blob(&out) })
    }
}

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

    /// Save to `dir/session.json` (DPAPI-protected on Windows; see the
    /// module docs). Written to a temp file and renamed over the target,
    /// so a crash mid-save cannot truncate the only copy of the login.
    /// Returns whether it was written.
    pub fn save(&self, dir: &Path) -> bool {
        if let Err(e) = std::fs::create_dir_all(dir) {
            log::warn!("couldn't create session directory {}: {e}", dir.display());
            return false;
        }
        let plain = match serde_json::to_vec(self) {
            Ok(bytes) => bytes,
            Err(e) => {
                log::warn!("couldn't encode session: {e}");
                return false;
            }
        };
        let stored = encode_stored(&plain);
        let target = dir.join(FILE);
        let tmp = dir.join(format!("{FILE}.tmp"));
        if let Err(e) = std::fs::write(&tmp, &stored) {
            log::warn!("couldn't write session file: {e}");
            return false;
        }
        #[cfg(unix)]
        {
            // Plaintext fallback on Unix: owner-only, like an SSH key.
            use std::os::unix::fs::PermissionsExt as _;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        match std::fs::rename(&tmp, &target) {
            Ok(()) => true,
            Err(e) => {
                // Windows rename cannot replace an existing file in some
                // cases (target open elsewhere); fall back to a direct
                // write so the rotated cookies are not lost.
                log::warn!("couldn't replace session file ({e}); writing directly");
                let _ = std::fs::remove_file(&tmp);
                std::fs::write(&target, &stored).is_ok()
            }
        }
    }

    /// Load `dir/session.json`, if present and valid. A legacy plaintext
    /// file is migrated to the protected form on Windows as part of the
    /// load (best effort: a failed rewrite still returns the session).
    pub fn load(dir: &Path) -> Option<Self> {
        let bytes = std::fs::read(dir.join(FILE)).ok()?;
        let (plain, was_plaintext) = decode_stored(&bytes)?;
        let session = serde_json::from_slice::<Self>(&plain).ok()?;
        if was_plaintext {
            #[cfg(windows)]
            {
                if session.save(dir) {
                    log::info!("migrated plaintext session file to DPAPI-protected form");
                }
            }
        }
        Some(session)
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

    /// Whether two sessions belong to the same Google account, whichever
    /// channel each acts as. Used to decide whether account-linked state
    /// (the persisted visitor data) survives a session change: a channel
    /// switch keeps it, signing in as someone else does not.
    pub fn same_account(&self, other: &Self) -> bool {
        fn id<'a>(s: &'a Session) -> Option<&'a str> {
            s.get("SAPISID").or_else(|| s.get("__Secure-1PAPISID"))
        }
        match (id(self), id(other)) {
            (Some(a), Some(b)) => a == b,
            _ => false,
        }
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
    fn legacy_plaintext_file_still_loads() {
        let dir = std::env::temp_dir().join(format!("ytcore-session-legacy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // The pre-item-27 on-disk shape, byte for byte.
        std::fs::write(dir.join(FILE), br#"{"cookie":"SID=a; SAPISID=k","session_index":0,"page_id":null}"#).unwrap();
        let loaded = Session::load(&dir).unwrap();
        assert_eq!(loaded.cookie(), "SID=a; SAPISID=k");
        // On Windows the load migrates the file; the cookie must not be
        // readable in the stored bytes afterwards. Off Windows the
        // documented fallback keeps plaintext, so only check there that
        // a second load still works.
        #[cfg(windows)]
        {
            let stored = std::fs::read_to_string(dir.join(FILE)).unwrap();
            assert!(!stored.contains("SAPISID=k"), "migrated file must not hold the cookie in clear");
        }
        assert!(Session::load(&dir).is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn decode_stored_rejects_garbage_and_foreign_envelopes() {
        assert!(decode_stored(b"not json").is_none());
        assert!(decode_stored(br#"{"unrelated":true}"#).is_none());
        assert!(decode_stored(br#"{"v":99,"protected":"dpapi","data":"AA=="}"#).is_none());
        assert!(decode_stored(br#"{"v":1,"protected":"dpapi","data":"!!!not-base64!!!"}"#).is_none());
    }

    #[test]
    fn debug_does_not_leak_cookies() {
        let s = Session::new("SID=secret; SAPISID=secret".into(), 0, None);
        let text = format!("{s:?}");
        assert!(!text.contains("secret"));
        assert!(text.contains("<redacted>"));
    }
}
