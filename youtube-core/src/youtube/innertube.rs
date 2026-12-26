//! The generic InnerTube call: `POST https://www.youtube.com/youtubei/v1/{endpoint}`
//! with a client's context, optional signed-in headers, visitor data handling,
//! and error mapping to [`YtError`].
//!
//! Read-only endpoints (browse/search/next/player/account reads) get two
//! speed/robustness treatments, both invisible to callers:
//!
//! - **Retry**: a network failure or an HTTP 429/5xx answer is retried up to
//!   [`MAX_TRIES`] tries with jittered exponential backoff, honouring a
//!   `Retry-After` seconds header when present. Mutating endpoints
//!   (like/subscribe/playlist edits/…) are never retried: a timed-out like
//!   may already have landed, and repeating it could toggle state twice.
//! - **In-flight de-duplication**: identical concurrent read-only calls
//!   (same client, endpoint, body, locale, visitor and session) share one
//!   request; every waiter gets a clone of the one result. This is what
//!   stops e.g. the home feed and a background warm-up, or two components
//!   asking for the same history, from paying for the same round trip twice.
//!
//! Visitor data can be persisted to disk ([`InnertubeClient::load_visitor_store`])
//! so a fresh launch already carries the visitor YouTube minted last time —
//! in particular the VISIONOS visitor, whose absence otherwise costs the
//! first play a refused-then-retried player round trip.
//!
//! Never logs cookies, authorization headers, visitor data or signed stream URLs.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use sha1::{Digest, Sha1};

use crate::youtube::clients::Client;
use crate::youtube::error::YtError;
use crate::youtube::session::{set_cookies, Session};

/// Origin of the InnerTube API.
pub const ORIGIN: &str = "https://www.youtube.com";

/// Base for all API endpoints.
pub const API_BASE: &str = "https://www.youtube.com/youtubei/v1";

/// The maximum characters of an error body kept in [`YtError::Http`].
const ERROR_BODY_LIMIT: usize = 300;

/// Total tries for a read-only call (the first try plus retries).
const MAX_TRIES: u32 = 3;

/// First retry delay before jitter; doubles per failed try.
const RETRY_BASE: Duration = Duration::from_millis(300);

/// Longest `Retry-After` honoured in full. A longer one is capped here so a
/// hostile or broken header can't park a page load for minutes; the call
/// still waits far longer than the plain backoff would.
const RETRY_AFTER_CAP: Duration = Duration::from_secs(30);

/// File inside the session directory holding the persisted visitor data.
const VISITOR_FILE: &str = "visitor.json";

/// One in-flight de-duplicated call: a unique id (so a finishing leader only
/// removes its own entry) and the channel its result is broadcast on.
type Inflight = Arc<Mutex<HashMap<String, (u64, tokio::sync::broadcast::Sender<Arc<Result<Value, YtError>>>)>>>;

/// An InnerTube client bound to one HTTP client and one `visitorData` cache.
pub struct InnertubeClient {
    http: reqwest::Client,
    visitor: Mutex<Option<String>>,
    /// Visitor data minted for the VISIONOS client, kept apart from `visitor`:
    /// googlevideo range-limits VISIONOS stream URLs minted with a WEB/account
    /// visitor (the first open-ended `Range: bytes=0-` request gets 403).
    visionos_visitor: Mutex<Option<String>>,
    /// Where visitor data is persisted, once [`Self::load_visitor_store`]
    /// has been called. `None` (tests, one-off clients) keeps it memory-only.
    visitor_store: Mutex<Option<PathBuf>>,
    locale: Mutex<(String, String)>,
    /// Origin the API is asked at; `ORIGIN` in the app, a local test server in tests.
    origin: String,
    /// Read-only calls currently on the wire, by de-duplication key.
    inflight: Inflight,
    inflight_seq: AtomicU64,
    /// First retry delay; a field so tests can shrink it.
    retry_base: Duration,
}

impl InnertubeClient {
    /// A client with English (US) locale and no visitor data yet.
    /// `http` should be a reqwest client with rustls and a normal timeout.
    pub fn new(http: reqwest::Client) -> Self {
        Self::with_origin(http, ORIGIN)
    }

    /// A client whose API origin is `origin` (e.g. `http://127.0.0.1:1234`), for tests.
    pub fn with_origin(http: reqwest::Client, origin: &str) -> Self {
        Self {
            http,
            visitor: Mutex::new(None),
            visionos_visitor: Mutex::new(None),
            visitor_store: Mutex::new(None),
            locale: Mutex::new(("en".to_owned(), "US".to_owned())),
            origin: origin.to_owned(),
            inflight: Arc::new(Mutex::new(HashMap::new())),
            inflight_seq: AtomicU64::new(0),
            retry_base: RETRY_BASE,
        }
    }

    /// The HTTP client used for API calls (and media downloads).
    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    /// The origin API calls go to.
    pub fn origin(&self) -> &str {
        &self.origin
    }

    /// Set the content language (`hl`) and region (`gl`) sent with every call.
    pub fn set_locale(&self, hl: &str, gl: &str) {
        if let Ok(mut l) = self.locale.lock() {
            *l = (hl.to_owned(), gl.to_owned());
        }
    }

    /// The current `(hl, gl)`.
    pub fn locale(&self) -> (String, String) {
        self.locale.lock().map(|l| l.clone()).unwrap_or_else(|_| ("en".to_owned(), "US".to_owned()))
    }

    /// The cached visitor data, or an empty string when none has been seen yet.
    pub fn visitor_data(&self) -> String {
        self.visitor.lock().ok().and_then(|v| v.clone()).unwrap_or_default()
    }

    /// Store the visitor data taken from a response's `responseContext.visitorData`.
    /// Persisted when a visitor store is loaded and the value changed.
    pub fn set_visitor(&self, visitor: &str) {
        if visitor.is_empty() {
            return;
        }
        let changed = match self.visitor.lock() {
            Ok(mut v) if v.as_deref() != Some(visitor) => {
                *v = Some(visitor.to_owned());
                true
            }
            _ => false,
        };
        if changed {
            self.persist_visitors();
        }
    }

    /// The cached visitor data for the VISIONOS client, or an empty string when
    /// no VISIONOS response has been seen yet.
    pub fn visionos_visitor_data(&self) -> String {
        self.visionos_visitor.lock().ok().and_then(|v| v.clone()).unwrap_or_default()
    }

    /// Store the visitor data minted by a VISIONOS response.
    /// Persisted when a visitor store is loaded and the value changed.
    pub fn set_visionos_visitor(&self, visitor: &str) {
        if visitor.is_empty() {
            return;
        }
        let changed = match self.visionos_visitor.lock() {
            Ok(mut v) if v.as_deref() != Some(visitor) => {
                *v = Some(visitor.to_owned());
                true
            }
            _ => false,
        };
        if changed {
            self.persist_visitors();
        }
    }

    /// Load persisted visitor data from `dir/visitor.json` (the session
    /// directory) and remember the path, so later visitor updates are
    /// written back. A missing or unreadable file just leaves the slots
    /// empty — the first responses mint fresh visitors as before. Call
    /// once at startup, before any request is made.
    pub fn load_visitor_store(&self, dir: &Path) {
        let path = dir.join(VISITOR_FILE);
        if let Ok(mut store) = self.visitor_store.lock() {
            *store = Some(path.clone());
        }
        let Ok(bytes) = std::fs::read(&path) else { return };
        let Ok(saved) = serde_json::from_slice::<Value>(&bytes) else { return };
        // Straight into the slots, not via the setters: loading must not
        // rewrite the file it just read.
        if let Some(v) = saved.get("visitor").and_then(Value::as_str).filter(|v| !v.is_empty()) {
            if let Ok(mut slot) = self.visitor.lock() {
                *slot = Some(v.to_owned());
            }
        }
        if let Some(v) = saved.get("visionosVisitor").and_then(Value::as_str).filter(|v| !v.is_empty()) {
            if let Ok(mut slot) = self.visionos_visitor.lock() {
                *slot = Some(v.to_owned());
            }
        }
    }

    /// Forget both visitors, in memory and on disk. For sign-out and for
    /// signing in as a different account: the WEB visitor can be tied to
    /// the account that minted it, so it must not follow another login.
    /// The next responses mint fresh ones.
    pub fn clear_visitors(&self) {
        if let Ok(mut v) = self.visitor.lock() {
            *v = None;
        }
        if let Ok(mut v) = self.visionos_visitor.lock() {
            *v = None;
        }
        let path = self.visitor_store.lock().ok().and_then(|s| s.clone());
        if let Some(path) = path {
            let _ = std::fs::remove_file(path);
        }
    }

    /// Write both visitors to the store file (temp file + rename, so a
    /// crash mid-write can't leave a torn file). Best-effort and silent:
    /// visitor data is an optimisation, never worth failing a call over,
    /// and its value is never logged.
    fn persist_visitors(&self) {
        let path = match self.visitor_store.lock() {
            Ok(store) => match store.clone() {
                Some(p) => p,
                None => return,
            },
            Err(_) => return,
        };
        let data = json!({
            "visitor": self.visitor_data(),
            "visionosVisitor": self.visionos_visitor_data(),
        });
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, data.to_string()).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }

    /// The visitor sent to `client`: VISIONOS uses its own visitor only, never
    /// the shared WEB/ANDROID one (googlevideo serves a range-limited stream for
    /// VISIONOS URLs minted with a WEB visitor, e.g. the signed-in home feed's).
    fn visitor_for(&self, client: &Client) -> String {
        if client.name == "VISIONOS" {
            self.visionos_visitor_data()
        } else {
            self.visitor_data()
        }
    }

    /// Call `endpoint` as `client`. `body` is merged with the client context
    /// (`context.client` plus `hl`, `gl`, `visitorData`).
    ///
    /// When `session` is given, the request is signed with `Cookie`,
    /// `Authorization: SAPISIDHASH ...`, `X-Goog-AuthUser` and optional
    /// `X-Goog-PageId`; `Set-Cookie` headers of the answer are noted on the
    /// session for rotation via [`Session::take_replaced`].
    ///
    /// Read-only endpoints are retried on transient failure and identical
    /// concurrent calls are de-duplicated (see the module docs). Mutating
    /// endpoints go out exactly once, as before.
    pub async fn call(&self, client: &Client, endpoint: &str, body: Value, session: Option<&Session>) -> Result<Value, YtError> {
        if !is_read_only(endpoint) {
            return self.call_with_retry(client, endpoint, body, session, false).await;
        }
        // De-duplication: the first identical caller leads, later ones wait
        // on its result. The map lock is never held across an await.
        let key = self.dedup_key(client, endpoint, &body, session);
        let (guard, waiting) = {
            let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            match map.get(&key) {
                Some((_, tx)) => (None, Some(tx.subscribe())),
                None => {
                    let (tx, _) = tokio::sync::broadcast::channel(4);
                    let id = self.inflight_seq.fetch_add(1, Ordering::Relaxed);
                    map.insert(key.clone(), (id, tx.clone()));
                    (Some(InflightGuard { map: Arc::clone(&self.inflight), key, id, tx, done: false }), None)
                }
            }
        };
        if let Some(mut rx) = waiting {
            return match rx.recv().await {
                Ok(shared) => (*shared).clone(),
                // The leader vanished without broadcasting (its guard
                // broadcasts a cancellation, so this is only belt-and-braces).
                Err(_) => Err(YtError::Network("in-flight request was cancelled".into())),
            };
        }
        let guard = guard.expect("leader has a guard");
        let result = self.call_with_retry(client, endpoint, body, session, true).await;
        guard.finish(&result);
        result
    }

    /// The de-duplication identity of a call: everything that can change the
    /// answer. Hashed, because the body can carry continuation tokens and
    /// the session part is a cookie — neither belongs in a map key in the
    /// clear, and the key is never logged.
    fn dedup_key(&self, client: &Client, endpoint: &str, body: &Value, session: Option<&Session>) -> String {
        let (hl, gl) = self.locale();
        let mut h = Sha1::new();
        for part in [
            self.origin.as_str(),
            client.name,
            client.version,
            endpoint,
            &hl,
            &gl,
            &self.visitor_for(client),
            session.map(|s| s.cookie()).unwrap_or_default(),
            session.and_then(|s| s.channel()).unwrap_or_default(),
            &body.to_string(),
        ] {
            h.update(part.as_bytes());
            h.update([0u8]);
        }
        format!("{:x}", h.finalize())
    }

    /// One logical call: a single try, or up to [`MAX_TRIES`] tries with
    /// jittered backoff when `retry` and the failure is transient. Each try
    /// rebuilds the request, so the signing timestamp and visitor are fresh.
    async fn call_with_retry(&self, client: &Client, endpoint: &str, body: Value, session: Option<&Session>, retry: bool) -> Result<Value, YtError> {
        let tries = if retry { MAX_TRIES } else { 1 };
        let mut attempt = 0;
        loop {
            attempt += 1;
            match self.call_once(client, endpoint, body.clone(), session).await {
                Ok(value) => return Ok(value),
                Err(failure) if attempt < tries && failure.retryable => {
                    tokio::time::sleep(backoff_delay(self.retry_base, attempt, failure.retry_after, jitter_seed())).await;
                }
                Err(failure) => return Err(failure.error),
            }
        }
    }

    /// A single try of the call, reporting whether a failure is worth
    /// retrying and any `Retry-After` the server sent.
    async fn call_once(&self, client: &Client, endpoint: &str, mut body: Value, session: Option<&Session>) -> Result<Value, CallFailure> {
        let (hl, gl) = self.locale();
        let visitor = self.visitor_for(client);
        let mut ctx_client = client.context();
        ctx_client["hl"] = json!(hl);
        ctx_client["gl"] = json!(gl);
        if !visitor.is_empty() {
            ctx_client["visitorData"] = json!(visitor);
        }
        // Keep any caller-provided context fields, but always put the client first.
        if !body.is_object() {
            body = json!({});
        }
        let mut context = body.get("context").cloned().filter(Value::is_object).unwrap_or_else(|| json!({}));
        context["client"] = ctx_client;
        body["context"] = context;

        let url = format!("{}/youtubei/v1/{endpoint}?prettyPrint=false", self.origin);
        let mut req = self
            .http
            .post(&url)
            .header("Content-Type", "application/json")
            .header("User-Agent", client.user_agent)
            .header("X-YouTube-Client-Name", client.header_id)
            .header("X-YouTube-Client-Version", client.version)
            .header("Origin", &self.origin)
            .header("X-Origin", &self.origin);
        if !visitor.is_empty() {
            req = req.header("X-Goog-Visitor-Id", &visitor);
        }
        if let Some(session) = session {
            // A signing failure (no SAPISID) will not fix itself: no retry.
            req = session.sign(req, &self.origin).map_err(CallFailure::permanent)?;
        }
        let resp = req.json(&body).send().await.map_err(|e| CallFailure {
            retryable: !e.is_builder() && !e.is_redirect(),
            retry_after: None,
            error: YtError::Network(e.without_url().to_string()),
        })?;

        let status = resp.status();
        let retry_after = resp.headers().get("retry-after").and_then(|v| v.to_str().ok()).and_then(parse_retry_after);
        if let Some(session) = session {
            let cookies = set_cookies(resp.headers());
            if !cookies.is_empty() {
                session.note_replaced(cookies);
            }
        }
        let text = resp.text().await.map_err(|e| CallFailure {
            retryable: true,
            retry_after,
            error: YtError::Network(e.without_url().to_string()),
        })?;
        if !status.is_success() {
            let excerpt: String = text.chars().take(ERROR_BODY_LIMIT).collect();
            return Err(CallFailure {
                retryable: retryable_status(status.as_u16()),
                retry_after,
                error: YtError::Http(status.as_u16(), excerpt),
            });
        }
        let value: Value = serde_json::from_str(&text).map_err(|e| CallFailure::permanent(YtError::Parse(format!("{endpoint}: {e}"))))?;
        if let Some(v) = value.pointer("/responseContext/visitorData").and_then(Value::as_str) {
            if client.name == "VISIONOS" {
                self.set_visionos_visitor(v);
            } else {
                self.set_visitor(v);
            }
        }
        Ok(value)
    }

    /// A signed-in `call`: `YtError::NotSignedIn` when there is no session.
    pub async fn call_signed(&self, client: &Client, endpoint: &str, body: Value, session: Option<&Session>) -> Result<Value, YtError> {
        let s = session.ok_or(YtError::NotSignedIn)?;
        self.call(client, endpoint, body, Some(s)).await
    }
}

/// Whether `endpoint` only reads. The allowlist is deliberate: anything not
/// named here — `like/like`, `subscription/subscribe`, `browse/edit_playlist`,
/// comment/feedback posts, future endpoints — is treated as mutating and is
/// neither retried nor de-duplicated.
fn is_read_only(endpoint: &str) -> bool {
    matches!(endpoint, "browse" | "search" | "next" | "player" | "account/account_menu" | "account/accounts_list")
}

/// Whether an HTTP status is a transient refusal worth another try:
/// rate-limited (429) or a server error (5xx). Other 4xx answers (403
/// permission, 400 bad request) would only repeat.
fn retryable_status(status: u16) -> bool {
    status == 429 || (500..=599).contains(&status)
}

/// A `Retry-After` header in its seconds form. The HTTP-date form is not
/// parsed; YouTube sends seconds when it sends the header at all, and an
/// unparsed value simply falls back to the plain backoff.
fn parse_retry_after(value: &str) -> Option<Duration> {
    value.trim().parse::<u64>().ok().map(Duration::from_secs)
}

/// The wait before the next try after `failed_attempt` (1-based) failures:
/// `base * 2^(failed_attempt-1)` with full jitter (half fixed, half spread
/// by `jitter_seed`), raised to a `Retry-After` when the server asked for
/// longer (capped at [`RETRY_AFTER_CAP`]).
fn backoff_delay(base: Duration, failed_attempt: u32, retry_after: Option<Duration>, jitter_seed: u64) -> Duration {
    let exp = base.saturating_mul(1u32 << failed_attempt.saturating_sub(1).min(10));
    let half = exp / 2;
    let jitter = if half.is_zero() { Duration::ZERO } else { Duration::from_nanos((jitter_seed % (half.as_nanos() as u64).max(1)) as u64) };
    let delay = half + jitter;
    match retry_after {
        Some(asked) => delay.max(asked.min(RETRY_AFTER_CAP)),
        None => delay,
    }
}

/// A cheap per-call jitter source (no rand dependency for one delay).
fn jitter_seed() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| (d.as_nanos() as u64) ^ (d.as_secs() << 21))
        .unwrap_or(0x9e37_79b9_7f4a_7c15)
}

/// One failed try: the error to report if no retry follows, and whether a
/// retry could help.
struct CallFailure {
    error: YtError,
    retryable: bool,
    retry_after: Option<Duration>,
}

impl CallFailure {
    fn permanent(error: YtError) -> Self {
        Self { error, retryable: false, retry_after: None }
    }
}

/// The leader's seat in the in-flight map. `finish` broadcasts the result
/// and frees the seat; dropping without finishing (the leader future was
/// cancelled) frees the seat and broadcasts a cancellation, so waiters can
/// never hang on a dead leader.
struct InflightGuard {
    map: Inflight,
    key: String,
    id: u64,
    tx: tokio::sync::broadcast::Sender<Arc<Result<Value, YtError>>>,
    done: bool,
}

impl InflightGuard {
    fn finish(mut self, result: &Result<Value, YtError>) {
        self.release();
        let _ = self.tx.send(Arc::new(result.clone()));
        self.done = true;
    }

    fn release(&self) {
        if let Ok(mut map) = self.map.lock() {
            if map.get(&self.key).is_some_and(|(id, _)| *id == self.id) {
                map.remove(&self.key);
            }
        }
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if !self.done {
            self.release();
            let _ = self.tx.send(Arc::new(Err(YtError::Network("in-flight request was cancelled".into()))));
        }
    }
}

/// Whether a YouTube response says the user is not signed in: a `LOGIN_REQUIRED`
/// playability status.
pub fn is_login_required(resp: &Value) -> bool {
    let status = resp.pointer("/playabilityStatus/status").and_then(Value::as_str).unwrap_or_default();
    status == "LOGIN_REQUIRED"
}

/// The human reason from a playability status, if any.
pub fn playability_reason(resp: &Value) -> Option<String> {
    resp.pointer("/playabilityStatus/reason").and_then(Value::as_str).map(str::to_owned)
}

/// A counted multi-connection HTTP server for tests across this crate:
/// every connection is answered by `reply(request_index, raw_request)`,
/// optionally after `delay`. Returns the origin and the request counter.
#[cfg(test)]
pub(crate) mod test_server {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    pub(crate) fn json_response(status: &str, body: &str, extra_headers: &str) -> Vec<u8> {
        format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra_headers}Connection: close\r\n\r\n{body}", body.len()).into_bytes()
    }

    pub(crate) async fn serve_loop<F>(delay: Duration, reply: F) -> (String, Arc<AtomicUsize>)
    where
        F: Fn(usize, &str) -> Vec<u8> + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let count = Arc::new(AtomicUsize::new(0));
        let reply = Arc::new(reply);
        let counter = Arc::clone(&count);
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let index = counter.fetch_add(1, Ordering::SeqCst);
                let reply = Arc::clone(&reply);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 8192];
                    loop {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        let s = String::from_utf8_lossy(&buf);
                        if let Some(head_end) = s.find("\r\n\r\n") {
                            let cl = s[..head_end]
                                .lines()
                                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                                .unwrap_or(0);
                            if buf.len() >= head_end + 4 + cl {
                                break;
                            }
                        }
                    }
                    if !delay.is_zero() {
                        tokio::time::sleep(delay).await;
                    }
                    let req = String::from_utf8_lossy(&buf).to_string();
                    let _ = sock.write_all(&reply(index, &req)).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        (format!("http://{addr}"), count)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::youtube::clients::{ANDROID, WEB};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    /// Start a one-request local HTTP server. Returns `(origin, join handle)`;
    /// the handle resolves to the raw request text that was received.
    async fn serve_once(reply: impl FnOnce(&str) -> Vec<u8> + Send + 'static) -> (String, tokio::task::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut tmp = [0u8; 8192];
            loop {
                let n = sock.read(&mut tmp).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
                let s = String::from_utf8_lossy(&buf);
                if let Some(head_end) = s.find("\r\n\r\n") {
                    let head = &s[..head_end];
                    let cl = head
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                        .unwrap_or(0);
                    if buf.len() >= head_end + 4 + cl {
                        break;
                    }
                }
            }
            let req = String::from_utf8_lossy(&buf).to_string();
            let resp = reply(&req);
            let _ = sock.write_all(&resp).await;
            let _ = sock.shutdown().await;
            req
        });
        (format!("http://{addr}"), handle)
    }

    fn json_response(status: &str, body: &str, extra_headers: &str) -> Vec<u8> {
        format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra_headers}Connection: close\r\n\r\n{body}", body.len()).into_bytes()
    }

    #[tokio::test]
    async fn call_adds_context_locale_and_headers() {
        let (origin, handle) = serve_once(|_| json_response("200 OK", r#"{"responseContext":{"visitorData":"VISITOR123"},"ok":true}"#, "")).await;
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        let client = InnertubeClient::with_origin(http, &origin);
        client.set_locale("bn", "BD");
        let body = json!({"query": "hello"});
        let resp = client.call(&ANDROID, "search", body, None).await.unwrap();
        let raw = handle.await.unwrap();
        let lower = raw.to_ascii_lowercase();
        assert_eq!(resp["responseContext"]["visitorData"], "VISITOR123");
        assert_eq!(resp["ok"], true);
        assert!(raw.starts_with("POST /youtubei/v1/search?prettyPrint=false "));
        assert!(lower.contains("x-youtube-client-name: 3"));
        assert!(lower.contains("x-youtube-client-version: 21.45.90"));
        assert!(raw.contains("\"clientName\":\"ANDROID\""));
        assert!(raw.contains("\"hl\":\"bn\""));
        assert!(raw.contains("\"gl\":\"BD\""));
        assert!(raw.contains("\"query\":\"hello\""));
        // The visitor from the response is cached for the next call.
        assert_eq!(client.visitor_data(), "VISITOR123");
    }

    #[tokio::test]
    async fn visionos_call_uses_its_own_visitor() {
        use crate::youtube::clients::VISIONOS;
        let (origin, handle) = serve_once(|_| json_response("200 OK", r#"{"responseContext":{"visitorData":"VOS_VISITOR"},"ok":true}"#, "")).await;
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        let client = InnertubeClient::with_origin(http, &origin);
        // A WEB/account visitor must never be sent to the VISIONOS client...
        client.set_visitor("WEB_VISITOR");
        client.call(&VISIONOS, "player", json!({}), None).await.unwrap();
        let raw = handle.await.unwrap();
        assert!(!raw.contains("WEB_VISITOR"), "VISIONOS call leaked the shared visitor: {raw}");
        assert!(!raw.to_ascii_lowercase().contains("x-goog-visitor-id"));
        // ...and the VISIONOS visitor stays in its own slot.
        assert_eq!(client.visionos_visitor_data(), "VOS_VISITOR");
        assert_eq!(client.visitor_data(), "WEB_VISITOR");
    }

    #[tokio::test]
    async fn call_signs_with_session_and_notes_set_cookie() {
        let (origin, handle) = serve_once(|_| json_response("200 OK", r#"{"ok":true}"#, "Set-Cookie: __Secure-1PSIDTS=new; Domain=.youtube.com\r\n")).await;
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        let client = InnertubeClient::with_origin(http, &origin);
        let session = Session::new("SID=a; SAPISID=k; __Secure-1PSIDTS=old".into(), 0, None);
        client.call(&WEB, "browse", json!({"browseId": "FEwhat_to_watch"}), Some(&session)).await.unwrap();
        let raw = handle.await.unwrap();
        let lower = raw.to_ascii_lowercase();
        assert!(lower.contains("authorization: sapisidhash "));
        assert!(lower.contains("x-goog-authuser: 0"));
        assert!(raw.contains("SID=a; SAPISID=k; __Secure-1PSIDTS=old"));
        // Never logged, only remembered on the session.
        let replaced = session.take_replaced();
        assert_eq!(replaced, vec!["__Secure-1PSIDTS=new; Domain=.youtube.com".to_string()]);
        let updated = session.updated(replaced.iter().map(String::as_str)).unwrap();
        assert_eq!(updated.cookie(), "SID=a; SAPISID=k; __Secure-1PSIDTS=new");
    }

    #[tokio::test]
    async fn call_signed_without_session_is_not_signed_in() {
        let http = reqwest::Client::new();
        let client = InnertubeClient::new(http);
        let err = client.call_signed(&WEB, "browse", json!({}), None).await.unwrap_err();
        assert!(matches!(err, YtError::NotSignedIn));
        assert_eq!(err.code(), "not_signed_in");
    }

    #[tokio::test]
    async fn http_error_becomes_yt_error() {
        let (origin, handle) = serve_once(|_| json_response("403 Forbidden", r#"{"error":{"code":403,"status":"PERMISSION_DENIED"}}"#, "")).await;
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        let client = InnertubeClient::with_origin(http, &origin);
        let err = client.call(&ANDROID, "player", json!({}), None).await.unwrap_err();
        let _ = handle.await;
        match err {
            YtError::Http(403, body) => {
                assert!(body.contains("PERMISSION_DENIED"));
                assert!(body.len() <= ERROR_BODY_LIMIT);
            }
            other => panic!("expected Http(403), got {other:?}"),
        }
    }

    #[tokio::test]
    async fn invalid_json_becomes_parse_error() {
        let (origin, handle) = serve_once(|_| json_response("200 OK", "not json", "")).await;
        let http = reqwest::Client::builder().timeout(std::time::Duration::from_secs(5)).build().unwrap();
        let client = InnertubeClient::with_origin(http, &origin);
        let err = client.call(&ANDROID, "player", json!({}), None).await.unwrap_err();
        let _ = handle.await;
        assert!(matches!(err, YtError::Parse(_)));
    }

    #[test]
    fn read_only_allowlist_excludes_mutations() {
        for ep in ["browse", "search", "next", "player", "account/account_menu", "account/accounts_list"] {
            assert!(is_read_only(ep), "{ep}");
        }
        for ep in ["like/like", "like/removelike", "subscription/subscribe", "subscription/unsubscribe", "browse/edit_playlist", "feedback", "comment/create_comment"] {
            assert!(!is_read_only(ep), "{ep}");
        }
        assert!(retryable_status(429) && retryable_status(500) && retryable_status(503));
        assert!(!retryable_status(400) && !retryable_status(401) && !retryable_status(403) && !retryable_status(404));
    }

    #[test]
    fn backoff_grows_jitters_and_honours_retry_after() {
        let base = Duration::from_millis(300);
        for seed in [0u64, 1, 123_456_789, u64::MAX] {
            let first = backoff_delay(base, 1, None, seed);
            assert!(first >= Duration::from_millis(150) && first <= Duration::from_millis(300), "{first:?}");
            let second = backoff_delay(base, 2, None, seed);
            assert!(second >= Duration::from_millis(300) && second <= Duration::from_millis(600), "{second:?}");
        }
        // Retry-After wins over the plain backoff, and is capped.
        assert_eq!(backoff_delay(base, 1, Some(Duration::from_secs(5)), 0), Duration::from_secs(5));
        assert_eq!(backoff_delay(base, 1, Some(Duration::from_secs(3600)), 0), RETRY_AFTER_CAP);
        assert_eq!(parse_retry_after(" 7 "), Some(Duration::from_secs(7)));
        assert_eq!(parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT"), None);
    }

    fn fast_client(origin: &str) -> InnertubeClient {
        let http = reqwest::Client::builder().timeout(Duration::from_secs(5)).build().unwrap();
        let mut client = InnertubeClient::with_origin(http, origin);
        client.retry_base = Duration::from_millis(2);
        client
    }

    #[tokio::test]
    async fn read_only_call_retries_5xx_then_succeeds() {
        use std::sync::atomic::Ordering;
        let (origin, count) = test_server::serve_loop(Duration::ZERO, |i, _| {
            if i < 2 {
                test_server::json_response("503 Service Unavailable", r#"{"error":{}}"#, "")
            } else {
                test_server::json_response("200 OK", r#"{"ok":true}"#, "")
            }
        })
        .await;
        let client = fast_client(&origin);
        let resp = client.call(&WEB, "browse", json!({"browseId": "FEhistory"}), None).await.unwrap();
        assert_eq!(resp["ok"], true);
        assert_eq!(count.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn read_only_call_retries_429_with_retry_after_and_gives_up_after_max_tries() {
        use std::sync::atomic::Ordering;
        let (origin, count) = test_server::serve_loop(Duration::ZERO, |_, _| {
            test_server::json_response("429 Too Many Requests", r#"{"error":{}}"#, "Retry-After: 0\r\n")
        })
        .await;
        let client = fast_client(&origin);
        let err = client.call(&WEB, "search", json!({"query": "x"}), None).await.unwrap_err();
        assert!(matches!(err, YtError::Http(429, _)));
        assert_eq!(count.load(Ordering::SeqCst), MAX_TRIES as usize);
    }

    #[tokio::test]
    async fn mutating_call_is_never_retried() {
        use std::sync::atomic::Ordering;
        let (origin, count) = test_server::serve_loop(Duration::ZERO, |_, _| {
            test_server::json_response("500 Internal Server Error", r#"{"error":{}}"#, "")
        })
        .await;
        let client = fast_client(&origin);
        let session = Session::new("SID=a; SAPISID=k".into(), 0, None);
        let err = client.call(&WEB, "like/like", json!({"target": {"videoId": "v"}}), Some(&session)).await.unwrap_err();
        assert!(matches!(err, YtError::Http(500, _)));
        assert_eq!(count.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn identical_concurrent_calls_share_one_request() {
        use std::sync::atomic::Ordering;
        let (origin, count) = test_server::serve_loop(Duration::from_millis(250), |_, _| {
            test_server::json_response("200 OK", r#"{"ok":true}"#, "")
        })
        .await;
        let client = fast_client(&origin);
        let (a, b) = tokio::join!(
            client.call(&WEB, "browse", json!({"browseId": "FEhistory"}), None),
            client.call(&WEB, "browse", json!({"browseId": "FEhistory"}), None),
        );
        assert_eq!(a.unwrap()["ok"], true);
        assert_eq!(b.unwrap()["ok"], true);
        assert_eq!(count.load(Ordering::SeqCst), 1);
        // A different body is a different call, and a repeat after the
        // first finished is not served from any cache.
        let (c, d) = tokio::join!(
            client.call(&WEB, "browse", json!({"browseId": "FEhistory"}), None),
            client.call(&WEB, "browse", json!({"browseId": "VLLL"}), None),
        );
        assert!(c.is_ok() && d.is_ok());
        assert_eq!(count.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn visitor_store_round_trip_and_clear() {
        let dir = std::env::temp_dir().join(format!("ytcore-visitor-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let client = InnertubeClient::new(reqwest::Client::new());
        client.load_visitor_store(&dir);
        assert_eq!(client.visitor_data(), "");
        client.set_visitor("WEB_VISITOR");
        client.set_visionos_visitor("VOS_VISITOR");
        // A fresh client (the next launch) loads both.
        let next = InnertubeClient::new(reqwest::Client::new());
        next.load_visitor_store(&dir);
        assert_eq!(next.visitor_data(), "WEB_VISITOR");
        assert_eq!(next.visionos_visitor_data(), "VOS_VISITOR");
        // Sign-out forgets them on disk too.
        next.clear_visitors();
        assert_eq!(next.visitor_data(), "");
        let after = InnertubeClient::new(reqwest::Client::new());
        after.load_visitor_store(&dir);
        assert_eq!(after.visitor_data(), "");
        assert_eq!(after.visionos_visitor_data(), "");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn login_required_detection() {
        let resp = json!({"playabilityStatus": {"status": "LOGIN_REQUIRED", "reason": "Sign in to confirm you're not a bot"}});
        assert!(is_login_required(&resp));
        assert_eq!(playability_reason(&resp).as_deref(), Some("Sign in to confirm you're not a bot"));
        assert!(!is_login_required(&json!({"playabilityStatus": {"status": "OK"}})));
    }
}
