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
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        std::thread::Builder::new().name("yt-proxy".into()).spawn(move || {
            rt.block_on(async move {
                let listener = TcpListener::from_std(listener).expect("loopback listener");
                loop {
                    let Ok((sock, _)) = listener.accept().await else { continue };
                    let targets = Arc::clone(&targets_for_loop);
                    tokio::spawn(async move {
                        let _ = handle(sock, targets).await;
                    });
                }
            });
        })?;
        Ok(MediaProxy { addr, targets })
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
    headers: Vec<(String, String)>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.as_str())
    }
}

async fn read_request(sock: &mut TcpStream) -> Option<Request> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    loop {
        let n = sock.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if buf.len() > 64 * 1024 {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.split("\r\n");
    let first = lines.next()?;
    let mut parts = first.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.to_owned();
    let mut headers = Vec::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_owned(), v.trim().to_owned()));
        }
    }
    Some(Request { method, path, headers })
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

async fn write_simple(sock: &mut TcpStream, status: u16, body: &[u8], content_type: &str) -> std::io::Result<()> {
    let head = format!("HTTP/1.1 {status} {}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n", reason(status), body.len(), CORS);
    sock.write_all(head.as_bytes()).await?;
    sock.write_all(body).await?;
    let _ = sock.shutdown().await;
    Ok(())
}

async fn handle(mut sock: TcpStream, targets: Arc<Mutex<HashMap<String, ProxyTarget>>>) -> std::io::Result<()> {
    let Some(req) = read_request(&mut sock).await else { return Ok(()) };
    if req.method == "OPTIONS" {
        let head = format!("HTTP/1.1 204 No Content\r\n{}\r\n", CORS);
        sock.write_all(head.as_bytes()).await?;
        let _ = sock.shutdown().await;
        return Ok(());
    }
    if req.method != "GET" && req.method != "HEAD" {
        return write_simple(&mut sock, 400, b"{\"error\":\"bad method\"}", "application/json").await;
    }
    let parsed = url::Url::parse(&format!("http://local{}", req.path)).ok();
    let Some(parsed) = parsed else { return write_simple(&mut sock, 400, b"{\"error\":\"bad url\"}", "application/json").await };
    let q: HashMap<String, String> = parsed.query_pairs().into_owned().collect();
    let Some(raw_target) = q.get("u") else { return write_simple(&mut sock, 400, b"{\"error\":\"missing u\"}", "application/json").await };
    let id = q.get("ua").cloned().unwrap_or_default();

    let registered = targets.lock().ok().and_then(|m| m.get(&id).cloned());
    let (ua, referer) = match registered {
        Some(t) => (t.user_agent, t.referer.clone()),
        None => (crate::youtube::clients::VISIONOS_UA.to_owned(), Some("https://www.youtube.com/".to_owned())),
    };

    let http = http_client();
    if parsed.path() == "/hls" {
        return serve_hls(&mut sock, &http, raw_target, &ua, &id, &req.method).await;
    }
    if parsed.path() != "/media" {
        return write_simple(&mut sock, 404, b"{\"error\":\"not found\"}", "application/json").await;
    }
    let range = req.header("range").map(str::to_owned);
    let target_url = raw_target.as_str();
    let up = match build_upstream(&http, &req.method, target_url, &ua, referer.as_deref(), range.as_deref()).await {
        Ok(u) => u,
        Err(e) => return write_simple(&mut sock, 502, format!("{{\"error\":\"{}\"}}", escape(&e.to_string())).as_bytes(), "application/json").await,
    };
    if up.status == 403 || up.status == 410 {
        return write_simple(&mut sock, 410, b"{\"yt_error\":\"stream_expired\"}", "application/json").await;
    }
    write_upstream(&mut sock, up, req.method == "HEAD").await
}

fn escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', " ")
}

fn http_client() -> reqwest::Client {
    // No total timeout: a 2-hour video streams for longer than any fixed
    // limit. Only the connect and the gap between two reads are bounded.
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(60))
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

async fn write_upstream(sock: &mut TcpStream, mut up: Upstream, head_only: bool) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {} {}\r\n", up.status, reason(up.status));
    head.push_str(CORS);
    for (k, v) in &up.headers {
        head.push_str(&format!("{k}: {v}\r\n"));
    }
    head.push_str("Connection: close\r\n\r\n");
    sock.write_all(head.as_bytes()).await?;
    if !head_only {
        // Stream in chunks, never buffering the whole file.
        loop {
            match up.resp.chunk().await {
                Ok(Some(bytes)) => {
                    if sock.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
                Ok(None) => break,
                Err(_) => break,
            }
        }
    }
    let _ = sock.shutdown().await;
    Ok(())
}

async fn serve_hls(sock: &mut TcpStream, http: &reqwest::Client, master_url: &str, ua: &str, ua_id: &str, method: &str) -> std::io::Result<()> {
    let resp = match http.get(master_url).header("User-Agent", ua).header("Referer", "https://www.youtube.com/").send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) if r.status().as_u16() == 403 || r.status().as_u16() == 410 => {
            return write_simple(sock, 410, b"{\"yt_error\":\"stream_expired\"}", "application/json").await;
        }
        _ => return write_simple(sock, 502, b"{\"error\":\"hls upstream failed\"}", "application/json").await,
    };
    let text = match resp.text().await {
        Ok(t) => t,
        Err(_) => return write_simple(sock, 502, b"{\"error\":\"hls read failed\"}", "application/json").await,
    };
    let rewritten = rewrite_master_playlist(&text, master_url, ua_id);
    if method == "HEAD" {
        let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n", rewritten.len(), CORS);
        sock.write_all(head.as_bytes()).await?;
        let _ = sock.shutdown().await;
        return Ok(());
    }
    write_simple(sock, 200, rewritten.as_bytes(), "application/vnd.apple.mpegurl").await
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
