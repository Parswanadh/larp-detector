#!/usr/bin/env bash
# Stop the backend started by ops/start.sh.
# Kills ONLY the pids recorded in data/logs/larp.pid (bash supervisor) and
# data/logs/node.pid (current node child, if present) — never pkill -f or
# pattern matching, so unrelated processes are untouched.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

PID_FILE="data/logs/larp.pid"
NODE_PID_FILE="data/logs/node.pid"

read_pid() {
  local file="$1"
  [[ -f "${file}" ]] || return 1
  local pid
  pid="$(cat "${file}" 2>/dev/null | tr -d '[:space:]')"
  [[ "${pid}" =~ ^[0-9]+$ ]] || return 1
  echo "${pid}"
}

SUP_PID="$(read_pid "${PID_FILE}" || true)"
NODE_PID="$(read_pid "${NODE_PID_FILE}" || true)"

if [[ -z "${SUP_PID}" && -z "${NODE_PID}" ]]; then
  echo "stop.sh: no pid file at ${PID_FILE} / ${NODE_PID_FILE} — nothing to stop."
  rm -f "${PID_FILE}" "${NODE_PID_FILE}"
  exit 0
fi

alive() { [[ -n "$1" ]] && kill -0 "$1" 2>/dev/null; }

wait_dead() {
  local pid="$1" tries="${2:-50}"
  for _ in $(seq 1 "${tries}"); do
    alive "${pid}" || return 0
    sleep 0.2
  done
  alive "${pid}" && return 1 || return 0
}

# 1) SIGTERM the supervisor; its trap forwards SIGTERM to the node child.
if alive "${SUP_PID}"; then
  echo "stop.sh: sending SIGTERM to supervisor pid ${SUP_PID} ..."
  kill -TERM "${SUP_PID}" 2>/dev/null || true
  if ! wait_dead "${SUP_PID}" 50; then
    echo "stop.sh: supervisor did not exit in 10s; sending SIGKILL."
    kill -KILL "${SUP_PID}" 2>/dev/null || true
    wait_dead "${SUP_PID}" 25 || true
  fi
else
  [[ -n "${SUP_PID}" ]] && echo "stop.sh: supervisor pid ${SUP_PID} is not running; removing stale pid file."
fi

# 2) If the node child outlived the supervisor (or there was no supervisor),
#    stop exactly that recorded pid — and only that pid.
if [[ -n "${NODE_PID}" && "${NODE_PID}" != "${SUP_PID}" ]] && alive "${NODE_PID}"; then
  echo "stop.sh: sending SIGTERM to node pid ${NODE_PID} ..."
  kill -TERM "${NODE_PID}" 2>/dev/null || true
  if ! wait_dead "${NODE_PID}" 50; then
    echo "stop.sh: node pid ${NODE_PID} did not exit in 10s; sending SIGKILL."
    kill -KILL "${NODE_PID}" 2>/dev/null || true
    wait_dead "${NODE_PID}" 25 || true
  fi
fi

rm -f "${PID_FILE}" "${NODE_PID_FILE}"
echo "stop.sh: stopped."
