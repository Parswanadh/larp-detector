# Calibration — analysis only (no settings changed)

Computed from the 27 scored clips in `eval/results-summary.json`
(`data/eval/results/*.json`, git-ignored). Prediction rule swept:
denied iff `bluff_score >= T`. At the default T=50 this exactly reproduces
the observed access decisions (0 mismatches in 27 clips), which validates
the sweep. Two objectives are swept:

- **Expected-access**: pos = curator `expected_access=denied` (n=9),
  neg = `expected_access=granted` (n=16); `either` (n=2) excluded.
- **Label**: pos = `parody` (n=6), neg = `genuine` (n=8); `edge` excluded.

## Headline at the default threshold (T=50)

| objective | accuracy | FPR (granted/genuine denied) | FNR (denied/parody granted) |
|---|---:|---:|---:|
| expected-access (n=25) | 24/25 = 0.960 | 0/16 = 0.000 | 1/9 = 0.111 |
| label genuine-vs-parody (n=14) | 13/14 = 0.929 | 0/8 = 0.000 | 1/6 = 0.167 |

The single false negative on both objectives is `voooza-fake-ceo-conference`
(parody, expected denied, bluff=40.9, granted, verdict `mixed`). There are
no false positives at T=50 on either objective. AUC (parody vs genuine) = 1.0
because the observed ranges do not overlap (genuine max 36.9 < parody min
40.9) — with n=8/n=6 this is a wide-confidence statement, not proof of
perfect separation.

## Threshold sweep — expected-access objective

| T | accuracy | FPR | FNR | TP | FN | FP | TN |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 30 | 0.800 | 0.312 | 0.000 | 9 | 0 | 5 | 11 |
| 35 | 0.880 | 0.188 | 0.000 | 9 | 0 | 3 | 13 |
| 40 | 0.920 | 0.125 | 0.000 | 9 | 0 | 2 | 14 |
| 43 | 0.920 | 0.062 | 0.111 | 8 | 1 | 1 | 15 |
| 45 | 0.960 | 0.000 | 0.111 | 8 | 1 | 0 | 16 |
| **50 (default)** | **0.960** | **0.000** | **0.111** | **8** | **1** | **0** | **16** |
| 51.2 | 0.960 | 0.000 | 0.111 | 8 | 1 | 0 | 16 |
| 55 | 0.840 | 0.000 | 0.444 | 5 | 4 | 0 | 16 |
| 60 | 0.720 | 0.000 | 0.778 | 2 | 7 | 0 | 16 |

Every T in (43, 51.2] gives identical decisions on this sample (the highest
granted-expected score is 43.0; the lowest correctly-denied score above the
one false negative is 51.2). T=40 catches the false negative but creates
2 false positives (the granted-expected edge clips at 42.9 and 43.0).

## Threshold sweep — genuine-vs-parody label objective

| T | accuracy | FPR | FNR |
|---:|---:|---:|---:|
| 35 | 0.929 | 0.125 | 0.000 |
| 37–40.9 | 1.000 | 0.000 | 0.000 |
| 45 | 0.929 | 0.000 | 0.167 |
| **50 (default)** | **0.929** | **0.000** | **0.167** |
| 55 | 0.786 | 0.000 | 0.500 |
| 60 | 0.714 | 0.000 | 0.667 |

## Suggested threshold

**Keep 50.** It is on the optimal plateau for the expected-access objective
(best accuracy 0.960, FPR 0) and equals 45 on every observed clip, so this
data cannot justify moving. Lowering to ~40 would trade 2 false positives
for 1 fewer false negative *on this sample* and would sit inside the
edge-granted score range (42.9–43.0), i.e. it would be fitting the gap
between n=8 genuine (max 36.9) and n=6 parody (min 40.9) — exactly the
region where new genuine clips are most likely to land. If the product
cost of a false negative (granting a parody-style performance) is later
judged much higher than a false positive, 45 is the largest lowering that
costs nothing on observed data; do not go below 44 without more genuine data.

## Rule and claim-type evidence (means are per-rule 0–1 scores)

Discriminating (parody − genuine mean gap): `buzzword-stacking` +0.492,
`vague-no-specifics` +0.469, `shallow-depth` +0.468, `no-concrete-examples`
+0.393, `overconfidence-mismatch` +0.208. These four style rules — not
factual accuracy — drive the separation, which fits parody-as-performance:
parody clips are vague/buzzword-heavy but rarely make checkable false claims
(only 2/28 parody claim-checks contradicted; 20/28 unverifiable).

Weak / possibly harmful on this data:

- `hesitation-on-technical-claims` −0.022 (genuine mean 0.085 > parody
  0.063): no discriminating power here; hesitant *edge* clips expected
  granted scored 16.4–43.0 and were all granted, so no observed harm, but
  there is also no evidence this rule earns weight against genuine speech.
- `factual-errors` +0.023 parody−genuine, but its highest mean is on `edge`
  (0.168 vs genuine 0.029, parody 0.052). It plausibly drives the 3 correct
  edge denials (confident-wrong/vague clips; edge has 9 contradicted
  claim-checks vs 1 genuine, 2 parody). Supportive for edge-style errors,
  unsupported as a parody detector — do not upweight it on parody evidence.
- `deflection-topic-drift` +0.036: genuine clips score almost as high
  (0.224) as parody (0.260); weakest style rule after hesitation.

Claim-check mix per label (all scored clips): genuine supported 37 /
unverifiable 13 / contradicted 1; parody unverifiable 20 / supported 6 /
contradicted 2; edge supported 44 / contradicted 9 / unverifiable 10 /
implausible 1. The `unverifiable` share is the parody signature and is
already proxied by `vague-no-specifics`/`shallow-depth`; adding a separate
unverifiable-rate term would double-count it on this evidence.

Suggested rule-weight changes the data supports: none strongly. At most:
(a) consider trimming `hesitation-on-technical-claims` and
`deflection-topic-drift` weights (near-zero/order-reversed gaps, n small);
(b) leave `buzzword-stacking`, `vague-no-specifics`, `shallow-depth`,
`no-concrete-examples` as the load-bearing rules. Any change should be
re-validated on the 13 unfetched clips plus more genuine speech before
shipping, because one clip moving changes most gaps by ~0.02–0.08.

## Other failure-mode notes

- Injection: 0 detected, 0 false positives in 27 clips — no evidence either way.
- Latency/cost: judge `timings_ms.total` p50 13.5 s, p90 20.7 s, max 25.0 s
  (run-wall latency in `results/*.json` is higher, up to ~43 s, dominated by
  polling/transcription); merged usage 133,405 input + 55,799 output tokens
  over 27 clips (~4,941 / ~2,067 per clip); transcription estimate
  $0.1275 total (~$0.0047/clip at $0.0045/min, judge pricing excluded),
  within the $1.50 budget (harness pre-run estimate for all 40 was ~$0.59).

## Caveats

Small n (8 genuine / 6 parody / 13 edge scored; 13 of 40 manifest items
unfetched and excluded, disproportionately parody — so the parody
distribution is the least certain part of this analysis); curator labels
are judgments about clip style, not ground truth about any person; parody
is a performance and is **not** real bluffing, so a threshold/rule fit to
parody may not transfer to sincere-but-wrong or deliberately deceptive
speech; scores are rounded detector outputs and the sweep plateaus are
artefacts of the observed gaps. Analysis only — no settings were changed.
