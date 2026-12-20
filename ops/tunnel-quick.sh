#!/usr/bin/env bash
# Quick (trycloudflare) tunnel for testing: exposes the LOCAL server publicly
# at a random *.trycloudflare.com URL that changes on every run.
# Requires the local server already running (ops/start.sh). Ctrl-C to stop.
# NOTE: this publishes the server to the internet — see reminders below.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

if ! command -v cloudflared >/dev/null 2>&1; then
  echo "tunnel-quick.sh: cloudflared not found on PATH. Install: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/" >&2
  exit 1
fi

PORT="${PORT:-8787}"
if [[ -f .env ]]; then
  ENV_PORT="$(grep -E '^PORT=' .env | tail -n 1 | cut -d= -f2- || true)"
  [[ -n "${ENV_PORT}" ]] && PORT="${ENV_PORT}"
fi

URL="http://127.0.0.1:${PORT}"
mkdir -p data/logs
LOG_FILE="data/logs/tunnel-quick.log"
: > "${LOG_FILE}"

if ! curl -fsS --max-time 3 "${URL}/api/health" >/dev/null 2>&1; then
  echo "WARNING: ${URL}/api/health did not answer. Is the server running? Start it first: ops/start.sh" >&2
  echo "Continuing anyway — cloudflared will 502 until the origin is up." >&2
fi

cat >&2 <<EOF
tunnel-quick.sh: starting quick tunnel -> ${URL}
Reminders before you share the URL:
  * /admin (and all /api admin routes) still need Authorization: Bearer <ADMIN_TOKEN>.
    The token protects admin; NEVER share the token itself.
  * Public game routes (/api/scenarios/random, /api/sessions...) are OPEN to anyone
    with the URL — anyone can burn your OpenAI API budget. Share narrowly, stop promptly.
  * Set CORS_ORIGINS in .env to your frontend's origin BEFORE sharing, e.g.
      CORS_ORIGINS=https://your-frontend.example
    (restart the server after changing it; unset = server sends "*" per contract).
  * The public URL changes every run. For a stable domain use ops/tunnel-named.md.
EOF

# ISOLATION (important): a quick tunnel must NOT read ~/.cloudflared. If that folder holds a
# config.yml/credentials for a NAMED tunnel, cloudflared silently loads them and the quick tunnel
# joins that named tunnel as an extra connector (misrouting that tunnel's traffic, and no public
# trycloudflare URL works). Run with a throwaway HOME and an explicit empty config instead.
ISO_HOME="$(mktemp -d)"
trap 'rm -rf "${ISO_HOME}"' EXIT
: > "${ISO_HOME}/empty-config.yml"
HOME="${ISO_HOME}" cloudflared tunnel --config "${ISO_HOME}/empty-config.yml" --url "${URL}" > >(tee "${LOG_FILE}") 2>&1 &
CF_PID=$!
trap 'kill "${CF_PID}" 2>/dev/null || true' TERM INT EXIT

# Poll the log for the discovered public URL and announce it once.
PUBLIC_URL=""
for _ in $(seq 1 120); do
  kill -0 "${CF_PID}" 2>/dev/null || break
  PUBLIC_URL="$(grep -Eo 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' "${LOG_FILE}" | head -n 1 || true)"
  [[ -n "${PUBLIC_URL}" ]] && break
  sleep 0.5
done

if [[ -n "${PUBLIC_URL}" ]]; then
  cat <<EOF

========================================================================
PUBLIC URL: ${PUBLIC_URL}
  game API : ${PUBLIC_URL}/api/scenarios/random
  admin UI : ${PUBLIC_URL}/admin/   (Bearer ADMIN_TOKEN required — do not share it)
  health   : ${PUBLIC_URL}/api/health
Reminder: public game routes are open; CORS_ORIGINS should be set to the
frontend origin. Press Ctrl-C to close the tunnel.
========================================================================
EOF
else
  echo "tunnel-quick.sh: no trycloudflare URL appeared yet — watch ${LOG_FILE} (cloudflared may still be starting)." >&2
fi

wait "${CF_PID}" || true
echo "tunnel-quick.sh: tunnel closed."
