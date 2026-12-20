# fix-ai status

## Goal
CR-08: AI client timeout must cover the response body; bounded total deadline across retries. Load bug 3: `node.pid` (node child) alongside `larp.pid` (supervisor), stop.sh kills only recorded pids.

## Done
- `server/lib/ai.js`: per-attempt AbortController timer is NOT cleared at headers — it stays alive (with caller-signal forwarding) until `text()`/`json()` body read completes, in a `finally` cleanup that always clears the timer/removes the listener. Fetch and body reads are also raced against the abort signal, so a body/fetch that ignores the signal and never settles cannot hang the caller. Timeouts map to `AiError{code:'timeout',retryable:true}` (retried within budget); caller aborts map to `code:'aborted'`, non-retryable. Backoff/Retry-After is capped at the remaining total budget and never sleeps past the deadline (no retry started if the delay would consume/exceed it).
- `server/lib/config.js`: `resolveAiTimeouts()` — defaults per-attempt 60s / total 90s; env overrides `AI_TIMEOUT_MS`/`AI_TOTAL_TIMEOUT_MS` are read only here; explicit `timeoutMs`/`totalTimeoutMs` options (createAi-level and per-call on `respond`/`transcribe`) win; invalid values fall back to defaults. `transcribe` now also honours caller `signal`.
- `ops/start.sh`: writes supervisor pid to `data/logs/larp.pid` AND current node child pid to `data/logs/node.pid` on every child (re)spawn; both removed on exit.
- `ops/stop.sh`: kills only numeric pids recorded in those two files (supervisor first — its trap stops the child — then the recorded node pid if it outlived it), 10s grace then SIGKILL; never `pkill -f`. Stale/missing files cleaned.
- `ops/check-env.mjs`: header + warn-only `pid-files` check reflecting both files (`larp.pid`=supervisor, `node.pid`=node child).
- `ops/README.md`: pid documentation updated for both files.
- Tests: 6 new CR-08/total-deadline/caller-abort tests in `server/lib/ai.test.js` (fake fetch whose body never resolves and ignores the signal, for both `respond` and `transcribe`; retry-then-succeed; Retry-After capped by total budget), 1 `resolveAiTimeouts` test in `config.test.js`, and `ops/pid.test.mjs` spawning `start.sh` with `SKIP_CHECK=1` against a stub `server/index.js` in a temp copy, asserting distinct live supervisor/node pids and that `stop.sh` stops exactly those and removes both files. `bash -n` clean on both scripts.
- Verification: `node --test "server/lib/*.test.js" "ops/*.test.mjs"` → 50 pass. Full `npm test` → 357 pass, 0 fail.

## Decisions (and why)
- Body-read race: real fetch rejects `text()` on abort, but a hung/ignoring body would still hang; racing fetch+body against the signal makes the bound unconditional. Timers are cleared before any backoff sleep, so no handles leak (test process exits promptly with hung-body fakes).
- Retry-After ≥ remaining budget → fail fast with the original error instead of sleeping to the deadline and discarding it.
- `ops/README.md` edited (2 lines) per task instruction to reflect both pid files, although not in the explicit ownership list; no concurrent owner on ops. Flagging here for the integrator.
- Task item (4) "unhandled-promise safety: nothing" — no change made, per instruction.

## Requests to others
- integrator/game: optionally wire `AI_TIMEOUT_MS`/`AI_TOTAL_TIMEOUT_MS` env through `server/index.js` (createAi already defaults via config when options are omitted); nothing required.

## Next
- Integrator review/merge of PR against `main`. Optional follow-up: monitoring/load tools should read `data/logs/node.pid` for the server process.
