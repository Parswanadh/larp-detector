# status/ui-sonnet.md

## Goal
Make the hosted frontend (fork branch `larp-ui`) smooth, correctly wired (questioning + persona), readable (finale contrast, brighter scene), hands-free (mic on first click, auto end-of-turn), CSP-clean — verified in a real browser.

## Done (see docs/frontend/UI-POLISH.md for evidence)
* Perf: lazy-loaded memoised 3D scene (entry JS 1.16 MB → 295 kB), ref-based mic meter (0 renders), adaptive quality, no per-frame allocs, hidden-tab pause. Software-GL 3D 7 → 13–17 fps.
* Questioning: nudges use the session's generated greeting; narration judging_lines no longer spoken; verdict caption = server review_line; Briefing shows generated greeting; 250 ms post-speech guard; end-of-turn 0.95 s / 1.8 s (`?silence_ms=`); no visible timers; skip control.
* Persona: no hardcoded "Victor"; bouncer label from scenario; defensive `safeFacts`; playful copy.
* Visual: CSP-clean index.html; sign above hero; granted-finale flood fixed + scrim; brighter lit scene + brighter lite backdrop; HUD contrast; 44 px targets; focus rings.
* Mic requested inside the Enter click; Playwright asserts a live track.
* `qa/ui/run.mjs` + `thresholds.json` (blank/console/CSP/frame/long-task/luminance/contrast/mic-live/request assertions; `--stub` mode for AI-less runs).
* Tests: 37 pass (`node --experimental-strip-types --test src/voice/*.test.ts src/lib/*.test.ts` in the fork `client/`).
* Merged `larp-integration` and `larp-realtime` (incl. live fact-check d66eb4b/10b7f56) into `larp-ui`; added "bouncer raises an eyebrow…" state for live-check interjections (UI only).

## Verified (real) vs not
Real (real OpenAI): full pipeline flow in lite mode at 1280×800 → `ALL OK` (qreal2). Stubbed AI: granted/denied at 1280/768/380, WebGL on/off.
NOT verified: realtime session end-to-end (never connected in my harness), hybrid (NOT implemented), barge-in/echo loopback test (not written), real-GPU FPS, 3D at 768/380/1920, Opera GX specifics. Details + re-run commands in docs/frontend/UI-POLISH.md §5.

## Numbers
Entry bundle 1,161,813 B → 295,110 B (+835 kB lazy). 3D software-GL fps 6.6–7.6 → 13–17; p95 150–250 ms → 67–100 ms. Lite 50–60 fps. Mean luminance 14–15 % (lite), ~10 % (3D, software GL, HUD included). Contrast verdict title 16–17:1, quote 13–16:1.

## Requests to backend agents
* `character_card.facts` must be short player-facing flavour (UI now filters instruction-looking lines defensively; backend fix still needed).
* Realtime: set `interrupt_response:false` (or a conservative semantic_vad) for the greeting/reaction turns; expose a bouncer display name in scenario/session so the HUD can show a character name instead of "THE BOUNCER".
* Realtime mint works but WebRTC session did not reach topic in my harness; someone should re-measure with a real mic/headphones.

## Files touched in files other agents/HOF will also edit
App.tsx, pages/Briefing.tsx, pages/Verdict.tsx (+ Encounter/Landing/NightclubScene) — list in docs/frontend/UI-POLISH.md §7.

## Next
Implement hybrid (pipeline greeting → realtime hand-over: hold-after-greeting option in useConversationalVoice, `skipGreeting` + mic-mute-until-handover in useRealtimeVoice, injected assistant greeting item), echo-loopback Playwright test, `?debug=1` realtime diagnostics, then flip the default back to hybrid.
