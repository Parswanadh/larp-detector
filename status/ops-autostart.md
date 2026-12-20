# ops-autostart — status

## Goal
(1) Opt-in systemd USER autostart (server + named tunnel + healthcheck timer,
dry-run-default installer) so the supervised server on :8787 and the
`localhost.parswanadh.dev` tunnel survive reboot; (2) post-deploy smoke
`ops/live-verify.sh` incl. admin-latency mode for `ops/latency-check.mjs`;
(3) `docs/OPS-AUTOSTART.md`. Nothing installed/enabled/started by this work.

## Done
- `ops/systemd/larp-server.service` — `ops/start.sh`, `Restart=on-failure`,
  `After/Wants=network-online.target`, `EnvironmentFile=-<repo>/.env`
  (referenced, never inlined), `NoNewPrivileges`, `PrivateTmp`,
  `ProtectSystem=strict` + `ReadWritePaths=<repo>/data`, `MemoryMax=1G`.
  (`ProtectHome` deliberately unset: checkout is under `$HOME`.)
- `ops/systemd/larp-tunnel.service` — wraps new
  `ops/tunnel-named-run.sh foreground` mode (same isolation as `start`:
  explicit `--config data/cloudflared/larp.yml` from this tunnel's own
  credentials + throw-away `HOME`; never `~/.cloudflared/config.yml`;
  foreground = systemd owns main pid, no pid file), sandboxing as above,
  `MemoryMax=256M`. Existing `start|stop|status` behaviour unchanged
  (config generation factored into `generate_config()`).
- `ops/systemd/larp-healthcheck.{service,timer}` + `ops/healthcheck.sh` —
  every 60 s curls loopback `/api/health`; after `HEALTH_FAIL_THRESHOLD=3`
  consecutive failures (`data/logs/healthcheck.failures`) restarts
  `larp-server.service`.
- `ops/install-autostart.sh` — `--dry-run` DEFAULT (renders `@REPO_ROOT@` →
  absolute checkout path into temp/`--target-dir`, prints plan + rendered
  units, validates with `systemd-analyze --user verify` when present,
  changes nothing), `--apply` (copies to `~/.config/systemd/user/`,
  daemon-reload, enable --now; warns if manual supervisor still running —
  never stops anything itself), `--uninstall` (rollback: disable + remove
  the 4 copies), `status`. Notes `sudo loginctl enable-linger $USER` as an
  operator-only step; never runs it.
- `ops/live-verify.sh` + `ops/live-verify.mjs` — `--base` (default
  `https://localhost.parswanadh.dev`), `--loopback` (default
  `http://127.0.0.1:8787`), `--admin-token-file`, `--session-create-max-ms`
  (default 300). Checks health, `/` `/play/` `/admin/` (status +
  content-type), CSP header, `scenarios/random` named character, pooled
  session-create (timed on loopback — the budget measures the origin's
  pooled path, not tunnel transit), streaming `speak greeting` TTFB +
  drained total on loopback vs public (`streaming-no-buffer` verdict),
  optional `/api/admin/latency` p50/p90. Creates ≤1 session, deletes it,
  exit ≠0 on any FAIL, concise table.
- `ops/latency-check.mjs --admin-token-file F` — reads the server's own
  `GET /api/admin/latency` (token trimmed from file, never printed), prints
  per-step p50/p90 table, evaluates `ops/latency-budgets.json` (unchanged)
  via explicit server-step aliases; unmapped steps (e.g. `verdict_ttfb_ms`)
  report SKIP/no-data, never a fabricated PASS.
- `docs/OPS-AUTOSTART.md` (today-vs-after table, exact install commands,
  the ONE user decision, rollback, troubleshooting) + rows in `ops/README.md`.
- Decision (and why): session-create timing on loopback — live public-path
  creates took ~1069 ms cold-tunnel while the same pooled path on loopback
  took 13 ms; the 300 ms budget is about the pooled greeting at the origin.

## Verified
- `bash -n` on all touched/new shell scripts: OK. No `shellcheck` on this box.
- `node --test ops/install-autostart.test.mjs ops/live-verify.test.mjs ops/latency-check.test.mjs`
  → 9 pass / 0 fail. Renderer test asserts: all 4 units rendered, absolute
  repo paths, `EnvironmentFile=-<repo>/.env` referenced, NO `sk-…` /
  `ADMIN_TOKEN=` / `OPENAI_API_KEY=` inlined, tunnel unit uses the isolated
  runner (no bare cloudflared, no `~/.cloudflared`), sandboxing keys,
  timer schedule. Admin-mode test asserts 401 rejection, token-file
  trimming, budget mapping, and no-data (not PASS) for unmapped steps.
- `ops/install-autostart.sh --dry-run` (twice, into temp dirs outside the
  repo): renders + `systemd-analyze --user verify` → OK (exit 0). No unit
  was installed/enabled/started; no linger run.
- Live verify run 2 (final; exactly 2 sessions created across both runs,
  then deleted by the script). Table:
  ```
  check                     status  detail
  health                    PASS    GET /api/health 200 814ms ok=true ai_configured=true
  page-root                 PASS    GET / 200 text/html; charset=utf-8 678ms
  page-play                 PASS    GET /play/ 200 text/html; charset=utf-8 144ms
  page-admin                PASS    GET /admin/ 200 text/html; charset=utf-8 133ms
  csp-header                PASS    Content-Security-Policy present on /
  scenario-random           PASS    200 named character: The Velvet Rope
  session-create            PASS    POST /api/sessions (loopback) 201 13ms (budget 300ms) greeting=yes
  speak-loopback            FAIL    error: speak HTTP 503
  speak-public              FAIL    error: speak HTTP 503
  streaming-no-buffer       FAIL    public speak failed; cannot compare TTFB
  admin-latency             SKIP    no --admin-token-file given
  exit=1
  ```
  Run 1 (session via public path) also showed `speak` HTTP 503 on both
  targets: the live TTS provider is returning `tts_unavailable` this
  evening, so the tunnel-buffering TTFB comparison could not complete
  live (logic is unit-tested against fakes). This is a live-server/provider
  fact to re-check after TTS recovery — not an ops-script defect; the
  script correctly exits non-zero. Supervised server/tunnel processes were
  only read (HTTP GETs + the 2 scripted sessions), never touched.
- `npm test` (full): one unrelated flaky failure in
  `server/game/game-api.test.js` ("judge failure -> result error generic,
  files cleaned", timing under parallel load); that file passes standalone
  24/24. No ops tests failed. (Full run not repeated to save shared CPU.)
- Budgets file `ops/latency-budgets.json` untouched/weakened-nowhere.

## Requests
- To `docs`/`mock-docs` owner of `docs/DEPLOY.md` (left untouched, as
  instructed) — suggested edits:
  1. Add an "Autostart after reboot" section pointing to
     `docs/OPS-AUTOSTART.md`: `ops/install-autostart.sh` dry-run → stop
     manual `ops/start.sh`/`tunnel-named-run.sh` → `--apply` → operator-run
     `sudo loginctl enable-linger "$USER"`; rollback `--uninstall`.
  2. In "Verify the tunnel does not buffer streaming `speak`", note that
     `ops/live-verify.sh` automates exactly this comparison (+ health,
     pages/CSP, pooled session-create ≤300 ms on loopback).
  3. Note 2026-12-20 evening live observation: pooled session-create on
     loopback ≈13 ms vs ≈1069 ms for the same create via a cold tunnel —
     measure origin budgets on loopback.
  4. Note live `speak` returned 503 `tts_unavailable` on both loopback and
     public paths during this verification; re-run `ops/live-verify.sh`
     once the TTS provider path is healthy before judging tunnel buffering.
- To integrator/user: the ONE decision — run `--apply` (+ linger) or stay
  manual. If applying, stop the manual supervisor/tunnel first (handover),
  then `ops/install-autostart.sh --apply`, `ops/install-autostart.sh status`,
  `ops/live-verify.sh`.

## Next
- Integrator merges; user decides on `--apply`. After TTS provider recovery,
  re-run `ops/live-verify.sh` (expect `streaming-no-buffer` verdict) and,
  with a token file, `node ops/latency-check.mjs --admin-token-file …`.
