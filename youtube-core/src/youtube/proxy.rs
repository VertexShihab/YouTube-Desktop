//! Loopback media proxy for video playback in the renderer.
//!
//! The renderer can't set the `User-Agent`/`Origin` googlevideo expects, so it
//! plays `http://127.0.0.1:<port>/media?u=<encoded url>&ua=<id>` and this proxy
//! forwards the request with the right headers, supports `Range`/`206`/`HEAD`/
//! `OPTIONS`, streams the body in chunks, and turns an upstream 403/410 (expired
//! signed URL) into `410` with body `{"yt_error":"stream_expired"}` so the
//! renderer knows to re-resolve.
//!
//! Also serves rewritten HLS via `/hls?u=<master playlist url>&ua=<id>`: every
//! URI in the master playlist is rewritten to go through `/media`.
//!
//! Connections are reused on both sides: one shared reqwest client pools
//! upstream (googlevideo) connections across requests instead of a fresh
//! client — and a fresh TLS handshake — per range request, and the loopback
//! side honours HTTP/1.1 keep-alive so the renderer's sequential range
//! requests share one socket. A response whose length isn't known up front
//! (no upstream `Content-Length`) still closes, since its end can't be
//! delimited for a next request.
//!
//! Upstream ranges are capped at [`UPSTREAM_RANGE_CHUNK`]: googlevideo
//! throttles long/open-ended ranges (the `Range: bytes=0-` a media element
//! sends first) after the first chunk, so one open-ended request crawls
//! while a sequence of bounded ranges stays at full speed (the same reason
//! yt-dlp has `--http-chunk-size`). The renderer is answered a `206` for
//! exactly the capped span and asks for the next span itself. Requests
//! without a `Range` (HLS segments via hls.js) pass through untouched.
//!
//! An upstream 403/410 also invalidates the cached stream resolution that
//! minted the URL, so the renderer's re-resolve gets fresh URLs instead of
//! the same dead ones from the stream cache.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::youtube::error::YtError;

/// A target registered for playback: URL + headers to send to it.
#[derive(Clone, Debug, PartialEq)]
pub struct ProxyTarget {
    pub url: String,
    pub user_agent: String,
    pub referer: Option<String>,
}

/// Where the proxy listens and which targets were registered.
pub struct MediaProxy {
    addr: SocketAddr,
    targets: Arc<Mutex<HashMap<String, ProxyTarget>>>,
    /// The one upstream client for every connection this proxy serves.
    /// Cloning it shares the connection pool, so googlevideo connections
    /// (and their TLS sessions) are reused across range requests. The
    /// accept loop holds its own clone; this field keeps the pool's owner
    /// named on the proxy itself.
    #[allow(dead_code)]
    http: reqwest::Client,
}

impl MediaProxy {
    /// Starts the proxy on a random loopback port (`127.0.0.1:0`).
    ///
    /// The accept loop runs on a private single-threaded tokio runtime of its
    /// own, so this works whether or not the caller is inside a tokio runtime
    /// (tests call it from plain `#[test]` functions, Tauri calls it from `main`).
    pub fn start() -> std::io::Result<MediaProxy> {
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let addr = listener.local_addr()?;
        listener.set_nonblocking(true)?;
        let targets: Arc<Mutex<HashMap<String, ProxyTarget>>> = Arc::new(Mutex::new(HashMap::new()));
        let targets_for_loop = Arc::clone(&targets);
        let http = http_client();
        let http_for_loop = http.clone();
        // Two workers: video + audio streams (TLS + copy) should not
        // serialise on one thread on a low-end PC.
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build()?;
        std::thread::Builder::new().name("yt-proxy".into()).spawn(move || {
            rt.block_on(async move {
                let listener = TcpListener::from_std(listener).expect("loopback listener");
                loop {
                    let Ok((sock, _)) = listener.accept().await else { continue };
                    let _ = sock.set_nodelay(true);
                    let targets = Arc::clone(&targets_for_loop);
                    let http = http_for_loop.clone();
                    tokio::spawn(async move {
                        let _ = handle(sock, targets, http).await;
                    });
                }
            });
        })?;
        Ok(MediaProxy { addr, targets, http })
    }

    /// The base URL, e.g. `http://127.0.0.1:53112`.
    pub fn base_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// Registers a target under `id` (e.g. `"video"`, `"audio"`, `"hls"`).
    pub fn register(&self, id: &str, target: ProxyTarget) {
        if let Ok(mut map) = self.targets.lock() {
            map.insert(id.to_owned(), target);
        }
    }

    /// Removes a target.
    pub fn unregister(&self, id: &str) {
        if let Ok(mut map) = self.targets.lock() {
            map.remove(id);
        }
    }

    /// The proxy URL for a registered target: `{base}/media?u=<encoded url>&ua=<id>`.
    pub fn media_url_for(&self, id: &str, target: &ProxyTarget) -> String {
        format!("{}/media?u={}&ua={}", self.base_url(), url_encode(&target.url), url_encode(id))
    }

    /// The HLS proxy URL for a registered target: `{base}/hls?u=<encoded url>&ua=<id>`.
    pub fn hls_url_for(&self, id: &str, target: &ProxyTarget) -> String {
        format!("{}/hls?u={}&ua={}", self.base_url(), url_encode(&target.url), url_encode(id))
    }

    /// Registers a stream choice (video + optional audio, or hls) and returns the
    /// URLs the renderer should use: `(video_url, audio_url, hls_url)`. Streams
    /// are registered under `video`, `audio` and `hls`.
    pub fn register_stream(&self, stream: &crate::youtube::models::StreamChoice) -> (String, Option<String>, Option<String>) {
        let referer = Some("https://www.youtube.com/".to_owned());
        match stream.kind.as_str() {
            "hls" => {
                let t = ProxyTarget { url: stream.url.clone(), user_agent: crate::youtube::clients::VISIONOS_UA.to_owned(), referer };
                self.register("hls", t.clone());
                (self.hls_url_for("hls", &t), None, Some(self.hls_url_for("hls", &t)))
            }
            "dash_pair" => {
                let v = ProxyTarget { url: stream.url.clone(), user_agent: crate::youtube::clients::VISIONOS_UA.to_owned(), referer: referer.clone() };
                self.register("video", v.clone());
                let video_url = self.media_url_for("video", &v);
                let audio_url = stream.audio_url.as_ref().map(|au| {
                    let a = ProxyTarget { url: au.clone(), user_agent: crate::youtube::clients::VISIONOS_UA.to_owned(), referer };
                    self.register("audio", a.clone());
                    self.media_url_for("audio", &a)
                });
                (video_url, audio_url, None)
            }
            _ => {
                let v = ProxyTarget { url: stream.url.clone(), user_agent: crate::youtube::clients::VISIONOS_UA.to_owned(), referer };
                self.register("video", v.clone());
                (self.media_url_for("video", &v), None, None)
            }
        }
    }
}

/// Percent-encodes for a query value.
fn url_encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

/// Parses the request line and headers of an HTTP/1.x request from `sock`.
struct Request {
    method: String,
    path: String,
    version: String,
    headers: Vec<(String, String)>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }

    /// Whether this connection may carry another request after the answer:
    /// HTTP/1.1 unless `Connection: close`, HTTP/1.0 only on request.
    fn keep_alive(&self) -> bool {
        let connection = self.header("connection").unwrap_or_default().to_ascii_lowercase();
        if self.version == "HTTP/1.0" {
            connection.contains("keep-alive")
        } else {
            !connection.contains("close")
        }
    }
}

/// Reads one request head from `sock`, starting from bytes a previous read
/// over-fetched into `leftover` (a pipelined next request) and leaving any
/// bytes past this head there for the next call.
async fn read_request(sock: &mut TcpStream, leftover: &mut Vec<u8>) -> Option<Request> {
    let mut buf = std::mem::take(leftover);
    let mut tmp = [0u8; 4096];
    let head_len = loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos + 4;
        }
        if buf.len() > 64 * 1024 {
            return None;
        }
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
    };
    *leftover = buf.split_off(head_len);
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.split("\r\n");
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.to_owned();
    let version = parts.next().unwrap_or("HTTP/1.1").to_owned();
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_owned(), v.trim().to_owned()));
        }
    }
    Some(Request { method, path, version, headers })
}

const CORS: &str = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Expose-Headers: *\r\nAccess-Control-Allow-Private-Network: true\r\n";

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        204 => "No Content",
        206 => "Partial Content",
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        410 => "Gone",
        416 => "Range Not Satisfiable",
        502 => "Bad Gateway",
        _ => "OK",
    }
}

/// A complete response with a known length. Returns whether the
/// connection may be reused for another request.
async fn write_simple(sock: &mut TcpStream, status: u16, body: &[u8], content_type: &str, keep_alive: bool) -> std::io::Result<bool> {
    let connection = if keep_alive { "keep-alive" } else { "close" };
    let head = format!("HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n{}Connection: {connection}\r\n\r\n", reason(status), body.len(), CORS);
    sock.write_all(head.as_bytes()).await?;
    sock.write_all(body).await?;
    Ok(keep_alive)
}

/// Serves requests on one connection until the client closes it, asks to
/// close, an answer can't be delimited for reuse, or the idle timeout
/// between requests passes.
async fn handle(mut sock: TcpStream, targets: Arc<Mutex<HashMap<String, ProxyTarget>>>, http: reqwest::Client) -> std::io::Result<()> {
    let mut leftover: Vec<u8> = Vec::new();
    loop {
        let req = tokio::time::timeout(Duration::from_secs(60), read_request(&mut sock, &mut leftover)).await;
        let Ok(Some(req)) = req else { break };
        let keep_alive = req.keep_alive();
        match handle_one(&mut sock, &targets, &http, &req, keep_alive).await {
            Ok(true) if keep_alive => continue,
            _ => break,
        }
    }
    let _ = sock.shutdown().await;
    Ok(())
}

/// Answers one request; `Ok(true)` when the connection may carry another.
async fn handle_one(sock: &mut TcpStream, targets: &Arc<Mutex<HashMap<String, ProxyTarget>>>, http: &reqwest::Client, req: &Request, keep_alive: bool) -> std::io::Result<bool> {
    if req.method == "OPTIONS" {
        let connection = if keep_alive { "keep-alive" } else { "close" };
        let head = format!("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n{}Connection: {connection}\r\n\r\n", CORS);
        sock.write_all(head.as_bytes()).await?;
        return Ok(keep_alive);
    }
    if req.method != "GET" && req.method != "HEAD" {
        return write_simple(sock, 400, b"{\"error\":\"bad method\"}", "application/json", keep_alive).await;
    }
    let parsed = url::Url::parse(&format!("http://local{}", req.path)).ok();
    let Some(parsed) = parsed else { return write_simple(sock, 400, b"{\"error\":\"bad url\"}", "application/json", keep_alive).await };
    let q: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
    let Some(raw_target) = q.get("u") else { return write_simple(sock, 400, b"{\"error\":\"missing u\"}", "application/json", keep_alive).await };
    let id = q.get("ua").cloned().unwrap_or_default();

    let registered = targets.lock().ok().and_then(|m| m.get(&id).cloned());
    // The registered stream URL behind this id: for HLS the segment
    // URL in `u` is not the cached master URL, so a segment 403 must
    // invalidate by the registered URL too.
    let registered_url = registered.as_ref().map(|t| t.url.clone());
    let (ua, referer) = match registered {
        Some(t) => (t.user_agent, t.referer.clone()),
        None => (crate::youtube::clients::VISIONOS_UA.to_owned(), Some("https://www.youtube.com/".to_owned())),
    };

    if parsed.path() == "/hls" {
        return serve_hls(sock, http, raw_target, &ua, &id, &req.method, keep_alive).await;
    }
    if parsed.path() != "/media" {
        return write_simple(sock, 404, b"{\"error\":\"not found\"}", "application/json", keep_alive).await;
    }
    let range = req.header("range").map(str::to_owned);
    // Bounded upstream ranges (module docs); HEAD probes pass through.
    let capped = if req.method == "GET" { cap_range_header(range.as_deref()) } else { None };
    let upstream_range = capped.as_ref().map(|(h, _)| h.as_str()).or(range.as_deref());
    let target_url = raw_target.as_str();
    let up = match build_upstream(http, &req.method, target_url, &ua, referer.as_deref(), upstream_range).await {
        Ok(u) => u,
        Err(e) => return write_simple(sock, 502, format!("{{\"error\":\"{}\"}}", escape(&e.to_string())).as_bytes(), "application/json", keep_alive).await,
    };
    if up.status == 403 || up.status == 410 {
        // The cached resolution that minted this URL is dead: drop it
        // so the re-resolve mints fresh URLs (module docs).
        crate::youtube::player::stream_cache().invalidate_url(target_url);
        if let Some(url) = registered_url.as_deref().filter(|u| *u != target_url) {
            crate::youtube::player::stream_cache().invalidate_url(url);
        }
        // Drain nothing: dropping the response closes that upstream
        // connection, which is fine for an expired URL.
        return write_simple(sock, 410, b"{\"yt_error\":\"stream_expired\"}", "application/json", keep_alive).await;
    }
    write_upstream(sock, up, req.method == "HEAD", keep_alive, capped.map(|(_, span)| span)).await
}

/// Largest span one upstream range request may cover (see module docs).
pub const UPSTREAM_RANGE_CHUNK: u64 = 8 * 1024 * 1024;

/// A bounded span `[start, end]` (inclusive) the proxy asks upstream for.
#[derive(Clone, Copy, Debug, PartialEq)]
struct CappedRange {
    start: u64,
    end: u64,
}

/// Caps a client `Range` header for the upstream request. Returns the
/// header to send and the span it covers, or `None` to pass the client's
/// header through unchanged (no range, a small range, a suffix or
/// multi-range — none of which a media element sends for playback).
fn cap_range_header(range: Option<&str>) -> Option<(String, CappedRange)> {
    let spec = range?.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.is_empty() {
        return None; // suffix range: pass through
    }
    let start: u64 = start_s.trim().parse().ok()?;
    if let Ok(end) = end_s.trim().parse::<u64>() {
        if end < start || end - start + 1 <= UPSTREAM_RANGE_CHUNK {
            return None;
        }
    } else if !end_s.trim().is_empty() {
        return None; // unparseable end: pass through
    }
    let end = start + UPSTREAM_RANGE_CHUNK - 1;
    Some((format!("bytes={start}-{end}"), CappedRange { start, end }))
}

/// Total length from an upstream `Content-Range: bytes a-b/total`.
fn content_range_total(headers: &[(String, String)]) -> Option<u64> {
    let value = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-range"))?.1.as_str();
    value.rsplit('/').next()?.trim().parse().ok()
}

fn escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', " ")
}

/// Builds the proxy's one shared upstream client. Built once in
/// [`MediaProxy::start`] and cloned per connection — a clone shares the
/// pool, a fresh client would not.
fn http_client() -> reqwest::Client {
    // No total timeout: a 2-hour video streams for longer than any fixed
    // limit. Only the connect and the gap between two reads are bounded.
    // Idle pooled connections are kept for a seek/quality-switch burst and
    // probed with TCP keep-alive so a dead one is noticed before reuse.
    // Item 34: the user's proxy setting, when configured at startup,
    // applies to upstream googlevideo fetches too (see
    // `crate::proxy::install_proxy_env`); direct otherwise.
    crate::proxy::apply_proxy_async(
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(16)
            .tcp_nodelay(true)
            .tcp_keepalive(Duration::from_secs(60)),
    )
    .build()
    .unwrap_or_else(|_| reqwest::Client::new())
}

struct Upstream {
    status: u16,
    headers: Vec<(String, String)>,
    resp: reqwest::Response,
}

async fn build_upstream(http: &reqwest::Client, method: &str, url: &str, ua: &str, referer: Option<&str>, range: Option<&str>) -> Result<Upstream, YtError> {
    let mut rb = if method == "HEAD" { http.head(url) } else { http.get(url) };
    rb = rb.header("User-Agent", ua).header("Accept", "*/*");
    if let Some(r) = referer {
        rb = rb.header("Referer", r).header("Origin", "https://www.youtube.com");
    }
    if let Some(r) = range {
        rb = rb.header("Range", r);
    }
    let resp = rb.send().await.map_err(|e| YtError::Network(e.without_url().to_string()))?;
    let status = resp.status().as_u16();
    let mut headers: Vec<(String, String)> = Vec::new();
    for name in ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges"] {
        if let Some(v) = resp.headers().get(name).and_then(|v| v.to_str().ok()) {
            headers.push((name.to_owned(), v.to_owned()));
        }
    }
    Ok(Upstream { status, headers, resp })
}

/// Streams an upstream answer to the renderer. Returns whether the
/// connection may carry another request: only when the client asked for
/// keep-alive, the body length was known (or there is no body: HEAD/204),
/// and every byte of it was written.
///
/// When the upstream range was capped (`cap`), a `206` answer is
/// re-headed to exactly the capped span (clamped to the file's total
/// length) and the body is truncated to it, so the renderer asks for
/// the next span. A `200` answer (upstream ignored the range) passes
/// through whole, as before.
async fn write_upstream(sock: &mut TcpStream, mut up: Upstream, head_only: bool, keep_alive: bool, cap: Option<CappedRange>) -> std::io::Result<bool> {
    let mut headers = up.headers.clone();
    let mut byte_limit: Option<u64> = None;
    if let Some(span) = cap.filter(|_| up.status == 206 && !head_only) {
        if let Some(total) = content_range_total(&headers).filter(|t| *t > span.start) {
            let end = span.end.min(total - 1);
            let len = end - span.start + 1;
            headers.retain(|(k, _)| !k.eq_ignore_ascii_case("content-length") && !k.eq_ignore_ascii_case("content-range"));
            headers.push(("Content-Range".to_owned(), format!("bytes {}-{end}/{total}", span.start)));
            headers.push(("Content-Length".to_owned(), len.to_string()));
            byte_limit = Some(len);
        }
    }
    let content_length = headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, v)| v.trim().parse::<u64>().ok());
    let reusable = keep_alive && (head_only || up.status == 204 || content_length.is_some());
    let connection = if reusable { "keep-alive" } else { "close" };
    let mut head = format!("HTTP/1.1 {} {}\r\n", up.status, reason(up.status));
    head.push_str(CORS);
    for (k, v) in &headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str(&format!("Connection: {connection}\r\n\r\n"));
    sock.write_all(head.as_bytes()).await?;
    if head_only {
        return Ok(reusable);
    }
    // Stream in chunks, never buffering the whole file. Upstream
    // chunks arrive small (TLS records); coalesce to 256KiB writes
    // so the loopback side is not a syscall per record.
    let mut written: u64 = 0;
    let mut complete = true;
    let mut buf: Vec<u8> = Vec::with_capacity(256 * 1024);
    loop {
        if byte_limit.is_some_and(|limit| written >= limit) {
            break;
        }
        match up.resp.chunk().await {
            Ok(Some(bytes)) => {
                let take = match byte_limit {
                    Some(limit) => ((limit - written) as usize).min(bytes.len()),
                    None => bytes.len(),
                };
                written += take as u64;
                buf.extend_from_slice(&bytes[..take]);
                if buf.len() >= 256 * 1024 {
                    if sock.write_all(&buf).await.is_err() {
                        complete = false;
                        break;
                    }
                    buf.clear();
                }
            }
            Ok(None) => break,
            Err(_) => {
                complete = false;
                break;
            }
        }
    }
    if complete && !buf.is_empty() && sock.write_all(&buf).await.is_err() {
        complete = false;
    }
    if let Some(expected) = content_length {
        complete = complete && written == expected;
    }
    Ok(reusable && complete)
}

async fn serve_hls(sock: &mut TcpStream, http: &reqwest::Client, master_url: &str, ua: &str, ua_id: &str, method: &str, keep_alive: bool) -> std::io::Result<bool> {
    let resp = match http.get(master_url).header("User-Agent", ua).header("Referer", "https://www.youtube.com/").send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) if r.status().as_u16() == 403 || r.status().as_u16() == 410 => {
            crate::youtube::player::stream_cache().invalidate_url(master_url);
            return write_simple(sock, 410, b"{\"yt_error\":\"stream_expired\"}", "application/json", keep_alive).await;
        }
        _ => return write_simple(sock, 502, b"{\"error\":\"hls upstream failed\"}", "application/json", keep_alive).await,
    };
    let text = match resp.text().await {
        Ok(t) => t,
        Err(_) => return write_simple(sock, 502, b"{\"error\":\"hls read failed\"}", "application/json", keep_alive).await,
    };
    let rewritten = rewrite_master_playlist(&text, master_url, ua_id);
    if method == "HEAD" {
        let connection = if keep_alive { "keep-alive" } else { "close" };
        let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\n{}Connection: {connection}\r\n\r\n", rewritten.len(), CORS);
        sock.write_all(head.as_bytes()).await?;
        return Ok(keep_alive);
    }
    write_simple(sock, 200, rewritten.as_bytes(), "application/vnd.apple.mpegurl", keep_alive).await
}

/// Rewrites every URI in an HLS playlist to go through the proxy `/media`
/// endpoint. Handles `#EXT-X-MEDIA:URI="..."` attributes, `#EXT-X-MAP:URI="..."`
/// and plain segment/variant lines. Relative URIs are joined with `base_url`.
pub fn rewrite_master_playlist(text: &str, base_url: &str, ua_id: &str) -> String {
    let base = url::Url::parse(base_url).ok();
    let proxify = |raw: &str| -> String {
        let abs = if raw.starts_with("http://") || raw.starts_with("https://") {
            raw.to_owned()
        } else if let Some(b) = &base {
            b.join(raw).map(|u| u.to_string()).unwrap_or_else(|_| raw.to_owned())
        } else {
            raw.to_owned()
        };
        format!("/media?u={}&ua={}", url_encode(&abs), url_encode(ua_id))
    };
    let mut out = String::with_capacity(text.len() + 1024);
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("#") {
            // Rewrite URI="..." attributes inside tags.
            let mut rewritten = String::new();
            let mut rest = trimmed;
            while let Some(idx) = rest.find("URI=\"") {
                let start = idx + 5;
                let Some(end_rel) = rest[start..].find('"') else { break };
                let uri = &rest[start..start + end_rel];
                rewritten.push_str(&rest[..idx]);
                rewritten.push_str("URI=\"");
                rewritten.push_str(&proxify(uri));
                rewritten.push('"');
                rest = &rest[start + end_rel + 1..];
            }
            rewritten.push_str(rest);
            out.push_str(&rewritten);
            out.push('\n');
        } else if trimmed.is_empty() {
            out.push('\n');
        } else {
            out.push_str(&proxify(trimmed));
            out.push('\n');
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;

    async fn start_upstream(respond: impl Fn(&str) -> Vec<u8> + Send + Sync + 'static) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let respond = Arc::new(respond);
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                let respond = Arc::clone(&respond);
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    loop {
                        let n = sock.read(&mut tmp).await.unwrap_or(0);
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                            break;
                        }
                    }
                    let req = String::from_utf8_lossy(&buf).to_string();
                    let resp = respond(&req);
                    let _ = sock.write_all(&resp).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        format!("http://{addr}")
    }

    async fn raw_request(addr: SocketAddr, req: &str) -> Vec<u8> {
        // Ask to close: the proxy honours keep-alive now, and this helper
        // reads until EOF.
        let req = req.replace("\r\n\r\n", "\r\nConnection: close\r\n\r\n");
        let mut sock = TcpStream::connect(addr).await.unwrap();
        sock.write_all(req.as_bytes()).await.unwrap();
        let mut out = Vec::new();
        let mut tmp = [0u8; 8192];
        loop {
            let n = sock.read(&mut tmp).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            out.extend_from_slice(&tmp[..n]);
        }
        out
    }

    fn proxy_for_test() -> MediaProxy {
        MediaProxy::start().unwrap()
    }

    #[test]
    fn rewrite_master_rewrites_media_attributes_and_segments() {
        let master = "#EXTM3U\n#EXT-X-MEDIA:URI=\"https://a/audio.m3u8\",TYPE=AUDIO,GROUP-ID=\"234\"\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1280x720\nhttps://a/720.m3u8\n#EXTINF:5.0,\nhttps://a/seg.ts\n";
        let out = rewrite_master_playlist(master, "https://a/master.m3u8", "hls");
        assert!(out.contains("URI=\"/media?u=https%3A%2F%2Fa%2Faudio.m3u8&ua=hls\""));
        assert!(out.contains("/media?u=https%3A%2F%2Fa%2F720.m3u8&ua=hls"));
        assert!(out.contains("/media?u=https%3A%2F%2Fa%2Fseg.ts&ua=hls"));
        assert!(!out.contains("https://a/720.m3u8\n"));
        assert!(out.starts_with("#EXTM3U\n"));
    }

    #[test]
    fn rewrite_master_joins_relative_uris() {
        let out = rewrite_master_playlist("#EXTM3U\nseg1.ts\n", "https://cdn.example/path/master.m3u8", "hls");
        assert!(out.contains("u=https%3A%2F%2Fcdn.example%2Fpath%2Fseg1.ts"));
    }

    #[tokio::test]
    async fn media_url_encodes_target() {
        let proxy = proxy_for_test();
        let t = ProxyTarget { url: "https://rr1.googlevideo.com/videoplayback?itag=137&expire=1".into(), user_agent: "UA".into(), referer: None };
        let u = proxy.media_url_for("video", &t);
        assert!(u.starts_with(&proxy.base_url()));
        assert!(u.contains("/media?u="));
        assert!(u.contains("ua=video"));
        assert!(u.contains("%3F"));
    }

    #[tokio::test]
    async fn proxies_range_206_and_forwards_headers() {
        let upstream = start_upstream(|req| {
            let lower = req.to_ascii_lowercase();
            assert!(lower.contains("range: bytes=0-99"));
            assert!(lower.contains("user-agent: testua"));
            let body = "x".repeat(100);
            format!("HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Length: 100\r\nContent-Range: bytes 0-99/1000\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n{body}").into_bytes()
        })
        .await;
        let proxy = proxy_for_test();
        proxy.register("video", ProxyTarget { url: upstream.clone(), user_agent: "TestUA".into(), referer: Some("https://www.youtube.com/".into()) });
        let url = proxy.media_url_for("video", &ProxyTarget { url: upstream, user_agent: "TestUA".into(), referer: None });
        let path = url.strip_prefix(&proxy.base_url()).unwrap();
        let resp = raw_request(proxy.addr, &format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nRange: bytes=0-99\r\n\r\n")).await;
        let text = String::from_utf8_lossy(&resp);
        assert!(text.starts_with("HTTP/1.1 206 Partial Content"), "{}", &text[..80.min(text.len())]);
        assert!(text.contains("Content-Range: bytes 0-99/1000"));
        assert!(text.contains("Access-Control-Allow-Origin: *"));
        assert!(text.ends_with(&"x".repeat(100)));
    }

    #[tokio::test]
    async fn upstream_403_becomes_410_stream_expired() {
        let upstream = start_upstream(|_| b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec()).await;
        let proxy = proxy_for_test();
        let url = proxy.media_url_for("video", &ProxyTarget { url: upstream, user_agent: "UA".into(), referer: None });
        let path = url.strip_prefix(&proxy.base_url()).unwrap();
        let resp = raw_request(proxy.addr, &format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n")).await;
        let text = String::from_utf8_lossy(&resp);
        assert!(text.starts_with("HTTP/1.1 410 Gone"), "{}", &text[..80.min(text.len())]);
        assert!(text.contains("\"yt_error\":\"stream_expired\""));
    }

    #[tokio::test]
    async fn options_returns_204_with_cors() {
        let proxy = proxy_for_test();
        let resp = raw_request(proxy.addr, "OPTIONS /media HTTP/1.1\r\nHost: localhost\r\n\r\n").await;
        let text = String::from_utf8_lossy(&resp);
        assert!(text.starts_with("HTTP/1.1 204 No Content"));
        assert!(text.contains("Access-Control-Allow-Methods: GET, HEAD, OPTIONS"));
    }

    #[tokio::test]
    async fn head_forwards_head_and_has_no_body() {
        let upstream = start_upstream(|req| {
            assert!(req.starts_with("HEAD "), "{}", &req[..req.len().min(10)]);
            b"HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: 1000\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n".to_vec()
        })
        .await;
        let proxy = proxy_for_test();
        let url = proxy.media_url_for("video", &ProxyTarget { url: upstream, user_agent: "UA".into(), referer: None });
        let path = url.strip_prefix(&proxy.base_url()).unwrap();
        let resp = raw_request(proxy.addr, &format!("HEAD {path} HTTP/1.1\r\nHost: localhost\r\n\r\n")).await;
        let text = String::from_utf8_lossy(&resp);
        assert!(text.starts_with("HTTP/1.1 200 OK"));
        assert!(text.contains("Content-Length: 1000"));
        assert!(text.ends_with("\r\n\r\n"));
    }

    #[tokio::test]
    async fn hls_route_rewrites_master_playlist() {
        let upstream = start_upstream(|_| {
            let body = "#EXTM3U\n#EXT-X-MEDIA:URI=\"https://a/audio.m3u8\",TYPE=AUDIO\nhttps://a/720.m3u8\n";
            format!("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).into_bytes()
        })
        .await;
        let proxy = proxy_for_test();
        let url = proxy.hls_url_for("hls", &ProxyTarget { url: upstream, user_agent: "UA".into(), referer: None });
        let path = url.strip_prefix(&proxy.base_url()).unwrap();
        let resp = raw_request(proxy.addr, &format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n")).await;
        let text = String::from_utf8_lossy(&resp);
        assert!(text.starts_with("HTTP/1.1 200 OK"));
        assert!(text.contains("application/vnd.apple.mpegurl"));
        assert!(text.contains("/media?u=https%3A%2F%2Fa%2Faudio.m3u8&ua=hls"));
        assert!(text.contains("/media?u=https%3A%2F%2Fa%2F720.m3u8&ua=hls"));
    }

    /// Reads one response (head + `Content-Length` body) from a keep-alive
    /// socket, leaving it open for the next request.
    async fn read_one_response(sock: &mut TcpStream, buf: &mut Vec<u8>) -> String {
        let mut tmp = [0u8; 8192];
        loop {
            let text = String::from_utf8_lossy(buf).to_string();
            if let Some(head_end) = text.find("\r\n\r\n") {
                let cl = text[..head_end]
                    .lines()
                    .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                    .unwrap_or(0);
                if buf.len() >= head_end + 4 + cl {
                    let resp: Vec<u8> = buf.drain(..head_end + 4 + cl).collect();
                    return String::from_utf8_lossy(&resp).to_string();
                }
            }
            let n = sock.read(&mut tmp).await.unwrap();
            assert!(n > 0, "connection closed mid-response");
            buf.extend_from_slice(&tmp[..n]);
        }
    }

    #[tokio::test]
    async fn keep_alive_serves_two_requests_on_one_connection() {
        let upstream = start_upstream(|req| {
            let body = if req.contains("bytes=0-3") { "aaaa" } else { "bbbb" };
            format!("HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Length: 4\r\nConnection: close\r\n\r\n{body}").into_bytes()
        })
        .await;
        let proxy = proxy_for_test();
        proxy.register("video", ProxyTarget { url: upstream.clone(), user_agent: "UA".into(), referer: None });
        let url = proxy.media_url_for("video", &ProxyTarget { url: upstream, user_agent: "UA".into(), referer: None });
        let path = url.strip_prefix(&proxy.base_url()).unwrap().to_owned();
        let mut sock = TcpStream::connect(proxy.addr).await.unwrap();
        let mut buf: Vec<u8> = Vec::new();
        // No Connection: close — HTTP/1.1 keep-alive is the default.
        sock.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nRange: bytes=0-3\r\n\r\n").as_bytes()).await.unwrap();
        let first = read_one_response(&mut sock, &mut buf).await;
        assert!(first.starts_with("HTTP/1.1 206"), "{first}");
        assert!(first.contains("Connection: keep-alive"), "{first}");
        assert!(first.ends_with("aaaa"), "{first}");
        sock.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nRange: bytes=4-7\r\nConnection: close\r\n\r\n").as_bytes()).await.unwrap();
        let second = read_one_response(&mut sock, &mut buf).await;
        assert!(second.contains("Connection: close"), "{second}");
        assert!(second.ends_with("bbbb"), "{second}");
    }

    #[test]
    fn cap_range_header_bounds_open_and_large_ranges_only() {
        let (h, span) = cap_range_header(Some("bytes=0-")).unwrap();
        assert_eq!(h, format!("bytes=0-{}", UPSTREAM_RANGE_CHUNK - 1));
        assert_eq!(span, CappedRange { start: 0, end: UPSTREAM_RANGE_CHUNK - 1 });
        let (h, _) = cap_range_header(Some("bytes=1000-99999999")).unwrap();
        assert_eq!(h, format!("bytes=1000-{}", 1000 + UPSTREAM_RANGE_CHUNK - 1));
        // Small, suffix, multi and absent ranges pass through.
        assert!(cap_range_header(Some("bytes=0-99")).is_none());
        assert!(cap_range_header(Some("bytes=-500")).is_none());
        assert!(cap_range_header(Some("bytes=0-99,200-299")).is_none());
        assert!(cap_range_header(Some("bytes=abc-")).is_none());
        assert!(cap_range_header(None).is_none());
    }

    #[tokio::test]
    async fn open_range_is_capped_upstream_and_reheaded() {
        // Client asks open-ended near EOF; upstream must see the
        // bounded span, client gets a 206 clamped to the total.
        let upstream = start_upstream(|req| {
            let lower = req.to_ascii_lowercase();
            let want = format!("range: bytes=19999900-{}", 19999900 + UPSTREAM_RANGE_CHUNK - 1);
            assert!(lower.contains(&want), "{lower}");
            let body = "y".repeat(100);
            format!("HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Length: 100\r\nContent-Range: bytes 19999900-19999999/20000000\r\nAccept-Ranges: bytes\r\nConnection: close\r\n\r\n{body}").into_bytes()
        })
        .await;
        let proxy = proxy_for_test();
        proxy.register("video", ProxyTarget { url: upstream.clone(), user_agent: "UA".into(), referer: None });
        let url = proxy.media_url_for("video", &ProxyTarget { url: upstream, user_agent: "UA".into(), referer: None });
        let path = url.strip_prefix(&proxy.base_url()).unwrap();
        let resp = raw_request(proxy.addr, &format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nRange: bytes=19999900-\r\n\r\n")).await;
        let text = String::from_utf8_lossy(&resp);
        assert!(text.starts_with("HTTP/1.1 206 Partial Content"), "{}", &text[..80.min(text.len())]);
        assert!(text.contains("Content-Range: bytes 19999900-19999999/20000000"), "{text}");
        assert!(text.contains("Content-Length: 100"), "{text}");
        assert!(text.ends_with(&"y".repeat(100)));
    }

    #[tokio::test]
    async fn register_stream_variants() {
        let proxy = proxy_for_test();
        let (v, a, h) = proxy.register_stream(&crate::youtube::models::StreamChoice { kind: "dash_pair".into(), url: "https://x/v".into(), audio_url: Some("https://x/a".into()), ..Default::default() });
        assert!(v.contains("u=https%3A%2F%2Fx%2Fv"));
        assert!(a.unwrap().contains("u=https%3A%2F%2Fx%2Fa"));
        assert!(h.is_none());
        let (v, a, h) = proxy.register_stream(&crate::youtube::models::StreamChoice { kind: "hls".into(), url: "https://x/master.m3u8".into(), ..Default::default() });
        assert!(v.contains("/hls?u="));
        assert!(a.is_none());
        assert!(h.is_some());
        let (v, a, h) = proxy.register_stream(&crate::youtube::models::StreamChoice { kind: "progressive".into(), url: "https://x/prog".into(), ..Default::default() });
        assert!(v.contains("/media?u="));
        assert!(a.is_none());
        assert!(h.is_none());
    }
}
