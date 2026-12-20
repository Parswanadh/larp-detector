# game status

## Goal
Implement contracts/game-api.md on existing rules server: public game routes, admin settings/scenarios/reports, media/job pipeline, rate limit/CORS, sweeper, /play static.

## Done
- server/game/db.js: applies contracts/game.sql after db.sql, seeds settings.access_threshold=50, seeds scenarios from server/game/seed/scenarios.seed.json (or scenarios.seed.json) when empty, else 1 built-in fallback scenario (velvet-rope) in code. Did not create anything under seed/.
- server/game/limits.js: in-memory per-IP 120/min limiter, prune timer unref'd.
- server/game/pipeline.js: sanitizeTopic local, band/template rendering (sha256(session_id), {topic} substitution, whitespace collapse, 240 cap), lazy dep resolver via dynamic import (media/store|ffmpeg|transcribe, scoring/judge|decide, lib/models), local saveBody/removeFile/sweepDir fallbacks if sibling missing, JobQueue concurrency env JOB_CONCURRENCY default 2, topic phrase via fast-model structured output {topic} with sanitizeTopic fallback.
- server/game/routes.js: GET /api/scenarios/random, POST /api/sessions, POST topic (saveBody→extract→transcribe→<1 word 422 no_speech→topic+bouncer_line, files deleted), POST submit (202, 409 topic_required/already_submitted, job: extract→transcribe→rubric snapshot for session version via rules service→judgeEncounter→one transaction persisting transcripts/claim_checks/report, files deleted in finally, generic error message), GET result (no-store), DELETE session (204 idempotent), admin GET/PUT settings (1..99 int, unknown keys 400), GET/POST/PUT scenarios (slug id, 409 conflict, all template bands 1-5 strings, script.start_larp contains {topic}, judging_lines 2-5), GET reports list (limit 1-200, before)/detail/DELETE, GET health {ok,rubric_version,ai_configured}. CORS incl OPTIONS 204, rate limit 429+Retry-After on public routes, session ids randomBytes(16) base64url, expired unfinished →410 gone, sweeper (60s unref) deletes expired sessions/files, old reports after REPORT_RETENTION_DAYS (default 30), orphan files via sweepDir.
- server/index.js: createServer({adminToken,dbPath,port,ai,mediaDir,deps,...}) injectable; lazy real ai in main via lib/config loadApiKey + lib/ai createAi (key never logged; ai_configured false if absent). close() clears timers, waits/aborts queue (5s cap), closes db.
- server/static.js: generalized prefix serving, adds servePlay at /play/ (same traversal protection).
- Tests: server/game/fakes.js (fake ai + fake deps, offline), server/game/game-api.test.js (24 tests: flow, state machine, 400/404/409/413/415/422/429, CORS preflight, DELETE rows/files, admin auth/settings/scenarios/reports, pipeline error generic + no file leak, denied template/highlights cap, sweeper expiry 410, /play static).
- Updated 1 existing assertion in test/rules-api.test.js: health now includes ai_configured:false per new contract.

## Decisions
- Health returns ai_configured always (new contract) — old deepEqual updated accordingly.
- Template band/access: judge's review_line/band/access kept if present; otherwise server computes band/access and deterministic template line (server decides access fallback).
- Rubric for a job: snapshot of session.rubric_version if available via rules service getVersion, else active rubric.
- saveBody executed before AI-availability check on topic/submit so 413/415/400 validation still surfaces with no key; clip is then deleted and 503 ai_unavailable returned.
- Expired unfinished session access returns 410 gone and schedules deletion.

## Requests to others
- content: provide server/game/seed/scenarios.seed.json (>=4 scenarios, all bands, start_larp with {topic}); fallback works until then.
- media/scoring/ai-client: confirm exported filenames match lazy imports (media/store.js, ffmpeg.js, transcribe.js; scoring/judge.js, decide.js; lib/ai.js, config.js, models.js) or integrator barrel index.js exports same names.
- e2e: build web/play/ page; server serves /play/ only.

## Next
- Integrator: merge sibling modules, run e2e with real ffmpeg/OpenAI, verify judgeEncounter review_line/band interplay.

Test command: `npm test` → 93 pass, 0 fail (69 pre-existing incl. helpers/admin/mock + 24 new game tests).
