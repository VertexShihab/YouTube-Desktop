// YouTube backend bridge: window.youtube.* -> Tauri `yt_*` commands.
//
// Classic script (no ES imports), loaded before yt-app.js in index.html.
// Every function returns the invoke promise; when not running inside Tauri
// (page opened directly in a browser) they reject with the same message
// tauri-bridge.js uses, so the app shows its error state instead of crashing.
//
// Speed round: page reads (home/search/library/subscriptions/
// history/account/playlist/channel) go through the SWR cache in
// yt-cache.js — fresh hits skip the network, stale hits paint
// instantly and refresh behind (opts.onRefresh fires with the fresh
// value; opts.force bypasses). The cache module is dynamic-imported
// (same URL yt-app/yt-home import statically, so one singleton);
// if it cannot load, every call falls back to a direct invoke.
// Mutations invalidate: action -> library/subscriptions/history/
// playlist/channel/home + that video's watch entry; sign-in/out/
// channel switch -> everything, including the disk home cache.
// watch()/prefetchWatch() share one request through the consume-
// once watch cache, so hover prefetch and the click never double-
// fetch, while playback recovery still re-resolves fresh streams.
// Both carry a deadline: a hung backend chain (serial client
// fallbacks, comments chained off /next, SponsorBlock) rejects
// with a timeout instead of holding the watch skeleton forever,
// and the hung cache entry is dropped so Retry really refetches.
// Every payload also feeds the video-meta registry in yt-cache.js,
// so the watch shell can paint poster/title/channel on click.
(function () {
  "use strict";

  var UNAVAILABLE = "Tauri backend unavailable";
  var tauriCore = window.__TAURI__ && window.__TAURI__.core;
  var tauriEvent = window.__TAURI__ && window.__TAURI__.event;
  var hasTauri = !!(tauriCore && typeof tauriCore.invoke === "function" &&
    tauriEvent && typeof tauriEvent.listen === "function");

  // hls.js (610 KB) is no longer eager in index.html; the player
  // loads it on demand through this promise. Resolves the Hls
  // constructor (also installed as window.Hls by the vendor script),
  // rejects if the script cannot load, and a later call retries.
  var hlsPromise = null;
  window.__loadHls = function () {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsPromise) return hlsPromise;
    if (typeof document === "undefined" || !document.createElement) {
      return Promise.reject(new Error("hls.js unavailable"));
    }
    hlsPromise = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = "vendor/hls.min.js";
      script.onload = function () {
        if (window.Hls) resolve(window.Hls);
        else {
          hlsPromise = null;
          reject(new Error("hls.js unavailable"));
        }
      };
      script.onerror = function () {
        hlsPromise = null;
        reject(new Error("hls.js failed to load"));
      };
      (document.head || document.documentElement).appendChild(script);
    });
    return hlsPromise;
  };

  if (!hasTauri) {
    var fail = function () { return Promise.reject(new Error(UNAVAILABLE)); };
    window.youtube = {
      status: fail,
      home: fail,
      homeContinue: fail,
      account: fail,
      switchChannel: fail,
      history: fail,
      preview: fail,
      search: fail,
      suggest: fail,
      watch: fail,
      prefetchWatch: fail,
      invalidateWatch: function () { return Promise.resolve(); },
      comments: fail,
      postComment: fail,
      likeComment: fail,
      unlikeComment: fail,
      replies: fail,
      subscriptions: fail,
      subscriptionsFeed: fail,
      subscribedChannels: fail,
      subscriptionNotification: fail,
      shortsFeed: fail,
      shortsItem: fail,
      library: fail,
      librarySection: fail,
      removeFromHistory: fail,
      playlist: fail,
      playlists: fail,
      createPlaylist: fail,
      playlistCreate: fail,
      playlistAdd: fail,
      addToPlaylist: fail,
      playlistRemove: fail,
      removeFromPlaylist: fail,
      playlistDelete: fail,
      deletePlaylist: fail,
      subscriptionsExport: fail,
      subscriptionsImport: fail,
      channel: fail,
      action: fail,
      loginStart: fail,
      loginCancel: function () { return Promise.resolve(); },
      logout: fail,
      streamProxy: fail,
      proxyBase: fail,
      sponsorblock: fail,
      dearrow: fail,
      checkUpdate: fail,
      startupMark: fail,
      diagnosticsLog: fail,
      setProxy: fail,
      proxySetting: function () { return Promise.resolve(null); },
      probeReport: fail,
      downloadStart: fail,
      downloadList: fail,
      downloadRemove: fail,
      downloadCancel: fail,
      downloadReveal: fail,
      dataDir: fail,
      invalidateCache: function () { return Promise.resolve(); },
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

  /* ------------------------------ cache ------------------------------ */

  var cacheReady;
  try {
    cacheReady = import("./yt-cache.js").catch(function () { return null; });
  } catch (e) {
    cacheReady = Promise.resolve(null);
  }

  // The cache module is a local asset and normally resolves in
  // milliseconds; if its import ever stalls, calls must not stall
  // with it. Race each use against a short deadline and fall back
  // to a direct invoke for that call — a later call still gets the
  // cache once the import lands.
  function cacheOrNull() {
    if (typeof setTimeout !== "function") return cacheReady;
    return Promise.race([
      cacheReady,
      new Promise(function (resolve) { setTimeout(function () { resolve(null); }, 5000); })
    ]);
  }

  // Feed display metadata (poster/title/channel) for every video
  // in a payload into the shared registry the watch shell paints
  // from. Best-effort: a registry miss only costs the shell its
  // instant title, never the payload itself.
  function rememberMeta(cache, payload) {
    try {
      if (cache && cache.videoMeta) cache.videoMeta.rememberPayload(payload);
    } catch (e) { /* ignore */ }
    return payload;
  }

  function diskStore() {
    try {
      return typeof localStorage !== "undefined" ? localStorage : null;
    } catch (e) {
      return null;
    }
  }

  function incognitoOn() {
    try {
      return typeof sessionStorage !== "undefined" &&
        sessionStorage.getItem("yt.incognito") === "on";
    } catch (e) { return false; }
  }

  // Comment sort tokens: the backend serves Top/Newest as separate
  // continuation tokens (watch payload / first comments page
  // sortOptions), there is no sort argument on yt_comments. Remember
  // them so comments(continuation, "newest") loads the right token
  // instead of repainting the Top page under a Newest label.
  var commentSortTokens = { top: null, newest: null };
  function rememberSortTokens(page) {
    if (!page || typeof page !== "object") return page;
    if (page.commentsContinuationTop) commentSortTokens.top = page.commentsContinuationTop;
    if (page.commentsContinuationNewest) commentSortTokens.newest = page.commentsContinuationNewest;
    var opts = page.sortOptions;
    if (Array.isArray(opts)) {
      opts.forEach(function (o) {
        if (!o || !o.token) return;
        if (/new/i.test(o.label || "")) commentSortTokens.newest = o.token;
        else commentSortTokens.top = o.token;
      });
      if (commentSortTokens.top || commentSortTokens.newest) {
        page.sortContinuations = {
          top: commentSortTokens.top,
          newest: commentSortTokens.newest
        };
      }
    }
    return page;
  }

  // SWR read through yt-cache; direct invoke if the module is absent.
  function cachedRead(key, fetcher, ttl, opts) {
    return cacheOrNull().then(function (cache) {
      if (!cache) return fetcher();
      return cache.pageCache.get(key, fetcher, {
        freshMs: ttl.freshMs,
        maxStaleMs: ttl.maxStaleMs,
        force: !!(opts && opts.force),
        onRefresh: opts && opts.onRefresh
      }).then(function (value) { return rememberMeta(cache, value); });
    });
  }

  function invalidatePrefixes(prefixes) {
    return cacheOrNull().then(function (cache) {
      if (!cache) return;
      prefixes.forEach(function (prefix) { cache.pageCache.invalidate(prefix); });
    });
  }

  // Sign-in / sign-out / channel switch: nothing from the previous
  // account may paint again — page cache, watch cache, disk home,
  // and the epoch yt-home stamps its session with.
  function invalidateEverything() {
    return cacheOrNull().then(function (cache) {
      if (!cache) return;
      cache.pageCache.clear();
      cache.watchCache.clear();
      if (cache.videoMeta) cache.videoMeta.clear();
      cache.bumpCacheEpoch();
      if (cache.clearAllDiskCaches) cache.clearAllDiskCaches(diskStore());
      else cache.clearDiskCache(diskStore());
    });
  }

  function watchKey(cache, videoId, maxHeight, sponsorblock) {
    return cache.watchCacheKey(videoId, maxHeight, sponsorblock);
  }

  function watchFetch(videoId, maxHeight, sponsorblock) {
    return invoke("yt_watch", {
      videoId: videoId,
      maxHeight: maxHeight || null,
      sponsorblock: sponsorblock === undefined ? null : !!sponsorblock
    }).then(rememberSortTokens);
  }

  // Deadline for one yt_watch round trip. The backend chains are
  // parallel (streams / next+comments / SponsorBlock) but each leg
  // can stack serial fallbacks with 30s client timeouts, so a bad
  // network can hold the call for minutes. 50s is well past a slow
  // but working resolve; past it the UI gets a timeout + Retry
  // instead of a frozen skeleton. yt-watch paints its shell
  // immediately and applies a slightly shorter stage deadline.
  var WATCH_TIMEOUT_MS = 50000;

  function watchWithDeadline(cache, videoId, promise) {
    if (!cache || !cache.promiseWithTimeout) return promise;
    return cache.promiseWithTimeout(promise, WATCH_TIMEOUT_MS, "Loading this video")
      .catch(function (err) {
        if (err && err.code === "timeout") {
          // Drop the hung entry: the next watch()/prefetch must
          // start a fresh request, not re-join this one. The
          // backend call itself may still land in the stream
          // cache, which makes the retry fast when it does.
          cache.watchCache.invalidate("watch:" + videoId + "|");
        }
        throw err;
      });
  }

  window.youtube = {
    // Sign-in state: { signedIn: bool, channel: string|null }
    // Never cached: this is the auth truth other state hangs off.
    status: function () {
      return invoke("yt_status", {});
    },
    // Home feed: { shelves: [...], chips: [...], continuation }
    // opts: { force, onRefresh(freshPage) } for SWR repaint.
    home: function (opts) {
      return cacheOrNull().then(function (cache) {
        var fetcher = function () {
          return invoke("yt_home", {}).then(function (page) {
            // Disk copy for the next cold start (display fields
            // only; see trimHomeForDisk). Best-effort.
            if (cache && !incognitoOn()) {
              try {
                cache.writeDiskCache(diskStore(), cache.HOME_DISK_KEY, cache.trimHomeForDisk(page));
              } catch (e) { /* ignore */ }
            }
            return page;
          });
        };
        if (!cache) return fetcher();
        return cache.pageCache.get("home", fetcher, {
          freshMs: 45000,
          maxStaleMs: 600000,
          force: !!(opts && opts.force),
          onRefresh: opts && opts.onRefresh
        }).then(function (page) { return rememberMeta(cache, page); });
      });
    },
    // Next home page (or a filter-chip token): a full HomePage,
    // { shelves: [...], chips: [...], continuation }
    // Cached by token inside a short window only (maxStale == fresh):
    // a continuation page must never paint stale and refresh behind,
    // the caller appends what it gets.
    homeContinue: function (token) {
      return cachedRead(
        "homeContinue:" + token,
        function () { return invoke("yt_home_continue", { token: token }); },
        { freshMs: 300000, maxStaleMs: 300000 }
      );
    },
    // Signed-in profile: { signedIn, name, handle, email, photo, channelId,
    // channels: [{ name, handle, hasChannel, pageId, selected, photo }] }
    account: function (opts) {
      return cachedRead(
        "account",
        function () { return invoke("yt_account", {}); },
        { freshMs: 60000, maxStaleMs: 300000 },
        opts
      );
    },
    // Act as another channel (pageId null = the account's own); resolves the
    // refreshed account profile, same shape as account().
    switchChannel: function (pageId) {
      return invoke("yt_switch_channel", { pageId: pageId || null }).then(function (info) {
        return invalidateEverything().then(function () {
          // Seed the fresh profile so the notch paints without a refetch.
          return cacheOrNull().then(function (cache) {
            if (cache && info) cache.pageCache.set("account", info);
            return info;
          });
        });
      });
    },
    // Watch history (Continue Watching): [Video] with resumeProgress 0..1
    history: function (opts) {
      return cachedRead(
        "history",
        function () { return invoke("yt_history", {}); },
        { freshMs: 30000, maxStaleMs: 300000 },
        opts
      );
    },
    // Muted hover-preview stream: a StreamChoice (dash_pair has no audioUrl)
    preview: function (videoId) {
      return invoke("yt_preview", { videoId: videoId });
    },
    // Search: { videos, playlists, channels, continuation, corrections }
    // First page SWR; continuation pages short-window only, as above.
    // opts.filters: { date, duration, type, sort } from the filter
    // sheet (Feature 11). Sent to yt_search when any filter is set;
    // a backend without filter support rejects the extra argument,
    // so retry once without it and let the UI narrow client-side.
    search: function (query, continuation, opts) {
      var firstPage = !continuation;
      var filters = (opts && opts.filters) || null;
      var hasFilters = !!(filters && (filters.date || filters.duration || filters.type || filters.sort));
      var filterKey = hasFilters
        ? [filters.date || "", filters.duration || "", filters.type || "", filters.sort || ""].join(",")
        : "";
      return cachedRead(
        "search:" + query + "|" + (continuation || "") + "|" + filterKey,
        function () {
          var args = { query: query, continuation: continuation || null };
          if (!hasFilters) return invoke("yt_search", args);
          args.filters = {
            date: filters.date || null,
            duration: filters.duration || null,
            type: filters.type || null,
            sort: filters.sort || null
          };
          return invoke("yt_search", args).catch(function (err) {
            var msg = String((err && err.message) || err || "");
            if (/filter|invalid args|missing field|unknown/i.test(msg)) {
              return invoke("yt_search", { query: query, continuation: continuation || null });
            }
            throw err;
          });
        },
        firstPage
          ? { freshMs: 30000, maxStaleMs: 300000 }
          : { freshMs: 300000, maxStaleMs: 300000 },
        opts
      );
    },
    suggest: function (query) {
      return invoke("yt_suggest", { query: query });
    },
    // Watch page: { details, related, commentsContinuation, commentsTitle, subtitles, streams, sponsorSegments }
    // Takes a fresh prefetched entry when there is one (consume-once);
    // otherwise fetches without retaining, so recovery re-resolves.
    watch: function (videoId, maxHeight, sponsorblock) {
      return cacheOrNull().then(function (cache) {
        var fetcher = function () { return watchFetch(videoId, maxHeight, sponsorblock); };
        var result = cache
          ? cache.watchCache.get(watchKey(cache, videoId, maxHeight, sponsorblock), fetcher, { prefetch: false })
          : fetcher();
        return watchWithDeadline(cache, videoId, result).then(function (data) {
          // Opening a video moves it in history / Continue Watching.
          invalidatePrefixes(["history"]);
          return rememberMeta(cache, data);
        });
      });
    },
    // Hover / next-video prefetch: same request watch() will make,
    // deduped with it, retained ~4 minutes or until consumed.
    // Callers pass the same maxHeight/sponsorblock watch() will use.
    // The deadline also frees the hover-prefetch gate slot a hung
    // prefetch would otherwise hold forever.
    prefetchWatch: function (videoId, maxHeight, sponsorblock) {
      return cacheOrNull().then(function (cache) {
        var fetcher = function () { return watchFetch(videoId, maxHeight, sponsorblock); };
        if (!cache) return fetcher();
        var result = cache.watchCache.get(
          watchKey(cache, videoId, maxHeight, sponsorblock),
          fetcher,
          { prefetch: true }
        );
        return watchWithDeadline(cache, videoId, result)
          .then(function (data) { return rememberMeta(cache, data); });
      });
    },
    // Drops any prefetched/in-flight watch entry for a video, so
    // the watch page's Retry starts a fresh request instead of
    // re-joining a hung or failed one.
    invalidateWatch: function (videoId) {
      return cacheOrNull().then(function (cache) {
        if (cache) cache.watchCache.invalidate("watch:" + videoId + "|");
      });
    },
    // Arity 2 on purpose: yt-comments checks comments.length >= 2
    // before offering sort. `sort` is "top"/"newest"; it resolves to
    // the remembered per-sort continuation token. Unknown token =
    // honest rejection, never the Top page relabelled.
    comments: function (continuation, sort) {
      var token = continuation;
      if (sort === "top" || sort === "newest") {
        if (commentSortTokens[sort]) token = commentSortTokens[sort];
        else if (sort === "newest") {
          return Promise.reject(new Error("Newest sort is not available from the backend yet"));
        }
      }
      return invoke("yt_comments", { continuation: token }).then(rememberSortTokens);
    },
    // {videoId, text, createCommentParams?} (yt-comments shape) or
    // (videoId, text). Resolves the created Comment.
    postComment: function (arg, textArg) {
      var o = arg && typeof arg === "object" ? arg : { videoId: arg, text: textArg };
      return invoke("yt_comment_post", {
        createCommentParams: o.createCommentParams || o.params || null,
        videoId: o.videoId || null,
        text: String(o.text || "")
      });
    },
    // Comment like/unlike ride yt_action (no dedicated command).
    likeComment: function (commentId) {
      return invoke("yt_action", { action: { kind: "likeComment", commentId: commentId } });
    },
    unlikeComment: function (commentId) {
      return invoke("yt_action", { action: { kind: "unlikeComment", commentId: commentId } });
    },
    replies: function (continuation) {
      return invoke("yt_replies", { continuation: continuation });
    },
    subscriptions: function (opts) {
      return cachedRead(
        "subscriptions",
        function () {
          return invoke("yt_subscriptions", {}).then(function (videos) {
            // Disk copy for offline paint (display fields only).
            cacheOrNull().then(function (cache) {
              if (cache && !incognitoOn() && cache.trimSubscriptionsForDisk) {
                try {
                  cache.writeDiskCache(diskStore(), cache.SUBSCRIPTIONS_DISK_KEY,
                    cache.trimSubscriptionsForDisk(videos));
                } catch (e) { /* ignore */ }
              }
            });
            return videos;
          });
        },
        { freshMs: 60000, maxStaleMs: 600000 },
        opts
      );
    },
    // One page of subscription videos: { videos, continuation }.
    // First page also refreshes the offline disk copy.
    subscriptionsFeed: function (continuation, opts) {
      return cachedRead(
        "subscriptions:feed|" + (continuation || ""),
        function () {
          return invoke("yt_subscriptions_feed", { continuation: continuation || null }).then(function (page) {
            if (!continuation && page && Array.isArray(page.videos)) {
              cacheOrNull().then(function (cache) {
                if (cache && !incognitoOn() && cache.trimSubscriptionsForDisk) {
                  try {
                    cache.writeDiskCache(diskStore(), cache.SUBSCRIPTIONS_DISK_KEY,
                      cache.trimSubscriptionsForDisk(page.videos));
                  } catch (e) { /* ignore */ }
                }
              });
            }
            return page;
          });
        },
        continuation
          ? { freshMs: 300000, maxStaleMs: 300000 }
          : { freshMs: 60000, maxStaleMs: 600000 },
        opts
      );
    },
    // Subscribed channels with bell state: { channels: [{ id, title,
    // handle, thumbnails, subscribers, notificationLevel,
    // notificationParams }], continuation }.
    subscribedChannels: function (continuation, opts) {
      return cachedRead(
        "subscriptions:channels|" + (continuation || ""),
        function () {
          return invoke("yt_subscribed_channels", { continuation: continuation || null });
        },
        continuation
          ? { freshMs: 300000, maxStaleMs: 300000 }
          : { freshMs: 60000, maxStaleMs: 600000 },
        opts
      );
    },
    // Bell level write with the params YouTube served for that
    // channel/level. Resolves { channelId, level, verified }.
    subscriptionNotification: function (channelId, level, params) {
      return invoke("yt_subscription_notification", {
        channelId: channelId, level: level, params: params || ""
      }).then(function (result) {
        invalidatePrefixes(["subscriptions"]);
        return result;
      });
    },
    // Shorts player feed: seedless (both null), seeded by a clicked
    // Short, or the next sequence batch. Never cached — a sequence
    // is a live, personalised stream, not a page.
    shortsFeed: function (seedVideoId, continuation) {
      return invoke("yt_shorts_feed", {
        seedVideoId: seedVideoId || null, continuation: continuation || null
      });
    },
    // Overlay detail for one Short (handle, counts, subscribe state,
    // search chip, comments token). Best-effort in the player.
    shortsItem: function (videoId) {
      return invoke("yt_shorts_item", { videoId: videoId });
    },
    library: function (opts) {
      return cachedRead(
        "library",
        function () {
          return invoke("yt_library", {}).then(function (lib) {
            cacheOrNull().then(function (cache) {
              if (cache && !incognitoOn() && cache.trimLibraryForDisk) {
                try {
                  cache.writeDiskCache(diskStore(), cache.LIBRARY_DISK_KEY,
                    cache.trimLibraryForDisk(lib));
                } catch (e) { /* ignore */ }
              }
            });
            return lib;
          });
        },
        { freshMs: 45000, maxStaleMs: 600000 },
        opts
      );
    },
    // One library section's page: { section, videos, playlists,
    // groups (history), removeTokens (history), continuation }.
    // First page cached like library(); continuation pages are
    // immutable enough to cache longer, same as playlist pages.
    librarySection: function (section, continuation, opts) {
      return cachedRead(
        "library:section:" + section + "|" + (continuation || ""),
        function () {
          return invoke("yt_library_section", { section: section, continuation: continuation || null });
        },
        continuation
          ? { freshMs: 300000, maxStaleMs: 300000 }
          : { freshMs: 45000, maxStaleMs: 600000 },
        opts
      );
    },
    // Remove one history entry by its feedback token (only offered
    // when the history page parsed one for that video).
    removeFromHistory: function (feedbackToken) {
      return invoke("yt_history_remove", { feedbackToken: feedbackToken }).then(function (r) {
        invalidatePrefixes(["library", "history"]);
        return r;
      });
    },
    playlist: function (playlistId, continuation, opts) {
      return cachedRead(
        "playlist:" + playlistId + "|" + (continuation || ""),
        function () {
          return invoke("yt_playlist", { playlistId: playlistId, continuation: continuation || null });
        },
        continuation
          ? { freshMs: 300000, maxStaleMs: 300000 }
          : { freshMs: 60000, maxStaleMs: 600000 },
        opts
      );
    },
    // The account's playlists for the save picker. yt-watch calls
    // playlists(videoId); the backend list takes no argument and
    // membership is derived by the picker normaliser.
    playlists: function () {
      return invoke("yt_playlists", {});
    },
    // (name, videoId) from yt-watch, or {title|name, privacy, videoId}.
    // The backend seeds the new playlist with videoId when given.
    createPlaylist: function (arg, videoIdArg) {
      var o = arg && typeof arg === "object" ? arg : { title: arg, videoId: videoIdArg };
      return invoke("yt_playlist_create", {
        title: String(o.title || o.name || ""),
        privacy: o.privacy || null,
        videoId: o.videoId || null
      }).then(function (pl) {
        invalidatePrefixes(["library", "playlist:"]);
        // Seeded with the video backend-side: tell the picker so it
        // does not add the same video a second time.
        if (pl && typeof pl === "object" && o.videoId) pl.containsVideo = true;
        return pl;
      });
    },
    playlistCreate: function (arg, videoIdArg) {
      return window.youtube.createPlaylist(arg, videoIdArg);
    },
    playlistAdd: function (videoId, playlistId) {
      return invoke("yt_playlist_add", { videoId: videoId, playlistId: playlistId })
        .then(function (r) { invalidatePrefixes(["library", "playlist:"]); return r; });
    },
    addToPlaylist: function (videoId, playlistId) {
      return window.youtube.playlistAdd(videoId, playlistId);
    },
    playlistRemove: function (videoId, playlistId, setVideoId) {
      return invoke("yt_playlist_remove", {
        videoId: videoId,
        playlistId: playlistId,
        setVideoId: setVideoId || null
      }).then(function (r) { invalidatePrefixes(["library", "playlist:"]); return r; });
    },
    removeFromPlaylist: function (videoId, playlistId, setVideoId) {
      return window.youtube.playlistRemove(videoId, playlistId, setVideoId);
    },
    playlistDelete: function (playlistId) {
      return invoke("yt_playlist_delete", { playlistId: playlistId })
        .then(function (r) { invalidatePrefixes(["library", "playlist:"]); return r; });
    },
    deletePlaylist: function (playlistId) {
      return window.youtube.playlistDelete(playlistId);
    },
    // {exportedAt, channels:[{channelId,title,handle,url}]}
    subscriptionsExport: function () {
      return invoke("yt_subscriptions_export", {});
    },
    // Accepts ids, channel objects, or an export document.
    subscriptionsImport: function (input) {
      var list = Array.isArray(input) ? input
        : (input && (input.channels || input.subscriptions)) || [];
      var channelIds = list
        .map(function (c) {
          return typeof c === "string" ? c : (c && (c.channelId || c.id)) || "";
        })
        .filter(Boolean);
      return invoke("yt_subscriptions_import", { channelIds: channelIds })
        .then(function (r) { invalidatePrefixes(["subscriptions", "library", "home"]); return r; });
    },
    channel: function (channelId, tab, continuation, opts) {
      return cachedRead(
        "channel:" + channelId + "|" + (tab || "") + "|" + (continuation || ""),
        function () {
          return invoke("yt_channel", { channelId: channelId, tab: tab || null, continuation: continuation || null });
        },
        continuation
          ? { freshMs: 300000, maxStaleMs: 300000 }
          : { freshMs: 60000, maxStaleMs: 600000 },
        opts
      );
    },
    // action: { kind, videoId?, channelId?, playlistId?, setVideoId? }
    action: function (action) {
      return invoke("yt_action", { action: action }).then(function (result) {
        // Like/subscribe/save change library, subscriptions, history,
        // playlists, channel state and feed personalisation.
        invalidatePrefixes(["library", "subscriptions", "history", "playlist:", "channel:", "home"]);
        if (action && action.videoId) {
          cacheOrNull().then(function (cache) {
            if (cache) cache.watchCache.invalidate("watch:" + action.videoId + "|");
          });
        }
        return result;
      });
    },
    loginStart: function () {
      return invoke("yt_login_start", {}).then(function (status) {
        return invalidateEverything().then(function () { return status; });
      });
    },
    loginCancel: function () {
      return invoke("yt_login_cancel", {});
    },
    logout: function () {
      return invoke("yt_logout", {}).then(
        function (result) {
          return invalidateEverything().then(function () { return result; });
        },
        function (err) {
          return invalidateEverything().then(function () { throw err; });
        }
      );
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
    // DeArrow branding via backend when present; yt-state falls
    // back to the public API. Resolves { title, thumbnail } | null.
    dearrow: function (videoId) {
      return invoke("yt_dearrow", { videoId: videoId });
    },
    // AniFam-shaped update check (see yt-shell updater). Rejects
    // when the command is not in this build; the UI then falls
    // back to the GitHub releases API.
    checkUpdate: function () {
      return invoke("check_update", {});
    },
    // Renderer startup mark (first_paint) + persisted log tail /
    // previous_crash for the diagnostics export.
    startupMark: function (name) {
      return invoke("startup_mark", { name: String(name || "") });
    },
    diagnosticsLog: function () {
      return invoke("diagnostics_log", {});
    },
    // Proxy setting (yt.proxy.v1 shape: {enabled,type,host,port}).
    // Saved to localStorage by Settings; this forwards it to the
    // backend when yt_set_proxy exists.
    setProxy: function (proxy) {
      return invoke("yt_set_proxy", { proxy: proxy });
    },
    proxySetting: function () {
      try {
        var raw = diskStore() && diskStore().getItem("yt.proxy.v1");
        return Promise.resolve(raw ? JSON.parse(raw) : null);
      } catch (e) {
        return Promise.resolve(null);
      }
    },
    probeReport: function () {
      return invoke("yt_probe_report", {});
    },
    downloadStart: function (videoId, maxHeight) {
      return invoke("yt_download_start", { videoId: videoId, maxHeight: maxHeight || null })
        .then(function (result) {
          invalidatePrefixes(["downloads"]);
          return result;
        });
    },
    // Live progress state: deliberately not cached.
    downloadList: function () {
      return invoke("yt_download_list", {});
    },
    downloadRemove: function (id) {
      return invoke("yt_download_remove", { id: id }).then(function (result) {
        invalidatePrefixes(["downloads"]);
        return result;
      });
    },
    downloadCancel: function (id) {
      return invoke("yt_download_cancel", { id: id }).then(function (result) {
        invalidatePrefixes(["downloads"]);
        return result;
      });
    },
    downloadReveal: function () {
      return invoke("yt_download_reveal", {});
    },
    dataDir: function () {
      return invoke("yt_data_dir", {});
    },
    // Drops cached page reads (all, or one key prefix). The router
    // calls this on explicit reload / back-online so those really
    // refetch; watch prefetch entries are left alone.
    invalidateCache: function (prefix) {
      return cacheOrNull().then(function (cache) {
        if (cache) cache.pageCache.invalidate(prefix || undefined);
      });
    },
    onDownloadProgress: function (fn) { return onEvent("yt-download-progress", fn); },
    onDownloadDone: function (fn) { return onEvent("yt-download-done", fn); },
    onDownloadError: function (fn) { return onEvent("yt-download-error", fn); }
  };
})();
