# post-merge-qa status

## Goal
Post-merge regression pass on the REAL supervised server (merged main incl. PRs #26–#28) via loopback :8787 and the Cloudflare tunnel: e2e, security blackbox, load/concurrency, `stage`/`queue_position`, and rate-bucket checks. Driver in `qa/post-merge/`; report in `qa/post-merge/RESULTS.md`.

## Done
- Synced worktree to `origin/main` (`git fetch && git merge --no-edit`, already up to date at afef1f0 #28).
- Wrote repeatable driver `qa/post-merge/run.sh` (+ `qa/post-merge/probes.mjs`); URLs/paths via args/env only; node always run with `env -u OPENAI_API_KEY` + `OPENAI_API_KEY_FILE`.
- Ran full pass 16:28–16:32 IST (logs in `qa/post-merge/logs/`): e2e loopback, e2e tunnel, blackbox, loadtest N=8/concurrency 8 spoofed IPs, curl stage-poll probe, poll-bucket and expensive-bucket probes, cleanup + health re-check.

## In progress
Nothing — pass complete, all checks green. PR opened against `main` (not merged, per instructions).

## Decisions (and why)
- Rate-bucket probes use distinct spoofed IPs (198.51.99.x, trusted from loopback) to avoid contaminating e2e/loadtest buckets.
- Expensive-bucket abuse uses bogus-session topic POSTs: the expensive limiter runs before session lookup, so the 429 behaviour is exercised with zero AI spend and zero leftover sessions.
- Stage probe submits one expert session and polls `/result` with `curl` every ~400 ms; it never queues (concurrency 4 idle), so `queue_position` is correctly absent — queueing is evidenced by loadtest queue-wait timings instead.

## Requests to others
None. No defects found; no server-source changes requested or made.

## Next
Integrator: merge PR. Optional follow-up: capture a `queue_position>0` sample during an 8-session burst (loadtest does not record stage fields; would need a dedicated burst poll probe) if the integrator wants that field visually confirmed, not just code- and timing-verified.
