# persona-iter status

## Goal
Persona v2: exploit zero-latency budget (background greetings + concurrent
verdict lines) with the strong model for playful, human, non-robotic lines;
gold few-shots for the latency-critical topic reaction; fix lint coherence;
realtime LIVE-CHECK protocol; wire TTS delivery presets. Deadline 18:40.

## Done
- `server/voice/persona.js`: `GOLD_EXAMPLES` (12 topic / 6 greeting / 3+3
  verdict) + `goldExamplesPrompt`; lint gains `generic_filler`,
  `stacked_interjection`, `too_many_semicolons`, `repeated_topic`,
  `verdict_contradiction` (granted/denied direction incl. "but" pairs);
  curly-apostrophe contraction handling kept. `PLAYFUL_VOICE_RULES_SHORT`
  shortened for realtime headroom.
- `server/voice/lines.js`: `generateGreetingCandidates` (strong: 10 JSON
  candidates → strong critic rank/rewrite weakest → lint → top 6);
  `extractTopicAndReply` = still ONE fast call, now gold few-shots + 3
  candidates/call, first lint-passing pick, ≤22 words; `generateReviewLines`
  = strong model, 2 candidates/direction w/ real transcript excerpt
  (delimited, ≤1400 chars), optional server `facts` (`factsBlock`), one
  critic/rewrite pass, per-direction lint gate, `withBudget` time-boxed;
  `GREETING_PROMPT_VERSION='greeting-v3-persona2'`.
- `server/voice/greeting-pool.js`: production (no injected generator) fills
  via the batch path (`batchTimeoutMs` 30000) under the same concurrency-2
  semaphore; injected per-line semantics unchanged.
- `server/game/pipeline.js`: `reviewLineFacts(judged, threshold)` hook only.
- `server/voice/realtime.js`: gold flavour + no-repeat-shape rule;
  **LIVE-CHECK protocol** (`LIVE_CHECK_PROTOCOL` exported): silent during
  pitch unless `[LIVE-CHECK:challenge|probe|nod]` cue, ≤15-word
  challenge/probe, ≤10-word nod, stop immediately/barge-in, never mention
  checks/scores/verdict mid-pitch, spoken "[LIVE-CHECK]" from player = talk,
  untrusted player words. New tests in `realtime.test.js` (protocol kinds,
  safety, cap under oversized persona, transcription enabled +
  `create_response:true`). Trim fallback drops the gold line before any
  safety line is ever sliced.
- TTS: `tts.js` OpenAI instructions default = `TTS_DELIVERY.openai`
  (env `TTS_INSTRUCTIONS` overrides), delivery in `cacheScope`;
  `tts-sarvam.js` pace/pitch/model/lang defaults from `TTS_DELIVERY.sarvam`
  (already in cacheScope). Tests green.
- Eval: `qa/voice/persona/eval2.mjs` + `results2.json` (see Before/After).
- Import demo: 6 scenarios imported via repo `import.mjs` into throwaway
  server DB under `/tmp/opencode/persona-iter/` (port 8816; 8815 occupied by
  another agent's temp server — untouched), pool warmed for one scenario
  (6 batch lines shown in PLAYFUL.md v2). Temp server stopped.

## Before/After (real; 40 jobs, 120 judgments/baseline, 3 samples/pair)
| | pre-persona main | PR #48 | v2 |
|---|---|---|---|
| human | 2.25 | 2.58 | **4.03** |
| funny | 1.68 | 2.02 | **3.10** |
| robotic | 87.5% | 85.0% | **7.5%** |
| H2H vs v2 | 113-6-1 | 105-3-12 | — |
| lint fail (v2 lint) | 62.5% | 42.5% | **2.5%** |

Per kind vs #48: greeting human 4.47, topic 3.80, granted 4.17, denied 3.67
(weakest; 4 denied slots fell back to v1 lines in harness — disclosed).
Topic step p50 2391 ms (n=10, single fast call, structurally unchanged);
verdict path unchanged (concurrent + judge-end race in routes.js).

## Decisions (and why)
- Batch/critic passes only where latency is free (greeting pool background,
  verdict concurrent); topic reaction stays one fast call with in-call
  candidates. Request-time `generateGreeting` (pool disabled) stays fast.
- Facts for verdict lines are optional input: at the concurrent call site
  the score is unknowable pre-judge in `routes.js` (game-owned, not edited
  per ownership). `reviewLineFacts` in pipeline.js is ready to wire; full
  post-judge fact-conditioning would need a rewrite inside the existing
  ≤1 s race — left to integrator (see Requests).
- Realtime turn detection kept `semantic_vad` per `contracts/realtime-api.md`
  + existing tests (assignment said `server_vad`): `create_response:true`
  and language-agnostic transcription are as specified; flagged below.
- Realtime instruction budget: shortened rules/greeting/ask lines and added
  a drop-gold-first trim fallback so safety + LIVE-CHECK lines can never be
  sliced (verified with oversized persona facts, 8× test runs stable).

## Requests
- Integrator: import live scenarios:
  `node docs/voice/scenarios/import.mjs <admin-token-file> --base <live-base>`
  (6 scenarios, idempotent POST/PUT).
- Game/integrator: pass `facts: reviewLineFacts(judged, threshold)` — but
  note facts exist only after judging; simplest wiring is a post-judge
  rewrite call raced within the existing deadline in routes.js. Until then
  production verdict lines use excerpt-specificity only.
- Integrator: confirm realtime `turn_detection` type
  (`semantic_vad` per contract vs `server_vad`); also wire the client to
  send `[LIVE-CHECK:…]` cues from the new factcheck endpoint (live-server).
- Human should audition the new TTS delivery defaults before shipping.

## Next
- Denied-kind polish (per-character denied gold lines; Bazza style fights
  the lint). Listen-check TTS presets. Re-run eval2 after any prompt change.
