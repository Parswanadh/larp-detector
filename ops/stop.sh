#!/usr/bin/env bash
# Stop the backend started by ops/start.sh (via its supervisor PID file).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

PID_FILE="data/logs/larp.pid"
if [[ ! -f "${PID_FILE}" ]]; then
  echo "stop.sh: no pid file at ${PID_FILE} — nothing to stop."
  exit 0
fi

PID="$(cat "${PID_FILE}")"
if ! kill -0 "${PID}" 2>/dev/null; then
  echo "stop.sh: pid ${PID} is not running; removing stale pid file."
  rm -f "${PID_FILE}"
  exit 0
fi

echo "stop.sh: sending SIGTERM to supervisor pid ${PID} ..."
kill -TERM "${PID}"
for _ in $(seq 1 50); do
  kill -0 "${PID}" 2>/dev/null || break
  sleep 0.2
done
if kill -0 "${PID}" 2>/dev/null; then
  echo "stop.sh: supervisor did not exit in 10s; sending SIGKILL."
  kill -KILL "${PID}" 2>/dev/null || true
fi
rm -f "${PID_FILE}"
echo "stop.sh: stopped."
