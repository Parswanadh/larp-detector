# CHAOS-REPORT — failure-injection QA (chaos-qa)

Suite: `qa/chaos/chaos.test.mjs` — run: `node --test "qa/chaos/*.test.mjs"` (offline, fake ai/deps, no real OpenAI call).
**Verified-by-test: 34 tests — 26 pass, 8 todo (all 8 are reproduced defects below), 0 fail, 0 unhandled rejections.**
Items marked (reading) were confirmed by code inspection against a passing/failing test where noted.

## Results

```
#  Scenario (injected fault)                    Expected                    Actual                              Status  Sev      Repro test
1  transcribe AiError 429 retryable (topic)     5xx generic, no leak        500 internal_error, clean, files OK PASS    -        AiError retryable (429) on topic
2  transcribe AiError 400 non-retry (submit)    result error GENERIC        error + GENERIC, clean, files OK  PASS    -        AiError non-retryable (400) on submit
3  silence '' topic / submit                    422 no_speech / terminal    422; submit terminal, files OK    PASS    -        silence: topic 422...
4  100KB transcript topic+submit                topic<=60, submit done      done, topic<=60, files OK         PASS    -        100KB transcript
5  transcribe never resolves (topic)            timely 5xx (timeout)        request hung >1200ms                TODO    MED      BUG-TIMEOUT topic transcribe hangs
6  respond invalid JSON (topic)                 sanitize fallback 200       200 via fallback                    PASS    -        topic respond invalid JSON
7  respond refusal AiError (topic)              fallback 200, no crash      200                                 PASS    -        topic respond refusal
8  judgeEncounter throws secret (submit)        error GENERIC, no leak      error+GENERIC, health 200           PASS    -        judgeEncounter throws
9  real judge + respond always 429              degrade done/error          terminal done|error, clean         PASS    -        real judge + ai.respond always 429
10 real judge + respond invalid JSON            terminal, no crash/leak     terminal, clean                     PASS    -        real judge + ai.respond invalid JSON
11 extractAudio MediaError x4 (topic)           status per code (422/413/500)+code  all 500 internal_error        TODO    MED      topic extractAudio {no_audio,bad_media,too_long,ffmpeg_missing}
12 extractAudio MediaError x4 (submit)          result error GENERIC        error+GENERIC x4, files OK         PASS    -        submit extractAudio {codes}
13 extractAudio plain crash mid-write (topic)   5xx generic, partial gone   500 generic, files OK               PASS    -        extractAudio crash mid-way
14 DELETE while processing + settle 400ms       all rows/files gone         gone, no resurrection               PASS    -        DELETE mid-job
15 10 parallel submits (one session)            1x202 + 9x409               5x202 + 5x409                       TODO    HIGH     10 parallel submits
16 5 parallel topics                            no crash, usable session    all 200/409, submit->done           PASS    -        5 parallel topic uploads
17 submit-before-topic; poll deleted/unknown   409 topic_required; 404     as expected                         PASS    -        submit before topic...
18 expired session mid-job -> sweepNow          gone, no report resurrect   gone, files OK                      PASS    -        expired session mid-job
19 orphan files via exported sweepDir           old gone, fresh kept       1 deleted, fresh kept                PASS    -        orphan files: sweepDir
20 retention: backdated report+old orphan       deleted by sweepNow         both deleted (real sweepDir)        PASS    -        retention: sweepNow...
21 concurrency=1, 8 queued submits              FIFO, all done              starts [0..7], all done             PASS    -        JOB_CONCURRENCY=1, 8 submits
22 close() with gated in-flight job             drains (no hang)            resolved after release              PASS    -        close() drains in-flight job
23 restart: new server, same DB, was processing terminal error/done        stuck `processing` (>1.5s poll)    TODO    HIGH     restart... (desired)
24 abort body halfway (real saveBody)           no temp leak, alive         no leak, topic works after          PASS    -        client aborts body halfway
25 huge Content-Length, little sent             prompt 413 / closed         no leak, health 200 (loose assert)  PASS*   -        huge declared Content-Length
26 oversized body > maxClipBytes (real saveBody) 413 payload_too_large      500 internal_error                  TODO    HIGH     more bytes than declared...
27 slow trickle then client abort               no leak, responsive         no leak, health 200                 PASS    -        slow trickle upload
28 whole suite unhandledRejection               zero                        zero                                  PASS    -        zero unhandled rejections
```

\* #25 passing is weak evidence: the assertion accepts 413/closed. By reading, `server/media/store.js:144-148`
rejects oversized Content-Length up front, but the route rethrows the plain error and `sendError` maps it to 500 —
same root cause as #26 (BUG-02). Treat #25 as BUG-02-affected in production wiring.

## Status after fix wave (16:40)

Supersedes the TODO rows in the table above (rows 5, 11, 15, 23, 26 and the #25 footnote):

| Scenario / bug | Status after fix wave (16:40) |
|---|---|
| 5 / BUG-05 topic transcribe hang | Fixed in PR #28 — `BUG-TIMEOUT topic transcribe hangs` test passes (504 timeout) |
| 11 / BUG-03 MediaError x4 on topic | Fixed in PR #28 — all 4 topic MediaError tests pass |
| 15 / BUG-01 10 parallel submits | Fixed in PR #28 — exactly-one-202 test passes |
| 18 expired mid-job sweep (CR-07) | Fixed in PR #28 — sweeper test now asserts the live job survives and publishes done |
| 23 / BUG-04 restart recovery | Fixed in PR #28 — restart test passes (terminal, not stuck processing) |
| 25 huge Content-Length | Fixed via BUG-02 in PR #28 — oversized-body test passes with 413; this row's own assert remains loose (413 or closed) |
| 26 / BUG-02 oversized body | Fixed in PR #28 — `more bytes than declared` test passes (413, no leak) |
| All other rows (1-4, 6-10, 12-14, 16, 17, 19-22, 24, 27, 28) | Unchanged — PASS before and after the fix wave; re-verified green in this wave |

## Prioritised fix list (code-level)

### BUG-01 HIGH — double-submit race: exactly-one-202 violated (verified by test: 5x202)
- Where: `server/game/routes.js` submit handler (~L397-415): status check (`topic_required`/`already_submitted`)
  is separated from `UPDATE sessions SET status='processing'` (L412) by `await saveBody(...)` (L404).
  Parallel submits all pass the check before any UPDATE lands; each enqueues a judge job.
- Fix: claim atomically before/after saveBody —
  `UPDATE sessions SET status='processing', larp_clip_path=? WHERE id=? AND status='topic_done'`;
  if `changes === 0` -> delete saved file, throw 409 `already_submitted`. Keep the pre-check as a fast path.
  Add a unique-job guard in `JobQueue.enqueue` as defence in depth (`server/game/pipeline.js:136-141`).

### BUG-02 HIGH — production saveBody errors (413/415/400) surface as 500 (verified by test)
- Where: `server/media/store.js:51-56` `httpError()` throws plain `Error{status,code}`;
  `server/game/routes.js` topic/submit catch (~L360-361, L404-405) rethrows shaped errors verbatim;
  `server/rules/http.js:30-40` `sendError` only honours `ApiError` instances -> 500 `internal_error`.
  (Game tests pass because `server/game/fakes.js` throws `ApiError`.)
- Fix (pick one, preferably both): wrap store errors in `ApiError` in the two route catch blocks
  (`new ApiError(e.status, e.code, e.message)`), or teach `sendError` to honour any `{status,code}` error
  with a sanitised message. Severity note: 413-on-oversized-clip is contract-visible (`contracts/game-api.md`).

### BUG-03 MED — MediaError codes lost on topic route (verified by test: all 500)
- Where: `server/media/ffmpeg.js:10-30` defines `STATUS_BY_CODE` (no_audio/bad_media 422, too_long 413,
  ffmpeg_missing 500); topic handler `server/game/routes.js` ~L364-395 has no catch mapping to `ApiError`
  (only `finally` cleanup), so `sendError` (`server/rules/http.js:39`) collapses everything to 500.
  Submit path is unaffected (any throw -> generic `error`, verified PASS).
- Fix: in topic handler catch, map `MediaError` -> `ApiError(err.status, err.code, sanitised generic message)`.
  Do not forward ffmpeg stderr text (may contain paths) — generic per-code messages.

### BUG-04 HIGH — no restart recovery: in-flight `processing` sessions poll forever (verified by test: todo)
- Where: `server/game/db.js:80-83` `initGameDb` performs no session recovery;
  `server/game/routes.js` `sweepNow` (~L265-284) only deletes *expired* unfinished sessions (30 min TTL),
  and `GET result` (~L340-352) returns `processing` indefinitely for a dead job.
- Fix: on startup (in `createGameHandler` after queue creation, or `initGameDb`), run
  `UPDATE sessions SET status='error', error_message=GENERIC WHERE status='processing'`
  (and delete orphan `larp_clip_path` files), or re-enqueue `processing` sessions whose clip still exists.
  Generic-error marking is simplest and matches the client contract.

### BUG-05 MED — no deadlines around extract/transcribe/judge (verified by test: topic hang >1.2s)
- Where: topic handler ~L371-373 and `runSubmitJob` ~L201/L206/L211 call `extractAudio`/`transcribeClip`/
  `judgeEncounter` with no timeout/`AbortSignal`. The real AI client has an internal 60s timeout
  (`server/lib/ai.js`), but a wedged dep (or ffmpeg hang past its own timeout) pins a queue slot
  (`JOB_CONCURRENCY`) forever and leaves the session in `processing` (compounds BUG-04).
- Fix: wrap each stage in `Promise.race` with a deadline (e.g. extract 35s, transcribe 70s, judge 90s —
  above `server/index.js` `requestTimeout=30s` only for the *job* path) and/or pass `signal` through.
  On deadline: submit -> generic `error`; topic -> 503 `ai_unavailable`. Ensure `finally` cleanup still runs.

## Reading-only observations (not separately tested)
- `server/game/routes.js` `requireSession` (~L147-158) deletes expired sessions fire-and-forget on read;
  covered indirectly by the expired-session tests (PASS).
- FK cascades (`contracts/game.sql` ON DELETE CASCADE) *do* fire under node:sqlite here despite no explicit
  `PRAGMA foreign_keys` in `server/db.js` — DELETE-mid-job test (#14) verified 0 orphan rows. No action.
- `realSweepDir` age is retention-based (default 30d), so orphan temp files from crashes can linger up to
  retention — acceptable per contract, noted for ops awareness.
