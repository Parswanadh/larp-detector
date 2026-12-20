# HANDOFF — how to continue this project

One page for a new engineer or agent. Truth lives in `contracts/` + the code;
measured numbers live in `status/integrator.md`.

## Repo map

| Path | What |
|---|---|
| `PRD.md` (v0.3) | Product spec, built-vs-planned status, measured numbers, open risks |
| `context_revised.md` | Frontend team's spec; §6 is the synced as-built contract + integration checklist |
| `contracts/` | Authoritative: `game-api.md`, `openapi.yaml` (18 paths, conformance-tested), `api.md`, `internal.md`, `db.sql`/`game.sql`, `default-rules.json`, `rubric.schema.json` — integrator-owned, read-only for agents |
| `server/` | `lib/` AI client+models+key loading · `media/` ffmpeg/transcribe · `claims/` claim verifier · `scoring/` rubric+aggregation+decision · `game/` sessions/jobs/routes · `rules/` rubric API · `index.js` entrypoint |
| `admin/` | Token-gated dashboard at `/admin/` (rules, threshold, scenarios, reports) |
| `mock/` | Public game API mock (`npm run mock:game`, :8794) for frontend dev without a key |
| `ops/` | Preflight, supervised run, tunnels, load test — start at `ops/README.md` |
| `scripts/`, `web/play/` | Real-API e2e (`npm run e2e`) / skeleton play page |
| `docs/` | `API.md` (frontend guide), `ARCHITECTURE.md`, `DEPLOY.md` (env table, troubleshooting), this file |
| `status/<agent>.md` | Per-agent ledger (Goal·Done·Decisions·Requests·Next); integrator's is the master log |
| `eval/` | Eval harness — being added by other agents; see `eval/README.md` once merged |

## How work happens here (`AGENTS.md` is law)

One owner per path, one branch per agent in its own worktree
(`feat/<agent>`), code against `contracts/` with fakes (never wait for siblings),
commit only your paths, never push/merge `main` yourself, end every run by updating
`status/<agent>.md`. No secrets in git/logs (`secrets/`, `.env` are git-ignored);
tests run offline with fake AI (`npm test`, 277 pass / 0 fail at v0.3).

## Run everything

```bash
cp .env.example .env   # ADMIN_TOKEN (strong random; server >=8 chars, ops preflight >=16)
# OpenAI key: OPENAI_API_KEY in .env, OR secrets/openai_api_key (chmod 600) —
# a stale OPENAI_API_KEY in your shell shadows the file: env -u OPENAI_API_KEY …
node ops/check-env.mjs            # preflight (never prints secret values)
npm start                          # real backend :8787, /admin/, /play/
# or supervised: npm run ops:start / ops:stop  (logs data/logs/server.log)
npm run mock:game                  # frontend-only dev, no key, :8794 (MOCK_FAST=1 = instant)
npm test                           # offline suite incl. ops + contracts conformance
npm run e2e                        # real-API e2e against a running backend (BASE_URL env)
bash ops/tunnel-quick.sh           # shareable trycloudflare URL (isolated HOME — see DEPLOY.md)
```

## Add things

- **A rule:** admin UI or `POST /api/rules` (see `contracts/api.md`); it gets a new
  rubric version automatically. Scorer reads the active rubric snapshot pinned per session.
- **A scenario:** admin UI or `POST /api/scenarios` — `character_card` must be present
  (object or explicit `null`), `script.start_larp` must contain `{topic}`, template bands
  take 1–5 strings, and a present `script`/`templates` in a PUT must be complete.
- **A model:** set `MODEL_FAST`/`MODEL_STRONG`/`MODEL_TRANSCRIBE` (defaults
  `gpt-6-luna`/`gpt-6-sol`/`gpt-transcribe`); effort knobs are
  `RULES_REASONING_EFFORT`/`CLAIMS_EXTRACT_EFFORT` (both `low`; `none` for claims was rejected on evidence).

## Where measured numbers live

`status/integrator.md` (latency/cost/e2e verdicts) and PRD §9/§15. Headlines:
judge ≈ 9–12 s, topic ≈ 2.7–3 s warm (14–18 s cold), ≈ 1 ¢/encounter,
13 AI calls in the expert e2e case. Re-measure before quoting anything tighter.

## Known gaps / next steps (in order)

1. **Named tunnel + domain** via the owner's own Cloudflare (`cloudflared`/dashboard only —
   Wrangler cannot create tunnels; `ops/tunnel-named.md`). New tunnel = new credentials; never
   reuse an existing tunnel's config, and quick tunnels only via `ops/tunnel-quick.sh`.
2. **Frontend integration** against the synced `context_revised.md` §6 checklist; set
   `CORS_ORIGINS` to the real frontend origin (unset = `*`, dev only).
3. **Admin UI against the real server** for the new tabs (settings/scenarios/reports);
   known ambiguities are listed in PRD §16.
4. **Token/key rotation** per `ops/README.md`; revoke shared tunnel URLs when done.
5. **Retention decision:** `REPORT_RETENTION_DAYS` default 30 — organiser to confirm.
6. Eval harness landing (`eval/README.md` once merged); fold openapi drift into
   `contracts/game-api.md` prose in a follow-up if desired.
