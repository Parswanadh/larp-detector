#!/usr/bin/env bash
# qa/post-merge/run.sh — repeatable post-merge regression pass against the REAL server.
# Usage: qa/post-merge/run.sh [BASE_URL] [TUNNEL_URL] [CACHE_DIR] [MEDIA_DIR]
# Env: ADMIN_TOKEN_FILE (default /home/parshu/projects/larp/secrets/admin_token),
#      OPENAI_API_KEY_FILE (default /home/parshu/projects/larp/secrets/openai_api_key)
# Nothing is hardcoded beyond those overridable defaults; the OpenAI key is passed
# to child node processes only via OPENAI_API_KEY_FILE and OPENAI_API_KEY is unset.
set -u
cd "$(dirname "$0")/../.." || exit 2
BASE_URL="${1:-${BASE_URL:-http://127.0.0.1:8787}}"
TUNNEL_URL="${2:-${TUNNEL_URL:-}}"
CACHE_DIR="${3:-${E2E_CACHE_DIR:-/tmp/opencode/e2e-cache}}"
MEDIA_DIR="${4:-${MEDIA_DIR:-$PWD/data/media}}"
export ADMIN_TOKEN_FILE="${ADMIN_TOKEN_FILE:-/home/parshu/projects/larp/secrets/admin_token}"
export OPENAI_API_KEY_FILE="${OPENAI_API_KEY_FILE:-/home/parshu/projects/larp/secrets/openai_api_key}"
LOG=qa/post-merge/logs; mkdir -p "$LOG"
ADMIN_TOKEN="$(cat "$ADMIN_TOKEN_FILE" 2>/dev/null || true)"
echo "== health before =="; curl -s "$BASE_URL/api/health"; echo

echo "== 1a e2e loopback $BASE_URL =="
env -u OPENAI_API_KEY BASE_URL="$BASE_URL" ADMIN_TOKEN="$ADMIN_TOKEN" OPENAI_API_KEY_FILE="$OPENAI_API_KEY_FILE" E2E_CACHE_DIR="$CACHE_DIR" node scripts/e2e.mjs 2>&1 | tee "$LOG/e2e-loopback.log"; echo "e2e-loopback exit=${PIPESTATUS[0]}"

if [ -n "$TUNNEL_URL" ]; then
  echo "== 1b e2e tunnel $TUNNEL_URL =="
  env -u OPENAI_API_KEY BASE_URL="$TUNNEL_URL" ADMIN_TOKEN="$ADMIN_TOKEN" OPENAI_API_KEY_FILE="$OPENAI_API_KEY_FILE" E2E_CACHE_DIR="$CACHE_DIR" node scripts/e2e.mjs 2>&1 | tee "$LOG/e2e-tunnel.log"; echo "e2e-tunnel exit=${PIPESTATUS[0]}"
fi

echo "== 2 security blackbox $BASE_URL =="
env -u OPENAI_API_KEY BASE_URL="$BASE_URL" ADMIN_TOKEN_FILE="$ADMIN_TOKEN_FILE" node qa/security/blackbox.mjs 2>&1 | tee "$LOG/blackbox.log"; echo "blackbox exit=${PIPESTATUS[0]}"

echo "== 3 loadtest N=8 concurrency=8 spoof-ips =="
env -u OPENAI_API_KEY node ops/loadtest.mjs --base "$BASE_URL" --sessions 8 --concurrency 8 --spoof-ips \
  --topic-clip "$CACHE_DIR/topic.webm" --larp-clip "$CACHE_DIR/expert.webm" --larp-clip "$CACHE_DIR/bluffer.webm" \
  --yes-spend-money --poll-timeout-ms 240000 --admin-token-file "$ADMIN_TOKEN_FILE" 2>&1 | tee "$LOG/loadtest.log"; echo "loadtest exit=${PIPESTATUS[0]}"

echo "== 3b stage + rate-bucket probes =="
env -u OPENAI_API_KEY BASE_URL="$BASE_URL" E2E_CACHE_DIR="$CACHE_DIR" node qa/post-merge/probes.mjs 2>&1 | tee "$LOG/probes.log"; echo "probes exit=${PIPESTATUS[0]}"

echo "== 4 cleanup check =="
echo "media dir: $MEDIA_DIR"; ls -la "$MEDIA_DIR" 2>&1 | tee "$LOG/media-ls.log"
echo "== health after =="; curl -s "$BASE_URL/api/health"; echo
echo "RUN.SH DONE"
