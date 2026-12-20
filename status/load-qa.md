# load-qa status

## Goal
Real-server load QA for ~10–30 concurrent demo players: improve `ops/loadtest.mjs`
for the real two-step flow, run staged spend-capped bursts (N=1; N=6; N=12 spoofed;
N=12 @ JOB_CONCURRENCY=4 comparison; tunnel N=3), quantify queue/rate-limit limits,
recommend demo env settings. Budget ≈$1.50 / ~34 judged encounters used.

## Done
- `ops/loadtest.mjs` improved (backward-compatible, tests 17/17 green):
  `--topic-clip`, repeatable round-robin `--larp-clip`, `--ramp-seconds`,
  `--spoof-ips` (CF-Connecting-IP, loopback only), `--admin-token-file`
  (queue-wait vs judge-ms from `/api/reports`), `--pid-file` RSS/CPU,
  backoff polling (500 ms→4 s, 429/503 rides out), error classes
  (429/503/5xx/4xx/timeout), p90s, throughput. Spend gate now also trips on
  explicit real clips against localhost. Burst model: concurrency caps topic
  phase, barrier submit (ramp>0 staggers instead).
- All staged runs executed against the real supervised server (8787) + one
  temporary JOB=4 instance on 8797 (killed after) + tunnel sanity N=3.
  Key numbers in `qa/load/RESULTS.md`: JOB=2 N=12 → TTR p50 39.6 s/max 79.7 s,
  queue-wait max 66 s; JOB=4 N=12 → p50 23.6 s/max 43.6 s, judge-ms unchanged;
  6 players on 1 IP → 12 poll-429s, results held to window reset (44.58 s ×4).
- Verified: sessions DELETEd every run; media empty after runs (one transient
  2-file observation after N=6, gone <90 s later — unattributed); RSS flat ~112 MB;
  tunnel adds ~0.1–0.4 s/req, negligible vs judging.
- `qa/load/RESULTS.md` written (method, results table, findings, recommendations, repro).

## In progress
- Committing/pushing/PR (this file's final update).

## Decisions (and why)
- Barrier-burst semantics for ramp=0: without it, client concurrency would hide
  the server queue (workers stuck polling). Topic-phase semaphore + barrier
  models a room finishing speeches together.
- Queue-wait estimator TTR − judge-total kept (not poll-lag-corrected); bias
  ≤~3 s documented via N=1 floor instead of changing estimator mid-experiment.
- Recommended JOB_CONCURRENCY=4 (measured) over 6 (unmeasured).
- Did not touch leftover media files or the supervised server/cloudflared.

## Requests to others
- game: env-configurable rate limit; exempt/separate-bucket GET /result polling
  (no env knob exists today; 6 players/1 IP already 429, 1 poll/s frontend caps at ~3/IP/min).
- game/integrator: expose queue position/stage in /result (players see bare
  `processing` for up to ~80 s at N=12/JOB=2, ~3 min extrapolated at N=30).
- game: media cleanup before publishing done, or short-age orphan sweep.
- ops/integrator: larp.pid contains bash wrapper pid, not node — fix start.sh;
  set JOB_CONCURRENCY=4 for the demo.

## Next
- Integrator: merge; apply env `JOB_CONCURRENCY=4`; decide rate-limit fix before
  demo if venue Wi-Fi (single NAT IP) is expected.
