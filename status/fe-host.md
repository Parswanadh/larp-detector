# fe-host status

## Goal
Host the frontend team's built Vite SPA from our backend server at `/`
(same origin as `/api/*`, so one Cloudflare quick-tunnel URL serves both),
behind `FRONTEND_DIR`, with strict CSP and no behaviour change when unset;
build it from the unmodified upstream client and verify frontend↔backend
connection in a real browser.

## Done
- **`server/static.js`**: `serveFrontend()` — SPA fallback for unknown
  extensionless routes, 404 for missing files with an extension, expanded
  MIME table (wasm/glb/gltf/hdr/ktx2/avif/webmanifest/mp3/ogg/…),
  `public, max-age=31536000, immutable` for `/assets/*`, `no-cache` index,
  strong ETag/`If-None-Match` 304, `HEAD`, `.br`/`.gz` precompressed
  variants, traversal hardening carried over from admin static (decoded
  `..`, backslash, NUL, dotfiles, symlink-escape via realpath) **plus** a
  raw-path `..` check (the router URL parser collapses `..` before the
  handler sees it, which would otherwise turn `/../../etc/passwd` into a
  plausible SPA route). `frontendCsp()` / `sanitizeConnectSrcExtra()`
  exported for tests.
- **CSP for the SPA** (tuned to the real build, see
  `docs/FRONTEND-HOSTING.md` for rationale): `script-src 'self'` (no
  unsafe-inline/eval), Google Fonts origins only, `connect-src 'self'` +
  sanitized `FRONTEND_CONNECT_SRC_EXTRA` hook, `media-src 'self' blob:`,
  `worker-src 'self' blob:`, `img-src 'self' data: blob:`,
  `Permissions-Policy: camera=(self), microphone=(self), geolocation=()`,
  nosniff/no-referrer/`frame-ancestors 'none'`. `/admin` CSP unchanged.
- **`server/index.js` (static wiring only)**: `opts.frontendDir` /
  `FRONTEND_DIR` env (unset/empty = off, behaviour unchanged),
  `opts.frontendConnectSrcExtra` / `FRONTEND_CONNECT_SRC_EXTRA`; routed
  after `/api`, `/admin/`, `/play/` so those are untouched.
- **`ops/frontend.sh`** (`build`/`status`, `set -euo pipefail`, no eval):
  builds shared + client with `VITE_GAME_API_URL=/` (same-origin — see
  Findings), `NODE_OPTIONS=--max-old-space-size=1536`, `flock`-serialized,
  copies `client/dist` to git-ignored `data/frontend/<timestamp>/` +
  `current` symlink; `--src/--ref/--out` (ref is verified, never checked
  out by the script). `status` prints FRONTEND_DIR/build time/bytes
  (dereferences the `current` symlink — caught by the real run).
- **Tests**: `server/static-frontend.test.js` (16: fallback, MIME, caching,
  ETag 304, HEAD, gzip variant, traversal/symlink/dotfiles, feature-off,
  missing-dir, `/api`+`/admin`+`/play` unaffected, CSP-extra) and
  `ops/frontend.test.mjs` (6). `npm test`: **502 tests, 498 pass, 0 fail,
  4 todo (pre-existing)**.
- **`docs/FRONTEND-HOSTING.md`** (build/host/tunnel/env/rollback/CSP
  rationale/limitations) and **`qa/frontend/host/real-verify.mjs`**
  (re-runnable Playwright verification driver).

## Verified (real) vs not
**Verified for real** (built unmodified upstream client, this server on
:8805 with real AI env + throwaway DB, Playwright/Chromium + swiftshader):
- Build succeeds via `ops/frontend.sh` (deviation: from a **byte-identical
  copy** at `/tmp/opencode/fe-host/src` — `~/node_modules/@types/{request,
  validator}` junk stubs break `tsc` for anything under `/home/parshu`,
  fork included; copy `diff -r` clean vs `frontend-wt/host` @ `487350e`,
  fork and wt/host never written).
- `GET /` 200 + CSP headers; landing renders with 3D scene + fonts;
  page-context `GET /api/health` and `GET /api/scenarios/random` 200
  **same-origin**; **Enter the Club → briefing** shows the live random
  scenario; **Prepare Microphone → `POST /api/sessions` 201** same-origin;
  fake-mic enable + START ENCOUNTER → walk-up screen. **13/13 checks,
  0 failed requests, 0 console errors, 0 page errors, 0 CSP violations.**
  Screenshots `/tmp/opencode/fe-host/0{1-landing,2-briefing,3-preparation,
  4-encounter}.png` — all viewed.
- Curl spot-checks on the live server: deep route 200 (SPA shell), missing
  `.js` 404, `/admin/` 200, `/play/` 200, `/assets/*` immutable + ETag.

**Not verified**: recording/submitting audio clips through the hosted UI —
deliberately skipped (AI spend; endpoints covered by existing API/`/play`
 e2e); realtime-voice path (not present in the built app — see Findings);
 tunnel URL itself (same-origin design makes it equivalent to the local
 proof; the supervised :8787 server/tunnel were never touched).

## Findings about the frontend↔backend connection
- **Same-origin works with zero frontend source changes.** The client does
  `(VITE_GAME_API_URL || 'http://localhost:8794').replace(/\/+$/, '')`;
  building with `VITE_GAME_API_URL=/` strips to `""` ⇒ relative `/api/...`.
  (Empty string would fall back to the mock URL — that's the trap.)
  Built bundle contains **no** `localhost:8794`, no `api.openai.com`, no
  `socket.io` strings. Only cross-origin traffic: Google Fonts.
- Network highlights (2nd run): `GET /` 200 10ms · JS 200 47ms · CSS 200
  16ms · fonts.googleapis 200 147ms · gstatic woff2 ×4 200 ~185ms ·
  `GET /api/health` 200 4–91ms · `GET /api/scenarios/random` 200 81–94ms ·
  `POST /api/sessions` **201** 2400ms (first create; 1812ms on run 1).
- **Dead code in the client**: `useBouncerVoice` (OpenAI realtime over
  WebRTC + Socket.IO mock fallback) and `multiplayer/socket.ts` are not
  imported by `App.tsx` and are tree-shaken out of the build. If wired in
  later: needs `POST /api/bouncer/session` (doesn't exist here), a
  socket.io server (doesn't exist here), and
  `FRONTEND_CONNECT_SRC_EXTRA="https://api.openai.com wss://api.openai.com"`.
- The fork working tree showed `M client/src/hooks/useGameSession.ts`
  during verification — **not ours** (concurrent `fe-integrate` work); we
  built from clean `frontend-wt/host` HEAD and never wrote to the fork.
- Nothing is broken in the built app's connection to our API on the paths
  the app actually uses (health → scenarios/random → sessions create).

## Requests to others
1. **docs/voice-server owner**: add `FRONTEND_DIR` and
   `FRONTEND_CONNECT_SRC_EXTRA` rows to the env table in `docs/DEPLOY.md`
   (text ready in `docs/FRONTEND-HOSTING.md` §Environment variables).
2. **frontend team (optional, one line)**: make the client default
   same-origin upstream so a bare `npm run build` is correct without
   `VITE_GAME_API_URL=/` (`client/src/api/client.ts`: treat unset as `""`
   instead of `http://localhost:8794`). Not required for this hosting path.
3. **frontend team**: if `useBouncerVoice`/socket paths are revived, agree
   the `/api/bouncer/session` contract + socket hosting before relying on
   them (we can then set `FRONTEND_CONNECT_SRC_EXTRA`).

## PR
- https://github.com/Parswanadh/larp-detector/pull/40 (branch `feat/fe-host`, tests: `npm test` → 502 tests, 498 pass, 0 fail)

## Next
- Integrator: merge. Then set `FRONTEND_DIR=.../data/frontend/current` in
  the supervised `.env` and restart via ops to point the existing tunnel
  URL at the hosted game (rollback = unset + restart).
- Optional follow-ups: Range support if large 3D assets arrive;
  build-time gzip so the `.gz` variant path engages; code-split the
  single 1.1 MB chunk (frontend team).
