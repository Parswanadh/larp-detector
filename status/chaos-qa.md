# chaos-qa status

## Goal
Failure-injection (chaos) testing of the game pipeline: transcribe/respond/media faults, DELETE-during-job,
races, sweeper, concurrency/close, restart recovery, hostile uploads, unhandled rejections. Offline fakes only.

## Done
- `qa/chaos/chaos.test.mjs` (34 tests): **26 pass, 8 todo (reproduced defects), 0 fail**, 0 unhandled rejections.
  Command: `node --test "qa/chaos/*.test.mjs"` (run twice; first run 26 pass / 7 fail / 1 todo — failures converted
  to `todo` BUG tests after confirming they are product defects, not test bugs).
- `docs/CHAOS-REPORT.md`: ASCII results table (28 scenarios) + prioritised fix list with file:line suggestions.

## In progress
- Nothing; suite + report complete. PR opened against main (no merge).

## Decisions (and why)
- Defects encoded as `node:test` `{todo}` tests whose bodies still execute and assert the *desired* behaviour,
  so the suite stays green while each bug remains a failing-assertion repro (verified: todo bodies run).
- Hostile-upload tests use the *real* `server/media/store.js` saveBody (deps omit saveBody -> resolver loads it),
  because the fake saveBody in `server/game/fakes.js` throws `ApiError` and masks BUG-02.
- Restart test simulates a crash by closing connections + DB without draining the queue, then starts a fresh
  server on the same DB file and polls.
- Real-judge degradation tests (#9/#10) use the real `server/scoring/judge.js` via dep resolution with a fake ai.

## Requests to others
- `game` owner: BUG-01 (submit TOCTOU, routes.js ~L400-413), BUG-02 (ApiError wrap, routes.js + http.js:30-40),
  BUG-03 (MediaError mapping, topic handler), BUG-04 (startup recovery, db.js:80-83 / routes.js sweepNow),
  BUG-05 (stage deadlines, routes.js runSubmitJob/topic). Details + repro tests in docs/CHAOS-REPORT.md.
- `integrator`: consider adding `"qa/chaos/*.test.mjs"` to the `npm test` glob in package.json (read-only for me).

## Next
- Integrator merges; `game` agent fixes BUG-01..05, then flip the 8 todo tests to plain tests (bodies already assert desired behaviour).
