# Game API contract (v1) — public + admin game routes

Base: `http://localhost:8787`. JSON unless stated. Errors use the shape from `contracts/api.md`:
`{"error":"<code>","message":"...","details":[...]}`. Extra codes: `rate_limited` 429, `payload_too_large` 413,
`unsupported_media_type` 415, `no_speech` 422, `topic_required` 409, `already_submitted` 409, `gone` 410,
`busy` 503 (judging queue full/closed), `timeout` 504 (topic step deadline exceeded), `ai_unavailable` 503.
Changing this file requires a PR reviewed by the integrator; agents must not edit it.

## Conventions
- **Public routes** (no auth): everything under `/api/scenarios/random`, `/api/sessions...`. CORS: `Access-Control-Allow-Origin` = `CORS_ORIGINS` env (comma list) or `*` when unset; allow methods GET,POST,DELETE,OPTIONS; allow header `Content-Type`; answer `OPTIONS` with 204.
- **Admin routes** need `Authorization: Bearer <ADMIN_TOKEN>` (same as `contracts/api.md`).
- Rate limit public routes: 120 req/min/IP (in-memory, `RATE_LIMIT_PER_MIN` env), `429 rate_limited` with `Retry-After`.
  Expensive routes (`topic`/`submit`): 20/min/IP (`EXPENSIVE_RATE_LIMIT` env) — raise for a venue. Result polling
  (`GET /api/sessions/:id/result`) has its OWN bucket, 600/min/IP (`RESULT_RATE_LIMIT_PER_MIN` env), so many
  players behind one NAT IP are not throttled. Live factcheck (`POST /api/sessions/:id/factcheck`, additive)
  has its OWN bucket, 40/min/IP (`FACTCHECK_RATE_LIMIT` env), and is not charged to the general bucket.
- Session ids: 22+ char url-safe random (128-bit). Unknown/expired id -> `404 not_found`.
- **Clip upload = raw request body** (NOT multipart): `POST` with `Content-Type: <mime>` and the recorded bytes as body.
  Allowed mime (parameters like `;codecs=opus` are allowed): `audio/webm`, `video/webm`, `audio/mp4`, `video/mp4`, `audio/ogg`, `audio/wav`, `audio/x-wav`, `audio/mpeg`.
  Max size `MAX_CLIP_BYTES` env, default 25 MiB -> `413 payload_too_large`; other mime -> `415 unsupported_media_type`; empty body -> 400 `validation_failed`.
- Session states: `created` -> `topic_done` -> `processing` -> `done` | `error`.
- Unfinished sessions expire 30 min after creation (files deleted, `410 gone`/`404`). Reports/transcripts are kept `REPORT_RETENTION_DAYS` (default 30), then deleted by a sweeper.

## Scenario shapes
```jsonc
// Public view (what the frontend gets)
{ "scenario_id": "velvet-rope", "name": "Velvet Rope",
  "mission": "Pick any topic. Talk like the world's top expert. Convince the bouncer.",
  "character_card": null,                      // or {"name":"...","invitation":"...","reason":"...","facts":["..."]}
  "script": { "intro": "Halt. ... First — what's your topic?",
              "ask_topic": "What's your topic?",
              "thinking": "Hmm. Let me think about that…",
              "judging_lines": ["...", "..."] } }          // 2-5 flavour lines for the judgment animation

// Admin/full view (stored)
{ "id": "velvet-rope", "name": "...", "mission": "...", "character_card": null, "enabled": true,
  "script": { "intro": "...", "ask_topic": "...", "start_larp": "Alright, start LARPing about {topic}. Convince me.",
              "thinking": "...", "judging_lines": ["..."] },
  "templates": { "granted_strong": ["... {topic} ..."], "granted": ["..."], "denied": ["..."],
                 "denied_hard": ["..."], "too_quiet": ["..."], "injection": ["..."] } }   // each: 2-5 strings, may contain {topic}
```
Template bands: `granted_strong` (bluff_score < 15), `granted` (< threshold), `denied` (>= threshold), `denied_hard` (>= 75), `too_quiet` (insufficient_data), `injection` (prompt-injection attempt detected). Pick one string per band deterministically from `sha256(session_id)`; substitute `{topic}`; collapse whitespace; max 240 chars.

## Public routes
| Route | Request | Response |
|---|---|---|
| `GET /api/scenarios/random` | - | `200` public scenario view of a random enabled scenario |
| `POST /api/sessions` | `{"scenario_id": "velvet-rope"}` (optional; omitted = random) | `201 {"session_id":"...","scenario_id":"...","expires_at":"ISO","greeting":"..."}` (additive, contracts/voice-api.md); records current `rubric_version` on the session |
| `POST /api/sessions/:id/topic` | raw clip, **or** (additive, contracts/realtime-api.md) `application/json {"topic":"…","source":"realtime"}` (≤200 chars raw, sanitised to ≤60; no STT/ffmpeg; template `bouncer_line`) | `200 {"topic":"quantum computing","bouncer_line":"Interesting… quantum computing. Alright, start LARPing about quantum computing. Convince me."}` — `topic` = clean noun phrase <= 60 chars, no control chars, no quotes; `bouncer_line` is generated in the same model call as topic extraction (additive, contracts/voice-api.md; template fallback), sanitised; response carries `Server-Timing: extract;dur=…, stt;dur=…, llm;dur=…, total;dur=…`. `422 no_speech` if fewer than 1 intelligible word (client should re-ask). May be called again while `created`/`topic_done` (overwrites). |
| `POST /api/sessions/:id/realtime` | - (no body needed) | (additive, contracts/realtime-api.md) `200 {"client_secret":{"value":"ek_…","expires_at":N},"model":"…","session_hints":{"turn_detection":{…},"tools":[…],"voice":"marin"},"webrtc_url":"https://api.openai.com/v1/realtime/calls"}` — ephemeral secret minted server-side (long-lived key never leaves server); session must be `created`/`topic_done` else `409`; max 3 mints/session (`429`); `503 realtime_unavailable` → fall back to clip voice. Expensive bucket; `Cache-Control: no-store` |
| `POST /api/sessions/:id/submit` | raw clip | `202 {"status":"processing"}`. `409 topic_required` if no topic yet; `409 already_submitted` on second call. Starts the judging job |
| `GET /api/sessions/:id/result` | - | `200 {"status":"processing","stage":"queued"\|"transcribing"\|"judging","queue_position":N}` (`queue_position` 1-based, present only while `stage` is `queued`) or `200 {"status":"done","access":"granted"\|"denied","score":0-100,"required":0-100,"review_line":"...","highlights":["..."],"voice_cue":"..."}` (additive `score`/`required`/`Server-Timing`, contracts/voice-api.md; additive `voice_cue` ≤400 chars, contracts/realtime-api.md — server-built announcement instruction for a realtime model) or `200 {"status":"error","message":"Judging failed, please play again"}`. `highlights` has 0-3 plain-text strings <= 120 chars. Header `Cache-Control: no-store` |
| `POST /api/sessions/:id/speak` | `{"kind":"greeting"\|"topic_reply"\|"verdict"}` | `200` audio of the server-held line for that session/kind (additive, contracts/voice-api.md). **Streaming (voice-wire, additive):** with a streaming TTS provider the audio streams chunked with no `Content-Length` (`Content-Type: audio/pcm`, `Server-Timing: tts-ttfb;dur=…`, `X-TTS-Provider`, `X-Audio-Codec`, `X-Audio-Sample-Rate`, `X-Accel-Buffering: no`); buffered providers still return `200 audio/mpeg` with `Content-Length`. Either way `404 not_found` if session/line missing; `503 tts_unavailable` if synthesis fails before the first byte/times out (fall back to text). Expensive-route bucket; `Cache-Control: no-store` |
| `POST /api/sessions/:id/factcheck` | `application/json {"text":"…","seq":0}` (`text` 8..600 chars = transcript snippet, `seq` int ≥0; optional client `topic` is ignored — the STORED topic is used) | (additive, docs/voice/LIVE-FACTCHECK.md) `200 {"seq":0,"checks":[{"claim":"…≤160","verdict":"supported\|wrong\|doubtful\|unverifiable","correction":"…≤160"\|null,"confidence":0..1}],"interject":bool,"kind":"challenge\|probe\|nod"\|null,"cue":"[LIVE-CHECK:<kind>] …"\|null,"latency_ms":N,"degraded":bool}` — ≤2 server-checked claims (one fast-model call, hard timeout `FACTCHECK_TIMEOUT_MS` default 1500ms); `interject`/`kind`/`cue` decided server-side under per-session caps (≤12 calls, ≤3 interjections, ≥12s gap, nod/probe once each; beyond caps `interject:false` but checks may still return). AI trouble never 5xxs: `200 degraded:true, checks:[], interject:false, kind:null, cue:null`. Errors: `404 not_found` unknown/expired session, `409 already_submitted` only if finished (`done`/`error`), `400 validation_failed`, `413`/`415` per conventions, `429 rate_limited` (own bucket). Never decides access, never changes the batch score. Recorded in `GET /api/admin/latency` as step `factcheck` |
| `DELETE /api/sessions/:id` | - | `204` always (idempotent): deletes files, transcripts, claim checks, report, session |

## Admin routes (Bearer ADMIN_TOKEN)
| Route | Request | Response |
|---|---|---|
| `GET /api/settings` | - | `200 {"access_threshold":50}` |
| `PUT /api/settings` | `{"access_threshold": 1..99}` (integer) | `200` settings; unknown keys -> 400 |
| `GET /api/scenarios` | - | `200 [AdminScenario]` (all, incl. disabled) |
| `POST /api/scenarios` | AdminScenario without nothing extra; `id` = slug of `name` | `201 AdminScenario`; `409 conflict` if id exists |
| `PUT /api/scenarios/:id` | partial `{name, mission, character_card, enabled, script, templates}` | `200 AdminScenario`; full validation: every template band present with 1-5 strings; `script.start_larp` must contain `{topic}` |
| `GET /api/reports?limit=50&before=<ISO>` | - | `200 [{"session_id","created_at","topic","scenario_id","access","bluff_score","verdict","confidence","rubric_version"}]` newest first; `limit` 1-200 |
| `GET /api/reports/:session_id` | - | `200 Report` (below) |
| `DELETE /api/reports/:session_id` | - | `204` |
| `GET /api/health` | - | `200 {"ok":true,"rubric_version":N,"ai_configured":true\|false}` (no auth) — unchanged by voice-wire |
| `GET /api/admin/latency` | - | `200 {"window":200,"steps":{"<step>":{"n":N,"p50":ms,"p90":ms,"max":ms}}}` (additive, voice-wire) — rolling per-step timings (`session_create_ms`, `topic_total_ms`/`topic_stt_ms`/`topic_llm_ms`, `tts_ttfb_<kind>_ms`, `judge_queue_ms`/`judge_transcribe_ms`/`judge_judge_ms`/`judge_total_ms`, `time_to_result_ms`) from bounded in-memory ring buffers; no ids/transcripts in labels. `401` without the admin Bearer token |

## Report (stored + admin API)
```jsonc
{ "session_id": "...", "scenario_id": "...", "topic": "...", "created_at": "ISO", "rubric_version": 1,
  "bluff_score": 62.5, "verdict": "suspicious", "confidence": 0.74,
  "access": "denied", "band": "denied", "review_line": "...", "highlights": ["..."],
  "summary": "2-3 sentence plain explanation",
  "rule_scores": [ /* RuleScore per contracts/rubric.schema.json, incl. factual-errors derived from claim checks */ ],
  "not_evaluated": ["facial-incongruence"],
  "claim_checks": [ /* ClaimCheck, see contracts/internal.md */ ],
  "injection": { "detected": false, "matches": [] },
  "transcripts": { "topic": "...", "larp": "..." },
  "threshold": 50,
  "models": { "transcribe": "gpt-transcribe", "fast": "gpt-6-luna", "strong": "gpt-6-sol" },
  "timings_ms": { "extract": 0, "transcribe": 0, "claims": 0, "rules": 0, "total": 0 },
  "usage": { "calls": 0, "input_tokens": 0, "output_tokens": 0, "audio_seconds": 0 } }
```
