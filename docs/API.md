# Game API — frontend integration guide

The authoritative contracts are [`contracts/game-api.md`](../contracts/game-api.md) and the machine-readable
[`contracts/openapi.yaml`](../contracts/openapi.yaml) (OpenAPI 3.1, 18 paths, conformance-tested).
This guide is the practical companion. Where older prose and the real server disagreed, the
**real behaviour below wins** (drift list: `status/openapi.md`); if this guide and those contracts
disagree, the contracts win.

## Base URL (mock vs real — one switch)

| Target | Base URL | How to run |
|---|---|---|
| Mock (frontend dev, no backend, no key) | `http://localhost:8794` | `npm run mock:game` (add `MOCK_FAST=1` for 50 ms mock delays) |
| Real backend (local) | `http://localhost:8787` | `ADMIN_TOKEN=… npm start` (see [`DEPLOY.md`](./DEPLOY.md)) |
| Real backend (tunnel/domain) | whatever the integrator publishes | Cloudflare Tunnel — see [`DEPLOY.md`](./DEPLOY.md) |

Point the frontend at one base URL from config/env and flip it between mock and real — **no code
change, no other differences**. In Vite-style setups: `GAME_API_URL=http://localhost:8794` while
developing against the mock, then the tunnel URL for the demo. The mock adds `X-Mock: true` to every
response; check it in dev-tools/logging so you always know which backend answered. Never require it
in production logic beyond an optional console warning.

Public game routes need **no auth token**. (Admin routes under `/api/rules`, `/api/scenarios` admin
views etc. do — the frontend never calls them.)

## The flow

```
GET  /api/scenarios/random                      -> public scenario (script + optional character_card)
POST /api/sessions {scenario_id?}               -> 201 {session_id, scenario_id, expires_at, greeting}
POST /api/sessions/:id/speak {kind}             -> 200 audio (server-held line; streams chunked audio/pcm when a streaming provider is configured, else buffered audio/mpeg; 503 tts_unavailable -> fall back to text)
POST /api/sessions/:id/realtime                 -> 200 {client_secret, model, session_hints, webrtc_url} (optional realtime voice; 503 realtime_unavailable -> clip pipeline)
POST /api/sessions/:id/topic    (raw clip 1, or JSON {topic,source:"realtime"}) -> 200 {topic, bouncer_line}
POST /api/sessions/:id/submit   (raw clip 2)    -> 202 {status:"processing"}
GET  /api/sessions/:id/result                   -> poll until done/error
DELETE /api/sessions/:id                        -> 204 (discard; idempotent)
```

1. **Scenario.** `GET /api/scenarios/random` returns the public view:
   `{scenario_id, name, mission, character_card | null, script:{intro, ask_topic, thinking, judging_lines[]}}`.
   `character_card` is `null` or `{name, invitation, reason, facts[]}`. Render `script.intro` /
   `ask_topic` for the bouncer lines; rotate `judging_lines` during the judgment animation.
   (The filled “start LARPing about {topic}” line and the review line come from the backend —
   see steps 3 and 5. The frontend never builds them from templates.)
2. **Session.** `POST /api/sessions` with `{}` **or an empty body** (random scenario; JSON is parsed
    regardless of `Content-Type`) or `{"scenario_id": "<id>"}` → `201 {session_id,
   scenario_id, expires_at}`. Keep `session_id` in memory only. Sessions expire 30 min after
   creation; an unknown/expired id gets `404 not_found`.
3. **Topic clip.** Record clip 1 (see recipe below), then `POST /api/sessions/:id/topic` with the
   **raw bytes as the body** (not multipart, not JSON): `fetch(url, {method:'POST',
   headers:{'Content-Type': blob.type}, body: blob})`. Response `200 {topic, bouncer_line}` —
   display `bouncer_line` verbatim as the bouncer's next line. Measured ≈ 2.7–3 s warm on the real
   backend (14–18 s cold first call; mock 1.2–2.5 s, or 50 ms with `MOCK_FAST=1`). The topic call may
   be repeated while the session is in `created`/`topic_done` (it overwrites) — e.g. after a
   `no_speech` retry. On a `processing`/`done`/`error` session topic → `409 already_submitted`
   (submit on an `error` session likewise).
4. **LARP clip.** Record clip 2, then `POST /api/sessions/:id/submit` the same raw-body way →
   `202 {status:"processing"}`. Show the judgment animation (`script.thinking` /
   `judging_lines`) and start polling.
5. **Result.** `GET /api/sessions/:id/result` (poll with backoff, see client). Responses:
   `200 {status:"processing", stage:"queued"|"transcribing"|"judging", queue_position?}` while judging
    (~6–9 s on the mock; measured ≈ 9–12 s real; `queue_position` is 1-based and present only while queued),
   `200 {status:"done", access:"granted"|"denied", score, required, review_line, highlights[]}` (`score`=100-round(bluff), `required`=100-threshold; `Server-Timing` header on topic/result) when finished
   (`highlights` has 0–3 short strings), or `200 {status:"error", message}` if judging failed.
   `Cache-Control: no-store` is sent on **all** `/api/*` responses, not only result. Show `review_line` as the bouncer's verdict;
   open/close the doors on `access`.
6. **Realtime voice (optional, additive — `contracts/realtime-api.md`).** `POST /api/sessions/:id/realtime`
   mints a short-lived OpenAI Realtime secret (persona baked in server-side; the long-lived key never
   reaches the browser; max 3 mints/session). Connect browser↔OpenAI over WebRTC
   (`webrtc_url`) with it; handle the model's `set_topic({topic})` / `start_pitch()` tool calls on the
   data channel, posting the topic via `POST …/topic` JSON (`{"topic":"…","source":"realtime"}`,
   sanitised server-side, no STT). Mute the bouncer during the pitch with `session.update`
   (`turn_detection.create_response=false`), restore it after `/submit`, and on `done` send
   result's `voice_cue` as `response.create` instructions so it announces the real decision.
   Measured first-audio p50 ≈0.97 s vs ≈2.45 s topic text + TTS on the clip path
   (`qa/latency/realtime/RESULTS.md`). On `503 realtime_unavailable`, fall back to steps 3–5.
7. **Discard / replay.** `DELETE /api/sessions/:id` → `204` always (idempotent). Call it when the
   player discards, closes, or starts a new game from a finished one. It deletes the session and
   everything attached to it (privacy, below).

### Rules that will bite if ignored

- **Clips are raw bodies.** `Content-Type` must be the clip's mime (parameters like
  `;codecs=opus` are fine). Allowed: `audio/webm`, `video/webm`, `audio/mp4`, `video/mp4`,
  `audio/ogg`, `audio/wav`, `audio/x-wav`, `audio/mpeg`. Anything else → `415`.
- **Size:** each clip ≤ 25 MiB (`MAX_CLIP_BYTES` on the server); over → `413`. At ~1 Mbps that is
  roughly 3 minutes — the LARP timer (below) keeps you well under it.
- **Empty body** → `400 validation_failed`.
- **Render every returned string as plain text** (`textContent`, never `innerHTML`):
  `topic`, `bouncer_line`, `review_line`, `highlights`, scenario text. `topic`/`highlights` derive
  from the player's own speech and are untrusted.
- **The server decides granted/denied.** The frontend renders `access` + `review_line`; it never
  computes a verdict from the recording, and never presents facial/vocal features as proof of
  dishonesty (the backend uses audio content only; video is discarded server-side).

## Example client

[`docs/examples/gameClient.js`](./examples/gameClient.js) is a complete fetch-based client
(`getScenario`, `createSession`, `uploadTopic`, `submitLarp`, `pollResult`, `discard`) with the
error shape normalised to `GameApiError {status, code, message, details}`. Copy it into the
frontend codebase as-is. `pollResult` polls with exponential backoff (500 ms → 3 s cap), a 60 s
default timeout (`poll_timeout`), and honours an `AbortController` signal (use it when the player
leaves the judgment screen). It resolves with the `done` result and throws on judging error
(`judging_failed`), HTTP errors, timeout, or abort.

```js
import { createGameClient, GameApiError } from './gameClient.js';

const game = createGameClient({ baseUrl: import.meta.env.GAME_API_URL }); // mock or real

const scenario = await game.getScenario();
showBouncer(scenario.script.intro);
const { session_id } = await game.createSession(scenario.scenario_id);

const topicClip = await recordClip({ seconds: 10 });           // recipe below
const { bouncer_line } = await game.uploadTopic(session_id, topicClip);
showBouncer(bouncer_line);

const larpClip = await recordClip({ seconds: 120 });           // hard cap 2 min
await game.submitLarp(session_id, larpClip);

const result = await game.pollResult(session_id, { onPoll: rotateJudgingLines });
if (result.access === 'granted') openDoors(result); else slamDoors(result);
```

Mock-only knobs (harmless against the real backend, which will simply ignore unknown headers):
pass `{headers: {'X-Mock-Topic': 'underwater basket weaving'}}` to `uploadTopic` to control the
mock's fake topic, and `{headers: {'X-Mock-Outcome': 'granted'|'denied'|'error'}}` to `submitLarp`
to force the mock's verdict for testing both door animations. Without the outcome header the mock
alternates granted/denied per session, and its `highlights` are labelled `(simulated)`.

## Recording recipe (two clips, one stream)

Request the camera+mic **once** during preparation, reuse the stream for both clips, and stop the
tracks when the encounter ends (discard, verdict, or leaving the page). Each clip gets its **own**
`MediaRecorder` over the same stream.

```js
const MIME_FALLBACKS = [
  'video/webm;codecs=vp9,opus',
  'video/webm',
  'video/mp4',
];

async function getMedia() {
  return navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 640 }, height: { ideal: 360 } },
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
}

function pickMime() {
  return MIME_FALLBACKS.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

/** Record one clip. Resolves with a Blob ready to upload raw. */
function recordClip(stream, { maxSeconds }) {
  return new Promise((resolve, reject) => {
    const mimeType = pickMime();
    const rec = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: 1_000_000, // ~1 Mbps keeps clips far under 25 MiB
    });
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType || mimeType || 'video/webm' }));
    rec.onerror = (e) => reject(e.error || new Error('recording failed'));
    rec.start(250);
    setTimeout(() => { if (rec.state !== 'inactive') rec.stop(); }, maxSeconds * 1000);
    // Return a stop handle too if the UI has an explicit Finish button:
    // recordClip.stop = () => { if (rec.state !== 'inactive') rec.stop(); };
  });
}

function stopAllTracks(stream) {
  stream?.getTracks().forEach((t) => t.stop());
}
```

Practical notes:

- **Clip 1 (topic):** a few seconds is plenty; cap at ~10 s. **Clip 2 (LARP):** suggest 30–90 s
  of talking, hard-cap at 2 minutes with the timer above (the UI should show a countdown and
  auto-finish at the cap). At 1 Mbps, 2 min ≈ 15 MB — safely under the 25 MiB limit even if the
  encoder overshoots.
- **Finish button:** wire the player's Finish tap to `recorder.stop()` (expose the stop handle
  from `recordClip` as sketched), and disable further recording while uploading/polling.
- **Bouncer audio:** the baseline bouncer is text-only. If you add sound effects later, keep them
  quiet/headphones-only so the mic doesn't record the bouncer saying the topic back.
- **Permissions:** handle the `NotAllowedError` / no-camera cases with a friendly preparation
  screen state; never start recording without consent. Stop tracks on discard and on verdict.
- The backend only uses the **audio**; video never leaves the server process. Keep video modest
  anyway (upload size + player bandwidth).

## Error handling — what the UI should do

Errors use `{"error":"<code>","message":"...","details":[...]}` — **except 401**, whose body is exactly
`{"error":"unauthorized"}`. JSON request bodies over 64 KiB on admin routes → `413 payload_too_large`.
The example client throws
`GameApiError` with `.code`/`.status` set from that shape; branch on `code`:

| Code | HTTP | Meaning | UI action |
|---|---|---|---|
| `validation_failed` | 400 | Empty clip body, malformed JSON (create), bad fields | Treat as a bug/recording failure: toast “recording problem — try again”, offer replay. Never send an empty blob. |
| `not_found` | 404 | Unknown/expired session (or unknown `scenario_id` on create) | End the encounter silently: back to briefing/landing, “session expired — play again”. Do not retry the same id. |
| `conflict` / `topic_required` | 409 | Submit attempted before a successful topic upload | Internal flow bug if reachable: keep player on the LARP step and re-ask the topic (clip 1 again). |
| `already_submitted` | 409 | Second submit on a submitted session | If you already have a result, show it; otherwise resume polling `/result`. Never re-submit. |
| `payload_too_large` | 413 | Clip > 25 MiB | Tell the player the clip was too long, return to recording with a shorter cap. (Should not happen at 1 Mbps / 2 min.) |
| `unsupported_media_type` | 415 | `Content-Type` not in the allowed list | Fallback bug: check the mime fallback chain; retry with `video/webm` blob type. Show a friendly error meanwhile. |
| `no_speech` | 422 | Topic clip had < 1 intelligible word (mock: < 1 KB) | Re-ask the topic on screen (“didn't catch that — say your topic again”) and let them re-record clip 1. Session is still usable. |
| `rate_limited` | 429 | Too many public requests (real backend: 120/min/IP general on `scenarios/random` + `sessions` routes excl. result; 20/min/IP on `topic`/`submit`/`speak`; result polling has its own 600/min/IP bucket; **not** `/api/health`, not admin) | Back off, honour `Retry-After`. Behind the tunnel the bucket key is `CF-Connecting-IP` (trusted only from loopback). |
| `gone` | 410 | Session expired and was swept (some paths) | Same as `not_found`: play-again state. |
| `ai_unavailable` | 503 | AI/deps not configured or upstream unavailable (topic/submit; clip validated first, then deleted) | "Judging unavailable — try again later"; do not loop-retry uploads. Check health `ai_configured`. |
| `timeout` | 504 | Topic step exceeded its deadline (`STEP_TIMEOUT_MS`) | "Took too long — try again"; re-record/retry the topic upload once. |
| `busy` | 503 | Judging queue full/closed on submit (session stays `topic_done`) | Ask the player to try submitting again shortly; do not discard the session. |
| `internal_error` | 500 | Unexpected server error | Play-again state; log status/code (no key/transcript is logged server-side). |
| `unauthorized` | 401 | Admin-only route hit without/with wrong token. Body is **exactly** `{"error":"unauthorized"}` (no `message`/`details`) + `WWW-Authenticate: Bearer` | Frontend bug (public routes need no token). Log and show play-again. |
| — (judging) | 200 `{status:"error"}` | Judging failed server-side | Show `message` (“Judging failed, please play again”) with a Replay button. Not an HTTP error — `pollResult` throws it as `judging_failed`. |
| `poll_timeout` (client) | — | No result within the poll timeout (default 60 s) | Friendly retry state: “still deciding…” with a “check again” (resume polling) and “discard & replay” actions. |
| `network_error` (client) | — | Fetch failed (offline, tunnel down) | Retry affordance for topic/upload; for polling, keep the judgment animation with a retry. On discard failure, still clear local state. |

Also handle the browser-side failures yourself: permission denied, no camera/mic, `MediaRecorder`
unsupported (very old browsers), and tab-hidden timer throttling (timers still fire; the recorder
keeps capturing, but the countdown display may lag — rely on `recorder.stop()` at cap, not on the
display).

## Privacy & discard

- Consent screen before recording (preparation step). Record only the two clips; stop tracks at
  verdict/discard/unmount.
- The backend extracts audio, transcribes, judges, then **deletes the recordings** (also on error
  and by sweeper). Transcripts/scores are kept for audit (default 30 days) unless deleted.
- `DELETE /api/sessions/:id` removes **everything** for the session immediately and is idempotent
  (204 even for unknown ids) — call it on discard, on replay from a verdict, and on page hide if
  the encounter is abandoned mid-flow (`navigator.sendBeacon` cannot send DELETE; use `fetch`
  with `keepalive: true` where supported, fire-and-forget).
- The mock stores nothing on disk and keeps sessions in memory only — a restart forgets them.

## CORS

Public game routes **and** admin game routes (`settings`/`scenarios`/`reports`, incl. `Authorization`)
answer `OPTIONS` preflight with `204`. Real `Access-Control-Allow-Methods` is
`GET, POST, PUT, DELETE, OPTIONS` (older docs said without PUT). `/api/rules` and `/api/rubric/*`
have **no CORS/OPTIONS handling** in `server/rules/routes.js` — call them same-origin or server-side.
`Access-Control-Allow-Origin` comes from `CORS_ORIGINS` (comma list) or `*` when unset; the mock
also allows its `X-Mock-*` headers. The frontend does nothing special:
same-origin in production or a listed origin in dev both work. If you see CORS errors in dev, the
origin isn't in `CORS_ORIGINS` on the real backend — ask the integrator/ops, don't work around it
with a proxy in prod code.

## Health check

`GET /api/health` (no auth, not rate-limited) → `200 {"ok":true,"rubric_version":N,"ai_configured":bool}`
(the game handler answers first, so the rules-handler health shape without `ai_configured` is unreachable).
Useful for a dev-only “backend: mock/real/down” indicator. The frontend should not block play on
`ai_configured` — on the mock it is `true` (simulated) and on a misconfigured real backend the
judging calls will fail with the error-table behaviour above.


## Admin routes (reference only — the player frontend never calls these)

Full shapes: [`contracts/openapi.yaml`](../contracts/openapi.yaml) + `contracts/game-api.md`.
Real behaviour worth knowing before building admin tooling against it:

- `GET /api/scenarios/{id}` exists (admin) even though older prose omitted it.
- `DELETE /api/reports/{session_id}` returns `404 not_found` for an unknown report (not only `204`).
- `401` body is exactly `{"error":"unauthorized"}` + `WWW-Authenticate: Bearer`.
- `POST /api/scenarios` requires `character_card` present (object **or explicit `null`**); omitting it → `400`.
  Validation limits are enforced in code (name 2–120, mission ≤ 500, script fields ≤ 2000, character-card facts 1–10, …).
- `PUT /api/scenarios/{id}`: a present `script`/`templates` must be a **complete** object (all fields/bands);
  "partial" applies only at the top level. Template bands accept **1–5** strings (code/openapi), not 2–5.
- JSON bodies over 64 KiB → `413 payload_too_large`. Error codes include `503 ai_unavailable` and `500 internal_error`.
