# PRD — Hall of Fame ("Larp City")

Status: **v1.0 draft — approved to build** · Owner: integrator · Feature flag: `HOF_ENABLED` (default `0`)
Parent product: [`PRD.md`](../PRD.md) ("Bluff Your Way In") · Related: [`contracts/voice-api.md`](../contracts/voice-api.md), [`contracts/realtime-api.md`](../contracts/realtime-api.md), [`docs/FRONTEND-REVIEW.md`](./FRONTEND-REVIEW.md)
Machine-readable contract (written by the build): `contracts/hall-of-fame.md` + additions to `contracts/openapi.yaml`.

## 0. TL;DR
When a player walks up to the door the bouncer asks **their name**, and — if the camera is on — takes a **door-camera shot**. If they then **get in with a high score**, they can choose to be put on the **Hall of Fame**: a **full-size, explorable night-city** where the best larpers hang as giant neon billboards, posters and wall art, ranked by score. Their photo stays **in their browser** until they qualify *and* explicitly agree to post it. Everything is additive and behind a flag so the live game keeps running untouched.

## 1. Problem and goals
The game ends at ACCESS GRANTED/DENIED — nothing persists, nothing to brag about, no reason to come back. A public wall of the best larpers adds identity, replay value and virality for events.

Goals
- G1. Ask the player's name at the door (voice or text) and use it in the bouncer's banter.
- G2. Capture a door-camera still (only with camera on + consent) and keep it client-side until the player earns a place.
- G3. Let qualifying players (granted + score ≥ HoF threshold) opt in to the Wall; rank by judged score.
- G4. A **city-themed, full-viewport Hall of Fame** that feels like a place (district per rank tier, traffic, rain, neon), not a table — with an accessible list fallback.
- G5. Admin moderation, takedown, retention, abuse controls from day one.
- G6. **Zero regression** to the running game; feature is flag-gated and additive.

Non-goals (v1): accounts/login, social features (comments, likes), share-card images (v1.1), live SSE updates (v1.1, polling in v1), face recognition/detection, using photos in judging, any model ever seeing a photo unless the organiser turns on image moderation (§9), multi-venue boards, payments.

## 2. Users and stories
- **Player (walk-up)**: "The bouncer asked my name and used it. I got in with 82. I clicked *Put me on the wall* and found my face on a billboard in the city."
- **Spectator**: opens `/hall-of-fame` on a big screen, flies through the city, taps a billboard to read the review line.
- **Organiser/admin**: reviews pending photos/names, removes entries, sets the entry threshold, exports/purges data.
- **Privacy-conscious player**: can skip the photo, use an avatar, use an alias, and delete their entry any time without an account.

## 3. End-to-end flow
```
Landing → Briefing → [NEW] Door check: name (+ optional shot) → Topic → Pitch (video clip as today) → Judging → Verdict
                                                                                                         │ if granted && score ≥ hof.min_score
                                                                                                         ▼
                                                                         [NEW] "Make the Wall" card: preview + consent → POST entry (+photo)
                                                                                                         ▼
                                                                         [NEW] "You're #N on Larp City" → fly-to your billboard
```
Door check (new step, 1 screen, ≤ 8 s p50):
1. Bouncer asks for the name (generated line, `speak kind:"ask_name"`; realtime: model calls `set_name`). Text field is always visible (accessibility, noisy venues).
2. Voice path: short utterance ≤ 6 s → `POST /sessions/:id/name` (raw audio, STT) → `{heard, name, confidence}` → **confirm chip** ("Priya?" ✓ / edit). Never auto-trust ASR for names.
3. Camera prompt (same permission the pitch recording already needs). "Smile for the door camera" → 3-2-1 → flash → polaroid preview → **Retake / Looks good / Skip**. Skip or no camera → avatar (procedural, seeded by name).
4. Photo is held **in memory only** (Blob). Nothing is uploaded at this step. Leaving/refreshing discards it.
Name is sent to the server as the session's `player.name` (sanitised) and used in persona lines as an **untrusted token** (never concatenated into model instructions unescaped).

Wall step (after verdict, only if eligible): preview of the billboard (photo or avatar, name, topic, score ring, review line), three consent checkboxes (§9), buttons **Put me on the wall / Not now**. Result: entry id, rank, `owner_token` kept in `localStorage` (key `larp.hof.owner.<id>`) and shown once as a **manage/delete link**.

## 4. Eligibility and ranking
- Eligible = session `done`, `access:"granted"`, `decision_reason:"score"`, `score ≥ hof.min_score` (admin setting, default `max(required+15, 65)`), not injection, not no-speech, session younger than 15 min. Server decides; `GET /result` adds `hof:{eligible, min_score, claim}` only when `HOF_ENABLED=1`.
- Rank = `score DESC, created_at ASC` (dense rank). Boards: `alltime` (cap 500), `week` (rolling 7 d), `today` (rolling 24 h, local timezone of the server). Per board `total`, `updated_at`.
- Duplicates: one entry per session (unique `claim`); soft cap per device/IP (default 5/day, env). Same display name may repeat.
- Seed/demo entries are flagged `is_seed`, visibly ribboned **DEMO**, excluded from stats, one-click purge in admin.

## 5. Hall of Fame experience (the "city")
Full-viewport night city, same visual identity as the nightclub (neon, rain, reflections). Route `/hall-of-fame` (alias `/hall`), lazy-loaded chunk.
Districts by rank:
| District | Ranks | Presentation |
|---|---|---|
| **Skyline Tower** | 1–3 | Three huge LED tower billboards with spotlights/crowns, name + score in neon; blimp ad cycles the current #1 |
| **Downtown Avenue** | 4–25 | Building facades with stacked billboards, animated neon frames, steam/vents |
| **Midtown Streets** | 26–100 | Wheat-paste posters on walls, bus-stop panels, taxi roof ads |
| **The Alley** | newest 20 (any rank) | Graffiti wall + "Fresh off the rope" board, pulses when a new entry lands (poll 30 s) |
| **Outer Blocks** | 101–500 | Distant skyline windows lit as tiny frames; tap opens card (list view always complete) |
Interaction: scroll/drag/WASD/touch-swipe fly-through along the avenue; tap/click a billboard → **detail card** (large photo/avatar, name, topic, score ring vs required, review line, scenario character, date, rank, "Beat this score" → starts a game pre-seeded with that topic); board switcher (All-time/Week/Today); search by name; **Find me** (fly to the player's own entry after posting); **List view** toggle (accessible table, full keyboard/screen-reader support). Ambient: traffic, rain, neon flicker, subway rumble (muted by default; user gesture to unmute).
Technical bars: Three.js/R3F with instancing; one **photo texture atlas** (128² thumbs, load only the ~64 visible; 512² on detail); frameloop paused when hidden; `dpr [1,1.5]`; automatic **lite mode** (CSS/canvas 2D parallax skyline + card grid) when WebGL is missing/blocked/slow (reuse the existing WebGL probe + `?lite=1`); `prefers-reduced-motion` ⇒ static camera stops; median ≥ 50 fps on a mid laptop iGPU, ≥ 30 fps mid phone; route JS ≤ 350 KB gz beyond shared Three chunk; first board JSON ≤ 150 KB for top 100 (photos lazy). Empty state: "The city is quiet — be the first" with seeded skyline. Error state: friendly + retry.

## 6. API contract v1 (build exactly this; flag-gated by `HOF_ENABLED`; all JSON, same error envelope/conventions as the game API)
Player-facing
- `PUT /api/sessions/:id/player` `{name: string 1..24}` → 200 `{name, spoken_name, flagged: boolean}`; sanitised (NFKC, strip control/bidi/zero-width/markup/URLs/digits-runs ≥ 6, collapse spaces, title-case only if all-caps/all-lower), blocklist check ⇒ `flagged:true` and `name` becomes `"Mystery Guest"`. `spoken_name` = TTS-safe version.
- `POST /api/sessions/:id/name` raw audio (≤ 8 s, ≤ 1 MB) → 200 `{heard:string, name:string, confidence:0..1}`; rate-limited like `/topic`; ASR via the project AI client; offline fakes in tests. Not required for realtime (tool `set_name`).
- `GET /api/sessions/:id/result` (done) additive: `hof?:{eligible:boolean, min_score:int, claim?:string}` only when enabled.
- `POST /api/hof/entries` `{session_id, claim, display_name?, consent:{display:true, photo:boolean, age18:boolean}}` → 201 `{entry_id, status:"pending"|"approved", rank_estimate, owner_token, photo_upload:boolean}`; `owner_token` returned **once**, stored hashed server-side. 409 if already claimed, 403 not eligible, 400 consent missing.
- `POST /api/hof/entries/:id/photo` header `X-Owner-Token`, raw `image/jpeg|png|webp` ≤ 400 KB, only if `consent.photo && age18` → 200 `{status:"pending"|"approved", photo_url}`; re-encoded server-side (§9).
- `DELETE /api/hof/entries/:id` header `X-Owner-Token` → 204 (removes entry + photo file immediately).
- `GET /api/hof?board=alltime|week|today&limit≤100&cursor=` → `{board, entries:[{id, rank, display_name, topic, score, required, review_line, photo_url|null, avatar_seed, scenario:{id,name}, is_seed, created_at}], total, updated_at, next_cursor|null}` — approved only; `Cache-Control: public, max-age=10`; ETag.
- `GET /api/hof/:id` (approved) · `GET /api/hof/photos/:id.jpg` (approved only; `nosniff`, `max-age=3600, immutable` via content hash) · `GET /api/hof/stats` → `{total, today, top_score, enabled}`.
Admin (Bearer admin token, same gates/limits as other admin routes)
- `GET /api/admin/hof?status=pending|approved|rejected|removed&limit&cursor` (includes photo thumb URLs, masked ids) · `POST /api/admin/hof/:id/{approve|reject|remove}` `{reason?}` · `GET|PUT /api/admin/hof/settings` `{enabled, min_score, board_size, photo_review:"admin"|"auto", auto_approve_text:boolean, retention_days, per_ip_daily_cap, name_blocklist:string[]}` · `POST /api/admin/hof/seed` `{count}` (demo entries, synthetic avatars) · `DELETE /api/admin/hof/seed` · `GET /api/admin/hof/export` (CSV, no photos).
Realtime/voice additive: speak kind `ask_name`; realtime function tool `set_name({name})` executed client-side via `PUT /player`; persona may greet by name using `spoken_name` only.
Data model (own tables, created with `CREATE TABLE IF NOT EXISTS`; **no changes to existing tables**): `hof_entries(id, claim_hash, display_name, topic, score, required, review_line, scenario_id, scenario_name, photo_path, photo_sha256, status, is_seed, owner_token_hash, consent_json, ip_hash, created_at, approved_at, removed_at, remove_reason)`, `hof_settings(key, value)`, `hof_audit(id, at, actor, action, entry_id, reason)`. Entries are **independent of the session lifetime** (session deletion/sweeper never deletes entries; entry stores only what is shown).

## 7. Admin experience
New "Hall of Fame" tab: pending queue (photo thumbnail, name, topic, score, review line; approve/reject/remove with reason; keyboard shortcuts A/R), approved grid, removed log, settings form, demo-seed buttons, export. Stored-XSS-safe (text only). Counters in the existing health/latency tab (queue depth, pending age).

## 8. Persona and voice
- New generated line kinds: `ask_name` (playful, ≤ 15 words), `name_react` (one-liner using `spoken_name`, e.g. mock-reverent), `wall_offer` (optional verdict add-on). Template fallbacks per scenario (bands) exactly like the existing lines; `antiRobotLint` gate; name inserted **after** generation by template slot or passed as quoted untrusted data.
- Realtime instructions: ask name right after greeting, call `set_name`, then continue to topic; never repeat the name more than once per turn; never spell back unless asked.
- Name ASR confirm chip is mandatory; low confidence (< 0.6) re-asks once then falls back to text input.

## 9. Privacy, consent, safety (organiser is controller; this is a design, not legal advice)
- **Data minimisation**: stored = display name (or alias), topic phrase, score, review line, scenario, optional 512² JPEG, hashed IP, timestamps. **Not stored**: video, audio, transcripts, raw photo, EXIF, device ids. Session data keeps today's deletion rules.
- **Photo lives in the browser until the player qualifies and ticks the boxes.** Consent copy (draft, i18n-able): ☐ "Show my name and score on the public Hall of Fame" (required) · ☐ "Also show my photo" (optional) · ☐ "I'm 18 or older" (required for photo). Plain statement: "Your photo is stored on this venue's server and shown publicly until you delete it. It is not used to identify you and is not sent to any AI service." You can delete it any time with your manage link.
- **No AI sees photos by default.** Optional `HOF_IMAGE_MODERATION=1` (off) would send the image to the OpenAI moderation endpoint; if enabled the consent copy MUST say so (flag also swaps the copy). Default = **human review**: `photo_review=admin` (photos stay `pending` until approved; text-only entries auto-approve after blocklist, `auto_approve_text=1`).
- **Server-side image handling** (no trust in client): magic-byte sniff, size ≤ 400 KB, `ffprobe` dimension/frame-count guard (≤ 4096², 1 frame) **before** decode (decompression-bomb guard), ffmpeg with the protocol whitelist as for video, re-encode to 512×512 JPEG q80, `-map_metadata -1` (EXIF/GPS stripped), content-hash filename, stored under `data/hof/photos/` (git-ignored, not served as a directory), served only via the API route for approved entries, `nosniff`, no directory listing, no path built from user input.
- **Names/topics are untrusted everywhere**: escaped in React/admin, length-capped, sanitised before TTS/persona/prompts, blocklist (admin-editable, multilingual seed list), impersonation words ("admin", "moderator", brand/celebrity names flagged to review rather than blocked).
- **Abuse**: per-IP/hour entry cap (default 5), per-entry photo uploads ≤ 3, global ceilings (the existing limiter patterns), claim token is single-use and tied to a done+granted session, admin throttle and logs never contain names/photos/tokens.
- **Retention/takedown**: `retention_days` (default 180) auto-purge job (entries + photos); owner delete with token; admin remove; `docs/HOF-PRIVACY.md` provides notice text, takedown procedure and an organiser checklist (DPDP/GDPR notes, minors: photos only with 18+ self-declaration — a known limitation).
- Demo/seed assets are **synthetic procedural avatars only** — no photos of real people anywhere in the repo.

## 10. Non-functional requirements
- Flag off ⇒ routes 404, `/result` shape unchanged, no tables touched. Flag on ⇒ existing endpoints keep p50/p90 within ±5 % (checked by `ops/latency-check.mjs`).
- `GET /api/hof` p50 ≤ 50 ms (indexed, in-memory 5 s cache), photo GET ≤ 30 ms. Entry create ≤ 150 ms; photo upload+re-encode ≤ 800 ms.
- Accessibility: list view, focus order, aria labels, contrast AA, reduced motion, touch targets ≥ 44 px, captions for any audio.
- Security: CSP unchanged (images from same origin only; no inline styles — the SPA CSP forbids them), all new routes covered by the rate limiter and Origin check, PoC suite (`qa/security-hof/`).
- Observability: metrics steps `hof_list`, `hof_entry`, `hof_photo` in `/api/admin/latency`; no PII in logs.
- Tests: offline-first (fake AI); Playwright visual QA with screenshots at 1280/768/380, WebGL on/off; contract tests in `contracts/openapi.test.mjs`.

## 11. Success metrics
≥ 40 % of eligible players open the Wall card; ≥ 60 % of those post; photo capture success ≥ 90 % when camera is on; name-confirm step ≤ 8 s p50; HoF page median ≥ 50 fps (desktop iGPU); moderation queue p50 age ≤ 10 min during events; 0 PII in logs; 0 critical/high security findings.

## 12. Rollout
1. Merge behind `HOF_ENABLED=0`. 2. Staging on a temp port with seed data; visual + security QA. 3. Enable on the live server (`HOF_ENABLED=1`, `photo_review=admin`), seed 12 demo entries, verify through the public domain with `ops/live-verify.sh` + `qa/report/build.mjs`. 4. Rollback = flag off (data retained, routes 404).
Non-regression guard: no restart of the live server until the full suite (≥ current pass count, 0 fail) and the e2e report are green.

## 13. Work packages (swarm; one owner per path; contract = this PRD §6)
| WP | Agent | Owns | Depends |
|---|---|---|---|
| A | `hof-server` | `server/hof/**` (routes, db, ranking, settings, retention job, name sanitiser), mount in `server/index.js`, `contracts/hall-of-fame.md`, additive `contracts/openapi.yaml` | — |
| B | `hof-media` | `server/hof/photo.js` + tests (image intake/re-encode/guards), `qa/hof/media/**` | A's interface (§6) via fakes |
| C | `hof-admin` | `admin/**` HoF tab, `qa/admin/**` additions | A contract (fake server) |
| D | `hof-city` | fork worktree `frontend-wt/hof-city` (`client/src/pages/HallOfFame/**`, `client/src/city/**`): the 3D city + lite fallback + list view | A contract (fake server) |
| E | `hof-door` | fork worktree `frontend-wt/hof-door` (`client/src/hof/**`): name step, camera shot, Wall card, consent, minimal hook-ups | A contract |
| F | `hof-qa` | `qa/hof/**`, `scripts/hof-seed.mjs` (procedural avatars), e2e + visual runner, thresholds | A–E |
| G | `hof-privacy` | `docs/HOF-PRIVACY.md`, consent copy JSON (`docs/hof/copy.en.json`), organiser checklist | — |
| H (phase 2) | `hof-voice` | persona/realtime/lines additions (`ask_name`, `name_react`, `set_name` tool), name STT route glue | A, after `sec-fix` merges |
| I (phase 2) | `hof-sec` | `qa/security-hof/**`, `docs/SECURITY-HOF.md` PoCs on upload/names/claims | A, B |
| J (phase 2) | `hof-integrate` | merges fork branches into `larp-ui`, rebuilds dist, e2e on the domain | all |

## 14. Acceptance criteria
1. Name step works by voice (with confirm chip) and by typing; name appears in a bouncer line; unsafe names become "Mystery Guest" + flagged.
2. With camera on, a shot can be taken/retaken/skipped; **no network request carries the photo before the Wall consent** (Playwright asserts via request log).
3. Eligible granted player can post; entry visible in the city after approval (text-only entries auto-approve); non-eligible/denied/injection/no-speech cannot create entries (403) — tested.
4. Photo pipeline strips EXIF/GPS, rejects non-images, polyglots, oversize, decompression bombs; output is 512² JPEG; served only for approved entries.
5. City page renders (WebGL on and off), 1280/768/380, ≥ 50 fps median desktop in the QA profile, list view complete and keyboard-navigable, detail card + "Beat this score" works, "Find me" flies to the new entry.
6. Admin can approve/reject/remove, change threshold, seed/purge demo data; owner can delete with the manage link; retention purge works.
7. Flag off ⇒ everything 404/unchanged; `npm test` ≥ current pass count, 0 fail; OpenAPI conformance green; PoC suite 0 findings ≥ Medium.
8. No secret/PII in logs; no real-person photos in repo; screenshots read and attached to the report.

## 15. Risks and open questions
- Organiser must pick retention + moderation mode (default human review) and confirm the minors policy before public launch.
- Browser camera permission may be denied or late (venue kiosks); avatar fallback keeps the feature usable.
- 3D city on weak phones: lite mode is the safety net; QA on real devices still needed (agents cannot test real GPUs/phones).
- Voice name recognition for non-English names is error-prone → confirm chip + text field; never block the game on it.
- Frontend merge risk: the fork (`larp-ui`) is changing concurrently — new work stays in new files with minimal hook-ups, merged last.
- OpenAI key spend limit currently blocks all real-AI checks; this feature is designed to be verifiable offline (fakes) and re-verified live after the limit is raised.

## 16. v1.1 decisions (integrator, 2026-12-20 18:40 — resolves `status/hof-privacy.md` Requests; supersedes §6/§9 where they differ)
1. **Consent rules (server-enforced, 400 `validation_failed` per field):** `consent.display` MUST be `true` to post; `consent.age18` MUST be `true` iff a photo will be uploaded; photo upload without `consent.photo && age18` ⇒ 403. A photo captured at the door before the 18+ question is acceptable **only because it is memory-only until consent** (Playwright asserts no upload). Door-stage notice (copy key `door.camera_consent_line`) is mandatory UI.
2. **Retention:** approved entries `retention_days` (default 180, admin setting); `pending` 14 days, `rejected` 7 days, then purged with their files; `hof_audit` keeps `{at, actor, action, entry_id, reason}` 365 days with NO names/photos; purge runs at startup + hourly (testable function). `GET /api/hof/stats` additionally returns `retention_days`, `image_moderation:boolean`, `photos_enabled:boolean`, `contact:string|null` so the UI renders the real numbers/flags (never hard-coded in copy).
3. **Minors / youth events:** v1 = 18+ self-declaration for photos (documented limitation) + admin setting `photos_enabled` (default true; false ⇒ photo endpoints 403 and the door camera step is skipped) for youth/school events; text-only entries allowed (alias encouraged in copy). Organiser/counsel decide before launch (runbook checklist).
4. **Owner token:** `localStorage` key `larp.hof.owner.<entry_id>`; manage link uses the URL **fragment** `/hall-of-fame/manage#<entry_id>.<token>` (never sent to the server/logs/referrer); UI offers **"Forget this on this device"**; setting `persist_owner_token` (default true; kiosk deployments set false ⇒ token shown once with a copy button, not stored). Photos: `Cache-Control: public, max-age=300` (content-hash path, NOT `immutable`); delete/remove ⇒ file deleted at once; copy says "gone from the city immediately; cached copies can linger up to 5 minutes".
5. **Hashing:** `claim_hash = HMAC-SHA256(server_secret, session_id)`; `ip_hash = HMAC-SHA256(daily_key, ip)` where `daily_key = HMAC(server_secret, utc_date)` and `ip_hash` is NULLed after 30 days (caps are per-day, so daily rotation is fine); `owner_token_hash = sha256(32 random bytes token)` (high entropy, no salt needed) compared constant-time; `server_secret` generated at first run into `data/hof/secret` (0600), never logged/committed.
6. **Image-moderation flag exposure:** `GET /api/hof/stats.image_moderation` and `GET /result` `hof.image_moderation`; the client swaps to the `image_mod_on_*` copy keys when true. Default false (no photo ever leaves our server).
7. **Reporting:** v1 is contact-only (`settings.contact`, shown in the city detail card footer and manage page); a `POST /api/hof/entries/:id/report` endpoint (rate-limited, adds to the admin queue with a flag) is v1.1 — NOT built now.
Admin settings (§6) therefore also include `photos_enabled`, `persist_owner_token`, `contact`.
