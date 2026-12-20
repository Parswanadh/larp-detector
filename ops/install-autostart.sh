#!/usr/bin/env bash
# Install / remove / inspect the larp-detector systemd USER units.
#
#   ops/install-autostart.sh                  # --dry-run (DEFAULT): render + print plan, change nothing
#   ops/install-autostart.sh --dry-run [--target-dir DIR]
#   ops/install-autostart.sh --apply          # copy units to ~/.config/systemd/user/, daemon-reload, enable --now
#   ops/install-autostart.sh --uninstall      # disable units and remove the copies (rollback)
#   ops/install-autostart.sh status           # is-enabled / is-active for each unit
#
# Templates live in ops/systemd/ with a @REPO_ROOT@ placeholder; rendering
# substitutes this checkout's absolute path. No secret is ever inlined: the
# units reference the repo .env via EnvironmentFile only.
#
# This script NEVER runs `loginctl enable-linger`. Linger is a system-wide
# change owned by the operator:
#   sudo loginctl enable-linger "$USER"
# Without linger, user units start at login instead of at boot.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TEMPLATE_DIR="${SCRIPT_DIR}/systemd"
UNITS=(larp-server.service larp-tunnel.service larp-healthcheck.service larp-healthcheck.timer)
DEST_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/systemd/user"

MODE="dry-run"
TARGET_DIR=""

usage() {
  cat <<'EOF'
Usage:
  ops/install-autostart.sh [--dry-run] [--target-dir DIR]   render + print plan (default; changes nothing)
  ops/install-autostart.sh --apply                          install + enable units
  ops/install-autostart.sh --uninstall                      disable + remove installed units (rollback)
  ops/install-autostart.sh status                           show unit state

For start-at-boot without login (operator only, never run by this script):
  sudo loginctl enable-linger "$USER"
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) MODE="dry-run"; shift ;;
    --apply) MODE="apply"; shift ;;
    --uninstall) MODE="uninstall"; shift ;;
    status|--status) MODE="status"; shift ;;
    --target-dir)
      [[ $# -ge 2 ]] || { echo "install-autostart: --target-dir needs a value" >&2; exit 2; }
      TARGET_DIR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "install-autostart: unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

render_units() {
  local dest="$1"
  mkdir -p "${dest}"
  local escaped_root
  escaped_root="$(printf '%s' "${ROOT}" | sed 's/[&|\\]/\\&/g')"
  local unit
  for unit in "${UNITS[@]}"; do
    [[ -f "${TEMPLATE_DIR}/${unit}" ]] || { echo "install-autostart: template missing: ${TEMPLATE_DIR}/${unit}" >&2; return 1; }
    sed "s|@REPO_ROOT@|${escaped_root}|g" "${TEMPLATE_DIR}/${unit}" > "${dest}/${unit}.tmp"
    mv "${dest}/${unit}.tmp" "${dest}/${unit}"
  done
}

validate_units() {
  local dir="$1"
  if command -v systemd-analyze >/dev/null 2>&1; then
    local args=()
    local unit
    for unit in "${UNITS[@]}"; do args+=("${dir}/${unit}"); done
    echo "validate: systemd-analyze --user verify ${args[*]}"
    if systemd-analyze --user verify "${args[@]}" 2>&1; then
      echo "validate: OK"
    else
      echo "validate: FAILED (see output above)" >&2
      return 1
    fi
  else
    echo "validate: SKIP (systemd-analyze not found)"
  fi
}

print_linger_note() {
  cat <<EOF
NOTE (not run by this script): for start-at-boot without an interactive
login, the operator must enable linger once:
  sudo loginctl enable-linger ${USER:-<you>}
Without it, these user units start at login, not at boot.
EOF
}

print_plan() {
  local render_dir="$1"
  echo "larp-detector autostart — mode: ${MODE}"
  echo "repo:       ${ROOT}"
  echo "render dir: ${render_dir}"
  echo "dest dir:   ${DEST_DIR}"
  echo "units:"
  local unit
  for unit in "${UNITS[@]}"; do
    echo "  ${TEMPLATE_DIR}/${unit} -> ${DEST_DIR}/${unit}"
  done
}

case "${MODE}" in
  status)
    if ! command -v systemctl >/dev/null 2>&1; then
      echo "status: systemctl not found on this machine" >&2
      exit 1
    fi
    for unit in "${UNITS[@]}"; do
      enabled="$(systemctl --user is-enabled "${unit}" 2>/dev/null || echo "not-installed")"
      active="$(systemctl --user is-active "${unit}" 2>/dev/null || echo "inactive")"
      printf '%-28s enabled=%-14s active=%s\n' "${unit}" "${enabled}" "${active}"
    done
    print_linger_note
    ;;
  dry-run)
    if [[ -n "${TARGET_DIR}" ]]; then
      RENDER_DIR="${TARGET_DIR}"
    else
      RENDER_DIR="$(mktemp -d)"
      trap 'rm -rf "${RENDER_DIR}"' EXIT
    fi
    render_units "${RENDER_DIR}" || exit 1
    print_plan "${RENDER_DIR}"
    validate_units "${RENDER_DIR}" || exit 1
    for unit in "${UNITS[@]}"; do
      echo "--- rendered: ${RENDER_DIR}/${unit} ---"
      cat "${RENDER_DIR}/${unit}"
    done
    echo "would do on --apply (nothing has been changed):"
    echo "  mkdir -p ${DEST_DIR}"
    for unit in "${UNITS[@]}"; do echo "  cp ${RENDER_DIR}/${unit} ${DEST_DIR}/${unit}"; done
    echo "  systemctl --user daemon-reload"
    echo "  systemctl --user enable --now larp-server.service larp-tunnel.service"
    echo "  systemctl --user enable --now larp-healthcheck.timer"
    echo "rollback: ops/install-autostart.sh --uninstall"
    print_linger_note
    ;;
  apply)
    # Warn (never auto-stop) if the manual supervisor/tunnel still own the
    # port: systemd units would flap until the manual processes are stopped.
    if [[ -f "${ROOT}/data/logs/larp.pid" ]] && kill -0 "$(cat "${ROOT}/data/logs/larp.pid" 2>/dev/null)" 2>/dev/null; then
      echo "WARNING: a manually started ops/start.sh supervisor is running (data/logs/larp.pid)." >&2
      echo "WARNING: stop it first for a clean handover (ops/stop.sh); the unit will flap until then." >&2
    fi
    if [[ ! -r "${ROOT}/secrets/cloudflared-larp.json" ]]; then
      echo "WARNING: tunnel credentials not readable at secrets/cloudflared-larp.json; larp-tunnel.service will fail until they exist." >&2
    fi
    TMP_RENDER="$(mktemp -d)"
    trap 'rm -rf "${TMP_RENDER}"' EXIT
    render_units "${TMP_RENDER}" || exit 1
    validate_units "${TMP_RENDER}" || exit 1
    print_plan "${TMP_RENDER}"
    mkdir -p "${DEST_DIR}"
    for unit in "${UNITS[@]}"; do
      cp "${TMP_RENDER}/${unit}" "${DEST_DIR}/${unit}"
      echo "installed: ${DEST_DIR}/${unit}"
    done
    systemctl --user daemon-reload
    systemctl --user enable --now larp-server.service larp-tunnel.service
    systemctl --user enable --now larp-healthcheck.timer
    echo "done. Check: ops/install-autostart.sh status"
    echo "rollback: ops/install-autostart.sh --uninstall"
    print_linger_note
    ;;
  uninstall)
    echo "larp-detector autostart — mode: uninstall (rollback)"
    echo "dest dir: ${DEST_DIR}"
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user disable --now larp-server.service larp-tunnel.service larp-healthcheck.timer 2>/dev/null \
        || echo "note: some units were not installed/enabled; continuing"
    fi
    for unit in "${UNITS[@]}"; do
      if [[ -f "${DEST_DIR}/${unit}" ]]; then
        rm -f "${DEST_DIR}/${unit}"
        echo "removed: ${DEST_DIR}/${unit}"
      else
        echo "absent (skipped): ${DEST_DIR}/${unit}"
      fi
    done
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload || true
    fi
    echo "done. Manual (non-systemd) runs are untouched: ops/start.sh and"
    echo "ops/tunnel-named-run.sh still work exactly as before."
    echo "reinstall with: ops/install-autostart.sh --apply"
    ;;
  *)
    echo "install-autostart: internal error: unknown mode ${MODE}" >&2
    exit 2
    ;;
esac
