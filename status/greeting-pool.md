# greeting-pool — status

## Goal
`POST /api/sessions` must return in ≤150 ms p50 (DB insert only) instead of generating the greeting inline (~2.3 s), while greetings stay generated and varied — via a per-scenario background greeting pool.

## Done
- `server/voice/greeting-pool.js` (new): in-memory per-scenario pool of pre-generated greetings using the existing `generateGreeting` (fast model, same persona prompt), global generation concurrency ≤2, hard 2.5 s per-call timeout, take-one-then-refill, jittered exponential backoff on errors, never throws, never logs line text/secrets. Pooled lines are re-cleaned (`cleanLine`, caps), the deterministic fallback template is never pooled, duplicates of pooled/previous picks are rejected, memory bounded (size clamped to 24).
- `GREETING_POOL_SIZE` env (default 6, 0 = disabled ⇒ legacy inline behaviour unchanged), wired through `server/index.js` opts pass-through (start/stop only) and `server/game/routes.js`.
- `POST /api/sessions`: pool take (random, no repeat of previous pick for that scenario) → stored in `session_lines` exactly as before (`speak {kind:'greeting'}` unchanged); empty pool ⇒ `fallbackGreeting` template (`script.intro + script.ask_topic`) + background refill; response shape unchanged.
- Warm-up at server start for all enabled scenarios (background, never blocks listen); admin scenario POST warms new scenarios, PUT reconciles by persona hash (name / character card / `script.intro` / `script.ask_topic` + `GREETING_PROMPT_VERSION` exported from `server/voice/lines.js`): persona edits and `enabled:false` invalidate + refill, template/mission-only edits keep the pool. (No DELETE-scenario route exists in `routes.js`; PUT disable is the path — pool `invalidate(id)` is ready if one is added.)
- TTS pre-synthesis: pool `onWarm` hook in routes calls the existing TTS `synthesize()` (sarvam-voice's `tts*.js` untouched), so pooled greetings are cache hits on speak.
- `server/game/fakes.js`: fake greetings now rotate 8 distinct lines (offline pool fills behave like the real model).
- Tests: `server/voice/greeting-pool.test.js` — 14 tests (fill/refill/consume, no-repeat, empty-pool fallback + background refill, edit/prompt-version invalidation, disabled excluded, errors/hangs/junk never throw or block, concurrency cap ≤2, size-0 legacy, memory bounds, onWarm) + HTTP integration (cold fallback fast, pooled speak, admin PUT/POST hooks, hanging generator).
- Docs: `contracts/voice-api.md` pool note, `docs/DEPLOY.md` `GREETING_POOL_SIZE` env row (incl. cost trade-off), `qa/latency/greeting/measure.mjs` (args-only) + `RESULTS.md`.

## Real numbers (before/after, :8809, real AI, fresh DBs — see qa/latency/greeting/RESULTS.md)
- `POST /api/sessions` ×20, velvet-rope: pool-off **p50 1790 ms / p90 1940 ms** → pool-on **p50 10 ms / p90 12 ms** (paced 2 s; burst run p50 7 ms / p90 8 ms but drains to template fallback — see RESULTS caveat).
- Pool full at startup: velvet-rope ready (6) **~31 s** after launch (concurrency 2 across 6 enabled scenarios); health answers in ~1 s meanwhile.
- `speak {kind:'greeting'}` on a fresh session: pool-off 1162 ms → pool-on **9 ms** (200, audio/mpeg, cache hit).
- Variety: 12 distinct of 20 in both modes for velvet-rope (model is repetitive for this persona); no consecutive repeats pool-on. Sample pool-on: "Darling, hold up at the velvet rope. What's your topic, darling?" / "Darling, hold up. Nobody slips past my velvet rope without a story. What's your topic, darling?" / "Darling, hold up at the velvet rope. What's your topic?"

## Decisions (and why)
- In-memory only, no persistence: restart re-warms in ~30 s/scenario; greetings are cheap, ephemeral flavour text — a DB table would add migration/invalidation surface for no latency gain.
- Pool treats a generated line equal to the deterministic fallback as a generation failure (backoff, not pooled): `generateGreeting` returns the fallback on any error/junk, and pooling it would fill the pool with template repeats and hide outages.
- Consecutive-duplicate cap (3) then backoff: a deterministic generator must not spin the fill loop; retries space out exponentially.
- Legacy `warmOnce` per-create call now runs only in pool-off mode (pool generation already keeps the fast model warm).
- Default size 6, hard cap 24: 6 ≈ a few minutes of arrivals per scenario before refill matters; cap bounds memory under a fat-fingered env.

## Requests to others
- `sarvam-voice` (tts owner): no change requested — pool warming uses existing `synthesize()` cache + in-flight dedupe. Optional future: a dedicated `warm(text)` alias would make intent explicit; not needed for correctness.
- Integrator: if a DELETE /api/scenarios/:id route is ever added, call `greetingPool.invalidate(id)` there (one line in routes.js).

## Next
- Integrator merge + full-suite confirmation. Optional follow-ups: pace-aware pool sizing (raise `GREETING_POOL_SIZE` for venue bursts), expose pool stats on an admin-only route if ops wants visibility (not added: health shape is contract-fixed with `additionalProperties:false`).

## Verification
- `env -u OPENAI_API_KEY node --test server/voice/greeting-pool.test.js` — 14 pass.
- `env -u OPENAI_API_KEY npm test` — 535 tests, 531 pass, 0 fail, 4 todo (pre-existing qa/review2 todos); includes `contracts/openapi.test.mjs`.
- Real measurement on :8809 as above; server killed after, :8787 untouched.
