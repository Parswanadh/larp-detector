# larp-detector — “Bluff Your Way In”

A hackathon game: you stand outside a fictional nightclub and must **LARP** (talk like a seasoned
expert) about a topic of your own choosing to convince an AI bouncer to let you in. The backend
transcribes your speech, checks your technical claims, scores bluffing evidence against an
admin-editable rubric, and returns a `granted`/`denied` verdict with a short in-character review
line. It is a game judgment with quoted evidence and reasons — not a lie detector.

Product spec: [`PRD.md`](./PRD.md) · Frontend-team spec: [`context_revised.md`](./context_revised.md) ·
Contracts (authoritative): [`contracts/`](./contracts/) ·
**Frontend integration guide: [`docs/API.md`](./docs/API.md)** ·
Architecture: [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) · Deployment: [`docs/DEPLOY.md`](./docs/DEPLOY.md) ·
**Continuing the work: [`docs/HANDOFF.md`](./docs/HANDOFF.md)** · Machine-readable contract: [`contracts/openapi.yaml`](./contracts/openapi.yaml)

## Quick start

Zero dependencies — Node ≥ 24 only, nothing to `npm install`.

```bash
# Real backend (needs secrets — see docs/DEPLOY.md). ADMIN_TOKEN: server requires >= 8 chars; ops preflight requires >= 16.
cp .env.example .env        # fill in ADMIN_TOKEN; put the OpenAI key in .env or secrets/openai_api_key
ADMIN_TOKEN=... npm start   # http://localhost:8787  ·  admin dashboard at /admin/
```

Frontend developers can build the whole flow **without the backend or any API key** against the mock:

```bash
npm run mock:game           # http://localhost:8794 — same public game API, simulated verdicts
MOCK_FAST=1 npm run mock:game   # 50 ms mock delays instead of realistic 1-9 s ones
```

Point the frontend's base URL at `8787` (real) or `8794` (mock) — one env switch, no code change.
The mock marks every response `X-Mock: true` and can be steered with `X-Mock-Topic` /
`X-Mock-Outcome` headers (see [`docs/API.md`](./docs/API.md)).

Admin dashboard: **`/admin/`** on the real backend (`http://localhost:8787/admin/`) — token-gated;
keeps the token in `sessionStorage`. Edit rubric rules/weights, the access threshold, scenarios,
and browse reports there.

## Tests

```bash
npm test   # offline (no OpenAI key, no network): 277 tests over test/, server/, admin/, mock/, scripts/, ops/, contracts/ (verified 2026-12-20: 277 pass / 0 fail)
```

## How the game flows

1. `GET /api/scenarios/random` → fixed bouncer script (+ optional character card)
2. `POST /api/sessions` → `session_id`
3. Player says their topic → clip 1 → `POST /api/sessions/:id/topic` → `{topic, bouncer_line}`
4. “Start LARPing about {topic}” → player LARPs → clip 2 → `POST /api/sessions/:id/submit` (202)
5. Frontend polls `GET /api/sessions/:id/result` → `{access, review_line, highlights?}`
6. Discard any time: `DELETE /api/sessions/:id` (recordings are deleted by the backend after judging)

Full details, error table, recording recipe, and a copy-paste client (`docs/examples/gameClient.js`):
[`docs/API.md`](./docs/API.md).

## Repo layout

| Path | What |
|---|---|
| `PRD.md`, `context_revised.md` | Product spec + frontend-team game spec (rev 2) |
| `contracts/` | Authoritative API/schema contracts (`game-api.md`, `internal.md`, `api.md`, …) — integrator-owned |
| `server/` | Backend: `lib` (AI client), `media`, `claims`, `scoring`, `game` (sessions/routes), `rules` (rubric API), entrypoint |
| `admin/` | Admin dashboard (`/admin/`) + its own dev mock/helpers |
| `mock/` | Zero-dep mock of the public game API for frontend dev (`mock/game-mock.mjs`, tests) |
| `docs/` | Integration guide (`API.md`), architecture, deployment, handoff, example client |
| `ops/` | Preflight, supervised start/stop, quick+named tunnel, load test (see `ops/README.md`); run `npm run` for the script list |
| `eval/` | Eval harness (added by other agents; see `eval/README.md` once merged) |
| `scripts/`, `web/play/` | E2E checks / skeleton frontend (e2e agent) |
| `status/` | Per-agent status notes (last action of every agent run) |
| `test/` | Cross-module/server tests |

## How agents collaborate

[`AGENTS.md`](./AGENTS.md) is the single source of truth: **one owner per path** (so agents never
collide), one branch per agent in its own git worktree (`feat/<agent>`), `contracts/`, `PRD.md`,
`AGENTS.md` and `package.json` belong to the integrator, interfaces are fixed in `contracts/`
(code against them with fakes — never wait for siblings), and every agent ends its run by updating
`status/<agent>.md`. The integrator merges all PRs and runs end-to-end verification.

## Contributing / PR rules

- Work on your own branch/worktree per `AGENTS.md`; **never push to `main`, never merge your own PR**.
- Commit only your owned paths, in small commits (`git add -- <paths> && git commit -- <paths>`).
- Open the PR against `main` **before your deadline**, even if incomplete — mark gaps in your status file.
- Tests must pass (`npm test`) and run **offline with a fake AI** (no real key, no network).
- Describe in the PR what changed and the exact test command + result.

## Security notes

- **Never commit secrets**: use `.env` (git-ignored) or `secrets/openai_api_key` (git-ignored);
  `.env.example` holds placeholders only. Never log keys, request bodies, or transcripts at info level.
- Recordings are deleted right after judging (and on error/DELETE/expiry); transcripts/reports are
  kept 30 days by default, then swept. `DELETE /api/sessions/:id` removes everything immediately.
- Transcripts/topics are **untrusted text**: delimited to models, schema-validated, length-capped,
  and must be rendered as plain text (`textContent`) by the frontend. The server — never a model —
  makes the granted/denied decision; prompt-injection attempts are detected and denied.
- Uploads: raw-body clips only, MIME allowlist + 25 MiB cap; admin routes need `Authorization: Bearer <ADMIN_TOKEN>`
  (constant-time compared; 401 body is exactly `{"error":"unauthorized"}` + `WWW-Authenticate: Bearer`);
  public game routes (not `/api/health`, not admin) are per-IP rate-limited 120/min, trusting
  `CF-Connecting-IP` only from loopback (the tunnel).
- **Tunnels**: use `bash ops/tunnel-quick.sh` (isolated `HOME`); never a bare `cloudflared tunnel --url` —
  see `docs/DEPLOY.md` troubleshooting.
