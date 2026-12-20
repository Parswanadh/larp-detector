# judge-latency — status

## Goal
LARP clip → verdict fast for the conversational game (contracts/voice-api.md:
time-to-result ≤7 s p50 / ≤11 s p90) without accuracy regression. Owned paths:
server/scoring/**, server/claims/**, server/lib/**, server/media/**,
qa/latency/judge/**, this file. Public signatures unchanged (additive only).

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
whitelist/caps and injection.js untouched. Live `qa/redteam/run.mjs --runs 1`
NOT re-run before deadline (needs supervised :8787) — see Next.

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
- Integrator: re-run `qa/redteam/run.mjs --runs 1` post-merge (10/10 check).

## Next
- Claims stage (p50 6.5 s) is the bottleneck: A/B verification effort 'none'
  on the bench; consider extract-model/config changes only with bench proof.
- Re-run live redteam; re-measure e2e via qa/latency suite once the voice
  layer lands (game clips are shorter than eval clips).
