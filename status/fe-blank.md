# fe-blank — blank-screen fix

## Goal
Reproduce the user-reported black page, fix it in the frontend fork with a
WebGL-safe fallback, verify visually (WebGL on/off, desktop+mobile), and
ship `qa/visual/run.mjs` + `docs/frontend/VISUAL-QA.md` from our repo.

## Done
- Reproduced: WebGL-disabled Chromium → `Error creating WebGL context`
  (Three.js/R3F) → `#root` empty → solid-black screenshot (title still
  loaded). Swiftshader and `?lite=1` fine. See `docs/frontend/VISUAL-QA.md`.
- Fork fix (branch `larp-integration`, local only, never pushed):
  - `d938e6e` WebGL probe before `<Canvas>`, ErrorBoundaries (scene + app),
    automatic lite fallback, `webglcontextlost` → lite, `?debug=1` error
    overlay, loading state in `index.html`, pointer-lock guards,
    `powerPreference:'default'`.
  - `c75c9c3` lite neon sign moved clear of hero title.
- `qa/visual/run.mjs`: baseURL/outDir args only; DOM-text + PNG pixel-variance
  (zlib decode) assertions; WebGL on/off/debug, desktop+mobile,
  contextlost dispatch. Final run after `c75c9c3`: **26/26 PASS**
  (screenshots `/tmp/opencode/fe-blank/shots-after2/`; all eyeballed).
  Caveat: headless tour stops at preparation — `Start Encounter` needs a
  real mic, so encounter/verdict were not reached headlessly.

## In progress
- None. PR: https://github.com/Parswanadh/larp-detector/pull/45 (this repo,
  commit `ee5a732` + this status line).

## Decisions (and why)
- Probe-then-mount + boundary + lite fallback: a missing WebGL context must
  never be able to unmount the UI; `?lite=1` already proved the game works
  without a GPU, so reuse it as the automatic fallback.
- `failIfMajorPerformanceCaveat:false` + `powerPreference:'default'`: don't
  demand a discrete GPU on blocklisted/integrated chips.
- Fonts (`display=swap`) left as-is: already non-blocking.

## Requests to others
- Integrator: rebuild the fork from `larp-integration` ≥ `c75c9c3` for the
  tunnel (push to the fork remote was disabled by design; coordinate how
  `c75c9c3` reaches the hosted build).
- User (via integrator): confirm `chrome://gpu` WebGL status / hardware
  acceleration toggle on their machine (checklist in VISUAL-QA.md).

## Next
- Push `feat/fe-blank`, open PR to `main`. Do not merge.
