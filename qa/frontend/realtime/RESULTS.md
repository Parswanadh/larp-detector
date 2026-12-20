# Realtime frontend E2E — real run results (2026-12-20)

Driver: `e2e.mjs` (this dir). Playwright Chromium with fake media
(`--use-fake-ui-for-media-stream --use-fake-device-for-media-stream
--use-file-for-fake-audio-capture=<wav> --enable-unsafe-swiftshader
--use-gl=swiftshader --ignore-gpu-blocklist
--autoplay-policy=no-user-gesture-required`), `?lite=1&debug=1`.
Fake-mic wav: 0.5 s silence + `topic.mp3` (2.4 s) + 6 s silence +
first 14 s of `expert.mp3` + 6 s silence (`/tmp/opencode/fe-realtime/fake-mic.wav`, 28.9 s; loops in Chromium).
Backend: this worktree on `:8811`, `FRONTEND_DIR=<fork dist>`, key from file
(never printed), own DB/media under `/tmp/opencode/fe-realtime/`.
Build: `vite build` in the fork worktree (see REALTIME.md for the tsc caveat).

## Run 1 — CSP blocks OpenAI → automatic pipeline fallback (desktop)

Backend started **without** `FRONTEND_CONNECT_SRC_EXTRA`: the page CSP
`connect-src 'self'` refused `POST https://api.openai.com/v1/realtime/calls`.
Result: mint 200, SDP fetch refused (`Failed to fetch`), wrapper fell back to
pipeline automatically (`mode=pipeline`, badge `FALLBACK: FAILED TO FETCH`),
and the pipeline completed the whole game: audio topic 200, video pitch
(`video/webm;codecs=vp8,opus`) 202, **ACCESS GRANTED 65/50**, zero page errors
(2 console errors were the CSP refusals themselves). This is the fallback
demonstration: realtime failure ⇒ pipeline, same session, no user action.

## Run 2 — realtime full flow (desktop 1280×800)

Backend restarted with `FRONTEND_CONNECT_SRC_EXTRA="https://api.openai.com wss://api.openai.com"`.
All checks pass, zero console/page errors:

- `POST /realtime` 200 → SDP `POST https://api.openai.com/v1/realtime/calls` **201** → DTLS connected (2729 ms from encounter start).
- Bouncer speaks first (caption "BEEP. UNIT BOUNCER 7 ACTIVE. HUMAN DETECTED. Name your topic for analysis."), player caption "Large language models."
- `set_topic` fired; client `POST /topic {"topic":"large language models","source":"realtime"}` → **200** (Server-Timing total 6 ms).
- `start_pitch` fired; pitch recorded locally and uploaded as `video/webm;codecs=vp8,opus` → 202.
- Verdict from server: **ACCESS GRANTED, score 64, needs 50** (score ring rendered); `voice_cue` sent to the model and spoken (`larpEndToVerdictAudioMs` step present; final caption "Yeah, I hear you. You've got the topic down—now share your next pitch on it." was the pre-verdict turn, verdict announcement followed the cue).
- Latency steps: clickToDtlsConnectedMs 2729, startToFirstBouncerAudioMs 3862, topicSpokenToToolCallMs 480, toolToTopicPostMs 16, toolToFirstReactionAudioMs 945, larpEndToVerdictTextMs 8368, larpEndToVerdictAudioMs 9094.

## Run 3 — realtime full flow (mobile viewport 390×844)

All checks pass, zero console errors. **ACCESS GRANTED 61/50.**
Steps: clickToDtlsConnectedMs 1966, startToFirstBouncerAudioMs 2968,
topicSpokenToToolCallMs 796, toolToTopicPostMs 12,
toolToFirstReactionAudioMs 1613, larpEndToVerdictTextMs 8306,
larpEndToVerdictAudioMs 8461. Screenshot looked at: verdict + score ring
render correctly; the `?debug=1` overlay overlaps text on 390 px (pre-existing,
debug-only).

Screenshots: `/tmp/opencode/fe-realtime/run1-*`, `run2-encounter.png`,
`run2-verdict.png`, `run3-mobile-verdict.png` (run2/run3 looked at).

## Not verified

- Real 3D scene walk-to-rope (automation used `?lite=1`).
- `?voice=pipeline` forced run and `REALTIME_ENABLED=0` auto-fallback run as
  separate executions (auto-fallback was instead demonstrated by run 1's CSP
  failure; forced-pipeline is the pre-existing hook path, unit-tested mode
  selection in `realtime.test.ts`).
- Human-perceived audio quality with a real microphone/speakers (fake device).
