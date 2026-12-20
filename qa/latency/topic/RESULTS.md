# Topic-step latency — before/after (real AI, measured 2026-12-20)

Server on :8801 (own DB/media under /tmp/opencode/voice-server/), clip
`/tmp/opencode/e2e-cache/topic.webm` (audio-only, 8492 bytes, 2.4 s),
`JOB_CONCURRENCY=4`, limits raised. Bench: `bench.mjs` (this dir).

## Results (client-measured POST /topic, ms)

| Run set | n (warm = excl. first) | p50 | p90 | min–max | First run |
|---|---|---|---|---|---|
| Before (pre-change code) | 5 | 2936 | 3559 | 2670–3559 | 3963 |
| After (single-call topic+reply, audio fast-path, warm-up) | 10 | 2454 | 2667 | 2405–2691 | 2752 |

Server-Timing breakdown (after, warm p50): `extract;dur=0` (audio-only clips
skip ffmpeg; video clips still use the hardened extractor unchanged),
`stt;dur=559`, `llm;dur=1905`, `total;dur=2450`.

## Reading

- Cold spike gone: first run 2752 ms vs warm p50 2454 ms (warm-up at startup +
  session create + `WARM_INTERVAL_MS` keep-warm). No 14–18 s cold behaviour seen.
- The remaining floor is the fast model itself: a minimal-prompt control call
  (`reasoning_effort=none`, short instructions, same schema) still took
  ~1.8–2.1 s, and plain-text ~1.5 s. STT adds ~0.55 s. So the ≤1.2 s p50
  server-side target is **not reachable with the current fast model**, even
  with zero extract cost; reaching it would need a faster model tier or
  returning a template line without a model call (rejected: lines must be
  generated). Reported honestly rather than cherry-picked.
- Gains kept: ffmpeg extract eliminated for tiny audio-only topic clips
  (was a full ffprobe+encode cycle), one LLM call instead of any duplicate
  work, smaller `max_output_tokens` (100), reasoning `none`, warm-up.

## TTS first-byte (real, same server, verify script)

Uncached synthesis: greeting 1137 ms, topic_reply 1524 ms, verdicts
1469/1654 ms to first byte. Once pre-synthesised (greeting at session create,
topic_reply/verdict in background), repeat `speak` calls: 3–5 ms total.
So the client-perceived latency is ~5 ms on the pre-synthesised path.
