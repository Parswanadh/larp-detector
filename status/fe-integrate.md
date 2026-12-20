# fe-integrate — status

## Goal
Port the conversational hands-free voice flow (contracts/voice-api.md, reference web/play/**)
into the user's React frontend fork (`larp-integration`), verify end-to-end against a temp
backend, and upstream as patches + docs in our repo (fork push URL disabled — never pushed).

## Done
- Fork commits (local `larp-integration` only, `client/**` only):
  1. `489d534` feat(api): same-origin base, greeting/score types, speak(), Server-Timing, 500/700ms polling
  2. `164aa38` feat(voice): pure VAD/flow/poll module with tests, low-bitrate video clip recorder, AV acquire
  3. `88642be` feat(voice): hands-free conversational hook, parallel session pre-create
  4. `33a91c8` feat(ui): score ring, conv state label, camera preview+privacy note, tap-to-talk fallback, ?lite/?debug, reduced-motion
- `voice/useBouncerVoice.ts` verified dead code (no imports), left untouched.
- Our worktree: `docs/frontend/INTEGRATION.md`, `docs/frontend/patches/0001-0004*.patch` (git format-patch of the 4 fork commits), this status file.

## Verified (real) vs not
- Unit: `node --experimental-strip-types --test src/voice/conversation.test.ts` — 10/10 pass.
- tsc: clean for all touched files. Pre-existing (untouched files): 23 errors in legacy multiplayer
  pages + dead useBouncerVoice (missing `@the-tavern/shared` link); default run also hits broken
  `@types/request` stub in this clone's node_modules.
- Build: `vite build` OK — JS 1,124.69 kB / gzip 319.32 kB, CSS 28.53 kB.
- E2E (Playwright, fake mic wav topic+3s silence+expert, temp backend :8806, `?lite=1&fast=1&debug=1`):
  PASS twice — greeting spoken/captioned, topic `audio/webm;codecs=opus`, pitch `video/webm;codecs=vp8,opus`,
  ACCESS GRANTED + score ring, zero console/page errors. Screenshots:
  /tmp/opencode/fe-integrate/shot-encounter.png, shot-verdict-desktop.png, shot-verdict-mobile.png (inspected).
- NOT verified: full 3D walk-to-rope automation (lite mode used); upload byte counts (asserted by
  content-type + server acceptance); server-side latency budgets (see below).

## Latency numbers (client-measured, window.__latency)
- Start → first bouncer audio: 809 ms / 862 ms (target ≤2.0 s p50 ✓)
- Topic clip end → reply audio start: 4763 ms / 4008 ms (target ≤2.5 s p50 ✗ — server extraction dominated)
- LARP end → verdict text: 7595 ms / 18893 ms (target ≤7 s p50 ✗/variance — judging model time)
- LARP end → verdict audio: 9098 ms / 20712 ms

## Requests
- fe-host/integrator: once FRONTEND_DIR hosting lands, rebuild fork with `VITE_GAME_API_URL=` (empty) for same-origin.
- Frontend team: fix `@the-tavern/shared` workspace link (23 pre-existing tsc errors in legacy pages) or remove those pages; consider code-splitting Three.js (1.1 MB chunk).
- User: push `larp-integration` themselves or `git am docs/frontend/patches/*.patch` (fork push URL disabled by design).

## Next
- Human pass over the full 3D scene flow (walk to rope → hands-free conversation).
- Server-side: topic fast-path + judging latency (client waits already removed).
