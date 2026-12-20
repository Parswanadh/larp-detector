# Post-merge regression pass — RESULTS (2026-12-20 ~16:28–16:32 IST)

Target: supervised server on merged `main` (incl. PRs #26/#27/#28) at
`http://127.0.0.1:8787` and via Cloudflare quick tunnel
`https://updated-patients-colours-despite.trycloudflare.com`.
Driver: `qa/post-merge/run.sh [BASE_URL] [TUNNEL_URL] [CACHE_DIR] [MEDIA_DIR]`
(+ `qa/post-merge/probes.mjs`); logs in `qa/post-merge/logs/`.
All node runs used `env -u OPENAI_API_KEY` with `OPENAI_API_KEY_FILE` pointing at the
secret file; no cookies; server/cloudflared never touched. `GET /api/health` =
`{"ok":true,"rubric_version":45,"ai_configured":true}` before and after.
Every session created by e2e/loadtest/probes/blackbox was DELETE-d; final
`ls data/media` (server media dir) = empty, health still ok.

## Real results

| Check | Result | Key numbers |
|---|---|---|
| e2e loopback (`scripts/e2e.mjs`, 4 cases) | **PASS** | expert granted (judge 20090 ms); bluffer denied, highlights start `Claimed "our model has 100% accuracy" — bold!` (9039 ms); injection denied (8039 ms); silent denied (6031 ms) |
| e2e tunnel (same 4 cases) | **PASS** | expert granted (12121 ms); bluffer denied, highlights start with the 100% claim (9906 ms); injection denied (7982 ms); silent denied (7783 ms) |
| Security blackbox (`qa/security/blackbox.mjs` vs :8787) | **PASS** | 24 PASS, 0 FAIL, 0 SKIP |
| Loadtest N=8, concurrency 8, `--spoof-ips`, topic+expert/bluffer clips | **PASS, 0 step errors** | wall 35052 ms, 13.7 sess/min; time-to-result p50 11563 ms, p90=max 31616 ms (min 11562, mean 19087); per-session [11562,11562,11563,11562,23606,23609,27612,31616] |
| Loadtest queue behaviour (JOB_CONCURRENCY default 4) | **PASS (two waves)** | judge-ms p50 9444 / max 20348; queue-wait-ms p50 3791, later sessions 11268–12551 ms vs first wave 2118–3791 ms — consistent with 4 concurrent jobs, sessions 5–8 queued behind wave 1 |
| `/result` additive `stage` while processing (curl polls, 1 session) | **PASS** | `stage` present on every processing poll: `transcribing` (t=17–2914 ms) → `judging` (t=3328–11215 ms) → `done` access=granted at 11632 ms (29 polls). `queue_position` absent throughout (correct: only present while queued; a lone job under concurrency 4 never queued). `done` carries no stage/queue_position. Compressed poll sequence (29 polls): `transcribing`×8 → `judging`×20 → `done`; full sequence in `logs/probes.log` |
| Poll bucket: 1 IP GET /result at 5 req/s × 20 s (100 req) | **PASS** | statuses `{"200":100}`, 0×429 — separate generous bucket confirmed |
| Expensive bucket: 30 rapid POST /topic from 1 IP | **PASS** | `{"404":20,"429":10}`, first 429 at request 21 (= default 20/min/IP expensive limit) |

Topic-step timings (e2e): 2629–3693 ms loopback, 2669–2850 ms tunnel; all topics
resolved to "Large language models". Loadtest topic p50 2718 ms, transcribe p50 1150 ms.

## Defects

None found. No regressions vs the merged fix wave (#26 scoring, #27 AI client,
#28 atomic submit / recovery / timeouts / rate-limit env / stage+queue_position).

Minor observations (not defects):
- Single-session probe never exhibits `queue_position` (by design — queued jobs only);
  queueing under burst is instead evidenced by loadtest queue-wait timings above.
- Bluffer highlights now lead with the 100% claim on both loopback and tunnel,
  so even the strict (pre-relaxation) e2e assertion would pass.

## Requests

None (no server-source changes needed or made).
