# openapi status

Note on format: `contracts/openapi.yaml` is authored in the JSON-superset style — it is valid YAML that is also valid JSON, so `contracts/openapi.test.mjs` parses it with `JSON.parse` (no YAML dependency, per zero-deps rule). Renaming/reformatting it as block YAML later is safe as long as it stays semantically identical.

## Goal
Produce `contracts/openapi.yaml` (OpenAPI 3.1) for the frontend + admin teams covering all public game routes and admin routes, matching the REAL implementation (`server/index.js`, `server/game/routes.js`, `server/rules/routes.js`), plus an offline conformance test `contracts/openapi.test.mjs`.

## Done
- `contracts/openapi.yaml`: 18 paths / 38 component schemas. Public: health, scenarios/random, sessions create, topic, submit, result, delete (+ OPTIONS preflight where the server actually handles it). Admin (bearerAuth): settings GET/PUT, scenarios list/create/get/put, reports list/get/delete, rules list/create/put/delete/reset, rubric active/versions/version. Clip request bodies list each allowed media type individually (`audio/webm`, `video/webm`, `audio/mp4`, `video/mp4`, `audio/ogg`, `audio/wav`, `audio/x-wav`, `audio/mpeg`) with `format: binary`. Component schemas include Rule, PublicScenario, AdminScenario, Report, ClaimCheck, RuleScore, Error (+ CharacterCard, Templates, ActiveRule, ReportSummary, SessionResult*, Settings, RubricVersion*, …). Headers documented via components: `Cache-Control: no-store`, `Retry-After` (429), `WWW-Authenticate: Bearer` (401), CORS allow-origin/methods/headers. Every error code/status the code returns is documented per-operation.
- `contracts/openapi.test.mjs` (node:test, offline): structural sanity ($refs resolve, responses present, unique operationIds, security on admin ops) + conformance against the real server started via `createServer` with `createFakeDeps` from `server/game/fakes.js`, temp-dir DB file and media dir, hand-written JSON-schema subset validator. Covers health, scenarios/random, sessions create, topic (fake-accepted clip bytes, no ffmpeg), submit, result polling to done, reports list+detail, settings get/put + 401 shape, scenarios list, rules list, rubric active, session delete + 404-after-delete.
- Verified: `node --test contracts/openapi.test.mjs` → 14 tests, 14 pass, 0 fail.

## Drift found (spec follows REAL behaviour; game-api.md not edited)
1. `GET /api/health` returns `{ok, rubric_version, ai_configured}` — `contracts/api.md` omits `ai_configured`. (The rules-handler health route, which would omit it, is unreachable because the game handler answers first.)
2. `401` body is only `{"error":"unauthorized"}` — no `message`/`details` — plus `WWW-Authenticate: Bearer` header. `contracts/api.md` implies the full error shape always.
3. Undocumented route: `GET /api/scenarios/{id}` (admin) is implemented in `server/game/routes.js` but absent from `game-api.md`. Included in the spec.
4. `DELETE /api/reports/{session_id}` returns `404 not_found` when the report does not exist; `game-api.md` lists only `204`.
5. CORS: real `Access-Control-Allow-Methods` is `GET,POST,PUT,DELETE,OPTIONS` (docs say `GET,POST,DELETE,OPTIONS`). Admin game routes (`settings`/`scenarios`/`reports`) also answer OPTIONS preflight with `Authorization` allowed; `/api/rules` and `/api/rubric/*` have NO CORS/OPTIONS handling at all in `server/rules/routes.js`.
6. Undocumented error codes: `503 ai_unavailable` (topic/submit when AI/deps missing) and `500 internal_error` (unexpected errors). Async judging failures surface as `200 {status:"error",message:"Judging failed, please play again"}` on result, not an HTTP error.
7. `Cache-Control: no-store` is sent on ALL `/api/*` responses (set in `server/index.js`), not only on result as the `game-api.md` table suggests.
8. Rate limiting (120/min/IP default) applies to `scenarios/random` + all `sessions` routes (including DELETE) but NOT to `/api/health` and NOT to admin routes. `429 rate_limited` carries `Retry-After`.
9. Template bands accept 1–5 strings in code (and the PUT row of game-api.md), while the scenario-shape comment in game-api.md says 2–5. Spec uses 1–5.
10. `POST /api/scenarios` requires `character_card` to be present (object or explicit `null`); omitting it is a 400. Validation limits (name 2–120, mission ≤500, script fields ≤2000, character_card facts 1–10, etc.) are implemented but not in game-api.md.
11. `PUT /api/scenarios/{id}`: a present `script`/`templates` must be a complete object (all fields/bands), not a partial sub-object — "partial" only applies at the top level.
12. Session creation accepts an empty body as well as `{}` (random scenario), and JSON bodies are parsed regardless of Content-Type. `context_revised.md` §6 shows only `{session_id}` in the 201 response; real response is `{session_id, scenario_id, expires_at}` (matching game-api.md).
13. JSON request bodies over 64 KiB → `413 payload_too_large` (rules `readBody` + game `readJsonOptional`); undocumented for admin JSON routes.
14. `POST /api/sessions/{id}/topic` on a `processing`/`done`/`error` session → `409 already_submitted`; submit on an `error` session likewise `already_submitted` (not just "second call").
15. Result endpoint: if a session is `done` but its report row is missing, the server returns `200 {status:"processing"}` (defensive branch in code).

## Decisions (and why)
- JSON-superset YAML (see top note): zero npm deps, test parses with `JSON.parse`, still valid YAML for standard OpenAPI tooling (JSON is a YAML subset).
- Spec matches real behaviour wherever docs and code disagree; every such case is listed under Drift found instead of editing `game-api.md` (integrator-owned).
- `Error` schema: only `error` required, `additionalProperties: false` — this validates both the terse 401 body and full validation bodies, and pins the exact code enum (15 codes incl. `ai_unavailable`/`internal_error`).
- `SessionResult` is a `oneOf` of processing/done/error variants; nullable fields (CharacterCard, ClaimCheck quote/correction/rationale/model) use `anyOf`/type arrays rather than `allOf`, keeping the hand-written validator small.
- Conformance test uses the fake deps' text-bytes-as-clip (same trick as `server/game/game-api.test.js`) instead of generating a real webm with ffmpeg — faster, fully offline, and exercises the documented raw-body path.
- OPTIONS operations are documented only where the server actually handles preflight (public game routes + admin game routes), not for rules/rubric routes.

## Requests to others
- Integrator: add `contracts/openapi.test.mjs` to the root `npm test` glob (root test does not glob `contracts/` today — run it directly: `node --test contracts/openapi.test.mjs`).
- Integrator/game owner: consider folding the 15 drift items above into `contracts/game-api.md` / `contracts/api.md` in a follow-up PR.
- Frontend/admin teams: generate clients from `contracts/openapi.yaml`; treat `topic`/`highlights`/`review_line` as plain text only (`textContent`).

## Next
- Integrator merges PR; then (optional) add this test to root `npm test` and regenerate clients. No further openapi work planned.
