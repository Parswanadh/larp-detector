# Named Cloudflare Tunnel — stable public hostname for the backend

For a real shareable URL (e.g. `https://api.example.com`) instead of the
per-run random `*.trycloudflare.com` URL from `ops/tunnel-quick.sh`.

> Done by the domain/account owner. These steps log in to **your** Cloudflare
> account and create DNS/routes in it — read them before running anything.

## What creates what (verified 2026-12-20 against Cloudflare docs)

- **`cloudflared`** (this machine's daemon) creates the tunnel, routes DNS to
  it, runs it, and can install it as a service. Docs:
  <https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/>
  (points public-app publishing at the Tunnel docs above it).
- **`wrangler`** is the CLI for Workers/Pages ("manage Worker projects"):
  <https://developers.cloudflare.com/workers/wrangler/> and command list at
  <https://developers.cloudflare.com/workers/wrangler/commands/>.
  - Wrangler **cannot** create a Tunnel, a tunnel DNS route
    (`cloudflared tunnel route dns …`), or arbitrary DNS records for you.
    Tunnel/DNS-route management is `cloudflared …` (or the dashboard/API).
    Do not expect `wrangler deploy` to publish this Node server either:
    the backend is a long-lived local process needing ffmpeg + SQLite
    (`server/index.js`), not a Worker.
  - Wrangler **can** deploy other pieces later, notably the frontend:
    `wrangler pages deploy <frontend-dir>` (Cloudflare Pages), after
    `wrangler login`. That is optional and separate from this tunnel.

## Prerequisites

- A domain whose DNS is hosted on Cloudflare (apex added to Cloudflare).
- `cloudflared` installed (`cloudflared --version`). Outbound UDP/TCP 7844 to
  Cloudflare must be reachable if the host is behind a restrictive firewall
  (connectivity pre-checks in the Tunnel docs).
- Local backend running and healthy on `http://127.0.0.1:8787`
  (`ops/start.sh`, then `curl http://127.0.0.1:8787/api/health`).
- `CORS_ORIGINS` in `.env` set to the frontend origin, e.g.
  `CORS_ORIGINS=https://play.example.com` (restart the server after changing).

## Steps (locally-managed tunnel + config file)

```bash
# 1. Log in — opens a browser; creates ~/.cloudflared/cert.pem (a credential!)
cloudflared tunnel login

# 2. Create the named tunnel (prints a UUID; keep it for step 4)
cloudflared tunnel create larp

# 3. Route DNS: creates a proxied CNAME api.<domain> -> <tunnel-id>.cfargotunnel.com
cloudflared tunnel route dns larp api.example.com

# 4. Config: copy the example and fill in UUID / credentials path / hostname
cp ops/cloudflared/config.example.yml ~/.cloudflared/config.yml
chmod 700 ~/.cloudflared
chmod 600 ~/.cloudflared/*.json ~/.cloudflared/cert.pem   # credentials: never commit
# edit ~/.cloudflared/config.yml: tunnel UUID, credentials-file, hostname api.example.com
cloudflared tunnel ingress validate --config ~/.cloudflared/config.yml
cloudflared tunnel ingress rule https://api.example.com/api/health --config ~/.cloudflared/config.yml

# 5. Run it (foreground for a first check)
cloudflared tunnel --config ~/.cloudflared/config.yml run larp
# then in another shell:
curl https://api.example.com/api/health
```

Config shape (`ops/cloudflared/config.example.yml`): one ingress rule
`api.example.com -> http://127.0.0.1:8787`, then the required catch-all
`service: http_status:404` (unmatched hosts/paths get a cloudflared 404
instead of falling through to some default origin).

### Run as a service (so it survives logout/reboot)

```bash
# Linux: installs cloudflared as a systemd service using ~/.cloudflared/config.yml
sudo cloudflared service install
sudo systemctl enable --now cloudflared
sudo systemctl status cloudflared
```

(Alternative on a non-systemd user setup: a user unit like
`ops/systemd/larp.service.example` but with
`ExecStart=.../cloudflared tunnel --config ~/.cloudflared/config.yml run larp`.)

## Size limits: our 25 MiB cap vs Cloudflare's

Cloudflare caps proxied **request body** size by plan — Free/Pro **100 MB**,
Business 200 MB, Enterprise up to 5 GB; larger bodies get a 413 at the edge.
Source (fetched 2026-12-20):
<https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413>
(see also the Workers limits table:
<https://developers.cloudflare.com/workers/platform/limits/>).

Our clips are capped server-side at **25 MiB** (`MAX_CLIP_BYTES`, game-api
contract), well under even the Free-plan 100 MB edge limit — so Cloudflare
will not be the thing rejecting clip uploads/files; the server's own 413
fires first. No tunnel config change is needed for upload size. Do not raise
`MAX_CLIP_BYTES` toward 100 MB without re-checking the plan limit.

## Security notes

- **Admin stays token-gated.** `/admin/` and admin `/api/*` routes require
  `Authorization: Bearer <ADMIN_TOKEN>` regardless of the tunnel. Never put
  the token in a URL, a frontend bundle, or a shared doc; rotate it per
  `ops/README.md`.
- **Optional hardening — Cloudflare Access:** put an Access application in
  front of `api.example.com/admin*` (Access → Applications → self-hosted app
  for that hostname+path) so only your identity reaches the admin UI at all.
  The Bearer token is still required after Access. Do **not** put the whole
  hostname behind Access: players must reach the public game routes
  anonymously.
- **Public game routes are open by design.** Anyone with the URL can create
  sessions and spend your OpenAI budget. Mitigations available at the edge:
  Cloudflare rate-limiting rules (Security → WAF → Rate limiting) on
  `/api/sessions*` per IP, and the server's own per-IP 120 req/min limit.
- **CORS:** set `CORS_ORIGINS` to exactly the frontend origin(s) before
  sharing; unset means `Access-Control-Allow-Origin: *` (contract default).
- **Origin stays private:** the server binds `127.0.0.1` only; the tunnel is
  outbound-only from this machine. There is no inbound port to firewall-open.
- **Credentials:** `~/.cloudflared/*.json` and `cert.pem` are account
  credentials. `chmod 600`, never commit (repo `.gitignore` covers
  `.cloudflared/`), never paste into issues/logs.

## Troubleshooting

- `curl https://api.example.com/api/health` 502 → tunnel up but origin down:
  check `ops/start.sh` is running and `data/logs/server.log`.
- 404 from cloudflared → hostname/path doesn't match any ingress rule (check
  the catch-all isn't shadowing, and the route in step 3 points at this tunnel).
- Wrong tunnel serving: `cloudflared tunnel list`, then
  `cloudflared tunnel info larp` (shows routes/connections).
- DNS not resolving → confirm the zone is active on Cloudflare (nameservers
  delegated) and step 3 targeted the right zone/hostname.
