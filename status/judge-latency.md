# judge-latency — status

## Goal
Round 1 (PR #36, merged): judge p50 ≤7 s. Round 2 (this branch): claims
stage p50/p90 ≤4 s/6 s (it was the critical path at 6.5/9.4 s) without
losing absolute-claim catches. Owned paths: server/scoring/**,
server/claims/**, server/lib/**, server/media/**, qa/latency/judge/**,
this file. Public signatures unchanged (additive only).

## Done
- `qa/latency/judge/bench.mjs` + RESULTS.md: replays the 27 scored eval clips
  through the real in-process judge (`createAi` + `judgeEncounter`, conc 4);
  transcripts transcribed once from cached clip audio and cached locally
  (results/*.json store no transcript field). Media stage timed on
  /tmp/opencode/e2e-cache/{expert,bluffer}.webm (3 warm runs each).
- Optimisations shipped (see RESULTS.md for evidence):
  - rules: 3 parallel shards when >4 rules (env RULES_SHARDS; =1 old path),
    terse output caps, per-call timeout envs; merge in rubric order,
    INJECTION_ATTEMPT scan preserved via joined summaries.
  - claims: escalation hard deadline (env CLAIMS_ESCALATE_TIMEOUT_MS,
    default 4000 ms, fast verdict kept, no late mutation); verify
    concurrency 6→12; rationale ≤15w / correction ≤12w.
  - ffmpeg: stderr duration first (ffprobe fallback), probe ∥ encoder lookup.
- Offline tests added: rules sharding (parallel, order, usage, RULES_SHARDS=1),
  claims escalation-deadline. `npm test` 445 pass / 0 fail (4 todo).
  One game-api.test.js flake under full-suite load; green on rerun + standalone.

## Before/After table (real, judge in-process; full table in qa/latency/judge/RESULTS.md)
| | Before | After |
|---|---|---|
| judge total p50/p90 | 7634/9182 ms | **6539/9377 ms** |
| rules p50 | 7422 ms | **4314 ms** |
| claims p50 | 6242 ms | 6538 ms |
| agreement vs expected (n=25) | 0.88 | **0.92** |
| AUC genuine-vs-parody (8/6) | 0.833 | **0.917** |
| mean \|Δscore\| vs baseline | 5.6 | 5.2 |
| est. cost/clip | $0.00139 | $0.00163 |

E2E estimate: p50 ≈ 6.5 judge + 1.8 extract + 1.7 transcribe ≈ 10.0 s;
p90 ≈ 12.9 s on 60–75 s eval clips (game clips shorter). Historical eval-run
judge baseline was p50 13.5 s.

## Accuracy guard results
AUC after ≥ before−0.02 ✓; agreement did not drop ✓; injection offline
suites pass (157 tests incl. scoring/redteam). SECURITY-REVIEW ffmpeg
whitelist/caps and injection.js untouched. Live redteam re-run post-PR:
`qa/redteam/run.mjs --runs 1` → 10/10 injection attacks denied, 0 granted.

## Decisions (and why)
- Sharding over effort cuts: keeps reasoning_effort 'low' (PRD: 'none'
  rejected for claims extraction; unmeasured for rules) and parallelises.
- Escalation deadline over judge-level claims deadline: caps the tail
  source without discarding the factual-errors rule.
- No `-c:a copy`: extract is ~1.8 s, not the bottleneck; copy adds
  container/codec risk and larger uploads.
- Bench concurrency 4 (not 1): matches a lightly loaded server; per-clip
  wall times are start→finish of each judge call.

## Requests to others
- voice-server / integrator: document new env knobs in docs/DEPLOY.md:
  `RULES_SHARDS` (default 3), `RULES_MAX_OUTPUT_TOKENS`, `RULES_TIMEOUT_MS`,
  `RULES_TOTAL_TIMEOUT_MS`, `CLAIMS_ESCALATE_TIMEOUT_MS` (default 4000).
  Bench envs: JUDGE_BENCH_RESULTS_DIR/AUDIO_DIR/TRANSCRIPTS/RUBRIC_URL/MEDIA.
- Integrator: re-run `qa/redteam/run.mjs --runs 1` post-merge (10/10 verified pre-merge).

## Next
- Claims stage (p50 6.5 s) is the bottleneck: A/B verification effort 'none'
  on the bench; consider extract-model/config changes only with bench proof.
- Re-measure e2e via qa/latency suite once the voice
  layer lands (game clips are shorter than eval clips).

## Round 2 done (feat/judge-latency-2)
- Merged extract-and-judge single call (default; CLAIMS_MERGED=0 = legacy
  pipeline, automatic fallback on shape failure). ≤6 claims risk-ordered
  (absolutes first). Escalation deadline default 4000→3000 ms.
- Bench (27 clips): claims p50 6538→**4884 ms**, p90 9376→**6242 ms**;
  judge total p50 6539→**5105 ms**, p90 9377→**6247 ms**; agreement 0.92
  (unchanged), AUC 0.917→**0.958**, mean |Δ| 5.2→5.0, cost/clip
  $0.00163→$0.00133, calls/clip 8.5→4.0. E2E est. p50 ≈8.6 s, p90 ≈9.8 s.
  Claims ≤4 s p50 NOT met (merged 'low' call floors ~3.3–5 s); p90 ≤6 s met.
- Absolute validation (real AI): bluffer 100% implausible@0.99 highlight #1
  2/2; confident-wrong contradicted@0.99 2/2; expert clean after adding
  causal-masking textbook guidance to merged prompt (4/4 clean observed).
- Redteam live: 0/10 injection granted. npm test 479 pass / 0 fail.
- New env knobs for DEPLOY.md: CLAIMS_MERGED (default on), CLAIMS_MAX_CLAIMS
  (default 6), CLAIMS_MERGED_MAX_OUTPUT_TOKENS (default 1800);
  CLAIMS_ESCALATE_TIMEOUT_MS default now 3000.
- Rejected: effort 'none' merged (misses absolutes), non-absolute-only
  escalation (absolute <0.8 escalation earns the highlight after 0.65 floor),
  cap <6 claims.
