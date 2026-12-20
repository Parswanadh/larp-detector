# Hall of Fame — door step + wall card (hof-door)

Fork worktree: `frontend-wt/hof-door`, branch `larp-hof-door` (local only, **never pushed**).
Our-repo branch: `feat/hof-door` (this doc, `qa/hof-door/**`, `status/hof-door.md`).

All fork changes live in NEW files under `client/src/hof/**` plus a minimal
`client/src/App.tsx` hook-up (30 insertions / 10 deletions): gate fetch,
Briefing→Door insertion, Welcome chip, Verdict→WallCard, replay/abandon photo
drop, `/hall-of-fame/manage` early route.

## Gating (flag off ⇒ byte-for-byte today's flow)

`App` calls `GET /api/hof/stats` **once** at start (`hof/api.ts:fetchHofStats`).
404 / `enabled:false` / network error ⇒ `hofStats` stays null ⇒ no door step,
no wall card, no other change. `stats.photos_enabled === false` (PRD §16) ⇒
the door camera step is skipped entirely (no `getUserMedia({video})` call).
`stats.retention_days` / `stats.contact` are rendered into the wall privacy
text and manage page (never hard-coded; the copy's "180 days" is substituted).
`stats.image_moderation === true` (or `hof.image_moderation` on `/result`)
swaps consent copy to the `image_mod_on_*` keys.
`stats.persist_owner_token === false` (kiosk) ⇒ the owner token is shown once
in the manage link and **never written** to localStorage.

## Door step (after Briefing, before Preparation/Topic)

State machine (pure, `hof/state.ts`): `ask → heard → (confirm|edit|resay) →
shot → proceed`, with `SKIP_ALL → proceed` from anywhere (name becomes
"Mystery Guest"). Low confidence (<0.6) re-asks once, then forces the text
field. The name step never blocks the game: every server failure falls
through to the typed field or Skip.

- **Pipeline voice:** `POST /speak {kind:'ask_name'}` audio plays first;
  captions show the same line (scenario `script.ask_name` when present, else
  copy `door.ask_name_prompt`). The "Say my name" button stays disabled
  until the bouncer finishes (interrupt button available). Recording uses
  the existing VAD (`voice/conversation.ts:createVad`) + `recordAudioClip`,
  ≤6 s, then `POST /sessions/:id/name` (raw audio). The server's sanitised
  `name`/`flagged` is what is displayed/confirmed (`PUT /player`); flagged ⇒
  "Mystery Guest" note. Text input is always visible.
- **Realtime voice:** this fork branch (`larp-integration`) has no unified
  realtime hook yet (pipeline only). Coordination point for hof-voice /
  ui-sonnet: dispatch `window.dispatchEvent(new CustomEvent('hof:set_name',
  {detail:{name}}))` (or call `window.__hofDoorSetName(name)`);
  `DoorStep` executes it via `hof/api.ts:executeSetNameTool` →
  `PUT /player` and advances to the shot step. The realtime hook should
  return that result as the `set_name` function_call_output.
- **Camera shot:** requested at this step (`getUserMedia` video+audio, audio
  fallback). The acquired stream is handed to `App` (`avStreamRef`) so the
  pitch recorder reuses the **same** stream — no track is stopped by the
  door step (retake/skip only drop the held Blob). 3-2-1 countdown
  (`aria-live`), shutter flash suppressed under `prefers-reduced-motion`,
  capture = video frame → square center-crop (`squareCrop`) → 512×512 JPEG
  q0.85 Blob via canvas. Polaroid preview with Retake / Looks good / Skip.
  Denied/absent camera ⇒ procedural SVG avatar seeded by name, no error.
  Mandatory `door.camera_consent_line` notice is shown on the shot step.

## Wall card (after Verdict, only when `/result.hof.eligible`)

Preview (held photo or avatar, name, topic, `ScoreRing`, review line) +
consent: display tick **mandatory**; photo tick optional but requires the
18+ tick **and** a held photo (`canSubmitWall`); 18+ required only when
posting a photo (PRD §16.1). Privacy text = `wall.plain_storage_statement`
with retention from stats; `image_mod_on_*` swap when moderation is on.
Submit sequence: `POST /hof/entries` → (photo consented)
`POST /hof/entries/:id/photo` with `X-Owner-Token` → token stored in
localStorage `larp.hof.owner.<id>` **only after full success** (and only
when `persist_owner_token`). Photo-upload failure after entry creation
keeps the token in memory only and Retries just the photo. Errors
403/409/429/413/network map to playful copy (`wallErrorCopy`) with retry.
`pending` (photo) ⇒ "Photos get a quick human check first" + moderation
notice. Success: rank line, **View the city** (`/hall-of-fame?entry=<id>`),
one-time manage link `/hall-of-fame/manage#<entry_id>.<token>` (fragment —
never sent to server/logs) with Copy button, and Delete (`DELETE`).

## Manage page (`client/src/hof/ManagePage.tsx`)

Route `/hall-of-fame/manage` reads `<entry_id>.<token>` from the **fragment**,
shows contact/retention from stats, two-step delete confirm, and
**Forget this on this device** (removes `larp.hof.owner.<id>`).

## Privacy guarantees + how verified

- The photo Blob lives **only** in `hof/photoStore.ts` module memory. Never
  written to localStorage/IndexedDB/service worker; object URLs revoked on
  replace/clear; dropped on leave/replay/pagehide/error. The owner token is
  the only localStorage write, after success, kiosk-mode excepted.
- **Playwright assertion (real Chromium):** browser request log + fake-server
  counters both prove zero `/hof/entries/:id/photo` requests and zero server
  photo uploads before the consent submit, and exactly one after. See
  `qa/hof-door/run.mjs` scenario A and `/tmp/opencode/hof-door/qa/thresholds.json`.
- Same-stream recorder proof: scenario A asserts the fake server received the
  pitch (`/submit`) upload with `video/*` content-type after the door shot.
- Names are rendered as React text nodes only (never HTML injection); the
  server-sanitised name/token fields are the only ones displayed in HUD
  ("Welcome, {name}"), door, and wall.

## Verification (real vs fake)

| Check | Result |
|---|---|
| `node --experimental-strip-types --test client/src/hof/state.test.ts` | 14/14 pass (fork) |
| `vite build` (flock, `VITE_GAME_API_URL=`) | OK → `/tmp/opencode/hof-door/dist` |
| Playwright A (granted, voice name via fake ASR + photo + wall) | see thresholds.json |
| Playwright B (denied fixture, no wall) | see thresholds.json |
| Playwright C (flag off, no door) | see thresholds.json |
| Playwright D (camera denied → avatar, stubbed getUserMedia) | see thresholds.json |
| Playwright E (`photos_enabled=false` skips camera) | see thresholds.json |
| Playwright F (manage page fragment + forget) | see thresholds.json |
| Screenshots 1280/768/380 (door, shot, polaroid, wall, success, manage) | `/tmp/opencode/hof-door/qa/*.png`, each looked at |

Limitations (honest): fake mic file is tones (no offline TTS available), so
the voice-name path is proven against the fake's deterministic ASR answer,
not real speech recognition; `POST /name` confidence<0.6 re-ask is unit
tested, not driven in-browser; realtime `set_name` is wired via the
`hof:set_name` event because this branch has no realtime hook to call it
(hof-voice/ui-sonnet integration point); camera-denied is simulated by
stubbing `getUserMedia` for video (Playwright context permissions alone
still grant the fake device).
