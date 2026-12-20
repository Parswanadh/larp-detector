# Deployment

Local run, secrets, and exposing the server with a Cloudflare Tunnel.
Operational scripts (tunnel launch, domain routing, health checks) are owned by the `ops` agent —
see [`ops/README.md`](../ops/README.md) in the repo root (`ops/`). This page is the human guide;
when they differ, follow `ops/README.md` for commands and this page for concepts.

## Prerequisites

- Node ≥ 24 (check: `node --version`). Zero npm dependencies — there is nothing to `npm install`.
- `ffmpeg` on `PATH` for the **real** backend (audio extraction). Not needed for the mock or tests.
- An OpenAI API key for the real backend. Tests and the mock need **no key and no network**.

## Local run

```bash
# 1. Secrets (git-ignored — never commit)
cp .env.example .env        # then edit: ADMIN_TOKEN (long random), PORT, DB_PATH
# either put OPENAI_API_KEY=... in .env,
# or: mkdir -p secrets && printf '%s' "$YOUR_KEY" > secrets/openai_api_key   (git-ignored)

# 2. Start the real backend (rules API + admin UI today; game routes land with server/game/)
ADMIN_TOKEN=... npm start   # listens on PORT (default 8787), http://127.0.0.1:8787
                            # admin dashboard: http://127.0.0.1:8787/admin/
# 3. Frontend devs without the full backend:
npm run mock:game           # mock game API on 8794 (MOCK_FAST=1 for instant mock delays)
```

Useful env (see `.env.example` and `contracts/game-api.md`):

| Var | Default | Purpose |
|---|---|---|
| `ADMIN_TOKEN` | *required, ≥ 8 chars* | Bearer token for admin routes; server refuses to start without it |
| `PORT` | `8787` (mock: `8794`) | Listen port (bound to localhost) |
| `DB_PATH` | `data/larp.sqlite` | SQLite file (created on first run; `data/` is git-ignored) |
| `OPENAI_API_KEY` / `OPENAI_API_KEY_FILE` | env wins, else `secrets/openai_api_key` | OpenAI key source; trimmed, never logged |
| `MODEL_TRANSCRIBE` / `MODEL_FAST` / `MODEL_STRONG` | `gpt-transcribe` / `gpt-6-luna` / `gpt-6-sol` | Model overrides |
| `CORS_ORIGINS` | `*` when unset | Comma list of allowed frontend origins |
| `MAX_CLIP_BYTES` | 25 MiB | Per-clip upload cap |
| `MEDIA_DIR` | `data/media` | Temp media dir (files mode `0600`, git-ignored) |
| `JOB_CONCURRENCY` | 2 | Judging jobs in parallel |
| `REPORT_RETENTION_DAYS` | 30 | Transcript/report retention |
| `MOCK_FAST` | unset | Mock only: `1` → 50 ms mock delays |
| `PUBLIC_BASE_URL` | — | Published base URL (display/logging) |

The OpenAI key is loaded by `server/lib/config.js`: `OPENAI_API_KEY` env first, else the file at
`OPENAI_API_KEY_FILE` (default `secrets/openai_api_key`, git-ignored — confirmed in `.gitignore`
along with `.env*`). **Never commit `.env`, `secrets/`, tokens, or keys; never print them in logs.**
`.env.example` contains placeholders only.

Health checks: `GET /api/health` → `{"ok":true,"rubric_version":N,"ai_configured":bool}`
(no auth). From a tunnel this is also your “is the backend up” probe.

## Exposing locally: Cloudflare quick tunnel (testing)

For a same-day demo link without DNS:

```bash
cloudflared tunnel --url http://localhost:8787
# -> prints a https://<random>.trycloudflare.com URL; give that to the frontend as GAME_API_URL
```

Trade-offs: random URL per run, no custom domain, rate limits are Cloudflare's. Fine for testing;
the frontend must not hard-code the URL (config/env switch — see [`API.md`](./API.md)).

## Production-ish: named tunnel + domain

For the hackathon domain, use a **named** Cloudflare Tunnel routed to the origin:

1. Create the tunnel and a DNS route to it (Cloudflare dashboard, or `cloudflared tunnel create`
   + `cloudflared tunnel route dns <TUNNEL> <game.example.com>`), pointing the hostname at
   `http://localhost:8787` as the origin service. Wrangler/dashboard equivalents — exact commands
   live in [`ops/README.md`](../ops/README.md) (ops agent owns `ops/`).
2. Set `CORS_ORIGINS` to the frontend's origin(s) only (comma list) — don't ship `*` to prod.
3. Keep the server bound to localhost (`127.0.0.1`); the tunnel is the only ingress. Admin routes
   stay behind `ADMIN_TOKEN` — a public tunnel URL must never imply admin access without the token.
4. Verify: `curl https://<domain>/api/health`, then the full flow from the frontend ([`API.md`](./API.md)),
   then a discard (`DELETE`) check.

Either way: clips are ≤ 25 MiB, judging is async (202 + polling), so tunnel request timeouts are
not a concern for the long step — only `/topic` is synchronous (target ≤ 3 s).

## Tests & CI-shaped checks

```bash
npm test   # offline, no key needed: node --test over test/, server/, admin/, mock/, scripts/
```

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Server exits immediately complaining about `ADMIN_TOKEN` | Set a long random `ADMIN_TOKEN` (≥ 8 chars) in env/`.env`. |
| `ai_configured: false` on `/api/health` | No key found: set `OPENAI_API_KEY` or create `secrets/openai_api_key`. Mock always reports `true` (simulated). |
| Frontend gets CORS errors | Origin not in `CORS_ORIGINS` on the real backend (dev: unset/`*`, prod: exact origins). |
| `ffmpeg` errors / judging `error` results | Install ffmpeg and ensure it's on `PATH`; check the server log (keys/transcripts are never logged). |
| Tunnel URL changes every run | That's quick-tunnel behaviour — switch to a named tunnel for a stable domain. |
| Port already in use | Pick another `PORT` (mock default 8794 vs backend 8787 avoids the common clash). |
