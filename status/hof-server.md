# hof-server status

## Goal
Implement Hall of Fame server per docs/PRD-HALL-OF-FAME.md §6, as superseded by §16 v1.1 decisions: own tables, name sanitiser, eligibility+claim, ranking/boards, player/admin routes, photo intake via hof-media interface, §16 consent/retention/hashing/settings, seed, CSV export, metrics, contracts + tests.

## Done
- `server/hof/{db,name,eligibility,ranking,retention,routes,player}.js`: own tables (IF NOT EXISTS, no existing-table changes), settings incl. §16 fields, audit, `hof_player`; name sanitiser (NFKC/URLs/markup/control+bidi/zw/digit-runs/confusable-fold blocklist, impersonation flag, ≤24, spoken_name); eligibility (granted+score-decision+min_score default max(required+15,65)+age≤15m) and HMAC claim (secret file `data/hof/secret` 0600 or env, never logged); dense-rank boards alltime(cap)/week/today with cursor + ETag + 5s cache; all §6 player/admin endpoints behind `HOF_ENABLED` (env OR setting; off ⇒ 404s, no tables touched); rate limits (list 120/min, entry 5/h, photo ≤3/entry, daily cap with daily-rotated HMAC ip_hash); owner token sha256 + constant-time compare, returned once; §16 consent (display true, age18 iff photo ⇒ 400/field; photo without consent ⇒ 403; `photos_enabled=false` ⇒ photo endpoints 403); photo files by content hash only (dir 0700), approved-only serving `Cache-Control: public, max-age=300`, deleted on remove/purge/owner-delete; retention (approved/removed retention_days, pending 14d, rejected 7d, audit 365d, ip_hash NULLed 30d; startup+hourly unref, testable); seed/purge; CSV-injection-safe export; stats extended (`retention_days,image_moderation,photos_enabled,contact`); no reporting endpoint (§16.7).
- Game hooks (≤~35 lines diff in routes.js): `PUT /player`, `POST /name` (delegated to hof/player.js), `/result` additive `hof{eligible,min_score,image_moderation,claim?}`, speak `ask_name`/`name_react` via dynamic `name-lines.js` import + fallback, `hof_player` deleted with session.
- Mount in `server/index.js`; metrics steps `hof_list/hof_entry/hof_photo`; fakes (`createFakePhotoProcessor`, ask_name schemas) + HoF behaviours in `scripts/fake-backend.mjs`.
- `contracts/hall-of-fame.md` (authoritative), additive `contracts/openapi.yaml` paths/schemas (+ ADMIN_PATHS in openapi.test), `docs/HOF-SERVER.md` with verified :8830 boot command.

## In progress
Nothing outstanding on hof-server paths; awaiting integrator review/merge and hof-media/hof-voice landings.

## Decisions (and why)
- `claim_hash = HMAC(secret, session_id)`: one entry per session even if `/result` re-mints; session id never stored on entries (§16.5).
- Dense rank via global `1+COUNT(DISTINCT score greater)` subquery (page-local window rank was a bug caught by tests).
- Effective enable = env OR admin setting (assignment); peek via `sqlite_master` so flag-off creates nothing. First enable via env since off ⇒ admin routes 404 too.
- Impersonation words flagged but kept (PRD §9); blocklist/injection ⇒ Mystery Guest.
- Photo processor: injected or dynamic `import('./photo.js')`; 503 `photo_unavailable` until hof-media lands. Reporting endpoint deliberately not built (§16.7).

## Requests to others
- `hof-media`: `server/hof/photo.js` export `processPhoto(buf,{maxBytes}) -> {jpeg,sha256,width,height}`, throws `PhotoError{code,status}`.
- `hof-voice`: `server/voice/name-lines.js` with `askNameLine({ai,models,scenario,session})` / `nameReactLine({ai,models,scenario,session,spokenName})`, never throws, ≤18 words (fallback works until it lands).
- Integrator: note `contracts/openapi.test.mjs` ADMIN_PATHS gained the 5 admin HoF paths (needed to keep openapi conformance green).

## Next
Integrator merges; then re-verify photo upload against real hof-media processor and name lines against hof-voice module.
Tests: `env -u OPENAI_API_KEY npm test` → 689 pass, 0 fail, 2 todo (691 total). HoF suites: 45 pass. Temp :8830 boot verified (seed/board/stats/health).
