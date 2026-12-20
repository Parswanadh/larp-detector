# CODE-REVIEW — independent logic review of the production backend

Reviewer: `code-review` agent · Scope: `server/index.js`, `server/db.js`, `server/game/*`,
`server/rules/*`, `server/media/*`, `server/scoring/*`, `server/claims/*`, `server/lib/ai.js`,
`contracts/{db,game}.sql`, `contracts/{api,game-api,internal}.md`, `contracts/openapi.yaml`, tests.
Method: line-by-line reading against PRD/contracts **plus live experiments** (in-process
`createServer` with `server/game/fakes.js`, and direct unit calls). Every finding below says how
it was verified. Regression tests: `qa/review/logic.test.mjs` (`node --test "qa/review/*.test.mjs"`
→ 6 pass, 13 `todo`, 0 fail; each `todo` asserts the *correct* behaviour for a confirmed bug).

Severity: **P0** = crash / data loss / incorrect verdict · **P1** = wrong behaviour ·
**P2** = minor. Owners: game=`server/game/*,server/index.js,server/db.js`, scoring=`server/scoring/**`,
claims=`server/claims/**`, ai-client=`server/lib/ai.js`, media=`server/media/**`.

## Findings (sorted by severity)

| ID | Sev | Finding | Location | Verified | Status after fix wave (16:40) |
|---|---|---|---|---|---|
| CR-01 | P0 | Aggregate `confidence` divides by evaluated-only weight, so sparse evidence reads as full confidence and can produce `credible`/`granted_strong` instead of `insufficient_data` | `server/scoring/aggregate.js:38,58,72-73` | **running** | Fixed in PR #26 — flipped todo now passes (sparse-confidence test) |
| CR-02 | P0 | `pickBand` tests `bluff<15` before `< threshold`; with admin threshold 1–14 a denied player is `granted_strong`/granted | `server/scoring/decide.js:48-49,97`; `server/game/pipeline.js:33-34` | **running** | Fixed in PR #26 — flipped todo now passes (threshold-first band test) |
| CR-03 | P0 | No restart recovery: sessions left `processing` are stuck forever (poll says processing, resubmit 409) until the 30-min expiry deletes them; incurred AI cost yields no verdict | `server/game/routes.js` (no recovery; queue in `pipeline.js:131`), `server/game/db.js:initGameDb` | **running** | Fixed in PR #28 — restart-recovery test passes |
| CR-04 | P0 | Topic race rewinds state: a `/topic` request in flight when `/submit`+job finish commits `status='topic_done'` over `done`. Report exists but `/result` says `processing` forever and a fresh `/submit` is accepted (double judging) | `server/game/routes.js:386-389` (unconditional `SET status='topic_done'`) | **running** | Fixed in PR #28 — topic-race test passes |
| CR-05 | P1 | Concurrent double-submit: both pass the status check, both `202`, judge runs **twice**, `claim_checks` duplicated (insert without clearing, no unique constraint) | `server/game/routes.js:399-414`; claim insert `:247-250`; `contracts/game.sql:41-55` | **running** | Fixed in PR #28 — concurrent-submit test passes |
| CR-06 | P1 | After admin `DELETE /api/reports/:id`, the (still `done`) session's `/result` returns `{"status":"processing"}` forever — `done` sessions never expire (expiry only for unfinished) and retention only finds them via the now-deleted report row | `server/game/routes.js:342-348,150-152,274-281` | **running** | Fixed in PR #28 — report-delete result test passes |
| CR-07 | P1 | Sweeper deletes `processing` sessions whose job is still running (expiry is from creation, 30 min, regardless of submit/job state). Verdict is discarded; player gets 404 | `server/game/routes.js:265-272`; job commit `:244-245` | **running** | Fixed in PR #28 — sweeper-vs-running-job tests pass |
| CR-08 | P1 | AI client clears its timeout **before reading the response body**. A body that hangs after headers hangs the call forever — occupying a job-concurrency slot, session stuck `processing` | `server/lib/ai.js:139-141` | **running** | Fixed in PR #27 — flipped todo now passes (body-read timeout test) |
| CR-09 | P1 | `JobQueue.enqueue` after `close()` silently resolves and drops the job, but the route already persisted `status='processing'` + `202`. Same stuck-state family as CR-03 on shutdown | `server/game/pipeline.js:136-153`; `server/game/routes.js:412-414` | by reading | Not test-verified — patched in PR #28 by reading (server/game/pipeline.js:163-175, routes.js:534-541); no qa enqueue-after-close test, so not claimed fixed |
| CR-10 | P2 | `server.requestTimeout = 30s` while `/topic` runs ffmpeg+transcribe+model synchronously in-request (cold calls measured 14–18 s in PRD). A >30 s topic disconnects the client but the handler keeps going and commits (wasted AI spend, client retries → duplicate work); no `req.aborted` checks anywhere | `server/index.js:54`; `server/game/routes.js:353-395` | by reading | Fixed (defect-fix, index part) — `server/index.js` per-route budgets (`routeTimeoutMs`: default 30s, topic/submit 120s, streaming speak 180s reset-on-write; global `requestTimeout` is the max-budget backstop, `headersTimeout` 15s + `keepAliveTimeout` 5s unchanged). Slow topic/speak tests with a 120ms default budget in `test/defect-fix.test.js`. **Fully closed (sec-fix R2)** — `req.aborted || res.writableEnded || req.socket?.destroyed` bail before both topic commits in `server/game/routes.js`; abort test in `server/game/sec-routes.test.js` |
| CR-11 | P2 | DB growth: `error` sessions (and their transcripts) are excluded from **both** sweep branches and never deleted. `sweepNow` also `SELECT * FROM sessions` (full table) every 60 s | `server/game/routes.js:268-283` | **running** | Fixed in PR #28 — sweeper error-session test passes |
| CR-12 | P2 | Rate limiter is fixed-window: up to `2×limit` accepted straddling a boundary (verified: limit 3, 6 accepted in 1.2 s). `prune()` on every check is O(buckets) | `server/game/limits.js:8-23` | **running** | Fixed (defect-fix) — sliding-window log in `server/game/limits.js` (accepted timestamps only, ≤limit/key, prune + 10k bucket cap); boundary-straddle + bounded-memory tests in `test/defect-fix.test.js`; qa/review CR-12 todo flipped to pass |
| CR-13 | P2 | Unicode/sanitiser bugs: (a) `slice(0,60)` splits surrogate pairs → lone surrogate in topic (verified: `…\ud83d`); (b) two divergent sanitizers — `pipeline.sanitizeTopicLocal` (used for model topics) keeps `{ } [ ] ( )` that `scoring/decide.sanitizeTopic` strips, so a topic can literally be `{topic}` | `server/scoring/decide.js:28`; `server/game/pipeline.js:16-24,171` | **running** | Fixed in PR #26 — flipped surrogate todo now passes; pipeline-brace test passes |
| CR-14 | P2 | Verdict inputs are re-read at job-start, not snapshotted at submit: threshold (and scenario templates) can change while the job queues behind concurrency 2. Report records the *used* threshold, but two queued encounters can be judged under different rules than at submission | `server/game/routes.js:196-197,211` (cf. PRD §9 consistency, which only snapshots rubric_version) | by reading | Partially fixed (defect-fix, db part) — `server/game/db.js` adds guarded `sessions.verdict_snapshot_json` migration + `snapshotVerdictInputs/getVerdictSnapshot` (threshold+templates+rubric_version, restart-tested in `test/defect-fix.test.js`). **Fully closed (sec-fix R1)** — `snapshotVerdictInputs` at submit claim + `getVerdictSnapshot` at job start in `server/game/routes.js`; blocked-queue snapshot test in `server/game/sec-routes.test.js` |
| CR-15 | P2 | `GET /api/reports?before=` compares stored UTC `…Z` strings lexicographically against the raw user string; offsets (`+02:00`) or date-only forms compare wrong | `server/game/routes.js:487-490` | by reading | Not test-verified — patched in PR #28 by reading (routes.js:622-623 normalizes before); no qa offset test, so not claimed fixed |
| CR-16 | P2 | No `process.on('unhandledRejection')` anywhere (grep: none). Node's default is to crash. Reachable stray promises: shutdown `app.close().then(...)` (`server/index.js:101`, rejects → crash mid-shutdown), `removeSessionFiles(...).finally(...)` chain (`routes.js:154`) | `server/index.js:101`; `server/game/routes.js:154` | by reading (grep) | Not test-verified — patched by reading (server/index.js:86-88 isMain handler; routes.js:214 catch); chaos zero-unhandled test installs its own handler |
| CR-17 | P2 | Aggregate edge cases: a low-confidence *first* duplicate score does not block a later valid score for the same rule (contrary to the "first wins" comment), because `evaluated` is only set on success. Zero-claim `factual` (confidence 0.2, score 0) counts as *evaluated* in aggregate, pulling bluff toward 0 — in tension with "unverifiable never counts" (contracts/internal.md explicitly specifies 0.2, so this one needs an integrator decision) | `server/scoring/aggregate.js:49-58`; `server/claims/score.js:20-28` | by reading | Fixed (agg-fix) — CR-17a: `seen` marked on first sight so an excluded first score blocks later duplicates; CR-17b: zero-claim/all-unverifiable factual sentinel (score 0, confidence exactly 0.2) skipped in aggregate. Replay gate (`qa/scoring/replay.mjs`, docs/SCORING-EDGE.md): 0 access flips, AUC 1.0→1.0, agreement 24/25 unchanged — shipped. Todos in `test/defect-fix.test.js` flipped to real tests |
| CR-18 | P2 | Evidence quotes are validated against the **original** transcript, but the model saw a marker-stripped, 50 000-char-truncated copy — quotes from beyond the cap validate yet were never seen by the model (harmless direction, but the check is not checking what was sent) | `server/scoring/rules.js:175-178,218` | by reading | Fixed (agg-fix) — `safeTranscriptForModel()` builds both the prompt copy and the validation text (applied inside `validateRuleScores`, idempotent); beyond-cap and marker-only quotes dropped. Tests flipped/added in `test/defect-fix.test.js` + `server/scoring/rules.test.js`; see docs/SCORING-EDGE.md |
| CR-19 | P2 | `wordCount` counts any non-space token: emoji-only or `... !!!` clips count as words, bypassing the <1-word `no_speech` topic gate and inflating the judge's word count toward the 25-word floor | `server/game/pipeline.js:25-28`; `server/scoring/judge.js:104` | **running** | Fixed in PR #28 — wordCount emoji test passes |

### PRD §8a hand-calculations (aggregate)

Formula: `bluff = 100·Σ(w·c·s)/Σ(w·c)`, `confidence = Σ(w·c)/Σ(w)`, verdicts `<25 credible,
<50 mixed, <75 suspicious, ≥75 likely_larping`, `insufficient_data` if words <25 or conf <0.3.

1. **Full coverage** — a: w10 c1.0 s0.5; b: w10 c0.5 s1.0.
   bluff = 100·(5+5)/(10+5) = **66.7**; confidence = 15/20 = **0.75** → `suspicious`.
   Implementation agrees. ✔ (arithmetic, rounding, band edges 25/50/75 all correct)
2. **Sparse coverage (CR-01)** — 10 enabled rules w10 each (Σw=100); only `a` scored, s0 c1.0; rest missing/low-conf.
   PRD as written: confidence = 10/100 = **0.1 < 0.3 → `insufficient_data` → denied/too_quiet**.
   Implementation: confidence = 10/10 = **1.0**, bluff 0 → `credible` → band `granted_strong` → **granted**.
   This is a verdict flip caused purely by missing evidence. Note the existing test
   `aggregate.test.js:56-70` *asserts* the current behaviour (`confidence == 1` with 3 of 4 rules
   not evaluated) — the test encodes the bug; PRD/internal.md do not state the denominator scope
   explicitly, so CR-01 needs an integrator ruling, but "confidence" that ignores missing rules
   makes the `<0.3 → insufficient_data` gate nearly unreachable.
3. **No evaluated rules** — only a video rule, scored s1 c1: both readings give bluff 0,
   confidence 0 → `insufficient_data`. ✔ Zero-confidence (c=0.19 < 0.2) behaves the same per-rule. ✔

### Checked and found OK (verified by running unless noted)

- **DELETE during processing does not resurrect the session**: slow judge (250 ms), DELETE at 60 ms → no session row, no report, `/result` 404 after the job settles. The job's transaction re-checks the session (`routes.js:245`) and rolls back; the error-path UPDATE is a no-op on a missing row. ✔
- **Report persistence is atomic**: transcript + claim_checks + report + status flip are one
  `transaction()` (`routes.js:244-255`); FK ordering is safe (session checked inside the txn).
  The gap is not atomicity but *duplicate* claim_checks on double-submit (CR-05) and the stale
  `created_at` on report `ON CONFLICT` update (minor, by reading).
- Sequential double-submit → 409 ✔; band edges at threshold 50 ✔; injection precedence ✔;
  template split/join substitution is `$`-pattern-safe ✔ (`decide.js:88`).
- Rate limiter limit/off-by-one within a window and `Retry-After` ✔; `clientIp` loopback-only
  trust matches the deployment model ✔ (by reading).

### Test gaps (existing suite asserts too little)

- `aggregate.test.js` asserts CR-01's wrong confidence (see above) and never tests sparse-coverage verdicts.
- `game-api.test.js` has **no** concurrent-submit, topic-vs-submit race, DELETE-during-processing,
  restart-recovery, report-delete-then-result, or sweeper-vs-running-job tests.
- `decide.test.js` has no threshold <15 or >75 cases.
- No test for AI body-read timeout, emoji/unicode topics, or `before=` with offsets.

## Prioritised fix list (hand to implementers)

**1. CR-04 + CR-05 — make state transitions atomic (game).** Replace check-then-await-then-UPDATE
with conditional UPDATEs and check `changes`:
```js
// submit, after saveBody succeeds:
const r = db.prepare("UPDATE sessions SET status='processing', larp_clip_path=?, expires_at=?, updated_at=? WHERE id=? AND status='topic_done'").run(...);
if (r.changes === 0) { await removeFile(filePath); throw new ApiError(409,'already_submitted',...); }
// topic commit transaction: UPDATE ... SET status='topic_done' ... WHERE id=? AND status IN ('created','topic_done')
//   and throw/rollback if changes===0. Also clear old claim_checks before inserting in the job txn.
```

**2. CR-03 + CR-09 — recover `processing` on startup; never drop jobs silently (game).**
On handler creation (or `initGameDb`), for each `processing` row: re-enqueue if `larp_clip_path`
still exists on disk, else mark `error` with the generic message. Make `enqueue` after close
throw/return false and have the route check before persisting `processing`.

**3. CR-01 — confidence denominator (scoring; needs integrator ruling on PRD reading).**
```js
const totalWeight = rubric.reduce((s,r)=>s+Math.max(0,finiteOr(r.weight,0)),0); // all enabled rules passed in
const confidence = totalWeight>0 ? Math.round((weightedConf/totalWeight)*1000)/1000 : 0;
```
Then fix `aggregate.test.js:68` expectation and add the sparse case.

**4. CR-02 — threshold before granted_strong (scoring + pipeline copy).**
```js
if (score < th && score < 15) return 'granted_strong';
if (score < th) return 'granted';
if (score >= 75) return 'denied_hard';
return 'denied';
```
Apply identically in `decide.js` and `pipeline.js:pickBandLocal` (better: delete the local copy).

**5. CR-06 — done-without-report (game).** In `/result`, `done && !report` → `404 not_found`
(or delete the orphan session then 404); and let the sweeper delete `done` sessions older than
retention whose report is gone.

**6. CR-07 — sweeper vs running jobs (game).** Extend `expires_at` at submit
(`expires_at = now + sessionTtlMs` in the submit UPDATE) and skip sessions in the queue's
running set in `sweepNow`.

**7. CR-08 — AI timeout must cover the body (ai-client).** Move `clearTimeout`/`removeEventListener`
to after `readBodyText(res)` completes (wrap the whole fetch+body in the timed section).

**8. CR-11 — sweep error sessions + avoid full scan (game).**
```js
db.prepare("SELECT * FROM sessions WHERE expires_at<? AND status IN ('created','topic_done','error')").all(nowIso)
```
(error sessions past expiry → delete with files; transcripts cascade.)

**9. CR-13/CR-19 — one sanitizer, code-point truncation, real word count (game/scoring).**
Use `decide.sanitizeTopic` everywhere (delete `sanitizeTopicLocal` divergence); truncate with
`[...t].slice(0,60).join('')`; `wordCount`: count tokens matching `/[\p{L}\p{N}]/u`.

**10. CR-12/CR-15/CR-16/CR-17/CR-18/CR-10/CR-14 (P2 batch).** Sliding-window limiter (or accept
fixed-window but document 2×); normalize `before` via `new Date(before).toISOString()`; add
`unhandledRejection` logging in `server/index.js` main + `.catch(()=>{})` on the
`requireSession` cleanup chain; aggregate: record `seen` before confidence/video checks so
"first wins" holds for duplicates; validate evidence against the exact `safeTranscript` sent;
raise/retune `requestTimeout` for `/topic` and bail out on `req.aborted` before committing;
snapshot threshold (and scenario id already suffices) into the queue item at submit.

## Reproduction

All `running` findings reproduce deterministically with `qa/review/logic.test.mjs`
(todos CR-01…CR-19) against in-process servers with fakes — no network/ffmpeg/keys needed:
`node --test "qa/review/*.test.mjs"`.
