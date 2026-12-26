//! YouTube backend commands for the renderer (`window.youtube.*`).
//!
//! Each command wraps one `youtube_core::youtube` function. State is created once in
//! [`YtState::create`] and managed by Tauri. Errors are turned into a string
//! with the `YtError` code prefix (`"sign_in_required: ..."` etc.) so the
//! renderer can branch on it.
//!
//! Sign-in: `yt_login_start` spawns `<exe> --yt-login <profile dir>` (the
//! WebView2 Google sign-in window, `youtube_core::youtube::login`) and waits for its
//! one-line outcome; `yt_login_cancel` kills the child.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, State};
use tauri_plugin_opener::OpenerExt;
use youtube_core::youtube::innertube::InnertubeClient;
use youtube_core::youtube::jsc::Solver;
use youtube_core::youtube::login::{Outcome, FLAG as LOGIN_FLAG};
use youtube_core::youtube::models::{
    ChannelPage, CommentsPage, DownloadItem, HomePage, LibraryPage, PlaylistPage,
    SearchPage, Shelf, SponsorSegment, StreamChoice, Video, WatchPage, YtStatus,
};
use youtube_core::youtube::probe_report::ProbeReport;
use youtube_core::youtube::proxy::MediaProxy;
use youtube_core::youtube::session::Session;
use youtube_core::youtube::YtError;

/// Timeout for the sign-in window (10 minutes).
const LOGIN_TIMEOUT: Duration = Duration::from_secs(600);

/// Shared YouTube backend state.
pub struct YtState {
    pub client: Arc<InnertubeClient>,
    pub http: reqwest::Client,
    /// Large media transfers (player script, downloads): no total timeout,
    /// only connect/read timeouts, so a long stream is not cut off.
    pub stream_http: reqwest::Client,
    pub solver: Arc<Solver>,
    pub session: Mutex<Option<Session>>,
    pub proxy: Arc<MediaProxy>,
    /// Directory of the saved session: `<app_data>/youtube`.
    pub session_dir: PathBuf,
    /// Directory of offline downloads: `<app_data>/youtube-downloads`.
    pub downloads_dir: PathBuf,
    /// Set by `yt_login_cancel` to stop a running sign-in window.
    pub login_cancel: Mutex<Option<Arc<AtomicBool>>>,
    /// Bumped whenever the session changes (sign in / sign out), to drop stale caches.
    pub session_epoch: Arc<AtomicBool>,
    /// Cancel flags for in-flight offline downloads, keyed by video id
    /// (round 7). The core download loop polls the flag; there is no
    /// pause/resume because the file download has no Range resume.
    pub download_cancels: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl YtState {
    /// Creates the state under `app_data` (usually Tauri's app data dir).
    pub fn create(app_data: &Path) -> Result<Self, String> {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .connect_timeout(Duration::from_secs(15))
            .user_agent(youtube_core::youtube::clients::WEB_UA)
            .build()
            .map_err(|e| format!("http client: {e}"))?;
        let stream_http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .build()
            .map_err(|e| format!("stream http client: {e}"))?;
        let session_dir = app_data.join("youtube");
        let session = Session::load(&session_dir);
        let client = Arc::new(InnertubeClient::new(http.clone()));
        let solver = Arc::new(Solver::new(app_data));
        let proxy = Arc::new(MediaProxy::start().map_err(|e| format!("media proxy: {e}"))?);
        let downloads_dir = app_data.join("youtube-downloads");
        Ok(YtState {
            client,
            http,
            stream_http,
            solver,
            session: Mutex::new(session),
            proxy,
            session_dir,
            downloads_dir,
            login_cancel: Mutex::new(None),
            session_epoch: Arc::new(AtomicBool::new(false)),
            download_cancels: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// A copy of the current session, if signed in.
    pub fn session(&self) -> Option<Session> {
        self.session.lock().ok().and_then(|g| g.clone())
    }

    /// Replaces and saves the session (or clears it when `None`).
    pub fn set_session(&self, next: Option<Session>) {
        if let Ok(mut g) = self.session.lock() {
            match &next {
                Some(s) => {
                    s.save(&self.session_dir);
                }
                None => Session::remove(&self.session_dir),
            }
            *g = next;
        }
        self.session_epoch.fetch_xor(true, Ordering::SeqCst);
    }
}

/// Turns a [`YtError`] into the string the renderer sees: `"<code>: <message>"`.
pub fn err_string(e: YtError) -> String {
    format!("{}: {}", e.code(), e)
}

/// Runs the sign-in window child process and returns its outcome.
///
/// The child is `<exe> --yt-login <profile dir>`; a reader thread collects its
/// stdout, and this loop waits for the process to exit, polling the cancel flag
/// and a 10-minute timeout.
async fn run_login_child(profile_dir: PathBuf, cancel: Arc<AtomicBool>) -> Outcome {
    let exe = match std::env::current_exe() {
        Ok(p) => p,
        Err(e) => return Outcome::Failed(format!("could not find the app executable: {e}")),
    };
    let mut cmd = std::process::Command::new(&exe);
    cmd.arg(LOGIN_FLAG).arg(&profile_dir).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW: no console for the child.
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return Outcome::Failed(format!("could not start the sign-in window: {e}")),
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        return Outcome::Failed("no stdout from the sign-in window".to_owned());
    };
    let collector = std::thread::spawn(move || {
        use std::io::Read;
        let mut stdout = stdout;
        let mut text = String::new();
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let started = std::time::Instant::now();
    loop {
        if cancel.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            let _ = collector.join();
            return Outcome::Cancelled;
        }
        if started.elapsed() >= LOGIN_TIMEOUT {
            let _ = child.kill();
            let _ = child.wait();
            let _ = collector.join();
            return Outcome::Failed("sign-in timed out".to_owned());
        }
        match child.try_wait() {
            Ok(Some(_status)) => {
                let text = collector.join().unwrap_or_default();
                return Outcome::from_output(&text);
            }
            Ok(None) => {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Err(e) => {
                let _ = child.kill();
                let _ = collector.join();
                return Outcome::Failed(format!("waiting for the sign-in window: {e}"));
            }
        }
    }
}

// ---------------------------------------------------------------- commands

/// Sign-in state.
#[tauri::command]
pub fn yt_status(state: State<'_, YtState>) -> YtStatus {
    match state.session() {
        Some(s) => YtStatus { signed_in: true, channel: s.channel().map(str::to_owned) },
        None => YtStatus { signed_in: false, channel: None },
    }
}

/// Opens the Google sign-in window and saves the session on success.
#[tauri::command]
pub async fn yt_login_start(state: State<'_, YtState>) -> Result<YtStatus, String> {
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut g) = state.login_cancel.lock() {
        *g = Some(Arc::clone(&cancel));
    }
    let profile_dir = state.session_dir.join("login-profile");
    let outcome = run_login_child(profile_dir.clone(), Arc::clone(&cancel)).await;
    if let Ok(mut g) = state.login_cancel.lock() {
        *g = None;
    }
    // The profile holds Google's cookies: forget it after the sign-in.
    youtube_core::youtube::login::forget_profile(&profile_dir);
    match outcome {
        Outcome::Cookie(cookie) => {
            let session = Session::new(cookie, 0, None);
            if !session.has_auth_cookie() {
                return Err("sign_in_required: the sign-in did not return a YouTube session cookie".to_owned());
            }
            state.set_session(Some(session));
            Ok(yt_status(state))
        }
        Outcome::Cancelled => Err("cancelled: sign-in was cancelled".to_owned()),
        Outcome::Failed(e) => Err(format!("login_failed: {e}")),
    }
}

/// Stops a running sign-in window.
#[tauri::command]
pub fn yt_login_cancel(state: State<'_, YtState>) {
    if let Ok(g) = state.login_cancel.lock() {
        if let Some(flag) = g.as_ref() {
            flag.store(true, Ordering::SeqCst);
        }
    }
}

/// Signs out and deletes the saved session.
#[tauri::command]
pub fn yt_logout(state: State<'_, YtState>) -> YtStatus {
    state.set_session(None);
    YtStatus { signed_in: false, channel: None }
}

/// The home feed.
#[tauri::command]
pub async fn yt_home(state: State<'_, YtState>) -> Result<HomePage, String> {
    let session = state.session();
    youtube_core::youtube::home::home(&state.client, session.as_ref()).await.map_err(err_string)
}

/// The next page of the home feed.
#[tauri::command]
pub async fn yt_home_continue(state: State<'_, YtState>, token: String) -> Result<Shelf, String> {
    let session = state.session();
    youtube_core::youtube::home::home_continue(&state.client, &token, session.as_ref()).await.map_err(err_string)
}

/// YouTube search.
#[tauri::command]
pub async fn yt_search(state: State<'_, YtState>, query: String, continuation: Option<String>) -> Result<SearchPage, String> {
    let session = state.session();
    youtube_core::youtube::search::search(&state.client, &query, continuation.as_deref(), session.as_ref()).await.map_err(err_string)
}

/// Search suggestions for the search box.
#[tauri::command]
pub async fn yt_suggest(state: State<'_, YtState>, query: String) -> Result<Vec<String>, String> {
    youtube_core::youtube::search::suggestions(&state.client, &query).await.map_err(err_string)
}

/// The watch page: details, streams, subtitles, related, comments token, SponsorBlock.
#[tauri::command]
pub async fn yt_watch(state: State<'_, YtState>, video_id: String, max_height: Option<u32>, sponsorblock: Option<bool>) -> Result<WatchPage, String> {
    let session = state.session();
    youtube_core::youtube::watch::watch(&state.client, &state.stream_http, &state.solver, &video_id, session.as_ref(), max_height.unwrap_or(0), sponsorblock.unwrap_or(true))
        .await
        .map_err(err_string)
}

/// A page of comments by continuation token.
#[tauri::command]
pub async fn yt_comments(state: State<'_, YtState>, continuation: String) -> Result<CommentsPage, String> {
    let session = state.session();
    youtube_core::youtube::comments::comments(&state.client, &continuation, session.as_ref()).await.map_err(err_string)
}

/// A comment's replies by continuation token.
#[tauri::command]
pub async fn yt_replies(state: State<'_, YtState>, continuation: String) -> Result<CommentsPage, String> {
    let session = state.session();
    youtube_core::youtube::comments::replies(&state.client, &continuation, session.as_ref()).await.map_err(err_string)
}

/// The subscriptions feed.
#[tauri::command]
pub async fn yt_subscriptions(state: State<'_, YtState>) -> Result<Vec<Video>, String> {
    let session = state.session();
    youtube_core::youtube::subscriptions::subscriptions(&state.client, session.as_ref()).await.map_err(err_string)
}

/// The signed-in library.
#[tauri::command]
pub async fn yt_library(state: State<'_, YtState>) -> Result<LibraryPage, String> {
    let session = state.session();
    youtube_core::youtube::library::library(&state.client, session.as_ref()).await.map_err(err_string)
}

/// A playlist's items.
#[tauri::command]
pub async fn yt_playlist(state: State<'_, YtState>, playlist_id: String, continuation: Option<String>) -> Result<PlaylistPage, String> {
    let session = state.session();
    youtube_core::youtube::library::playlist(&state.client, &playlist_id, continuation.as_deref(), session.as_ref()).await.map_err(err_string)
}

/// A channel page.
#[tauri::command]
pub async fn yt_channel(state: State<'_, YtState>, channel_id: String, tab: Option<String>, continuation: Option<String>) -> Result<ChannelPage, String> {
    let session = state.session();
    youtube_core::youtube::channel::channel(&state.client, &channel_id, tab.as_deref(), continuation.as_deref(), session.as_ref()).await.map_err(err_string)
}

/// An account action (like, subscribe, watch later, add to playlist...).
#[tauri::command]
pub async fn yt_action(state: State<'_, YtState>, action: serde_json::Value) -> Result<(), String> {
    let session = state.session();
    youtube_core::youtube::actions::act_json(&state.client, session.as_ref(), &action).await.map_err(err_string)
}

/// Registers a stream on the loopback media proxy and returns the proxy URLs.
#[tauri::command]
pub fn yt_stream_proxy(state: State<'_, YtState>, stream: StreamChoice) -> serde_json::Value {
    let (video_url, audio_url, hls_url) = state.proxy.register_stream(&stream);
    serde_json::json!({ "videoUrl": video_url, "audioUrl": audio_url, "hlsUrl": hls_url, "base": state.proxy.base_url() })
}

/// The loopback media proxy's base URL.
#[tauri::command]
pub fn yt_proxy_base(state: State<'_, YtState>) -> String {
    state.proxy.base_url()
}

/// SponsorBlock segments for a video.
#[tauri::command]
pub async fn yt_sponsorblock(state: State<'_, YtState>, video_id: String) -> Result<Vec<SponsorSegment>, String> {
    youtube_core::youtube::sponsorblock::segments(&state.http, &video_id).await.map_err(|e| format!("sponsorblock: {e:#}"))
}

/// The APK probe report (for the About screen).
#[tauri::command]
pub fn yt_probe_report() -> ProbeReport {
    youtube_core::youtube::probe_report::report_json()
}

/// Starts an offline download in the background.
#[tauri::command]
pub async fn yt_download_start(app: AppHandle, state: State<'_, YtState>, video_id: String, max_height: Option<u32>) -> Result<String, String> {
    let session = state.session();
    let http = state.stream_http.clone();
    let client = Arc::clone(&state.client);
    let solver = Arc::clone(&state.solver);
    let dir = state.downloads_dir.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    if let Ok(mut g) = state.download_cancels.lock() {
        g.insert(video_id.clone(), Arc::clone(&cancel));
    }
    let cancels = Arc::clone(&state.download_cancels);
    let id = video_id.clone();
    let return_id = video_id.clone();
    let app2 = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = run_download(&app2, &client, &http, &solver, &video_id, max_height.unwrap_or(0), session.as_ref(), &dir, cancel).await;
        if let Ok(mut g) = cancels.lock() {
            g.remove(&video_id);
        }
        match result {
            Ok(item) => {
                let _ = app2.emit("yt-download-done", item);
            }
            Err(e) => {
                let _ = app2.emit("yt-download-error", serde_json::json!({ "videoId": id, "error": e }));
            }
        }
    });
    Ok(return_id)
}

async fn run_download(app: &AppHandle, client: &InnertubeClient, http: &reqwest::Client, solver: &Solver, video_id: &str, max_height: u32, session: Option<&Session>, dir: &Path, cancel: Arc<AtomicBool>) -> Result<DownloadItem, String> {
    let info = youtube_core::youtube::player::resolve_stream(client, http, solver, video_id, session, if max_height == 0 { 1080 } else { max_height }).await.map_err(err_string)?;
    // Prefer the best dash_pair, else progressive.
    let stream = info
        .streams
        .iter()
        .find(|s| s.kind == "dash_pair")
        .or_else(|| info.streams.iter().find(|s| s.kind == "progressive"))
        .cloned()
        .ok_or_else(|| err_string(YtError::NoPlayableFormat("no downloadable stream".into())))?;
    let details = info.details.unwrap_or_default();
    let meta = youtube_core::youtube::downloads::DownloadMeta {
        id: video_id.to_owned(),
        title: details.title.clone(),
        channel: details.channel_name.clone(),
        duration_secs: details.duration_secs,
        audio: stream.audio_url.is_some(),
        thumbnail_url: best_thumb_url(&details.thumbnails),
        downloaded_at: 0,
    };
    let app2 = app.clone();
    let vid = video_id.to_owned();
    let progress = move |done: u64, total: u64| {
        let _ = app2.emit("yt-download-progress", serde_json::json!({ "videoId": vid, "done": done, "total": total }));
    };
    let path = youtube_core::youtube::downloads::download_video(http, video_id, &stream, meta, dir, cancel, progress).await.map_err(err_string)?;
    let items = youtube_core::youtube::downloads::list_downloads(dir);
    items.into_iter().find(|i| i.id == video_id).ok_or_else(|| format!("download finished but {video_id} was not listed ({})", path.display()))
}

/// Picks the thumbnail closest to 720 px wide, or the last one.
pub fn best_thumb_url(thumbs: &[youtube_core::youtube::models::Thumbnail]) -> String {
    if thumbs.is_empty() {
        return String::new();
    }
    thumbs
        .iter()
        .min_by_key(|t| (t.width as i64 - 720).abs())
        .map(|t| t.url.clone())
        .unwrap_or_default()
}

/// Lists offline downloads.
#[tauri::command]
pub fn yt_download_list(state: State<'_, YtState>) -> Vec<DownloadItem> {
    youtube_core::youtube::downloads::list_downloads(&state.downloads_dir)
}

/// Removes an offline download.
#[tauri::command]
pub fn yt_download_remove(state: State<'_, YtState>, id: String) -> Result<(), String> {
    youtube_core::youtube::downloads::remove_download(&state.downloads_dir, &id).map_err(err_string)
}

/// Cancels an in-flight offline download (round 7). The core loop
/// polls the flag and removes the partial file. Returns whether a
/// running download was found.
#[tauri::command]
pub fn yt_download_cancel(state: State<'_, YtState>, id: String) -> bool {
    match state.download_cancels.lock() {
        Ok(g) => match g.get(&id) {
            Some(flag) => {
                flag.store(true, Ordering::SeqCst);
                true
            }
            None => false,
        },
        Err(_) => false,
    }
}

/// Opens the offline downloads folder in the OS file manager
/// (round 7), via the opener plugin like `dl_reveal`.
#[tauri::command]
pub fn yt_download_reveal(app: AppHandle, state: State<'_, YtState>) -> Result<(), String> {
    let dir = &state.downloads_dir;
    std::fs::create_dir_all(dir).map_err(|e| format!("downloads folder: {e}"))?;
    app.opener()
        .open_path(dir.to_string_lossy().into_owned(), None::<&str>)
        .map_err(|e| format!("open downloads folder: {e}"))
}

/// The app's data directory for YouTube files (used by the settings screen).
#[tauri::command]
pub fn yt_data_dir(state: State<'_, YtState>) -> serde_json::Value {
    serde_json::json!({ "sessionDir": state.session_dir.to_string_lossy(), "downloadsDir": state.downloads_dir.to_string_lossy() })
}

/// Runs the `--yt-login` child mode when the binary was started for sign-in.
/// Returns true when it was (the caller then exits).
pub fn maybe_run_login_child() -> bool {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some(LOGIN_FLAG) {
        let profile = args.next().map(PathBuf::from).unwrap_or_else(|| std::env::temp_dir().join("yt-login-profile"));
        youtube_core::youtube::login::child_main(profile);
        true
    } else {
        false
    }
}
