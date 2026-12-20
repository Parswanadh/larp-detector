# docs-final status

## Goal
Make PRD/README/docs/context §6 true to the built backend (13 PRs merged): PRD v0.3 with
real measured numbers/decisions/risks, fix all `status/openapi.md` drift in the guides,
complete env-var/npm-script tables from code, `docs/HANDOFF.md` for the next engineer,
synced `context_revised.md` §6 + frontend checklist. Docs only; no code/contracts touched.

## Done
- `PRD.md` → v0.3: built status (277 tests, 13 PRs), measured judge ≈9–12 s / topic
  ≈2.7–3 s warm (14–18 s cold) / ≈1¢ per encounter (13 AI calls, 5.3k in/3.5k out expert case),
  decisions (GPT-Live dropped, raw-body uploads, two-clip flow, parallel claim verifier,
  server-side access decision, loopback-only CF-Connecting-IP rate-limit trust, isolated-HOME
  quick tunnel + incident lesson, claims-effort `none` rejected), Phase 2 marked built,
  acceptance criteria re-scored against real e2e, open risks (§16) incl. admin-UI real-server
  re-check, named tunnel/domain, CORS_ORIGINS, retention.
- `docs/API.md`: health `ai_configured`; 401 exact body + `WWW-Authenticate`; undocumented
  `GET /api/scenarios/{id}`; report DELETE 404; real CORS methods `GET,POST,PUT,DELETE,OPTIONS`
  and rules/rubric having no CORS/OPTIONS; `503 ai_unavailable`/`500 internal_error` rows;
  `Cache-Control: no-store` on all `/api/*`; rate limit scope (not health/admin);
  template bands 1–5; scenario POST `character_card` required (object or null), PUT
  complete-object rule; empty-body session create; raw-body mimes; 64 KiB JSON 413;
  `already_submitted` on processing/done/error; defensive processing-on-missing-report;
  measured latencies; admin-route reference section.
- `docs/DEPLOY.md`: stale "game routes land" removed; **complete env table** grepped from
  `process.env.*` (incl. `RULES_REASONING_EFFORT`, `CLAIMS_EXTRACT_EFFORT`, e2e/mock/fake vars,
  `SKIP_CHECK`; `PUBLIC_BASE_URL` flagged as in `.env.example` but read by no code); npm script
  table; secrets-folder/perms note; stale `OPENAI_API_KEY` shadowing + isolated-HOME quick-tunnel
  troubleshooting; named tunnel via cloudflared/dashboard (Wrangler cannot create tunnels);
  eval harness pointer ("see `eval/README.md` once merged").
- `docs/ARCHITECTURE.md`: measured cost/latency replaces estimates; tunnel rate-limit key;
  openapi conformance pointer.
- `README.md`: ops/eval rows, test scope (277 incl. ops+contracts), token-length nuance
  (server ≥8 vs ops ≥16), HANDOFF/openapi links, 401 + tunnel security notes.
- `docs/HANDOFF.md` (new): repo map, collaboration rules, how to run, add rule/scenario/model,
  where numbers live, ordered next steps.
- `context_revised.md` §6 only (single diff hunk, other sections intact): exact responses
  (`{session_id,scenario_id,expires_at}`, highlights array, error-result shape), allowed
  raw-body mimes, every error code incl. 503/500 and exact-shape 401, polling advice,
  CORS note, frontend integration checklist.

## In progress
- Nothing. Ready for integrator review/merge.

## Decisions (and why)
- Real behaviour wins over older prose wherever they differed (per `status/openapi.md` drift
  list); contracts themselves untouched (integrator-owned) — drift is documented, not papered over.
- Env table generated from code grep, not `.env.example` alone (which omits most vars and
  lists unused `PUBLIC_BASE_URL`).
- Checklist placed at end of §6 (task: §6 only) rather than appended after §8, to keep the
  frontend team's other sections byte-identical.

## Requests to others
- Integrator: fold the 15 openapi drift items into `contracts/game-api.md`/`contracts/api.md`
  prose when convenient (already flagged in `status/openapi.md`); re-run admin UI
  Playwright against the real server (PRD §16 gap).

## Next
- Integrator merges; owner does named tunnel + `CORS_ORIGINS` + frontend integration (§6 checklist).

## Verification
- `npm test` → **277 pass / 0 fail** (run twice).
- `npm run` listing checked against docs/DEPLOY.md script table.
- `node ops/check-env.mjs --allow-missing-openai` (dummy token): all checks PASS except
  `port-free` FAIL because the integrator's local server already holds :8787 in this
  environment — expected, unrelated to docs; no secret values printed. (`--help` is not a
  supported flag in check-env; it just runs the checks — documented flags are `--json` /
  `--allow-missing-openai` / `--mock`.)
- Routes cross-checked against `contracts/openapi.yaml` (18 paths) and covered by the
  conformance tests inside `npm test`.
- `git diff context_revised.md` = single hunk inside §6. Only owned paths edited
  (PRD.md, README.md, docs/{API,ARCHITECTURE,DEPLOY,HANDOFF}.md, context_revised.md §6,
  status/docs-final.md); `secrets/*` never read.
