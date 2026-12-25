//! "Sign in with Google": a WebView2 window (on Windows) that opens Google's
//! normal sign-in page, waits until the flow lands on youtube.com with a
//! `SAPISID` cookie, and reports the cookie header for [`crate::youtube::session::Session`].
//!
//! Ported from `ytm-rs/src/login.rs` (and the Windows browser-args helper from
//! `ytm-rs/src/proxy.rs`). The window runs in a child process of the app
//! (`<exe> --yt-login <profile_dir>`), because tao and winit crash when both pump
//! windows in one process, and so the webview's memory returns to the OS once
//! sign-in ends.
//!
//! The child prints one line on stdout: `cookie <cookies>` | `cancelled` |
//! `failed <reason>`.

use std::path::PathBuf;
use std::time::Duration;

use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::platform::run_return::EventLoopExtRunReturn;
use tao::window::WindowBuilder;
use wry::{PageLoadEvent, WebContext, WebViewBuilder};

/// Command-line flag that makes the binary run only the sign-in window.
pub const FLAG: &str = "--yt-login";

/// The Google sign-in page for YouTube.
pub const START_URL: &str = "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2F";

/// Where the sign-in flow lands once done.
pub const HOME_URL: &str = "https://www.youtube.com/";

/// The cookie that only a signed-in session has.
pub const SESSION_COOKIE: &str = "SAPISID";

/// Chrome on Windows user agent for the sign-in window.
pub const LOGIN_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

/// How the sign-in window ended.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// The `Cookie` header value for youtube.com.
    Cookie(String),
    Cancelled,
    Failed(String),
}

impl Outcome {
    /// The single stdout line the child process reports.
    pub fn line(&self) -> String {
        match self {
            Outcome::Cookie(c) => format!("cookie {c}"),
            Outcome::Cancelled => "cancelled".to_owned(),
            Outcome::Failed(e) => format!("failed {e}"),
        }
    }

    /// Parses the child process's stdout.
    pub fn from_output(stdout: &str) -> Outcome {
        let line = stdout.lines().last().unwrap_or_default();
        if let Some(c) = line.strip_prefix("cookie ") {
            Outcome::Cookie(c.to_owned())
        } else if let Some(e) = line.strip_prefix("failed ") {
            Outcome::Failed(e.to_owned())
        } else if line == "cancelled" {
            Outcome::Cancelled
        } else {
            Outcome::Failed("sign-in window exited unexpectedly".to_owned())
        }
    }
}

/// Entry point of the `--yt-login` child process: runs the window and prints
/// its one-line outcome.
pub fn child_main(profile_dir: PathBuf) {
    let outcome = match run(profile_dir) {
        Ok(o) => o,
        Err(e) => Outcome::Failed(format!("{e:#}")),
    };
    println!("{}", outcome.line());
}

/// Whether a `Cookie` header value carries a non-empty `SAPISID` cookie.
pub fn has_sapisid(header: &str) -> bool {
    header.split(';').any(|kv| {
        let kv = kv.trim();
        kv.strip_prefix(&format!("{SESSION_COOKIE}=")).is_some_and(|v| !v.is_empty())
    })
}

/// The cookies the browser would send to `url`, as one `Cookie` header value.
fn cookie_header(webview: &wry::WebView, url: &str) -> wry::Result<String> {
    let cookies = webview.cookies_for_url(url)?;
    Ok(cookies.iter().map(|c| format!("{}={}", c.name(), c.value())).collect::<Vec<_>>().join("; "))
}

/// The webview builder with the browser arguments the sign-in needs: on
/// Windows, those turn off Google's device-bound sessions, which would bind the
/// sign-in to a key only that webview holds, so the copied cookies stop working
/// after some hours (ytm-rs `proxy::webview`).
pub fn webview_builder(b: WebViewBuilder<'_>) -> WebViewBuilder<'_> {
    #[cfg(windows)]
    {
        use wry::WebViewBuilderExtWindows;
        // wry's own defaults, which these arguments replace.
        const DEFAULT: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
        let features = format!("{DEFAULT},DeviceBoundSessions,EnableBoundSessionCredentials");
        b.with_additional_browser_args(features)
    }
    #[cfg(not(windows))]
    {
        b
    }
}

/// Deletes the webview profile folder so the next sign-in starts fresh. The
/// browser processes can hold its files for a moment after the window closes,
/// so it retries for a few seconds; blocks meanwhile.
pub fn forget_profile(profile_dir: &std::path::Path) {
    for tries in 1..=10 {
        match std::fs::remove_dir_all(profile_dir) {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(e) if tries == 10 => log::warn!("couldn't delete the sign-in profile {}: {e}", profile_dir.display()),
            Err(_) => std::thread::sleep(Duration::from_millis(500)),
        }
    }
}

/// Opens the sign-in window and blocks until the flow finishes, is cancelled
/// (window closed), or fails.
pub fn run(profile_dir: PathBuf) -> anyhow::Result<Outcome> {
    let mut event_loop = EventLoopBuilder::<()>::with_user_event().build();
    let window = WindowBuilder::new().with_title("Sign in with Google").with_inner_size(tao::dpi::LogicalSize::new(480.0, 720.0)).build(&event_loop)?;

    let proxy = event_loop.create_proxy();
    let mut context = WebContext::new(Some(profile_dir));
    let builder = WebViewBuilder::new_with_web_context(&mut context)
        .with_user_agent(LOGIN_UA)
        .with_url(START_URL)
        .with_on_page_load_handler(move |ev, url| {
            if matches!(ev, PageLoadEvent::Finished) && url.starts_with(HOME_URL) {
                let _ = proxy.send_event(());
            }
        });
    let webview = webview_builder(builder).build(&window)?;

    let mut outcome = Outcome::Cancelled;
    event_loop.run_return(|event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(()) => match cookie_header(&webview, HOME_URL) {
                Ok(header) => {
                    // Landing on youtube.com while signed out also fires; only a
                    // signed-in session has the SAPISID cookie.
                    if has_sapisid(&header) {
                        outcome = Outcome::Cookie(header);
                        *flow = ControlFlow::Exit;
                    }
                }
                Err(e) => {
                    outcome = Outcome::Failed(format!("could not read cookies: {e}"));
                    *flow = ControlFlow::Exit;
                }
            },
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => *flow = ControlFlow::Exit,
            _ => {}
        }
    });
    drop(webview);
    Ok(outcome)
}

/// Maximum time the parent waits for the child process's stdout line.
pub const CHILD_TIMEOUT: Duration = Duration::from_secs(600);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outcome_line_round_trip() {
        assert_eq!(Outcome::Cookie("SID=a; SAPISID=k".into()).line(), "cookie SID=a; SAPISID=k");
        assert_eq!(Outcome::from_output("cookie SID=a; SAPISID=k\n"), Outcome::Cookie("SID=a; SAPISID=k".into()));
        assert_eq!(Outcome::Cancelled.line(), "cancelled");
        assert_eq!(Outcome::from_output("cancelled"), Outcome::Cancelled);
        assert_eq!(Outcome::from_output("failed boom"), Outcome::Failed("boom".into()));
        assert!(matches!(Outcome::from_output(""), Outcome::Failed(_)));
    }

    #[test]
    fn start_and_home_urls_are_youtube_google() {
        assert!(START_URL.starts_with("https://accounts.google.com/ServiceLogin?service=youtube"));
        assert!(HOME_URL.starts_with("https://www.youtube.com/"));
        assert_eq!(SESSION_COOKIE, "SAPISID");
    }

    #[test]
    fn signed_in_check_requires_non_empty_sapisid() {
        assert!(has_sapisid("SID=a; SAPISID=k"));
        assert!(!has_sapisid("SID=a; SAPISID="));
        assert!(!has_sapisid("SID=a"));
        assert!(has_sapisid("SAPISID=k; __Secure-1PSIDTS=x"));
    }
}
