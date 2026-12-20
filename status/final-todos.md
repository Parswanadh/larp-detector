# final-todos — status

## Goal
Re-run the qa/review + qa/chaos suites after PRs #26/#27/#28: flip `todo` tests whose
behaviour is now fixed into real regression tests (no weakened assertions), keep `todo`
with an accurate file:line reason for still-failing ones, and update the status tables
in docs/CODE-REVIEW.md / docs/CHAOS-REPORT.md (only claim fixed where a test demonstrates it).

## Done
- Merged `origin/main` (`git fetch -q origin && git merge --no-edit origin/main`; already up to date on afef1f0).
- Before: `node --test "qa/review/*.test.mjs" "qa/chaos/*.test.mjs"` → 53 tests, **48 pass, 5 todo, 0 fail**.
  Spec reporter showed 4 todos actually passing (✔ with todo note) and CR-12 still failing (⚠).
- Flipped (removed `todo`, assertions unchanged): **CR-01** (#26), **CR-02** (#26), **CR-13 surrogate** (#26), **CR-08** (#27).
- Kept `todo` with updated reason citing `server/game/limits.js:23-27`: **CR-12**.
- Chaos suite had no `todo` tests left (BUG-01/02/03/04/05 are already real tests and pass).
- docs/CODE-REVIEW.md: added `Status after fix wave (16:40)` column for CR-01..CR-19.
- docs/CHAOS-REPORT.md: added `Status after fix wave (16:40)` section (supersedes TODO rows 5, 11, 15, 18, 23, 25, 26).
- After: review+chaos → 53 tests, **52 pass, 1 todo, 0 fail**; `node --test "qa/*/*.test.mjs"` → 62 tests, **61 pass, 1 todo, 0 fail**; `npm test` → **367 pass, 0 fail, 0 todo**.

## Still open (ID, reason)
- CR-12 — fixed-window rate limiter allows 2x burst at boundary; `server/game/limits.js:23-27`; todo test still fails.
- CR-10 — `server/index.js:57` requestTimeout 30s vs `server/game/routes.js:113` stepTimeoutMs default 45s; no >30s/aborted-topic test.
- CR-14 — threshold re-read at job start (`server/game/routes.js:259`), not snapshotted at submit; no test.
- CR-17 — `server/scoring/aggregate.js:70-79` evaluated only set on success (duplicate first-wins); zero-claim factual needs integrator decision.
- CR-18 — evidence validated against original text, not safeTranscript (`server/scoring/rules.js:95-103` vs `:178-184`).
- CR-09, CR-15, CR-16 — patched by reading in #28/current code but **not test-verified** in qa (no enqueue-after-close / before-offset / server-unhandledRejection tests); marked "not test-verified", not claimed fixed.

## Next
- Integrator: merge PR; game owner to fix CR-12 (sliding window) so the last todo flips; add tests for CR-09/CR-15/CR-16 to close them properly.
