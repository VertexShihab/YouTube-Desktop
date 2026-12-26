//! Native YouTube InnerTube client.
//!
//! This module is the YouTube backend inside `youtube-core` (it used to be the
//! separate `youtube-core` crate; merged so the app has one Rust backend crate).
//! Pure Rust, no Tauri dependency. The Tauri layer (`src-tauri/src/yt_commands.rs`)
//! exposes it as `yt_*` commands to the renderer.
//!
//! The APK `rvx-app-anddea-v21.45.90.apk` was probed for its client identity
//! (see [`probe_report`] and `docs/youtube-apk-probe.md`); its dex code is not
//! used. Ported from `ytm-rs` (Aeri, GPL-3.0) where noted:
//! `jsc.rs` + `assets/ejs/` (the QuickJS EJS player solver), the `SAPISIDHASH`
//! session signing in `session.rs`, and the WebView2 sign-in window in `login.rs`.

pub mod account;
pub mod actions;
pub mod channel;
pub mod clients;
pub mod comments;
pub mod dearrow;
pub mod downloads;
pub mod error;
pub mod home;
pub mod innertube;
pub mod jsc;
pub mod library;
pub mod login;
pub mod markers;
pub mod models;
pub mod parse;
pub mod player;
pub mod probe_report;
pub mod proxy;
pub mod sanitize;
pub mod search;
pub mod session;
pub mod shorts;
pub mod sponsorblock;
pub mod subscriptions;
pub mod watch;

pub use error::YtError;
