# eval-runner status

## Goal
Run the YouTube-clip evaluation end to end (fetch → temp backend :8798 → run → report), analyse and calibrate, and report the real numbers in `eval/REPORT.md`, `eval/results-summary.json`, `eval/CALIBRATION.md`. Nothing hardcoded; no cookies; keys by file path only.

## Done
- Merged `origin/main` (fast-forward) in worktree `/home/parshu/projects/larp-wt/eval-runner` (branch `feat/eval-runner`).
- Started own backend on :8798 (`JOB_CONCURRENCY=4`, `EXPENSIVE_RATE_LIMIT=1000`, admin token generated at runtime in `/tmp/opencode/eval/admin_token` chmod 600, never printed; killed after the run). Did not touch :8787 or `/home/parshu/projects/larp`.
- Fetch (venv yt-dlp `/tmp/opencode/ytvenv/bin/yt-dlp`, no cookies): pass 1 = 19 ok / 21 unavailable (YouTube rate-limited); retry recovered 8 genuine. **27 clips fetched & scored: genuine 8/13, parody 6/14, edge 13/13. Unavailable/not-fetched: 13 (genuine 5, parody 8), listed by id in REPORT.md.**
- Ran `eval/run.mjs --base http://127.0.0.1:8798 --concurrency 3 --yes`: 27 done, 13 `missing_clip`, 0 errors on fetched clips. Harness estimate for all 40 was ~$0.59; transcription estimate $0.1275 for the 27 scored (within $1.50 budget).
- Generated report via `eval/report.mjs` → `eval/REPORT.md` + `eval/results-summary.json` (machine-readable summary). Calibration sweep (analysis only, settings untouched) → `eval/CALIBRATION.md`. No harness bugs found; no `eval/*.mjs` changes needed.
- Raw media/transcripts/per-clip results remain in git-ignored `data/eval/`; nothing raw committed.

## Real numbers (n=27 scored of 40)
- Agreement vs curator `expected_access` (n=25, `either` excluded): **24/25 = 0.960** (genuine 8/8, parody 5/6, edge-expected 11/11).
- At default threshold 50: **FPR 0/16 = 0.000, FNR 1/9 = 0.111** (expected-access objective). Label objective: FPR 0/8, FNR 1/6 = 0.167.
- **AUC parody-vs-genuine = 1.0** (genuine bluff mean 21.4, range 3.9–36.9, n=8; parody mean 54.5, range 40.9–62.5, n=6; edge mean 31.1, range 7.4–58.6, n=13).
- Sole disagreement: `voooza-fake-ceo-conference` (parody, expected denied, got granted, bluff 40.9).
- Injection: 0 detected, 0 false positives. Latency (judge total): p50 13.5s, p90 20.7s, max 25.0s. Tokens: 133,405 in / 55,799 out over 27 clips.
- Discriminating rules: buzzword-stacking (+0.492), vague-no-specifics (+0.469), shallow-depth (+0.468), no-concrete-examples (+0.393). Weak: hesitation-on-technical-claims (−0.022), deflection-topic-drift (+0.036), factual-errors (+0.023 parody−genuine but highest on edge).
- Suggested threshold: **keep 50** (equals 45 on all observed data; 40 trades 2 FP for 1 FN and fits the small-n gap). Details + caveats in `eval/CALIBRATION.md`.

## Decisions (and why)
- Accepted 13 unfetched items as unavailable/excluded rather than hammering YouTube under the deadline; every rate in REPORT.md is over scored clips only and the exclusions are listed by id with label.
- Temp backend on :8798 with raised `EXPENSIVE_RATE_LIMIT`/`JOB_CONCURRENCY` so the eval itself was not 429-throttled; general limiter (120/min, no env) was not a constraint at concurrency 3.
- Calibration is analysis-only per instructions; no settings, rules, or thresholds were changed in code.

## Requests to others
- Integrator: re-run fetch for the 13 missing ids (5 genuine, 8 parody) when YouTube rate limits allow, then `node eval/run.mjs …` (resumable — the 27 done clips will be skipped) and regenerate REPORT/CALIBRATION before acting on any threshold/rule change. Parody n=6 is the weakest part of this analysis.

## Next
- Fetch remaining 13 clips + score them; re-check whether the genuine/parody gap (36.9 / 40.9) and the T=50 plateau survive.
