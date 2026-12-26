//! The generic InnerTube call: `POST https://www.youtube.com/youtubei/v1/{endpoint}`
//! with a client's context, optional signed-in headers, visitor data handling,
//! and error mapping to [`YtError`].
//!
//! Never logs cookies, authorization headers or signed stream URLs.

use std::sync::Mutex;

use serde_json::{json, Value};

use crate::youtube::clients::Client;
use crate::youtube::error::YtError;
use crate::youtube::session::{set_cookies, Session};

/// Origin of the InnerTube API.
pub const ORIGIN: &str = "https://www.youtube.com";

/// Base for all API endpoints.
pub const API_BASE: &str = "https://www.youtube.com/youtubei/v1";

/// The maximum characters of an error body kept in [`YtError::Http`].
const ERROR_BODY_LIMIT: usize = 300;

/// An InnerTube client bound to one HTTP client and one `visitorData` cache.
pub struct InnertubeClient {
    http: reqwest::Client,
    visitor: Mutex<Option<String>>,
    /// Visitor data minted for the VISIONOS client, kept apart from `visitor`:
    /// googlevideo range-limits VISIONOS stream URLs minted with a WEB/account
    /// visitor (the first open-ended `Range: bytes=0-` request gets 403).
    visionos_visitor: Mutex<Option<String>>,
    locale: Mutex<(String, String)>,
    /// Origin the API is asked at; `ORIGIN` in the app, a local test server in tests.
    origin: String,
}

impl InnertubeClient {
    /// A client with English (US) locale and no visitor data yet.
    /// `http` should be a reqwest client with rustls and a normal timeout.
    pub fn new(http: reqwest::Client) -> Self {
        Self { http, visitor: Mutex::new(None), visionos_visitor: Mutex::new(None), locale: Mutex::new(("en".to_owned(), "US".to_owned())), origin: ORIGIN.to_owned() }
    }

    /// A client whose API origin is `origin` (e.g. `http://127.0.0.1:1234`), for tests.
    pub fn with_origin(http: reqwest::Client, origin: &str) -> Self {
        Self { http, visitor: Mutex::new(None), visionos_visitor: Mutex::new(None), locale: Mutex::new(("en".to_owned(), "US".to_owned())), origin: origin.to_owned() }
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
    pub fn set_visitor(&self, visitor: &str) {
        if visitor.is_empty() {
            return;
        }
        if let Ok(mut v) = self.visitor.lock() {
            *v = Some(visitor.to_owned());
        }
    }

    /// The cached visitor data for the VISIONOS client, or an empty string when
    /// no VISIONOS response has been seen yet.
    pub fn visionos_visitor_data(&self) -> String {
        self.visionos_visitor.lock().ok().and_then(|v| v.clone()).unwrap_or_default()
    }

    /// Store the visitor data minted by a VISIONOS response.
    pub fn set_visionos_visitor(&self, visitor: &str) {
        if visitor.is_empty() {
            return;
        }
        if let Ok(mut v) = self.visionos_visitor.lock() {
            *v = Some(visitor.to_owned());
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
    pub async fn call(&self, client: &Client, endpoint: &str, mut body: Value, session: Option<&Session>) -> Result<Value, YtError> {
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
            req = session.sign(req, &self.origin)?;
        }
        let resp = req.json(&body).send().await.map_err(|e| YtError::Network(e.without_url().to_string()))?;

        let status = resp.status();
        if let Some(session) = session {
            let cookies = set_cookies(resp.headers());
            if !cookies.is_empty() {
                session.note_replaced(cookies);
            }
        }
        let text = resp.text().await.map_err(|e| YtError::Network(e.without_url().to_string()))?;
        if !status.is_success() {
            let excerpt: String = text.chars().take(ERROR_BODY_LIMIT).collect();
            return Err(YtError::Http(status.as_u16(), excerpt));
        }
        let value: Value = serde_json::from_str(&text).map_err(|e| YtError::Parse(format!("{endpoint}: {e}")))?;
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
    fn login_required_detection() {
        let resp = json!({"playabilityStatus": {"status": "LOGIN_REQUIRED", "reason": "Sign in to confirm you're not a bot"}});
        assert!(is_login_required(&resp));
        assert_eq!(playability_reason(&resp).as_deref(), Some("Sign in to confirm you're not a bot"));
        assert!(!is_login_required(&json!({"playabilityStatus": {"status": "OK"}})));
    }
}
