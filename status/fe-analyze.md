# status — fe-analyze agent

## Goal
Independently analyse the external frontend repo (SriramDarla/localhost, read-only at
`/home/parshu/projects/frontend-wt/analyze`) and verify it is connected properly to this
backend; deliver `docs/FRONTEND-REVIEW.md` + a runnable contract replay, ahead of the 18:00 deadline.

## Done
- Synced worktree (`git fetch` + merge `origin/main`, already up to date @742ef6b). Read-only
  analysis only; no frontend scripts run; throwaway backend on :8807 started and killed
  (supervised :8787 verified untouched afterwards); one `vite build` to /tmp only.
- Architecture map: live import graph traced from `main.tsx`/`App.tsx`; dead legacy stack
  enumerated (`server/`, `shared/`, `voice/useBouncerVoice.ts`, `multiplayer/socket.ts`,
  7 prototype pages, unused `drei`/`socket.io-client` deps).
- Contract check: per-call table vs `contracts/game-api.md` + `voice-api.md` + `openapi.yaml`
  (19 paths), `types/game.ts` diffed schema-by-schema. Verified live via
  `qa/frontend/review/replay.mjs` against the real server (topic 200 generated line,
  submit 202, 7 polls to done `{access:granted, score:75, required:50}`, all three `/speak`
  kinds 200 audio/mpeg, 409/404/415/400 probes, DELETE 204×2, `video/webm` topic 200).
- `backend/` snapshot diffed vs main: missing `server/voice/` + `voice-api.test.js` +
  `contracts/voice-api.md`, 13 server files differ (routes 178 diff-lines, scoring 146,
  claims 34…); already HAS ffmpeg `-protocol_whitelist file` (gap is voice/#36/#37, not that).
  Recommendation: delete the copy, consume deployed URL / pinned submodule mock only.
- CORS/hosting, CSP, secure-context analysis; quality pass (no innerHTML sinks, no secrets,
  audit 1 high in legacy-only zod, tsc/bundle numbers, a11y/lifecycle/mobile notes).
- Wrote `docs/FRONTEND-REVIEW.md` with P0/P1/P2 fix list incl. exact file:line diffs
  (same-origin base, score/required display, /speak hands-free voice + VAD, dead-code and
  snapshot removal, low-bitrate video option, poll-latency shave).

## Verified vs read
- Verified by running: full replay above (exit 0, 0 failures); CORS preflight via curl;
  `tsc --noEmit` plain (TS2688 request/validator, exit 2 — wiring artifact) and with explicit
  `--types` (20 errors, all dead files, 0 live); one vite build (JS 1,101.42 kB / gzip 312.26);
  `npm audit --omit=dev` (1 high zod, legacy server only); all diffs/greps cited.
- By reading: browser mic/3D/touch behaviour, contrast, lifecycle nits, CSP guidance,
  `web/play` reference implementation. Not done: fake-media browser E2E, full audit, mock diff.

## Top findings
1. PARTLY connected: pre-voice REST flow is shape-perfect and replay-verified end-to-end…
2. …but prod default API base is `http://localhost:8794` (mock); empty env does NOT give
   same-origin — remote builds break unless env is set (P0-1).
3. Entire v0.4 voice layer unused: no `greeting` read, zero `/speak` calls (silent text
   bouncer, no hands-free/VAD), `score`/`required` never shown (P0-2/P0-3).
4. Dead legacy multiplayer stack + stale `backend/` copy (pre-#36/#37) can be started by
   mistake via root README/`npm run dev`/vite proxy :3001/`start.sh` (P1-4).
5. Standalone client `tsc` fails (unbuilt `shared` + dead imports; 0 live errors);
   single 1.1 MB bundle with always-on WebGL Canvas and no error boundary (P2-7).

## Requests
- Backend owner (via integrator): add `Access-Control-Expose-Headers: Server-Timing` if
  cross-origin hosting is used; consider widening `/play` CSP font-src if rebuilt frontend
  (still on Google Fonts) is served from `static.js`.
- Frontend team: implement P0-1..P0-3 (our `web/play/` flow.js/play.js is a working
  reference for VAD + speak + score ring).
- Integrator: merge this PR; no code changes to shared paths were needed.

## Next
None for fe-analyze. Follow-up is frontend-team-owned (P0 list in FRONTEND-REVIEW §5);
suggested re-check after their fix: re-run `qa/frontend/review/replay.mjs` shape assertions
against their bundled build's API base + a fake-media browser pass (not done here).
