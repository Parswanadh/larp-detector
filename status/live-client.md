# live-client status

## Goal
Live fact-checking during the realtime pitch: bouncer interjects mid-pitch in its own words on wrong/vague/impressive claims; advisory only (batch judge still decides). Fork work in frontend-wt/realtime (branch larp-realtime, local commits only); docs+qa in our repo.

## Done
- Fork `client/src/voice/liveFactCheck.ts`: pure state machine + thin HTTP I/O. Gates: ≥8 words, ≥3.5 s gap, 1 in flight, 2.5 s abort timeout; hold ≤6 s, cooldown 10 s, pause ≥0.8 s; fire = response.create(cue, ≤80 tokens); barge-in = response.cancel + output_audio_buffer.clear; fail-silent everywhere. `?livecheck=0` disables (default ON in realtime mode only).
- Fork `voice/realtime.ts` (additive): `buildPitchQuietUpdate` (server_vad + input transcription gpt-4o-mini-transcribe, create_response:false), `buildInterjectionResponseCreate`, `buildBargeInCancelEvents`, reducer actions for speech/response lifecycle. Test updated.
- Fork `hooks/useRealtimeVoice.ts` (minimal wiring): pitch-quiet update + setPitchActive at pitch start/end, transcript→factcheck, counters/latency (`transcript_to_cue_ms`, `cue_to_first_audio_ms`, `window.__realtime.liveCounters`), `Bouncer reacts…` label, dispose on unmount/stop. `useUnifiedVoice`: passthrough fields only.
- Fork commits (local, NEVER pushed): `d66eb4b` feat, `10b7f56` fix latency_ms preservation. Diff: 2 new files + small additive wiring.
- Our repo: `docs/frontend/LIVE-CLIENT.md`, `qa/frontend/live/{e2e.mjs,stub-factcheck.mjs}`.

## Verified (real)
- Unit tests: `node --experimental-strip-types --test src/voice/liveFactCheck.test.ts src/voice/realtime.test.ts src/voice/conversation.test.ts` → 24 pass. Re-run after fix → 14 pass (liveFactCheck+realtime).
- Build: `VITE_GAME_API_URL=/ npx --no-install vite build` OK (tsc skipped per home-tree @types gotcha).
- ONE real E2E run at 18:07 (before key spend limit): temp backend :8817 (live-server tree, real endpoint), built fork SPA, fake-mic wav. Realtime connected (mint→DTLS 2209 ms, first bouncer audio 3559 ms), topic via JSON (11 ms), pitch recorded + submitted **with video**, batch verdict ACCESS GRANTED 63 with door notes flagging the false claims, verdict voice cue spoken. `/factcheck` called once during pitch (`sent:1`; segment was looped-topic harness artifact). No interjection fired that run.

## Verified (stub) / NOT verified (key spend limit)
- NOT verified (spend limit from ~18:08, `api_key_spend_limit_exceeded`): interjection firing/spoken, `transcript_to_cue_ms` / `cue_to_first_audio_ms`, end-to-end wrong-fact→pushback latency, EXPECT=none run, mobile screenshot, mic-bleed contamination. Exact re-run commands in LIVE-CLIENT.md. No latencies invented.
- Stub: `qa/frontend/live/stub-factcheck.mjs` (contract shape) + STUB_FACTCHECK=1 route interception in e2e.mjs.

## Latencies
Measured real (run above): click→DTLS 2209 ms; start→first bouncer audio 3559 ms; topic-spoken→tool 525 ms. transcript→cue and cue→first-audio: NOT measured (no fire before spend limit).

## Contamination finding
Recorder uses local mic/camera stream only (remote audio never mixed); bleed only via speakers→mic. Mitigations shipped: fire only at pauses ≥0.8 s, never over speech, echoCancellation on. Whether bleed lands in judged transcript: NOT verified (see re-run commands).

## Requests
- persona-iter: enable input transcription + `[LIVE-CHECK:*]` handling in minted realtime instructions/config too (client already updates at pitch start).
- ui-sonnet: merge fork branch `larp-realtime` last; default voice mode is yours (unchanged here). `liveReacting`/`liveCounters` exported from useUnifiedVoice if UI wants a badge.
- integrator: re-run real E2E after spend limit raised (commands in doc).

## Offline verification (done after PR opened)
- `qa/frontend/live/fake-server.mjs` (real createServer + createFakeDeps, fork dist on :8827) + `offline-e2e.mjs` (mocked RTCPeerConnection/DC): **PASS both runs**. False-fact: factcheck×2, fired=1 challenge, caption+label during recording, video uploaded, verdict shown; transcript_to_cue_ms=802 (pause gate), cue_to_first_audio_ms=81 (mock — wiring proof only). Correct-only: sent=1 fired=0. Screenshot inspected (Bouncer reacts… label, REC still running).
- Real OpenAI cue→audio latency + contamination remain NOT verified (spend limit); re-run commands in LIVE-CLIENT.md.

## Next
Re-run real E2E post-limit; update numbers. ui-sonnet merges fork `larp-realtime` (d66eb4b + 10b7f56).
