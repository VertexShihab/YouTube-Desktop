//! Typed errors of the YouTube client.
//!
//! Every public function returns `Result<_, YtError>` so the Tauri layer can
//! turn them into one string for the renderer and the UI can tell apart a
//! refused video, a needed sign-in and a dead stream.

/// What went wrong in a YouTube call.
///
/// `Clone` so an in-flight de-duplicated call can hand the same error to
/// every waiter (see `innertube.rs`).
#[derive(Clone, Debug, thiserror::Error)]
pub enum YtError {
    /// The request couldn't be sent or the connection failed.
    #[error("network error: {0}")]
    Network(String),
    /// YouTube answered with a non-2xx status. The second field is a short
    /// excerpt of the body (never containing cookies or signed URLs).
    #[error("HTTP {0}")]
    Http(u16, String),
    /// The response wasn't the JSON shape expected.
    #[error("invalid response: {0}")]
    Parse(String),
    /// The action needs a signed-in account and there is none.
    #[error("not signed in")]
    NotSignedIn,
    /// YouTube refused the video until the user signs in (age check, bot check).
    #[error("sign in needed: {0}")]
    SignInRequired(String),
    /// The player answered, but had no format this app can play.
    #[error("no playable format: {0}")]
    NoPlayableFormat(String),
    /// A stream URL stopped working (`sig`/`expire`); re-resolve the video.
    #[error("stream expired")]
    StreamExpired,
    /// The player script couldn't be prepared or solved.
    #[error("player error: {0}")]
    Player(String),
    /// Anything else, with its own message.
    #[error("{0}")]
    Other(String),
}

impl YtError {
    /// A short stable code for the renderer to branch on.
    pub fn code(&self) -> &'static str {
        match self {
            YtError::Network(_) => "network",
            YtError::Http(..) => "http",
            YtError::Parse(_) => "parse",
            YtError::NotSignedIn => "not_signed_in",
            YtError::SignInRequired(_) => "sign_in_required",
            YtError::NoPlayableFormat(_) => "no_playable_format",
            YtError::StreamExpired => "stream_expired",
            YtError::Player(_) => "player",
            YtError::Other(_) => "other",
        }
    }
}

impl From<reqwest::Error> for YtError {
    fn from(e: reqwest::Error) -> Self {
        YtError::Network(e.without_url().to_string())
    }
}

impl From<serde_json::Error> for YtError {
    fn from(e: serde_json::Error) -> Self {
        YtError::Parse(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codes_are_stable() {
        assert_eq!(YtError::StreamExpired.code(), "stream_expired");
        assert_eq!(YtError::SignInRequired("x".into()).code(), "sign_in_required");
        assert_eq!(YtError::Http(403, "no".into()).to_string(), "HTTP 403");
    }
}
