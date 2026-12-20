#!/usr/bin/env bash
# Build the external React/Vite frontend and host it from this server.
#
#   ops/frontend.sh build [--src <fork dir>] [--ref <git ref>] [--out <dir>]
#   ops/frontend.sh status [--dir <built dist dir>]
#
# build: builds shared + client from --src (default $FRONTEND_SRC, else
# /home/parshu/projects/frontend-fork) with VITE_GAME_API_URL=/ so the client
# calls the SAME origin it is served from (the client does
# `(import.meta.env.VITE_GAME_API_URL || 'http://localhost:8794').replace(/\/+$/,'')`
# — "/" is truthy, strips to "", and `${base}/api/...` becomes `/api/...`;
# an empty value would fall back to the mock URL, so never pass empty).
# Output goes to data/frontend/<timestamp>/ (git-ignored) and the
# data/frontend/current symlink is repointed at it. Then start the server with
# FRONTEND_DIR=<that dir> (or .../data/frontend/current).
#
# --ref: verifies the ref exists in --src and that --src is already checked
# out at it; this script never checks out / mutates the source repo itself
# (use a throwaway worktree of the fork for building). See docs/FRONTEND-HOSTING.md.
#
# One build at a time: an flock(1) on data/frontend/.build.lock serializes
# builds on this shared machine (15 GB RAM, NODE_OPTIONS caps the heap).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEFAULT_SRC="/home/parshu/projects/frontend-fork"

usage() {
  cat <<'EOF'
Usage:
  ops/frontend.sh build [--src <fork dir>] [--ref <git ref>] [--out <dir>]
  ops/frontend.sh status [--dir <built dist dir>]

build   Build shared + client (VITE_GAME_API_URL=/ for same-origin hosting)
        into data/frontend/<timestamp>/ and repoint data/frontend/current.
        --src   Frontend repo checkout to build (default: $FRONTEND_SRC or
                /home/parshu/projects/frontend-fork). Must already have
                node_modules installed.
        --ref   Git ref --src must already be checked out at (verified only;
                this script never checks out or mutates the source repo).
        --out   Output dir (default: <repo>/data/frontend/<timestamp>/).
status  Print FRONTEND_DIR, build time and bundle size for --dir, else
        $FRONTEND_DIR, else <repo>/data/frontend/current.
EOF
}

abs_path() {
  # Print an absolute version of $1 (relative to cwd) without requiring it to exist.
  case "$1" in
    /*) printf '%s' "$1" ;;
    *) printf '%s/%s' "$(pwd)" "$1" ;;
  esac
}

cmd_status() {
  local dir=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --dir) [[ $# -ge 2 ]] || { echo "frontend.sh: --dir needs a value" >&2; exit 2; }; dir="$2"; shift 2 ;;
      -h|--help) usage; return 0 ;;
      *) echo "frontend.sh: unknown status argument: $1" >&2; usage >&2; exit 2 ;;
    esac
  done
  if [[ -z "${dir}" ]]; then
    dir="${FRONTEND_DIR:-${REPO_ROOT}/data/frontend/current}"
  fi
  dir="$(abs_path "${dir}")"
  echo "FRONTEND_DIR=${dir}"
  if [[ ! -d "${dir}" ]]; then
    echo "exists=no"
    echo "build_time="
    echo "bundle_size_bytes="
    return 0
  fi
  echo "exists=yes"
  local index_file="${dir}/index.html"
  local stat_fmt=""
  if [[ -f "${index_file}" ]]; then
    stat_fmt="$(stat -c '%y' "${index_file}" 2>/dev/null || stat -f '%Sm' "${index_file}" 2>/dev/null || true)"
  fi
  echo "build_time=${stat_fmt}"
  local bytes=""
  # -L: --dir is usually the `current` symlink; count the bundle, not the link.
  bytes="$(du -sbL "${dir}" 2>/dev/null | cut -f1 || true)"
  if [[ -z "${bytes}" || "${bytes}" = "0" ]]; then
    bytes="$(du -skL "${dir}" 2>/dev/null | cut -f1 | awk '{print $1 * 1024}' || true)"
  fi
  echo "bundle_size_bytes=${bytes}"
  local entries=""
  entries="$(find "${dir}/assets" -type f 2>/dev/null | wc -l | tr -d ' ')"
  echo "asset_files=${entries}"
}

cmd_build() {
  local src="" ref="" out=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --src) [[ $# -ge 2 ]] || { echo "frontend.sh: --src needs a value" >&2; exit 2; }; src="$2"; shift 2 ;;
      --ref) [[ $# -ge 2 ]] || { echo "frontend.sh: --ref needs a value" >&2; exit 2; }; ref="$2"; shift 2 ;;
      --out) [[ $# -ge 2 ]] || { echo "frontend.sh: --out needs a value" >&2; exit 2; }; out="$2"; shift 2 ;;
      -h|--help) usage; return 0 ;;
      *) echo "frontend.sh: unknown build argument: $1" >&2; usage >&2; exit 2 ;;
    esac
  done

  if [[ -z "${src}" ]]; then
    src="${FRONTEND_SRC:-${DEFAULT_SRC}}"
  fi
  src="$(abs_path "${src}")"
  [[ -f "${src}/client/package.json" ]] || { echo "frontend.sh: --src ${src} has no client/package.json" >&2; exit 1; }
  [[ -f "${src}/shared/package.json" ]] || { echo "frontend.sh: --src ${src} has no shared/package.json" >&2; exit 1; }
  [[ -d "${src}/node_modules" ]] || {
    echo "frontend.sh: ${src}/node_modules is missing. Install deps in the source checkout first (or symlink them in), e.g.:" >&2
    echo "  (cd \"${src}\" && npm ci)" >&2
    exit 1
  }

  if [[ -n "${ref}" ]]; then
    local want head=""
    want="$(git -C "${src}" rev-parse --verify "${ref}^{commit}" 2>/dev/null || true)"
    [[ -n "${want}" ]] || { echo "frontend.sh: --ref ${ref} not found in ${src}" >&2; exit 1; }
    head="$(git -C "${src}" rev-parse HEAD 2>/dev/null || true)"
    if [[ "${head}" != "${want}" ]]; then
      echo "frontend.sh: --src is at ${head:-<unknown>}, not --ref ${ref} (${want})." >&2
      echo "This script never checks out the source repo. Check out the ref in your throwaway worktree first, then re-run with --src pointing at it." >&2
      exit 1
    fi
  fi

  local stamp=""
  stamp="$(date +%Y%m%d%H%M%S)"
  if [[ -z "${out}" ]]; then
    out="${REPO_ROOT}/data/frontend/${stamp}"
  else
    out="$(abs_path "${out}")"
  fi
  local frontend_root="${REPO_ROOT}/data/frontend"
  mkdir -p "${frontend_root}"

  # One build at a time on this shared machine.
  exec 9>"${frontend_root}/.build.lock"
  if command -v flock >/dev/null 2>&1; then
    flock 9
  fi

  echo "frontend.sh: building shared + client from ${src}"
  echo "frontend.sh: VITE_GAME_API_URL=/ (same-origin), NODE_OPTIONS=--max-old-space-size=1536"
  npm --prefix "${src}" run build --workspace=shared
  VITE_GAME_API_URL="/" VITE_SERVER_URL="" NODE_OPTIONS="--max-old-space-size=1536" \
    npm --prefix "${src}" run build --workspace=client

  local dist="${src}/client/dist"
  [[ -f "${dist}/index.html" ]] || { echo "frontend.sh: build produced no ${dist}/index.html" >&2; exit 1; }

  mkdir -p "${out}"
  cp -R "${dist}/." "${out}/"
  [[ -f "${out}/index.html" ]] || { echo "frontend.sh: ${out}/index.html missing after copy" >&2; exit 1; }

  # Repoint `current` (relative when --out is under data/frontend/).
  ln -sfn "${out}" "${frontend_root}/current"

  echo "frontend.sh: built ${out}"
  echo "FRONTEND_DIR=${out}"
  echo "current -> ${out}"
  cmd_status --dir "${out}"
}

main() {
  local cmd="${1:-}"
  case "${cmd}" in
    build) shift; cmd_build "$@" ;;
    status) shift; cmd_status "$@" ;;
    -h|--help|help) usage ;;
    *) echo "frontend.sh: expected 'build' or 'status'" >&2; usage >&2; exit 2 ;;
  esac
}

main "$@"
