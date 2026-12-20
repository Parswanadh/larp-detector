# Judge speed — latency hunt (2026-12-20, judge-speed agent)

Budget (`ops/latency-budgets.json`): verdict text p50 ≤ 7 s / p90 ≤ 11 s.
**Headline: ≤7 s end-to-end p50 is not reachable with today's serial
transcribe→judge shape, and this round does not claim it.** The floors are
measured below; the one lever large enough to close the gap (starting claims
on the realtime client's transcript hint) is designed here but not shipped
(routes are not this agent's path). What shipped is quality-neutral tail and
retry savings plus a correctness fix.

## ⚠ Live re-measurement was blocked by the provider spend limit

The "before" bench (27 cached eval transcripts, `qa/latency/judge/bench.mjs`,
concurrency 4) was started on current `main`. Every one of the 214 judge calls
was rejected by the provider with a spend-limit error (0 tokens returned), so
no live before/after pair exists for this round and no live stage below was
re-measured. The bogus result file was discarded, not committed. Numbers below
therefore carry explicit provenance: local measurements made today, the paired
27-clip bench from the previous round (`qa/latency/judge/after2b.json`, code =
current `main` judge), and the historical 27-clip eval-run timings in
`eval-runner/data/eval/results/*.json`. Re-running the bench once the limit is
raised is a one-command job (see Next).

## Timeline (clip end → verdict), per stage

| Stage | p50 | p90 | Provenance |
|---|---|---|---|
| ffmpeg extract (probe ∥ encode, mono 16 kHz opus 32k) | 1573–1673 ms | 2461–3359 ms | Local today, 8 real files ×2 runs (e2e-cache webms + 3 eval clips 62–80 s); raw rows in `qa/latency/judge/js-extract.json` (second run saved). Run-to-run spread is machine load from ~8 concurrent agents. |
| transcribe (`gpt-transcribe`, ~250 KB ogg upload) | 2573 ms | 3496 ms | Historical eval run, n=27 (60–80 s clips). Not re-measurable today (spend limit). |
| claims (merged extract+judge, `low`, ≤6 claims) | 4884 ms | 6242 ms | `after2b.json` bench, n=27, conc 4 |
| rules (3 parallel shards, `low`) | 4569 ms | 5142 ms | `after2b.json` bench, n=27 |
| judge total (claims ∥ rules) | **5105 ms** | **6247 ms** | `after2b.json` bench, n=27 |
| aggregate + decide | <1 ms (no I/O, ~10 rules — pure in-memory loops; not separately instrumented because it is three orders below the stages above) | | code inspection |
| queue wait | ~0 single-player; grows linearly past `JOB_CONCURRENCY` (default 4, routes-owned) | | `qa/load/RESULTS.md` |

**Estimated time-to-result today: p50 ≈ 1.6 + 2.6 + 5.1 ≈ 9.3 s; p90 ≈ 12.2 s**
(sum of per-stage p90s is a conservative bound; per-clip stage times are
correlated through clip duration). That matches the task's stated p50 ≈
8.1–11 s. The ≤7 s budget is missed by ~2.3 s at p50.

### Why ≤7 s p50 is not reachable without a shape change (floors)

1. **Serial floor before judging can start: ≈4.2 s p50** (extract 1.6 +
   transcribe 2.6). Claims/rules need the transcript, so this is additive
   unless the client hint (below) or an audio-only fast path applies.
2. **Judge floor ≈4.9 s p50** (claims merged call at effort `low`; round 2
   already rejected effort `none` for extraction — it misses absolute claims).
   Rules at 4.6 s would fit inside claims if claims shrank, but not vice versa.
3. To hit 7 s, judge would need p50 ≤2.8 s **and** the serial stages ≤4.2 s —
   i.e. both a model-latency miracle and overlap. The realistic path is
   overlap (hint transcript, §Speculative), which hides transcribe behind
   claims and lands ≈6.7 s; see risks there.

## Eval quality guard (before/after)

Baseline to defend (27-clip bench, `after2b.json`): agreement vs expected
0.92 (n=25), AUC genuine-vs-parody 0.958 (8/6), mean |Δscore| vs historical
baseline 5.0, judge cost $0.00133/clip (107 calls, ~4.0/clip).

**After-numbers for this round could not be produced live** (spend limit
above). Instead, every change shipped here is distribution-neutral *by
construction*, which is stronger than a noisy n=27 re-run:

- **Rules hedge**: the duplicate is the identical prompt/model/effort/schema
  as the original shard; the first *valid* result wins. Score distribution is
  unchanged; only tail wall-time and ≤1 extra shard's tokens on slow clips
  change. (Unit-proven offline: a 400 ms slow shard is beaten by its duplicate
  in 31 ms.)
- **Transcribe cache**: keyed by SHA-256 of (model, prompt, keywords,
  languages, exact audio bytes). A hit returns the identical transcript the
  API already produced for those bytes.
- **Infinity timeout fix**: only changes behaviour when a caller explicitly
  passes `Infinity` timeouts (previously: every attempt instantly timed out).
- **sniffAudioOnly**: not yet wired into routes; zero behaviour change until
  live-server adopts it.

Known noise (from `qa/latency/judge/RESULTS.md`): at n=8/6, AUC moves
±~0.08 run-to-run (today's before-run 0.833 vs historical 1.0 in round 1), so
any future live guard should require agreement ≥0.92−1 clip and AUC ≥0.958
−0.08 before accepting a quality-affecting change. Offline suites:
rules/claims/scoring/media, redteam fixtures, and injection detection are
untouched except the additive hedge (shard summaries still concatenated and
scanned for `INJECTION_ATTEMPT` by `judge.js`).

## Shipped this round (each a separate commit)

1. **`fix(ai)` R2-05 — `Infinity` timeouts actually disable**
   (`server/lib/ai.js`): `setTimeout(Infinity)` is clamped by Node to ~1 ms,
   so any client configured with `timeoutMs/totalTimeoutMs: Infinity` (which
   `config.parseTimeoutMs` explicitly allows) instantly timed out every
   attempt. The per-attempt timer is now only scheduled for finite budgets,
   and the default backoff `sleep` treats non-finite waits as "wait for
   abort". The documented `todo` test in `qa/review2/review2.test.mjs` is
   flipped to a real passing test.
2. **`perf(rules)` — per-shard tail hedge** (`server/scoring/rules.js`, env
   `RULES_HEDGE_MS`, default 6500 ≈ rules p90×1.3 from `after2b.json`; `0`
   disables): a shard still running at the hedge point launches an identical
   duplicate; first valid result wins, the loser is aborted via `AbortSignal`
   (the real `createAi` honours it; fakes may ignore it, which only wastes
   the duplicate's tokens). Wall-time is the slowest shard, so this caps the
   shard tail that previously ran to the 60 s per-attempt AI timeout.
3. **`perf(ai)` — identical-clip transcription cache** (`server/lib/ai.js`,
   env `AI_TRANSCRIBE_CACHE=0` disables): bounded (16 entries, FIFO),
   in-memory, per client; stores transcript text only, never audio; only
   non-empty transcripts are cached. Saves a full transcribe round-trip
   (~2.6 s p50) on replays and job retries of the same clip. First-time
   encounters are unaffected.
4. **`perf(pipeline)` — `sniffAudioOnly` helper** (`server/game/pipeline.js`):
   mirrors the `/topic` audio-only fast path (audio/* type + container magic
   in the first 16 bytes + ≤5 MiB) so small audio-only LARP clips can skip
   ffmpeg extract (~0.3–2.5 s) entirely. **Not wired**: `routes.js` belongs
   to `live-server`; adoption is a one-line change there (see Requests).

## Hunt findings — candidates evaluated, not shipped (and why)

- **HTTP keep-alive / connection pooling**: warm-up already exists
  (`server/voice/warm.js`: one fast-model call at startup + every 45 s,
  wired in routes). But Node's global `fetch` (undici) default agent closes
  idle sockets after ~4 s, and with **zero npm deps** there is no importable
  `undici.Agent` to raise `keepAliveTimeout`/pool size (`import 'undici'`
  fails; no `node:undici`). A hand-rolled `node:https` transport with an
  `https.Agent({keepAlive:true})` is possible but replaces the FormData/
  body-timeout machinery in `ai.js` — too risky for this round. Recommendation
  to integrator: either add the `undici` dependency for a dispatcher, or
  accept per-call TLS (~50–150 ms, minor vs model floors). Cold-start pain
  historically was model-side (topic 14–18 s cold vs 2.7 s warm), which the
  existing warm timer already addresses.
- **Request size / prompt trims**: rules already emit terse output (≤15-word
  reasoning, ≤10-word why_*, 1 quote) and claims merged output is ~500–700
  tokens. Transcript is sent once per rules shard (3×) — that is the cost of
  sharding's 42% wall win from round 1; input tokens/clip ≈4.0k total.
  Trimming the injection-warning boilerplate saves ~150 tokens/shard but
  touches security wording — not worth it unmeasured.
- **`max_output_tokens` caps**: rules 1500/shard and claims-merged 1800 are
  already above observed outputs; lowering them risks truncated JSON →
  fallback paths that are *slower*. Left alone.
- **Reasoning effort `none` A/B (rules or claims)**: not shipped. It cannot
  be validated while the key is spend-limited, and round 2 measured `none`
  for claims extraction as quality-negative (missed absolutes). Protocol for
  when the limit is raised: run `bench.mjs` three times (default,
  `RULES_REASONING_EFFORT=none`, `CLAIMS_ESCALATE_TIMEOUT_MS=1200`) on the
  27 clips and apply the noise guard above before touching any default.
- **Shard sizing**: 3 shards × ~3 rules is the measured sweet spot from
  round 1 (1 call 7.4 s → 3 shards 4.3 s p50). More shards multiply the
  repeated transcript input; fewer re-serialise output. The hedge (above)
  addresses the remaining tail instead.
- **Early exit / skipping escalation**: claims escalation is already
  hard-deadline capped (3 s, fast verdict stands). Skipping escalation when
  the rules direction is already decisive would require restructuring
  `judge.js` (claims currently finishes before aggregate) and risks the
  absolute-claim highlight path (round 2: absolutes <0.8 escalate precisely
  to earn the ≥0.8 highlight). Not shipped without a live bench.
- **Transcribe speed-ups**: extract already emits mono 16 kHz opus @32k
  (~250 KB/min). Split-parallel transcription by silence was considered and
  rejected for this round: seam/word-boundary errors in the transcript feed
  every downstream judge, and clips are ≤80 s in eval / 25–50 s in game —
  the win is <1 s at real quality risk. The audio-only fast path (helper
  shipped) is the safe 0.3–2.5 s.
- **Polling interval (client-side, document-only)**: the frontend polls
  `/result`; each poll interval adds up to that much latency after the job
  finishes server-side. Poll every 300–500 ms until `done` (the separate
  result-poll rate bucket allows 600/min/IP, so this is safe) instead of
  ≥1 s backoff tails. Frontend-owned; noted here for the client team.
- **Job queue (`JOB_CONCURRENCY`, default 4)**: irrelevant single-player;
  at burst it linearly stacks (qa/load: 8@4 p50 11.6 s TTR). ffmpeg runs via
  `execFile` (async child process) so it does not block the event loop;
  probe ∥ encoder lookup already parallel in `extractAudio`.
- **Caching identical clips**: shipped for transcribe (above). Caching whole
  judge results by transcript hash was rejected: model outputs are
  stochastic by design and a cached verdict would silently freeze one sample.

## Speculative design (NOT implemented): `client_transcript` hint

**Idea.** In realtime mode the client already receives OpenAI input-audio
transcriptions of the pitch. It may send that text with `/submit` as an
optional `client_transcript` hint. The server could start **claims
extraction on the hint in parallel with its own extract+transcribe**, hiding
~2.6 s of transcribe behind the ~4.9 s claims call (the critical path).
Expected saving if it works: TTR p50 ≈9.3 → ≈6.7 s — the only identified
change that meets the ≤7 s budget.

**Design (for integrator/live-server; routes.js is not this agent's path):**

1. Accept `client_transcript` only as a bounded, untrusted string
   (e.g. ≤8k chars, control-char stripped like topic sanitisation). Never
   treat it as the transcript of record.
2. Start claims verification on the hint *speculatively* (same merged call),
   concurrently with extract+transcribe of the clip.
3. When the server transcript arrives, verify overlap: token-set Jaccard or
   containment ≥ ~0.8, **and** every claim quote must be a verbatim (or
   fuzzy-normalised) substring of the *server* transcript. Pass → adopt the
   speculative claims result. Fail → discard it (cost: one wasted merged
   call ≈ $0.001) and run claims on the authoritative transcript as today.
4. Rules scoring never starts on the hint (its evidence quotes must be
   verbatim in the authoritative transcript); it may start only after
   transcribe, as today. The server still computes aggregate/access; a hint
   can never grant anything.
5. Record `client_transcript_used: true|false` + overlap score in the report
   timings for audit.

**Risks.** (a) *Injection*: a hostile client sends a benign hint transcript
while speaking malicious/absurd content — mitigated because quotes must
match the authoritative transcript and rules run on that transcript; claims
adopted from the hint are re-validated against it, and factual-errors only
counts high-confidence contradicted/implausible claims. A hint that simply
differs falls back to today's path. (b) *Cost waste* on mismatch (bounded:
one merged call per encounter, and only when the client opts in). (c)
*Privacy*: the hint is client-side ASR text already sent to the realtime
provider; sending it to our server adds a copy — must be covered by the same
consent/retention language as transcripts. (d) *Complexity/races*: speculative
work must be cancellable (AbortSignal) and never publish before the
authoritative checks pass. (e) *Quality*: partial/streaming hints may pass
overlap while missing tail claims; mitigate by adopting speculative claims
only when the hint's word count ≥90% of the server transcript's.

## Cost per encounter

Before (after2b bench): judge $0.00133/clip + transcribe ≈$0.0045/min
(~$0.005 on 65 s eval clips; ~$0.002–0.003 on 25–50 s game clips) ≈
$0.004–0.006 total. After: +≤1 hedged shard call on tail clips only
(≈+$0.0003/clip averaged, luna list prices), −transcribe cost on cache hits
(replays/retries). No change expected for a first-time single encounter.

## Next (when the key's spend limit is raised)

1. Re-run the paired bench in one command (wrapper auto-fills the eval-runner
   results/audio dirs and the shared transcript cache; `--dry-run` prints the
   resolved bench command without running it):
   `env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=<key> node qa/latency/judge/run.mjs --label js-after`
   and fill in the live before/after table this round could not. Until the
   limit is raised, treat all "after" live numbers as **NOT MEASURED**.
2. A/B `RULES_REASONING_EFFORT=none` and `CLAIMS_ESCALATE_TIMEOUT_MS=1200`
   under the noise guard above; only then consider default changes.
3. live-server: wire `sniffAudioOnly` into the submit job (one line, mirroring
   the /topic fast path) after re-checking injected-fake behaviour in tests.
4. Integrator decision: `client_transcript` speculative claims (design
   above) — the only ≤7 s path identified.
