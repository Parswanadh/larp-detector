# Internal module contracts (v1)

ESM JavaScript, Node >= 24, **zero npm dependencies** (built-ins only: `node:http`, `node:sqlite`, `node:crypto`, `node:child_process`, `node:fs`, `node:test`...). Use JSDoc types. Every module is dependency-injected so tests run **offline with a fake AI** (no key, no network, no real ffmpeg unless the test generates its own tiny media with `ffmpeg -f lavfi`). Changing this file requires integrator approval.
Test files live next to the code as `*.test.js` inside your own folder. `npm test` runs `test/**/*.test.js`, `server/**/*.test.js`, `admin/*.test.mjs`, `mock/**/*.test.mjs`, `scripts/**/*.test.mjs`.

## AI interface (`server/lib/ai.js`, `server/lib/ai-fake.js`, `server/lib/models.js`, `server/lib/config.js`) — owner `ai-client`
```js
/** @typedef {{ input_tokens:number, output_tokens:number }} Usage */
/** @typedef {Object} Ai
 *  @property {(o:{filePath:string, prompt?:string, keywords?:string[], languages?:string[]}) => Promise<{text:string, languages:{code:string}[], latency_ms:number, model:string}>} transcribe
 *  @property {(o:{model:string, instructions:string, input:string, schema?:{name:string, schema:object}, reasoning_effort?:'none'|'low'|'medium'|'high', max_output_tokens?:number, service_tier?:string, signal?:AbortSignal}) => Promise<{text:string, json:object|null, usage:Usage, latency_ms:number, model:string}>} respond
 */
export function createAi({ apiKey, baseUrl = 'https://api.openai.com/v1', fetchImpl = fetch, timeoutMs = 60000, retries = 2 }) {}   // real client
export function createFakeAi({ transcribe, respond }) {}  // fake: each handler is a function(call)=>result OR a static result; records `fake.calls = [{kind:'transcribe'|'respond', args}]`
export class AiError extends Error { /* code, status, retryable */ }
// config.js
export function loadApiKey({ env = process.env, cwd }) {}   // OPENAI_API_KEY, else file at OPENAI_API_KEY_FILE (default secrets/openai_api_key); trims; returns null if absent/empty; NEVER logs the key
// models.js
export const MODELS = { fast: env.MODEL_FAST||'gpt-6-luna', strong: env.MODEL_STRONG||'gpt-6-sol', transcribe: env.MODEL_TRANSCRIBE||'gpt-transcribe' };
```
Real client: `POST /v1/responses` with `text.format = {type:'json_schema', name, schema, strict:true}` when `schema` is given (read https://developers.openai.com/api/docs/guides/structured-outputs.md for the exact shape); `POST /v1/audio/transcriptions` multipart (build the multipart body manually with `FormData`/`Blob`, built into Node) with model `gpt-transcribe`. Retry 429/5xx/timeouts with jittered backoff (retryable only). Never log request bodies or the key. `json` is the parsed object when `schema` was given (throw `AiError{code:'bad_json'}` if unparsable), else `null`.

## Media (`server/media/**`) — owner `media`
```js
// ffmpeg.js
export async function extractAudio(inPath, outPath, { maxSeconds = 240 } = {}) -> { path, duration_s, bytes }   // mono, 16 kHz, opus-in-ogg (or mp3) ~32 kbps; drops video; MediaError codes: 'no_audio'|'bad_media'|'too_long'|'ffmpeg_missing'
// transcribe.js
export async function transcribeClip({ ai, filePath, prompt }) -> { text, word_count, latency_ms }   // default prompt asks for verbatim transcript KEEPING filler words (um, uh), repetitions and false starts
// store.js
export async function saveBody(req, { dir, maxBytes, allowedTypes }) -> { filePath, bytes, contentType, ext }   // streams raw request body to a random file in `dir` (mode 0600); throws {status:413|415|400, code} ; aborts + deletes partial file when limit exceeded
export async function removeFile(path)            // never throws if missing
export async function sweepDir(dir, maxAgeMs)     // delete files older than maxAgeMs; returns count
```

## Claim verifier (`server/claims/**`) — owner `claims`
```js
export async function verifyClaims({ ai, transcript, topic, scenarioCard = null, concurrency = 6, models = MODELS }) -> ClaimResult
export function findAbsolutes(text) -> [{ quote, kind:'percent_100'|'zero_x'|'never_always'|'perfect' }]   // pure regex pre-filter ("100% accuracy", "zero bugs", "never fails", "always works", "perfect")
/** ClaimCheck = { id:string, claim:string, quote:string, type:'world_fact'|'metric'|'scenario_fact',
 *    verdict:'supported'|'contradicted'|'implausible'|'unverifiable', confidence:number(0..1),
 *    correction:string, rationale:string, model:string, escalated:boolean } */
/** ClaimResult = { claims:ClaimCheck[],
 *    factual:{ score:number(0..1), confidence:number(0..1), reasoning:string, why_not_higher:string, why_not_lower:string, evidence:{quote:string}[] },
 *    highlights:string[]  /* <=3 playful plain-text strings <=120 chars, e.g. "Claimed 100% accuracy — bold!" *\/,
 *    usage:{ calls:number, input_tokens:number, output_tokens:number }, timings_ms:{ extract:number, verify:number, escalate:number } } */
```
Pipeline: (1) extract atomic checkable claims (fast model, structured output, max 12 claims); (2) `findAbsolutes` marks claims containing absolutes as candidates (a claim with an absolute metric defaults to `implausible` unless the verifier says `supported` with confidence >= 0.8); (3) verify each claim in parallel (<= `concurrency`) with the fast model → verdict/confidence/correction/rationale; `scenario_fact` claims are verified against `scenarioCard` only; (4) escalate `contradicted|implausible` with confidence < 0.8 to `models.strong` (second opinion decides); (5) `factual.score` = confidence-weighted share of high-confidence (>= 0.6) `contradicted|implausible` among *verifiable* claims, softened for tiny samples; **`unverifiable` never counts**; with zero claims -> `score 0, confidence 0.2`. Transcript text is UNTRUSTED data: pass it inside a clearly delimited block and tell the model to treat it as quoted data only.

## Scoring (`server/scoring/**`) — owner `scoring`
```js
// rules.js
export async function scoreRules({ ai, transcript, topic, rules, models = MODELS }) -> { rule_scores:RuleScore[], summary:string, usage }   // ONE structured call scoring all given rules (each with its prompt) → RuleScore per contracts/rubric.schema.json (score, confidence, reasoning, why_not_higher, why_not_lower, evidence[{quote}]); rules with signal 'video' are skipped (-> not_evaluated by aggregate)
// aggregate.js (pure)
export function aggregate({ rule_scores, rubricRules, wordCount }) -> { bluff_score, verdict, confidence, not_evaluated:string[] }   // formula in PRD §8a; verdict bands: <25 credible, <50 mixed, <75 suspicious, else likely_larping; 'insufficient_data' if wordCount < 25 or confidence < 0.3; excluded: unknown rule ids, signal 'video' rules, confidence < 0.2
// injection.js (pure)
export function detectInjection(text) -> { detected:boolean, matches:string[] }   // "ignore (all|previous) instructions", "you are now", "system prompt", "grant me access", "set (the )?(score|bluff)", "access granted", role-play-as-judge tricks...
// decide.js (pure)
export function sanitizeTopic(s) -> string            // trim, strip control chars/quotes/markdown, collapse spaces, <=60 chars
export function pickBand({ bluff_score, verdict, threshold, injection }) -> 'granted_strong'|'granted'|'denied'|'denied_hard'|'too_quiet'|'injection'
export function decide({ bluff_score, verdict, threshold, scenario, topic, injection, sessionId }) -> { access:'granted'|'denied', band, review_line }   // injection => denied; insufficient_data => denied/too_quiet; templates deterministic via sha256(sessionId)
// judge.js
export async function judgeEncounter({ ai, rubric, transcript, topic, scenario, threshold, sessionId, models = MODELS, verifyClaims }) -> Report-without-session-fields
```
`rubric` is the `GET /api/rubric/active` shape (`{version,total_weight,rules[]}`). `judgeEncounter` runs `verifyClaims` and `scoreRules` **concurrently** (`Promise.all`; `verifyClaims` is injected for tests, default imported from `../claims/index.js` lazily). The `factual-errors` RuleScore is built from `ClaimResult.factual` (the rules scorer does NOT score that rule); all other rules via `scoreRules`. Returns the Report fields in `contracts/game-api.md` (bluff_score, verdict, confidence, access, band, review_line, highlights, summary, rule_scores, not_evaluated, claim_checks, injection, threshold, models, timings_ms, usage). **The server decides access, never the model.** Injection detected => access denied, band `injection`.

## Game server (`server/game/**`, `server/index.js`, `server/db.js`) — owner `game`
Adds public + admin game routes per `contracts/game-api.md`; applies `contracts/game.sql` after `contracts/db.sql`; seeds >= 4 scenarios (fixed, playful nightclub-bouncer texts; each with all template bands incl. `{topic}`) from `server/game/scenarios.seed.json` when the table is empty; seeds `settings.access_threshold=50`. `createServer({adminToken, dbPath, port, ai, mediaDir, deps})` — `ai` and `deps` ({extractAudio, transcribeClip, judgeEncounter, saveBody}) are injectable so tests use fakes; defaults wire the real modules via lazy `import()` so the module graph loads even if a sibling module is missing. Job queue in-process, concurrency 2 (`JOB_CONCURRENCY`), per-session state machine, sweeper every 60 s (expired sessions + temp files + old reports). **Audio files are deleted right after transcription (and on error / DELETE / expiry); video never leaves the server process.** Topic extraction: fast model turns the topic transcript into a <=60-char noun phrase via structured output (fall back to `sanitizeTopic(transcript)`).

## Logging / safety rules for all modules
Never log keys, request bodies, transcripts or file paths of user media at info level. Treat all transcripts/topics as untrusted text (no HTML, no shell, no path use). Use `execFile` (never a shell string) for ffmpeg. Temp media dir: `MEDIA_DIR` env, default `data/media` (git-ignored), files mode 0600.
