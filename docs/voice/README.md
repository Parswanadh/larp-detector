# Voice — streaming TTS, funny bouncer, latency tools

Owner: `sarvam-voice`. All code is zero-dependency Node 24 ESM / browser ESM.

## Safety (read first)

- **Stock/preset voices only.** Sarvam `bulbul:v4-flash` persona voices and
  OpenAI preset voices (`marin`, …) are provider catalogue voices. This code
  never clones, imitates, or synthesises the voice of any real person, and no
  voice samples are downloaded from anywhere. If a custom voice is ever
  wanted, the requester must record it themselves with consent — out of scope.
- The comedy is an **original fictional character** (Bazza, Regional Manager
  of the Door — see `scenarios/`), not an impersonation of anyone.
- API keys live only in git-ignored files / env (`SARVAM_API_KEY_FILE`,
  `OPENAI_API_KEY_FILE`). Keys are sent only in provider auth headers
  (`api-subscription-key` for Sarvam, `Authorization: Bearer` for OpenAI),
  never in URLs, logs, errors, or metrics. Server errors collapse to a
  generic `tts_unavailable`.
- Clients can only ever request `POST /api/sessions/:id/speak {kind}` for
  lines the server already holds for that session (unchanged rule,
  `contracts/voice-api.md`). The handler never speaks client-supplied text.

## Providers

| | OpenAI (existing, kept) | Sarvam (new, verified working) |
|---|---|---|
| Docs | `POST /v1/audio/speech` | `POST /text-to-speech/stream` (HTTP streaming) |
| Model | `gpt-4o-mini-tts` (`TTS_MODEL`) | `bulbul:v4-flash` (`SARVAM_TTS_MODEL`); `bulbul:v3` also works |
| Voice | `marin` (`TTS_VOICE`) | `dev_en_conversational` (`SARVAM_TTS_SPEAKER`); v3 names like `shubh` need `SARVAM_TTS_MODEL=bulbul:v3` |
| Language | en (model-chosen) | `en-IN` (`SARVAM_TTS_LANG`) |
| Stream format | `pcm` (`TTS_STREAM_FORMAT`; also `aac`/`opus`/`mp3`/`wav`/`flac`) | `linear16` (`SARVAM_TTS_CODEC`; also `mp3`/`aac`/`opus`/…) |
| Sample rate | PCM is 24 kHz mono (measured: 144000 B = 3.00 s) | 24000 Hz (`SARVAM_TTS_SAMPLE_RATE`; streaming allows 8000/16000/22050/24000) |
| Auth | `Authorization: Bearer …` | `api-subscription-key: …` (403 on bad key) |
| Measured first byte (p50, n=10) | ~737 ms (pcm stream) | **154 ms (PCM stream)** |

Sarvam docs read 2026-12-20: <https://docs.sarvam.ai/api/api-guides-tutorials/text-to-speech/overview.md>,
`streaming-api/http-stream.md`, `streaming-api/web-socket.md`, `voices.md`,
`models/bulbul.md`. The HTTP-stream endpoint is used (one POST per utterance,
raw chunked audio); the WebSocket API exists for LLM-token streaming, which
this batch-lines server does not need. Full shoot-out: `qa/latency/tts/RESULTS.md`.

## Switching providers (`TTS_PROVIDER`)

- `openai` (default, unchanged behaviour) — `synthesize()` returns MP3 exactly
  as before; `synthesizeStream()` yields PCM chunks.
- `sarvam` — Sarvam only.
- `auto` — Sarvam first with a hard first-byte budget
  (`SARVAM_FIRST_BYTE_BUDGET_MS`, default 1500 ms), then OpenAI. Fallback only
  ever happens **before the first audio byte** (switching codec mid-stream
  would corrupt playback). If every provider fails before first byte the
  stream throws `tts_unavailable` (503) and the client uses browser speech.

API (`server/voice/tts.js`, backward compatible):

```js
const tts = createTts({ /* opts or env */ });
await tts.synthesize(text);                       // Buffer, MP3 (legacy callers)
for await (const chunk of tts.synthesizeStream(text, { signal, onMeta })) { /* Uint8Array */ }
// chunk meta via onMeta(meta) right before chunk #1:
// { provider:'sarvam'|'openai', model, voice, codec, contentType, sampleRate?, channels? }
```

Timeouts: `TTS_FIRST_BYTE_TIMEOUT_MS` (default 5000), `TTS_STREAM_TIMEOUT_MS`
(default 20000, total), `TTS_TIMEOUT_MS` (default 6000, buffered `synthesize`).
Cancellation: aborting `signal` (or breaking the async iterator) aborts the
upstream provider fetch. Cache: complete audio only (aborted/partial streams
are never cached), LRU keyed by (provider scope, codec, sample rate, text),
`TTS_CACHE_MAX_ENTRIES` (200) / `TTS_CACHE_MAX_BYTES` (32 MiB). Repeats are
served from cache with no provider call.

### Environment variables

| Var | Default | Meaning |
|---|---|---|
| `TTS_PROVIDER` | `openai` | `openai` \| `sarvam` \| `auto` |
| `SARVAM_API_KEY_FILE` | — | path to git-ignored Sarvam key file (or `SARVAM_API_KEY`) |
| `SARVAM_TTS_MODEL` | `bulbul:v4-flash` | Sarvam model |
| `SARVAM_TTS_SPEAKER` | `dev_en_conversational` (v4) / `shubh` (v3) | stock preset voice |
| `SARVAM_TTS_LANG` | `en-IN` | language code |
| `SARVAM_TTS_CODEC` | `linear16` | stream codec |
| `SARVAM_TTS_SAMPLE_RATE` | `24000` | stream sample rate |
| `SARVAM_TTS_PACE` / `SARVAM_TTS_PITCH` | `1.0` / `0.0` | Bulbul voice controls (clamped 0.5–2.0 / −0.5–0.5) |
| `SARVAM_FIRST_BYTE_BUDGET_MS` | `1500` | auto-mode Sarvam first-byte budget before OpenAI fallback |
| `TTS_MODEL` / `TTS_VOICE` | `gpt-4o-mini-tts` / `marin` | OpenAI model/voice |
| `TTS_STREAM_FORMAT` | `pcm` | OpenAI streaming `response_format` |
| `TTS_FIRST_BYTE_TIMEOUT_MS` / `TTS_STREAM_TIMEOUT_MS` / `TTS_TIMEOUT_MS` | 5000 / 20000 / 6000 | hard timeouts |
| `TTS_CACHE_MAX_ENTRIES` / `TTS_CACHE_MAX_BYTES` | 200 / 32 MiB | LRU bounds |

## Streaming design

Server (`speak-handler.js`): the handler pulls `synthesizeStream`, sends
headers only when the first chunk exists (`Server-Timing: tts-ttfb;dur=…`,
`X-TTS-Provider`, `X-Audio-Codec`, `X-Audio-Sample-Rate`, `X-Accel-Buffering: no`,
`Cache-Control: no-store`, `Content-Encoding: identity`), then writes chunks
as they arrive (first chunk immediately; later writes coalesced to ~4–8 KB
frames). No `Content-Length` ⇒ chunked transfer through the tunnel; no
compression of audio anywhere. Client disconnect aborts the provider fetch.

Client (`web/play/stream-player.js`, lazy-imported by `play.js`):
PCM → WebAudio gap-free scheduling behind a ~100 ms jitter buffer with an
`AnalyserNode` for the orb; AAC/MP3 → MediaSource Extensions when supported,
else the retained-bytes blob `<audio>` path; any pre-audio failure → the
existing blob-URL fetch in `play.js` → browser `speechSynthesis`. First-audio
timestamps land in `window.__latency.ttsFirstAudioMs` / `tts_first_audio_ms`.

## Funny persona

`scenarios/` holds three original-character scenario JSONs (schema:
`contracts/openapi.yaml` Scenario; templates cover all six bands incl.
`injection`, which `routes.js` requires). `server/voice/lines.js` builds its
persona prompt from `character_card` + `script.intro/ask_topic` via
`personaStyle()`, so the style guidance lives in those fields — no server
code change needed. Import (idempotent, prints ids only):

```bash
node docs/voice/scenarios/import.mjs /path/to/admin-token-file --base http://127.0.0.1:8808
```

Samples + honest judgement: `SAMPLES.md`.

## Latency checker

```bash
node ops/latency-check.mjs --base http://127.0.0.1:8808 --runs 5 \
  --topic-clip /tmp/opencode/e2e-cache/topic.webm \
  --larp-clip /tmp/opencode/e2e-cache/expert.webm \
  --budgets ops/latency-budgets.json --out /tmp/results.json --strict
```

Measures session-create → greeting first byte → topic upload/text →
topic-reply first byte → submit → verdict text → verdict first byte, prints
p50/p90/max vs `ops/latency-budgets.json` (from `contracts/voice-api.md`),
writes JSON, exits non-zero under `--strict` on a missed budget.
Provider shoot-out: `qa/latency/tts/probe.mjs` → `RESULTS.md` (real numbers).

## Files

| Path | What |
|---|---|
| `server/voice/tts-sarvam.js` | Sarvam provider (HTTP streaming, key loading) |
| `server/voice/tts.js` | provider selection, streaming + buffered API, cache, fallback |
| `server/voice/speak-handler.js` | chunked HTTP streaming response |
| `server/voice/metrics.js` | rolling `record()`/`snapshot()` (wiring: `WIRING.md`) |
| `server/voice/tts-stream.test.js` | offline tests (fakes only) |
| `web/play/stream-player.js` | MSE/WebAudio progressive player |
| `web/play/play.js` | uses the player, `tts_first_audio_ms` instrumentation |
| `ops/latency-check.mjs` + `ops/latency-budgets.json` | whole-loop checker |
| `qa/latency/tts/probe.mjs` + `RESULTS.md` | provider shoot-out |
| `docs/voice/{README,WIRING,SAMPLES}.md`, `docs/voice/scenarios/` | docs + personas |
