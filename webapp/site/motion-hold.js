/* Loaded in the head, before first paint. Holds the hero back only when motion.js is about
   to bring it in, and lets go by itself after 2.5 s if that never happens. Does nothing
   under reduced motion. The matching CSS is the .motion-pending rule in index.html. */
(function () {
  var r = document.documentElement;
  if (!window.matchMedia || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  r.classList.add("motion-pending");
  setTimeout(function () { r.classList.remove("motion-pending"); }, 2500);
})();
