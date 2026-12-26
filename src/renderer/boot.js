// Pre-paint boot (classic script, render-blocking in <head>):
// theme, sidebar state, font and route land on <html> before the
// first frame, so the shell paints once in its final colours
// instead of black -> light / expanded -> collapsed / font swap.
// theme.js / fonts.js (modules, deferred) set the same values
// again when they load — identical, so no second paint. Keep the
// keys and font map in step with those modules.
(function () {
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
  } catch (e) { /* storage unavailable: module defaults still apply */ }
  // The boot splash in #view is home-shaped; other routes keep the
  // plain loader so a deep link never flashes a fake home page.
  var hash = location.hash || "#/";
  root.dataset.bootRoute = (hash === "#/" || hash === "" || hash === "#") ? "home" : "other";
})();
