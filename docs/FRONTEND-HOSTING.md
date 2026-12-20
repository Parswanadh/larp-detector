# Hosting the built frontend (`FRONTEND_DIR`)

The external React + TypeScript + Vite client (the `@the-tavern/client` repo)
can be served **by this server, same-origin as the API** — so one Cloudflare
tunnel URL serves the game UI at `/` and the API at `/api/*` with no CORS and
no second port. `/admin/` and `/play/` are unchanged.

| Route | Served from |
|---|---|
| `/` and any unknown extensionless path | `$FRONTEND_DIR/index.html` (SPA fallback) |
| `/assets/*` (Vite hashed output) | `$FRONTEND_DIR/assets/*`, `Cache-Control: public, max-age=31536000, immutable` |
| missing file **with** an extension | `404` (never the SPA shell) |
| `/api/*`, `/admin/*`, `/play/*` | exactly as before (this feature never intercepts them) |

Disabled unless `FRONTEND_DIR` is set — with it unset the server behaves
exactly as it did before this feature (root paths 404).

## Build

```bash
# from this repo; --src is the frontend fork checkout (must have node_modules)
ops/frontend.sh build --src /home/parshu/projects/frontend-fork
# optional: --ref <git ref>  (the checkout must already be at that ref;
#                            the script verifies and never checks out itself)
# optional: --out <dir>      (default: data/frontend/<timestamp>/)

ops/frontend.sh status       # FRONTEND_DIR / build time / bundle size
```

`build` runs `npm run build --workspace=shared`, then the client build with
`NODE_OPTIONS=--max-old-space-size=1536` (builds are serialized with `flock` —
one at a time on this shared 15 GB machine), copies `client/dist` to
`data/frontend/<timestamp>/` and repoints `data/frontend/current` at it.

### Same-origin API base (no frontend source change needed)

The client computes its API base as

```ts
(import.meta.env.VITE_GAME_API_URL || 'http://localhost:8794').replace(/\/+$/, '')
```

An **empty** value would fall back to the mock URL — so the script sets
`VITE_GAME_API_URL=/`. `/` is truthy, the trailing-slash strip makes it `""`,
and `` `${base}/api/...` `` becomes `/api/...` — same origin, whatever host
or tunnel URL serves the page. Verified in the built bundle: no
`localhost:8794` string remains (the fallback branch is dead-code-eliminated)
and all API calls are relative `/api/...`. `VITE_SERVER_URL` is passed empty
(the socket client defaults to same-origin; see Limitations).

### Machine-local build gotcha (this box)

`tsc` auto-includes `@types/*` packages found walking up from the source
tree. Stray broken stubs at `~/node_modules/@types/{request,validator}`
(make them empty dirs with a nested `node_modules`) make **any** build under
`/home/parshu` fail with `TS2688`. Workaround used for verification: build a
byte-identical copy of the throwaway worktree outside the home tree
(e.g. `/tmp/opencode/fe-host/src`, with `node_modules` symlinked from the
fork and `@the-tavern/*` workspace links repointed at the copy — the fork's
own `shared/dist` was never written). On a clean machine this is unnecessary;
delete those stray stubs if you own them.

## Host

```bash
# .env (git-ignored), or export in the shell:
FRONTEND_DIR=/absolute/path/to/data/frontend/current   # or a <timestamp> dir
npm start            # or: bash ops/start.sh
# then:  http://127.0.0.1:8787/          -> game frontend
#        http://127.0.0.1:8787/api/health
#        http://127.0.0.1:8787/admin/    -> unchanged
#        http://127.0.0.1:8787/play/     -> unchanged
```

`FRONTEND_DIR` is read by `server/index.js` at startup (also accepted as
`frontendDir` in `createServer()` opts for tests). A relative path is
resolved against the server cwd; absolute is recommended. A missing dir
404s the frontend routes instead of crashing.

## Tunnel

With the server running as above, the existing quick tunnel serves both:

```bash
ops/tunnel-quick.sh    # prints the https://*.trycloudflare.com URL
# open the URL  -> frontend at /, API at /api/*, same origin (no CORS_ORIGINS
# needed for the game client; it makes no cross-origin calls)
```

Reminders from `ops/tunnel-quick.sh` still apply: public game routes are open
to anyone with the URL, `/admin` still needs the Bearer token, and the quick
URL changes every run.

## Rollback

1. Unset `FRONTEND_DIR` and restart — the frontend routes 404 again and
   `/api`, `/admin`, `/play` are byte-identical to before. **That is the
   rollback.** No data migration is involved.
2. Or repoint `FRONTEND_DIR` at an older `data/frontend/<timestamp>/` dir
   (previous builds are kept; `current` is just a symlink).
3. Delete old build dirs by hand (`data/` is git-ignored) when disk matters.

## Environment variables

| Var | Default | Purpose |
|---|---|---|
| `FRONTEND_DIR` | unset (feature off) | Absolute path to the built `dist/` to serve at `/`. |
| `FRONTEND_CONNECT_SRC_EXTRA` | empty | Extra space-separated origins appended to the SPA's CSP `connect-src` (sanitized: scheme/host tokens only). Set e.g. `https://api.openai.com wss://api.openai.com` **only** if a future client build enables the realtime-voice path that calls OpenAI directly. |

> Request for the docs/voice-server owner: add these two rows to the env
> table in `docs/DEPLOY.md` (not owned by fe-host).

## Security headers / CSP rationale

Applied to every HTML response of the built SPA (`index.html` and SPA
fallbacks), tuned to what the actual production build does — verified live
with **zero CSP violations** (see Verification):

```
default-src 'self'; script-src 'self';
style-src 'self' https://fonts.googleapis.com;
font-src 'self' https://fonts.gstatic.com data:;
img-src 'self' data: blob:;  media-src 'self' blob: data:;
connect-src 'self' (+ FRONTEND_CONNECT_SRC_EXTRA);
worker-src 'self' blob:;     manifest-src 'self';
object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'
```

- `script-src 'self'` with **no** `'unsafe-inline'`/`'unsafe-eval'`: the
  production bundle has no inline scripts; Three.js/r3f compile WebGL
  shaders via the GL API, not `eval`. React `style={{...}}` props go through
  CSSOM and are unaffected — confirmed by the zero-violation browser run.
- Google Fonts is the only external origin in the built `index.html`
  (`fonts.googleapis.com` stylesheet, `fonts.gstatic.com` font files).
- The built JS contains **no** `api.openai.com` and **no** socket.io code:
  `useBouncerVoice`/`multiplayer/socket` are not imported by `App.tsx` and
  are tree-shaken out. Hence `connect-src 'self'` only; the env hook above
  covers re-enabling realtime later (it would also need a backend
  `POST /api/bouncer/session` endpoint — see Limitations).
- `img-src data: blob:` covers canvas-generated textures and any data-URI
  imagery; `media-src blob:` covers Web-Audio/blob playback; `worker-src
  blob:` covers loader workers (KTX2/Draco transcoders) should the scene
  ever load them.
- `Permissions-Policy: camera=(self), microphone=(self), geolocation=()` —
  mic is required by the game; camera stays self-only.
- Plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`
  (also set globally) and `frame-ancestors 'none'`.
- `/admin` keeps its existing stricter CSP; `/play` keeps its own.

Static-serving hardening (shared with `/admin`): percent-decoded `..`,
backslashes and NUL bytes rejected; raw-path `..` segments rejected before
SPA fallback (the URL parser would otherwise collapse them into a plausible
route); dotfiles (`.env`, `.git/…`) never served; symlink escapes blocked by
realpath containment; no directory listings; `HEAD` supported; strong
`ETag` + `If-None-Match` → `304`; precompressed `<file>.br`/`<file>.gz`
variants served when present and accepted.

## Verification (real, 2026-12-20)

Built the unmodified upstream client (clean `frontend-wt/host` @ `487350e`,
built from a byte-identical `/tmp` copy — see gotcha above), served it from
this server on `:8805` with the real AI env and a throwaway DB, and drove it
with Playwright + software WebGL (`qa/frontend/host/real-verify.mjs`):

- Landing renders (3D nightclub scene, fonts), `Enter the Club` →
  `GET /api/scenarios/random` 200 same-origin → briefing shows the live
  scenario; `Prepare Microphone` → `POST /api/sessions` **201** same-origin;
  fake-mic enable + `START ENCOUNTER` reach the walk-up-to-the-rope screen.
- Network: every `/api/*` call same-origin; the only cross-origin requests
  are Google Fonts. **Zero** failed requests, **zero** console errors,
  **zero** page errors, **zero** CSP violations. 13/13 checks pass.
- Screenshots: `/tmp/opencode/fe-host/01-landing.png`,
  `02-briefing.png`, `03-preparation.png`, `04-encounter.png` (viewed).
- Offline tests: `server/static-frontend.test.js` (16) +
  `ops/frontend.test.mjs` (6); full `npm test` green (498 pass / 0 fail).

Not verified: actual audio recording/submission through the hosted UI (would
spend OpenAI tokens; the same endpoints are covered by the existing
`/play` e2e and API tests), and the realtime-voice path (not in the built
app — see Limitations).

## Known limitations / for the frontend team

1. **Realtime voice + Socket.IO paths are dead code in the current build**
   (`voice/useBouncerVoice.ts`, `multiplayer/socket.ts` — not imported by
   `App.tsx`, tree-shaken out; verified: no `api.openai.com`/`socket.io`
   strings in the bundle). If they are wired in later they will need:
   a backend `POST /api/bouncer/session` token endpoint (does not exist in
   this server today), a socket.io server (does not exist here), and
   `FRONTEND_CONNECT_SRC_EXTRA="https://api.openai.com wss://api.openai.com"`
   on our side. The clip-upload flow that *is* built works same-origin today.
2. No HTTP `Range` support on static files (fine for JS/CSS/images; relevant
   only if the scene later streams large GLB/HDR assets progressively).
3. The fallback `http://localhost:8794` literal is only harmless because we
   always build with `VITE_GAME_API_URL=/`. A build without it silently
   points the “hosted” UI at the visitor's own localhost. Consider making
   the client default same-origin upstream (`?? ''` handling) so a plain
   `npm run build` is also correct — one line in `client/src/api/client.ts`,
   owned by the frontend team (not required for this hosting path).
4. Bundle is a single ~1.1 MB JS chunk (no code-splitting) — the frontend
   team's `manualChunks`/dynamic-import follow-up, not a hosting blocker.
   Gzipping at build time (`vite-plugin-compression` or similar) would let
   the `.gz` variant support here engage; today none are emitted.
