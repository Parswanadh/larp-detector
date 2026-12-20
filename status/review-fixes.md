# review-fixes — second-pass review of fix wave (#26/#27/#28)

**Goal:** Independent review of PRs #26–#28 (diff `43cd77f..afef1f0`): hunt regressions/races in
scoring denominator + bands, AI timeouts, atomic claim/recovery/sweeper/rate limits/`stage`/
`queue_position`/tie-break. Deliver `docs/CODE-REVIEW-2.md` + offline proof tests. Read-only on source.

**Done:**
- `git fetch && git merge origin/main` (already up to date at `afef1f0`).
- Full diff read of `server/scoring`, `server/lib/{ai,config}.js`, `server/game/{routes,pipeline,limits}.js`,
  `server/index.js`, `ops/{start,stop}.sh`, `contracts/openapi.yaml`, `docs/{API,DEPLOY}.md`.
- `docs/CODE-REVIEW-2.md`: findings R2-01…R2-10 (file:line, verified-by-running vs by-reading, repro, fix snippet), verified-correct list, demo verdict.
- `qa/review2/review2.test.mjs`: 17 offline tests (fakes only) — 12 pass pinning verified-correct behaviour
  (aggregate NaN/zero/video edges, decide threshold-first, AI body+total deadlines, claim rollbacks,
  queue_position FIFO, poll-bucket split, `before=` tie-break, intended startup recovery, no-late-publish),
  5 `{todo}` pinning confirmed defects R2-01, R2-02, R2-04, R2-05, R2-06.

**In progress:** nothing — committed + PR opened (see integrator note below for URL).

**Decisions (and why):**
- P1 = R2-01 (`pickBandLocal` copy diverges from `decide()` for `threshold<15`, `score∈[threshold,15)`;
  fallback-only, access stays correct via `accessFor` but band/review_line contradict access) and
  R2-02 (`processing` rows excluded from sweeper/`requireSession`, so a leaked claim polls
  `processing/queued` forever; recovery only at startup). No P0: all normal paths verified working.
- R2-04 downgraded to P2: late judge completion proven NOT to overwrite `error` with `done`;
  harm is wasted AI spend + concurrency overshoot, not wrong verdicts.
- R2-03/R2-07/R2-08/R2-09/R2-10 marked by-reading (grep/diff), honestly not claimed as reproduced.

**Requests to others:**
- Integrator/`game`: fix R2-01 (delete or align `pickBandLocal`) and R2-02 (sweeper terminal escape for
  stale non-queued `processing` + wrap post-claim awaits in rollback) before any threshold<15 demo.
- `ai-client`: R2-05 (`Infinity`/huge timeouts → `setTimeout` clamp) — cap in `parseTimeoutMs`.
- `ops`/docs: R2-08 pid-reuse guard in `ops/stop.sh`; R2-09 document `AI_TIMEOUT_MS`/`AI_TOTAL_TIMEOUT_MS`
  in DEPLOY.md/check-env and the `ISO|session_id` cursor in openapi `before`.

**Next:** integrator triage of R2-01/R2-02; `fix-*` agents own the patches (this agent is read-only on source).

**Verification:**
- `node --test "qa/review2/*.test.mjs"` → 17 tests, 12 pass, 5 todo, 0 fail.
- `node --test contracts/openapi.test.mjs` → 14/14 pass.
- `node --test server/scoring/{decide,aggregate,judge}.test.js server/game/{game-api,pipeline}.test.js server/lib/{ai,config}.test.js` → 79/79 pass.
- Verdict in report: safe to demo **yes, with conditions** (single instance; threshold ≥15; env timeouts at
  defaults; restart clears any leaked `processing` row).
