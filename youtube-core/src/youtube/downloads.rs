//! Offline downloads: save the watched video's H.264 file and AAC audio file
//! as a pair (`{id}.video.mp4` + `{id}.audio.m4a`) inside the downloads
//! folder, with metadata in `{id}.json`, so the offline player can play them
//! synchronized exactly like the online player. HLS-only streams aren't
//! downloadable (no muxer here).
//!
//! Progress is reported as `(bytes_done, bytes_total)`; the download can be
//! cancelled through an `Arc<AtomicBool>`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;

use crate::youtube::error::YtError;
use crate::youtube::models::{DownloadItem, StreamChoice};

/// The metadata saved beside the downloaded files.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DownloadMeta {
    pub id: String,
    pub title: String,
    pub channel: String,
    pub duration_secs: u64,
    pub audio: bool,
    pub thumbnail_url: String,
    pub downloaded_at: u64,
}

/// What to download from a stream choice: `(file url, optional audio url)`.
pub fn download_targets(stream: &StreamChoice) -> Result<(String, Option<String>), YtError> {
    match stream.kind.as_str() {
        "dash_pair" => {
            if stream.url.is_empty() {
                return Err(YtError::NoPlayableFormat("video url is empty".into()));
            }
            Ok((stream.url.clone(), stream.audio_url.clone()))
        }
        "progressive" => {
            if stream.url.is_empty() {
                return Err(YtError::NoPlayableFormat("video url is empty".into()));
            }
            Ok((stream.url.clone(), None))
        }
        "hls" => Err(YtError::NoPlayableFormat("HLS not downloadable".into())),
        other => Err(YtError::NoPlayableFormat(format!("unknown stream kind: {other}"))),
    }
}

/// Downloads `url` into `path` through `http` with the visionOS user agent,
/// writing in chunks and reporting progress. Returns the bytes written.
async fn download_file(http: &reqwest::Client, url: &str, path: &Path, cancel: &Arc<AtomicBool>, progress: &(impl Fn(u64, u64) + Send + Sync)) -> Result<u64, YtError> {
    let resp = http
        .get(url)
        .header("User-Agent", crate::youtube::clients::VISIONOS_UA)
        .header("Referer", "https://www.youtube.com/")
        .header("Origin", "https://www.youtube.com")
        .send()
        .await
        .map_err(|e| YtError::Network(e.without_url().to_string()))?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        if status == 403 || status == 410 {
            return Err(YtError::StreamExpired);
        }
        return Err(YtError::Http(status, String::new()));
    }
    let total = resp.content_length().unwrap_or(0);
    if let Some(dir) = path.parent() {
        tokio::fs::create_dir_all(dir).await.map_err(|e| YtError::Other(e.to_string()))?;
    }
    let tmp = path.with_extension("part");
    let mut file = tokio::fs::File::create(&tmp).await.map_err(|e| YtError::Other(e.to_string()))?;
    let mut resp = resp;
    let mut done: u64 = 0;
    let mut last_report: u64 = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            drop(file);
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err(YtError::Other("download cancelled".into()));
        }
        match resp.chunk().await {
            Ok(Some(chunk)) => {
                file.write_all(&chunk).await.map_err(|e| YtError::Other(e.to_string()))?;
                done += chunk.len() as u64;
                if done - last_report >= 256 * 1024 || done == total {
                    progress(done, total);
                    last_report = done;
                }
            }
            Ok(None) => break,
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(&tmp).await;
                return Err(YtError::Network(e.without_url().to_string()));
            }
        }
    }
    drop(file);
    tokio::fs::rename(&tmp, path).await.map_err(|e| YtError::Other(e.to_string()))?;
    progress(done, total);
    Ok(done)
}

/// Downloads the video (+ audio) of `stream` for `video_id` into `dir`.
/// Returns the video file path. Metadata goes to `{id}.json`, audio to
/// `{id}.audio.m4a` when the stream has audio.
pub async fn download_video(
    http: &reqwest::Client,
    video_id: &str,
    stream: &StreamChoice,
    meta: DownloadMeta,
    dir: &Path,
    cancel: Arc<AtomicBool>,
    progress: impl Fn(u64, u64) + Send + Sync,
) -> Result<PathBuf, YtError> {
    let (video_url, audio_url) = download_targets(stream)?;
    tokio::fs::create_dir_all(dir).await.map_err(|e| YtError::Other(e.to_string()))?;
    let video_path = dir.join(format!("{video_id}.video.mp4"));
    let audio_path = dir.join(format!("{video_id}.audio.m4a"));
    let meta_path = dir.join(format!("{video_id}.json"));

    // Total size from HEAD/GET Content-Length is unknown up front; report video progress,
    // then audio as video bytes + audio bytes.
    let mut meta = DownloadMeta { id: video_id.to_owned(), ..meta };
    meta.audio = audio_url.is_some();
    if !meta.thumbnail_url.is_empty() {
        let thumb_path = dir.join(format!("{video_id}.thumb.jpg"));
        if !thumb_path.exists() {
            if let Ok(resp) = http.get(&meta.thumbnail_url).send().await {
                if resp.status().is_success() {
                    if let Ok(bytes) = resp.bytes().await {
                        let _ = tokio::fs::write(&thumb_path, &bytes).await;
                    }
                }
            }
        }
    }

    let video_bytes = download_file(http, &video_url, &video_path, &cancel, &progress).await?;
    progress(video_bytes, video_bytes);
    if let Some(au) = audio_url {
        let audio_cb = |done: u64, total: u64| progress(video_bytes + done, video_bytes + total);
        download_file(http, &au, &audio_path, &cancel, &audio_cb).await?;
    } else {
        // No audio file for this stream; remove a stale one from an earlier download.
        let _ = tokio::fs::remove_file(&audio_path).await;
    }
    let bytes = serde_json::to_vec(&meta).map_err(|e| YtError::Other(e.to_string()))?;
    tokio::fs::write(&meta_path, bytes).await.map_err(|e| YtError::Other(e.to_string()))?;
    Ok(video_path)
}

/// Lists complete downloads in `dir`.
pub fn list_downloads(dir: &Path) -> Vec<DownloadItem> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<DownloadItem> = Vec::new();
    for e in rd.flatten() {
        let path = e.path();
        if path.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Some(id) = path.file_stem().and_then(|s| s.to_str()) else { continue };
        let video = dir.join(format!("{id}.video.mp4"));
        if !video.exists() {
            continue;
        }
        let meta: DownloadMeta = std::fs::read(&path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let audio = dir.join(format!("{id}.audio.m4a"));
        let thumb = dir.join(format!("{id}.thumb.jpg"));
        let bytes = std::fs::metadata(&video).map(|m| m.len()).unwrap_or(0) + if audio.exists() { std::fs::metadata(&audio).map(|m| m.len()).unwrap_or(0) } else { 0 };
        out.push(DownloadItem {
            id: id.to_owned(),
            title: meta.title,
            channel: meta.channel,
            path: video.to_string_lossy().into_owned(),
            audio_path: if audio.exists() { Some(audio.to_string_lossy().into_owned()) } else { None },
            thumbnail_path: if thumb.exists() { Some(thumb.to_string_lossy().into_owned()) } else { None },
            duration_secs: meta.duration_secs,
            bytes,
            complete: true,
        });
    }
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// Removes a download's files (`{id}.video.mp4`, `.audio.m4a`, `.json`, `.thumb.jpg`).
pub fn remove_download(dir: &Path, id: &str) -> Result<(), YtError> {
    for ext in ["video.mp4", "audio.m4a", "json", "thumb.jpg", "video.part", "audio.part"] {
        let p = dir.join(format!("{id}.{ext}"));
        if p.exists() {
            std::fs::remove_file(&p).map_err(|e| YtError::Other(e.to_string()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targets_by_kind() {
        let dash = StreamChoice { kind: "dash_pair".into(), url: "https://x/v".into(), audio_url: Some("https://x/a".into()), ..Default::default() };
        assert_eq!(download_targets(&dash).unwrap(), ("https://x/v".to_owned(), Some("https://x/a".to_owned())));
        let prog = StreamChoice { kind: "progressive".into(), url: "https://x/p".into(), ..Default::default() };
        assert_eq!(download_targets(&prog).unwrap(), ("https://x/p".to_owned(), None));
        let hls = StreamChoice { kind: "hls".into(), url: "https://x/m.m3u8".into(), ..Default::default() };
        assert!(matches!(download_targets(&hls), Err(YtError::NoPlayableFormat(_))));
        let unknown = StreamChoice { kind: "weird".into(), ..Default::default() };
        assert!(matches!(download_targets(&unknown), Err(YtError::NoPlayableFormat(_))));
        let empty = StreamChoice { kind: "dash_pair".into(), url: String::new(), ..Default::default() };
        assert!(matches!(download_targets(&empty), Err(YtError::NoPlayableFormat(_))));
    }

    #[tokio::test]
    async fn downloads_pair_and_lists_it() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        // Upstream serves /video (100 bytes) and /audio (50 bytes).
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let (body, path) = if req.starts_with("GET /audio") { (vec![b'b'; 50], "/audio") } else { (vec![b'v'; 100], "/video") };
                    let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                    let _ = sock.write_all(head.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                    let _ = sock.shutdown().await;
                    let _ = path;
                });
            }
        });
        let dir = std::env::temp_dir().join(format!("ytcore-dl-{}-{}", std::process::id(), 1));
        let _ = std::fs::remove_dir_all(&dir);
        let http = reqwest::Client::new();
        let stream = StreamChoice {
            kind: "dash_pair".into(),
            url: format!("http://{addr}/video"),
            audio_url: Some(format!("http://{addr}/audio")),
            ..
            Default::default()
        };
        let meta = DownloadMeta { title: "Test Video".into(), channel: "Chan".into(), duration_secs: 10, ..Default::default() };
        let seen = Arc::new(std::sync::Mutex::new(Vec::<(u64, u64)>::new()));
        let seen2 = Arc::clone(&seen);
        let cancel = Arc::new(AtomicBool::new(false));
        let path = download_video(&http, "vid1", &stream, meta, &dir, cancel, move |d, t| {
            seen2.lock().unwrap().push((d, t));
        })
        .await
        .unwrap();
        assert!(path.ends_with("vid1.video.mp4"));
        assert_eq!(std::fs::read(&path).unwrap().len(), 100);
        assert_eq!(std::fs::read(dir.join("vid1.audio.m4a")).unwrap().len(), 50);
        assert!(!seen.lock().unwrap().is_empty());
        let items = list_downloads(&dir);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].id, "vid1");
        assert_eq!(items[0].title, "Test Video");
        assert_eq!(items[0].channel, "Chan");
        assert_eq!(items[0].bytes, 150);
        assert!(items[0].audio_path.is_some());
        assert!(items[0].complete);
        remove_download(&dir, "vid1").unwrap();
        assert!(list_downloads(&dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn cancelled_download_cleans_up() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { return };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    let head = "HTTP/1.1 200 OK\r\nContent-Length: 100000\r\nConnection: close\r\n\r\n";
                    let _ = sock.write_all(head.as_bytes()).await;
                    let _ = sock.write_all(&vec![b'x'; 100000]).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        let dir = std::env::temp_dir().join(format!("ytcore-dl-cancel-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let http = reqwest::Client::new();
        let stream = StreamChoice { kind: "progressive".into(), url: format!("http://{addr}/v"), ..Default::default() };
        let cancel = Arc::new(AtomicBool::new(true));
        let res = download_video(&http, "c1", &stream, DownloadMeta::default(), &dir, cancel, |_, _| {}).await;
        assert!(res.is_err());
        assert!(!dir.join("c1.video.part").exists());
        assert!(!dir.join("c1.video.mp4").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
