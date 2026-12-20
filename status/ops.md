# ops — status

## Goal
Build `ops/` for running and exposing the backend: preflight checks, start/stop supervisor scripts, quick + named Cloudflare Tunnel paths, a systemd example, a public-flow load test, and documentation (PRD §13/§14, `contracts/game-api.md`).

## Done
- `ops/check-env.mjs` — preflight: Node ≥24; ffmpeg/ffprobe present + `libopus` encoder; cloudflared (WARN if missing — server runs locally without it); PORT valid + free; ADMIN_TOKEN set, ≥16 chars, ≠ `.env.example` value; OpenAI key via env or `OPENAI_API_KEY_FILE` (reported only as present/length/starts-with-`sk-` — value never printed); `secrets/` + key-file perms (owner-only); DB/`data/` dirs writable; git-ignore coverage for `secrets/` and `.env`; CORS_ORIGINS WARN when unset. Exit ≠0 on any FAIL. `--allow-missing-openai`/`--mock`, `--json`.
- `ops/check-env.test.mjs` — 9 offline tests with injected env/fs/command/port fakes (incl. "key never appears in output").
- `ops/start.sh` — loads `.env`, runs check-env (`SKIP_CHECK=1` to skip), supervises `node --env-file-if-exists=.env server/index.js` with capped backoff (1s→30s, reset after 60s uptime), appends to `data/logs/server.log`, pid file `data/logs/larp.pid` (supervisor pid). `ops/stop.sh` — SIGTERM → 10s grace → SIGKILL via pid file.
- `ops/tunnel-quick.sh` — `cloudflared tunnel --url http://127.0.0.1:${PORT:-8787}` (PORT also read from `.env`), polls cloudflared output for the `*.trycloudflare.com` URL, prints it + reminders (token protects `/admin`, public game routes open, set `CORS_ORIGINS` before sharing). **Not run** — no public tunnel was started.
- `ops/tunnel-named.md` + `ops/cloudflared/config.example.yml` — named-tunnel steps (`tunnel login` → `tunnel create larp` → `tunnel route dns larp api.<domain>` → config with ingress to `http://127.0.0.1:8787` + `http_status:404` fallback → `cloudflared service install`); Wrangler can/cannot section; body-limit vs our 25 MiB cap; Access/rate-limit/CORS security notes.
- `ops/systemd/larp.service.example` — user unit running `ops/start.sh` (`systemctl --user`).
- `ops/loadtest.mjs` — `node ops/loadtest.mjs --base URL --sessions N --concurrency C [--clip FILE]`; generates a tiny ffmpeg dummy webm if no `--clip`; per-step latency percentiles (scenario/create/topic/submit/time-to-result) + error counts table; defaults to the local mock base (`http://127.0.0.1:8787`, cf. `npm run mock:game`); non-localhost/`--real` targets refuse to run without `--yes-spend-money`.
- `ops/loadtest.test.mjs` — 8 offline tests (arg parsing, spend gate, nearest-rank percentiles, full session flow against a fake fetch).
- `ops/README.md` — run order, per-file table, secret rotation (ADMIN_TOKEN + OpenAI key), troubleshooting.

## In progress
- Nothing. Ready for integrator review/merge.

## Decisions (and why)
- **cloudflared missing = WARN, not FAIL** in check-env: the server runs fine locally; only tunnelling needs it. Failing would block local mock/dev runs.
- **Missing OpenAI key = FAIL by default, WARN with `--allow-missing-openai`**: the real backend cannot judge without a key, but mock runs should still be checkable.
- **Example ADMIN_TOKEN value = FAIL**: it is public (in `.env.example`); length alone (29 chars) would otherwise pass.
- **start.sh pid file holds the supervisor pid**, so `stop.sh` SIGTERMs the supervisor, whose trap stops the server child — no restart-race where the loop resurrects a stopped server.
- **Loadtest mock base = `http://127.0.0.1:8787`** (the contract base); the mock server file (`mock/game-mock.mjs`, owned by mock-docs) is not on `main` yet, so its exact listen port could not be read here. Override with `--base` if the mock settles elsewhere. Spend gate: non-localhost or `--real` ⇒ `--yes-spend-money` required.
- **Wrangler**: verified from current docs (2026-12-20) that Wrangler manages Workers/Pages and cannot create tunnels/tunnel DNS routes — that is `cloudflared`/dashboard/API. Stated explicitly in `tunnel-named.md` with the `wrangler pages deploy` frontend option.
- **Body limit**: Cloudflare Free/Pro proxied request-body cap is **100 MB** (413 beyond; Business 200 MB, Enterprise up to 5 GB) per <https://developers.cloudflare.com/support/troubleshooting/http-status-codes/4xx-client-error/error-413> (fetched 2026-12-20). Our 25 MiB clip cap sits well under it, so the server's own 413 fires first.
- No tunnel was started and no `cloudflared tunnel login/create/route` or `wrangler deploy` was run (per instructions — public exposure/account changes are the owner's decision). Only `--version` probes + docs fetches.

## Requests to others
- **Integrator (package.json is integrator-owned — nothing added there):** please consider these scripts:
  ```json
  "ops:check": "node ops/check-env.mjs",
  "ops:check:mock": "node ops/check-env.mjs --allow-missing-openai",
  "ops:start": "bash ops/start.sh",
  "ops:stop": "bash ops/stop.sh",
  "ops:tunnel": "bash ops/tunnel-quick.sh",
  "ops:loadtest": "node ops/loadtest.mjs"
  ```
- **Integrator:** root `npm test` globs (`test/**`, `server/**`, `admin/*.test.mjs`, `mock/**`, `scripts/**`) do **not** include `ops/*.test.mjs` yet. Please add `"ops/*.test.mjs"` to the `test` script so ops tests run in CI. Until then: `node --test "ops/*.test.mjs"`.
- **mock-docs:** confirm the listen port of `mock/game-mock.mjs`; if it is not 8787, loadtest's default `--base` should change (one-line edit in `ops/loadtest.mjs` `DEFAULT_BASE` + README note).

## Next
- Integrator: merge, wire the npm scripts/test glob above, confirm mock port.
- Owner (when ready to go public): follow `ops/tunnel-named.md` for the named tunnel; rotate secrets per `ops/README.md`.

## Verification
- `node --test "ops/*.test.mjs"` → **17 pass, 0 fail** (9 check-env + 8 loadtest).
- `bash -n ops/start.sh ops/stop.sh ops/tunnel-quick.sh` → OK (shellcheck not installed on this box).
- `node ops/check-env.mjs --allow-missing-openai` (dummy ADMIN_TOKEN) → checklist printed, exit 0; no secret values in output.
- `ops/start.sh`/`ops/stop.sh` smoke on PORT=18787 (dummy token): server answered `/api/health`, `stop.sh` shut it down cleanly. No tunnel started, no API/judging calls made.
- `node ops/loadtest.mjs --base https://api.example.com` (no flag) → refuses with spend warning, exit 2 (no network call).
- Versions on this box: Node v24.18.0, cloudflared 2026.12.2, wrangler 4.114.0, ffmpeg 6.1.1 (libopus present).
