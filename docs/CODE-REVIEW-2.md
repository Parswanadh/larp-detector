# CODE-REVIEW-2 — second-pass review of the fix wave (#26/#27/#28)

Scope: `git diff 43cd77f HEAD` (pre-fix → `afef1f0`) over `server/`, `ops/`, `contracts/`, `docs/`:
#26 scoring denominator + threshold-first bands, #27 AI timeouts/total deadline + ops pid files,
#28 atomic submit claim, conditional topic commit, startup recovery, step/job timeouts, sweeper,
enqueue-after-close rollback, env rate limits, result-poll bucket, `stage`/`queue_position`,
cleanup-before-publish, `before=` tie-break, `unhandledRejection` logging.

Method: diff read of every changed hunk + offline experiments (`qa/review2/review2.test.mjs`,
`createServer` + `server/game/fakes.js`, no OpenAI/ffmpeg/cookies; `:8787` untouched).
`{ todo: 'R2-xx …' }` tests assert the correct behaviour and currently fail; the suite stays green:
`node --test "qa/review2/*.test.mjs"` → 12 pass, 5 todo, 0 fail. `node --test contracts/openapi.test.mjs` → 14/14 pass.

## Verified correct (by running)

- **Aggregate denominator (#26)** — zero weights, no enabled rules, video-only, NaN/negative
  weights/scores all yield finite `0`/`insufficient_data` numbers (never NaN→JSON `null`);
  `totalWeight>0` / `weightedConf>0` guards at `server/scoring/aggregate.js:92-94` hold.
- **`pickBand` threshold-first (#26)** — `server/scoring/decide.js:52-54` correct at th=10/99 extremes.
- **AI timeouts (#27)** — per-attempt timer now covers the body read (hung `text()` rejects as
  `timeout`), and the total deadline caps a 30 s `Retry-After` sleep to the remaining budget.
- **Atomic claim rollbacks (#28)** — `saveBody` failure and queue-full both restore `topic_done`
  (verified by running; retry-after-rollback succeeds, queue-full answers `503 busy`).
- **`queue_position`/`stage`** — with concurrency 1 and a gated judge, queued jobs report
  1-based positions 1, 2 in FIFO order; running jobs report `transcribing`/`judging`.
- **Result-poll bucket** — polling is unaffected when the general limiter is exhausted, and
  general routes still 429 (verified separation).
- **`before=ISO|session_id`** — pages through same-`created_at` rows without skips (verified);
  the legacy ISO-only cursor still skips ties (documented legacy behaviour, see R2-09).
- **Startup recovery (intended case)** — a `processing` row left by a dead process becomes
  `error` on next start (verified).
- **Step timeout ≠ late publish** — a judge finishing at 300 ms after a 60 ms step timeout does
  **not** overwrite the session's `error` with `done` (verified); cleanup-before-publish holds.

## Findings

### R2-01 — P1 — `pickBandLocal` copy still pre-fix; fallback band can contradict access
- Status: FIXED (fix-r2) — `pickBandLocal` deleted; `routes.js` imports `pickBand` from `server/scoring/decide.js`.
- Where: `server/game/pipeline.js:53-61`, used at `server/game/routes.js:285-286`.
- Verified by running. Divergence zone is exactly `threshold < 15` and `threshold ≤ score < 15`
  (the `<15` check runs before the threshold check):
  `score=12, th=10 → local granted_strong, decide denied`; `score=14.9, th=10 → granted_strong vs denied`.
  (At th=99 both agree — `<th` is checked before `≥75`, so `denied_hard` was already threshold-safe.)
  Repro: `qa/review2` test R2-01 (todo). Impact is bounded but real: the real judge always returns
  `band`+`access` from `decide()`, so this only fires when `judged.band` is absent (stub/future judge);
  then `accessFor()` keeps access correct but the stored band + rendered `review_line`
  ("you're in") contradict the denied access. Admins *can* set threshold 1–14 (`routes.js` settings PUT).
- Fix (make the copy identical to decide, incl. boolean injection):
```js
export function pickBandLocal({ bluff_score, verdict, threshold = 50, injection }) {
  if (injection === true || injection?.detected) return 'injection';
  if (verdict === 'insufficient_data') return 'too_quiet';
  const b = Number.isFinite(Number(bluff_score)) ? Number(bluff_score) : 0;
  const th = Number.isFinite(Number(threshold)) ? Number(threshold) : 50;
  if (b < th) return b < 15 ? 'granted_strong' : 'granted';
  return b >= 75 ? 'denied_hard' : 'denied';
}
```
  Better: import `pickBand` from `../scoring/decide.js` and delete the copy (the resolver already
  lazy-imports scoring; a static import matches `accessFor`'s current static use of pipeline helpers).

### R2-02 — P1 — `processing` sessions have no terminal escape: sweeper + `requireSession` skip them forever
- Status: FIXED (fix-r2) — sweeper watchdog marks stuck `processing` (no live job; past expiry or `updated_at` older than `STUCK_PROCESSING_MS`, default `max(JOB_TIMEOUT_MS*3, 5m)`) as `error` and deletes temp files.
- Where: `server/game/routes.js:212` (`requireSession` excludes `processing`), `:344` (sweep query
  `status IN ('created','topic_done','error')`), `:445` (poll fallback `stage='queued'` even when
  nothing is queued).
- Verified by running (todo test R2-02): flip a session to `processing` with a past `expires_at`,
  poll → `{status:'processing', stage:'queued'}`, `sweepNow()` → row still `processing`.
  Normal paths all publish/rollback, but any exception between the atomic claim (`routes.js:511`)
  and enqueue that isn't inside a rollback `try` leaks the row permanently — concretely
  `await resolver.resolve('saveBody')` at `:514` sits *outside* the try at `:516`, and the worker's
  pre-try awaits (`:250-270`, only partially timed) can hang a slot. Recovery only runs at startup,
  so during a long demo such a row polls "queued" forever and its files are never reaped by row
  (only the 2 h `sweepDir` backstop touches files, not the row).
- Fix: give `processing` a deadline-based escape in the sweeper (keep the live-job guard):
```js
// in sweepNow, after the existing query:
try {
  const stale = db.prepare("SELECT * FROM sessions WHERE status='processing' AND expires_at < ?").all(now.toISOString());
  for (const r of stale) {
    if (queue.has(r.id)) continue; // genuinely live job: leave it (its own timeouts bound it)
    db.prepare("UPDATE sessions SET status='error', error_message=?, larp_clip_path=NULL, updated_at=? WHERE id=? AND status='processing'")
      .run(GENERIC_ERROR, nowIso(), r.id);
    await removeSessionFiles(r);
  }
} catch {}
```
  And wrap the post-claim section so *every* exception before a successful enqueue calls
  `rollbackClaim()` (move `:514` inside the try, add a catch-all around `:525-539`).

### R2-03 — P2 — startup recovery is unconditional: a second instance errors a live peer's jobs
- Where: `server/game/routes.js:198-205` (marks *all* `processing` → `error` at handler creation),
  `:326` (publish `UPDATE … SET status='done' WHERE id=?` has no status guard).
- Verified by reading (intended single-instance case verified by running). The system is
  single-process by design (in-memory queue/limiters), so this only bites if someone runs two
  servers on one DB file: instance B's startup errors A's in-flight sessions and deletes their
  clips mid-job; A's job then fails on the missing file — or, if it already extracted, publishes
  `done` over B's `error` (flip-flop). Fix: document single-instance as a hard requirement in
  DEPLOY.md, and guard the publish update with `AND status='processing'` (roll back the
  transaction if `changes===0`).

### R2-04 — P2 — step timeouts abandon work, they don't cancel it (background AI/file work continues)
- Where: `server/game/pipeline.js:45-52` (`withTimeout` is `Promise.race` only);
  call sites `routes.js:263/269/276` pass no `AbortSignal` to extract/transcribe/judge.
- Verified by running: after the session flips to `error` at the 60 ms step timeout, the
  abandoned judge still completes at 300 ms (`lateDone=true`) — and does not overwrite the verdict
  (good), but the queue slot is freed while the AI call keeps running/billing, so true concurrency
  overshoots `JOB_CONCURRENCY` under a timeout storm; a late `extractAudio` can also rewrite a
  temp file the job's `finally` already deleted (reaped only by the 2 h `sweepDir`).
  Todo test R2-04 asserts cancellation and fails. (Review process note: my first R2-04 assertion
  checked too early and passed vacuously; caught and fixed to assert after the late completion.)
- Fix: thread an `AbortController` per step — `withTimeout` creates one, aborts on deadline, and
  dep signatures accept `signal` (ai.js already honours `signal`/`timeoutMs`); for ffmpeg spawn,
  kill the child on abort. Until then, treat `JOB_CONCURRENCY` as a lower bound under faults.

### R2-05 — P2 — explicit `Infinity` AI timeouts instantly time out instead of disabling
- Where: `server/lib/config.js:34-38` (`parseTimeoutMs` returns `Infinity` verbatim) →
  `server/lib/ai.js:163` `setTimeout(fn, Infinity)`, which Node clamps to ~1 ms
  (`TimeoutOverflowWarning`); same for any finite value > 2³¹−1. Env strings can't produce this
  (`Number('Infinity')` is non-finite → fallback), so only programmatic `createAi({timeoutMs: Infinity})` hits it.
- Verified by running (todo test R2-05: hanging fetch "times out" in ~2 ms). Fix in
  `parseTimeoutMs`: map `Infinity` → `undefined`/no-timer sentinel and cap finite values at
  e.g. 2³¹−1 (or 10 min), and skip `setTimeout` when the resolved attempt budget is infinite.

### R2-06 — P2 — negative env timeouts/limits pass through (`Number(x) || default` keeps negatives)
- Where: `server/game/routes.js:110-114,119,123,128,336`; `checkJobDeadline` at `:249`.
- Verified by running (todo test R2-06): `JOB_TIMEOUT_MS=-5` makes *every* job `error`
  immediately. By the same pattern `STEP_TIMEOUT_MS<0` silently disables step timeouts
  (`withTimeout` treats `ms<=0` as off), `RATE_LIMIT_PER_MIN=-5` 429s everything, and
  `MAX_CLIP_BYTES<0` 413s every clip (`'0'`/garbage correctly fall back to defaults).
- Fix: one helper used for all of them: `const posInt = (v, d) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : d; };`
  (config.js `parseTimeoutMs` already does this for AI timeouts — reuse the shape).

### R2-07 — P2 — `JobQueue.close()` leaks its timer and abandons queued jobs silently
- Where: `server/game/pipeline.js:197-201`. The losing `setTimeout(r, timeoutMs)` is never
  cleared (process lingers up to 5 s after close), `waiters` keeps stale resolvers after a
  timeout win, and after the 5 s race queued jobs keep running against a closing server with no
  log line. Verified by reading. Fix: `clearTimeout` the loser (store the handle), and log
  `queue closed with N pending` when the timeout wins.

### R2-08 — P2 — `ops/stop.sh` trusts pid files blindly (PID-reuse kill risk)
- Where: `ops/stop.sh` (`read_pid`/`alive`/`wait_dead`), `ops/start.sh` (`node.pid` written per child).
- Verified by reading. The pid-only targeting (no `pkill -f`) is the right direction, but a stale
  `node.pid` (supervisor SIGKILLed → `rm` never ran) whose PID has been reused will SIGTERM an
  unrelated process. Fix: before killing, verify the target looks like ours, e.g.
  `grep -q "server/index.js" /proc/$pid/cmdline` (and `start.sh` for the supervisor); skip + warn otherwise.

### R2-09 — P2 — docs/contract drift around the new knobs and cursor
- Verified by grep: `AI_TIMEOUT_MS` / `AI_TOTAL_TIMEOUT_MS` (new in #27, read in
  `server/lib/config.js:48-57`) appear in neither `docs/DEPLOY.md`'s env table nor
  `ops/check-env.mjs`. `contracts/openapi.yaml` (~line 1651) still describes `before` as
  "ISO date-time; only reports created before it" — the `ISO|session_id` composite form
  (`routes.js:612-627`) is accepted but undocumented, and the legacy form's tie-skipping is
  documented only in code. Fix: add both env rows to DEPLOY.md (+ check-env list) and extend the
  `before` description: "`<ISO>` or `<ISO>|<session_id>` cursor; the composite form pages through
  equal timestamps without skips."

### R2-10 — P2 — fix-wave tests can't see `stage`/`queue_position` regressions
- Verified by grep: `contracts/openapi.test.mjs` has zero hits for `stage`/`queue_position` —
  its conformance flow polls straight to `done`, so the new processing-response fields (and the
  R2-02 fallback) are unasserted upstream. `qa/review2` now covers queued positions, stages, both
  rollbacks, the poll-bucket split and the tie-break cursor (all passing), but the fix belongs in
  the permanent suites: add a gated-judge processing poll asserting `stage`/`queue_position`
  shape to `server/game/game-api.test.js` (or the openapi conformance test).

## Not findings (checked, clean)
- Aggregate denominator with video/disabled/duplicate rules; NaN→JSON.
- `decide()` vs `aggregate()` verdict/band consistency at defaults.
- ai.js timer/listener cleanup on success, error, retry and sleep paths (no leak found by reading;
  body-read and total-deadline behaviour verified by running).
- Rate-limiter bucket growth: capped/evicting (`limits.js`, unchanged); three limiters all
  `stop()`ed in `close()` including the new poll limiter.
- Conditional topic commit (`status IN ('created','topic_done')`) — a late topic cannot rewind
  `processing`/`done` (by reading; the transaction throws before the transcript insert).
- `unhandledRejection` handler logs name/code only (`server/index.js` isMain block) — no secret/message leakage by reading.

## Verdict: safe to demo? **Yes, with conditions.**

No P0s; the fix wave's core mechanics (claim+rollback, denominator, timeouts, poll bucket,
tie-break, recovery) all verified by running. Conditions for the demo:
1. **Single instance** on the DB file (per R2-03) via `ops/start.sh` only.
2. **Leave `access_threshold` at ≥15** (default 50) so R2-01's divergence zone is unreachable;
   do not demo-test threshold 1–14 until the copy is fixed.
3. **Leave timeout/rate env unset** (defaults) — R2-06 only fires on hand-set negative values;
   `AI_TIMEOUT_MS` etc. are optional tuning, undocumented but safe at defaults.
4. If a session ever polls `processing` for >2 min (R2-02 leak), **restart the server** — startup
   recovery is the terminal escape — then replay that round. Watch for repeated `error` results
   under load, which would indicate R2-04 background overshoot; lowering `JOB_CONCURRENCY` is not
   a mitigation (steps are abandoned, not cancelled), reducing demo concurrency is.
