---
name: site-taste
description: DocTurn's design-taste rules for anything a visitor or buyer sees - the public website (webapp/site), previews of it, slide decks, one-pagers and marketing pages. Use whenever you build, redesign, restyle, polish or review one of those, or when the owner says a page looks generic, templated or "AI-made". Not for the clinical app screens.
---

# Site taste

The owner asked (2026-12-17) that design work from now on follows the
"taste skill" (tasteskill by Leonxlnx, MIT), with GSAP and three.js available
for motion and 3D. This file is that skill's method, adapted to this project.
The upstream kit itself (40 MB of stock photographs, a stop hook and large
bundled scripts) is deliberately not installed: it uses stand-in stock photos
and product UI on the page, and both break the owner's rules below.

Motion and 3D have their own rules: read `site-motion-3d` before adding any.

## The owner's rules win

Where anything here disagrees with these, these win.

- Review before live: build a private preview first; change `webapp/site/`
  only when told to apply it.
- Everything is real: no invented numbers, customers, logos, quotes or
  certifications; no stock photograph passed off as DocTurn's people or place.
- Do not give the product away: no app screenshots, no walk-throughs, one line
  per capability at most. (Upstream says "show the software's own UI"; here,
  do not.)
- Dark is fine. No "night" framing: the product is for day and night.
- More colour is welcome. Not black for slide decks.
- No contract wording (BAA, order form terms) on the public page.
- Light on text: a few catchy lines, not paragraphs.

## What to carry over from the taste skill

1. **Say plainly what is sold.** The first screen names the category and who
   it is for, with one hard, true fact. The headline could not fit another
   product.
2. **Write the copy first.** A noun in every heading. Buttons are a verb and
   an object ("Send request"). One fact, one wording, never said twice. No
   slogan fragments, no "seamless", "all in one", "built for", no promises in
   threes. Read it aloud.
3. **One system.** One pair of button styles, one card style, one radius
   scale, one heading scale, one link look. At most two boxes deep.
4. **One idea per section.** Each section fills about one screen, its heading
   first, and no neighbour's heading peeking in. A section with nothing to say
   is cut.
5. **Equal edges.** Every block sits on the same left and right lines. Nothing
   pushed to one side, no sideways scroll at 320, 390, 768, 1024 or 1440.
6. **Every visual draws** at every width, and nothing needs a caption to
   explain it.
7. **Deal, do not default.** Do not reach for the same layout, palette and
   type pairing each time. Write down two or three honest options, pick one
   for a reason tied to hospital work, and say the reason.
8. **Quiet interaction.** Buttons answer hover and press; a linked card lifts
   about 2px; underlines draw. No tilt, no carousel, no timed tabs.
9. **Motion is rationed.** The hero enters once on load. One, at most two,
   deliberate "moments" on the page, each inside its own section. Never a
   fade-in on every section, never cards rising on scroll, no parallax on
   text, no scroll-jacking.
10. **Never** violet or lavender as the page's own colour, glow blobs behind
    headlines, frosted-glass cards, or a gradient band as the close.

## Finish checklist

Before showing a preview, and again before applying it:

- First screen: what, for whom, one true fact, the main action visible.
- Every claim true of the product today (check `SECURITY.md` and `docs/`).
- 320, 390, 768, 1024, 1440: no overflow, nothing overlapping, tap targets
  44px, one column on a phone.
- Reduced motion: everything visible and still.
- Keyboard: skip link first, visible focus, headings in order, alt text.
- Contrast at least 4.5:1 for text.
- No inline script or inline event handler; nothing loaded from another site.
- Screenshots looked at with your own eyes at phone and desktop width.
- When applied: `scripts/website-check.mjs`, `scripts/csp-check.mjs`,
  `scripts/a11y-check.mjs`, and
  `npx vitest run tests/website.test.ts tests/web-guidance.test.ts`.

Report in plain words: what changed, what was cut, what could not be checked.
