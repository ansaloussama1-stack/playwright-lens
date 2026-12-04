# Lens

**A design verifier built on Playwright.** Playwright tells you a page loaded and a click worked. Lens tells you whether the page is fit to ship: readable, reachable by keyboard, not overflowing at 2560px, not lying about numbers.

It is an add-on, not a replacement. Lens drives Playwright's Chromium and adds a rule set plus a verdict: exit code `0` is READY, `1` is NOT READY. That makes it usable as a deploy gate.

![Lens marked screenshot: numbered boxes on a deliberately broken page](docs/marked-1440.png)

*Output from the bundled `broken` fixture. Each numbered box maps to an entry in the HTML report.*

## What it checks

| Area | Checks |
|---|---|
| Layout | Horizontal overflow with the offending element named, at 390 / 768 / 1440 / 1920 / 2560 px; fixed-size text that does not scale up on large screens |
| Text | Tiny text (threshold rises with width), colour contrast |
| Interaction | Tap-target size, accessible names, form labels, keyboard focus order, focus visibility (pixel-diff, not just `:focus` CSS) |
| Motion | `prefers-reduced-motion` honoured, layout-shift, long tasks, layout-triggering animation |
| Assets | Broken and blurry images, missing alt text, failed network requests, console errors, web fonts that never load |
| Semantics | `lang`, single `h1`, duplicate ids |
| Honesty | Lorem ipsum, unsourced "trusted by / award-winning" claims, ratings, big-number claims, emoji used as icons (warnings: a human decides) |
| Flows | Your own click-through scenarios from a `flows.json`, each reported pass or fail with a screenshot |
| Before / after | Same metrics for a live URL and your version, side by side |

## Use

```bash
npm install
npx playwright install chromium
node bin/lens.mjs ./my-site                       # folder with an index.html, served locally
node bin/lens.mjs ./my-site --url https://my.site # audit a deployed URL instead
node bin/lens.mjs ./my-site --before https://old.site --open
```

Options: `--widths 390,1440`, `--path /contact/`, `--no-flows`, `--noindex` (fail if the page lacks a robots noindex meta), `--require-text "..."` (fail if a visible string is missing, useful for disclaimers), `--open`.

Output goes to `<dir>/lens/report.html` and `report.json`, with clean shots in `<dir>/shots/`.

### Flows

Put a `flows.json` next to the page:

```json
{ "flows": [
  { "name": "Button responds", "steps": [ { "click": "#go" }, { "expectText": ["#out", "Clicked"] } ] }
] }
```

## Prove it works

```bash
npm test
```

The self-test runs Lens on a deliberately `broken` page, which must trip every rule listed in `test/selftest.mjs`, and on a `clean` page, which must come out READY. If either fails, Lens itself is wrong.

## Honest limits

- Chromium only. No Firefox or WebKit.
- Contrast and focus checks are heuristics. They catch real problems but do not replace an accessibility audit or a screen-reader pass.
- Honesty rules are keyword-based warnings, never failures.
- Verified against its own fixtures. It has not been benchmarked against other tools.

MIT licensed.
