---
name: site-motion-3d
description: House rules for using GSAP (animation) and three.js (3D / WebGL) in DocTurn - on the public website (webapp/site), its previews, and slide decks. Use whenever you add or change animation, scroll effects, a 3D scene, a shader or a canvas visual, or when the owner asks for the site to feel more alive, premium or animated. Read together with site-taste and the gsap-* skills.
---

# Motion and 3D

The owner asked (2026-12-17) for GSAP and three.js to be part of the toolkit
from now on. They are tools for the public-facing surfaces. They are not for
the clinical app: no GSAP or three.js in `webapp/*.jsx`, `mobileapp/` or
`mobile-app/`, where a clinician needs speed and stillness.

For GSAP's API, read the official skills in this folder: `gsap-core`,
`gsap-timeline`, `gsap-scrolltrigger`, `gsap-plugins`, `gsap-utils`,
`gsap-performance`.

## Loading: local files only

The website is served under a policy that refuses inline scripts and anything
from another site. So:

- Never a CDN `<script>`. The libraries live in `webapp/site/vendor/`
  (`gsap.min.js`, `ScrollTrigger.min.js`, `three.min.js`), unmodified copies
  from npm, with versions, checksums and licences in `vendor/README.txt`.
  Update them by replacing the files and that note.
- Load with `<script src="/site/vendor/…" defer>`. The page's own code is
  `webapp/site/motion.js`; three.js loads after it so the hero never waits
  for the heavy file. No inline `<script>`, no inline `onclick`, no `eval`.
- Only copy what the page uses. No three.js on a page with no 3D.
- A private preview (published as a standalone page) may inline the library
  or load it from cdnjs; the applied site may not.
- After applying, `scripts/csp-check.mjs` and `scripts/website-check.mjs`
  must pass.

## What motion is for

Follow `site-taste`: the hero enters once; one, at most two, deliberate
moments per page; quiet hover and press. Motion must tell the reader
something, for example a request travelling to the right doctor and being
acknowledged. It must not reveal how the product works step by step, and it
must not show app screens.

- Animate `transform` and `opacity` only. No animating layout properties.
- Scroll-linked motion lives inside its own section. No scroll-jacking, no
  smooth-scroll takeover, no pinned section longer than three screens.
- Nothing loops for more than 5 seconds without a visible pause control.
- Wrap everything in `gsap.matchMedia()`: under
  `(prefers-reduced-motion: reduce)` the page is complete, visible and still.
- Content is never hidden waiting for an animation. If the script fails to
  load, every word is still readable.

## What 3D is for

One scene at most, and only where it carries meaning. Abstract is fine (a
hospital floor as light, routes as lines); a fake device showing the app is
not.

- A still fallback image for no-WebGL, reduced motion, and phones that
  struggle. The fallback is the default; the scene replaces it once ready.
- Start the scene only when it is on screen; pause it when it is not and when
  the tab is hidden. Cap pixel ratio at 2. Dispose geometry, materials and
  the renderer on teardown.
- Budget: the page still becomes usable in about 2 seconds on a mid-range
  phone; added script under about 250 KB compressed; no dropped frames while
  scrolling.
- No patient-like names, numbers or records in any scene, even invented ones
  that could read as real.

## Checks before showing it

- 390 and 1440 wide, reduced motion on and off, WebGL off (fallback shows).
- Keyboard and screen reader unaffected: canvas is `aria-hidden`, with the
  meaning carried by nearby text.
- Screenshots and a short recording looked at with your own eyes.
- Preview first; apply only when the owner says so.
