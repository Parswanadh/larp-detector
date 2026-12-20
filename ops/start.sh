#!/usr/bin/env bash
# Start the real backend in the foreground with an auto-restart loop (backoff).
# Writes the supervisor PID to data/logs/larp.pid and appends server output to
# data/logs/server.log (data/ is git-ignored). Never prints a secret.
# Stop it with ops/stop.sh (or Ctrl-C / SIGTERM).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

# Load .env for shell-visible values (PORT). The server itself re-reads .env via
# --env-file-if-exists. Values are never echoed.
if [[ -f .env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi
PORT="${PORT:-8787}"

LOG_DIR="data/logs"
PID_FILE="${LOG_DIR}/larp.pid"
LOG_FILE="${LOG_DIR}/server.log"
mkdir -p "${LOG_DIR}" data

if [[ -f "${PID_FILE}" ]] && kill -0 "$(cat "${PID_FILE}")" 2>/dev/null; then
  echo "start.sh: already running (pid $(cat "${PID_FILE}")); stop it with ops/stop.sh" >&2
  exit 1
fi

if [[ "${SKIP_CHECK:-}" != "1" ]]; then
  echo "start.sh: running preflight (ops/check-env.mjs) ..."
  node ops/check-env.mjs
fi

echo $$ > "${PID_FILE}"

CHILD=""
STOPPING=0
on_signal() {
  STOPPING=1
  if [[ -n "${CHILD}" ]] && kill -0 "${CHILD}" 2>/dev/null; then
    kill -TERM "${CHILD}" 2>/dev/null || true
  fi
}
trap on_signal TERM INT

BACKOFF=1
echo "start.sh: supervisor pid $$, PORT=${PORT}, log ${LOG_FILE} (stop: ops/stop.sh)"
while [[ "${STOPPING}" -eq 0 ]]; do
  STARTED=$SECONDS
  # Server output goes to the log file only; stdout of the supervisor stays quiet
  # apart from lifecycle lines (no env values, no keys).
  node --env-file-if-exists=.env server/index.js >> "${LOG_FILE}" 2>&1 &
  CHILD=$!
  STATUS=0
  wait "${CHILD}" || STATUS=$?
  CHILD=""
  [[ "${STOPPING}" -eq 1 ]] && break
  RAN_FOR=$((SECONDS - STARTED))
  if [[ "${RAN_FOR}" -ge 60 ]]; then BACKOFF=1; fi
  echo "start.sh: server exited (status ${STATUS}) after ${RAN_FOR}s; restarting in ${BACKOFF}s ..." >&2
  sleep "${BACKOFF}"
  BACKOFF=$((BACKOFF * 2))
  [[ "${BACKOFF}" -gt 30 ]] && BACKOFF=30
done

rm -f "${PID_FILE}"
echo "start.sh: stopped."
