/* DocTurn public website motion. Loaded after vendor/gsap.min.js, vendor/ScrollTrigger.min.js and
   vendor/three.min.js. Kept in its own file because the page refuses any script written into it. */

/* The one picture on the page, as data: a hospital floor seen from above and to one side.
   Small dots are places, rings are physicians, one line is a request finding the right one.
   Shared by the live scene (three.js) and by the still drawing that stands in for it. */
var DT_ROUTE = (function () {
  "use strict";
  var FOV = 10, ELEVATION = 42, TARGET = [0, 0.1, 0];

  function layout(narrow) {
    var cols = narrow ? 9 : 15, rows = 5, sx = 1.1, sz = 1.0, k = narrow ? 1.4 : 1;
    var X = function (c) { return (c - (cols - 1) / 2) * sx; };
    var Z = function (r) { return (r - (rows - 1) / 2) * sz; };
    // The request comes in from beyond the left edge, turns twice, and stops at one physician.
    var path = (narrow ? [[-8, 3], [3, 3], [3, 1], [6, 1]] : [[-8, 3], [5, 3], [5, 1], [10, 1]])
      .map(function (p) { return [X(p[0]), Z(p[1])]; });
    var docCells = narrow ? [[1, 1], [5, 4], [7, 3], [8, 0], [0, 4]] : [[2, 1], [7, 4], [8, 0], [12, 3], [13, 0], [1, 4], [12, 1]];
    var targetCell = narrow ? [6, 1] : [10, 1];
    var taken = {}; docCells.concat([targetCell]).forEach(function (c) { taken[c[0] + "," + c[1]] = 1; });
    var dots = [];
    for (var c = 0; c < cols; c++) for (var r = 0; r < rows; r++) {
      if (taken[c + "," + r]) continue;
      if (((c * 73856093) ^ (r * 19349663) ^ 5) % 8 === 0) continue;          // a few gaps, so it is a floor and not a pattern
      dots.push([X(c), Z(r)]);
    }
    return {
      narrow: !!narrow, halfW: (cols - 1) / 2 * sx, k: k, dots: dots, path: path,
      docs: docCells.map(function (c) { return [X(c[0]), Z(c[1])]; }),
      target: [X(targetCell[0]), Z(targetCell[1])],
      size: { dot: 0.055 * k, ringOut: 0.2 * k, ringIn: 0.135 * k, line: 0.07 * k, pillar: 0.2 * k, pillarH: 0.55 * k, traveller: 0.13 * k }
    };
  }

  // Camera that always fits the floor's width, whatever the shape of the strip. az: degrees left or right.
  function camera(aspect, halfW, az) {
    var t = Math.tan(FOV * Math.PI / 360), el = ELEVATION * Math.PI / 180, a = (az || 0) * Math.PI / 180;
    var dist = (halfW + 0.55) / (t * aspect) + 1.6;
    return {
      fov: FOV, elevation: ELEVATION, target: TARGET,
      pos: [TARGET[0] + dist * Math.sin(a) * Math.cos(el), TARGET[1] + dist * Math.sin(el), TARGET[2] + dist * Math.cos(a) * Math.cos(el)]
    };
  }

  return { layout: layout, camera: camera };
})();

/* DocTurn website motion. Three things move, and nothing else:
   1. the hero enters once on load;
   2. in the consult section a request travels to one physician, who lights up (three.js);
   3. as it arrives, the three gains under it draw in (ScrollTrigger, once).
   With reduced motion, without GSAP, or without WebGL the page is complete and still. */
(function () {
  "use strict";
  var root = document.documentElement;
  var release = function () { root.classList.remove("motion-pending"); };
  var gsap = window.gsap, ScrollTrigger = window.ScrollTrigger, THREE;
  // three.js is the heavy file and loads after this one, so the hero never waits for it.
  var domReady = false;
  document.addEventListener("DOMContentLoaded", function () { domReady = true; });
  if (!gsap || !ScrollTrigger) { release(); return; }
  gsap.registerPlugin(ScrollTrigger);

  var mm = gsap.matchMedia();
  mm.add("(prefers-reduced-motion: reduce)", release);
  mm.add("(prefers-reduced-motion: no-preference)", function () {
    /* 1. hero, once */
    var hero = gsap.timeline({ defaults: { ease: "power3.out" } });
    hero.fromTo(".hero h1", { opacity: 0, y: 26 }, { opacity: 1, y: 0, duration: 0.8 }, 0)
      .fromTo(".hero .lede", { opacity: 0, y: 16 }, { opacity: 1, y: 0, duration: 0.6 }, 0.22)
      .fromTo(".hero .actions", { opacity: 0, y: 12 }, { opacity: 1, y: 0, duration: 0.5 }, 0.4)
      .fromTo(".hero .device", { opacity: 0, y: 64 }, { opacity: 1, y: 0, duration: 1 }, 0.12)
      // the three alerts land oldest first, the STAT one last
      .fromTo(".hero .alert", { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.42, stagger: { each: 0.17, from: "end" } }, 0.8);
    release();

    /* 2 and 3. the route, and the gains that follow it: set up once three.js has had its chance to load */
    var undo = null, gone = false;
    var begin = function () { if (!gone) undo = route(); };
    if (window.THREE || domReady) begin(); else document.addEventListener("DOMContentLoaded", begin, { once: true });
    return function () { gone = true; document.removeEventListener("DOMContentLoaded", begin); if (undo) undo(); };
  });

  function route() {
    var box = document.querySelector("[data-route]");
    var gains = document.querySelector(".gains");
    if (!box || !gains) return null;
    var items = gains.querySelectorAll("li");
    var state = { p: 0, ack: 0, pulse: 0, az: 0 };
    var scene = makeScene(box, state);     // null when WebGL is not there: the still drawing stays

    var tl = gsap.timeline({
      scrollTrigger: { trigger: box, start: "top 72%", once: true },
      onUpdate: function () { if (scene) scene.draw(); }
    });
    if (scene) {
      tl.to(state, { p: 1, duration: 1.9, ease: "power1.inOut" }, 0)
        .to(state, { ack: 1, duration: 0.55, ease: "power3.out" }, 1.85)
        .to(state, { pulse: 1, duration: 0.9, ease: "power2.out" }, 1.85);
    }
    var at = scene ? 1.2 : 0;
    tl.fromTo(gains, { "--draw": 0 }, { "--draw": 1, duration: 0.8, ease: "power2.out" }, at)
      .fromTo(items, { opacity: 0, y: 14 }, { opacity: 1, y: 0, duration: 0.5, ease: "power2.out", stagger: 0.12 }, at + 0.5);

    // the view of the floor shifts a few degrees as the section passes: the only scroll-linked thing
    var drift = scene && ScrollTrigger.create({
      trigger: box, start: "top bottom", end: "bottom top",
      onUpdate: function (self) { state.az = (self.progress - 0.5) * 8; scene.draw(); },
      onRefresh: function (self) { state.az = (self.progress - 0.5) * 8; scene.draw(); }
    });

    // run only while it can be seen
    var seen = true;
    var gate = function () {
      var on = seen && !document.hidden;
      if (scene) scene.setActive(on);
      if (tl.progress() > 0 && tl.progress() < 1) tl.paused(!on);
    };
    var io = new IntersectionObserver(function (e) { seen = e[e.length - 1].isIntersecting; gate(); }, { rootMargin: "80px" });
    io.observe(box);
    document.addEventListener("visibilitychange", gate);

    return function () {                   // reduced motion switched on, or page going away
      io.disconnect(); document.removeEventListener("visibilitychange", gate);
      if (drift) drift.kill();
      if (scene) scene.dispose();
      tl.kill();
      gsap.set(gains, { clearProps: "all" }); gsap.set(items, { clearProps: "all" });
    };
  }
  window.addEventListener("pagehide", function (e) { if (!e.persisted) mm.revert(); });

  /* The scene. Flat colour, no lights, drawn only when something changed. */
  function makeScene(box, state) {
    var canvas = box.querySelector("canvas");
    THREE = window.THREE;
    if (!THREE || !canvas || !window.DT_ROUTE) return null;
    var renderer, probe = document.createElement("canvas");
    if (!(probe.getContext("webgl") || probe.getContext("experimental-webgl"))) return null;
    try { renderer = new THREE.WebGLRenderer({ canvas: canvas, alpha: true, antialias: true }); }
    catch (e) { return null; }
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setClearColor(0x000000, 0);

    var scene3 = new THREE.Scene(), cam = new THREE.PerspectiveCamera(10, 4, 1, 200);
    var narrowQ = window.matchMedia("(max-width: 560px)");
    var L, group, parts, active = true, dirty = true, dead = false, w = 0, h = 0;

    var flat = function (geo) { geo.rotateX(-Math.PI / 2); return geo; };
    var mat = function (order) { var m = new THREE.MeshBasicMaterial({ transparent: true, depthTest: false, depthWrite: false }); m.userData.order = order; return m; };
    var mats = { dot: mat(0), ring: mat(1), line: mat(2), fill: mat(3), pulse: mat(4), side: mat(5), cap: mat(5), go: mat(6) };
    var add = function (geo, m, x, z) { var o = new THREE.Mesh(geo, m); o.position.set(x || 0, 0, z || 0); o.renderOrder = (Array.isArray(m) ? m[0] : m).userData.order; group.add(o); return o; };

    function build() {
      if (group) { scene3.remove(group); group.traverse(function (o) { if (o.geometry) o.geometry.dispose(); }); }
      L = window.DT_ROUTE.layout(narrowQ.matches);
      group = new THREE.Group(); scene3.add(group);
      var s = L.size;
      var dotG = flat(new THREE.CircleGeometry(s.dot, 16)), ringG = flat(new THREE.RingGeometry(s.ringIn, s.ringOut, 40));
      L.dots.forEach(function (d) { add(dotG, mats.dot, d[0], d[1]); });
      L.docs.concat([L.target]).forEach(function (d) { add(ringG, mats.ring, d[0], d[1]); });
      var unit = flat(new THREE.PlaneGeometry(1, 1)), len = 0;
      parts = { segs: [] };
      for (var i = 1; i < L.path.length; i++) {
        var a = L.path[i - 1], b = L.path[i], n = Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]);
        parts.segs.push({ a: a, b: b, len: n, from: len, mesh: add(unit, mats.line) }); len += n;
      }
      parts.len = len;
      parts.fill = add(flat(new THREE.CircleGeometry(s.ringOut, 40)), mats.fill, L.target[0], L.target[1]);
      parts.pulse = add(flat(new THREE.RingGeometry(0.9, 1, 64)), mats.pulse, L.target[0], L.target[1]);
      var cyl = new THREE.CylinderGeometry(s.pillar, s.pillar, 1, 40); cyl.translate(0, 0.5, 0);
      parts.pillar = add(cyl, [mats.side, mats.cap, mats.cap], L.target[0], L.target[1]);
      parts.go = add(new THREE.SphereGeometry(s.traveller, 24, 16), mats.go);
    }

    function colours() {
      var cs = getComputedStyle(box), v = function (n) { return new THREE.Color(cs.getPropertyValue(n).trim()); };
      mats.dot.color = v("--ink"); mats.dot.opacity = 0.3;
      mats.ring.color = v("--label"); mats.ring.opacity = 0.75;
      mats.line.color = v("--label");
      mats.fill.color = v("--signal"); mats.pulse.color = v("--signal"); mats.side.color = v("--signal");
      mats.cap.color = v("--signal").lerp(new THREE.Color("#ffffff"), 0.38);
      mats.go.color = v("--accent");
      dirty = true;
    }

    function pose() {
      var s = L.size, drawn = state.p * parts.len, at = L.path[0];
      parts.segs.forEach(function (g) {
        var d = Math.max(0, Math.min(g.len, drawn - g.from)), alongX = g.a[1] === g.b[1];
        var dir = alongX ? Math.sign(g.b[0] - g.a[0]) : Math.sign(g.b[1] - g.a[1]);
        g.mesh.visible = d > 0.001;
        g.mesh.scale.set(alongX ? d : s.line, 1, alongX ? s.line : d);
        g.mesh.position.set(g.a[0] + (alongX ? dir * d / 2 : 0), 0, g.a[1] + (alongX ? 0 : dir * d / 2));
        if (d > 0) at = [g.a[0] + (alongX ? dir * d : 0), g.a[1] + (alongX ? 0 : dir * d)];
      });
      var k = 1 - state.ack;                                   // the request is taken in as the physician answers
      parts.go.visible = state.p > 0.001 && k > 0.01;
      parts.go.position.set(at[0], s.traveller, at[1]); parts.go.scale.setScalar(Math.max(k, 0.001));
      parts.fill.visible = parts.pillar.visible = state.ack > 0.001;
      parts.fill.scale.setScalar(Math.max(state.ack, 0.001));
      parts.pillar.scale.set(1, Math.max(state.ack * s.pillarH, 0.001), 1);
      parts.pulse.visible = state.pulse > 0.001 && state.pulse < 0.999;
      parts.pulse.scale.setScalar(s.ringOut * (1 + state.pulse * 3.2));
      mats.pulse.opacity = (1 - state.pulse) * 0.7;
      var c = window.DT_ROUTE.camera(cam.aspect, L.halfW, state.az);
      cam.position.set(c.pos[0], c.pos[1], c.pos[2]); cam.lookAt(c.target[0], c.target[1], c.target[2]);
    }

    function frame() {
      if (dead || !dirty || !active || !w) return;
      dirty = false; pose(); renderer.render(scene3, cam);
    }
    function size() {
      var r = box.getBoundingClientRect();
      if (!r.width || !r.height) return;
      if (!L || L.narrow !== narrowQ.matches) build();
      w = r.width; h = r.height;
      renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); dirty = true;
    }

    var ro = new ResizeObserver(size); ro.observe(box);
    var themeQ = window.matchMedia("(prefers-color-scheme: dark)");
    var mo = new MutationObserver(colours); mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    themeQ.addEventListener("change", colours);
    var lost = function (e) { e.preventDefault(); box.classList.remove("live"); };
    var back = function () { box.classList.add("live"); dirty = true; };
    canvas.addEventListener("webglcontextlost", lost); canvas.addEventListener("webglcontextrestored", back);

    build(); colours(); size();
    gsap.ticker.add(frame);
    dirty = true; frame();
    box.classList.add("live");                                  // the scene takes over from the still drawing

    return {
      draw: function () { dirty = true; },
      setActive: function (on) { active = on; },
      dispose: function () {
        dead = true; gsap.ticker.remove(frame); ro.disconnect(); mo.disconnect(); themeQ.removeEventListener("change", colours);
        canvas.removeEventListener("webglcontextlost", lost); canvas.removeEventListener("webglcontextrestored", back);
        box.classList.remove("live");
        group.traverse(function (o) { if (o.geometry) o.geometry.dispose(); });
        Object.keys(mats).forEach(function (n) { mats[n].dispose(); });
        renderer.dispose();
      }
    };
  }
})();
