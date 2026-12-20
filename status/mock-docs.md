# status — mock-docs agent

## Goal
Mock of the public game API (`contracts/game-api.md`) for the frontend team + frontend-facing docs
(`docs/API.md`, `docs/ARCHITECTURE.md`, `docs/DEPLOY.md`, root `README.md`, example client), in
worktree `/home/parshu/projects/larp-wt/mock-docs`, branch `feat/mock-docs`. Owned paths only:
`mock/**`, `docs/**`, `README.md`, `status/mock-docs.md`.

## Done
- **`mock/game-mock.mjs`** — zero-dep `node:http` server (PORT env, default 8794; `npm run mock:game`):
  `GET /api/health`, `GET /api/scenarios/random`, `POST /api/sessions`,
  `POST /api/sessions/:id/topic`, `POST /api/sessions/:id/submit`, `GET /api/sessions/:id/result`,
  `DELETE /api/sessions/:id`. In-memory sessions (22-char base64url ids, 30-min expiry), raw-body
  upload handling (bytes counted/discarded, MIME allowlist incl. `;codecs=…` params, 25 MiB default
  cap via `MAX_CLIP_BYTES`), contract error shapes/codes (404 `not_found`, 409
  `topic_required`/`already_submitted`, 400 `validation_failed` on empty body, 413
  `payload_too_large`, 415 `unsupported_media_type`, 422 `no_speech` for topic bodies < 1 KB; no 429).
  CORS (`CORS_ORIGINS` comma list or `*`, OPTIONS 204) and `X-Mock: true` on every response.
  Delays: topic 1.2–2.5 s, judging 6–9 s to `done`; `MOCK_FAST=1` → 50 ms.
  Topic = sanitised `X-Mock-Topic` header else `quantum computing`; outcome forced by
  `X-Mock-Outcome: granted|denied|error` on submit, else alternates per session (1st granted…);
  `highlights` simulated + suffixed `(simulated)`; `review_line` picked deterministically by
  `sha256(session_id)` from the scenario templates. Exports `createMockServer({port, fast,
  maxClipBytes, corsOrigins, topicDelayMs, judgingDelayMs})`, `MOCK_SCENARIOS`, `sanitizeTopic`.
  3 sample scenarios (`velvet-rope`, `backstage-pass` with character card, `neon-garden`), each with
  full script (`intro/ask_topic/start_larp/thinking/judging_lines`), all six template bands ×2 with
  `{topic}`; public view strips `start_larp`/templates exactly per contract.
- **`docs/examples/gameClient.js`** — fetch client: `getScenario`, `createSession`,
  `uploadTopic(sessionId, blob, opts)`, `submitLarp(...)` (raw body, `Content-Type: blob.type`),
  `pollResult` (backoff 500 ms→3 s, 60 s default timeout → `poll_timeout`, AbortSignal support,
  throws `judging_failed` on result-error), `discard`. Errors normalised to `GameApiError`.
- **Docs:** `docs/API.md` (flow, mock↔real base-URL switch, MediaRecorder two-clip recipe with mime
  fallback `video/webm;codecs=vp9,opus → video/webm → video/mp4`, 1 Mbps, timers/track-stop,
  error-handling table per code, plain-text rendering, privacy/discard, CORS);
  `docs/ARCHITECTURE.md` (mermaid diagram, pipeline, module owners, models/cost table from PRD §9
  marked “read from OpenAI docs on 2026-12-20”); `docs/DEPLOY.md` (local run, `.env`/
  `secrets/openai_api_key`, Cloudflare quick vs named tunnel, links to `ops/README.md`);
  root `README.md` replaced (quick starts, `/admin/`, tests, layout, AGENTS.md collaboration, PR
  rules, security notes).
- **Tests:** `mock/game-mock.test.mjs` (17 tests) + `mock/client.test.mjs` (3 tests: example client
  happy path with fake Blob, error surfacing, forced outcome + real timeout/abort) — **20/20 pass**;
  full `npm test` **89/89 pass** (includes rules API/admin suites). Also smoke-checked
  `PORT=8794 MOCK_FAST=1 node mock/game-mock.mjs` + `curl /api/health` (200, `X-Mock: true`).

## In progress
Nothing. PR opened against `main` (see Final report in PR description).

## Decisions (and why)
- **`no_speech` applies to topic only** (body < 1 KB), per contract wording; submit accepts any
  non-empty allowed clip. Applying it to submit would break any small fake-blob client test (incl.
  the required one) and contradicts the contract.
- **Result before submit → mock returns `200 {status:"processing"}`** (contract defines result only
  post-submit). Keeps polling loops simple; flagged below for the game agent to confirm real behaviour.
- **Topic after submit → `409 already_submitted`** (contract is silent on a code for this case;
  reuses the existing submitted-session code instead of inventing one).
- **CORS `Allow-Headers` adds `X-Mock-Topic, X-Mock-Outcome`** beyond the contract's `Content-Type`
  — required or browsers preflight-block the mock knobs. Requests (not responses) only.
- **Invalid `X-Mock-Outcome` value is ignored** (falls back to alternation) rather than erroring —
  mock steering must never break a frontend's happy-path test.
- Validation order in mock: drain body → session 404 → empty 400 → mime 415 → size 413 → state
  (409/`no_speech` 422). Isolated-error tests are order-independent; documented here for the integrator.
- **Own 3 mock scenarios** (content agent's `server/game/seed/scenarios.seed.json` not available to
  this agent, per assignment addendum). Template pick mirrors the contract's deterministic
  `sha256(session_id)` rule.
- Prices in `docs/ARCHITECTURE.md` copied from PRD §9 and explicitly dated 2026-12-20 with a
  “re-verify before launch” note; `gpt-6-sol` price intentionally not invented (PRD gives none).

## Requests to others
- **game / integrator:** confirm real-backend behaviour for (a) `GET /result` before submit,
  (b) `POST /topic` after submit, (c) expired-session code (`404` vs `410 gone`) — mock choices above.
- **ops:** `docs/DEPLOY.md` links to `ops/README.md` (did not exist in this worktree at write time);
  please keep tunnel commands there and this page will stay accurate.
- **integrator:** none blocking. `package.json` already wires `mock:game` and `mock/**/*.test.mjs`
  into `npm test` — no manifest change needed (and none made; integrator-owned).

## Next
Integrator: merge after `game` lands, then run the frontend flow once against the real backend using
the `docs/API.md` checklist (one switch `GAME_API_URL` 8794 → 8787/tunnel). Optional follow-ups:
point the mock at the content agent's seed scenarios once they exist; add a `scripts/` smoke check
of mock↔real parity (e2e agent's path).

## Final report
- PR: see PR created from `feat/mock-docs` (URL in the agent's final message).
- Tests: `node --test mock/game-mock.test.mjs mock/client.test.mjs` → 20 pass; `npm test` → 89 pass, 0 fail.
