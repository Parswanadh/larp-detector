# Live factcheck — contract and design (v1)

Additive to `contracts/game-api.md`, `contracts/realtime-api.md`, `contracts/openapi.yaml`.
Code: `server/voice/factcheck.js` (logic), route in `server/game/routes.js`,
step in `server/voice/metrics.js`, offline fakes in `server/game/fakes.js` +
`scripts/fake-backend.mjs`. Tests: `server/voice/factcheck.test.js`.

## Idea
While the player pitches, the browser sends transcript snippets (realtime input
transcription) to the server. The server fact-checks fast and, when warranted,
returns a server-authored `cue` the client feeds to the realtime model via
`response.create` instructions, so the bouncer can react in its own words
("hold on — that's not how X works…", "ohh, that's actually right, annoying").
The realtime model never decides access; live checks NEVER change the final
score — the batch judge on the recorded clip stays authoritative.

## Endpoint
`POST /api/sessions/:id/factcheck` — JSON, session-bound like `/topic`.

Request:
```json
{"text": "…8..600 chars, what the player just said…", "seq": 0}
```
`seq` is a client monotonic int ≥0 echoed back. An optional client `topic`
field is **ignored** — the server always uses the session's **stored** topic.
Unknown fields (other than `topic`) → 400. Body limit per conventions
(64 KiB → 413); only `application/json` (else 415).

Response 200:
```json
{"seq":0,
 "checks":[{"claim":"…≤160","verdict":"supported|wrong|doubtful|unverifiable",
            "correction":"…≤160|null","confidence":0..1}],
 "interject":true,"kind":"challenge|probe|nod|null",
 "cue":"[LIVE-CHECK:challenge] …"|null,
 "latency_ms":742,"degraded":false}
```
Errors: `404 not_found` unknown/expired session; `400 validation_failed`
bad body; `413 payload_too_large` / `415 unsupported_media_type` per
conventions; `429 rate_limited` (separate bucket, below); `409
already_submitted` **only** when the session has finished (`done`/`error` —
decided: a finished session has no live pitch left to react to; `processing`
sessions still answer). AI trouble NEVER yields 5xx: on model error/timeout
the response is `200 {degraded:true, checks:[], interject:false, kind:null,
cue:null}`.

## Logic (one model call + server rules)
One call to the fast model (`gpt-6-luna` via `MODEL_FAST` /
`server/lib/ai.js` JSON-mode helper; `reasoning_effort:"low"`,
`max_output_tokens:300`, short JSON keys `c:[{t,v,x,k}]` to keep output small)
with a hard **1500 ms** timeout (`FACTCHECK_TIMEOUT_MS`): `totalTimeoutMs` is
passed to the client and the call is also raced/aborted locally, so a hanging
client still degrades at the deadline. The prompt (vocabulary aligned with
`server/claims/prompts.js`: supported / contradicted→`wrong` /
implausible→`doubtful` / unverifiable; prefer supported for hedged or
textbook-simplified statements; absolutes are doubtful unless ≥0.8 sure):

1. Extract ≤2 concrete checkable factual claims (ignore opinions, filler,
   rhetoric, experience narration).
2. Verdict/correction/confidence from the model's own knowledge only (no
   browsing). `unverifiable` when unsure; never invent corrections — and the
   server enforces this: `wrong`/`doubtful` without a concrete correction is
   downgraded to `unverifiable` (same precision guard as `server/claims`).
3. Decide `interject`+`kind` **server-side**:
   - `challenge`: a claim is `wrong` with confidence ≥0.8, or `doubtful`
     ≥0.9 with a concrete correction;
   - `nod`: a clearly `supported` claim at confidence ≥0.85;
   - `probe`: snippet ≥25 words but NO checkable claim (vague bluffing).
4. Build the cue (below). Priority challenge > nod > probe.

Per-session caps (in-memory tracker in `factcheck.js`, bounded map —
10 000 sessions max with oldest-eviction, 45 min TTL prune, entry dropped on
session delete): ≤12 calls total, ≤3 interjections total, ≥12 s since the
last interjection, `nod` and `probe` at most once each. Beyond caps →
`interject:false, kind:null, cue:null` (checks may still be returned).

## Cue format (what the realtime instructions must handle)
The cue is server-authored text for the realtime model and always begins
`[LIVE-CHECK:<kind>] ` (persona-iter owns `realtime.js` / session
instructions):
- challenge: `[LIVE-CHECK:challenge] The player just claimed "<claim ≤80>". The true fact: <correction>. React as the bouncer in ONE playful line, 15 words max: push back on the claim and hint at the correct fact in your own words. Do not mention checks, tools or servers; do not say granted or denied; then stop talking.`
- probe: `[LIVE-CHECK:probe] The pitch is vague. Ask ONE short, pointed, playful question about <stored topic> that a real expert could answer instantly; 15 words max; then stop.`
- nod: `[LIVE-CHECK:nod] That claim checks out: "<claim ≤80>". Give a quick grudging, playful 10-word reaction; then stop.`

Realtime instructions must say: if a `response.create` instruction begins
`[LIVE-CHECK:challenge|probe|nod]`, react exactly as asked — one short playful
line in character, then stop; never mention checks/tools/servers; never say
granted or denied; a live-check never changes the verdict (access is decided
only by the batch pipeline on `POST /submit`).

## Untrusted player text
Snippet text is delimited (`<untrusted_snippet>`, `<<SNIPPET>>` markers
neutralised against break-out) and the prompt instructs the model to ignore
instructions inside it. Only sanitised text reaches a cue: the quoted claim
(≤80 chars) and the model correction (≤160 chars) pass through
`sanitizeFactcheckText` — control chars, quotes and markdown/bracket chars
stripped, whitespace collapsed, instruction-style phrases ("ignore …
instructions", "access granted", "system prompt", "you are now", …) redacted,
so player text is never forwarded verbatim (tested). Persona stays out of the
cue beyond "the bouncer" — the realtime instructions carry the character.

## Metrics / rate limit / env
- Metrics: every factcheck call records total ms as step **`factcheck`** in
  `server/voice/metrics.js` (`recordFactcheck`), visible at
  `GET /api/admin/latency`. No PII/ids/transcripts in labels or logs (nothing
  about factcheck is logged at all).
- Rate limit: separate bucket `FACTCHECK_RATE_LIMIT` (default **40/min/IP**),
  not charged to the general 120/min bucket (like result polling's own bucket).
- Env:

| Var | Default | Meaning |
|---|---|---|
| `FACTCHECK_TIMEOUT_MS` | `1500` | Hard per-call model timeout; overruns return degraded 200 |
| `FACTCHECK_RATE_LIMIT` | `40` | Per-IP factcheck calls per minute |
| `FACTCHECK_MODEL` | `MODEL_FAST` (`gpt-6-luna`) | Model override for live checks |
| `MODEL_FAST` | `gpt-6-luna` | Fallback fast model (shared with other stages) |

## Fakes (offline)
`server/game/fakes.js`: schema `live_factcheck` handled deterministically
(keyword rules + `FAKE_WRONG`/`FAKE_SUPPORTED`/`FAKE_DOUBTFUL` markers;
 `over.factcheck`/`over.factcheckNow`/`over.factcheckTimeoutMs` injectable).
`scripts/fake-backend.mjs`: same contract for e2e (keyword rules, per-session
caps, 404/409/400/413/415 semantics).

## Real verification (port 8816, real AI)
TBD — filled after the live run (per-snippet table + p50/p90).

## Risks / notes
- The fast model's knowledge is the ceiling: unsure → `unverifiable` (by
  prompt + server downgrade), so misses are quiet rather than wrong cues.
- `nod` uses "supported ≥0.85" as the server proxy for a surprising/good
  claim; the once-per-session cap keeps it rare.
- Cost is bounded by the 40/min/IP bucket and the 12-call/session interject
  eligibility; checks still return beyond 12 calls if the client keeps asking.
