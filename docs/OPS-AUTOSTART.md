# Autostart (systemd user units) + post-deploy smoke

Operator guide for surviving a reboot. Everything here is **opt-in**: the
installer defaults to `--dry-run` and changes nothing until `--apply` is run
by a human. Nothing in this change installs, enables, or starts any unit.

## Today vs after installing

| | Today (manual) | After `--apply` |
|---|---|---|
| Server (`:8787`) | `ops/start.sh` in a terminal / detached; dies at reboot & logout | `larp-server.service` restarts it on failure; `systemctl --user` owns it |
| Named tunnel (`localhost.parswanadh.dev`) | `ops/tunnel-named-run.sh start`; dies at reboot & logout | `larp-tunnel.service` (foreground runner, systemd owns the pid) |
| Hung-but-running server | Nobody notices | `larp-healthcheck.timer` (60 s) curls loopback `/api/health`; after 3 consecutive failures it restarts `larp-server.service` |
| At boot, before anyone logs in | Nothing runs | Units start **only if linger is enabled** (see below); otherwise they start at login |
| Logs | `data/logs/server.log`, `data/logs/tunnel-named.log` | Same files, plus `journalctl --user -u larp-server -u larp-tunnel -u larp-healthcheck` |

**The one decision for the user:** run `--apply` (with linger for true
boot-time start) or keep the manual `ops/start.sh` workflow. Both keep
working; systemd ownership and manual ownership of port 8787 must not be
mixed — stop the manual processes before applying.

## Install (exact commands)

```bash
# 1. Inspect first — renders the units for THIS checkout into a temp dir,
#    validates them with `systemd-analyze --user verify`, prints the plan
#    and the rendered units. Changes nothing.
ops/install-autostart.sh                 # --dry-run is the default

# 2. Hand over cleanly: stop the manually started server + tunnel first
#    (the installer warns about this but never stops anything itself).
ops/stop.sh
ops/tunnel-named-run.sh stop

# 3. Install + enable (copies units to ~/.config/systemd/user/, then
#    `systemctl --user daemon-reload` + `enable --now`).
ops/install-autostart.sh --apply

# 4. For start-at-boot without an interactive login, the OPERATOR runs
#    (the installer never runs this for you — it is a system-wide change):
sudo loginctl enable-linger "$USER"

# 5. Verify.
ops/install-autostart.sh status
ops/live-verify.sh                       # post-deploy smoke (below)
```

## Files

| File | Purpose |
|---|---|
| `ops/systemd/larp-server.service` | Template: `ops/start.sh` supervisor, `Restart=on-failure`, `After=network-online.target`, `EnvironmentFile=-<repo>/.env` (referenced, never inlined), `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict` + `ReadWritePaths=<repo>/data`, `MemoryMax=1G` |
| `ops/systemd/larp-tunnel.service` | Template: `ops/tunnel-named-run.sh foreground`, same sandboxing (`ReadWritePaths=<repo>/data/cloudflared <repo>/data/logs`), `MemoryMax=256M` |
| `ops/systemd/larp-healthcheck.service` + `.timer` | Oneshot every 60 s running `ops/healthcheck.sh`; `HEALTH_FAIL_THRESHOLD=3` consecutive loopback `/api/health` failures restart `larp-server.service` |
| `ops/healthcheck.sh` | Counter in `data/logs/healthcheck.failures`; prints no secrets |
| `ops/install-autostart.sh` | `--dry-run` (default) / `--apply` / `--uninstall` / `status`; renders `@REPO_ROOT@` → this checkout's absolute path |
| `ops/live-verify.sh` (+ `.mjs`) | Post-deploy smoke check (below) |
| `ops/tunnel-named-run.sh foreground` | New mode: same isolation as `start` (explicit `--config data/cloudflared/larp.yml`, throw-away `HOME`, own credentials) but foreground for systemd — no pid file, never reads `~/.cloudflared/config.yml` |

Notes:

- `ProtectHome` is deliberately **not** set: the checkout lives under
  `$HOME`, which `ProtectHome=true` would hide from the server.
- The tunnel unit calls the runner script (found via `PATH`), and the runner
  keeps its existing guarantee: explicit config + throw-away `HOME`, so it
  cannot pick up someone else's `~/.cloudflared/config.yml`.
- The server unit uses a referenced `.env` (`EnvironmentFile=-…/.env`, the
  `-` tolerates a missing file) — no secret value is ever rendered into a
  unit. The offline renderer test (`ops/install-autostart.test.mjs`) asserts
  this.

## Rollback

```bash
ops/install-autostart.sh --uninstall     # disable --now + remove the 4 unit copies
systemctl --user daemon-reload           # (done by --uninstall)
```

Rollback touches only the four installed copies in
`~/.config/systemd/user/`. Manual runs (`ops/start.sh`,
`ops/tunnel-named-run.sh start`) are unaffected and work as before.
Reinstall any time with `--apply`. Linger, if you enabled it, is left alone:
`sudo loginctl disable-linger "$USER"` removes it (operator's call).

## Post-deploy smoke: `ops/live-verify.sh`

Run after any restart / deploy. Creates at most one session (deleted at the
end), speaks its greeting on loopback and via the public domain, and exits
non-zero if any row FAILs:

```bash
ops/live-verify.sh                                          # defaults: https://localhost.parswanadh.dev + http://127.0.0.1:8787
ops/live-verify.sh --base https://localhost.parswanadh.dev \
  --loopback http://127.0.0.1:8787 \
  --admin-token-file secrets/admin_token                    # optional: adds /api/admin/latency p50/p90 table
```

Rows: `health`, `page-root`/`page-play`/`page-admin` (status +
content-type), `csp-header`, `scenario-random` (named character),
`session-create` (pooled greeting ≤ 300 ms by default, timed on loopback so
the budget measures the origin's pooled path rather than tunnel transit;
`--session-create-max-ms` overrides), `speak-loopback`, `speak-public`,
`streaming-no-buffer` (public TTFB must be the same order of magnitude as
loopback and well before the public total — the “tunnel does not buffer
streaming `speak`” check), `admin-latency` (SKIP without a token file).

Server-side rolling latencies can also be read directly, without driving
any clips, via the admin-token mode of the latency checker:

```bash
node ops/latency-check.mjs --base http://127.0.0.1:8787 --admin-token-file secrets/admin_token
```

It fetches `GET /api/admin/latency`, prints the per-step p50/p90 table, and
evaluates the budgets in `ops/latency-budgets.json` against the matching
server steps (`tts_ttfb_greeting_ms`, `topic_total_ms`,
`time_to_result_ms`). Budget steps with no single server-side equivalent
(e.g. `verdict_ttfb_ms` = judge + TTS) report SKIP/no-data rather than a
fabricated PASS. Budgets are unchanged by this work.

## Troubleshooting

| Symptom | Check |
|---|---|
| Units enabled but nothing at boot | Linger not enabled (step 4 above), or `ops/install-autostart.sh status` shows inactive — `journalctl --user -u larp-server` |
| Server unit flapping right after `--apply` | Manual `ops/start.sh` still owns :8787 — stop it (`ops/stop.sh`), then `systemctl --user restart larp-server` |
| Tunnel unit failing | Credentials unreadable (`secrets/cloudflared-larp.json`, mode 600), or `journalctl --user -u larp-tunnel`; the runner never uses `~/.cloudflared` |
| Healthcheck keeps restarting the server | `data/logs/healthcheck.failures` counts loopback failures; check `curl http://127.0.0.1:8787/api/health` and `data/logs/server.log` |
