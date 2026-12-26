// YouTube backend bridge: window.youtube.* -> Tauri `yt_*` commands.
//
// Classic script (no ES imports), loaded before yt-app.js in index.html.
// Every function returns the invoke promise; when not running inside Tauri
// (page opened directly in a browser) they reject with the same message
// tauri-bridge.js uses, so the app shows its error state instead of crashing.
(function () {
  "use strict";

  var UNAVAILABLE = "Tauri backend unavailable";
  var tauriCore = window.__TAURI__ && window.__TAURI__.core;
  var tauriEvent = window.__TAURI__ && window.__TAURI__.event;
  var hasTauri = !!(tauriCore && typeof tauriCore.invoke === "function" &&
    tauriEvent && typeof tauriEvent.listen === "function");

  if (!hasTauri) {
    var fail = function () { return Promise.reject(new Error(UNAVAILABLE)); };
    window.youtube = {
      status: fail,
      home: fail,
      homeContinue: fail,
      search: fail,
      suggest: fail,
      watch: fail,
      comments: fail,
      replies: fail,
      subscriptions: fail,
      library: fail,
      playlist: fail,
      channel: fail,
      action: fail,
      loginStart: fail,
      loginCancel: function () { return Promise.resolve(); },
      logout: fail,
      streamProxy: fail,
      proxyBase: fail,
      sponsorblock: fail,
      probeReport: fail,
      downloadStart: fail,
      downloadList: fail,
      downloadRemove: fail,
      downloadCancel: fail,
      downloadReveal: fail,
      dataDir: fail,
      onDownloadProgress: function () { return function () {}; },
      onDownloadDone: function () { return function () {}; },
      onDownloadError: function () { return function () {}; }
    };
    return;
  }

  var invoke = tauriCore.invoke.bind(tauriCore);
  var listen = tauriEvent.listen.bind(tauriEvent);

  // Sync unsubscribe, like tauri-bridge.js's onEvent.
  function onEvent(eventName, fn) {
    var unlisten = null;
    var tornDown = false;
    listen(eventName, function (e) { fn(e.payload); })
      .then(function (u) {
        unlisten = u;
        if (tornDown && unlisten) unlisten();
      })
      .catch(function () { /* a failed subscribe just never fires */ });
    return function () {
      tornDown = true;
      if (unlisten) unlisten();
    };
  }

  window.youtube = {
    // Sign-in state: { signedIn: bool, channel: string|null }
    status: function () {
      return invoke("yt_status", {});
    },
    // Home feed: { shelves: [...], chips: [...], continuation }
    home: function () {
      return invoke("yt_home", {});
    },
    homeContinue: function (token) {
      return invoke("yt_home_continue", { token: token });
    },
    // Search: { videos, playlists, channels, continuation, corrections }
    search: function (query, continuation) {
      return invoke("yt_search", { query: query, continuation: continuation || null });
    },
    suggest: function (query) {
      return invoke("yt_suggest", { query: query });
    },
    // Watch page: { details, related, commentsContinuation, commentsTitle, subtitles, streams, sponsorSegments }
    watch: function (videoId, maxHeight, sponsorblock) {
      return invoke("yt_watch", {
        videoId: videoId,
        maxHeight: maxHeight || null,
        sponsorblock: sponsorblock === undefined ? null : !!sponsorblock
      });
    },
    comments: function (continuation) {
      return invoke("yt_comments", { continuation: continuation });
    },
    replies: function (continuation) {
      return invoke("yt_replies", { continuation: continuation });
    },
    subscriptions: function () {
      return invoke("yt_subscriptions", {});
    },
    library: function () {
      return invoke("yt_library", {});
    },
    playlist: function (playlistId, continuation) {
      return invoke("yt_playlist", { playlistId: playlistId, continuation: continuation || null });
    },
    channel: function (channelId, tab, continuation) {
      return invoke("yt_channel", { channelId: channelId, tab: tab || null, continuation: continuation || null });
    },
    // action: { kind, videoId?, channelId?, playlistId?, setVideoId? }
    action: function (action) {
      return invoke("yt_action", { action: action });
    },
    loginStart: function () {
      return invoke("yt_login_start", {});
    },
    loginCancel: function () {
      return invoke("yt_login_cancel", {});
    },
    logout: function () {
      return invoke("yt_logout", {});
    },
    // Registers a StreamChoice on the loopback proxy:
    // resolves { videoUrl, audioUrl, hlsUrl, base }
    streamProxy: function (stream) {
      return invoke("yt_stream_proxy", { stream: stream });
    },
    proxyBase: function () {
      return invoke("yt_proxy_base", {});
    },
    sponsorblock: function (videoId) {
      return invoke("yt_sponsorblock", { videoId: videoId });
    },
    probeReport: function () {
      return invoke("yt_probe_report", {});
    },
    downloadStart: function (videoId, maxHeight) {
      return invoke("yt_download_start", { videoId: videoId, maxHeight: maxHeight || null });
    },
    downloadList: function () {
      return invoke("yt_download_list", {});
    },
    downloadRemove: function (id) {
      return invoke("yt_download_remove", { id: id });
    },
    downloadCancel: function (id) {
      return invoke("yt_download_cancel", { id: id });
    },
    downloadReveal: function () {
      return invoke("yt_download_reveal", {});
    },
    dataDir: function () {
      return invoke("yt_data_dir", {});
    },
    onDownloadProgress: function (fn) { return onEvent("yt-download-progress", fn); },
    onDownloadDone: function (fn) { return onEvent("yt-download-done", fn); },
    onDownloadError: function (fn) { return onEvent("yt-download-error", fn); }
  };
})();
