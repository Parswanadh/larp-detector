# Greeting pool — latency measurement (real API, localhost:8809)

Date: 2026-12-20 ~17:45 local. Server: this worktree's `server/index.js` on
127.0.0.1:8809 with its own throwaway DB/media under
`/tmp/opencode/greeting-pool/` (the supervised :8787 server and any tunnel
were never touched). Key via the project's own config
(`OPENAI_API_KEY_FILE=/home/parshu/projects/larp/secrets/openai_api_key`,
always run with `env -u OPENAI_API_KEY`). No cookies. One dev server at a
time; each mode got a fresh DB.

## How to reproduce

```bash
# pool OFF (legacy inline generation), then in another shell:
env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/abs/secrets/openai_api_key \
  PORT=8809 ADMIN_TOKEN=<throwaway-local-token> DB_PATH=/tmp/opencode/greeting-pool/off.sqlite \
  MEDIA_DIR=/tmp/opencode/greeting-pool/off/media GREETING_POOL_SIZE=0 \
  node server/index.js
env -u OPENAI_API_KEY node qa/latency/greeting/measure.mjs \
  --base-url http://127.0.0.1:8809 --scenario-id velvet-rope --count 20 --label pool-off

# pool ON (default size 6): wait for "[greeting-pool] scenario velvet-rope ready (6)"
# in the server log (+ a few seconds for the last lines' TTS pre-synthesis), then:
env -u OPENAI_API_KEY node qa/latency/greeting/measure.mjs \
  --base-url http://127.0.0.1:8809 --scenario-id velvet-rope --count 20 \
  --label pool-on --pace-ms 2000
```

`measure.mjs` takes args only. It times 20 sequential `POST /api/sessions`
for one scenario, prints the first 6 greetings, and does a speak check
**first** on a fresh session (reported separately): `POST …/speak
{kind:"greeting"}` immediately after that create.

## Result a — session create latency (real numbers)

| Mode | n | p50 | p90 | min | max |
|---|---|---|---|---|---|
| pool off (`GREETING_POOL_SIZE=0`, legacy inline) | 20 | **1790 ms** | **1940 ms** | 1669 ms | 2226 ms |
| pool on (`GREETING_POOL_SIZE=6`, paced 2000 ms between creates) | 20 | **10 ms** | **12 ms** | 7 ms | 15 ms |
| pool on, **burst** (pace 0, first run — see caveat) | 20 | 7 ms | 8 ms | 6 ms | 63 ms |

Target was ≤150 ms p50: met with ~15× headroom in both pool-on runs.
Pool-off numbers are consistent with the ~2.3 s figure measured through the
tunnel before this change (localhost direct is a bit faster).

## Result b — time until the pool is full at startup

Pool-on server process launch → `[greeting-pool] scenario velvet-rope ready (6)`
in the server log: **31 s** (1 s polling granularity, includes process start;
measured twice: 30 s and 31 s). All 6 enabled scenarios warm concurrently
under the global generation cap of 2, so velvet-rope (first in warm order)
fills first; the remaining scenarios logged "ready" over the following
minute while the paced measurement ran (5 of 6 ready by measurement end).
Startup itself never blocks: `/api/health` answered within ~1 s of launch,
greetings just use the template fallback until each pool fills.

## Result c — speak {kind:"greeting"} for a pooled greeting

| Mode | speak ms (first-byte-ish, full body) | bytes | notes |
|---|---|---|---|
| pool off | 1162 ms | 56064 | TTS synthesis starts at create; speak waits on the in-flight synthesis |
| pool on | **9 ms** | 67200 | cache hit: line was pre-synthesised while filling the pool |

Both returned HTTP 200 `audio/mpeg`.

## Result d — variety (velvet-rope, first 6 greetings of each run)

Pool off (12 distinct of 20):
1. "Darling, hold up at the velvet rope. What's your topic, darling?"
2. "Darling, hold up at the velvet rope. What's your topic, darling?" (repeat)
3. "Darling, hold up at the velvet rope—what's your topic?"
4. "Darling, hold up—what's your topic tonight?"
5. "Darling, easy there—what's your topic tonight?"
6. "Darling, hold up at the velvet rope—what's your topic tonight?"

Pool on (12 distinct of 20):
1. "Darling, hold up at the velvet rope. What's your topic, darling?"
2. "Darling, hold up. Nobody slips past my velvet rope without a story. What's your topic, darling?"
3. "Darling, hold up at the velvet rope. What's your topic?"
4. "Darling, hold up at the velvet rope—what's your topic, darling?"
5. "Darling, hold up at the rope—what's your topic tonight?"
6. "Darling, hold up—what's your topic tonight?"

The fast model is itself repetitive for this persona in both modes (same
distinct count); the pool adds no-repeat-of-previous-pick and never pools the
template, but it cannot create variety the model does not produce. No
consecutive repeats occurred in the pool-on paced run.

## Caveat — burst drain (honest trade-off)

In the first pool-on run with `--pace-ms 0`, 20 back-to-back creates took
p50 7 ms but only 7 were distinct: after the initial 6 pooled lines, creates
arrived faster than background refill (~1 generation per 1.8 s at
concurrency 2 ≈ 1.1 greetings/s/scenario sustained) and fell back to the
deterministic template until refills landed. Latency stayed ≤150 ms, as
specified, but greeting variety is then template-only. The paced run above
(2 s spacing, realistic per-player arrivals) is the steady-state number.
Under genuine burst load the pool degrades to the old template fallback
rather than blocking — by design.

## Cost sketch

Pool on: startup warms 6 scenarios × 6 greetings = 36 fast-model calls +
one refill generation (and one TTS pre-synthesis) per consumed greeting.
Pool off: 1 fast-model call per session create. All measurement runs above
(≈180 greeting generations + ≈90 TTS syntheses) are far below the $0.30
budget for this task (fast model, ≤70 output tokens per greeting).
