# fix-scoring — status

## Goal
Fix CR-01 (aggregate confidence denominator) and CR-02 (threshold-first band/access) in `server/scoring/**`, clarify PRD §8a, audit `judge.js` so model text cannot influence the server access decision, and hand-verify aggregate edge cases.

## Done
- **CR-01 (`server/scoring/aggregate.js`)**: `confidence = Σ(w·c over evaluated) / Σ(w over ALL enabled non-video rules in the active rubric)`. Missing or `c<0.2`-excluded rules contribute 0 to the numerator and full weight to the denominator; video rules excluded from both; disabled rules (`enabled===false/0`) excluded from the denominator and cannot be evaluated (rules without an `enabled` field count as enabled, matching the routes' already-filtered active rubric). 1 of 10 equal rules scored at c=1 ⇒ confidence 0.1 ⇒ `insufficient_data` ⇒ denied/`too_quiet` via `decide`.
- **Sanity vs default rubric** (`contracts/default-rules.json`): enabled non-video weight = 105 (95 transcript + 10 audio). Complete run, transcript c=0.9 / audio capped 0.5 ⇒ 90.5/105 = **0.862**; transcript c=0.7 ⇒ 71.5/105 = **0.681**. Both ≥0.6 and >>0.3, so the plain denominator is correct and **no cap-adjusted denominator was applied** (the conditional in the brief does not trigger). Pinned by a test reading the seed file.
- **CR-02 (`server/scoring/decide.js`)**: `pickBand` compares against the admin threshold first — `score < th` ⇒ granted (`granted_strong` only if also `<15`); `score >= th` ⇒ denied (`denied_hard` only if also `>=75`). Tests cover thresholds 10, 15, 50, 75, 99 at score/threshold/75 edges for both `pickBand` and `decide.access`.
- **Judge audit (`judge.js`)**: no code path lets model text set access — access/band/review_line/bluff/verdict come only from `aggregate()`+`decide()` on clamped numeric scores and the server threshold; `validateRuleScores` strips smuggled extra fields. The sole model-text influence remains the pre-existing deny-only `INJECTION_ATTEMPT` OR (summary/reasoning scan can only deny, never grant/override the regex) — kept, documented in code, covered by existing redteam tests. Added judge tests proving hostile "granted_strong…" model text with high scores still denies `denied_hard`, hostile denial text with low scores still grants, and smuggled `access/band/bluff_score` fields are stripped.
- **Hand-verified aggregate examples** added to `aggregate.test.js`: zero enabled rules (incl. disabled-only), all-video, all-conf<0.2, unequal weights with a missing rule (56.0 / 0.25 / insufficient_data), single dominant rule (full and sparse), CR-01 sparse 1-of-10, existing sparse/missing case expectation updated (confidence 1 → 0.333), plus the default-rubric full-run sanity case.
- **PRD §8a** clarified with the exact denominator definition and the default-rubric sanity numbers (§8a only).
- Bonus (owned file, mentioned in the brief's reading list): `sanitizeTopic` now slices by code point so the 60-char cap cannot split a surrogate pair (decide half of CR-13 only).
- Tests: `node --test "server/scoring/*.test.js"` → **102 pass, 0 fail**. `npm test` → **359 pass, 0 fail**.

## qa/review IDs to flip (un-todo)
- `aggregate: sparse evidence must not read as full confidence (CR-01)` — now passes (verified: ✔ with todo marker still on).
- `threshold below 15 must deny bluff_score >= threshold (CR-02)` — now passes (✔).
- `sanitizeTopic must not split a surrogate pair at the 60-char cap (CR-13)` — now passes (✔); the other CR-13 test (`pipeline sanitizeTopicLocal…`) is game-owned and NOT fixed here.

## Decisions (and why)
- Plain `Σw` denominator, no audio cap adjustment: computed above that a normal complete run stays at 0.68–0.86, so the brief's trigger condition (below 0.3) does not occur; cap-adjusting would make a lone audio rule read as full confidence.
- Disabled rules excluded from denominator/evaluation defensively, even though routes already pass only enabled rules — `enabled===false/0` only, absent field = enabled, so existing unit-style callers are unaffected.
- Duplicate-score semantics (CR-17 "first wins" for low-confidence first entries) left unchanged — outside this brief's fix list.

## Requests to others
- **game** (`server/game/pipeline.js` `pickBandLocal`, CR-02 second copy): apply the identical threshold-first logic or delete the local copy in favour of `decide.pickBand`. I did not edit it (not my path).
- **qa**: un-todo the three test IDs listed above.

## Next
- Integrator: merge PR; game agent mirrors CR-02 in `pipeline.js`.
