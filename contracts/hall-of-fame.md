# Hall of Fame API contract (v1) — authoritative

Authoritative expansion of PRD-HALL-OF-FAME.md §6. Implemented by
`server/hof/routes.js` (+ door-check hooks in `server/game/routes.js`).
Machine-readable twin: additive paths/schemas in `contracts/openapi.yaml`.

## Conventions
- Everything is flag-gated by `HOF_ENABLED` (env `1`/`true` **OR** admin
  setting `enabled:true`; default off). When off: **every** HoF route is
  `404 not_found`, `GET /result` is byte-shape unchanged, and no HoF table
  is created or touched.
- JSON errors use the game envelope `{error, message, details?}`:
  `validation_failed` 400, `unauthorized` 401 (body only `{error}`),
  `forbidden` 403 (owner token), `not_eligible` 403, `origin_not_allowed` 403,
  `not_found` 404, `conflict`/`already_claimed` 409, `payload_too_large` 413,
  `unsupported_media_type` 415, `no_speech` 422, `rate_limited` 429 (+`Retry-After`),
  `photo_unavailable` 503, `ai_unavailable` 503, `internal_error` 500.
  §16: photo upload without `consent.photo && age18` -> 403 `forbidden`;
  any photo endpoint while `photos_enabled:false` -> 403 `forbidden`.
- CORS mirrors the game routes (`CORS_ORIGINS` env list, `*` when unset,
  `__same_origin_only__` strict sentinel honoured). With CORS configured,
  state-changing requests with a foreign `Origin` -> `403 origin_not_allowed`;
  no-Origin (non-browser) requests pass. `OPTIONS` -> 204. Public HoF routes
  allow `X-Owner-Token`; admin routes allow `Authorization`.
- Rate limits (per IP, `server/game/limits.js` patterns):
  list `GET /api/hof` 120/min; entry create 5/hour; photo ≤3 uploads/entry;
  per-IP daily entry cap `per_ip_daily_cap` (default 5, settings);
  admin auth failures throttled (existing auth-failure limiter).
- No logs ever contain names, tokens, photo bytes, session ids or claims.
  Latency steps `hof_list`, `hof_entry`, `hof_photo` appear in
  `GET /api/admin/latency`.

## Data model (own tables only; no changes to existing tables)
`hof_entries(id, claim_hash UNIQUE, display_name, topic, score, required,
review_line, scenario_id, scenario_name, avatar_seed, photo_path,
photo_sha256, photo_count, status[pending|approved|rejected|removed], is_seed,
owner_token_hash, consent_json, ip_hash, created_at, approved_at, removed_at,
remove_reason)`, `hof_settings(key,value)`, `hof_audit(id,at,actor,action,
entry_id,reason)`, `hof_player(session_id,name,spoken_name,flagged,...)`.
Entries copy displayed fields and are independent of session lifetime; only
`claim_hash` (= HMAC-SHA256(server_secret, session_id), §16.5) links back for
dedupe — the session id itself is never stored on an entry. `ip_hash` =
HMAC(daily_key, ip) with `daily_key = HMAC(server_secret, utc_date)`, NULLed
after 30 days by the purge job. `owner_token_hash = sha256(owner_token)`.
`server_secret` is generated at first run into `data/hof/secret` (0600),
never logged or committed (env `HOF_CLAIM_SECRET` overrides).
Photo files live in `data/hof/photos/` (dir mode 0700), filename is ONLY the
server-side content sha256 (`<sha256>.jpg`); served solely via the photo route.

## Door check (in server/game/routes.js, flag-gated)
### PUT /api/sessions/{sessionId}/player
Request `{name: string 1..24}` (unknown fields -> 400).
Response 200 `{name, spoken_name, flagged:boolean}`.
Sanitisation (exact): NFKC; strip URLs; strip markup/SSML tags and entities;
control chars -> space; bidi controls/overrides, zero-width, variation
selectors removed outright; digit runs ≥6 removed; keep letters/marks/numbers/
space/`-`/`'`/`.`; collapse spaces; title-case only when uniformly upper/lower;
truncate to 24 code points. Blocklist check folds confusables (Cyrillic/Greek
look-alikes, leetspeak, diacritic stripping) against the multilingual seed
list + admin `name_blocklist`. Blocklist or prompt-injection phrases
(`ignore previous instructions`, …) => `flagged:true`, `name:"Mystery Guest"`,
`spoken_name:"Mystery Guest"`. Impersonation words (`admin`, `moderator`,
`bouncer`, …) => `flagged:true` but the (sanitised) name is kept (PRD §9:
flagged to review rather than blocked). Stored on `hof_player`, deleted with
the session. Example: `{"name":"PRIYA"}` -> `{"name":"Priya","spoken_name":"Priya","flagged":false}`.

### POST /api/sessions/{sessionId}/name
Raw audio body (same media types as `/topic`), ≤1 MB, ≤8 s (duration checked
when the extractor reports it) -> uses the existing extract+transcribe deps.
Response 200 `{heard:string, name:string, confidence:0..1}` where `name` is
the sanitised heard text (confirm-chip flow: client then PUTs the confirmed
name; this route does not store). 422 `no_speech` on empty transcript,
409 `already_submitted` unless session is `created`/`topic_done`, expensive
bucket (20/min/IP).

### Speak kinds (additive)
`POST /api/sessions/{id}/speak {"kind":"ask_name"|"name_react"}` (plus the
existing three). Generated via `server/voice/name-lines.js`
(`askNameLine({ai,models,scenario,session})`,
`nameReactLine({ai,models,scenario,session,spokenName}) -> Promise<string>`,
never throws, ≤18 words) imported dynamically with a built-in template
fallback. When the flag is off these kinds 404 like a missing line.

## Result (additive)
`GET /api/sessions/{id}/result` (done) gains, only when enabled:
`hof:{eligible:boolean, min_score:int, image_moderation:boolean, claim?:string}` (§16.6; client swaps consent copy when true) — `claim` present only
when eligible. Eligibility (server decides): session `done`, `access:"granted"`,
`decision_reason:"score"` (not injection/no-speech/override), reported
`score >= min_score` (admin setting; default `max(required+15,65)`), session
age ≤15 min. Claim token = `v1.<expiryMs>.<base64url HMAC(sessionId.score.expiry)>`,
15-min TTL, secret from `HOF_CLAIM_SECRET`/`HOF_SECRET` env or a 0600 file
generated under `data/hof/` on first run; living only in this response.

## Player routes
### POST /api/hof/entries
Request `{session_id, claim, display_name?, consent:{display:true, photo:boolean, age18:boolean}}`.
Errors: 400 `validation_failed` (unknown field, consent missing/`display!==true`,
non-boolean photo/age18, `age18` true iff `photo:true` — both directions are 400 per-field (`consent.age18`)), 403
`not_eligible` (unknown/not-done/denied/injection/no-speech/below-min/old
session/bad-or-expired claim), 409 `already_claimed` (one entry per session),
429 (5/hour/IP or daily cap).
Response 201 `{entry_id, status:"pending"|"approved", rank_estimate:int,
owner_token:string, photo_upload:boolean}`. `status` is `approved` for
text-only entries when `auto_approve_text` and the name is not flagged;
otherwise `pending`. `owner_token` (32 random bytes, base64url) is returned
**once**; only its sha256 is stored. `rank_estimate` = dense rank if approved now.

### POST /api/hof/entries/{entryId}/photo
Header `X-Owner-Token: <owner_token>` (missing/wrong -> 403 `forbidden`).
Raw `image/jpeg|png|webp` ≤400 KB (413 over, 415 wrong type, 400 empty/bad
image via the photo processor). Requires stored consent `photo && age18`
(else 403 `forbidden`, §16.1) and `photos_enabled` (else 403), entry not
rejected/removed (409), ≤3 uploads (429).
Processing is delegated to `server/hof/photo.js` (`hof-media`):
`processPhoto(buf,{maxBytes}) -> {jpeg:Buffer, sha256, width, height}` or
throws `PhotoError{code}`; until that module lands this route is 503
`photo_unavailable` (tests inject a fake with the same interface).
Response 200 `{status, photo_url:"/api/hof/photos/<entryId>.jpg"}`. Status
becomes `pending` under `photo_review:"admin"` (default) or `approved` under
`"auto"`.

### DELETE /api/hof/entries/{entryId}
Header `X-Owner-Token` (wrong -> 403). 204: row and photo file deleted
immediately. Unknown id -> 404.

### GET /api/hof?board=alltime|week|today&limit=1..100&cursor=
Approved only. Rank is **dense** (`score DESC, created_at ASC`; ties share a
rank, next score is +1). Boards: `alltime` capped at `board_size` (default
500), `week` rolling 7d, `today` rolling 24h.
Response 200 `{board, entries:[HofEntry], total:int, updated_at:string|null,
next_cursor:string|null}`; `Cache-Control: public, max-age=10` + strong
`ETag` (304 on `If-None-Match`). Results cached 5 s in memory; any entry,
photo, moderation, seed or settings mutation invalidates.
`HofEntry = {id, rank, display_name, topic, score, required, review_line,
photo_url|null, avatar_seed, scenario:{id,name}, is_seed, created_at}`.
Bad board/limit/cursor -> 400.

### GET /api/hof/{entryId}
Approved only (else 404). One `HofEntry` object (dense rank = 1 + distinct
approved scores above it).

### GET /api/hof/photos/{entryId}.jpg
Approved entries only for the public; a valid admin Bearer may fetch a pending
entry's photo (admin review thumbnails). Headers: `Content-Type: image/jpeg`,
`X-Content-Type-Options: nosniff` (also set globally),
`Cache-Control: public, max-age=300` (§16.4: content-hash path, deliberately NOT `immutable` — deleted photos may linger in caches up to 5 min), strong `ETag:"<sha256>"`
(304 supported). The path is built only from the stored content hash — never
from user input — and there is no directory listing.

### GET /api/hof/stats
200 `{total:int, today:int, top_score:int|null, enabled:true, retention_days:int, image_moderation:boolean, photos_enabled:boolean, contact:string|null}` (§16.2 — UI must render these, never hard-code) — approved,
non-seed only (seed is excluded from stats per PRD §4); `today` = last 24 h.

## Admin routes (Bearer ADMIN_TOKEN; same auth-failure throttle as other admin routes)
### GET /api/admin/hof?status=pending|approved|rejected|removed&limit=1..100&cursor=
Newest first. 200 `{entries:[AdminHofEntry], total, next_cursor}` where
`AdminHofEntry` = `HofEntry` (rank null) + `{status, photo_thumb_url,
approved_at, removed_at, remove_reason, consent}`. Masked: `claim_hash`,
`owner_token_hash`, `ip_hash` and the on-disk `photo_path` are never emitted.

### POST /api/admin/hof/{entryId}/{approve|reject|remove}
Optional `{reason?:string ≤500}` (unknown fields -> 400).
State machine: `approve` pending->approved; `reject` pending->rejected;
`remove` pending|approved|rejected->removed (photo file deleted, path cleared).
Any other transition -> 409 `conflict`; unknown id/action -> 404.
200 = updated `AdminHofEntry`. Every action is audit-logged (reason stored in
`hof_audit`, never printed to console).

### GET|PUT /api/admin/hof/settings
200/PUT body `{enabled:boolean, min_score:int 0..100, board_size:int 10..500,
photo_review:"admin"|"auto", auto_approve_text:boolean, retention_days:int
1..3650, per_ip_daily_cap:int 1..1000, name_blocklist:string[] ≤200×≤64,
photos_enabled:boolean (default true), persist_owner_token:boolean (default true;
false = kiosk: token shown once, client must not store it), contact:string|null ≤200}`.
PUT is partial (at least one field; unknown field -> 400) and returns the full
effective settings. `enabled` in the response is the *effective* flag (env OR
setting), so with `HOF_ENABLED=1` in env, storing `enabled:false` does not
turn routes off — unset the env instead. First-ever enablement is via env.

### POST /api/admin/hof/seed  `{count:int 1..500}` (default 12)
201 `{created:count, seeded:true, count}` — synthetic approved entries,
`is_seed:1`, procedural `avatar_seed`, built-in names/topics, scores spread
60–98, no photos. ### DELETE /api/admin/hof/seed -> 204 (purges all seed rows).

### GET /api/admin/hof/export
200 `text/csv; charset=utf-8`, `Content-Disposition: attachment;
filename="hall-of-fame-export.csv"`. Columns: `id, display_name, topic, score,
required, review_line, scenario_id, scenario_name, status, is_seed,
created_at, approved_at, removed_at, remove_reason`. No photos, hashes or IPs.
Cells starting with `= + - @` are neutralised with a leading `'` (CSV-injection
safe); embedded quotes/commas/newlines are RFC-4180 quoted/stripped.

## Retention (§16.2)
`purgeExpired` (server/hof/retention.js, testable) deletes entries plus their
photo files when: `approved`/`removed` older than `retention_days` (default
180, by approved/removed-or-created time), `pending` older than 14 d,
`rejected` older than 7 d. `hof_audit` rows older than 365 d are purged
(audit keeps only `{at, actor, action, entry_id, reason}` — no names/photos).
`ip_hash` is NULLed after 30 d. Runs at startup + hourly (unref'd timer).

## Examples
Create (eligible session, text-only):
```
POST /api/hof/entries
{"session_id":"…","claim":"v1.…","consent":{"display":true,"photo":false,"age18":false}}
→ 201 {"entry_id":"…","status":"approved","rank_estimate":3,"owner_token":"…","photo_upload":false}
```
Board:
```
GET /api/hof?board=week&limit=2
→ 200 {"board":"week","entries":[{"id":"…","rank":1,"display_name":"Priya","topic":"quantum computing","score":98,"required":50,"review_line":"…","photo_url":null,"avatar_seed":"a-…","scenario":{"id":"velvet-rope","name":"Velvet Rope"},"is_seed":false,"created_at":"…"}],"total":1,"updated_at":"…","next_cursor":null}
```
