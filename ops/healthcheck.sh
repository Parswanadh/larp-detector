#!/usr/bin/env bash
# Loopback healthcheck for the systemd timer (ops/systemd/larp-healthcheck.*).
# Curls /api/health; counts CONSECUTIVE failures in
# data/logs/healthcheck.failures; on reaching HEALTH_FAIL_THRESHOLD
# (default 3) it restarts larp-server.service via systemctl --user and
# resets the counter. Success resets the counter.
# Env: HEALTH_URL (default http://127.0.0.1:${PORT:-8787}/api/health),
#      HEALTH_FAIL_THRESHOLD (default 3), HEALTH_STATE_FILE (override).
# Never prints secrets; only PORT (from EnvironmentFile) is used.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

URL="${HEALTH_URL:-http://127.0.0.1:${PORT:-8787}/api/health}"
THRESHOLD="${HEALTH_FAIL_THRESHOLD:-3}"
STATE_FILE="${HEALTH_STATE_FILE:-${REPO_ROOT}/data/logs/healthcheck.failures}"

case "${THRESHOLD}" in
  ''|*[!0-9]*) THRESHOLD=3 ;;
esac
if [[ "${THRESHOLD}" -lt 1 ]]; then THRESHOLD=3; fi

mkdir -p "$(dirname "${STATE_FILE}")"

if curl -fsS --max-time 5 "${URL}" >/dev/null 2>&1; then
  rm -f "${STATE_FILE}"
  exit 0
fi

COUNT=0
if [[ -f "${STATE_FILE}" ]]; then
  COUNT="$(tr -d '[:space:]' < "${STATE_FILE}" 2>/dev/null || true)"
  case "${COUNT}" in ''|*[!0-9]*) COUNT=0 ;; esac
fi
COUNT=$((COUNT + 1))
printf '%s' "${COUNT}" > "${STATE_FILE}"
echo "healthcheck: ${URL} failed (${COUNT}/${THRESHOLD} consecutive)" >&2

if [[ "${COUNT}" -ge "${THRESHOLD}" ]]; then
  rm -f "${STATE_FILE}"
  echo "healthcheck: restarting larp-server.service (systemctl --user) ..." >&2
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user restart larp-server.service
  else
    echo "healthcheck: systemctl not found; cannot restart server" >&2
    exit 1
  fi
fi
exit 1
