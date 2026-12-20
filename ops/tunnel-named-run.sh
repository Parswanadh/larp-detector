#!/usr/bin/env bash
# Run the dedicated NAMED tunnel "larp-detector" -> http://127.0.0.1:${PORT:-8787}.
#
#   ops/tunnel-named-run.sh start | stop | status | foreground
# `foreground` runs cloudflared in the foreground (systemd main pid, no pid
# file written) — used by ops/systemd/larp-tunnel.service.
#
# Isolated on purpose: explicit --config (never ~/.cloudflared/config.yml), a
# throw-away HOME, its own credentials file (secrets/cloudflared-larp.json,
# git-ignored) and its own pid/log files. It NEVER touches other cloudflared
# processes (e.g. the owner's `nod` tunnel) and never uses `pkill -f`.
# Env: TUNNEL_HOSTNAME (default localhost.parswanadh.dev), PORT (default 8787),
#      TUNNEL_CREDENTIALS (default <repo>/secrets/cloudflared-larp.json).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOSTNAME_PUB="${TUNNEL_HOSTNAME:-localhost.parswanadh.dev}"
PORT="${PORT:-8787}"
CREDS="${TUNNEL_CREDENTIALS:-$ROOT/secrets/cloudflared-larp.json}"
RUN_DIR="$ROOT/data/cloudflared"; LOG="$ROOT/data/logs/tunnel-named.log"; PIDF="$RUN_DIR/tunnel.pid"
mkdir -p "$RUN_DIR" "$ROOT/data/logs"
generate_config() {
  local tid="$1"
  umask 077
  cat > "$RUN_DIR/larp.yml" <<YML
tunnel: $tid
credentials-file: $CREDS
ingress:
  - hostname: $HOSTNAME_PUB
    service: http://127.0.0.1:$PORT
  - service: http://127.0.0.1:$PORT
YML
}
cmd="${1:-status}"
alive() { [[ -f "$PIDF" ]] && kill -0 "$(cat "$PIDF")" 2>/dev/null; }
case "$cmd" in
  start)
    alive && { echo "already running (pid $(cat "$PIDF"))"; exit 0; }
    [[ -r "$CREDS" ]] || { echo "credentials file not readable: $CREDS" >&2; exit 1; }
    TID="$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.TunnelID||""))' "$CREDS")"
    [[ -n "$TID" ]] || { echo "TunnelID missing in credentials" >&2; exit 1; }
    generate_config "$TID"
    ISO_HOME="$(mktemp -d)"
    HOME="$ISO_HOME" setsid nohup cloudflared tunnel --config "$RUN_DIR/larp.yml" --no-autoupdate run >> "$LOG" 2>&1 &
    echo $! > "$PIDF"; sleep 4
    alive && echo "started pid $(cat "$PIDF") -> https://$HOSTNAME_PUB (log: data/logs/tunnel-named.log)" || { echo "failed to start, see $LOG" >&2; exit 1; } ;;
  stop)
    if alive; then kill "$(cat "$PIDF")"; rm -f "$PIDF"; echo stopped; else echo "not running"; fi ;;
  status)
    if alive; then echo "running pid $(cat "$PIDF") -> https://$HOSTNAME_PUB"; else echo "not running"; exit 1; fi ;;
  foreground)
    # systemd owns this process: no setsid/nohup, no pid file. Same isolation
    # as `start`: explicit --config + throw-away HOME (never ~/.cloudflared).
    [[ -r "$CREDS" ]] || { echo "credentials file not readable: $CREDS" >&2; exit 1; }
    TID="$(node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.TunnelID||""))' "$CREDS")"
    [[ -n "$TID" ]] || { echo "TunnelID missing in credentials" >&2; exit 1; }
    generate_config "$TID"
    ISO_HOME="$(mktemp -d)"
    CHILD=""
    cleanup() {
      [[ -n "$CHILD" ]] && kill "$CHILD" 2>/dev/null || true
      rm -rf "$ISO_HOME"
    }
    trap cleanup EXIT TERM INT
    echo "foreground tunnel -> https://$HOSTNAME_PUB (config: $RUN_DIR/larp.yml)"
    HOME="$ISO_HOME" cloudflared tunnel --config "$RUN_DIR/larp.yml" --no-autoupdate run &
    CHILD=$!
    STATUS=0
    wait "$CHILD" || STATUS=$?
    CHILD=""
    exit "$STATUS" ;;
  *) echo "usage: $0 start|stop|status|foreground" >&2; exit 2 ;;
esac
