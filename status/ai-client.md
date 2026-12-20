# ai-client status

## Goal
Implement the `AI interface` in `contracts/internal.md`: `server/lib/ai.js` (`createAi`, `AiError`), `server/lib/ai-fake.js` (`createFakeAi`), `server/lib/models.js` (`MODELS`), `server/lib/config.js` (`loadApiKey`), tests next to them, and a manual live smoke script `server/lib/smoke.mjs`. Offline tests (injected `fetchImpl`), Node 24 ESM, zero npm dependencies.

## Done
- `server/lib/models.js`: `MODELS = {fast: MODEL_FAST||'gpt-6-luna', strong: MODEL_STRONG||'gpt-6-sol', transcribe: MODEL_TRANSCRIBE||'gpt-transcribe'}` (env read at import).
- `server/lib/config.js`: `loadApiKey({env, cwd})` — trimmed `OPENAI_API_KEY` first, else file at `OPENAI_API_KEY_FILE` (default `secrets/openai_api_key` under `cwd`, absolute paths honoured); trims; returns `null` if absent/empty; never logs.
- `server/lib/ai.js`: real client.
  - `respond`: `POST {baseUrl}/responses` with `model`, `instructions`, `input`, `text.format={type:'json_schema',name,schema,strict:true}` when `schema:{name,schema}` given, `reasoning:{effort}`, `max_output_tokens`, `service_tier`; reads `output_text` or `output[].content[].text`, handles `refusal`/`failed`/`incomplete`; `json` parsed when schema given else `null`, unparsable -> `AiError{code:'bad_json'}`; returns `{text,json,usage:{input_tokens,output_tokens},latency_ms,model}`.
  - `transcribe`: `POST {baseUrl}/audio/transcriptions` multipart via built-in `FormData`/`Blob` (`file` from `filePath`, `model=gpt-transcribe`, optional `prompt`, `keywords[]`, `languages[]`); rejects files > 25 MB; returns `{text,languages:[{code}],latency_ms,model}` (also normalises a singular `language` field).
  - Retries (default 2) on 429/5xx/network/timeout with jittered exponential backoff, respecting `Retry-After` (capped 30 s); per-attempt timeout via `AbortController` combined with the caller `signal`; `AiError{code,status,retryable}` (`missing_api_key`, `invalid_argument`, `http_<status>`/API code, `network_error`, `timeout`, `aborted`, `bad_json`, `refusal`, `file_read_error`, `file_too_large`).
  - Error messages are scrubbed: the configured key and any `sk-…`-shaped strings echoed by an API error are redacted before they can reach logs (regression-tested).
- `server/lib/ai-fake.js`: `createFakeAi({transcribe, respond})`; each handler may be a function `(call)=>result` (sync/async) or a static result (cloned); records every call (including throwing ones) on `fake.calls = [{kind, args}]`; sensible defaults when a handler is omitted.
- Tests: `server/lib/ai.test.js`, `ai-fake.test.js`, `config.test.js`, `models.test.js` — all offline with injected `fetchImpl` (request body/headers/FormData asserted, retry/timeout/abort/redaction cases covered).
- `server/lib/smoke.mjs`: manual live smoke (not in `npm test`); loads key via `loadApiKey`, one tiny strict-structured `respond` (`gpt-6-luna`, `reasoning_effort:'none'`) printing only `json`/`latency_ms`/`usage`, then transcribes a 1 s ffmpeg-generated sine wav printing only `latency_ms`/`text_length`. Error output is `{code,status,retryable}` only (no message, to avoid key fragments).

## In progress
- Nothing. Ready for integrator review/merge.

## Decisions (and why)
- **Strict json_schema requires well-formed schemas from callers** (per OpenAI docs: `additionalProperties:false` on objects, all properties `required`, optional = nullable-union types). The client sends the caller's schema verbatim with `strict:true` and does not mutate it — silently rewriting caller schemas could change semantics. Callers (`claims`, `scoring`, `game`) must supply strict-ready schemas.
- **`reasoning_effort` is passed through unvalidated** (`reasoning:{effort}`) rather than enum-checked client-side, so new API efforts don't break the client; the contract union is `none|low|medium|high`.
- **Text extraction**: prefer non-empty `output_text`, else join `output[].content[].text`; `refusal` content becomes `AiError{code:'refusal'}` (detectable, per structured-outputs docs).
- **Latency** is wall-clock for the whole logical call including retries; **usage** defaults to 0 when the API omits it.
- **Extra injectable options** on `createAi` (`backoffMs`, `sleepImpl`, `randomImpl`) beyond the contract signature, solely so unit tests run in milliseconds; contract-only callers are unaffected.
- **`bad_json` is non-retryable at this layer** (throw immediately); the PRD-level "invalid output → one retry → error" belongs to the scorer, which can re-call `respond`.
- **Transcribe model** comes from `MODELS.transcribe` (default `gpt-transcribe`), so `MODEL_TRANSCRIBE` overrides work everywhere consistently.
- **Smoke invocation must unset a stale shell `OPENAI_API_KEY`**: `loadApiKey` prefers env over file (per contract), and this shell had a different, invalid env key that shadowed the real key file (first live attempt: `401 invalid_api_key` on both calls). Re-run as `env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/home/parshu/projects/larp/secrets/openai_api_key node server/lib/smoke.mjs` succeeded. This is documented in the smoke script header.

## Live smoke results (real API, 2026-12-20)
Command: `env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/home/parshu/projects/larp/secrets/openai_api_key node server/lib/smoke.mjs`
```
{"respond":{"json":{"answer":"Blue"},"latency_ms":2918,"usage":{"input_tokens":51,"output_tokens":13}}}
{"transcribe":{"latency_ms":1145,"text_length":0}}
```
(Earlier identical run: respond 3256 ms, transcribe 1606 ms — same shape.)
- `reasoning_effort:'none'` on `gpt-6-luna`: **accepted**, no adaptation needed.
- Strict `json_schema` (`strict:true`, `additionalProperties:false`, all-required): **accepted**, no adaptation needed.
- Sine-tone wav transcribes to empty text (expected); latency measured, not promised.

## Requests to others
- `claims` / `scoring` / `game`: schemas passed to `respond` must be strict-ready (`additionalProperties:false` on every object, every property in `required`; represent optionals as `["string","null"]`-style unions). If your schema isn't strict-ready you'll get a 400 `invalid_json_schema` from the API — fix the schema, don't expect the client to rewrite it.
- `game` (integrator wiring): construct the real client as `createAi({apiKey: loadApiKey({})})`; if `null`, the health route should report `ai_configured:false` (client throws `missing_api_key` on use, never at construction).
- Integrator: please confirm the shell environment used to launch the server doesn't carry a stale `OPENAI_API_KEY` shadowing `secrets/openai_api_key` (observed here; see Decisions).

## Next
- Integrator: merge PR, wire `createAi`/`createFakeAi` into the game server defaults, run end-to-end live checks of `/topic` and `/submit` latency.
- ai-client follow-ups (only if requested): none outstanding in `server/lib/**`.

## Verification
- `node --test "server/lib/*.test.js"` → **25 pass, 0 fail**.
- `npm test` (full suite) → **94 pass, 0 fail**.
- Live smoke (above): respond 2918 ms (51 in / 13 out tokens), transcribe 1145 ms, empty text for sine tone.
