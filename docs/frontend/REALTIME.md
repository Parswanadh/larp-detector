# Client realtime voice — conversational bouncer over OpenAI Realtime (fe-realtime)

The browser talks **directly to OpenAI Realtime over WebRTC** for the chat
(greeting → topic → pitch invite → verdict announcement). Judging is unchanged:
the pitch is still recorded locally as a low-bitrate video+audio clip and judged
by the batch pipeline (`POST /submit` → poll `/result`). The realtime model
never decides access; it only announces the server-made decision from the
server-authored `voice_cue`. Server contract: `contracts/realtime-api.md`;
server mint/persona/tools: `server/voice/realtime.js`. If realtime cannot
connect, the client automatically falls back to the existing clip pipeline
(`useConversationalVoice`), which is fully supported and unchanged.

> Docs note (2026-12-20): `platform.openai.com/docs/guides/realtime-webrtc`
> now leads with a newer "GPT-Live" flow, but its ephemeral-token section still
> documents the GA realtime WebRTC shape used here and matched by our server:
> `POST https://api.openai.com/v1/realtime/calls` with
> `Authorization: Bearer <ephemeral>` and `Content-Type: application/sdp`,
> data channel `oai-events`. That is the shape implemented.

## Fork changes (branch `larp-realtime`, local only — never pushed)

New files (all under `client/**`; `App.tsx` diff is the 4-line hook-up only):

| File | Purpose |
|---|---|
| `client/src/voice/realtime.ts` | Pure module: mode selection, mint validation, GA event builders, server-event reducer, latency marks. No DOM/fetch/timers. |
| `client/src/voice/realtime.test.ts` | 9 unit tests (19/19 with existing conversation tests). |
| `client/src/hooks/useRealtimeVoice.ts` | WebRTC hook: mic track → `RTCPeerConnection`, `<audio autoplay>` playback + `AnalyserNode` level, captions, tool handling, pitch recording, `voice_cue` announcement. |
| `client/src/hooks/useUnifiedVoice.ts` | Wrapper: realtime-first mode selection + automatic pipeline fallback. |
| `client/src/api/realtime.ts` | `mintRealtimeSession` (3 s budget, typed `RealtimeUnavailableError`), `postTopicJson`. |

Small edits: `types/game.ts` (`voice_cue?`), `hooks/useGameSession.ts`
(`applyTopicJson` — applies a JSON topic result to game state/phase),
`App.tsx` (hook swap, `onTopicApplied: game.applyTopicJson`, debug badge).

Fork commits on `larp-realtime`: `c3f5663` (feat) + `00f94b2` (debug cleanup).
Head of `larp-integration` at branching: `33a91c8`.

## Flow

1. Encounter starts → unified hook tries realtime (auto mode):
   feature-detect (`RTCPeerConnection` + `getUserMedia`) → mic track
   (echoCancellation/noiseSuppression/autoGainControl; reuses the Preparation
   stream when live, never stops a stream it does not own) →
   `POST /api/sessions/:id/realtime` (3 s hard timeout) → validate mint
   (shape + expiry, value never logged) → `RTCPeerConnection` + mic track +
   data channel `oai-events` → SDP offer, bounded ICE-gathering wait (≤2.5 s)
   → `POST webrtc_url` (`application/sdp`, Bearer ephemeral, 8 s timeout) →
   remote description → data channel open → **one** `response.create` (the
   server persona greets; no greeting text is hardcoded client-side).
2. Captions: `response.output_audio_transcript.delta/.done` → bouncer caption;
   `conversation.item.input_audio_transcription.completed` → player caption.
   Remote audio plays via an `<audio autoplay>` element and is also tapped by
   an `AnalyserNode` (orb/visualizer pulse; first-audio detection). Barge-in
   is native (`interrupt_response: true`, semantic VAD, eagerness high).
3. `set_topic({topic})` tool call → client `POST /topic`
   `{"topic","source":"realtime"}` (JSON, no STT) → `game.applyTopicJson`
   (topic label + phase `encounter_larp`) → `conversation.item.create`
   `function_call_output {ok,topic}` + `response.create` so the model reacts
   naturally. Tool calls are deduped by `call_id`; a failed topic post returns
   an error output and lets the model re-ask (one retry path, not a fallback).
4. `start_pitch()` tool call → client sends `session.update` with
   `turn_detection.create_response=false` (same type/eagerness from server
   hints) so the model stays quiet during the pitch, returns the function
   output + `response.create` (the invite line), then **records locally**:
   `recordVideoClip` video+audio at 250 kbps/32 kbps, ≤320×240@15fps via the
   fork's existing recorder, from camera+mic (`getVideoStream`, audio-only
   fallback). Pitch ends via the shared VAD (≥2.5 s silence after ≥5 s speech;
   120 s cap) or the "I'm done" button → `POST /submit` (raw body) → the game
   hook polls `/result` (500 ms first, then ~700 ms) exactly as in pipeline mode.
5. On `done`, the hook waits for the `verdict` prop (server result) and sends
   the server's **`voice_cue`**: `session.update` (create_response restored) +
   `conversation.item.create` (cue as context) +
   `response.create {response:{instructions: voice_cue}}`. The model announces
   the real decision in its own words. **The UI (ACCESS GRANTED/DENIED + score
   ring) always shows the server response only** — if the model's words ever
   contradicted it, the server result still wins visually.

### Events used

| Direction | Event | Use |
|---|---|---|
| client→server | `response.create` | greeting (once), after each tool output, verdict cue (`instructions`) |
| client→server | `conversation.item.create` (`function_call_output`) | answer `set_topic` / `start_pitch` |
| client→server | `conversation.item.create` (message) | verdict-cue context item |
| client→server | `session.update` | `turn_detection.create_response` false during pitch/judging, true at verdict |
| server→client | `response.output_audio_transcript.delta/.done` | bouncer captions, first-audio latency |
| server→client | `response.output_audio.delta` | first-audio detection (fallback fed) |
| server→client | `conversation.item.input_audio_transcription.completed` | player captions, topic-spoken mark |
| server→client | `response.function_call_arguments.done` (+ `response.output_item.done`) | `set_topic` / `start_pitch` (deduped) |
| server→client | `input_audio_buffer.speech_started` | barge-in is native; observed only |
| server→client | `session.created/.updated`, `response.done`, `error` | readiness, phase→chat, non-fatal error swallowing |

## Mode selection, fallback, enable/disable

- **Default (auto): try realtime first.** Any *pre-connection* failure —
  not-feature-detected, mic failure, mint timeout/failure (incl. server
  `503 realtime_unavailable` from `REALTIME_ENABLED=0`/missing key/upstream),
  SDP exchange failure, data-channel timeout — automatically falls back to
  `useConversationalVoice` (pipeline) for the same session. Verified live
  (run 1 below: CSP blocked the SDP POST → fallback completed a full game).
- **Post-connection** failures do **not** restart the pipeline mid-conversation
  (topic/pitch state would be ambiguous); the hook surfaces an error caption
  and the server-result UI still completes the game.
- `?voice=pipeline` forces the pipeline; `?voice=realtime` forces realtime
  (a pre-connect failure then surfaces an error instead of falling back).
  Nothing is stored in `localStorage`; the decision is per page load, reset
  per game session (replay retries realtime in auto mode).
- Server side: `REALTIME_ENABLED=0` disables minting (→ client fallback).
- **Hosting requirement:** the built SPA is served by our backend with a CSP
  `connect-src 'self'`. The browser SDP POST to `api.openai.com` is blocked
  unless the deployment sets
  `FRONTEND_CONNECT_SRC_EXTRA="https://api.openai.com wss://api.openai.com"`
  (verified: without it Chrome refuses the fetch and the client falls back;
  with it realtime connects). See `server/static.js` / `static-frontend.test.js`.

## Session hygiene

Peer connection and data channel are closed and owned mic tracks stopped on
stop/replay/abandon; the game session `DELETE` on leave/replay/`pagehide`
remains owned by `useGameSession` (realtime adds a guarded `pagehide` close +
keepalive DELETE only while realtime is actually running, so it never deletes
a session a pipeline fallback still needs). Every await is timeout-bounded
(mint 3 s, SDP 8 s, ICE ≤2.5 s, data-channel open ≤9 s, topic JSON 3 s,
video-stream acquisition 6 s with audio fallback). The ephemeral token is
used once for the SDP POST immediately after minting (no refresh; server
passes through OpenAI's TTL and caps mints at 3/session). No secret is logged;
the mint value never appears in console, latency state, or QA output.

## Latency instrumentation

`window.__latency` keeps the pipeline shape (`{marks, steps, ttsMs,
serverTiming}` + `mode`/`fallbackReason` from the wrapper); `?debug=1` shows a
`Realtime`/`Pipeline` badge. Realtime steps: `clickToDtlsConnectedMs`,
`startToFirstBouncerAudioMs`, `topicSpokenToToolCallMs`, `toolToTopicPostMs`,
`toolToFirstReactionAudioMs`, `larpEndToVerdictTextMs`,
`larpEndToVerdictAudioMs`. `window.__realtime = {caption, playerCaption,
phase, connected}` is also exposed for QA tooling.

### Measured (real, this machine, 2026-12-20; details in `qa/frontend/realtime/RESULTS.md`)

| Step | Realtime run 2 (desktop) | Realtime run 3 (mobile vp) | Pipeline (fe-integrate, for comparison) |
|---|---|---|---|
| Encounter start → DTLS connected | 2729 ms | 1966 ms | n/a |
| Encounter start → first bouncer audio | 3862 ms | 2968 ms | 809/862 ms (greeting TTS preloaded during briefing) |
| Topic spoken end → `set_topic` tool received | 480 ms | 796 ms | — |
| Tool received → topic stored server-side | 16 ms (Server-Timing total 6 ms) | 12 ms | topic upload→text 2566–2922 ms (STT+LLM) |
| Tool received → first reaction audio | 945 ms | 1613 ms | topic clip end→reply audio 4008–4763 ms |
| Pitch end → verdict text | 8368 ms | 8306 ms | 7595/18893 ms (same judging pipeline dominates) |
| Pitch end → verdict audio | 9094 ms | 8461 ms | 9098/20712 ms |

Server-side probe (`qa/latency/realtime/RESULTS.md`, WebSocket, excludes
browser WebRTC setup): first-audio p50 **967 ms** after `response.create`.
Honest reading: realtime is **not** faster to the *greeting* (the pipeline's
preloaded cached TTS wins there, and our bounded ICE wait + mint add ~2 s);
realtime wins the *conversational turns* — topic→reaction ≈1.4–2.4 s vs
≈4.0–4.8 s, with the topic stored in ~0.5–0.8 s instead of a 2.5 s STT+LLM
round-trip — and it is genuinely live/barge-in capable. Verdict timing is
dominated by the unchanged judging pipeline in both modes.

## Limitations / next steps

- First-audio latency: minting and offer creation are sequential and ICE
  gathering waits up to 2.5 s; parallelising mint with offer setup and
  proceeding on first candidates could cut ~1–2 s.
- The App still preloads pipeline greeting TTS during briefing even in
  realtime mode (harmless cache, small wasted call; delegate by mode later).
- During the pitch the mic track remains connected to the realtime session
  with `create_response=false` (the model transcribes but should not reply).
  Muting the sender track during pitch/judging would save duration cost but
  lose live player captions for the pitch; left as a product choice.
- Real 3D scene was not driven in automation (`?lite=1`); walk-to-rope needs a
  human pass. `?debug=1` overlay overlaps content on 390 px (pre-existing).
- Realtime session minutes are billed by OpenAI; the server caps mints at
  3/session. Persona/greeting wording is server-owned — no lines are hardcoded
  in the client.
