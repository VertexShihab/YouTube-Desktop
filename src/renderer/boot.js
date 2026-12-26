// Pre-paint boot (classic script, render-blocking in <head>):
// theme, sidebar state, font, stored poster tint and route land
// on <html> before the first frame, so the shell paints once in
// its final colours instead of black -> light / expanded ->
// collapsed / font swap / red -> poster tint. theme.js /
// fonts.js / accent.js (modules, deferred) set the same values
// again when they load — identical, so no second paint. Keep the
// keys and font map in step with those modules.
(function () {
  // Native-app surface, not a web page (user reports 2026-12-26/27:
  // WebView2 menu — Loop/Save video as on a Short, Back/Refresh/
  // Save as/Print on the home hero). Registered here, in the
  // render-blocking classic script, so it covers every surface
  // from first paint and cannot be lost to a module import error
  // in yt-app.js (where it lived before, late in bootstrap).
  // Bubble phase + preventDefault only: handlers that own a
  // right-click still run first (watch clean-mode, home card
  // menu). Text fields keep theirs for paste.
  document.addEventListener("contextmenu", function (e) {
    var t = e.target;
    var textField = t && t.closest && (t.isContentEditable || t.closest(
      'textarea, [contenteditable="true"], input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]):not([type="file"]):not([type="button"]):not([type="submit"]):not([type="reset"])'
    ));
    if (!textField) e.preventDefault();
  });
  var root = document.documentElement;
  try {
    var pref = localStorage.getItem("youtube.theme");
    if (pref !== "dark" && pref !== "light" && pref !== "auto") pref = "auto";
    var light = pref === "light" ||
      (pref === "auto" && window.matchMedia("(prefers-color-scheme: light)").matches);
    root.dataset.theme = light ? "light" : "dark";
    if (localStorage.getItem("youtube.sidebar-state") === "collapsed") {
      root.classList.add("sidebar-collapsed");
    }
    if (localStorage.getItem("youtube.reduce-motion") === "on") {
      root.classList.add("reduce-motion");
    }
    var fonts = {
      "dm-sans": '"DM Sans"', "inter": '"Inter"',
      "plus-jakarta-sans": '"Plus Jakarta Sans"', "manrope": '"Manrope"',
      "outfit": '"Outfit"', "poppins": '"Poppins"',
      "sora": '"Sora"', "space-grotesk": '"Space Grotesk"',
    };
    var font = localStorage.getItem("youtube.font");
    if (!fonts[font]) font = "dm-sans";
    root.dataset.font = font;
    root.style.setProperty("--app-font",
      fonts[font] + ', "DM Sans", "Segoe UI", system-ui, sans-serif');
    // Preload the chosen face itself: index.html can only preload
    // the defaults statically, so a Poppins/Manrope/... user used
    // to paint in the fallback face and swap (text reflow) when
    // the woff2 landed. DM Sans/Inter are already preloaded.
    var fontFiles = {
      "plus-jakarta-sans": ["plus-jakarta-sans.woff2"],
      "manrope": ["manrope.woff2"],
      "outfit": ["outfit.woff2"],
      "poppins": ["poppins-400.woff2", "poppins-600.woff2"],
      "sora": ["sora.woff2"],
      "space-grotesk": ["space-grotesk.woff2"],
    };
    (fontFiles[font] || []).forEach(function (file) {
      var link = document.createElement("link");
      link.rel = "preload";
      link.as = "font";
      link.type = "font/woff2";
      link.crossOrigin = "anonymous";
      link.href = "assets/fonts/" + file;
      document.head.appendChild(link);
    });
    // Stored poster tint wash (accent.js setTint): without this
    // the first frame is the stock palette and the whole page
    // recolours when yt-app reapplies the stored tint, then
    // again when the hero palette samples. Stamp the wash now;
    // accent.js re-derives the accent vars from the same stored
    // colour in <head>, and the hero updates the tint once.
    var tint = localStorage.getItem("youtube.accent");
    if (tint && /^#[0-9a-f]{6}$/i.test(tint)) {
      var n = parseInt(tint.slice(1), 16);
      root.style.setProperty("--tint", tint);
      root.style.setProperty("--tint-rgb",
        ((n >> 16) & 255) + " " + ((n >> 8) & 255) + " " + (n & 255));
      root.style.setProperty("--bg-dim", "0.5");
      root.dataset.tinted = "1";
    }
    // Will Continue Watching exist on the first home paint?
    // Known synchronously when a continue disk copy or local
    // resume positions exist; likely when an account disk copy
    // says signed in (history lands behind the paint). The boot
    // splash reserves the row only then, so a signed-out first
    // install does not paint a shelf that vanishes, and a
    // returning user does not get the feed pushed down ~330px
    // when history arrives. yt-home mirrors this decision for
    // its placeholder shelf (shouldReserveContinue).
    var reserveContinue = false;
    try {
      var contDisk = JSON.parse(localStorage.getItem("youtube.continue-disk.v1") || "null");
      if (contDisk && Array.isArray(contDisk.entries) && contDisk.entries.length) reserveContinue = true;
    } catch (e) { /* corrupt copy: yt-home reads it as empty too */ }
    if (!reserveContinue) {
      try {
        var positions = JSON.parse(localStorage.getItem("youtube.watch-positions") || "{}");
        if (positions && Object.keys(positions).length) reserveContinue = true;
      } catch (e) { /* ignore */ }
    }
    if (!reserveContinue && localStorage.getItem("youtube.account-disk.v1")) {
      reserveContinue = true;
    }
    root.dataset.bootContinue = reserveContinue ? "1" : "0";
  } catch (e) { /* storage unavailable: module defaults still apply */ }
  // The boot splash in #view is home-shaped; other routes keep the
  // plain loader so a deep link never flashes a fake home page.
  var hash = location.hash || "#/";
  root.dataset.bootRoute = (hash === "#/" || hash === "" || hash === "#") ? "home" : "other";
})();
