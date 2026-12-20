# UI polish pass (`ui-sonnet`, fork branch `larp-ui`)

Fork branch `larp-ui` (local only, never pushed). Patches: `docs/frontend/ui-patches/` (`git format-patch larp-integration..larp-ui`).
Built dist: `/tmp/opencode/ui-sonnet/dist`. QA harness: `qa/ui/run.mjs` (+ `qa/ui/thresholds.json`). Screenshots: `qa/ui/shots/`.

All frame numbers are **headless Chromium + SwiftShader (software GL)** at 1280×800: only relative comparisons and CPU-side cost are meaningful, not real-GPU FPS.

## 1. "Choppy" — what the data said and what changed

| | before (`larp-integration` c75c9c3) | after |
|---|---|---|
| Entry JS (blocks first paint) | 1 chunk, 1,161,813 B | 295 kB (98 kB gz) + lazy `NightclubScene` chunk 835 kB (224 kB gz) — UI is interactive before Three.js arrives; scene shows `LiteBackdrop` while loading |
| 3D landing, software GL | 7.4 fps, frame p95 218 ms | 8.7–9.8 fps, p95 138–140 ms |
| 3D encounter-approach | 6.6 fps, p95 250 ms | 14.4–17.6 fps, p95 83–100 ms |
| 3D greeting / pitch / judging | 6.1–7.6 fps, p95 133–216 ms | 13.3–16.3 fps, p95 67–83 ms |
| lite (no WebGL) screens | 50–60 fps | 50–60 fps (unchanged, already fine) |
| mic level → React state | `setLevel` every 100 ms in `App` root → whole tree (incl. the 3D `<Canvas>` props) re-rendered 10×/s while recording | `levelRef` + rAF-driven `transform: scaleY` writes in `MicrophoneVisualizer` (≤ 20 Hz, **0 React renders**) |

Root causes found (by reading + measuring) and fixed:
1. **Re-render storm**: level meter state lived in the root hook. Moved to a ref (pipeline hook and the realtime hook).
2. **3D tree re-rendered with every App render**: `NightclubScene` wrapped in `React.memo`, `onContextLost` made stable.
3. **Software-GL / weak-GPU fill-rate cost** (shadows + 4–5 point lights at dpr 1.5): new `AdaptiveQuality` component steps down pixel ratio → 1 and disables shadows once, then to 0.7, if the rolling frame time stays > 45 ms. No effect on fast GPUs. This is what produced the ~2× in the table.
4. Per-frame allocations (`new THREE.Vector3` in `useFrame` during admit/reject/interrogate) → module-level temps.
5. Hidden tab: `frameloop="never"` while `document.hidden`.
6. `antialias` only when `devicePixelRatio < 1.5`, `powerPreference: 'high-performance'`.
7. Mic meter bars animated `height` (layout) → `transform`/`opacity` only.

Not changed / known: GSAP stagger entrances still use y/opacity (compositor-friendly). Verdict screen CLS ≈ 0.15 (stagger content appearing) — acceptable, not fixed. I did **not** add React Profiler counters; "0 renders" for the meter follows from the code (no state), not from a counter.

**Noise warning:** the final 3D run (after the exposure/lighting commits, machine shared with other agents) measured only 7–10 fps / p95 117–183 ms; the earlier run on the same code path minus lights measured 13–17 fps. Software-GL numbers swing ±40 % with host load and the extra lights; the baseline (6–7 fps) was measured under similar load. Treat the 2× as directional. 3D mean luminance (HUD included) in that run: 10–12 % (landing…judging), denied verdict 5.9 % (dark scrim by design; text contrast ≥ 13:1).

## 2. Questioning wiring — mis-wirings found and fixed

* Nudge after local `no_speech` and after a server `422 no_speech` re-asked using the **legacy `scenario.script.ask_topic/intro`** (static text, no audio from the server). Now re-asks with the **session's own generated greeting** via `speak {kind:'greeting'}` (cached TTS), caption = same text.
* Judging fillers: `script.judging_lines` are **stage directions** ("she snaps her fingers…") but were read aloud by browser TTS. Now only `script.thinking` is spoken (once); judging lines cycle as **captions only**.
* Verdict caption was `"Access granted." + review_line` (client-hardcoded prefix) while the audio is the server's `speak verdict` line → text/audio mismatch. Caption now = the server's `review_line` only.
* Briefing showed `script.intro` (static) instead of the session's generated greeting (already pre-created in parallel). Now `greeting || script.intro`.
* Turn-taking: the mic only opens after the bouncer's audio resolved (+ new **250 ms post-speech guard** so the tail of the bouncer's voice is not recorded). Topic turn ends after **0.95 s** of silence (min 0.6 s speech); pitch turn after **1.8 s** silence once ≥ 4 s spoken; silent 120 s cap; `?silence_ms=` tunes the end-of-turn silence. No visible timers anywhere (countdown, "Suggested 30–90 s / hard limit", "about 2–3 minutes" removed).
* "Skip ahead" control while the bouncer talks (stops audio, advances the turn).
* There is **no client barge-in** in the pipeline path (mic is gated), so pipeline mode cannot self-interrupt.
* Phase machine tests: `client/src/voice/flow.sequence.test.ts` (happy path, mic-only-after-speech, no_speech retry, error/cancel, verdict while submitting/judging, filler rules, turn presets, VAD end/resume). `node --experimental-strip-types --test src/voice/*.test.ts src/lib/*.test.ts` → 37 pass.

## 3. Persona wiring

* Hardcoded "VICTOR" removed from UI chrome and error copy; speaker label = `THE BOUNCER · <scenario.name>` (the backend has no bouncer-name field; Briefing shows `character_card` as before).
* Briefing renders `character_card.facts` through `lib/facts.ts` `safeFacts` (max 4, ≤ 90 chars, drops `VOICE:`/`RULE:`/`CALLBACK`/`NEVER`/… instruction-looking lines; unit tested) — defensive against leaked persona rules.
* All bouncer lines shown/spoken come from the session (greeting, topic reply, verdict). Fallback chain unchanged: server audio → browser `speechSynthesis` → captions.
* UI copy made playful (state labels, buttons, errors): e.g. "The bouncer's talking", "Your turn — what's your topic?", "No buttons — just talk".

## 4. Visual / CSP / finale

* **CSP**: all inline `style=""` in `index.html` moved to classes. Zero `securitypolicyviolation` events and zero console errors in every automated run (React/GSAP/R3F use CSSOM, which `style-src` allows).
* Neon 3D sign lifted above the landing hero (no overlap at 1280/768/380).
* **Granted finale flood** (user screenshot, Opera GX): `ClubDoors` emissive plane (2.4) + point light (18) with the camera drifting *into* the doorway turned the viewport pale yellow. Door light 18→8, emissive 2.4→1.15 with deeper colour, camera stops at z=1.6, plus a dark `verdict-scrim` and opaque cards. Pixel contrast assertion in `qa/ui/run.mjs`: verdict title ≈ 16–17:1, quote ≈ 13.5–15.8:1 (≥ 4.5 required).
* **Dark scene** (user feedback): ambient 0.28→0.95, hemisphere 0.5→1.15, warm key light on the bouncer + teal rim (+2 point lights, no shadow maps), lighter fog/background, lighter materials, brighter carpet (emissive), `toneMappingExposure` 1.6, brighter lite backdrop with coloured glows. Mean luminance (lite, real run): 14–15 % on landing/briefing/encounter/pitch/judging (was < 3 % in 3D per user screenshot); see § numbers for the 3D run.
* Focus rings, 44 px touch targets on Leave/Skip/finale buttons, `prefers-reduced-motion` (pre-existing) kept. Mic is requested **inside the Enter-the-club click** (+ AudioContext unlock); Playwright asserts a live audio track right after that click.
* WebGL OFF (`--disable-gpu --disable-3d-apis`): auto lite fallback verified end to end (stubbed AI) — no errors, no CSP violations.

## 5. Verification status (be precise)

Verified for real (real OpenAI key, backend `server/index.js` from this worktree on :8814, Chromium + fake mic/camera):
* **Pipeline voice, lite, 1280×800, full flow**: greeting `speak` request → audio-only topic upload → reaction `speak` → pitch uploaded as `video/webm;codecs=vp8,opus` (video track) → result polling → verdict `speak` → `DELETE` on leave; 0 console errors, 0 CSP violations; mic live right after Enter click; luminance ≥ 8 % on all screens. `node qa/ui/run.mjs http://localhost:8814 <out> <wav> --lite --sizes=1280x800` → `ALL OK`.
* Stubbed-AI (route.fulfill) visual runs for granted/denied at 1280/768/380, WebGL on/off.

**NOT done / NOT verified** (be skeptical of anything claiming otherwise):
* **Hybrid voice (instant pipeline greeting → realtime hand-over)** — NOT implemented. Realtime is opt-in `?voice=realtime`; **default is now pipeline** (reason below). The merged `larp-realtime` code (incl. live fact-check) is in the branch and its unit tests pass, but I did **not** get a working realtime session in my harness: with the key restored, `POST /realtime` mint succeeds, then the WebRTC session never reached "pitch" with the Chromium fake mic within 90 s (stuck "Starting…"; the 12 s connect watchdog I added only covers a non-connecting peer). Root cause not found (could be harness: fake looping audio vs. greeting timing; could be real). So: **no measured realtime/hybrid latencies from me**; fe-realtime's own numbers (connect→first audio ≈ 3.0–3.9 s; topic→reaction ≈ 0.9–1.6 s vs pipeline ≈ 4–4.8 s) are theirs, not re-measured.
* "Voice cut in the middle": in pipeline mode there is no barge-in and the mic is gated, so self-interruption is not possible there; the suspected cause is realtime server VAD hearing the bouncer through speakers (no AEC reference). Not reproduced, not fixed; the loopback/echo Playwright test and `interrupt_response` tuning were **not** done.
* Barge-in debug counters, `?debug=1` mode/ICE diagnostics overlay for realtime: not done.
* Real-GPU FPS (Opera GX): not measured. Luminance of the **3D** scene on 1920×1080 not measured (see status for the 1280 3D run).
* 3D walk-through at 768/380 and 1920×1080: not run.

Why default = pipeline: it is the only path I could verify end to end; it starts talking in ≈ 10 ms (pooled greeting + TTS cache), the mic is gated while the bouncer talks (no echo cut-offs) and it has no hang mode. Switch back by changing the one line in `useUnifiedVoice.ts` (`overrideRef` initial value) once hybrid exists.

## 6. How to run

```
# build from a copy outside $HOME (tsc quirk): see ops/frontend.sh build --src … --out …
node qa/ui/run.mjs <baseUrl> <outDir> <wav> [--lite|--nogl|--walk] [--sizes=1280x800,768x1024,380x800] \
     [--query=voice=pipeline] [--stub=granted|denied --stub-audio=<mp3>] [--thresholds=<json>]
```
wav = spoken topic, 3 s silence, spoken pitch (ffmpeg concat of `/tmp/opencode/e2e-cache/*.mp3`). Exit ≠ 0 on blank screen, console error, CSP violation, frame-time / long-task / luminance / contrast breach, missing mic-live, missing topic/pitch/speak/DELETE requests.
`--stub` is for when the AI key is unavailable; without it everything hits the real backend.

## 7. Files touched in shared areas (for the Hall-of-Fame merge)
`App.tsx` (lazy scene, voice hook wiring, Enter-click mic, reacting label), `pages/Briefing.tsx` (greeting + safeFacts), `pages/Verdict.tsx` (scrim, contrast, 44 px), `pages/Encounter.tsx` (labels, skip, timers removed, HUD contrast), `pages/Landing.tsx` (copy), `game/scenes/NightclubScene.tsx` (memo, lighting, glow, adaptive quality, sign), `hooks/useConversationalVoice.ts`, `hooks/useRealtimeVoice.ts` (ref level, skipSpeech), `hooks/useUnifiedVoice.ts` (default pipeline, watchdog), `components/MicrophoneVisualizer.tsx`, `components/LiteBackdrop.tsx`, `voice/conversation.ts`, `lib/facts.ts`, `styles/index.css`, `index.html`, `api/client.ts`.
