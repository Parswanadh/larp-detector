#!/usr/bin/env bash
# Post-deploy smoke check wrapper. All logic lives in ops/live-verify.mjs.
#   ops/live-verify.sh [--base URL] [--loopback URL] [--admin-token-file F]
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "${SCRIPT_DIR}/live-verify.mjs" "$@"
