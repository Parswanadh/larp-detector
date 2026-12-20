# status/voice-wire

## Goal
Wire the left-as-patches voice work (streaming `speak`, stream-cache warming, rolling
latency metrics + admin endpoint, `TTS_PROVIDER` auto default), de-flake the R2-05
wall-clock race in `qa/review2`, and verify against real OpenAI + Sarvam on :8813.

## Done
- **Streaming speak** (`server/game/routes.js`): `POST /api/sessions/:id/speak` now uses
  `streamSpeak` when the resolved TTS has `synthesizeStream` (chunked, `Server-Timing:
  tts-ttfb`, `X-TTS-Provider`, `X-Audio-Codec`, `X-Audio-Sample-Rate`, no `Content-Length`);
  synthesize-only fakes keep the legacy buffered `audio/mpeg` path. Server-held-line rule,
  404 (missing session/line) and 503-before-first-byte semantics unchanged. Client abort
  aborts the upstream provider fetch (proven e2e).
- **Stream-cache warming**: new `warmSpeech()` drains `synthesizeStream` at every
  pre-synthesis site — greeting pool `onWarm`, session create, topic reply (audio + JSON
  paths), verdict — falling back to buffered `synthesizeSpeech` for non-streaming fakes.
- **Rolling latency metrics** (`server/voice/metrics.js`): bounded ring buffers
  (200/step, ≤128 sanitised step names, no ids/transcripts). Recorded in `routes.js`:
  `session_create_ms`, `topic_total_ms`, `topic_stt_ms`, `topic_llm_ms`, `topic_extract_ms`,
  `tts_ttfb_<kind>_ms` / `tts_total_<kind>_ms` (per-kind, via `streamSpeak` `kind` opt;
  buffered path too), `judge_queue_ms`, `judge_transcribe_ms`, `judge_judge_ms`,
  `judge_total_ms`, `time_to_result_ms`. Admin-only `GET /api/admin/latency` (Bearer,
  401 without) → `{window, steps:{<step>:{n,p50,p90,max}}}`. Legacy `snapshot()` shape kept.
  `GET /api/health` unchanged.
- **`TTS_PROVIDER` default → `auto` only if Sarvam configured** (`server/voice/tts.js`):
  explicit `opts.provider`/`TTS_PROVIDER` always wins; unset ⇒ `auto` (Sarvam first within
  the 1500 ms `SARVAM_FIRST_BYTE_BUDGET_MS`, then OpenAI, fallback only pre-first-byte)
  iff a Sarvam key resolves (option/provider/env/key file), else `openai`. Never fails
  startup when Sarvam is unconfigured. Envs documented in `docs/DEPLOY.md`.
- **Flaky test fixed deterministically** (`qa/review2/review2.test.mjs`): R2-05 no longer
  races `sleep(400)`; it uses Node mock timers (`setTimeout`+`Date`) with a forever-hanging
  fetch, flushes microtasks, ticks the fake clock 60 s, and asserts the promise still has
  not settled. Also replaced the two `sleep(300)`+`sleep(450)` judge-gate waits in the same
  file with controllable release gates. Stability proof: **30/30 runs under CPU load
  (4 busy loops) identical** — deterministic `todo` (the underlying R2-05 product bug,
  `setTimeout(Infinity)` clamp in `server/lib/ai.js`, is ai-client's; settled=`timeout`
  after the fake tick every time).
- **Docs/contracts** (additive): `contracts/openapi.yaml` (`/api/admin/latency`,
  `LatencySnapshot`/`LatencyStepSummary`, streaming note on speak) + one-line
  `ADMIN_PATHS` addition in `contracts/openapi.test.mjs`; `contracts/game-api.md`,
  `contracts/voice-api.md` notes; `docs/DEPLOY.md` Sarvam/`TTS_PROVIDER` envs + tunnel
  no-buffer verification procedure; `docs/API.md` speak line; `docs/voice/WIRING.md`
  marked APPLIED; `scripts/fake-backend.mjs` stream-player static + expose headers;
  `server/game/fakes.js` opt-in `ttsStreamChunks` fake.

## Real numbers (server on :8813, real OpenAI + Sarvam, `TTS_PROVIDER` unset ⇒ auto)
- Session create → `speak greeting` TTFB **5.7 ms**, total 6.4 ms (422,400 B PCM;
  greeting-pool/stream-cache warm), `Transfer-Encoding: chunked`, `X-TTS-Provider: sarvam`,
  `Server-Timing: tts-ttfb;dur=1`.
- `node ops/latency-check.mjs --base http://127.0.0.1:8813 --runs 5` (topic/expert clips
  from `/tmp/opencode/e2e-cache`; runs 3–4 hit the 20/min/IP expensive bucket → `speak
  HTTP 429`, so n=4/3):

  | step | n | p50 | p90 | max | budget p50/p90 | verdict |
  |---|---|---|---|---|---|---|
  | greeting_tts_first_byte_ms | 4 | 5 | 7 | 7 | 1000/2000 | PASS |
  | topic_reply_ttfb_ms | 4 | 2604 | 2913 | 2913 | 2500/4000 | FAIL (p50) |
  | verdict_text_ms | 4 | 8589 | 10595 | 10595 | 7000/11000 | FAIL (p50) |
  | verdict_ttfb_ms | 3 | 10350 | 10841 | 10841 | 9000/13000 | FAIL (p50) |

- Server-side admin metrics after those runs (`GET /api/admin/latency`): session_create
  p50 4 ms; greeting tts_ttfb 1 ms (cached); topic_reply tts_ttfb p50 156 ms (live Sarvam);
  topic_total p50 2439 ms (stt 571 + llm 1815); judge_queue ~0 ms; judge_transcribe p50
  1553 ms; judge_judge p50 4625 ms; judge_total p50 8137 ms; time_to_result p50 8142 ms;
  verdict tts_ttfb p50 241 ms. Consistent with known baselines (judge 8–11 s p50 on real
  clips; topic STT/LLM-bound ≈2.6 s) — budgets `verdict_text`/`topic_reply` p50 still miss.

## Decisions (and why)
- Endpoint shape `{window, steps:{n,p50,p90,max}}` per task spec; legacy `snapshot()`
  direct-map kept for existing `tts-stream.test.js` consumers (adds `n` alias only).
- `budgets` omitted from the latency response (optional in spec; budgets live in
  `ops/latency-budgets.json`, owned by ops).
- Default-auto detection reads the Sarvam key via existing `loadSarvamApiKey` at call
  time (same pattern as the provider itself); explicit env/option always wins so tests
  and deployments pin behaviour deterministically.
- R2-05 kept as a `todo` test: it now deterministically *demonstrates* the product bug
  (fake-clock tick → `timeout`) instead of flaking between pass/fail; fixing
  `server/lib/ai.js` Infinity handling is ai-client's path.

## Requests to others
- **ops**: `ops/latency-check.mjs` has no admin-metrics mode (checked — public API only).
  Add e.g. `--admin-token-file <path>` to fetch `GET /api/admin/latency` (Bearer) after
  the runs and print/merge the server-side steps. Also note 5 back-to-back runs trip the
  20/min/IP expensive bucket (`speak HTTP 429` on runs 3–4 above) — raise
  `EXPENSIVE_RATE_LIMIT` for checker runs or space them.
- **ai-client**: R2-05 product bug remains — `server/lib/ai.js` passes `Infinity`
  timeouts to `setTimeout` (clamped ≈1 ms). `qa/review2` R2-05 now proves it
  deterministically as a `todo`.
- **qa owners (fragile wall-clock races noticed, not mine to edit):
  `qa/chaos/chaos.test.mjs:188` (race vs `sleep(1200)`, stepTimeout 150 ms),
  `qa/chaos/chaos.test.mjs:507` (race vs `sleep(2000)`), `qa/review/logic.test.mjs:95`
  (race vs `sleep(400)`, timeout 80 ms — same pattern as R2-05),
  `qa/review/logic.test.mjs` several `sleep(450/500)` waits,
  `server/claims/index.test.js:433` `sleep(350)`. Fixed mine in `qa/review2/**`.
- **integrator**: after restarting the supervised server on :8787, verify the tunnel does
  not buffer `speak` (procedure added to `docs/DEPLOY.md` §"Verify the tunnel does not
  buffer streaming speak": loopback vs `https://localhost.parswanadh.dev` curl
  `time_starttransfer`). Local tunnels here point at the OLD supervised code, so this
  could not be tested pre-restart. Also flagging the one-line `ADMIN_PATHS` addition in
  `contracts/openapi.test.mjs` (contracts are integrator-owned; additive only).
- **fe-blank/fe-realtime**: streaming `speak` headers exposed to CORS
  (`X-TTS-Provider` etc. already in `Access-Control-Expose-Headers` from speak-handler).

## Next
- Integrator: restart supervised server with Sarvam envs set, run the tunnel TTFB check,
  watch `GET /api/admin/latency` during real play.
- Optional: teach `latency-check` the admin endpoint (ops), fix R2-05 in `ai.js`
  (ai-client) so the `todo` flips green, de-flake the qa/chaos + qa/review races above.

## Verification
- `env -u OPENAI_API_KEY npm test` → **553 tests, 549 pass, 0 fail, 4 todo**
  (includes `contracts/openapi.test.mjs` 16/16).
- `node --test "qa/latency/wire/*.test.mjs" server/voice/tts-stream.test.js` → 18/18
  (streaming e2e: chunk order, chunked, headers, abort-cancels-upstream, 503 pre-byte,
  cache-hit repeat, buffered legacy, metrics auth+shape; provider selection; bounds).
- R2-05 loop: `for i in $(seq 30)` under 4 CPU hogs → 30/30 deterministic todo, exit 0.
- Real :8813: see "Real numbers" above. Server stopped afterwards; :8787 untouched.
