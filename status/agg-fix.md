# agg-fix — status

## Goal
Close CR-17 (aggregate duplicate/factual edge cases) and CR-18 (evidence
validated against the wrong transcript copy) in `server/scoring/**`, offline
only, with a replay gate before shipping CR-17b's verdict-number change.

## Done
- **CR-17a** (`server/scoring/aggregate.js`): separate `seen` set marked on
  first sight of a known rule's score, before exclusion checks. A
  low-confidence (or video/disabled) first duplicate now blocks later valid
  duplicates; the rule stays in `not_evaluated`. Real test flipped in
  `test/defect-fix.test.js` + aggregate-level test in
  `server/scoring/aggregate.test.js`.
- **CR-17b** (`server/scoring/aggregate.js`): zero-claim / all-unverifiable
  factual sentinel (score exactly 0, confidence exactly 0.2, emitted by
  `server/claims/score.js`) is skipped in aggregate — unverifiable never
  counts (contracts/internal.md). `ClaimResult.factual` still reports 0.2.
  New real tests in `test/defect-fix.test.js` + `aggregate.test.js`. Shipped
  only because the replay gate passed (below).
- **CR-18** (`server/scoring/rules.js`): new exported
  `safeTranscriptForModel()` (marker-strip + 50 000-char slice) is the single
  builder for both the prompt copy and evidence validation;
  `validateRuleScores` applies it internally (idempotent) and `scoreRules`
  passes the prompt copy. Beyond-cap and marker-only quotes dropped. Todo
  flipped in `test/defect-fix.test.js`; marker case added in
  `server/scoring/rules.test.js`.
- **Replay harness** `qa/scoring/replay.mjs` (args: input json dirs,
  `--rubric`, `--word-count`; nothing about the corpus hardcoded). Embeds the
  verbatim pre-fix aggregate as OLD, imports current `aggregate.js` as NEW,
  recomputes access via `decide()` on stored threshold/injection, prints
  per-clip bluff/verdict/access deltas, agreement, AUC, flips, GATE line.
- Docs: `docs/SCORING-EDGE.md` (what/why + replay table); CR-17/CR-18 status
  rows updated in `docs/CODE-REVIEW.md` (per task instruction).

## Replay results
Command: `env -u OPENAI_API_KEY node qa/scoring/replay.mjs <eval-runner data/eval/results> <eval-harness data/eval/results> qa/redteam qa/voice/persona`
Calibration (pre-fix): OLD replay reproduced stored bluff for 27/27 YouTube
eval clips; agreement 24/25; AUC 1.0 (genuine n=8, parody n=6), matching
`eval/results-summary.json`.

- YouTube eval (27 done): agreement 24/25 old = 24/25 new; AUC 1.0 → 1.0;
  **0 granted↔denied flips**; no verdict-band changes. 7 sentinel clips move
  +1.1…+3.6 bluff, −0.038 confidence (business-bs-language-course +3.1,
  economics-game-theory-yale +2.3, mitchell-webb-brain-surgeon +3.2,
  physics-superposition-mit +1.1, vague-jim-rohn-growth-speech +2.8,
  viva-la-dirt-league-acronyms +3.5, voooza-startup-mission +3.6); other 20
  clips Δ0. Full table in `docs/SCORING-EDGE.md`.
- Earlier samples (2 clips, rubric v20): Δ0 both; stored bluffs differ
  0.5–1.1 under the default rubric (weights drifted since capture).
- `qa/redteam` + `qa/voice/persona` results: no per-rule scores stored
  (skipped by the script) — not replayable.
- CR-17a replay delta is 0 by construction on these corpora (no duplicate
  rule_ids stored); CR-18 does not affect scores.

## Decisions (and why)
- CR-17b implemented as an aggregate sentinel check (score 0 ∧ confidence
  exactly 0.2 on `factual-errors`) rather than changing
  `ClaimResult.factual`, because contracts/internal.md specifies
  confidence 0.2 for zero claims and the task locates the fix in the
  aggregate. Known caveat: a genuine exactly-0/0.2 factual would also be
  skipped (documented in SCORING-EDGE.md).
- `seen` is separate from `evaluated` so excluded first scores still appear
  in `not_evaluated` (existing tests + flipped todo require this).
- CR-18 applied inside `validateRuleScores` (idempotent helper) in addition
  to passing `safeTranscript` from `scoreRules`, so any future direct caller
  also validates against the model copy.

## Requests to others
- Integrator: merge PR; note `docs/CODE-REVIEW.md` edits were made per task
  instruction though the file is normally integrator-owned.
- No requests to claims/ai-client/game. No contract files changed.

## Next
- Integrator merges. Follow-up (optional, not in this PR): if a future
  rubric/sentinel change is wanted, prefer an explicit `verifiable` flag on
  the factual RuleScore over the 0/0.2 sentinel.

## Verification
- Targeted: `env -u OPENAI_API_KEY node --test "test/defect-fix.test.js" "server/scoring/*.test.js" "server/claims/*.test.js"` → 160 pass, 0 fail, 0 todo.
- Full: `env -u OPENAI_API_KEY npm test` → 632 tests, 630 pass, 0 fail, 2 todo
  (pre-existing unrelated R2-04/R2-06 in qa/review2).
