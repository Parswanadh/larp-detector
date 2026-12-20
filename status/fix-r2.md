# fix-r2 status

## Goal
Fix R2-01 (delete duplicated `pickBandLocal`; single band implementation from `server/scoring/decide.js`) and R2-02 (watchdog so a stuck `processing` session reaches a terminal state) per `docs/CODE-REVIEW-2.md`. Small/safe for the live demo.

## Done
- R2-01: deleted `pickBandLocal` from `server/game/pipeline.js`; `server/game/routes.js` now imports `pickBand` from `../scoring/decide.js` and uses it for the fallback band. Un-todo'd the R2-01 qa/review2 test with explicit expected bands (assertions not weakened).
- R2-02: sweeper watchdog in `sweepNow()` (runs before the expired-session sweep): a `processing` session with no live job (`!queue.has(id)`) that is past its claim-extended `expires_at` OR whose `updated_at` is older than `stuckProcessingMs` is marked `error` with `GENERIC_ERROR`, `larp_clip_path` cleared, `jobStage` removed, and temp files deleted via `removeSessionFiles`. Live queued/running jobs are never touched. Default `stuckProcessingMs = max(JOB_TIMEOUT_MS*3, 5 min)`, env-tunable via `STUCK_PROCESSING_MS` (documented in `docs/DEPLOY.md`). Already-expired stuck rows are then reaped by the existing expired-error sweep in the same pass.
- Job `finally` robustness: `removeFile` is initialised to `removeFileLocal` before the job `try` (resolver assignment moved inside), so cleanup cannot fail on an uninitialised remover; `saveBody` resolution moved inside the post-claim `try` so a resolver failure also rolls back the claim to `topic_done`.
- Marked R2-01/R2-02 FIXED in `docs/CODE-REVIEW-2.md` (status lines only).
- Un-todo'd: R2-01 and R2-02 tests in `qa/review2/review2.test.mjs` (both pass; no assertions weakened). Remaining todos are R2-04/R2-05/R2-06 (out of scope).

## Decisions (and why)
- Stuck condition is `expires_at < now OR updated_at < now-stuckProcessingMs`: claim extends `expires_at` by the 30-min session TTL (far above the 2-min job deadline), so an expired `processing` row is certainly stuck; the `updated_at` cutoff covers rows whose expiry was extended manually. Both gated by `!queue.has(id)` so live jobs are safe.
- Did not touch `contracts/*`, `accessFor`, or other R2 findings — keep the change small for the live demo.

## Verification
- `node --test "qa/review2/*.test.mjs" "qa/review/*.test.mjs" "qa/chaos/*.test.mjs" "server/game/*.test.js"` → 95 tests, 91 pass, 0 fail, 4 todo (pre-existing R2-04/05/06 + 1 elsewhere).
- `node --test contracts/openapi.test.mjs` → 14/14 pass.
- `npm test` → 367 tests, 367 pass, 0 fail.

## Next
- Integrator: review + merge PR. Optional follow-ups unchanged: R2-03..R2-10.
