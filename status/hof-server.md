# hof-server status

## Goal
Implement Hall of Fame server per docs/PRD-HALL-OF-FAME.md §6 (flag-gated): own tables, name sanitiser, eligibility+claim, ranking/boards, player/admin routes, photo intake via hof-media interface, retention, seed, CSV export, metrics, contracts + tests.

## Done
- server/hof/{db,name,eligibility,ranking,retention,routes,player}.js; game hooks (player/name/result/speak); index mount; metrics steps; fakes.
- HoF tests passing locally (44 tests: name/eligibility/claim/csv + integration full flow, photo, boards/rank/cache, retention, flag-off golden, CORS, admin throttle).

## In progress
- contracts/hall-of-fame.md + openapi additions; docs/HOF-SERVER.md boot command; fake-backend HoF behaviours; full npm test; temp server :8830 verification.

## Decisions (and why)
- claim_hash = HMAC(secret, session_id): enforces one-entry-per-session even if /result re-mints a fresh token; session id itself never stored on entries.
- Flag = env HOF_ENABLED OR admin setting (OR per assignment); peek via sqlite_master so flag-off touches no tables. First enable therefore via env.
- Dense rank via 1+COUNT(DISTINCT score greater) subquery (global, not page-local window).
- Impersonation words flagged but name kept (PRD §9 "flagged to review rather than blocked"); blocklist/injection -> Mystery Guest.
- Photo processor dynamically imported from ./photo.js (hof-media) or injected; 503 photo_unavailable until it lands.

## Requests to others
- hof-media: export processPhoto(buf,{maxBytes}) -> {jpeg,sha256,width,height} / throws PhotoError{code}.
- hof-voice: server/voice/name-lines.js askNameLine/nameReactLine per assignment signature (dynamic import + fallback until landed).

## Next
Contracts/openapi, fake-backend, docs, full suite, temp server, push + PR before 19:20.
