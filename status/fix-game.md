# fix-game status

## Goal
Fix game-pipeline bugs from CODE-REVIEW (CR-01…19), CHAOS-REPORT (BUG-01…05) and load-QA
findings in owned paths only (`server/game/**`, `server/index.js`, `qa/{chaos,review}/**`,
contracts/docs), each with a regression test; keep `npm test` green.

## Done (ID → fix)
- **BUG-01 / CR-05** — submit claims atomically before any await:
  `UPDATE sessions SET status='processing', expires_at=?, … WHERE id=? AND status='topic_done'`,
  `changes===1` required (losers 409 `already_submitted`, body drained; save/enqueue failures
  roll back to `topic_done`, `503 busy` on queue full/closed). Claim_checks cleared before insert
  in the job txn as defence in depth. → 10 parallel submits = 1×202 + 9×409 (chaos + review tests).
- **CR-04** — topic commit is a conditional UPDATE (`status IN ('created','topic_done')`);
  `changes===0` rolls back (409) and never rewinds `processing`/`done`/`error`.
- **CR-03 / BUG-04** — startup recovery in `createGameHandler`: leftover `processing` sessions →
  `error` (generic message), temp files deleted, one count-only log line (no ids/PII).
  Verified by review + chaos restart tests (two instances, one DB file).
- **CR-06** — `done` with no report row → `404 not_found`, never `processing`; sweeper also
  deletes past-expiry `done` orphans with no report.
- **CR-07** — sweeper and `requireSession` never expire/delete `processing` (or queue-active)
  sessions; submit extends `expires_at` by the session TTL. Sweeper is now a targeted
  `WHERE expires_at < ? AND status IN ('created','topic_done','error')` query (no full scan).
  NOTE: chaos "expired session mid-job" test updated to the CR-07 expectation (job publishes `done`).
- **CR-09** — `JobQueue.enqueue` throws loudly after close/when full; the submit route checks
  `tryEnqueue` and rolls the claim back to `topic_done` with `503 busy`.
- **Load bug 4 / cleanup-then-publish** — job deletes raw+extracted audio BEFORE the txn that
  flips status to `done`.
- **BUG-05** — `withTimeout` around extractAudio/transcribeClip/topic-extraction/judgeEncounter
  (`STEP_TIMEOUT_MS`, default 45000) plus a job deadline checked between steps and before publish
  (`JOB_TIMEOUT_MS`, default 120000). Topic timeout → additive `504 timeout` (openapi + docs);
  submit timeout → generic `error` result.
- **BUG-02 / BUG-03 verified + hardened** — `toApiError` now whitelists contract codes with
  generic per-code messages (no_audio/bad_media 422, too_long 413, payload 413, mime 415);
  any other shaped upstream error collapses to generic `503 ai_unavailable` or `500 internal_error`
  (fixes a pre-existing chaos failure: AiError 429 leaked its secret message). `ffmpeg_missing`
  → generic 500 (chaos test expectation adjusted: code `internal_error`, never names the binary).
- **Load 7a** — rate limits env-configurable: `RATE_LIMIT_PER_MIN` (120), `EXPENSIVE_RATE_LIMIT`
  (20, topic/submit — raise for a venue), and `RESULT_RATE_LIMIT_PER_MIN` (600) in its OWN bucket
  for `GET …/result` polling only. Documented in `docs/DEPLOY.md` + `contracts/game-api.md`.
- **Load 7b** — `JOB_CONCURRENCY` default 2 → **4** (env override kept; documented).
- **Load 7c** — `/result` while processing returns additive `stage`
  (`queued|transcribing|judging`) and `queue_position` (1-based, only while queued).
  Updated `contracts/openapi.yaml`, `contracts/game-api.md`, `docs/API.md`; conformance green.
- **Load 7d / CR-13 / CR-14 (pipeline side)** — `sanitizeTopicLocal` is now strict (strips
  `{}[]()` etc. like `decide.sanitizeTopic`) and truncates by code point (no split surrogates);
  stored topics go through it consistently.
- **CR-19** — `wordCount` counts only tokens containing a letter/number (emoji-only = 0).
- **CR-11** — sweeper deletes past-expiry `error` sessions (transcripts cascade).
- **before= pagination (prompt's CR-12 item / CR-15)** — `before` normalised via `Date`, and an
  additive `<ISO>|<session_id>` composite cursor is accepted (plain `<ISO>` still works);
  tie rows can no longer be skipped between pages. API shape unchanged for existing clients.
- **CR-16 (partial)** — `unhandledRejection` logging in `server/index.js` main only (name/code
  only, never messages/secrets, never crashes); `requireSession` cleanup chain gets `.catch(()=>{})`.
- Tests un-todo'd: CR-03, CR-04, CR-05, CR-06, CR-07, CR-11, CR-13 (pipeline), CR-19,
  BUG-01, BUG-02, BUG-03 (×4), BUG-04, BUG-05 (timeout test now sets `stepTimeoutMs:150`).

## Not done
- CR-01, CR-02, CR-17, CR-18, CR-08 — scoring/ai-client owned (other agents); todos left in place.
- CR-13 (decide.js surrogate split) — `server/scoring/decide.js` is the scoring agent's path; todo left.
- CR-12 fixed-window 2× burst (sliding window) — `limits.js` is mine but out of the priority list
  and deadline; todo left. The generous separate poll bucket mitigates the venue impact.
- CR-10 requestTimeout 30 s vs synchronous `/topic` — step timeouts now bound each stage, but the
  socket-level 30 s in `server/index.js` was left as-is (not in the fix list).
- CR-14 threshold snapshot at submit — not implemented (still read at job start; report records the
  threshold used). Flagged for integrator if still wanted.

## Decisions (and why)
- Claim BEFORE `saveBody` (not after): only reading the prompt's "BEFORE any await" literally
  closes the race for arbitrarily slow uploads; failures roll back to `topic_done` so retries work.
  Queue-capacity pre-check dropped in favour of claim → `tryEnqueue` → rollback/`503 busy`
  (security queue-full test still passes).
- Restart recovery marks `error` instead of re-enqueueing: simplest, matches the client contract,
  and the in-flight job's intermediate state (partial transcript) can't be trusted after a crash.
- Topic timeout = new additive `504 timeout` rather than overloading `503 ai_unavailable`;
  documented in openapi/game-api/API docs.
- `ffmpeg_missing` collapses to generic `500 internal_error`: it is a server misconfiguration,
  and naming the binary in the error body conflicts with the no-internals rule.
- Poll bucket is a separate `RateLimiter` keyed by the same per-IP key (600/min default):
  a NAT with ~30 players polling at 1 s needs ~1800/min worst-case transiently, but with the
  documented backoff (500 ms→4 s) 600/min/IP covers ~30 players; raise via env for bigger venues.

## Requests to others
- scoring: CR-01/CR-02/CR-17/CR-18 + `decide.sanitizeTopic` surrogate split (CR-13) still todo.
- ai-client: CR-08 body-read timeout still todo.
- integrator: `JOB_CONCURRENCY=4` is now the code default — demo envs that set it explicitly are
  unaffected. Consider `EXPENSIVE_RATE_LIMIT` raise + `topic` requestTimeout retune for the venue.

## Next
- Integrator: merge; re-run load burst to confirm poll-429s are gone at JOB=4 with the new buckets;
  frontend can now show `stage`/`queue_position` from `/result`.

## Verification
- `node --test "qa/review/*.test.mjs" "qa/chaos/*.test.mjs"` → 48 pass, 0 fail, 5 todo
  (CR-01, CR-02, CR-08, CR-12, CR-13-decide — see Not done).
- `npm test` → 349 pass / 0 fail.
- `node --test "qa/security/*.test.mjs"` → 9 pass / 0 fail.
