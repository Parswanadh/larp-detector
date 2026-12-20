# Visual QA — black-screen fix (fe-blank)

## Symptom
User opens the hosted app at the tunnel root in desktop Chrome (Ubuntu):
tab title `BLUFF YOUR WAY IN` loads, page is completely black, no landing
text. Headless Chromium with software WebGL (swiftshader) rendered fine.

## Root cause (reproduced, with evidence)
`NightclubScene` mounts a React-Three-Fiber `<Canvas>` unconditionally at the
top of `App`. When a WebGL context cannot be created (GPU blocklisted /
hardware acceleration off / driver failure / policy), Three.js throws during
render:

```
THREE.WebGLRenderer: A WebGL context could not be created. Reason:  disabled by enterprise policy or commandline switch
THREE.WebGLRenderer: Error creating WebGL context.
Error: Error creating WebGL context.
    at new wT (.../assets/index-*.js:3871:20475)   (THREE.WebGLRenderer)
    at nD (...:3905:22397)                          (R3F Canvas configure)
    ... React commit stack ...
[pageerror] Error: Error creating WebGL context.
```

There was **no React error boundary**, so the exception unmounted the whole
tree: `#root` became empty and only the (black) `<body>` background remained —
exactly the reported black page with a loaded title. `?lite=1` (which skips
the Canvas) rendered fine, confirming the UI itself was healthy.

Reproduction (Playwright/Chromium, unmodified `larp-integration` build served
same-origin on :8810):
| Config | `#root` text | Screenshot |
|---|---|---|
| `--use-gl=swiftshader` (WebGL on) | full landing copy | OK — 3D scene + UI |
| `--disable-gpu --disable-3d-apis --disable-webgl --use-gl=disabled` | **empty** | **solid black** |
| same, but `?lite=1` | full landing copy | OK — 2D backdrop + UI |

## Fix (fork `/home/parshu/projects/frontend-fork`, branch `larp-integration`)
1. `d938e6e` fix(blank): WebGL probe + error boundaries + automatic lite fallback, debug overlay, loading state
   - `client/src/lib/webgl.ts` — `detectWebGL()` probes `webgl2`/`webgl` with
     `failIfMajorPerformanceCaveat:false` **before** `<Canvas>` mounts; plus
     `safeRequestPointerLock` (catches the returned-promise rejection Chrome
     throws when re-locking too soon) and `safeExitPointerLock`.
   - `client/src/components/ErrorBoundary.tsx` — boundary around the 3D scene
     (fallback = lite backdrop, `onError` flips the app to lite) and around
     the whole app in `main.tsx` (`AppCrashFallback`: friendly message,
     "Play in lite mode" (`?lite=1&debug=1`) + Reload; full stack shown only
     with `?debug=1`).
   - Automatic fallback: effective lite = `?lite=1` OR no WebGL OR
     scene-failed/context-lost. `LiteBackdrop.tsx` is a rich 2D/CSS nightclub
     (radial crimson glow, neon sign, carpet) — the game is fully playable
     without WebGL; encounter proximity auto-satisfies in lite.
   - `webglcontextlost` on the R3F canvas → `preventDefault` + switch to lite.
   - `DebugOverlay.tsx` — with `?debug=1`, shows `window.onerror` /
     `unhandledrejection` / React-boundary errors in a red overlay (top of
     screen) so future blank screens are diagnosable from a screenshot.
   - `index.html` — visible "Opening the club…" loading state inside `#root`
     (replaced by React on mount) + inline dark background, so chunk/font
     load is never a black void. Google Fonts already used `display=swap`
     (verified; left unchanged — fonts cannot block render).
   - `Canvas` `powerPreference: 'high-performance'` → `'default'` (avoids
     demanding a discrete GPU that blocklisted machines don't have).
2. `c75c9c3` fix(blank): move lite neon sign clear of hero title (visual polish
   from screenshot review).

No visual identity change: same colors/fonts/copy; lite backdrop reuses the
existing `?lite=1` gradient language.

## Verification (after fix)
`qa/visual/run.mjs` (this repo) — landing → briefing → preparation →
encounter tour under WebGL-on (swiftshader), WebGL-off
(`--disable-gpu --disable-webgl --use-gl=disabled`), WebGL-off+`?debug=1`,
desktop 1280×800 and mobile 380×800, plus a synthetic `webglcontextlost`
dispatch. Every screen must have ≥20 chars of `#root` text **and** a
non-uniform screenshot (pixel variance computed by decoding the PNG with
`zlib` in the script — solid black ≈ 0). Screenshots were also eyeballed.

Final run (after `c75c9c3`, screenshots in `/tmp/opencode/fe-blank/shots-after2/`):
**26/26 PASS** — landing, briefing and preparation verified non-blank with
real UI at desktop+mobile under WebGL-on, WebGL-off, WebGL-off+`?debug=1`,
plus contextlost-after. Caveat: the "encounter" screenshots show the
preparation screen — in headless, `Start Encounter` stays disabled until a
real mic is enabled (fake-device flags did not satisfy the app's mic gate),
so the encounter/verdict screens were not reached headlessly; they render
in the same tree over the lite backdrop (proximity auto-satisfied in lite),
which is the part this fix changes. Pixel variances were 527–2292 (solid
black ≈ 0).

External requests in the bundle: runtime fetches are only
`fonts.googleapis.com` / `fonts.gstatic.com` (with `display=swap`); other
URLs in the JS are library strings, not fetched.

## How to run
```bash
# build the fork (vite directly; `npm run build` runs tsc which fails under
# /home/parshu due to stray ~/node_modules stubs — see FRONTEND-HOSTING.md)
cd /home/parshu/projects/frontend-fork/client
VITE_GAME_API_URL=/ VITE_SERVER_URL= NODE_OPTIONS=--max-old-space-size=1536 npx vite build
# serve same-origin from our worktree, then:
node qa/visual/run.mjs http://127.0.0.1:8810/ /tmp/opencode/fe-blank/shots-after
```
`run.mjs` takes only `<baseURL> <outDir>`; nothing hardcoded except the
Playwright import path (falls back to `playwright`).

## For the user to confirm on their machine (if still black)
1. Open `chrome://gpu` — look at "WebGL" status. If it says
   "Initialization failed" / "disabled" / lists a blocklisted adapter, that
   is the environmental trigger; the fix above now falls back automatically,
   but re-enabling helps: `chrome://settings` → System → **Use hardware
   acceleration when available** = ON, then relaunch Chrome.
2. Open the app with `?debug=1` appended. If anything breaks, the red
   **Debug overlay** (top-left) shows the exact error — screenshot that and
   send it. Also check DevTools Console for `Error creating WebGL context`.
3. Quick sanity: `?lite=1` must always show the game. If even `?lite=1`
   is black, it's not WebGL — check with `?debug=1` overlay + Console.
