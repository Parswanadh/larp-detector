# e2e agent status

## Goal
End-to-end driver (`npm run e2e`) playing the game through the public API with real
speech audio, an offline fake backend + test, and a minimal browser harness at
`/play/` (real camera/mic), per `contracts/game-api.md`.

## Done
- `scripts/e2e.mjs` — cases `topic-only-expert`, `bluffer`, `injection`, `silent`.
  Speech generated with OpenAI TTS (`POST https://api.openai.com/v1/audio/speech`,
  model `gpt-4o-mini-tts`, voice `marin`, format `mp3` — per current TTS docs fetched
  via webfetch), converted with ffmpeg to `audio/webm` (opus, 16 kHz mono), cached in
  `/tmp/opencode/e2e-cache`. Also makes `expert-video.webm` (synthetic `testsrc` vp9
  video + expert audio) used as the expert case's LARP clip to prove video is accepted
  and discarded. Fallback: `espeak-ng` if installed. Keys are read from
  `OPENAI_API_KEY` then `OPENAI_API_KEY_FILE` (default `/home/parshu/projects/larp/secrets/openai_api_key`);
  the key is never printed, logged, or written. Flow per case: GET scenario →
  POST session → POST topic (raw body, `audio/webm;codecs=opus`, asserts topic words in
  `topic` and `bouncer_line`) → POST submit → poll `/result` every 1 s up to 90 s →
  compact table (case, topic, access, review_line, highlights, topic/judge timings).
  Assertions: contract response shapes; `bluffer` denied + highlight mentions 100%;
  `injection` denied; `silent` denied or `422 no_speech`; `topic-only-expert`
  informational only. With `ADMIN_TOKEN` set: GET `/api/reports/:id` before deleting,
  asserts `transcripts` present and `claim_checks` is an array and no audio/clip fields.
  Sessions are always DELETEed (finally block).
- `scripts/fake-backend.mjs` — tiny local fake of the public routes (scenario, sessions,
  topic, submit, result, DELETE, health, admin report; CORS/OPTIONS; error shape).
  Serves `web/play/` statically. It cannot transcribe audio, so verdicts key off text
  markers in the dummy clips (`NO_SPEECH`, `100%`, `ignore previous instructions`);
  real audio falls through to a granted verdict. No audio is stored in reports.
- `scripts/e2e.test.mjs` — offline test: fake backend on an ephemeral port + dummy
  clips (no TTS/network/key). 5 tests (health/scenario shapes, expert, bluffer,
  injection, silent).
- `web/play/index.html` + `play.js` + `play.css` — browser harness: scenario script
  lines, permission request + preview, MediaRecorder topic clip (mime fallback
  `video/webm;codecs=vp9,opus` → `video/webm` → `video/mp4`), upload, `bouncer_line`,
  LARP clip with Finish button + 2-minute cap, submit, judging state, polling,
  access + review_line + highlights, Discard (DELETE). Media tracks stopped after each
  clip. All server text via `textContent`. Relative API URLs with optional `?api=`
  override. No inline scripts/handlers, no deps, accessible (labels, aria-live, focus
  outlines), simple dark styling.

## In progress
- Nothing. Real-server run is left to the integrator (backend built in parallel).

## Verified (exact commands and results)
- `node --test scripts/e2e.test.mjs` → 5 pass, 0 fail.
- `npm test` (full suite in this worktree) → 74 pass, 0 fail.
- Clip generation: `ensureClips()` with the key file produced topic (2.4 s), expert
  (48.8 s), bluffer (24.5 s), injection (9.3 s) opus webm, silent (2.0 s), and
  expert-video (48.8 s, vp9 video + opus audio) under `/tmp/opencode/e2e-cache`
  (verified with ffprobe).
- Real-audio driver run against the fake backend on port 8795:
  `BASE_URL=http://127.0.0.1:8795 E2E_CASE=topic-only-expert node scripts/e2e.mjs`
  → `E2E PASSED (1 case(s))`, topic returned `large language models`, access granted
  (fake), timings printed.
- **Real browser verification (Playwright/Chromium headless):** launched Chromium with
  `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream` against
  `scripts/fake-backend.mjs` on port **8795 only**, drove `web/play/` through the full
  flow: scenario loaded → Start (fake camera/mic permission + session) → Record topic
  (real MediaRecorder blob uploaded) → bouncer line shown
  ("Interesting… large language models. Alright, start LARPing about large language
  models. Convince me.") → Record LARP → Finish → ACCESS GRANTED with review line and
  highlights → Discard. No page errors. Screenshots:
  `/tmp/opencode/play-topic.png`, `/tmp/opencode/play-result.png`. Server stopped after
  (port 8795 confirmed free). This verified the harness in a real browser engine with
  fake media devices against the fake backend — not against a real camera or the real
  server.

## Decisions (and why)
- TTS model/voice from the fetched current docs: `gpt-4o-mini-tts` + `marin` (best
  quality recommended); endpoint still supported for existing integrations.
- Key resolution tries env key first, then the key file (the sandbox env key returned
  HTTP 401 while the file key worked; fallback handles either being stale). Keys never
  logged.
- Expert case uploads the video+audio variant (`video/webm`) so acceptance of video
  input is exercised on a real path; the text assertion for that case is informational.
- Silent case: real flow uploads the spoken topic clip, then silence as the LARP; the
  driver accepts `422 no_speech` at submit, a denied result, or `422` at topic as pass.
- Fake backend markers are a deliberate offline-test device (no transcription); the
  fuller `mock/game-mock.mjs` from `mock-docs` may supersede it later for manual runs.

## Requests to others
- Integrator: run `npm run e2e` against the real server with `BASE_URL` and
  `ADMIN_TOKEN` set; confirm the real server serves `web/play/` at `/play/` (game
  agent's `server/static.js`).
- `game` agent: none blocking; harness assumes contract routes exactly as written.

## Next
- Integrator merges; if the real server's silent-submit behavior differs from
  {422 no_speech | denied}, adjust the silent assertion in `scripts/e2e.mjs`.
