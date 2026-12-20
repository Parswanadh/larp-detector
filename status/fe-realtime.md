# fe-realtime status

## Goal
Real-time conversational bouncer in the user's frontend fork: browser↔OpenAI
Realtime WebRTC (server-minted ephemeral), `set_topic`→JSON topic post,
`start_pitch`→local video+audio pitch recording, server `voice_cue` verdict
announcement — with automatic fallback to the existing pipeline hook, lowest
latency, verified for real in Chromium.

## Done
- Fork (branch `larp-realtime` in `/home/parshu/projects/frontend-wt/realtime`, local commits only, never pushed):
  - `c3f5663` feat(voice): realtime bouncer hook with pipeline fallback
  - `00f94b2` chore(voice): expose `__realtime` debug state, drop unused verdict ref
  - New: `client/src/voice/realtime.ts` (pure mode/event/reducer module),
    `realtime.test.ts` (9 tests), `client/src/hooks/useRealtimeVoice.ts`,
    `client/src/hooks/useUnifiedVoice.ts`, `client/src/api/realtime.ts`.
  - Small: `types/game.ts` (`voice_cue`), `useGameSession.ts` (`applyTopicJson`),
    `App.tsx` (4-line hook-up incl. debug Realtime badge). No NightclubScene edits.
- Our repo: `docs/frontend/REALTIME.md`, `qa/frontend/realtime/{e2e.mjs,RESULTS.md}`, this status file.

## Verified (real) vs not
Verified for real (temp backend :8811, fork dist via FRONTEND_DIR, Playwright +
fake-mic wav, `qa/frontend/realtime/RESULTS.md`):
- Run 1: without CSP connect-src extra, SDP POST refused by CSP → **automatic
  fallback to pipeline completed a full game** (granted 65/50, video submit).
- Run 2 (desktop): mint 200, SDP 201, DTLS connected, bouncer spoke first,
  `set_topic`→JSON topic 200, pitch uploaded `video/webm;codecs=vp8,opus`,
  ACCESS GRANTED 64/50 with score ring, `voice_cue` spoken, 0 console errors.
- Run 3 (mobile viewport): same, granted 61/50, 0 console errors. Screenshots looked at.
Not verified: real 3D walk-to-rope (`?lite=1` used), real microphone/speakers,
separate forced-pipeline / REALTIME_ENABLED=0 runs (fallback shown via run 1;
mode selection unit-tested).

## Latencies (client `window.__latency`, ms)
| Step | Run 2 | Run 3 | Pipeline comparison |
|---|---|---|---|
| Start→DTLS connected | 2729 | 1966 | n/a |
| Start→first bouncer audio | 3862 | 2968 | 809/862 (preloaded greeting TTS) |
| Topic spoken→`set_topic` tool | 480 | 796 | — |
| Tool→topic stored (JSON) | 16 | 12 | 2566–2922 (STT+LLM upload) |
| Tool→first reaction audio | 945 | 1613 | topic end→reply audio 4008–4763 |
| Pitch end→verdict text/audio | 8368 / 9094 | 8306 / 8461 | 7595–18893 / 9098–20712 |

Server probe baseline: first-audio p50 967 ms after `response.create`
(`qa/latency/realtime/RESULTS.md`). Realtime wins conversational turns
(~1.4–2.4 s vs ~4.0–4.8 s topic→reaction); greeting is slower than the
pipeline's preloaded TTS because of mint+ICE+DTLS.

## Requests
- Integrator/ops: deployed hosting **must** set
  `FRONTEND_CONNECT_SRC_EXTRA="https://api.openai.com wss://api.openai.com"`
  or the browser SDP POST is CSP-blocked and realtime silently falls back
  (run 1). The env already exists server-side (`server/static.js`).
- fe-blank/fork owner: `larp-realtime` branches from `33a91c8`
  (`larp-integration`); App.tsx diff is 4 lines — expect a trivial merge.
- Optional optimisation: skip pipeline greeting-TTS preload when realtime is
  selected; parallelise mint with SDP-offer creation to cut first-audio time.

## Next
Integrator merges our PR, applies fork commits `c3f5663`+`00f94b2` to the
user's fork (or the user pushes `larp-realtime`), sets the CSP env in
deployment, and does a human 3D-scene + real-mic pass.
