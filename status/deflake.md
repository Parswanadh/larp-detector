# status/deflake

## Goal
De-flake `npm test` under CPU load: find wall-clock-race tests (real `setTimeout`
sleeps/races with tiny budgets, fixed attempt-count polls, `Date.now()` upper
bounds, assert-before-async-cleanup) and fix them at the root in test files only,
without weakening what they prove. No source changes, no new assertions removed.

## Reproduction
Method: 4 `while :; do :; done` busy loops + full suite / per-file loops, logs in
`/tmp/opencode/deflake-repro/`.
- Full suite ×6 under load: **1 failure** — run 3 `✖ judge failure -> result error
  generic, files cleaned` (`server/game/game-api.test.js:301`): polled result was
  `error` but the media file still existed (job `finally` deletion lagged the
  terminal poll). 5/6 runs clean (554 tests, 550 pass, 4 todo).
- Per-file loops under load (pre-fix): `mock/client.test.mjs` 0/20,
  `qa/review/logic.test.mjs` 0/12, `server/game/game-api.test.js` 0/12,
  `qa/chaos/chaos.test.mjs` 0/8 — single-file runs rarely reproduce; the flakes
  need full-suite parallelism. The remaining fixes are code-evident races of the
  same shapes (fixed budgets ≤2 s, sleep-then-assert-cleanup, race-vs-sleep),
  matching the historically observed failures (`chaos sweeper`, CR-07 mid-job,
  `pollResult` timeout/abort, old review2 R2-05 pattern).

## Fixes (test files only; proof preserved, only timing mechanism changed)
- `server/game/game-api.test.js` — `poll()` was 200×10 ms = 2 s fixed budget →
  deadline-based wait (resolves on terminal status, 15 s cap). The three
  `assert.deepEqual(readdirSync(mediaDir), [])` right after a terminal poll →
  `waitFilesEmpty()` (polls the condition, 15 s cap) then the same assert.
  Root cause: terminal status is published before the job's `finally` deletes
  files; under load the gap widens past the assertion.
- `qa/chaos/chaos.test.mjs` — added `waitFor`/`waitFilesEmpty` (10 ms step,
  15 s deadline). `poll()` default 3 s (and explicit 5 s / 1.5 s budgets) → 15 s.
  All `sleep(50)+assert files []` (11 sites) → `waitFilesEmpty`. Judge-entered
  loops (100×15 ms = 1.5 s) → `waitFor(entered)`. Sweeper CR-07: `sleep(400)`
  after release → `poll(id, 15000)` for `done`. DELETE-mid-job: `sleep(400)` →
  `waitFilesEmpty` (job settled ⇒ no resurrection assert is meaningful).
  Restart: `sleep(150)` → wait for DB status `processing`, poll budget 1.5 s → 15 s.
  Races vs `sleep(1200)` (step-timeout 150 ms) and `sleep(2000)` (huge
  Content-Length) → 15 s watchdogs (pure upper bounds). Slow-trickle/abort
  uploads: await the request promise, then `waitFilesEmpty`, instead of
  `sleep(900)/sleep(500)`. Zero-unhandled wait 300 ms → 1000 ms (stricter).
- `qa/review/logic.test.mjs` — CR-08 (`race vs sleep(400)`, 80 ms budget) →
  Node mock timers (`setTimeout`+`Date`, tick 5 s fake time, flush microtasks),
  same deterministic pattern as review2 R2-05. DELETE-mid-processing →
  gate-based judge + `entered` wait + files-empty settle wait (was
  `sleep(60)/sleep(450)`). Concurrent double-submit `sleep(500)` → poll for
  `done` before counting claims. CR-04: submit only after topic2's transcribe
  provably entered (flag), then poll `done` (was `sleep(30)/sleep(300)`).
  CR-07 sweeper: gated judge, sweep only after job running AND claim-extended
  expiry provably passed (DB `expires_at` ≤ now), then poll `done`
  (was `sleep(320)/sleep(500)` + judge `sleep(500)`). CR-06: 50×20 ms loop →
  poll `done` with 15 s deadline. Sequential-submit trailing `sleep(200)` →
  poll `done`.
- `mock/client.test.mjs` — `pollResult` timeout budget 120 ms → 2000 ms (pure
  upper bound; judging delay is 60 s so `poll_timeout` still proves the
  mechanism). Abort test: `setTimeout(abort, 30)` race → abort from the
  `onPoll` callback on the first poll (event-based, load-independent).
- `qa/review2/review2.test.mjs` — elapsed upper bounds `<2000`/`<1500` →
  `<15000`; `pollUntil` budgets 3–5 s → 15 s; `withTimeout` late-completion
  `sleep(200)` and the two gate `200×5 ms` loops → deadline waits for the flag.
- `server/claims/index.test.js` — escalation-timeout test: replaced the
  `<250 ms` wall-clock bound with an event proof (`strongDone === false` at
  return, generous 15 s sanity bound kept) and `sleep(350)` late-check with a
  deadline wait for the late completion flag.
- `server/voice/greeting-pool.test.js` — pure upper bounds on HTTP/sync calls
  that must not block on generation (`<100`/`<500`/`<1000` ms) → `<15000` ms.
  The non-blocking proof is unchanged elsewhere: gate still closed / generator
  still hanging at assert time, response already received.
- `qa/play/fake-backend.test.mjs` — `sleep(350)` then expect `done` → poll
  result until terminal (15 s deadline), keeping the Server-Timing assertion
  on the final response.

No source bug exposed (no new `todo` added; pre-existing todos untouched).

## Stability proof (4 busy-loop hogs, same load as reproduction)
- Full suite `npm test` ×8 under load: **8/8 exit 0 — 554 tests, 550 pass,
  0 fail, 4 todo each run** (logs `/tmp/opencode/deflake-proof/full{1..8}.log`).
- Per-file under load: `qa/review/logic.test.mjs` 0/30 failed,
  `mock/client.test.mjs` 0/30 failed, `server/game/game-api.test.js` 0/30 failed,
  `qa/chaos/chaos.test.mjs` 0/20 failed.

## Requests
- None for source. (Pre-existing todos in `qa/review2` — R2-04/R2-05/R2-06 and
  CR-12 in `qa/review` — are code issues for their owners, unchanged here.)

## Next
- Integrator: merge PR; flakes should not recur under load. If a new timing
  failure appears, treat "fixed sleep / fixed attempt count / race-vs-sleep"
  in a test as a bug in the test.

## Testing guidelines (for future tests)
- No real-time races: never `Promise.race([work, sleep(<2s)])`, never
  `sleep(x)` then assert an async side effect happened, never fixed-count
  poll loops (`for i<N; sleep`), never tight `Date.now()` upper bounds.
- Wait for events/conditions: poll a condition with a generous deadline
  (10–15 s) that resolves as soon as it holds (`waitFor(pred)`), or use
  gates/deferreds the test releases itself (judge entered, files cleaned).
- For timeout behaviour, prefer Node mock timers (`mock.timers` with
  `setTimeout`+`Date`, tick the fake clock) over wall-clock races; a pure
  upper-bound watchdog may be widened, never an assertion lowered.
- Sleep is only safe as a *lower* bound (e.g. "wait until expiry at T has
  passed" — timers never fire early); even then prefer polling the DB/state.
- Unique ports (`port: 0`) and unique temp dirs per test/server; await
  `close()`; files-cleaned asserts must wait for the cleanup condition.
