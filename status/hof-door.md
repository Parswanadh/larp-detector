# status/hof-door.md

## Goal
Hall of Fame door step (name by voice/text + optional camera shot, memory-only
photo) and post-verdict Wall card (consent, entry+photo submit, manage link,
delete), flag-gated by `GET /api/hof/stats`, in fork worktree
`frontend-wt/hof-door` (`client/src/hof/**` + ≤40-line App hook-up), plus our
fake HoF server + Playwright QA in `qa/hof-door/**`.

## Done
- Fork (branch `larp-hof-door`, local only): `client/src/hof/{state,api,
  photoStore,copy,Avatar,DoorStep,WallCard,ManagePage}.tsx/ts`, verbatim
  privacy copy `copy.{en,hi,te}.json` (`?lang=` pick), `hof.css`.
  App.tsx hook-up: 30 insertions / 10 deletions (stats gate, Briefing→Door,
  Welcome chip, Verdict→WallCard, manage route, replay/abandon photo drop).
- PRD §16 applied: `photos_enabled=false` skips camera; retention/contact
  from stats; `image_mod_on_*` copy swap; fragment manage link
  `/hall-of-fame/manage#<id>.<token>` + ManagePage (delete + forget-device);
  `persist_owner_token=false` ⇒ no localStorage write; display tick
  mandatory, 18+ only when posting a photo.
- Our repo: `qa/hof-door/fake-hof.mjs` (PRD §6 player endpoints over
  scripts/fake-backend, serves SPA), `qa/hof-door/run.mjs` (Playwright),
  `docs/frontend/HOF-DOOR.md`.

## Verified (real)
- Unit: `node --experimental-strip-types --test client/src/hof/state.test.ts` → 14/14.
- Build: `vite build` under flock → `/tmp/opencode/hof-door/dist` (final build ok).
- Playwright run 1 (build 429b067): B denied-no-wall PASS, C flag-off PASS,
  D camera-denied PASS, E photos_enabled=false PASS, F manage PASS;
  A reached the shot step and exposed the audio-only-stream bug (fixed in
  fork ecc8b89).
- Playwright run 2 (final build, integrator PAUSED HoF mid-verification):
  A reached ACCESS GRANTED + wall card; **privacy-before-consent PASS**
  (server photoUploads=0, browser log 0 photo requests, 0 entry POSTs
  before consent). A then failed: fake server crashed in serveSpa
  (ERR_HTTP_HEADERS_SENT on SPA fallback) during submit-success wait, so
  post-consent upload/delete/token-store assertions did NOT complete in
  run 2. B/C/E variations in run 2 were affected by the A-server crash
  cascade and a run.mjs selector race. Prior-run B–F passes stand for
  build 429b067; final-build full-suite pass is UNVERIFIED.
- Screenshots looked at: door-confirm, door-shot (avatar fallback),
  door-camera-denied, manage-page (1280). Wall 1280/768/380 + polaroid +
  success screenshots were captured in run 2 output dir but NOT yet
  inspected pass/fail per-image before the pause.

## Not verified / limits
- **PAUSED by integrator before final verification completed** (see above):
  post-consent photo upload count, recorder-video assertion, owner-token
  storage, delete-via-UI, and wall screenshots at 768/380 on the final build
  are not green-verified. Known bugs to fix on resume: (1) fake-hof serveSpa
  ERR_HTTP_HEADERS_SENT crash on SPA fallback; (2) run.mjs A verdict regex
  case (`/Granted/` vs `ACCESS GRANTED`) and B skip-photo selector race.
- Real speech→name ASR (fake mic is tones; no offline TTS on this box) and
  confidence<0.6 in-browser (unit-tested only).
- Realtime `set_name`: hook point is the `hof:set_name` CustomEvent /
  `window.__hofDoorSetName` — this fork branch has no realtime hook yet.
- Camera-denied simulated by stubbing getUserMedia(video).
- Real hof-server not yet pushed; verified against the fake implementing
  PRD §6+§16.

## Requests
- hof-voice/ui-sonnet: call `executeSetNameTool` (hof/api.ts) from the
  realtime `set_name` tool and return its result as function_call_output.
- Integrator: merge fork branch `larp-hof-door` last (App.tsx hook-up is
  small but touches replay/abandon handlers).

## Next
- Push `feat/hof-door`, open PR to main. Re-run Playwright against the real
  hof-server once it lands.
