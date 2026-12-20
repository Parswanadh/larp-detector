# SCORING-EDGE — CR-17 / CR-18 (agg-fix)

Offline-only fixes (no model calls). Owners: `server/scoring/**`. Tests:
`test/defect-fix.test.js` (flipped CR-17/CR-18 todos + CR-17b),
`server/scoring/aggregate.test.js`, `server/scoring/rules.test.js`.

## CR-17a — first duplicate wins, even when excluded

`server/scoring/aggregate.js`. The "first wins" comment was false for excluded
first scores: `evaluated` was added only on success (confidence ≥ 0.2, not
video/disabled), so a low-confidence first duplicate did not block a later
valid duplicate. Fix: a separate `seen` set is marked when the first score for
a known rule is seen, before any exclusion check; `evaluated` (which drives
`not_evaluated`) is still set only for scores that count. A low-confidence
first score therefore leaves the rule in `not_evaluated` and later duplicates
are ignored (bluff/confidence contributions 0 from that rule).

## CR-17b — zero-claim factual sentinel does not count as evaluated

`server/claims/score.js` emits `{score: 0, confidence: 0.2}` for zero claims
and for all-unverifiable claims (contracts/internal.md: zero claims →
score 0, confidence 0.2; unverifiable never counts). The aggregate treated
that sentinel as evaluated evidence at weight 20, pulling bluff toward 0 and
adding 4/105 ≈ 0.038 confidence. Fix: in `aggregate.js`, `factual-errors`
with clamped score exactly 0 and confidence exactly 0.2 is skipped (listed in
`not_evaluated`). `ClaimResult.factual` still reports 0.2 per contract; only
the aggregate treatment changes. Caveat: a genuine verifiable factual score
of exactly 0 / 0.2 (possible only as a measure-zero coincidence of the
softened formula in `computeFactual`) would also be skipped; impact is at
most removing one zero-score rule's pull toward 0.

### Replay gate (ship condition: no access flips, AUC does not drop)

`qa/scoring/replay.mjs <dir> [dir...]` replays stored per-rule scores through
an embedded verbatim copy of the pre-fix aggregate (OLD) and the current
`aggregate.js` (NEW), recomputing access with `decide()` on stored
threshold/injection. Nothing about the corpus is hardcoded. wordCount is not
stored in eval reports, so it is inferred (stored value if present, else 0
when stored verdict is `insufficient_data` at confidence ≥ 0.3, else 1000);
the same value feeds old and new.

Corpora replayed:

- YouTube eval (`eval/results-summary.json`: 24/25 agreement, AUC 1.0,
  genuine n=8 / parody n=6 at capture): per-clip JSONs in
  `data/eval/results` (27 done). Calibration: OLD replay reproduced the
  stored bluff_score for 27/27 clips, agreement 24/25, AUC 1.0 — the harness
  matches the capture-time aggregate.
- Earlier samples (`eval-harness` data, rubric v20, 2 clips): stored bluffs
  differ by 0.5–1.1 under the default rubric (weights drifted since capture);
  old-vs-new deltas are still comparable and are 0 (no sentinel factuals).
- `qa/redteam/results-*.json`, `qa/voice/persona/results*.json`: no per-rule
  scores stored (24 + 0 records skipped) — not replayable through the
  aggregate, counted as skipped by the script.

Result on the YouTube corpus — 7 clips carry the sentinel; all move up
(removing a zero-score pull), none flips verdict or access:

| clip | label | expected | old | new | Δbluff | Δconf |
|---|---|---|---|---|---|---|
| business-bs-language-course | parody | denied | 54.1 denied | 57.2 denied | +3.1 | −0.038 |
| economics-game-theory-yale | genuine | granted | 36.9 granted | 39.2 granted | +2.3 | −0.038 |
| mitchell-webb-brain-surgeon | parody | denied | 56.8 denied | 60.0 denied | +3.2 | −0.038 |
| physics-superposition-mit | genuine | granted | 18.5 granted | 19.6 granted | +1.1 | −0.038 |
| vague-jim-rohn-growth-speech | edge | denied | 51.2 denied | 54.0 denied | +2.8 | −0.038 |
| viva-la-dirt-league-acronyms | parody | denied | 61.0 denied | 64.5 denied | +3.5 | −0.038 |
| voooza-startup-mission | parody | denied | 62.5 denied | 66.1 denied | +3.6 | −0.038 |

Totals: agreement 24/25 old and new; AUC 1.0 old and new; **0 granted↔denied
flips**; max |Δbluff| 3.6; no verdict-band changes. Gate PASS → CR-17b ships.
The other 20 clips and both harness samples are unchanged (Δ 0). CR-17a also
has zero replay delta: no stored clip contains duplicate rule_ids.

## CR-18 — evidence validated against the text the model saw

`server/scoring/rules.js`. Evidence quotes were checked with
`text.includes(quote)` against the original transcript, but the model saw
`safeTranscript` (marker look-alikes stripped, truncated to 50 000 chars).
Fix: `safeTranscriptForModel()` is now the single helper that builds both the
prompt copy and the validation text; `validateRuleScores` applies it to its
`transcript` argument (idempotent), and `scoreRules` passes the prompt copy
directly. Quotes present only after char 50 000, or quotes consisting of
stripped markers (`<<<TRANSCRIPT>>>`, `</transcript>`, …), are dropped.
Scores/confidence are unaffected (evidence is display-only), so CR-18 has no
replay delta by construction.
