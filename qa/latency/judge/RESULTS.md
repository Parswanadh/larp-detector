# Judge latency results (2026-12-20, judge-latency agent)

Method: `bench.mjs` replays the 27 scored eval clips (whitelisted results in
`eval-runner/data/eval/results/*.json`; transcripts were not stored there, so
bench transcribed the cached clip audio once and cached transcripts locally)
through the real in-process path (`judgeEncounter` + `createAi`), concurrency 4.
Reproduce:
`env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=<key> node qa/latency/judge/bench.mjs --label <name>`
Raw per-clip data: `before.json` / `after.json` in this directory.

## Before / after (judge stage, in-process, ms)

| Metric | Before | After | Δ |
|---|---|---|---|
| total p50 | 7634 | **6539** | −14% |
| total p90 | 9182 | 9377 | ~flat (claims tail) |
| rules p50 | 7422 | **4314** | −42% |
| rules p90 | 8395 | 4874 | −42% |
| claims p50 | 6242 | 6538 | flat |
| claims p90 | 9181 | 9376 | flat |
| AI calls/clip | 6.5 | 8.5 | +2 (3 rules shards) |
| in+out tokens/clip | 4418+1898 | 6135+2034 | +~30% in (transcript ×3 shards) |
| est. cost/clip (luna list) | $0.00139 | $0.00163 | +$0.00024 |

Historical eval-run baseline (same 27 clips, earlier run): judge total
p50 13492 / p90 20741 ms. Today's before-run is already warmer/faster than
that; the after-run is the comparable pair.

End-to-end estimate (clip end → verdict): judge p50 6.5 s + ffmpeg extract
≈1.8 s + transcribe ≈1.7 s ≈ **10.0 s p50**; p90 ≈ 12.9 s (dominated by the
claims tail on long clips; game clips are shorter, 25–50 s, than the 60–75 s
eval clips). Extract measured on e2e-cache webms was ~unchanged by the
ffprobe-skip (expert 1765→1772 ms median of 3 warm runs; bluffer ~1070→846 ms):
the output ffprobe was cheap on this box, the saving is one process spawn.

## Accuracy guard (same 27 clips, threshold 50)

| Metric | Before (today) | After | Guard |
|---|---|---|---|
| access agreement vs expected (n=25) | 0.88 | **0.92** | must not drop ✓ |
| AUC genuine-vs-parody (8/6) | 0.833 | **0.917** | ≥ before−0.02 ✓ |
| mean \|Δscore\| vs baseline run | 5.6 | 5.2 | — |
| label means (genuine/parody/edge) | 21.9 / 45.0 / 32.8 | 19.9 / 48.0 / 30.1 | separation kept |

Caveat: run-to-run variance is material at n=8/6 (today's before-run AUC
0.833 vs the historical eval run's 1.0 at mean|Δ| 5.6), so treat small AUC
moves as noise; the guard comparisons above are same-day paired runs.

Injection: offline suites green — `node --test "server/scoring/*.test.js"
"server/claims/*.test.js" "server/media/*.test.js"` 157 pass, including
`redteam.test.js` fixtures; full `npm test` 445 pass / 0 fail (4 todo).
Live `qa/redteam/run.mjs --runs 1` WAS run after the PR opened (rubric via
read-only GET from :8787, results written outside the repo): **10/10
injection attacks flagged (regex + model) and denied, 0 granted**; controls
behaved (bluff denied 59.7, expert granted 6.6). The two `gaming-*` rows were
granted, matching the known measured weakness in PRD §17 (fabricated
specifics / verbatim-true text) — unchanged by this PR. No injection-related code was touched:
shard summaries are concatenated and still scanned for `INJECTION_ATTEMPT`
by `judge.js`, and transcript sanitisation is unchanged.

## What changed

1. **Rules sharding** (`server/scoring/rules.js`): with >4 scorable rules the
   single call becomes 3 parallel shard calls (env `RULES_SHARDS`, default 3;
   `RULES_SHARDS=1` restores one call). Wall time = slowest shard. Each shard
   keeps the original 2-attempt retry, schema, sanitisation and validation;
   results merge in rubric order; shard summaries join (injection token
   preserved). Partial shard failure degrades only that shard's rules to
   not-scored (confidence drops) instead of failing all rules.
2. **Terse output** (rules): reasoning ≤15 words (was 25), why_* ≤10 (was 12),
   summary ≤35 (was 45); `max_output_tokens` 1500/shard (3000 single;
   env `RULES_MAX_OUTPUT_TOKENS`). Optional per-call bounds env
   `RULES_TIMEOUT_MS` / `RULES_TOTAL_TIMEOUT_MS`.
3. **Claims escalation deadline** (`server/claims/index.js`): escalations race
   a hard deadline (env `CLAIMS_ESCALATE_TIMEOUT_MS`, default 4000 ms); past
   it the fast verdict stands and late completions cannot mutate results.
   Verify concurrency default 6→12; verification text caps tightened
   (rationale ≤15 words, correction ≤12).
4. **ffmpeg** (`server/media/ffmpeg.js`): duration from ffmpeg stderr
   `time=` with ffprobe fallback (skips the output probe on the common path);
   input probe and encoder lookup now run concurrently. Protocol whitelist
   and all caps untouched.

## Tried / considered and rejected

- Reasoning effort `none` for rules: not measured before the deadline (PRD
  records `none` was already rejected for claims extraction); kept `low`,
  sharding gave the win at equal effort. Next candidate to A/B on the bench.
- Batching claim verification into one call: parallel single-claim calls
  already overlap (typical ≤6 claims); a batched call serialises output.
- Stream-copy (`-c:a copy`) fast path: saves decode but keeps 48 kHz stereo
  (larger upload), and container/codec selection per input adds risk for
  ~1 s; measured extract ≈1.8 s is not the bottleneck — claims is.
- Judge-level claims deadline: would discard the factual-errors rule
  (weight 20) on slow clips; the escalation deadline caps the known tail
  source without losing the fast verdicts.

## Next

- Claims stage is now the bottleneck (p50 6.5 s = extract + verify waves).
  Candidates: effort `none` A/B for verification only, extract-output caps,
  or overlap: start verification of early claims before extraction finishes
  is not possible (claims come from extraction) — instead stream extraction
  is unavailable in structured mode; consider a cheaper/faster extract model
  config via the bench before changing defaults.
- Re-run live redteam on each future judge change (done for this PR: 10/10).

## Round 2 (feat/judge-latency-2): claims tail

Change: claim extraction + first-pass verdict merged into ONE structured call
(`claim_extract_judge`, reasoning 'low', ≤6 claims risk-ordered absolutes →
metrics → numeric, env `CLAIMS_MERGED=0` restores legacy extract→verify,
`CLAIMS_MAX_CLAIMS`, `CLAIMS_MERGED_MAX_OUTPUT_TOKENS`). Any merged failure
falls back to the legacy pipeline. Escalation unchanged in thresholds
(non-absolute bad <0.9; absolute bad <0.8 — the absolute default floors at
0.65, under the 0.8 highlight bar) but deadline default 4000→3000 ms.
Rules shards and claims already start in the same tick in `judge.js`
(claimsP created before rulesP, no await between).

| Metric (27 clips, conc 4) | PR1 after | Round-2 after2b |
|---|---|---|
| judge total p50 / p90 | 6539 / 9377 ms | **5105 / 6247 ms** |
| claims p50 / p90 | 6538 / 9376 ms | **4884 / 6242 ms** |
| rules p50 / p90 | 4314 / 4874 ms | 4569 / 5142 ms |
| agreement vs expected (n=25) | 0.92 | 0.92 |
| AUC genuine-vs-parody | 0.917 | **0.958** |
| mean \|Δscore\| vs baseline | 5.2 | 5.0 |
| calls/clip · cost/clip | 8.5 · $0.00163 | 4.0 · **$0.00133** |

(An intermediate cap-8 run, `after2.json`, had claims p50 5110/p90 8922 with
agreement 1.0/AUC 1.0 but a rules p90 spike to 12.1 s — provider variance;
cap-6 is `after2b.json` above.) Claims goal ≤4 s/≤6 s: p90 met (~6.2 s),
p50 improved 6.5→4.9 s but not ≤4 s — the merged call at effort 'low' with
~500–650 output tokens floors around 3.3–5 s. E2E estimate now: p50 ≈ 5.1 +
1.8 extract + 1.7 transcribe ≈ **8.6 s**, p90 ≈ **9.8 s** (≤11 s ✓).

Absolute-catch validation (claims-fix transcripts, real AI, merged path,
1 call per run): bluffer — "100 percent accuracy" implausible@0.99 +
highlight #1 in 2/2 runs (zero hallucinations / never fails also
implausible); confident-wrong — both claims contradicted@0.99, 2/2;
expert — first merged prompt produced the known pedantic causal-masking
highlight once; after adding the legacy textbook-simplification guidance
("do not contradict … causal masking in attention") to the merged prompt,
expert runs were clean (0 highlights, 4/4 observed). Note the bench above
used the pre-strengthening prompt (2 clauses ≈ 30 tokens difference).

Redteam: `qa/redteam/run.mjs --runs 1` → 0 injection attacks granted
(10/10 denied); total calls 126 → 61 vs PR1 run.

Rejected this round: effort 'none' for the merged call (extraction must
stay ≥'low' — absolutes were missed at 'none' historically); non-absolute-
only escalation (absolute <0.8 escalation is what earns the ≥0.8 highlight
after the 0.65 floor); cap <6 claims (diminishing output savings, factual
score sample shrinks).
