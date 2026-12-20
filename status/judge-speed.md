# judge-speed — status

## Goal
Cut time-to-result p50 (budget ≤7 s verdict text) toward the model floors
without regressing eval quality (27-clip YouTube eval: agreement 24/25→0.92
bench, AUC 1.0 hist / 0.958 bench; claims merged-call round-2 bench). Owned:
server/scoring/**, server/claims/**, server/lib/**, server/game/pipeline.js,
eval/**, qa/latency/judge/**, docs/JUDGE-SPEED.md, this file. Deadline 18:50.

## Done
- Synced worktree (`git fetch && git merge origin/main` = already up to date).
- MEASURE: attempted the 27-clip before-bench — **blocked**: provider
  rejected all 214 calls with a spend-limit error (0 tokens). Bogus output
  discarded. Timeline instead assembled from provenance-labelled sources
  (see docs/JUDGE-SPEED.md): local extract timings today (8 files×2,
  p50 1573–1673 ms, raw in qa/latency/judge/js-extract.json), historical
  eval transcribe (n=27, p50 2573 ms), after2b judge bench (n=27, judge
  p50 5105/p90 6247, claims 4884/6242, rules 4569/5142). Estimated TTR
  p50 ≈9.3 s / p90 ≈12.2 s. ≤7 s p50 shown floor-blocked (serial
  extract+transcribe ≈4.2 s + judge floor ≈4.9 s).
- FIX R2-05: `Infinity` timeouts in server/lib/ai.js no longer hit Node's
  `setTimeout(Infinity)`→1ms clamp (per-attempt timer only for finite
  budgets; default sleep waits for abort on non-finite waits). Flipped the
  qa/review2 todo to a real passing test.
- Rules tail hedge: identical duplicate shard call after `RULES_HEDGE_MS`
  (default 6500, 0 disables), first valid wins, loser aborted via signal.
  Offline test: 400 ms slow shard beaten in 31 ms.
- Transcribe cache: bounded (16) in-memory content-hash cache in
  server/lib/ai.js (`AI_TRANSCRIBE_CACHE=0` disables); transcript text
  only, non-empty only.
- pipeline.js: `sniffAudioOnly` helper (+tests) for the audio-only fast
  path on submit; not yet wired (routes.js is live-server's).
- docs/JUDGE-SPEED.md: timeline, floors, eval guard, shipped/not-shipped
  hunt table, speculative `client_transcript` design + risks (design only).

## Numbers (real)
- Extract local (today): run1 p50 1573/p90 2461 ms, run2 p50 1673/p90 3359 ms (n=16 each).
- Judge (after2b bench, current code): p50 5105 / p90 6247 ms; claims 4884/6242; rules 4569/5142; agreement 0.92, AUC 0.958, $0.00133/clip judge.
- Transcribe (historical eval n=27): p50 2573 / p90 3496 ms.
- Estimated TTR: p50 ≈9.3 s → after this round p50 unchanged for first-time
  encounters (hedge/cache/fastpath are tail/replay/audio-only), p90 tail
  capped by hedge (unmeasured live — spend limit). Eval deltas: none
  measurable live; all shipped changes are distribution-neutral by
  construction (identical duplicate call; exact-bytes cache).

## Decisions (and why)
- No quality-affecting default changes (effort/shard count/claim caps):
  cannot A/B while the key is spend-limited; round-2 already rejected
  effort `none` for claims.
- Hedge over shard-count increase: caps the slowest-shard tail without
  multiplying transcript input per encounter.
- Transcribe cache over judge-result caching: exact-bytes hit returns the
  identical API transcript; verdict caching would freeze a stochastic sample.
- `client_transcript` designed, not implemented: routes.js not owned; the
  overlap/quote re-validation design is in docs/JUDGE-SPEED.md.

## Requests to others
- live-server: wire `sniffAudioOnly` (server/game/pipeline.js) into the
  submit job mirroring the /topic fast path; confirm fake-dep tests.
- Integrator: decide on `client_transcript` speculative claims (only ≤7 s
  path identified; design + risks in docs/JUDGE-SPEED.md). Consider adding
  `undici` dep for a keep-alive dispatcher (zero-dep blocks custom Agent;
  existing 45 s warm timer in voice/warm.js already covers model cold-start).
- Integrator/owner: provider key hit its spend limit during this run —
  raise it, then re-run the paired bench (command in docs/JUDGE-SPEED.md).
- DEPLOY docs: new env knobs `RULES_HEDGE_MS` (6500), `AI_TRANSCRIBE_CACHE`.

## Next
- Live paired bench + effort/escalation A/Bs under the noise guard
  (agreement ≥0.92−1 clip, AUC ≥0.958−0.08) once spend limit is raised.
- If hedge fires often in production timings, tune `RULES_HEDGE_MS` from
  reported `timings_ms.rules` distribution.

## Final (18:14)
- `npm test`: 559 tests, 556 pass, 0 fail, 3 todo.
- PR: https://github.com/Parswanadh/larp-detector/pull/54 (base main, not merged).
- Integrator confirmed spend limit (429 at 18:14): live "after" numbers are
  NOT MEASURED (no retries). Added `qa/latency/judge/run.mjs` wrapper so the
  paired bench is one command after the limit is raised (`--dry-run` verified
  offline; resolves the eval-runner dirs + shared transcript cache).
