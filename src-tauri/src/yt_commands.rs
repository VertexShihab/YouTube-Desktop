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
use youtube_core::youtube::clients::{VISIONOS, WEB};
use youtube_core::youtube::innertube::InnertubeClient;
use youtube_core::youtube::jsc::{Script, Solver};
use youtube_core::youtube::login::{Outcome, FLAG as LOGIN_FLAG};
use youtube_core::youtube::models::{
    AccountInfo, ChannelPage, Comment, CommentsPage, DearrowBranding, DownloadItem, HomePage,
    LibraryPage, LibrarySectionPage, NotificationPreferenceResult, Playlist, PlaylistPage, SearchFilters, SearchPage,
    ShortItem, ShortsFeed, SponsorSegment, StreamChoice, StreamResolution, SubscribedChannelsPage, SubscriptionsExport,
    SubscriptionsFeed, SubscriptionsImport, Video, WatchPage, YtStatus,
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
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_keepalive(Duration::from_secs(60))
            .user_agent(youtube_core::youtube::clients::WEB_UA)
            .build()
            .map_err(|e| format!("http client: {e}"))?;
        let stream_http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .tcp_keepalive(Duration::from_secs(60))
            .build()
            .map_err(|e| format!("stream http client: {e}"))?;
        let session_dir = app_data.join("youtube");
        let session = Session::load(&session_dir);
        let client = Arc::new(InnertubeClient::new(http.clone()));
        // Visitor data minted last launch, so the first play doesn't pay
        // the refused-then-retried VISIONOS round trip. Updates persist
        // back to the same directory.
        client.load_visitor_store(&session_dir);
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
    ///
    /// Signing out, or signing in as a different Google account, also
    /// forgets the persisted visitor data: the WEB visitor can be tied to
    /// the account that minted it. A channel switch (same account) keeps
    /// it, and so does a first sign-in after browsing signed out.
    pub fn set_session(&self, next: Option<Session>) {
        let previous = self.session();
        let forget_visitors = match (&previous, &next) {
            (Some(_), None) => true,
            (Some(old), Some(new)) => !old.same_account(new),
            _ => false,
        };
        if let Ok(mut g) = self.session.lock() {
            match &next {
                Some(s) => {
                    s.save(&self.session_dir);
                }
                None => Session::remove(&self.session_dir),
            }
            *g = next;
        }
        if forget_visitors {
            self.client.clear_visitors();
        }
        // Resolved stream URLs are account-bound; never serve the
        // previous account's (or signed-out) URLs after a change.
        youtube_core::youtube::player::stream_cache().clear();
        self.session_epoch.fetch_xor(true, Ordering::SeqCst);
    }

    /// Background warm-up, spawned once at app start: prepare the EJS
    /// solver's web player (download/preprocess only when the player
    /// version rolled) and mint any visitor data that isn't already
    /// persisted, so the first play goes straight to a stream instead of
    /// paying solver preparation plus a refused-then-retried player call.
    ///
    /// Delayed a moment so it doesn't compete with first paint and the
    /// home feed; the WEB browse below is the home call itself, so if the
    /// feed is still in flight the InnerTube de-duplication merges them
    /// into one request. Everything is best-effort: a failure here only
    /// means the first play does the work itself, as before.
    pub fn spawn_warmup(&self) {
        let client = Arc::clone(&self.client);
        let solver = Arc::clone(&self.solver);
        let http = self.stream_http.clone();
        let session = self.session();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1200)).await;
            let mint_visitors = async {
                if client.visionos_visitor_data().is_empty() {
                    // Any VISIONOS answer carries the visitor it minted in
                    // responseContext; the call stores and persists it.
                    let _ = client
                        .call(&VISIONOS, "browse", serde_json::json!({"browseId": "FEwhat_to_watch"}), None)
                        .await;
                }
                if client.visitor_data().is_empty() {
                    let _ = client
                        .call(&WEB, "browse", serde_json::json!({"browseId": "FEwhat_to_watch"}), session.as_ref())
                        .await;
                }
            };
            let warm_solver = async {
                if let Err(e) = solver.warm(&http, Script::Web).await {
                    eprintln!("[youtube] solver warm-up skipped: {e:#}");
                }
            };
            tokio::join!(mint_visitors, warm_solver);
        });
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

/// The next page of the home feed (also filter-chip tokens). Returns a full
/// `HomePage`: shelves in feed order, next continuation, chips when present.
#[tauri::command]
pub async fn yt_home_continue(state: State<'_, YtState>, token: String) -> Result<HomePage, String> {
    let session = state.session();
    youtube_core::youtube::home::home_continue(&state.client, &token, session.as_ref()).await.map_err(err_string)
}

/// The signed-in profile (name, handle, photo, channels). Signed out returns
/// `signedIn: false`, not an error.
#[tauri::command]
pub async fn yt_account(state: State<'_, YtState>) -> Result<AccountInfo, String> {
    let session = state.session();
    youtube_core::youtube::account::account(&state.client, session.as_ref()).await.map_err(err_string)
}

/// Switches the channel the session acts as (`None`: the Google account's
/// own channel), saves it, and returns the refreshed profile.
#[tauri::command]
pub async fn yt_switch_channel(state: State<'_, YtState>, page_id: Option<String>) -> Result<AccountInfo, String> {
    let session = state.session().ok_or_else(|| err_string(YtError::NotSignedIn))?;
    let page_id = page_id.filter(|p| !p.trim().is_empty());
    let next = session.on_channel(page_id);
    state.set_session(Some(next.clone()));
    youtube_core::youtube::account::account(&state.client, Some(&next)).await.map_err(err_string)
}

/// The account's watch history (Continue Watching), newest first.
#[tauri::command]
pub async fn yt_history(state: State<'_, YtState>) -> Result<Vec<Video>, String> {
    let session = state.session();
    youtube_core::youtube::library::history(&state.client, session.as_ref()).await.map_err(err_string)
}

/// A muted hover-preview stream for a video (lowest dash pair without audio,
/// else lowest progressive, else HLS).
#[tauri::command]
pub async fn yt_preview(state: State<'_, YtState>, video_id: String) -> Result<StreamChoice, String> {
    let session = state.session();
    youtube_core::youtube::player::preview_stream(&state.client, &state.stream_http, &state.solver, &video_id, session.as_ref())
        .await
        .map_err(err_string)
}

/// YouTube search. `filters` (optional): `{sort, uploadDate, type,
/// duration}` — see `SearchFilters` for accepted values; omitted/null
/// is the plain relevance search.
#[tauri::command]
pub async fn yt_search(state: State<'_, YtState>, query: String, continuation: Option<String>, filters: Option<SearchFilters>) -> Result<SearchPage, String> {
    let session = state.session();
    youtube_core::youtube::search::search_filtered(&state.client, &query, continuation.as_deref(), filters.as_ref(), session.as_ref()).await.map_err(err_string)
}

/// Search suggestions for the search box.
#[tauri::command]
pub async fn yt_suggest(state: State<'_, YtState>, query: String) -> Result<Vec<String>, String> {
    youtube_core::youtube::search::suggestions(&state.client, &query).await.map_err(err_string)
}

/// The watch page: details, streams, subtitles, related, comments
/// (first page + token), SponsorBlock, audio tracks, storyboard,
/// chapters and the most-replayed heatmap. `audioTrackId` picks a
/// dubbed/descriptive track (default: original); `refresh: true`
/// bypasses the stream cache (403 recovery).
#[tauri::command]
pub async fn yt_watch(state: State<'_, YtState>, video_id: String, max_height: Option<u32>, sponsorblock: Option<bool>, audio_track_id: Option<String>, refresh: Option<bool>) -> Result<WatchPage, String> {
    let session = state.session();
    let options = youtube_core::youtube::watch::WatchOptions {
        audio_track_id: audio_track_id.filter(|id| !id.is_empty()),
        refresh_stream: refresh.unwrap_or(false),
    };
    youtube_core::youtube::watch::watch_with_options(&state.client, &state.stream_http, &state.solver, &video_id, session.as_ref(), max_height.unwrap_or(0), sponsorblock.unwrap_or(true), &options)
        .await
        .map_err(err_string)
}

/// Fresh streams for a video — the audio-track switch and the
/// 403/expired-URL recovery (`refresh: true`) without reloading the
/// whole watch page. Returns `{videoId, streams, audioTracks,
/// storyboard, subtitles}`; each dash_pair stream carries
/// `audioTrackId`/`audioLanguage`.
#[tauri::command]
pub async fn yt_stream(state: State<'_, YtState>, video_id: String, max_height: Option<u32>, audio_track_id: Option<String>, refresh: Option<bool>) -> Result<StreamResolution, String> {
    let session = state.session();
    let info = youtube_core::youtube::player::resolve_stream_with_audio(
        &state.client,
        &state.stream_http,
        &state.solver,
        &video_id,
        session.as_ref(),
        max_height.filter(|h| *h > 0).unwrap_or(youtube_core::youtube::player::DEFAULT_MAX_HEIGHT),
        audio_track_id.as_deref().filter(|id| !id.is_empty()),
        refresh.unwrap_or(false),
    )
    .await
    .map_err(err_string)?;
    Ok(StreamResolution {
        video_id,
        streams: info.streams,
        audio_tracks: info.audio_tracks,
        storyboard: info.storyboard,
        subtitles: info.subtitles,
    })
}

/// Drops cached stream URLs for one video (all qualities/tracks), so
/// the next resolve asks YouTube again. The 403 recovery can also
/// just pass `refresh: true` to `yt_stream`/`yt_watch`.
#[tauri::command]
pub fn yt_stream_invalidate(video_id: String) {
    youtube_core::youtube::player::stream_cache().invalidate_video(&video_id);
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

/// Posts a top-level comment; returns the created comment. Either
/// `createCommentParams` (from the first comments page:
/// `comments.createCommentParams` on the watch payload /
/// `yt_comments`) or just `videoId` (params are fetched first).
#[tauri::command]
pub async fn yt_comment_post(state: State<'_, YtState>, create_comment_params: Option<String>, video_id: Option<String>, text: String) -> Result<Comment, String> {
    let session = state.session();
    match create_comment_params.filter(|p| !p.trim().is_empty()) {
        Some(params) => youtube_core::youtube::comments::post_comment(&state.client, session.as_ref(), &params, &text).await.map_err(err_string),
        None => {
            let video_id = video_id.unwrap_or_default();
            youtube_core::youtube::comments::post_comment_for_video(&state.client, session.as_ref(), &video_id, &text).await.map_err(err_string)
        }
    }
}

/// The signed-in account's playlists (playlist picker).
#[tauri::command]
pub async fn yt_playlists(state: State<'_, YtState>) -> Result<Vec<Playlist>, String> {
    let session = state.session();
    youtube_core::youtube::library::user_playlists(&state.client, session.as_ref()).await.map_err(err_string)
}

/// Creates a playlist (`privacy`: public|unlisted|private, default
/// private), optionally seeded with `videoId`. Returns the playlist.
#[tauri::command]
pub async fn yt_playlist_create(state: State<'_, YtState>, title: String, privacy: Option<String>, video_id: Option<String>) -> Result<Playlist, String> {
    let session = state.session();
    youtube_core::youtube::library::create_playlist(&state.client, session.as_ref(), &title, privacy.as_deref().unwrap_or("private"), video_id.as_deref())
        .await
        .map_err(err_string)
}

/// Adds a video to a playlist (same as `yt_action` addToPlaylist).
#[tauri::command]
pub async fn yt_playlist_add(state: State<'_, YtState>, video_id: String, playlist_id: String) -> Result<(), String> {
    let session = state.session();
    let action = youtube_core::youtube::actions::Action::AddToPlaylist { video_id, playlist_id };
    youtube_core::youtube::actions::act(&state.client, session.as_ref(), &action).await.map_err(err_string)
}

/// Removes a video from a playlist (`setVideoId` when the playlist
/// page provided one).
#[tauri::command]
pub async fn yt_playlist_remove(state: State<'_, YtState>, video_id: String, playlist_id: String, set_video_id: Option<String>) -> Result<(), String> {
    let session = state.session();
    let action = youtube_core::youtube::actions::Action::RemoveFromPlaylist { video_id, playlist_id, set_video_id };
    youtube_core::youtube::actions::act(&state.client, session.as_ref(), &action).await.map_err(err_string)
}

/// Deletes one of the account's playlists (not WL/LL).
#[tauri::command]
pub async fn yt_playlist_delete(state: State<'_, YtState>, playlist_id: String) -> Result<(), String> {
    let session = state.session();
    youtube_core::youtube::library::delete_playlist(&state.client, session.as_ref(), &playlist_id).await.map_err(err_string)
}

/// Subscribed channels as an export document `{exportedAt, channels:
/// [{channelId, title, handle, url}]}` for the frontend to save.
#[tauri::command]
pub async fn yt_subscriptions_export(state: State<'_, YtState>) -> Result<SubscriptionsExport, String> {
    let session = state.session();
    youtube_core::youtube::subscriptions::export_subscriptions(&state.client, session.as_ref()).await.map_err(err_string)
}

/// Subscribes to every id in `channelIds`; returns `{subscribed,
/// failedChannelIds}`.
#[tauri::command]
pub async fn yt_subscriptions_import(state: State<'_, YtState>, channel_ids: Vec<String>) -> Result<SubscriptionsImport, String> {
    let session = state.session();
    youtube_core::youtube::subscriptions::import_subscriptions(&state.client, session.as_ref(), &channel_ids).await.map_err(err_string)
}

/// DeArrow community title/thumbnail for a video (opt-in setting
/// only; the frontend decides when to call this).
#[tauri::command]
pub async fn yt_dearrow(state: State<'_, YtState>, video_id: String) -> Result<DearrowBranding, String> {
    youtube_core::youtube::dearrow::branding(&state.http, &video_id).await.map_err(err_string)
}

/// The subscriptions feed.
#[tauri::command]
pub async fn yt_subscriptions(state: State<'_, YtState>) -> Result<Vec<Video>, String> {
    let session = state.session();
    youtube_core::youtube::subscriptions::subscriptions(&state.client, session.as_ref()).await.map_err(err_string)
}

/// One page of subscription videos (`{videos, continuation}`).
#[tauri::command]
pub async fn yt_subscriptions_feed(state: State<'_, YtState>, continuation: Option<String>) -> Result<SubscriptionsFeed, String> {
    let session = state.session();
    youtube_core::youtube::subscriptions::subscriptions_feed(&state.client, session.as_ref(), continuation.as_deref())
        .await
        .map_err(err_string)
}

/// One page of subscribed channels with bell state (`{channels:
/// [{id, title, handle, thumbnails, subscribers, notificationLevel,
/// notificationParams}], continuation}`).
#[tauri::command]
pub async fn yt_subscribed_channels(state: State<'_, YtState>, continuation: Option<String>) -> Result<SubscribedChannelsPage, String> {
    let session = state.session();
    youtube_core::youtube::subscriptions::subscribed_channels(&state.client, session.as_ref(), continuation.as_deref())
        .await
        .map_err(err_string)
}

/// Sets a channel's bell level (`all`/`personalized`/`none`) using
/// the served `params` for that level. Returns `{channelId, level,
/// verified}`; errors honestly when no params were served.
#[tauri::command]
pub async fn yt_subscription_notification(
    state: State<'_, YtState>,
    channel_id: String,
    level: String,
    params: String,
) -> Result<NotificationPreferenceResult, String> {
    let session = state.session();
    youtube_core::youtube::subscriptions::set_notification_preference(
        &state.client,
        session.as_ref(),
        &channel_id,
        &level,
        &params,
    )
    .await
    .map_err(err_string)
}

/// The Shorts player feed: seedless (sidebar), seeded by a clicked
/// Short (`seedVideoId` leads), or the next sequence batch
/// (`continuation`). Returns `{items, continuation}`.
#[tauri::command]
pub async fn yt_shorts_feed(
    state: State<'_, YtState>,
    seed_video_id: Option<String>,
    continuation: Option<String>,
) -> Result<ShortsFeed, String> {
    let session = state.session();
    youtube_core::youtube::shorts::shorts_feed(
        &state.client,
        session.as_ref(),
        seed_video_id.as_deref(),
        continuation.as_deref(),
    )
    .await
    .map_err(err_string)
}

/// Overlay detail for one Short (handle, like/comment counts,
/// subscribe state, search chip, comments token).
#[tauri::command]
pub async fn yt_shorts_item(state: State<'_, YtState>, video_id: String) -> Result<ShortItem, String> {
    let session = state.session();
    youtube_core::youtube::shorts::shorts_item(&state.client, session.as_ref(), &video_id).await.map_err(err_string)
}

/// The signed-in library.
#[tauri::command]
pub async fn yt_library(state: State<'_, YtState>) -> Result<LibraryPage, String> {
    let session = state.session();
    youtube_core::youtube::library::library(&state.client, session.as_ref()).await.map_err(err_string)
}

/// One library section's page (`history` | `playlists` | `liked` |
/// `watchLater` | `yourVideos`), first page or continuation page.
#[tauri::command]
pub async fn yt_library_section(state: State<'_, YtState>, section: String, continuation: Option<String>) -> Result<LibrarySectionPage, String> {
    let session = state.session();
    youtube_core::youtube::library::library_section(&state.client, session.as_ref(), &section, continuation.as_deref())
        .await
        .map_err(err_string)
}

/// Removes one history entry by the feedback token it carried.
#[tauri::command]
pub async fn yt_history_remove(state: State<'_, YtState>, feedback_token: String) -> Result<(), String> {
    let session = state.session();
    youtube_core::youtube::library::remove_from_history(&state.client, session.as_ref(), &feedback_token)
        .await
        .map_err(err_string)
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

/// An account action (like, subscribe, watch later, add to playlist,
/// likeComment/unlikeComment, postComment, createPlaylist...).
/// Returns the created comment / playlist for those two kinds,
/// `null` for the rest.
#[tauri::command]
pub async fn yt_action(state: State<'_, YtState>, action: serde_json::Value) -> Result<serde_json::Value, String> {
    let session = state.session();
    let kind = action.get("kind").and_then(serde_json::Value::as_str).unwrap_or_default();
    let text_of = |keys: &[&str]| keys.iter().find_map(|k| action.get(k).and_then(serde_json::Value::as_str)).unwrap_or_default().to_owned();
    match kind {
        "postComment" => {
            let text = text_of(&["text"]);
            let params = text_of(&["createCommentParams", "params"]);
            let comment = if params.trim().is_empty() {
                youtube_core::youtube::comments::post_comment_for_video(&state.client, session.as_ref(), &text_of(&["videoId"]), &text).await
            } else {
                youtube_core::youtube::comments::post_comment(&state.client, session.as_ref(), &params, &text).await
            }
            .map_err(err_string)?;
            serde_json::to_value(comment).map_err(|e| e.to_string())
        }
        "createPlaylist" => {
            let title = text_of(&["title", "name"]);
            let privacy = text_of(&["privacy"]);
            let video_id = text_of(&["videoId"]);
            let playlist = youtube_core::youtube::library::create_playlist(
                &state.client,
                session.as_ref(),
                &title,
                if privacy.is_empty() { "private" } else { &privacy },
                Some(video_id.as_str()).filter(|v| !v.is_empty()),
            )
            .await
            .map_err(err_string)?;
            serde_json::to_value(playlist).map_err(|e| e.to_string())
        }
        _ => {
            youtube_core::youtube::actions::act_json(&state.client, session.as_ref(), &action).await.map_err(err_string)?;
            Ok(serde_json::Value::Null)
        }
    }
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
    // Prefer the best H.264 dash_pair (the ladder now leads with VP9
    // WebM per height, which must not land in an .mp4 download),
    // else any dash_pair, else progressive.
    let stream = info
        .streams
        .iter()
        .find(|s| s.kind == "dash_pair" && s.mime.contains("avc1"))
        .or_else(|| info.streams.iter().find(|s| s.kind == "dash_pair"))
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
