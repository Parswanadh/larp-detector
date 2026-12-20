# Frontend review — SriramDarla/localhost (BLUFF YOUR WAY IN) vs larp-detector backend

**Reviewer:** `fe-analyze` agent, 2026-12-20 ~17:30 local. **Worktree analysed (read-only):**
`/home/parshu/projects/frontend-wt/analyze` (checkout of `SriramDarla/localhost` `main`).
**Backend under test:** this repo `main` @ `742ef6b` (PRs #35/#37 era), run temporarily on
`:8807` from the review worktree (supervised `:8787` never touched), replayed with
[`qa/frontend/review/replay.mjs`](../qa/frontend/review/replay.mjs) using the cached clips in
`/tmp/opencode/e2e-cache` (`topic.webm`, `expert.webm`, `expert-video.webm`).
Frontend scripts were never run (`npm run …`, `start.sh`, postinstall). Allowed executions only:
`tsc --noEmit`, one `vite build` → `/tmp/opencode/fe-analyze/dist`, read-only `npm audit --omit=dev --json`.

**Verdict: PARTLY connected.** The pre-voice REST flow (scenario → session → topic → submit →
poll → verdict → delete) matches the real contract shape-for-shape and completed end-to-end
against the real server in the replay (verdict `granted`, server timings in §2). It is **not**
properly connected as a production deployment today because (1) the production default API base
is `http://localhost:8794`, (2) the entire current voice layer (`greeting`, `/speak`,
`score`/`required`, `Server-Timing`, hands-free/VAD) is unused — the bouncer is silent text and
no score is shown, and (3) the repo still contains a dead legacy multiplayer stack plus a stale
embedded copy of this backend, either of which can be run by mistake instead of the real thing.

---

## 1. Architecture map

### 1.1 What is live (verified by import graph)

Entry `client/src/main.tsx` → `client/src/App.tsx` (only imports below; `App.tsx:2-12`):

| Live file | Role |
|---|---|
| `hooks/useGameSession.ts` | State machine `landing→briefing→preparation→encounter_*→judgment→verdict`; session id memory-only; `pagehide` keepalive DELETE |
| `hooks/useMicrophone.ts` + `audio/microphone.ts` | `getUserMedia` audio-only, device list, analyser level meter (`AudioContext`+rAF) |
| `hooks/useAudioRecorder.ts` + `audio/recorder.ts` | `MediaRecorder` clip → `Blob` with real `mimeType`; 15 s topic / 120 s LARP caps |
| `api/client.ts`, `api/sessions.ts`, `api/scenarios.ts` | Single fetch client; error-envelope normalisation; poll backoff |
| `pages/Landing.tsx`, `Briefing.tsx`, `Preparation.tsx`, `Encounter.tsx`, `Judgment.tsx`, `Verdict.tsx` | The six screens of the real flow |
| `components/{DialogueBox,Countdown,MicrophoneVisualizer,RecordingIndicator}.tsx` | Presentational (all server strings rendered as React text) |
| `game/scenes/NightclubScene.tsx` (644 lines) | Persistent R3F/Three nightclub behind every phase; pointer-lock WASD approach |
| `audio/tavernAudio.ts` | Procedural Web-Audio ambience/SFX singleton (no assets) |
| `types/game.ts` | Client view of the contract (see §2.3 drift) |

### 1.2 What is dead (verified: nothing in the live graph imports it)

| Dead code | Size | Evidence |
|---|---|---|
| `server/` (legacy Express+Socket.IO "THE TAVERN", `:3001`) | 13 files, ~1,400 lines | Only reachable via root `npm run dev` / `server/package.json`; `start.sh` never starts it |
| `shared/` workspace (`@the-tavern/shared`) | `types.ts` 181 + `constants.ts` 23 | Imported **only** by dead client files (below) |
| `client/src/voice/useBouncerVoice.ts` | 415 lines | Imports `@the-tavern/shared` + `multiplayer/socket`; OpenAI-Realtime-WebRTC/mock-bouncer hook of the prototype. **Not** the new `/speak` voice layer |
| `client/src/multiplayer/socket.ts` | 56 lines | `socket.io-client`, `VITE_SERVER_URL`; only dead code imports it |
| `client/src/pages/{LandingPage,LobbyPage,RoleAssignmentPage,InterrogationHUD,LeaderboardPage,ResultsPage,AdmissionPage}.tsx` | 97–279 lines each (~1,175 total) | Multiplayer lobby/roles/leaderboard of the prototype; `App.tsx` imports none of them |
| Deps `@react-three/drei`, `socket.io-client` | — | `drei`: zero imports anywhere in `client/src`. `socket.io-client`: dead file only. Neither reaches the bundle (§4) |

Traps this creates: root `README.md` still documents the prototype (`npm run dev` → legacy
server `:3001`, client `:5173`); `client/vite.config.ts` proxies `/api` and `/socket.io` to
`localhost:3001` (the legacy server) — dead config for the live absolute-URL client, and a
footgun if anyone removes `VITE_GAME_API_URL`. The *working* entry point is `./start.sh`
(mock `:8794` default, `./start.sh real` → backend `:8787`).

### 1.3 Build tooling

npm workspaces `shared`/`server`/`client` (root `package.json`). Client: Vite 6 +
`@vitejs/plugin-react`, React 18.3, TypeScript 5.7 strict, Tailwind 3.4 + PostCSS.
`client/package.json` build = `tsc -p tsconfig.json && vite build` — note it does **not** build
`@the-tavern/shared` first (root `build` does); standalone client typecheck therefore fails on
the dead files (§4). `start.sh` is the only sane launcher: checks `node_modules`/`backend/`,
exports `VITE_GAME_API_URL`, runs mock-or-real backend + client via `concurrently`.

### 1.4 The embedded `backend/` snapshot — how stale?

`backend/` is a hand copy of this repo taken earlier (no `.git` inside). Diffed file-for-file
against current `main` (`diff -rq`, server/ contracts/ docs/):

- **`server/`**: 13 files differ; wholly missing **`server/voice/`** (`lines.js`, `tts.js`,
  `warm.js` + tests, 366 lines) and `server/game/voice-api.test.js`.
  Biggest drifts: `game/routes.js` (672 vs 797 lines, 178 diff lines),
  `scoring/rules.js` (146), `claims/index.js` (34), `game/db.js` (29), `media/ffmpeg.js` (25),
  `static.js` (12), `index.js` (5).
- **`contracts/`**: missing `voice-api.md`; `game-api.md`/`openapi.yaml`/`openapi.test.mjs`
  differ. Snapshot OpenAPI has **18 paths, no `SpeakRequest`**; current has 19 paths.
- **`docs/`**: `API.md`, `DEPLOY.md` differ.

What the snapshot lacks (i.e. PRs #36/#37 and the voice delta):

1. **Entire voice layer**: generated `greeting` on `POST /sessions` (2.5 s budget + template
   fallback), `bouncer_line` generated in the same call as topic extraction (snapshot:
   template `startLarp.split('{topic}')` only), generated review lines picked after the
   server-made decision, `POST /sessions/:id/speak` + `session_lines` table, TTS
   pre-synthesis/cache, warm-up timer.
2. **`score`/`required`** on `/result` and **`Server-Timing`** on `/topic`+`/result`.
3. **Topic fast path**: audio-only clips ≤5 MiB with container-magic sniff skip ffmpeg
   entirely (snapshot always extracts — slower, same result).
4. **Judge latency work**: sharded parallel rule scoring with per-shard/total timeouts,
   claims-escalation 4 s hard deadline + concurrency 12, tighter reasoning truncations.
5. **`/play` serving**: CSP `media-src 'self' blob:` + `Permissions-Policy: microphone=(self)`
   for the play document (snapshot `static.js` CSP would break Blob-URL audio playback).

Checked and *already present* in the snapshot (so not a gap): ffmpeg is invoked with
`-protocol_whitelist file` in both probe and extract paths, with size/duration caps.
The snapshot↔main `ffmpeg.js` delta is performance only (probe ∥ encoder-check concurrency;
parse duration from ffmpeg stderr before re-probing output).

**Recommendation: no copy.** Delete `backend/` from the frontend repo. Consume the backend as a
deployed URL (`VITE_GAME_API_URL` at build time, or same-origin `/api`, §3/§5-P0-1). If offline
dev truly needs the mock, pull *only* `mock/game-mock.mjs` from a pinned submodule of this repo
and bump the gitlink deliberately. A submodule of the whole backend is better than a hand copy
but still couples the repos; `start.sh` running `npm --prefix backend start` is the dangerous
part — it silently runs a stale JUDGE. Replace with: require `GAME_API_URL`, `curl` its
`/api/health`, fail loudly if unreachable.

---

## 2. Contract check

### 2.1 Per-call table

UI shapes extracted from `client/src/api/*.ts`; "verified" = seen in the §2.4 replay against the
real server on `:8807`.

| # | UI call site | Endpoint → request shape | Response fields the UI reads | Matches real contract? |
|---|---|---|---|---|
| 1 | `scenarios.ts:8` `getHealth()` ← `useGameSession.ts:70` | `GET /api/health` | `ok`, `ai_configured` | ✅ (200 `{ok,rubric_version,ai_configured}`; verified 53 ms). `rubric_version` ignored, harmless |
| 2 | `scenarios.ts:4` `getRandomScenario()` ← `useGameSession.ts:108` | `GET /api/scenarios/random` | `scenario_id,name,mission,character_card,script{intro,thinking,judging_lines}` (+type has `ask_topic`, never rendered) | ✅ Public view exactly as documented (verified keys `intro,ask_topic,thinking,judging_lines`; no `start_larp`/`templates` leak; `character_card:null` handled at `Briefing.tsx:63`) |
| 3 | `sessions.ts:37` `createSession()` ← `useGameSession.ts:129` | `POST /api/sessions` JSON `{scenario_id}` `Content-Type: application/json` | `session_id,scenario_id,expires_at` | ✅ shape (201 verified). ⚠️ **`greeting` returned but type/UI discard it** (`types/game.ts:33-37` has no field). Unknown `scenario_id` → 404 surfaces as misleading "spot expired" text — safe, cosmetic |
| 4 | `sessions.ts:54` `uploadTopic()` ← `App.tsx`/`useGameSession.ts:165` | `POST …/topic` **raw Blob body**, `Content-Type: blob.type \|\| 'audio/webm'` (`sessions.ts:27-35`) | `topic`, `bouncer_line` | ✅ Verified 200 with `audio/webm;codecs=opus` (Chrome `MediaRecorder` type): `{topic:"Large language models", bouncer_line:"BEEP. Large language models detected. Pitch your case…"}` in 2,480 ms; `Server-Timing: extract;dur=0, stt;dur=584, llm;dur=1875, total;dur=2469` ignored by UI. `video/webm` also verified 200 (server extracts audio) |
| 5 | `sessions.ts:74` `submitLarp()` ← `useGameSession.ts:224` | `POST …/submit` raw Blob, same headers | expects `202 {status:"processing"}` | ✅ Verified 202 in 10 ms. `409 topic_required` → returns to topic phase (`useGameSession.ts:236`); `409 already_submitted` → judgment+poll (`:231`) — both verified live |
| 6 | `sessions.ts:90` `getSessionResult()` + `pollResult()` `sessions.ts:111` ← `useGameSession.ts:191` | `GET …/result`; backoff 600 ms ×1.6 → 3,000 ms cap; 90 s deadline; first poll immediate | `processing{stage,queue_position}` → `Judgment.tsx:47-51`; `done{access,review_line,highlights}` → `Verdict.tsx`; `error{message}` → `judging_failed` | ✅ 7 polls to `done` (server total 10,520 ms: extract 1,938 + stt 1,892 + llm 6,673). ⚠️ **`score`/`required` returned, never typed or shown** (`types/game.ts:52-57`). `queue_position` shown only when truthy — correct (1-based, only while `queued`) |
| 7 | — absent — | `POST …/speak {kind}` (new) | — | ❌ **Never called.** Zero hits for `/speak`/`speechSynthesis` in live files. Server verified: greeting 109,056 B/1,538 ms, topic_reply 87,168 B/1,705 ms, verdict 124,800 B/795 ms, all `200 audio/mpeg`; bad kind → `400 validation_failed` + `details[]` |
| 8 | `sessions.ts:192` `discardSession()` ← `useGameSession.ts:90,267` (+`pagehide` keepalive) | `DELETE /api/sessions/:id` | `204 → null` (`client.ts:74`) | ✅ Verified 204 twice (idempotent) and 404 on result afterwards |

Error/edge behaviour (probes beyond the happy replay, fresh session): `text/plain` topic →
`415 unsupported_media_type`; empty body → `400 validation_failed`; unknown session →
`404 not_found` — all `{error,message}` (validation adds `details[]`) and all mapped by
`client.ts:88-104` + friendly switch `client.ts:113-147`. `audio/webm` vs `video/webm`: the
client today can only send audio (`getUserMedia({video:false})`, `audio/microphone.ts:61`;
`MediaRecorder` on an audio stream; bare-`MediaRecorder` fallback `audio/recorder.ts:33` still
yields an allowlisted audio type on Safari). Both are allowlisted server-side; `;codecs=…`
parameters accepted (verified).

Status-code handling summary (`client.ts` is code-based, status-agnostic — robust):

| Code | Server meaning | UI handling |
|---|---|---|
| 201/200/202 | created / ok / processing | ✅ (`res.ok`; 202 asserted via body only) |
| 204 | DELETE ok | ✅ short-circuit before body parse |
| 400 | `validation_failed` (+details) | ✅ friendly text; `details` stored, never rendered |
| 404 / 410 | `not_found` / `gone` | ✅ "spot expired"; Judgment hides "Check Again" for `not_found` (`Judgment.tsx:81`) |
| 409 | `topic_required` / `already_submitted` | ✅ specialised branches (verified both) |
| 413 / 415 / 422 | too large / bad type / `no_speech` | ✅ texts; 422 gets a "Retry Topic" button (`Encounter.tsx:183`) |
| 429 | `rate_limited` + `Retry-After` | ⚠️ Parsed (`client.ts:95-103`) and shown as text, but no automatic backoff-retry on topic/submit; a 429 mid-poll lands on the error screen. Poll bucket (600/min server-side) vs client max ~40 polls/min — no self-throttling |
| 503 / 504 | `busy`/`ai_unavailable` / `timeout` | ✅ texts. ⚠️ Future `tts_unavailable` (503 from `/speak`) has no case — will hit the default message once speak is added |

Polling cadence vs current budgets: the client's 90 s deadline comfortably covers the measured
judge (10.5 s server total incl. extract in the replay; voice-api targets ≤7 s p50 / ≤11 s p90
time-to-result). The 600 ms→3 s backoff adds ~1–2 s of pure waiting on a fast judge; first poll
is immediate (`sessions.ts:150` before first sleep), which is correct. No other client-side
waits exist (the 3,400 ms item in `Judgment.tsx:42` only rotates flavour lines).

Unknown-field tolerance: ✅ by construction — responses are `JSON.parse`d and cast, never
validated, so `greeting`/`score`/`required`/`Server-Timing` are silently ignored today and
adding them to the TS types later needs no parser change (the replay's `done` body proved the
cast path carries them).

### 2.2 `types/game.ts` vs `contracts/openapi.yaml` (schema by schema)

| Schema | OpenAPI (main) | `types/game.ts` | Verdict |
|---|---|---|---|
| `Health` | `ok,rubric_version,ai_configured` all required | same, last two optional | ✅ tolerant superset of reads |
| `PublicScenario`+`PublicScript`+`CharacterCard` | 5 fields; `character_card` object\|null; script 4 fields | identical | ✅ exact |
| `CreateSessionResponse` | `session_id,scenario_id,expires_at,greeting` required | **no `greeting`** | ⚠️ drift (runtime-harmless, feature-blocking) |
| `TopicResponse` | `topic,bouncer_line` | same | ✅ exact |
| `SubmitResponse` | `{status:"processing"}` | inline same | ✅ |
| `SessionResultProcessing` | `status` (+`stage?`,`queue_position?`) | same | ✅ |
| `SessionResultDone` | `status,access,score,required,review_line,highlights` required | **no `score`/`required`**; `highlights?` optional | ⚠️ drift (feature-blocking) |
| `SessionResultError` | `status,message` | `message?` | ✅ tolerant |
| `SpeakRequest` | `{kind: greeting\|topic_reply\|verdict}` | absent | ❌ missing endpoint |
| `Error` | `{error,message?,details?}` | `GameApiError{status,code,message,details,retryAfter}` | ✅ superset; `unauthorized` bare-envelope case irrelevant (no admin calls) |

### 2.3 Replay evidence (verified by running)

`qa/frontend/review/replay.mjs` against the real backend (`:8807`, generous summary):
health 200; scenario public view clean; create 201 in 2,018 ms **with `greeting`**;
speak greeting/topic_reply/verdict all 200 `audio/mpeg`; topic 200 in 2,480 ms with
`Server-Timing` and a *generated* (non-template) `bouncer_line`; submit-before-topic 409;
submit 202; 7 result polls `transcribing→judging→done` with
`{access:"granted", score:75, required:50, review_line:"…", highlights:[]}` and full
`Server-Timing` on the done response; re-submit 409; DELETE 204 ×2; result-after-delete 404;
415/400 probes as above; `video/webm` topic 200. **Every difference found is additive fields
the UI ignores, never a shape the UI depends on being wrong.** The browser/3D/mic path itself
was not exercised (no fake-media browser run) — equivalence is by identical request shapes.

---

## 3. CORS / hosting

- **Expected origins.** `client.ts:23-25`: `(import.meta.env.VITE_GAME_API_URL || 'http://localhost:8794')`.
  That bakes the *mock* into any build without the env var. `start.sh` sets it correctly for
  dev (8794 mock / 8787 real); a deployed build must set it to the public backend URL.
- **Empty/relative base does NOT work as-is.** `''` is falsy → falls back to
  `http://localhost:8794`. Setting `VITE_GAME_API_URL=/` *does* work (trailing-slash strip
  yields `''` → `fetch('/api/…')`, true same-origin) — see P0-1 for the proper fix
  (treat unset as same-origin in production builds).
- **Cross-origin today.** Server default `Access-Control-Allow-Origin: *` (methods
  `GET,POST,PUT,DELETE,OPTIONS`, header `Content-Type`, OPTIONS→204; verified with curl).
  Prod should set `CORS_ORIGINS` to the real frontend origin. Caveat: the server sets no
  `Access-Control-Expose-Headers`, so cross-origin `fetch` **cannot read `Server-Timing`** —
  a latency panel needs same-origin hosting or a one-line server change (request to backend
  owner, noted in §5).
- **Secure context.** `getUserMedia` needs HTTPS (or `localhost`). An `http://` LAN/tunnel page
  or an `https` page calling an `http` API (mixed content) silently loses the mic
  (`useMicrophone` reports `unsupported`). The HTTPS tunnel + HTTPS page combination works;
  `http://localhost:5173` dev works via the localhost exception.
- **CSP for the built bundle.** Current `dist` (3 files, no workers) needs approximately:
  `default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com;
  font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' <API origin>;
  media-src 'self' blob:` (blob only once `/speak` playback via `URL.createObjectURL` lands);
  `object-src 'none'; base-uri 'self'; frame-ancestors 'none'`. Google Fonts is the only
  external dependency (`client/index.html` preconnect+stylesheet) — self-hosting the four
  families removes two origins. If the rebuilt frontend is served by *our* `static.js` under
  `/play`, note its CSP allows fonts only from `'self'` — either self-host fonts or widen that
  one directive for the play prefix (integrator decision). `Permissions-Policy:
  microphone=(self)` is already sent for `/play`; a separately hosted frontend must send its own.

---

## 4. Quality & risk

**Security.** No `dangerouslySetInnerHTML`/`innerHTML`/`eval` anywhere in `client/src`
(grep-verified); every backend string (`topic`, `bouncer_line`, `review_line`, `highlights`,
scenario text) renders as React text. No secrets in the repo (only empty
`OPENAI_API_KEY=` in the legacy `server/.env.example`; `Bearer` templates live in dead code).
`session_id` memory-only, no `localStorage` in live code, no audio persisted/logged (by
reading the hooks). `npm audit --omit=dev --json` (read-only): **1 high, 0 critical** —
`zod <4.6.6` memory-exhaustion, in the *legacy server* workspace only (client bundle
unaffected); deleting the legacy stack (P1-4) removes it. Dependency list is mainstream
(react/three/gsap/lucide); the smell is unused weight (`@react-three/drei`, `socket.io-client`)
and Dec-2024-era pins (lockfile resolves vite 6.4.6). No suspicious packages found.

**Type-check (verbatim summary).** Repo command `tsc -p client/tsconfig.json --noEmit` with the
prescribed symlinked `node_modules` fails before checking app code:
`error TS2688: Cannot find type definition file for 'request'` (+ same for `'validator'`), exit 2 —
an implicit-`@types` resolution artifact of this wiring (neither package exists in the tree;
the tsconfig declares no `types`). Re-run with `--types react,react-dom,three` to isolate app
errors: **20 errors, all in dead files** (`Cannot find module '@the-tavern/shared'` ×8 in
`multiplayer/socket.ts`, `voice/useBouncerVoice.ts`, `pages/{InterrogationHUD,LeaderboardPage,LobbyPage,ResultsPage,RoleAssignmentPage}.tsx`
plus implicit-`any` cascades), **zero in live files**. Root cause: unbuilt shared workspace
(client build script skips the shared build) + dead code keeping the import alive.

**Build (verified).** One `vite build` (outDir outside the repo) succeeded in 4.29 s,
1,622 modules: JS **1,101.42 kB (gzip 312.26 kB)** single chunk (Three.js-dominated; Vite
>500 kB warning), CSS 26.04 kB (gzip 5.30), HTML 0.89 kB. Dead deps proved excluded from the
bundle. No code-splitting: the 3D scene ships to the landing screen.

**Accessibility.** ✅ Errors use `role="alert"`; mute toggle + device `<select>` labelled;
visualiser has `aria-label`. Gaps (by reading): the 3D approach step
(`Encounter.tsx:98-128`) requires WASD/pointer-lock proximity with no touch/keyboard
alternative — on mobile the player cannot reliably reach the rope; `[E] Speak to Victor`
label is desktop-only language; no `prefers-reduced-motion` handling; small muted-mono labels
(~10 px `#858087`) are contrast-borderline (not measured with assistive tech).

**Error handling.** Strong: envelope normalisation, `Retry-After` parsing, poll abort wiring,
`pagehide` cleanup, recorder cancel on replay/abandon. Gaps: no auto-retry honouring
`Retry-After`; health "BACKEND OFFLINE" badge is DEV-only (`Landing.tsx:80`) — prod users meet
the failure at the Enter button instead of an early warning.

**Memory / lifecycle.** ✅ Mic `AudioContext` closed and tracks stopped on release/unmount
(`useMicrophone.ts:30-39,164-170`); recorder intervals/timeout cleared; poll aborted on unmount;
scene geometries/texture disposed (`NightclubScene.tsx:65,246,483`). Nits: `tavernAudio`
singleton context + 517 ms kick interval are never stopped (`stopClubAmbience` is defined,
never called from live `App`) — inaudible when muted, still wakes timers forever; mic stream
(and its hardware light) stays live through judgment/verdict until replay/abandon.

**Mobile / WebGL.** Canvas is always mounted full-screen behind all phases
(`App.tsx` persistent scene) — GPU/battery cost even on landing/verdict. No WebGL-support
check and **no React error boundary** (`main.tsx` renders `<App/>` bare): a WebGL/driver
failure can blank the whole UI including the DOM buttons that could have continued audio-only.
`dpr={[1,1.5]}` cap is good. No touch controls found in the page layer (by reading).

---

## 5. Prioritised fix list for the frontend team

Diffs are suggestions against the analysed tree; line numbers refer to it.

### P0 — must fix for a correct production connection

**P0-1 Same-origin hosting; kill the localhost default** — `client/src/api/client.ts:23-25`.
Treat unset/empty `VITE_GAME_API_URL` as same-origin (`''`), not localhost; dev keeps working
by setting the var explicitly (`start.sh` already does) or via the now-correct Vite proxy:

```ts
const rawBase = (import.meta.env.VITE_GAME_API_URL ?? '').trim();
export const API_BASE_URL = rawBase.replace(/\/+$/, ''); // '' = same-origin: fetch('/api/…')
```

Deploy the built `dist` behind the same HTTPS origin as the backend (tunnel/reverse-proxy
`/api` → `:8787`) **or** build with `VITE_GAME_API_URL=https://<backend-public-url>`.
Also fix `client/vite.config.ts` proxy target `http://localhost:3001` → `http://localhost:8787`
and drop the `/socket.io` proxy (dead). *Backend-owner request (separate repo):* add
`Access-Control-Expose-Headers: Server-Timing` if cross-origin hosting is ever used.

**P0-2 Show `score`/`required`** — `client/src/types/game.ts:52-57` add
`score?: number; required?: number;` (optional = back-compatible with mock/snapshot), then in
`client/src/pages/Verdict.tsx` (after the access heading, ~line 62) render a convincingness
bar: `score`% filled with a marker at `required`%, plus text
`{score}/100 · needed {required}`. Display only — `access` stays server-decided (replay:
`score:75 required:50 access:"granted"`). No API-layer change needed; unknown fields already
pass through.

**P0-3 Hands-free conversational voice via `/speak` + generated lines** — the bouncer is
currently silent text (`App.tsx` `bouncerSpeaking` only animates the 3D scene; zero
`speechSynthesis`/`/speak` calls in live code).
(a) New `client/src/api/speak.ts`: `speakLine(sessionId, kind, fallbackText)` →
`POST /api/sessions/:id/speak {kind}` → `Blob` (`audio/mpeg`) → `new Audio(URL.createObjectURL(blob))`,
`await` playback end; on 503/404 fall back to `speechSynthesis` with the text already in hand.
(Add a `tts_unavailable` case to `client.ts:113` friendly errors.) The reference implementation
in *our* `web/play/play.js:226-260` shows the exact pattern incl. Blob-URL playback.
(b) Wire the three moments: store `greeting` at session create (`useGameSession.ts:129`,
needs the P0-2-style type addition to `SessionCreated`), speak it during Preparation (hides
TTS latency); speak `bouncer_line` as `topic_reply` at `useGameSession.ts:167`; speak
`review_line` as `verdict` at `:200`.
(c) Auto-open mic + VAD: reuse the existing analyser level (`useMicrophone.ts` meter) inside
`useAudioRecorder` — end clip after ~1.2 s silence once speech detected; keep the manual
Speak/Stop buttons (`Encounter.tsx`) as fallback. Start listening only after speak playback
`ended`. Recording choices stay as-is for topic (audio-only is already the fast path:
server `extract;dur=0`); see P1-5 for the LARP video decision.

### P1 — repo hygiene + latency

**P1-4 Delete the dead stack and the stale backend copy.**
Remove `server/`, `shared/`, `client/src/voice/`, `client/src/multiplayer/`,
`client/src/pages/{LandingPage,LobbyPage,RoleAssignmentPage,InterrogationHUD,LeaderboardPage,ResultsPage,AdmissionPage}.tsx`;
drop `@react-three/drei` + `socket.io-client` deps; remove `backend/` (§1.4) and rewire
`start.sh` to a `GAME_API_URL` health-check instead of `npm --prefix backend start`.
Add `"types": ["react", "react-dom", "three"]` to `client/tsconfig.json` `compilerOptions`.
Rewrite root `README.md` quickstart + root `dev` script to the `start.sh` flow.
Result: standalone `tsc --noEmit` passes, audit high (zod/legacy) disappears, one obvious backend.

**P1-5 Recording choices (low-latency).** Topic: keep audio-only 96 kbps (`audio/recorder.ts:25`)
— verified 2.5 s end-to-end. LARP: *if* the product wants the video clip, add a camera toggle:
`getUserMedia({audio, video:{width:{ideal:320},height:{ideal:240},frameRate:{ideal:15}}})` +
`MediaRecorder({videoBitsPerSecond:250_000, audioBitsPerSecond:32_000})` → `video/webm` blob
(server-verified 200; server extracts audio and discards video). Default stays audio-only until
a facial rule consumes video — video only adds upload time today. Split via the existing
`RecordClipOptions` (extend with `videoBitsPerSecond?`) and `App.tsx` `handleStartLarpRecord`.

**P1-6 Shave poll latency.** `client/src/api/sessions.ts:116-118`: `initialDelayMs 600→250`,
`maxDelayMs 3000→1500`. First poll already immediate; this only tightens steady-state.
Optionally surface `Server-Timing` (topic/result headers) in the DEV badge next to the
`X-Mock` indicator (`Landing.tsx:80`) — needs P0-1 same-origin (or the expose-header request).

### P2 — polish

**P2-7 Bundle/mobile:** `React.lazy()` the `NightclubScene` import in `App.tsx` (Three.js off
the landing critical path); self-host the four Google-Font families; add an error boundary +
"continue without 3D" DOM path and a skip-walk button (`Encounter.tsx` approach step) for
touch/keyboard; unmount/pause Canvas outside interactive phases; honour
`prefers-reduced-motion` for GSAP staggers.
**P2-8 Lifecycle nits:** call `tavernAudio.stopClubAmbience()` in `App.tsx` abandon/replay
handlers; stop mic tracks after successful submit (next clip re-requests via `ensureStream`);
render `script.ask_topic` instead of the hard-coded fallback string (`useGameSession.ts:147-150`)
or drop the fallback text.
**P2-9 Copy:** the 413 message ("try a shorter pitch") is unreachable at 96 kbps under the
120 s timer (~1.4 MB vs 25 MiB cap) — harmless; revisit if P1-5 video lands.

---

## 6. Verified vs read

**Verified by running:** replay §2.3 (all live endpoints incl. `/speak`, error probes,
`video/webm`, DELETE idempotence — real server `:8807`, temp DB/media, killed afterwards);
CORS preflight/headers via curl; `tsc --noEmit` (both variants, §4); one
`vite build` → sizes in §4; `npm audit --omit=dev` summary; snapshot diffs in §1.4
(`diff -rq` + targeted diffs); import-graph deadness (grep from `main.tsx`/`App.tsx`);
no-`innerHTML` grep; secret-scan grep.
**By reading only:** browser mic/3D behaviour, touch approach usability, contrast ratios,
memory-lifecycle nits beyond the cited lines, CSP guidance in §3, `web/play` reference
behaviour (our zero-build play UI implements the same voice/score/VAD flow — porting its
`flow.js` VAD + `play.js` speak/score code is the fastest route to P0-3/P0-2).
Not done (out of scope/time): fake-media browser E2E, full-tree `npm audit`, mock-server
behaviour diff (snapshot `mock/` not diffed).

*Replay artefacts: `qa/frontend/review/replay.mjs` (this repo). Raw replay log was kept
outside the repo at `/tmp/opencode/fe-analyze/replay.log` during the review.*
