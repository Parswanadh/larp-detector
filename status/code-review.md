# code-review — status

## Goal
Rigorous independent LOGIC review of the production backend (state machines, aggregation math,
persistence, limiter, contract drift); deliver `docs/CODE-REVIEW.md` + `qa/review/**` regression tests; PR to main. Read-only on source.

## Done
- Read PRD, contracts (internal/game-api/openapi/db/game), all backend modules + tests.
- Hand-calculated PRD §8a aggregation (3 examples); found denominator divergence (CR-01).
- Ran live experiments (in-process `createServer` + fakes, direct unit calls): confirmed CR-01, CR-02, CR-03, CR-04, CR-05, CR-06, CR-07, CR-08, CR-11, CR-12, CR-13, CR-19 by running; CR-09, CR-10, CR-14, CR-15, CR-16, CR-17, CR-18 by reading (exact lines in report).
- Verified SAFE by running: DELETE-during-processing (no resurrection), report txn atomicity, sequential double-submit 409, band edges @th=50.
- `qa/review/logic.test.mjs`: 19 tests — 6 pass, 13 todo (confirmed bugs asserting correct behaviour), 0 fail. Command: `node --test "qa/review/*.test.mjs"`.
- `docs/CODE-REVIEW.md`: findings table CR-01..CR-19 sorted by severity with verified-by column, §8a hand-calcs, test gaps, prioritised fix list with snippets.

## In progress
- Done: committed (`a155870` + status update), pushed `feat/code-review`, PR https://github.com/Parswanadh/larp-detector/pull/21 opened against main (not merged, per instructions).

## Decisions (and why)
- CR-01 classified P0 under PRD §8a as written (Σ over enabled rules); flagged explicitly that internal.md doesn't resolve denominator scope and an existing test asserts current behaviour — integrator ruling needed. Reported honestly rather than silently assuming.
- Tests use `{ todo: 'CR-xx …' }` for confirmed-but-unfixed bugs per assignment, keeping the suite green while encoding correct behaviour.

## Requests to others
- integrator: rule on CR-01 denominator scope; assign fixes per Priortised fix list in docs/CODE-REVIEW.md (game: CR-03/04/05/06/07/09/11; scoring: CR-01/02/17/18; ai-client: CR-08; game/scoring: CR-13/19).

## Next
- After PR merges: re-run qa/review todos as fixes land; flip each todo to a normal test as its fix merges.
