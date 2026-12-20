# sarvam-voice status

## Goal
Funny bouncer voice/personality, lowest-latency continuous streaming TTS, and a latency checker. Sarvam key verification, streaming providers (OpenAI+Sarvam), fuzzy persona scenarios, whole-loop latency checker, provider shoot-out. Stock preset voices only — no real-person voice cloning/impersonation (absolute rule honoured; comedy is an original fictional character).

## Done
- `server/voice/tts-sarvam.js`: Sarvam Bulbul HTTP-stream provider (`POST /text-to-speech/stream`, `api-subscription-key` header, key from `SARVAM_API_KEY[_FILE]` at runtime, never logged). Defaults: model `bulbul:v4-flash`, speaker `dev_en_conversational`, lang `en-IN`, codec `linear16`, 24000 Hz, pace/pitch envs clamped.
- `server/voice/tts.js`: `TTS_PROVIDER=openai|sarvam|auto` (default `openai`, unchanged legacy behaviour). New `synthesizeStream(text,{signal,onMeta}) -> AsyncIterable<Uint8Array>` for both providers; `synthesize()` backward compatible (MP3 Buffer, existing tests pass). Hard first-byte/total timeouts, abort-on-disconnect frees upstream, complete-audio LRU cache keyed (provider scope, codec, sample rate, text). `auto`: Sarvam first with 1500 ms first-byte budget, OpenAI fallback **only before first byte**, then 503 `tts_unavailable`.
- `server/voice/speak-handler.js`: chunked streaming response (headers on first chunk, `Server-Timing: tts-ttfb`, `X-TTS-Provider`, `X-Audio-*`, `X-Accel-Buffering: no`, `Cache-Control: no-store`, no Content-Length/compression, ~4–8 KB writes, provider meta sanitised, 503 before first byte). `server/voice/metrics.js`: `record/snapshot/resetMetrics` (+ wiring for `GET /api/admin/latency` in WIRING.md).
- `web/play/stream-player.js` + `play.js` wiring: PCM→WebAudio gap-free scheduling (~100 ms jitter, analyser for orb), AAC/MP3→MSE when supported else retained-blob playback, pre-audio failure→existing blob path→browser speech. `window.__latency.ttsFirstAudioMs` / `tts_first_audio_ms` added; dynamic import degrades gracefully if host lacks the file.
- Persona: 3 original-character scenarios in `docs/voice/scenarios/` (Regional Manager of the Door/Bazza main; Door Wellness Guru; Over-Prepared Bouncer Intern) with style guidance inside `character_card`/`script` (the fields `personaStyle()` in `lines.js` actually reads), all 6 template bands. `import.mjs` (token-file arg, idempotent POST→PUT, prints ids only) verified twice against temp server (2nd run exercised PUT path).
- `ops/latency-check.mjs` + `ops/latency-budgets.json`: whole-loop checker (session→greeting TTFB→topic upload/text→reply TTFB→submit→verdict text→verdict TTFB), p50/p90/max table, JSON for CI, `--strict` non-zero on missed budget, cached clips via args/env.
- `qa/latency/tts/probe.mjs` + `RESULTS.md`: real shoot-out, 10 runs/config.
- Humour validation: 20 lines generated via real `lines.js` for 5 topics; judgement + 10 samples in `docs/voice/SAMPLES.md`.
- Docs: `docs/voice/README.md`, `WIRING.md` (exact routes.js patch, NOT committed — see Decisions), scenarios, `SAMPLES.md`.

## Real numbers
- Sarvam key: **WORKS**. `bulbul:v4-flash` / `dev_en_conversational` / `en-IN`. Probe (n=10, fresh client): stream PCM first-byte p50 **154 ms**, p90 236 ms, total p50 466 ms; REST base64 first-byte(headers) p50 515 ms. OpenAI pcm stream first-byte p50 737 ms (1/10 transient fail, follow-up 6/6 OK 631–1373 ms), MP3 whole-file total p50 1164 ms. Full table: `qa/latency/tts/RESULTS.md`.
- Via temp server :8808 (TTS_PROVIDER=auto, WIRING patch applied LOCALLY then reverted): greeting speak first byte 169–279 ms (p50 199 ms), headers `audio/pcm`, `X-TTS-Provider: sarvam`, chunked, cache-hit first byte 8 ms.
- Whole-loop `ops/latency-check.mjs --runs 5` vs :8808: greeting TTFB PASS (199/279 vs 1000/2000); topic_reply_ttfb p50 2665 FAIL vs 2500 (p90 2877 PASS vs 4000 — topic text itself ~2.47 s, judge/STT-bound, TTS adds ~200 ms); verdict_text p50 11091 FAIL vs 7000/11000 (judge-bound, one 20 s outlier). Exit 0 without `--strict` (by design); JSON saved during run.
- Playwright Chromium (fake-media flags, throttled same-origin PCM stream serving the actual `stream-player.js` bytes): **first audio 151 ms < download complete 819 ms**, analyser OK, ctx running. MSE in this Chromium: `audio/mpeg` true, `audio/mp4;aac` true.
- Tests: `env -u OPENAI_API_KEY npm test` → exit 0, **496 tests, 492 pass, 0 fail, 4 todo** (pre-existing qa/review2 todos). New: `server/voice/tts-stream.test.js` (11), `qa/play/stream-player.test.mjs` (3), `ops/latency-check.test.mjs` (2).

## Decisions (and why)
- HTTP-stream (not WebSocket) for Sarvam: utterances are complete lines known up front; one POST, raw chunked bytes, trivial abort; WS saves a handshake only for LLM-token streaming we don't do. Documented in README.
- PCM/`linear16` @24 kHz as default stream format: measured fastest first byte both providers, WebAudio-schedulable without container parsing, identical format across providers makes auto-fallback transparent. Bandwidth (~48 KB/s) is fine for ≤25-word lines; cache byte-cap bounds memory.
- `TTS_PROVIDER` default stays `openai`; `auto` is opt-in until integrator flips it (Sarvam proven working here, but default change is integrator's call).
- routes.js patch applied **only locally** on :8808 for measurement, then `git checkout -- server/game/routes.js` — verified clean in `git status`. Committed artefact is `docs/voice/WIRING.md`.
- Persona guidance lives in scenario fields because `personaStyle()` caps at 1200 chars and reads only character_card + intro/ask_topic; no server change needed.

## Requests to others
- integrator/rt-server: apply `docs/voice/WIRING.md` §1 (streamSpeak import + speak block, keeps legacy path for synthesize-only fakes) and optionally §2 (metrics endpoint) + stream-cache warming note.
- e2e owner: `scripts/fake-backend.mjs` — add `'/play/stream-player.js'` to STATIC and expose `X-TTS-Provider/X-Audio-*` (1–2 lines, exact text in WIRING.md §3). Play page works without it (blob fallback), but offline e2e then exercises the real player.
- fe-host: none blocking; static server already serves `web/play/stream-player.js` (verified via :8808) and CSP allows same-origin fetch/media.

## Next
- Integrator flips `TTS_PROVIDER=auto` in prod env after wiring; re-run `ops/latency-check.mjs --strict` against tunnel URL.
- Tune Sarvam speaker by ear (only stock presets; `dev_en_conversational` default is unlistened-to in this session — no audio audition was possible headless).
- Judge latency (verdict_text ~11 s p50) is the remaining budget miss — owned by judge-latency, not TTS.
