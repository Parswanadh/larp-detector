# Live fact-check client (realtime pitch interjections)

Fork branch `larp-realtime` (frontend repo, local-only commits — ui-sonnet merges):
`d66eb4b` (feature), `10b7f56` (latency_ms fix). Our-repo PR adds this doc + `qa/frontend/live/` + status.

## Design

The OpenAI Realtime model is the conversation. During the pitch the model stays
silent (`create_response:false`) while input transcription streams completed
segments. Each qualifying segment is POSTed to the server factcheck endpoint;
only when the server says `interject:true` with a cue does the client fire ONE
short `response.create` (≤80 output tokens) at the next natural pause, so the
bouncer reacts mid-pitch in its own words. Live checks are **advisory only**:
they never change the final score/decision, which still comes from the batch
judge on the recorded clip (`POST /submit`). The server never lets the model
decide access; cue text is never displayed and no verdict/score is shown from a
check.

## Client flow (`client/src/voice/liveFactCheck.ts`, wired in `useRealtimeVoice`)

1. Pitch start: `session.update` (`buildPitchQuietUpdate` in `voice/realtime.ts`)
   sets `audio.input.transcription={model:'gpt-4o-mini-transcribe'}` and
   `turn_detection={type:'server_vad',threshold:0.5,prefix_padding_ms:300,
   silence_duration_ms:400,create_response:false,interrupt_response:true}`.
   The minted server config already enables transcription server-side
   (`server/voice/realtime.js:120`, semantic_vad) — the client update is
   defence-in-depth and switches the pitch to segment-per-sentence server_vad.
   **Request to persona-iter:** also enable `input_audio_transcription` +
   `[LIVE-CHECK:*]` handling in the minted realtime instructions (contract
   `contracts/realtime-api.md` §Live factcheck).
2. On `conversation.item.input_audio_transcription.completed` with ≥8 words,
   pitch active, no check in flight, ≥3.5 s since last request:
   `POST /api/sessions/:id/factcheck {text,seq}` (AbortController, 2.5 s client
   timeout, fail silent on any error).
3. On `interject && cue`: fire only if pitch still active, player not speaking
   (`input_audio_buffer.speech_started/stopped` tracked), bouncer not already
   speaking, ≥10 s since previous interjection, and pause ≥0.8 s (mic-bleed
   mitigation). Otherwise hold ≤6 s waiting for the next pause, then drop.
   Fire = `response.create {instructions:<cue>, max_output_tokens:80}`.
4. Barge-in: player speech during an interjection → `response.cancel` +
   `output_audio_buffer.clear`, back to silent mode on `response.done`.
5. The interjection line appears as the normal bouncer caption; the state
   label switches to `Bouncer reacts…` while reacting. `?debug=1` overlay +
   `window.__realtime.liveCounters` expose counters (sent/fired/dropped/last
   latency/kind); `window.__latency.steps` gets `transcript_to_cue_ms` and
   `cue_to_first_audio_ms`. `?livecheck=0` disables; default ON in realtime
   mode only (pipeline mode never calls /factcheck). Cleanup on stop/leave/
   pagehide (dispose aborts in-flight fetch, drops held cues).

## Thresholds

| Knob | Value | Why |
|---|---|---|
| Min words per segment | 8 | avoid checking fragments |
| Request gap | ≥3.5 s, 1 in flight | server 40/min/IP, ≤12 calls/session |
| Client fetch timeout | 2.5 s | server hard timeout 1.5 s |
| Hold window | 6 s | stale cues dropped, never spoken late |
| Interject cooldown | 10 s | server ≥12 s gap is authoritative |
| Min pause | 0.8 s | don't talk over player; mic-bleed gap |
| Max output tokens | 80 | one short line |

Server caps remain authoritative (≤3 interjections, ≤12 calls, probe/nod once).

## Privacy

Pitch **audio** goes to OpenAI Realtime for transcription only in realtime mode.
**Video never leaves the browser/server pipeline**: the clip is recorded locally
(`MediaRecorder` on the mic/camera stream, which never includes remote audio)
and judged by the batch pipeline. Transcript snippets (≤600 chars) go to our
server factcheck endpoint. Checks/verdicts from factcheck are never rendered.

## Measured (real, 18:07 run — before the API key spend limit)

One real E2E run completed (temp backend on :8817 serving the built fork SPA,
real OpenAI Realtime + real factcheck endpoint from the live-server tree):
realtime connected, topic posted via JSON, pitch recorded + uploaded **with
video**, batch verdict `ACCESS GRANTED 63` shown, door notes flagged the false
claims. `/factcheck` was called during the pitch window (counters `sent:1`;
the fake-mic file looped, so the qualifying segment was the looped topic line
— a harness artifact, not client behaviour). No interjection fired in that run
(`fired:0`, `transcript_to_cue_ms`/`cue_to_first_audio_ms` not measured —
**no invented latencies**). Bug found & fixed in `10b7f56`: non-interject
responses dropped `latency_ms`.

**NOT verified (key spend limit `api_key_spend_limit_exceeded` from ~18:08):**
an interjection actually firing/spoken, `cue_to_first_audio_ms`, end-to-end
'wrong fact → pushback audio' latency, mic-bleed contamination of the recorded
clip, mobile screenshot. Re-run when the limit is raised:

```bash
# build fork (skip tsc - home-tree @types stubs break it):
#   cd <fork>/client && VITE_GAME_API_URL=/ VITE_SERVER_URL= npx --no-install vite build
# boot temp backend on 8817 hosting the dist (see qa/frontend/live/e2e.mjs header), then:
BASE_URL=http://127.0.0.1:8817 FAKE_WAV=/tmp/opencode/live-client/qa-wav/runA2.wav \
  EXPECT=challenge OUT_PREFIX=/tmp/opencode/live-client/shotA2 \
  node qa/frontend/live/e2e.mjs
BASE_URL=http://127.0.0.1:8817 FAKE_WAV=/tmp/opencode/live-client/qa-wav/runB2.wav \
  EXPECT=none OUT_PREFIX=/tmp/opencode/live-client/shotB2 \
  node qa/frontend/live/e2e.mjs
```

Offline flow verification **passed** (`qa/frontend/live/offline-e2e.mjs` +
`fake-server.mjs`: real server + fake AI deps + scripted mock RTC data channel,
zero OpenAI calls). False-fact run: `/factcheck` called (seq 1 false + seq 2
correct), `fired:1 kind:challenge`, caption shows the pushback line with the
`Bouncer reacts…` label while the recorder keeps running, clip uploaded with
video, verdict unaffected. Correct-only run: `sent:1 fired:0`. Offline latency
steps (`transcript_to_cue_ms:802` — dominated by the deliberate ≥0.8 s pause
gate; `cue_to_first_audio_ms:81` — mock channel, not OpenAI) prove the wiring,
**not** real-model latency; real cue→audio remains NOT verified above.

## Contamination

The recorder captures only the local mic/camera stream — remote (bouncer)
audio is never mixed in, so the only path into the clip is speaker bleed into
the mic. Mitigations in place: interjections fire only at pauses ≥0.8 s and
never over player speech; mic uses echoCancellation. Whether bleed appears in
the judged transcript is **NOT verified** (spend limit) — check the result
`transcript` after the re-run above; if present, duck remote gain or raise the
pause threshold.

## Cost estimate

Per pitch: realtime audio minutes dominate (unchanged from realtime mode);
factcheck ≤12 fast-model calls ≈ ≤300 output tokens each ≈ well under $0.01;
one ≤80-token interjection ≈ fractions of a cent. No new spend beyond realtime.

## Limitations

- Interjection needs a ≥0.8 s pause within 6 s of the cue, else dropped.
- Segments arriving after pitch end (late transcription) never fire.
- `server_vad` pitch update replaces minted `semantic_vad` for the pitch;
  if OpenAI rejects the update, transcription from the minted config still flows.
- Default voice mode unchanged (ui-sonnet owns default selection).
