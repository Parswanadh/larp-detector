# voice-server status

## Goal
Conversational hands-free voice layer per `contracts/voice-api.md` (additive):
generated greeting/topic-reply/verdict lines (fast model, template fallbacks),
low topic latency, `score`/`required` on result, server-held `speak` TTS,
warm-up, Server-Timing. Plus /play CSP `media-src 'self' blob:` +
Permissions-Policy camera/microphone=(self) so PR #35's Blob-URL audio and
getUserMedia work in a real browser.

## Done
- `server/voice/lines.js`: `generateGreeting` (2.5 s hard budget, fallback
  `script.intro + ask_topic`), `extractTopicAndReply` (ONE JSON call
  `{topic,bouncer_line}`, topic ≤60, line ≤25 words), `generateReviewLines`
  (`{granted,denied}` ≤30 words). Persona from character_card/script as STYLE;
  transcript delimiter-neutralised and treated as untrusted; model never
  decides access. `cleanLine()` rejects `{topic}`/delimiters/system-prompt
  echoes/`access granted` etc. BEFORE stripping hides them, strips
  markup/URLs/control chars, caps length/words, rejects punctuation-only.
  `reasoning_effort:'none'`, small `max_output_tokens` (70/100/130).
  Deviation: the injected `ai.respond` client exposes no `temperature`
  parameter (server/lib, not mine), so variety comes from the model/prompt.
- `server/voice/tts.js`: OpenAI TTS (env `TTS_MODEL` default
  `gpt-4o-mini-tts`, `TTS_VOICE` default `marin`, `response_format mp3`,
  casual-bouncer `instructions`, `TTS_TIMEOUT_MS` default 6000), in-memory
  LRU cache keyed sha256(model|voice|text) with entry/byte caps, in-flight
  dedup, `evictText`, errors as `tts_unavailable` (503). No key logging.
- `server/voice/warm.js` + wiring: startup warm + warm on session create +
  periodic keep-warm (`WARM_INTERVAL_MS` default 45000, 0 disables),
  fire-and-forget, never throws; skips injected fakes.
- DB: `session_lines` table created idempotently in `server/game/db.js`
  `initGameDb` (PK session+kind, FK ON DELETE CASCADE; `contracts/game.sql`
  is integrator-owned so not edited). Helpers upsert/get/texts.
- Routes (`server/game/routes.js`, `server/index.js` pass-through):
  - Session create returns + stores `greeting`; pre-synthesises its audio.
  - Topic: audio-only fast path (skips ffmpeg ONLY when container magic
    matches real webm/wav/ogg/mp3/mp4 audio — sniff added after chaos
    extract-error tests; video still goes through hardened extractor with
    protocol whitelist/size caps unchanged), one LLM call, template fallback,
    stores `topic_reply`, emits `Server-Timing: extract,stt,llm,total`.
  - Judge job: `generateReviewLines` starts right after transcription,
    concurrently with judging; after decision, awaited at most ~1 s, picked
    by server-made access (injection/too_quiet keep templates). Access is
    decided before/regardless of generated text (hostile-line test).
  - Result done adds `score=100-round(bluff_score)`,
    `required=100-threshold` (threshold snapshot in report), keeps
    access/review_line/highlights; `Server-Timing` on every result.
  - `POST /speak {kind}`: expensive bucket, 400 bad/extra fields, 404
    session/line missing, 503 `tts_unavailable`, else `audio/mpeg`,
    `Cache-Control: no-store`. Clients cannot supply text.
  - DELETE/sweeper cascade lines + evict their cached TTS texts.
- `server/static.js`: /play HTML CSP adds `media-src 'self' blob:` (admin
  unchanged, `script-src 'self'` kept, no unsafe-inline) and
  `Permissions-Policy: camera=(self), microphone=(self)` for /play only.
- Contracts/docs: openapi.yaml (+speak path, SpeakRequest schema, greeting,
  score/required, Server-Timing headers), game-api.md rows, docs/API.md,
  docs/DEPLOY.md new envs; `contracts/openapi.test.mjs` extended (speak
  conformance, score/required, Server-Timing, required-path list).
- Fakes extended (`server/game/fakes.js`): schema-aware fake respond
  (greeting/topic_and_reply/review_lines), fake TTS (`dispose`-free
  synthesize + calls.tts, `ttsFail`), so offline tests cover greeting,
  topic reply, speak, review lines, score/required, Server-Timing,
  fallbacks (LLM throws/hangs/junk) and TTS failure.
- Tests: `server/voice/lines.test.js`, `tts.test.js`,
  `server/game/voice-api.test.js`, play-CSP assertions in
  `server/game/game-api.test.js`, `qa/latency/topic/bench.test.mjs`.

## Real numbers (before/after) — qa/latency/topic/RESULTS.md
Real AI on :8801, `topic.webm` (audio-only). Before: warm p50 2936 ms /
p90 3559 ms (n=5, first 3963). After: p50 2454 / p90 2667 (n=10, first 2752 —
no cold spike); Server-Timing warm p50 extract 0 (fast path), stt 559,
llm 1905, total 2450. HONEST DEVIATION: the ≤1.2 s p50 server target is not
met — a minimal-prompt control call to the current fast model still took
~1.8–2.1 s (model floor), so with STT ~0.55 s the floor is ~2.4 s. Cold
spike IS removed. TTS (real): uncached first byte 1137–1654 ms; repeat
`speak` after background pre-synthesis 3–5 ms. Verified: greeting
("Whoa there, sparkle britches. Hit me: what is your topic?"), generated
topic reply, ffprobe-valid mp3s under /tmp/opencode/voice-server/,
expert→granted score74/required50, bluffer→denied score22/required50,
generated verdict lines in persona.

## Decisions (and why)
- Audio fast-path gated on container magic bytes, not just Content-Type:
  preserves extractAudio error contract for non-media/fake clips (chaos
  suite) while skipping ffmpeg for genuine tiny audio clips.
- Generated review line skipped for injection/too_quiet bands (templates
  keep the specific denial wording); generated wins otherwise, templates
  are the fallback on any failure/lateness.
- Temperature not passed: `ai.respond` (lib, ai-client-owned) has no
  temperature parameter; adding one is a Request below, not a local edit.
- Result `llm` Server-Timing = max(claims,rules) (judging runs them in
  parallel; summing double-counted).

## Requests
- `qa/security/blackbox.test.mjs` (not mine): no exact-CSP-string assertion
  found (blackbox.mjs only checks a CSP header exists), so no change needed
  there. If the integrator wants a regression probe: assert /play CSP
  contains `media-src 'self' blob:` and /admin CSP does not contain `blob:`.
  (Regression coverage added instead in `server/game/game-api.test.js`.)
- `ai-client`: consider exposing `temperature` on `ai.respond` for line
  variety; consider a faster model tier for the topic call if ≤1.2 s p50
  is a hard requirement (MODEL_FAST env already allows swapping).
- `play-ui` (PR #35): speak via Blob URL now allowed by /play CSP;
  getUserMedia allowed by Permissions-Policy on the /play document.
- `judge-latency`: result timings show judge wall ~9–12 s on expert/bluffer
  clips (their domain); my review-line generation adds ≤1 s worst-case wait.

## Next
Integrator: merge PR; `play-ui` already codes against contracts/voice-api.md
as implemented (no wire deviations). Optional: faster MODEL_FAST, temperature
passthrough, cold-TTS pre-warm of verdict impossible pre-decision (verdict
pre-synth happens at publish; first speak after done may still pay ~1.5 s
if the client speaks before background synthesis finishes — in-flight dedup
means speak simply joins that synthesis).
