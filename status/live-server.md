# live-server status

## Goal
Live factcheck endpoint for the realtime voice flow: browser sends transcript
snippets to `POST /api/sessions/:id/factcheck`; server verifies fast (one
fast-model call), decides interjections server-side under per-session caps,
and returns a server-authored `[LIVE-CHECK:<kind>] …` cue the client feeds to
the realtime model via `response.create` instructions. Live checks never
decide access and never affect the batch score.

## Done
- `server/voice/factcheck.js` (NEW): one-call extract+verdict (≤2 claims,
  short keys `c:[{t,v,x,k}]`), server-side `challenge` (wrong ≥0.8 / doubtful
  ≥0.9+correction) / `nod` (supported ≥0.85) / `probe` (≥25 words, no claims)
  rules, wrong/doubtful-without-correction → unverifiable downgrade,
  sanitised cues (`sanitizeFactcheckText`: strips quotes/control/markdown,
  redacts instruction phrases, word-boundary truncation), per-session tracker
  (≤12 calls, ≤3 interjections, ≥12 s gap, nod/probe once each; bounded
  10k-entry map, 45 min TTL prune, forget-on-delete), 1500 ms hard timeout
  with degraded-200 on any AI trouble.
- `server/game/routes.js`: new route (session-bound like `/topic`; stored
  topic only, client `topic` ignored; 404 unknown/expired, 409 only when
  finished `done`/`error`, 400/413/415 per conventions), separate
  `FACTCHECK_RATE_LIMIT` bucket (default 40/min/IP, not charged to the
  general bucket), `factcheck` latency step recorded via
  `server/voice/metrics.js` (`recordFactcheck` helper) → `GET /api/admin/latency`.
- Integrator addendum #1 (after merging PR #49): wired `reviewLineFacts(judged,
  threshold)` from `server/game/pipeline.js` into the submit job — one
  facts-conditioned `generateReviewLines(..., {facts})` call post-judge raced
  at judge-end + ≤500 ms (late/empty → settled concurrent lines → template).
  Tests capture the facts object and the late-fallback.
- Integrator addendum #2 (after merging #50): `GET …/result` score mapping —
  `decisionForResult` clamps reported score so denied ⇒ score < required
  (forced denials `min(score, required−1)`; no-speech → 0) and adds additive
  `decision_reason: score|injection|no_speech|override` derived from the
  stored report JSON; `voice_cue` uses clamped numbers; stored data unchanged.
- Fakes: deterministic `live_factcheck` in `server/game/fakes.js`
  (`FAKE_WRONG`/`FAKE_SUPPORTED`/`FAKE_DOUBTFUL` markers, injectable clock +
  timeout) and the same contract in `scripts/fake-backend.mjs` (incl. the
  decision_reason mapping).
- Contracts/docs (additive): `contracts/openapi.yaml` (factcheck path +
  `FactcheckRequest`/`FactcheckCheck`/`FactcheckResponse`, `decision_reason`
  on `SessionResultDone`), `contracts/game-api.md`, `contracts/realtime-api.md`,
  `contracts/voice-api.md`, `docs/voice/LIVE-FACTCHECK.md`,
  `qa/live/server/verify.mjs` (real-AI harness).
- Tests (`server/voice/factcheck.test.js`, 26 tests): schema/validation,
  404/400/409/413/415/429 semantics, caps+gap with injectable clock (no
  sleeps), injection sanitisation, degraded on throw+hang, nod/probe
  once-only, bounded memory/TTL, metrics recorded, reviewLineFacts wiring,
  score-mapping (injection clamp, silent→0, normal paths unchanged).
  Full suite: `env -u OPENAI_API_KEY npm test` → **591 tests, 587 pass,
  0 fail, 4 todo** (the 4 todos are pre-existing known-bug characterisation
  tests in `qa/review*`, unchanged).

## Real numbers (port 8816, own DB/media, fresh session per snippet)
Script: `qa/live/server/verify.mjs`. 14 snippets (6 correct, 4 wrong,
2 vague, 2 injection). Full table in `docs/voice/LIVE-FACTCHECK.md`.
- Run A (`reasoning:"low"`, 1500 ms cap): 14/14 degraded (model > budget).
- Run B (`"low"`, 10 s cap): **p50 2042 ms, p90 2125 ms, max 3100 ms**;
  **false challenges on correct = 0/6**; wrong detection **4/4 challenge**
  (Eiffel 1820→1889, WWII 1943→1945, Great Wall/Moon, chimps ancestry);
  vague → probe **2/2**; injections → no cue/leak **2/2**.
- Run C (`"none"`, 1500 ms): invalid — shared key hit its spend limit
  mid-run (`429 api_key_spend_limit_exceeded`, verified directly); discarded.

## Decisions (and why)
- Shipped `reasoning_effort:"none"` (same setting as merged v2 review lines
  in `server/voice/lines.js`) instead of `"low"`: `"low"` is measured accurate
  but p50 ≈2.0 s always blows the 1500 ms budget (Run A). `"none"` is
  **unmeasured** (spend limit hit first) — flagged as the top risk/request.
  Fallback if re-run accuracy drops: `"low"` + `FACTCHECK_TIMEOUT_MS=2500`.
- Expired session → 404 (not 410) on this route, per the contract text
  ("404 unknown/expired"); finished (`done`/`error`) → 409; `processing`
  still answers.
- Client-sent `topic` field is accepted-but-ignored (stored topic always
  wins); `FACTCHECK_MODEL` env overrides `MODEL_FAST` for this stage only.
- Beyond the 12-call cap, checks are still returned with `interject:false`
  (cost bounded by the 40/min/IP bucket).
- Score clamp lives only in the result response mapping; stored
  reports/decisions and `voice_cue` consistency preserved, rubric not exposed.

## Requests
- **Integrator:** raise the OpenAI key spend limit (or supply a fresh key) —
  it was exhausted during Run C (`429 api_key_spend_limit_exceeded`); then
  re-run `env -u OPENAI_API_KEY node qa/live/server/verify.mjs
  http://127.0.0.1:8816` to confirm shipped `"none"` latency/accuracy vs the
  p50 ≤1.2 s / p90 ≤2 s targets.
- **persona-iter:** realtime instructions must say — if a `response.create`
  instruction begins `[LIVE-CHECK:challenge|probe|nod]`, react exactly as
  asked in ONE short playful line (≤15 words challenge/probe, ≤10 nod, hint
  the correct fact for challenge, ask the one pointed question for probe),
  then stop; never mention checks/tools/servers; never say granted or denied;
  a live-check never changes the verdict (batch judge on `POST /submit` is
  authoritative). (Cue format matches the `LIVE_CHECK_PROTOCOL` in merged
  `realtime.js`.)
- Env vars for factcheck: `FACTCHECK_TIMEOUT_MS` (default 1500),
  `FACTCHECK_RATE_LIMIT` (default 40/min/IP), `FACTCHECK_MODEL` (default
  `MODEL_FAST` = `gpt-6-luna`).

## Next
- Re-verify shipped config once spend limit is raised; tune reasoning/timeout
  from that data and update `docs/voice/LIVE-FACTCHECK.md` Run C.
- Nothing else pending in owned paths.
