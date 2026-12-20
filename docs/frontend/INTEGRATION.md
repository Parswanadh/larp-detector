# Frontend integration — conversational voice client (fe-integrate)

The user's React frontend (`/home/parshu/projects/frontend-fork`, repo
`SriramDarla/localhost.git`, branch `larp-integration`) was ported from
button-driven recording to the hands-free conversational flow in
`contracts/voice-api.md`, following the reference implementation in
`web/play/**`. The 3D nightclub scene, visual identity and copy tone are
unchanged; the legacy Socket.IO prototype (`client/src/voice/useBouncerVoice.ts`)
was verified dead code (no imports) and left untouched.

## What changed (4 commits on `larp-integration`, patches in `patches/`)

1. **API base + types + `speak()`** — `VITE_GAME_API_URL` now uses `??` so an
   explicitly EMPTY value means same-origin (unset still falls back to the mock
   at `http://localhost:8794`); documented in `client/.env.example`. Types gained
   optional `greeting`, `score`, `required` (tolerant of old backends).
   `api/sessions.ts:speak()` fetches server-held TTS audio and throws a typed
   `TtsUnavailableError` (`tts_unavailable` on 503) so callers fall back to
   browser speech. `Server-Timing` is parsed (`onMeta`) on every request.
   Judging poll: first poll 500 ms, then ~700 ms, honouring `Retry-After` on 429.
2. **Pure conversation module** — `client/src/voice/conversation.ts`: typed port
   of `web/play/flow.js` (state machine, adaptive-noise-floor VAD, poll schedule,
   Server-Timing, filler selection, score-ring helpers) with unit tests in
   `conversation.test.ts` (10 tests: VAD synthetic samples, flow transitions,
   fallbacks). Also: low-bitrate video clip recorder (`recordVideoClip`,
   ~250 kbps video / 32 kbps audio) and camera+mic acquisition (`requestMediaStream`,
   ≤320×240, audio-only fallback).
3. **Hands-free hook** — `client/src/hooks/useConversationalVoice.ts`: plays the
   greeting via `/speak` (≤3 s wait → browser speechSynthesis → captions),
   opens the mic only after the bouncer finishes (no echo), VAD-ends the
   topic clip (~1.2 s silence after ≥0.4 s speech, 15 s cap, nudge after 8 s
   silence, tap-to-talk after 2 nudges), uploads the AUDIO-ONLY topic clip
   (~32 kbps) the instant VAD ends, speaks `bouncer_line` via
   `/speak {kind:'topic_reply'}`, then records the LARP as VIDEO+AUDIO
   (ends on ≥2.5 s silence after ≥5 s speech / "I'm done" / 120 s cap),
   submits, plays judging filler from `scenario.script.judging_lines`/
   `thinking` while the existing poller judges, then speaks the verdict via
   `/speak {kind:'verdict'}`. Session is pre-created in parallel with the
   briefing (greeting ready before the encounter); greeting TTS is preloaded.
   Manual buttons remain as fallback. Access is NEVER decided client-side.
4. **UI** — animated score ring (`score` vs `required` + generated
   `review_line`, highlights kept, server-only ACCESS GRANTED/DENIED), clear
   state label (bouncer talking / your turn / pitch time / thinking…),
   mirrored camera preview with REC ring + one-line privacy note ("the server
   extracts the audio and never stores or sends the video to a model"),
   `?debug=1` latency overlay (also `window.__latency`), `?lite=1` skips the
   3D canvas (tests only), `?fast=1` shortens VAD patience (tests only),
   `prefers-reduced-motion` support, aria-live state labels. No `innerHTML`
   for server text anywhere.

## How to run / host

```bash
cd frontend-fork/client
# mock backend (default): leave VITE_GAME_API_URL unset
npx --no-install vite build          # or: npx --no-install vite (dev)
# same-origin deployment (our server hosts the build): VITE_GAME_API_URL=  (empty)
# cross-origin local dev: VITE_GAME_API_URL=http://127.0.0.1:8806 + backend CORS_ORIGINS=http://127.0.0.1:5180
```

Our backend does not yet host the built client (`FRONTEND_DIR` from `fe-host`
had not landed on `origin/main` at integration time); until it does, serve
`dist/` with any static server and point `VITE_GAME_API_URL` at the API, or
build with `VITE_GAME_API_URL=` once same-origin hosting lands.

## Verification (real, 2026-12-20)

| Check | Result |
|---|---|
| `node --experimental-strip-types --test src/voice/conversation.test.ts` | 10/10 pass |
| `tsc -p client/tsconfig.json --noEmit` (touched files) | clean; 23 pre-existing errors in untouched legacy pages (`LobbyPage`, `ResultsPage`, `RoleAssignmentPage`, `multiplayer/`, dead `useBouncerVoice.ts` — missing `@the-tavern/shared` workspace link in this clone) and broken `@types/request` stub for the default implicit-types run |
| `vite build` | OK — JS 1,124.69 kB (gzip 319.32 kB), CSS 28.53 kB (pre-existing chunk-size warning; Three.js) |
| Playwright E2E vs temp backend :8806, fake mic wav (`topic.mp3` + 3 s silence + `expert.mp3` + silence), `?lite=1&fast=1&debug=1` | PASS both runs: greeting spoken/captioned, topic uploaded `audio/webm;codecs=opus`, pitch uploaded `video/webm;codecs=vp8,opus`, ACCESS GRANTED with score ring rendered, zero console/page errors |
| Screenshots | `/tmp/opencode/fe-integrate/shot-encounter.png`, `shot-verdict-desktop.png`, `shot-verdict-mobile.png` (looked at; debug overlay overlaps buttons on 380 px only in `?debug=1`) |

### Measured latencies (client-side, `window.__latency`)

| Step | Run 1 | Run 2 | Target (voice-api.md) |
|---|---|---|---|
| Start → first bouncer audio | 809 ms | 862 ms | ≤2.0 s p50 |
| Topic upload | 2922 ms | 2566 ms | — |
| Topic clip end → reply audio start | 4763 ms | 4008 ms | ≤2.5 s p50 (missed; see below) |
| LARP end → verdict text | 7595 ms | 18893 ms | ≤7 s p50 (variance high) |
| LARP end → verdict audio | 9098 ms | 20712 ms | — |

Topic-reply latency is dominated by server topic extraction (Server-Timing
recorded in the debug overlay); the second judging run was slower (model/queue
variance). Client-side waits were removed (500 ms first poll, parallel session
pre-create, preloaded greeting); remaining latency is server/model time.

## What's not done

- Real 3D scene was not driven in automation (`?lite=1`); walk-to-rope in the
  full scene needs a human/manual pass.
- Upload byte sizes were asserted by content-type + server acceptance
  (Playwright `postDataBuffer` is null for blob fetches), not byte counts.
- `window.__latency.ttsMs` stayed empty in E2E because TTS came from the
  preload cache path; steps above are the measured client timings.
- Pre-existing tsc errors in legacy multiplayer pages (above) — frontend team
  should link/build `@the-tavern/shared` or drop those pages.

## How to upstream

The fork's push URL is disabled by design. The user can either push
`larp-integration` themselves, or apply the patches in this directory to a
fresh clone of `SriramDarla/localhost`:

```bash
git am docs/frontend/patches/*.patch
```
