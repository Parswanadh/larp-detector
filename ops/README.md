# ops/ — running and exposing the backend

Everything here is for the **local Node server** (`server/index.js`, bound to
`127.0.0.1`, default port 8787) and for publishing it via Cloudflare Tunnel.
Nothing in this directory is imported by the server.

## Run order

```bash
# 0. One-time setup
cp .env.example .env          # then edit: ADMIN_TOKEN (random, >=16 chars), PORT, CORS_ORIGINS
chmod 600 .env
mkdir -p secrets data/logs && chmod 700 secrets
# OpenAI key: either OPENAI_API_KEY=... in .env, or:
printf '%s' "$OPENAI_API_KEY" > secrets/openai_api_key && chmod 600 secrets/openai_api_key

# 1. Preflight — Node>=24, ffmpeg/ffprobe+libopus, cloudflared, tokens, perms, port free
node ops/check-env.mjs        # add --allow-missing-openai for mock-only runs; --json for machines

# 2. Start the real server (foreground supervisor, auto-restart with backoff)
ops/start.sh                  # logs -> data/logs/server.log, supervisor pid -> data/logs/larp.pid, node pid -> data/logs/node.pid
#    stop later with: ops/stop.sh

# 3a. No tunnel: play locally at http://127.0.0.1:8787
# 3b. Quick public URL for testing (random trycloudflare host, dies with Ctrl-C):
ops/tunnel-quick.sh

# 3c. Stable public domain (account-owner steps):
#     see ops/tunnel-named.md

# 4. Optional: load-test the public flow (default target: local mock)
npm run mock:game                                  # in another terminal
node ops/loadtest.mjs --sessions 20 --concurrency 5
```

## What each file does

| File | Purpose |
|---|---|
| `check-env.mjs` | Preflight checklist (see header comment). Exit ≠ 0 if any ✗. Never prints secret values — the OpenAI key is reported only as present/absent, length, and `starts-with-sk-: yes/no`. `--mock`/`--allow-missing-openai` downgrades a missing key to a warning. |
| `check-env.test.mjs` | Offline unit tests with injected env/fs/command fakes. |
| `start.sh` | Loads `.env`, runs check-env (skip with `SKIP_CHECK=1`), then supervises `node --env-file-if-exists=.env server/index.js` in a restart loop with capped backoff (1s→30s, reset after 60s uptime). Appends server output to `data/logs/server.log`; writes supervisor pid to `data/logs/larp.pid` and the current node child pid to `data/logs/node.pid` (rewritten on every restart — use `node.pid` for server-process monitoring). |
| `stop.sh` | SIGTERMs only the pids recorded in `larp.pid`/`node.pid` (10s grace, then SIGKILL; never `pkill -f`); the supervisor in turn stops the server. |
| `tunnel-quick.sh` | `cloudflared tunnel --url http://127.0.0.1:$PORT` (trycloudflare). Polls cloudflared's log, prints the discovered public URL + sharing reminders. |
| `tunnel-named.md` | Step-by-step **named** tunnel on your own domain, incl. what Wrangler can/cannot do, the 100 MB (Free/Pro) proxied-body limit vs our 25 MiB clip cap, and security notes. |
| `cloudflared/config.example.yml` | Named-tunnel ingress config template (`api.<domain>` → `127.0.0.1:8787`, 404 fallback). |
| `systemd/larp.service.example` | User unit that runs `ops/start.sh` under systemd (`systemctl --user`). |
| `systemd/larp-server.service` / `larp-tunnel.service` / `larp-healthcheck.{service,timer}` + `install-autostart.sh` / `healthcheck.sh` | Opt-in autostart after reboot: templates rendered (absolute paths, `EnvironmentFile` referenced, no secrets inlined) by `ops/install-autostart.sh` (default `--dry-run`; `--apply`/`--uninstall`/`status`). See `docs/OPS-AUTOSTART.md`. Nothing is installed by default. |
| `live-verify.sh` / `live-verify.mjs` | Post-deploy smoke: health, pages + CSP, random scenario, pooled session-create ≤300 ms, streaming `speak` TTFB loopback-vs-public, optional `/api/admin/latency` p50/p90 via `--admin-token-file`. |
| `latency-check.mjs --admin-token-file F` | Reads the server's own `GET /api/admin/latency` rolling metrics (no clip runs) and evaluates `latency-budgets.json` against matching server steps. |
| `loadtest.mjs` / `loadtest.test.mjs` | Public-flow load test with per-step latency percentiles + error rates (below). |

## Load test

```bash
node ops/loadtest.mjs --base URL --sessions N --concurrency C [--clip FILE] [--poll-timeout-ms N]
```

- Drives `GET /scenarios/random → POST /sessions → POST /topic → POST /submit →
  poll /result → DELETE` per session, uploads a tiny ffmpeg-generated dummy
  webm (or `--clip FILE`), and prints n/min/p50/p95/p99/max/mean per step plus
  `time-to-result` (submit → done) and error counts.
- **Default target is the local mock** (`npm run mock:game`, base
  `http://127.0.0.1:8787`). A non-localhost `--base` (or `--real`) is treated
  as the real backend and **refuses to run without `--yes-spend-money`** —
  every session there costs real transcription/judge API calls.

## Rotating secrets

**ADMIN_TOKEN** (protects `/admin` + admin API):

```bash
openssl rand -hex 32                       # generate a new random token
# put it in .env:  ADMIN_TOKEN=<new value>
ops/stop.sh && ops/start.sh                # restart to pick it up
# Tell admins the new token out-of-band. Old token stops working immediately.
```

**OpenAI API key:**

```bash
# 1. Create/rotate a key in the OpenAI dashboard, then either:
#    a) set OPENAI_API_KEY=<new> in .env (env wins), or
#    b) replace the file:  printf '%s' '<new>' > secrets/openai_api_key && chmod 600 secrets/openai_api_key
# 2. Restart:  ops/stop.sh && ops/start.sh
# 3. Verify WITHOUT printing it:  node ops/check-env.mjs   (shows length + sk- prefix only)
# 4. Revoke the old key in the dashboard once the new one is confirmed working.
```

Never commit `.env` or `secrets/` (both git-ignored; check-env verifies),
never paste either into issues, PRs, logs, or chat.

## Troubleshooting

| Symptom | Check |
|---|---|
| `start.sh` exits at preflight | Fix each ✗ line from `node ops/check-env.mjs`. Mock-only? `--allow-missing-openai` (or `SKIP_CHECK=1 ops/start.sh`, not recommended). |
| `PORT is already in use` | `ss -ltnp | grep :8787` — stop the other process or change `PORT` in `.env` (tunnel scripts read it too). |
| Server up but `/api/health` 502 through tunnel | Origin down or wrong port: `curl http://127.0.0.1:8787/api/health` locally; read `data/logs/server.log`. |
| Browser gets CORS errors via tunnel | Set `CORS_ORIGINS=https://<frontend-origin>` in `.env`, restart (see `tunnel-quick.sh` banner). |
| 413 on clip upload | A body > 25 MiB is rejected by our server by design. Cloudflare's edge limit (100 MB Free/Pro) is not the culprit — see `tunnel-named.md`. |
| Clip uploads 415/422 | Wrong `Content-Type` (must be a contract-listed audio/video mime, raw body, not multipart) or no intelligible speech — that is the game flow, not ops. |
| Quick-tunnel URL changed / died | Expected: trycloudflare URLs are per-run. Use a named tunnel for a stable host (`tunnel-named.md`). |
| `cloudflared` permission/auth errors | `cloudflared tunnel login` writes `~/.cloudflared/cert.pem`; keep it `chmod 600`, and re-run login if it belongs to the wrong account. |
| Loadtest refuses to run | Non-local/real target needs `--yes-spend-money` on purpose. For the mock, make sure `npm run mock:game` is running and `--base` matches its port. |

Logs: server → `data/logs/server.log` (appended by `start.sh`), quick tunnel
→ `data/logs/tunnel-quick.log`, detached supervisor → journal if using the
systemd unit. `data/` is git-ignored; rotate/delete logs freely.
