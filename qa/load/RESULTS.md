# Load-QA results — real server, real clips, staged bursts

Date: 2026-12-20 (local). Tool: `ops/loadtest.mjs` (improved in this branch).
Clips (paths passed by `--topic-clip`/`--larp-clip`, nothing hardcoded):
`topic.webm` (8.5 KB) for every topic step; `expert.webm` (~40 s speech) and
`bluffer.webm` (~10 s) round-robin for submit steps unless noted.
Spend: 34 judged encounters total (1+6+12+12+3) ≈ $0.34 of the ~$1.50 budget.

Method notes

- New loadtest semantics: `--concurrency` caps the pre-submit topic phase; with
  `--ramp-seconds 0` all sessions then submit behind a barrier (a room finishing
  speeches together), so the server queue sees a true simultaneous burst.
  `--ramp-seconds N` staggers starts instead. Polling backs off 500 ms → 4 s and
  rides out transient poll 429/503 (Retry-After aware), like a frontend should.
- `--spoof-ips` sends a distinct `CF-Connecting-IP` per session, loopback bases
  only (server trusts that header only from loopback peers, `server/game/limits.js`).
- Queue wait ≈ time-to-result − admin `timings_ms.total` (from `/api/reports/<id>`,
  token read from file, never printed). It includes ≤ ~3 s of polling granularity:
  the N=1 baseline shows a 2.9 s floor where true queue wait is ~0.
- Every session is DELETEd after its result (in `finally`), pass or fail.
- Main server: supervised on 127.0.0.1:8787, `JOB_CONCURRENCY=2` (default).
  Its pid file (`data/logs/larp.pid`) contains the `bash ops/start.sh` wrapper
  pid, not the node pid — stats below use the real node pid (child, found via
  the listening socket). Second instance (port 8797, `JOB_CONCURRENCY=4`, temp
  DB/media, random admin token) was killed after its run; 8787 untouched.

## Results (all real runs)

| Run | n | Server | Client conc. | IPs | TTR p50 | TTR p90 | TTR max | Judge p50 | Queue-wait p50/max | Errors | Wall / throughput |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Baseline | 1 | 8787, JOB=2 | 1 | 1 | 15.5 s | — | 15.5 s | 12.7 s | ~0 (2.9 s meas.) | none | 18.7 s / 3.2·min⁻¹ |
| Small burst, one IP | 6 | 8787, JOB=2 | 3 | 1 (no spoof) | 44.6 s | 44.6 s | 44.6 s | 8.8 s | 27.7 s / 36.9 s | 12 poll-429 (recovered) | 50.5 s / 7.1·min⁻¹ |
| Burst, distinct IPs | 12 | 8787, JOB=2 | 6 | 12 (spoof) | 39.6 s | 67.7 s | 79.7 s | 11.4 s | 30.2 s / 66.0 s | none | 93.2 s / 7.7·min⁻¹ |
| Burst, distinct IPs | 12 | 8797, JOB=4 | 6 | 12 (spoof) | 23.6 s | 35.6 s | 43.6 s | 12.2 s | 14.1 s / 29.8 s | none | 49.6 s / 14.5·min⁻¹ |
| Public tunnel sanity | 3 | via trycloudflare, JOB=2 | 3 | 1 (CF) | 22.5 s | 30.2 s | 30.2 s | 15.4 s | 2.3 s / 15.9 s | none | 44.9 s |

Per-step details (selected): topic p50 2.5–2.9 s in every run (one 13.4 s
outlier in both the N=12 local and tunnel runs — upstream API variance, not
server-side queuing; topic runs inline in the request). Submit-accepted
p50 17–41 ms local. Tunnel adds ~0.7 s to the first request per connection
(TLS/edge) and ~70–400 ms per request after that (create p50 78 ms, submit
p50 432 ms vs ~40 ms local) — negligible next to 10–20 s judging.

Memory: main node RSS 109 → 112 MB across the N=12 burst (flat; CPU <1%).
JOB=4 instance 62 MB at start → 112 MB warm, then flat. No growth trend.

Media/sessions: after N=1, N=12 (both servers) and tunnel runs,
`data/media` was empty immediately and all sessions were DELETEd. After the
N=6 run, two files (291 KB `.ogg`, 310 KB `.webm`, timestamps inside the run)
were present at first listing and gone ~90 s later with no intervention from
us; could not be attributed definitively (job `finally` removes raw+extracted
paths in routes.js, but `done` is published by transaction commit just before
that `finally` runs, and other actors share this host). See Findings.

## Findings

1. **JOB_CONCURRENCY=2 is the demo bottleneck.** Judge time is ~11–12 s/job
   (mean) regardless of concurrency (API-bound; JOB=2 mean 11.8 s vs JOB=4
   11.4 s), so throughput scales with concurrency: 7.7 → 14.5 sessions/min
   measured, TTR max at N=12 halved (79.7 s → 43.6 s). At JOB=2 with 12
   simultaneous submits, half the room waits >30 s *in queue* before judging
   even starts (queue-wait p50 30 s, max 66 s). Extrapolation: 30 people at
   once → last player ~170 s at JOB=2, ~85 s at JOB=4 (judge ~11.5 s × ceil).
2. **The player sees only `{"status":"processing"}`** (`GET /result`, no queue
   position, no stage, no ETA) for the entire queue+judge wait — up to ~80 s
   for the last of 12 at JOB=2, ~3 min for the last of 30. Nothing distinguishes
   "queued #9" from "being judged now".
3. **120 req/min/IP rate limit bites legitimate play behind one IP (venue NAT).**
   Per encounter a client makes 5 fixed requests (scenario, create, topic,
   submit, DELETE) + polls. With our backoff poller (→4 s) that's ~12 polls at
   TTR 15 s, ~22 at 80 s. Measured: just **6 players on one IP** produced 12
   poll-429s; four sessions that had finished judging were all released at
   44.580–44.582 s — i.e. held until the fixed window reset. A naive 1 poll/s
   frontend needs ~45 req/player at TTR 40 s, so **2–3 players per IP-minute**
   exhaust the budget. No hard failures occurred only because the poller backs
   off on 429; a frontend that treats 429 as fatal loses those encounters.
   There is **no env knob** for this limit (grep: `RateLimiter` default
   120/60 s in `server/game/limits.js`, constructed from opts only — no
   `process.env` read), unlike `JOB_CONCURRENCY`/`MAX_CLIP_BYTES` which are envs.
4. **pid file points at the bash wrapper**, not node (3.6 MB bash shown vs
   112 MB real RSS) — ops monitoring via `data/logs/larp.pid` is misleading.
5. Media leftovers (transient, see Method): after N=6 two files lingered <~90 s.
   The 30-day `sweepDir` retention would never clean a true orphan quickly;
   recommend removing files before publishing `done`, or a short-age orphan sweep.
6. No 5xx, no timeouts, no OpenAI-side throttling observed at JOB=4 with
   6 concurrent topic calls + 4 concurrent judges. Topic-step latency is
   upstream-variance dominated (2.6 s p50, occasional 13 s).

## Recommendations (env / settings for the demo)

- `JOB_CONCURRENCY=4` (measured; consider 6 — unmeasured — if the OpenAI tier
  allows, judge calls are the constraint). This alone halves worst-case wait.
- Rate limit: **code change needed** (no env exists): exclude `GET /result`
  polling from the limiter or give polls their own bucket (e.g. 600/min/IP),
  and/or raise the public limit and make it env-configurable
  (`RATE_LIMIT_PER_MIN`). Until then, the demo only works safely if players
  are on distinct IPs (own mobile data) — a venue Wi-Fi NAT with >6 players
  will 429 polls. Frontend must back off on 429 (respect `Retry-After`).
- Frontend: show queue progress. Needs server support: expose queue position /
  stage in `/result` (e.g. `{status:'queued', position:n}` vs `'judging'`), or
  at minimum copy that says "in line — this can take a minute at busy times".
  Poll 500 ms → 4 s backoff as in this tool, not a flat 1 s.
- Fix `ops/start.sh` to write the node child's pid into `larp.pid`.
- If 30 people play *simultaneously*, even JOB=4 leaves the last player
  ~85 s queued. Options: JOB=6, staggered play (bribed queue-jumping not
  required — arrivals spread over minutes are fine: JOB=4 sustains ~14/min
  measured burst throughput), or a submit-time 503+Retry-After when queue
  depth exceeds a cap so players can retry instead of staring at
  `processing` for minutes.

## Requests (to game/integrator — load-qa does not own server code)

1. game: env-configurable rate limit + exempt/separate-bucket result polling (Finding 3).
2. game: queue position/stage in `/result` response (Finding 2) — contracts change, integrator to approve.
3. game: remove media files before committing `done`, or orphan sweep with short max-age (Finding 5).
4. ops/integrator: `larp.pid` should contain the node pid (Finding 4); set `JOB_CONCURRENCY=4` in demo env.

## Repro

```sh
node ops/loadtest.mjs --base http://127.0.0.1:8787 --sessions 12 --concurrency 6 \
  --topic-clip /tmp/opencode/e2e-cache/topic.webm \
  --larp-clip /tmp/opencode/e2e-cache/expert.webm --larp-clip /tmp/opencode/e2e-cache/bluffer.webm \
  --spoof-ips --yes-spend-money --poll-timeout-ms 300000 \
  --admin-token-file /home/parshu/projects/larp/secrets/admin_token \
  --pid-file /tmp/opencode/load/server.pid   # real node pid, see Finding 4
node --test "ops/*.test.mjs"   # 17/17 pass
```

Raw logs from these runs were kept outside the repo during the session
(`/tmp/opencode/load/run-*.log`); numbers above are taken from them.
