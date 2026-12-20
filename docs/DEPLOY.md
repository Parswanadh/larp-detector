# Deployment

Local run, secrets, and exposing the server with a Cloudflare Tunnel.
Operational scripts (tunnel launch, domain routing, health checks) are owned by the `ops` agent —
see [`ops/README.md`](../ops/README.md) in the repo root (`ops/`). This page is the human guide;
when they differ, follow `ops/README.md` for commands and this page for concepts.

## Prerequisites

- Node ≥ 24 (check: `node --version`). Zero npm dependencies — there is nothing to `npm install`.
- `ffmpeg` on `PATH` for the **real** backend (audio extraction). Not needed for the mock or tests.
- An OpenAI API key for the real backend. Tests and the mock need **no key and no network**.

## Local run

```bash
# 1. Secrets (git-ignored — never commit)
cp .env.example .env        # then edit: ADMIN_TOKEN (long random), PORT, DB_PATH
# either put OPENAI_API_KEY=... in .env,
# or: mkdir -p secrets && printf '%s' "$YOUR_KEY" > secrets/openai_api_key   (git-ignored)

# 2. Start the real backend (game API + rules API + admin UI; all built)
ADMIN_TOKEN=... npm start   # listens on PORT (default 8787), http://127.0.0.1:8787
                            # admin dashboard: http://127.0.0.1:8787/admin/
# 3. Frontend devs without the full backend:
npm run mock:game           # mock game API on 8794 (MOCK_FAST=1 for instant mock delays)
```

## npm scripts (complete — `npm run`)

| Script | Runs | Notes |
|---|---|---|
| `npm start` | `node --env-file-if-exists=.env server/index.js` | Real backend on `PORT` (default 8787), `/admin/`, `/play/` |
| `npm test` | `node --test "test/**" "server/**" "admin/*.test.mjs" "mock/**" "scripts/**" "ops/*.test.mjs" "contracts/*.test.mjs"` | Offline; 277 pass / 0 fail verified 2026-12-20 |
| `npm run mock:game` | `node mock/game-mock.mjs` | Public game API mock on 8794 (`MOCK_FAST=1` → 50 ms delays) |
| `npm run dev:mock` | `node admin/dev-mock.mjs` | Admin UI dev mock (port `PORT`/`HOST`, default 8790/`127.0.0.1`, token `devtoken` unless `ADMIN_TOKEN`) |
| `npm run e2e` | `node --env-file-if-exists=.env scripts/e2e.mjs` | Real-API e2e; needs a running real backend (see env below) |
| `npm run ops:check` | `node ops/check-env.mjs` | Preflight; `--json` / `--allow-missing-openai` (`--mock` alias) for machines/mock-only |
| `npm run ops:check:mock` | `node ops/check-env.mjs --allow-missing-openai` | Mock-only preflight |
| `npm run ops:start` / `ops:stop` | `bash ops/start.sh` / `ops/stop.sh` | Supervised server (logs `data/logs/server.log`, pid `data/logs/larp.pid`); `SKIP_CHECK=1` skips preflight |
| `npm run ops:tunnel` | `bash ops/tunnel-quick.sh` | Quick trycloudflare tunnel with isolated `HOME` (see below) |
| `npm run ops:loadtest` | `node ops/loadtest.mjs` | Load test; non-localhost/`--real` needs `--yes-spend-money` |

## Environment variables (complete — grepped from code, 2026-12-20)

Server (`server/`), ops (`ops/*.sh`), mock and e2e scripts. `.env.example` alone is **not** complete.

| Var | Default | Purpose / where used |
|---|---|---|
| `ADMIN_TOKEN` | *required* | Bearer token for admin routes. Server refuses to start if < 8 chars (`server/auth.js`); `ops/check-env.mjs` requires ≥ 16 and rejects the `.env.example` value. Strong random value for any shared/tunneled run; on the integrator's machine it lives only in `secrets/admin_token` (600) / `.env`. |
| `PORT` | `8787` (mock `8794`; `scripts/fake-backend.mjs` falls back to `FAKE_PORT`/`8795`) | Listen port. Server binds `127.0.0.1` (hardcoded `HOST`); `HOST` env is read only by `admin/dev-mock.mjs` (default `127.0.0.1`). |
| `DB_PATH` | `<repo>/data/larp.sqlite` | SQLite file (created on first run; `data/` git-ignored). |
| `MEDIA_DIR` | `data/media` | Temp clip dir (files `0600`, git-ignored). |
| `OPENAI_API_KEY` | unset (wins over file) | OpenAI key env source, trimmed (`server/lib/config.js`). **A stale `OPENAI_API_KEY` in your shell shadows the key file → 401** — unset it (`env -u OPENAI_API_KEY …`) when using `secrets/openai_api_key`. |
| `OPENAI_API_KEY_FILE` | `secrets/openai_api_key` (relative to cwd; absolute ok) | Key file fallback when env is empty (`server/lib/config.js`). |
| `MODEL_TRANSCRIBE` / `MODEL_FAST` / `MODEL_STRONG` | `gpt-transcribe` / `gpt-6-luna` / `gpt-6-sol` | Model overrides (`server/lib/models.js`). |
| `RULES_REASONING_EFFORT` | `low` | Rubric scoring call effort (`server/scoring/rules.js`). Raising it was measurably slower (judge 11–39 s → 9–12 s at `low`). |
| `CLAIMS_EXTRACT_EFFORT` | `low` | Claim extraction effort (`server/claims/index.js`). `none` was tested and rejected (missed "100% accuracy" claims). |
| `CORS_ORIGINS` | unset → `*` behaviour | Comma list of allowed frontend origins (`server/game/routes.js`). Set to the real frontend origin before sharing a tunnel URL. |
| `STRICT_SECURITY` | unset | `1` enables additive hardening (SEC-12/SEC-13): refuses to start with `ADMIN_TOKEN` < 24 chars, and with `CORS_ORIGINS` unset logs a WARNING and defaults CORS to same-origin-only instead of `*`. `NODE_ENV=production` implies strict mode. Non-strict defaults are unchanged for contract/tests. |
| `MAX_CLIP_BYTES` | `26214400` (25 MiB) | Per-clip upload cap (server + mock). |
| `JOB_CONCURRENCY` | `4` | Parallel judging jobs (`server/game/pipeline.js`). Load-tested: 4 ≈ 2× the throughput of 2. |
| `JOB_QUEUE_MAX` | `20` | Max queued+running judging jobs before submit answers `503 busy`. |
| `RATE_LIMIT_PER_MIN` | `120` | General public-route limit per IP per minute (`server/game/limits.js`). |
| `EXPENSIVE_RATE_LIMIT` | `20` | `topic`/`submit`/`speak` limit per IP per minute. Raise for a venue (many players share one NAT IP). |
| `GLOBAL_EXPENSIVE_RATE_LIMIT` | `10 × per-IP limit` | SV-08 global (IP-independent) sliding-window ceiling in `server/game/limits.js`: total accepted hits across all IPs per limiter window. Rotating `CF-Connecting-IP` values cannot exceed it. Set explicitly for production cost control. |
| `SERVE_SOURCEMAPS` | unset | SV-09: `.map` files are always 404 unless `1`. Leave unset in production. |
| `TTS_MODEL` / `TTS_VOICE` / `TTS_TIMEOUT_MS` | `gpt-4o-mini-tts` / `marin` / `6000` | Voice TTS for `POST …/speak` (server-held lines only). |
| `TTS_PROVIDER` | unset → `auto` if a Sarvam key is configured, else `openai` | `openai` \| `sarvam` \| `auto`. `auto` = Sarvam first (within `SARVAM_FIRST_BYTE_BUDGET_MS`), then OpenAI, fallback only before the first audio byte; if all fail before first byte → `503 tts_unavailable` → browser voice. Explicit values always win; the default never requires Sarvam to be configured. |
| `SARVAM_API_KEY_FILE` | unset | Path to a git-ignored Sarvam key file (e.g. `secrets/sarvam_api_key`, mode 600); key is read at call time, sent only in the `api-subscription-key` header, never logged. `SARVAM_API_KEY` env is also accepted (env wins). **Never commit the file or print the key.** |
| `SARVAM_TTS_MODEL` / `SARVAM_TTS_SPEAKER` / `SARVAM_TTS_LANG` | `bulbul:v4-flash` / `dev_en_conversational` / `en-IN` | Sarvam Bulbul model + stock preset speaker + language. For `bulbul:v3` use speaker names like `shubh`. |
| `SARVAM_TTS_CODEC` / `SARVAM_TTS_SAMPLE_RATE` | `linear16` / `24000` | Sarvam stream codec (also `mp3`/`aac`/`opus`/…) and sample rate (8000/16000/22050/24000). |
| `SARVAM_FIRST_BYTE_BUDGET_MS` | `1500` | `auto` mode: how long Sarvam may take to produce its first byte before falling back to OpenAI. |
| `REALTIME_ENABLED` | unset (enabled) | Set `0` to disable `POST …/realtime` ephemeral minting (clients fall back to clip voice; returns `503 realtime_unavailable`). |
| `REALTIME_MODEL` | `gpt-realtime-2.1-mini` | OpenAI Realtime speech-to-speech model for the minted session (verified live 2026-12-20). |
| `REALTIME_VOICE` | `marin` | Realtime output voice baked into the minted session. |
| `REALTIME_TRANSCRIPTION_MODEL` | `gpt-4o-mini-transcribe` | Input-audio transcription model in the minted realtime session (live transcripts). |
| `REALTIME_TIMEOUT_MS` | `3000` | Hard budget for the server-side mint call; timeout → `503 realtime_unavailable`. |
| `TTS_CACHE_MAX_ENTRIES` / `TTS_CACHE_MAX_BYTES` | `200` / `33554432` | In-memory TTS LRU cache caps. |
| `GREETING_POOL_SIZE` | `6` (cap `24`; `0` = disabled) | Per-scenario pre-generated greeting pool (`server/voice/greeting-pool.js`). Warm at startup for all enabled scenarios, refilled in the background (concurrency ≤ 2, 2.5 s hard per-call timeout, jittered backoff); `POST /api/sessions` takes a pooled line (DB-insert time) instead of generating inline (≈2.3 s). `0` restores legacy inline generation. Pool is in-memory only; persona edits / disabling a scenario / a greeting prompt-version bump invalidate it. Cost note: warming 6 enabled scenarios × 6 greetings + refill-on-consume is paid in fast-model calls even at low traffic; set `0` to trade session-create latency back for zero background calls. |
| `WARM_INTERVAL_MS` | `45000` (`0` disables) | Periodic fast-model keep-warm interval (also warmed at startup + session create). |
| `RESULT_RATE_LIMIT_PER_MIN` | `600` | `GET /api/sessions/:id/result` polling bucket per IP per minute (its own bucket, separate from the general limit). |
| `STEP_TIMEOUT_MS` | `45000` | Per-step deadline for extract/transcribe/topic-extraction/judge; a hung step can never pin a queue slot or request. |
| `JOB_TIMEOUT_MS` | `120000` | Overall judging-job deadline (checked between steps and before publishing). |
| `STUCK_PROCESSING_MS` | `max(JOB_TIMEOUT_MS*3, 300000)` | R2-02 watchdog: a `processing` session with no live queued/running job, processing longer than this (or past its claim-extended expiry), is marked `error` (generic message) and its temp files deleted by the sweeper. Live jobs are never touched. |
| `REPORT_RETENTION_DAYS` | `30` | Transcript/report retention before the sweeper deletes them. |
| `SKIP_CHECK` | unset | `ops/start.sh` only: `1` skips preflight (not recommended). |
| `MOCK_FAST` | unset | Mock only: `1` → 50 ms mock delays (`mock/game-mock.mjs`). |
| `BASE_URL` | `http://127.0.0.1:8787` | e2e target (`scripts/e2e.mjs`). |
| `E2E_CASE` | `all` | e2e case filter (`scripts/e2e.mjs`). |
| `E2E_POLL_MS` / `E2E_TIMEOUT_MS` | `1000` / `90000` | e2e result polling interval / timeout. |
| `E2E_CACHE_DIR` | `/tmp/opencode/e2e-cache` | e2e clip cache. |
| `FAKE_PORT` | `8795` (only if `PORT` unset) | `scripts/fake-backend.mjs` listen port. |
| `PUBLIC_BASE_URL` | — | Listed in `.env.example` but **not read by any server/ops code** — do not rely on it. |

The OpenAI key is loaded by `server/lib/config.js`: `OPENAI_API_KEY` env first, else the file at
`OPENAI_API_KEY_FILE` (default `secrets/openai_api_key`, git-ignored — confirmed in `.gitignore`
along with `.env*`). The `secrets/` folder (mode `700`, key file `600`, git-ignored) may also hold `secrets/admin_token` on the operator's machine. **Never commit `.env`, `secrets/`, tokens, or keys; never print them in logs.**
**Stale-env pitfall:** if `/api/health` shows `ai_configured:false` or calls 401 while the key file is correct, check for a stale `OPENAI_API_KEY` in your shell — env wins over the file. Run with `env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=<abs path to secrets/openai_api_key> …` (learned the hard way on this box).
`.env.example` contains placeholders only.

Health checks: `GET /api/health` → `{"ok":true,"rubric_version":N,"ai_configured":bool}`
(no auth). From a tunnel this is also your “is the backend up” probe.

## Exposing locally: Cloudflare quick tunnel (testing)

**Always use the ops script — never a bare `cloudflared tunnel --url …`:**

```bash
bash ops/tunnel-quick.sh        # or: npm run ops:tunnel
# -> prints a https://<random>.trycloudflare.com URL; give that to the frontend as GAME_API_URL
```

Why: `ops/tunnel-quick.sh` runs cloudflared with a **throwaway isolated `HOME` and an explicit empty
config**. A bare quick-tunnel command on a machine whose `~/.cloudflared/` holds a *named* tunnel
silently loads that config/credentials and joins the named tunnel as an extra connector — on
2026-12-20 this misrouted the owner's existing named tunnel (`nod.parswanadh.dev`) to this server
for ~1–2 min and the trycloudflare URL 404'd. The fix is in the script (verified: no cred-file in
its Settings line); the lesson is: check `ps`/`~/.cloudflared` before starting cloudflared, and never
reuse someone else's tunnel credentials. Kill only the pid the script reports.

Trade-offs: random URL per run, no custom domain. Public game routes are open to anyone holding
the URL (anyone can spend your API budget — share narrowly, stop promptly); `/admin` still needs
`ADMIN_TOKEN`. Set `CORS_ORIGINS` to the frontend origin before sharing. The frontend must not
hard-code the URL (config/env switch — see [`API.md`](./API.md)).

## Production-ish: named tunnel + domain

For the hackathon domain, use a **named** Cloudflare Tunnel routed to the origin:

1. Create the tunnel and a DNS route to it with **`cloudflared`/the Cloudflare dashboard by the
   account owner** (`cloudflared tunnel login` → `tunnel create larp` → `tunnel route dns larp
   api.<your-domain>` → ingress to `http://127.0.0.1:8787` + `http_status:404` fallback →
   `cloudflared service install`). **Wrangler cannot create tunnels or tunnel DNS routes** (it
   manages Workers/Pages only) — see [`ops/tunnel-named.md`](../ops/tunnel-named.md). A *new* named
   tunnel needs its *own* credentials; do not reuse an existing tunnel's config for another app.
2. Set `CORS_ORIGINS` to the frontend's origin(s) only (comma list) — don't ship `*` to prod.
3. Keep the server bound to localhost (`127.0.0.1`); the tunnel is the only ingress. Admin routes
   stay behind `ADMIN_TOKEN` — a public tunnel URL must never imply admin access without the token.
4. Verify: `curl https://<domain>/api/health`, then the full flow from the frontend ([`API.md`](./API.md)),
   then a discard (`DELETE`) check.

Either way: clips are ≤ 25 MiB, judging is async (202 + polling), so tunnel request timeouts are
not a concern for the long step — only `/topic` is synchronous (target ≤ 3 s).

### Verify the tunnel does not buffer streaming `speak`

`POST /api/sessions/:id/speak` streams chunked audio when a streaming TTS provider is
configured (no `Content-Length`, `X-Accel-Buffering: no`). After restarting the supervised
server with the new code, confirm the tunnel passes the first byte through instead of
buffering the whole utterance — compare loopback vs the public domain for the *same* session:

```bash
SID=$(curl -s -X POST https://localhost.parswanadh.dev/api/sessions -H 'Content-Type: application/json' -d '{}' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).session_id))")
# loopback (origin) baseline:
curl -s --no-buffer -o /dev/null -w 'loopback  ttfb=%{time_starttransfer}s total=%{time_total}s\n' \
  -X POST http://127.0.0.1:8787/api/sessions/$SID/speak -H 'Content-Type: application/json' -d '{"kind":"greeting"}'
# via the tunnel/domain (must be the same order of magnitude — first byte well before total):
curl -s --no-buffer -o /dev/null -w 'tunneled  ttfb=%{time_starttransfer}s total=%{time_total}s\n' \
  -X POST https://localhost.parswanadh.dev/api/sessions/$SID/speak -H 'Content-Type: application/json' -d '{"kind":"greeting"}'
curl -s -D - -o /dev/null -X POST https://localhost.parswanadh.dev/api/sessions/$SID/speak \
  -H 'Content-Type: application/json' -d '{"kind":"greeting"}' | grep -iE 'transfer-encoding|server-timing|x-tts-provider'
```

If tunneled `time_starttransfer` ≈ `time_total` (first byte only arrives with the last),
something between origin and browser is buffering (check tunnel/provider buffering settings);
loopback should show `time_starttransfer` ≪ `time_total`. Rolling server-side timings are at
`GET /api/admin/latency` (Bearer admin token): `steps.tts_ttfb_greeting_ms` etc.

## Eval harness

`eval/` is being added by other agents — see `eval/README.md` once merged. It is not required to run the server, mock, or tests above.

## Tests & CI-shaped checks

```bash
npm test   # offline, no key needed: 277 tests over test/, server/, admin/, mock/, scripts/, ops/, contracts/
node ops/check-env.mjs --allow-missing-openai   # preflight (read-only; --json for machines; exit != 0 on any FAIL)
```

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Server exits immediately complaining about `ADMIN_TOKEN` | Set a long random `ADMIN_TOKEN` (≥ 8 chars) in env/`.env`. |
| `ai_configured: false` on `/api/health` | No key found: set `OPENAI_API_KEY` or create `secrets/openai_api_key`. Mock always reports `true` (simulated). |
| Frontend gets CORS errors | Origin not in `CORS_ORIGINS` on the real backend (dev: unset/`*`, prod: exact origins). |
| `ffmpeg` errors / judging `error` results | Install ffmpeg and ensure it's on `PATH`; check the server log (keys/transcripts are never logged). |
| 401s / `ai_configured:false` despite a correct key file | A stale `OPENAI_API_KEY` in your shell env shadows `secrets/openai_api_key` (env wins). Run `env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=… npm start` (or via `ops/start.sh` after `env -u`). Verify without printing the key: `node ops/check-env.mjs` (length + `sk-` prefix only). |
| Quick tunnel 404s / wrong app answers | You ran bare `cloudflared tunnel --url` and it loaded `~/.cloudflared` (a named tunnel's config). Stop *your* connector only and use `bash ops/tunnel-quick.sh` (isolated `HOME`). |
| `429 rate_limited` behind a tunnel | Behind Cloudflare the per-IP key is `CF-Connecting-IP` (trusted only from loopback peers). 120/min/IP general (`RATE_LIMIT_PER_MIN`), 20/min/IP on `topic`/`submit` (`EXPENSIVE_RATE_LIMIT`), 600/min/IP on result polling (`RESULT_RATE_LIMIT_PER_MIN`); not health/admin. Raise the expensive limit for a venue NAT. |
| Judge feels slow (>10 s) | Measured ≈ 9–12 s typical; spikes happened pre-fix. Keep `RULES_REASONING_EFFORT=low` / `CLAIMS_EXTRACT_EFFORT=low`; check `data/logs/server.log` (timings in reports). |
| Tunnel URL changes every run | That's quick-tunnel behaviour — switch to a named tunnel for a stable domain. |
| Port already in use | Pick another `PORT` (mock default 8794 vs backend 8787 avoids the common clash). |
