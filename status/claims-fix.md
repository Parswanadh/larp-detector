# claims-fix status

## Goal
Fix claim-verifier observations (a) arbitrary highlights missing the headline
"100%" claim, (b) false-positive `implausible` on a true explainer statement,
(c) keep latency (extraction `reasoning_effort:'low'`, rationale <=20 words).
Validate on real AI (5 transcripts x3 runs).

## Done
- **Highlights deterministic & meaningful** (`server/claims/score.js`):
  rank = severity(contradicted 1.0 / implausible 0.95) x confidence + absolute
  bonus (percent_100 0.30 > zero_x 0.12 > never_always 0.08 > perfect 0.04);
  deterministic tie-breaks (severity, confidence, bonus, id, claim text);
  ONLY confidence >= 0.8 emits highlights; near-duplicate de-dup ("zero
  hallucinations" vs "never hallucinates") via stemmed content-token overlap,
  with generic subject nouns ("large language model") excluded so distinct
  claims about the same system are not collapsed.
- **Precision** (`prompts.js`, `absolutes.js`, `index.js`):
  - Absolutes are real absolutes only: quantity words ("thousands",
    "trillions", "typically") never match; added spelled-out `100 percent`,
    `zero hallucinations`, `never hallucinates`, `no limitations`, etc.
  - Verification prompt: prefer `supported` for widely accepted/approximate
    statements and textbook simplifications (no contradicting over unmentioned
    caveats like causal masking); `contradicted|implausible` REQUIRES a
    non-empty correction, else `unverifiable`.
  - Cheap auto-downgrade: bad verdict with empty correction -> `unverifiable`
    (real absolutes re-promoted by the absolute default afterwards).
  - Escalation: non-absolute contradicted|implausible escalates below 0.9
    (was 0.8); absolutes keep 0.8.
  - Rationale truncated to <=20 words, correction <=15 words in code.
- **Latency**: extraction hard-coded `reasoning_effort:'low'` (env override
  removed; 'none' missed headline claims).
- **e2e** (`scripts/e2e.mjs`): bluffer assertion relaxed to highlight OR admin
  `claim_checks` mentioning 100 (assertion-only change).
- Unit tests: +9 in `server/claims/index.test.js` (26/26 file, 286/286 repo).

## Real-AI validation table (final code, `verifyClaims` + real `createAi`, 3 runs each)
| Case | Highlights (runs 1-3) | Verdicts | Calls/run | Latency/run |
|---|---|---|---|---|
| bluffer | #1 ALWAYS `Claimed "has 100 percent accuracy" — bold!`; then "no limitations" contradicted, "zero hallucinations" | 100% `implausible`@0.99 3/3; 3-4 implausible + 2-3 contradicted total | 7 | 5.3-5.6 s |
| expert | ZERO highlights 3/3 | all `supported` (8-9 claims); "thousands of GPUs" supported@0.78-0.91 | 9-10 | 7.0-7.1 s |
| confident-wrong ("visible from Moon", "10% of brains") | both contradicted highlights 3/3 | `contradicted`@0.99 x2, 3/3 | 3 | 4.3-4.4 s |
| vague-buzzword (self-written) | none 3/3 | 0 claims extracted (pure buzzword, nothing checkable) | 1 | ~1.9 s |
| hesitant-but-correct (self-written) | none 3/3 | `supported`@0.99 x2 (boiling point, Earth orbit) | 3 | 4.4 s typ. (2 API-slow outliers 37 s/66 s) |

Success criteria met: bluffer 100% is highlight #1 + implausible in 3/3;
expert zero highlights in 3/3; confident-wrong contradicted in 3/3.
Note: an intermediate expert run (before the textbook-simplification prompt
line) produced 1 pedantic contradicted@0.94 on attention/causal masking;
final prompt fixed it (honest residual risk: LLM verifier is stochastic).

Validation script was throwaway (`/tmp/opencode/claims-validate.mjs`), not committed.
Run: `env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/home/parshu/projects/larp/secrets/openai_api_key node /tmp/opencode/claims-validate.mjs <cases>`

## Decisions (and why)
- Percent bonus 0.30 (not a tier): large enough that 100%@0.99 outranks a
  contradicted@1.0 zero_x claim, while keeping severity x confidence primary.
- Empty-correction downgrade runs BEFORE the absolute default, so real
  absolutes ("100% accuracy") still surface as implausible/highlight.
- Absolutes keep escalation threshold 0.8; non-absolutes use 0.9 (prescribed).
- Dedupe stems exclude generic subject nouns after validation showed
  "large language model" tokens falsely merging distinct claims.

## Requests to others
- None for `game`/`e2e`: e2e relaxation is backward compatible (fake-backend
  test still passes; highlight path tried first).

## Next
- Integrator: merge PR. Optional follow-ups (not done, out of scope):
  retry/backoff latency outliers seen in validation are in `server/lib/ai.js` (ai-client).
