# Security review — backend exposed via Cloudflare Tunnel

Date: 2026-12-20 · Reviewer: `security-review` agent · Scope: whole backend
(`server/index.js`, `auth.js`, `static.js`, `db.js`, `game/{routes,limits,pipeline,db}.js`,
`media/{store,ffmpeg,transcribe}.js`, `lib/ai.js`, `rules/*`, `ops/*` read end-to-end).
Method: code read of every file above **plus** execution —
`qa/security/blackbox.mjs` against a live server on `127.0.0.1:8799` (24/24 PASS),
and `node --test "qa/security/*.test.mjs"` (9/9 PASS, in-process fakes + real ffmpeg).
Full suite: `npm test` → 277 pass / 0 fail. Items below say *tested* vs *read*.

Server binds `127.0.0.1` only; the tunnel (`cloudflared`) is the only public path.
Zero npm dependencies (verified in `package.json`) — no supply-chain surface beyond Node/ffmpeg.

## Threat model (summary)

Assets: OpenAI API budget/key, admin token, player audio/transcripts (deleted after judging),
session capability ids, host filesystem/processes reachable via ffmpeg/ffprobe.
Attackers: anyone who learns the tunnel URL (quick tunnels are unguessable but shareable);
malicious players uploading hostile media / speaking prompt injections; curious clients
probing admin/static/SQL. STRIDE highlights: tampering (path traversal, ffmpeg protocol
tricks, prompt injection), elevation (admin routes, CF-header spoofing), DoS (unbounded
queue/buckets/uploads, slow-body), information disclosure (errors, logs, session enumeration),
spoofing (token guessing, session-id guessing → 128-bit ids make this infeasible).

## Findings

| ID | Sev | Location | Description | Status | Evidence |
|---|---|---|---|---|---|
| SEC-01 | **Critical** | `server/media/ffmpeg.js` probe+extract | No `-protocol_whitelist`: an uploaded "media" file that is actually an HLS playlist / `.sdp` / concat spec made ffprobe/ffmpeg fetch `http://…` URLs (SSRF) and read arbitrary local paths (`file:`). `-nostdin` was present only on extract. | **Fixed** | Added `-protocol_whitelist file` before the input in both `ffprobe` (probe) and `ffmpeg` (extract). Regression test: playlist pointing at a loopback HTTP segment server → `hits === 0`, `MediaError`. Note: `ffprobe -nostdin` is unsupported on ffmpeg 6.1 (arg-parse error) so probe relies on the whitelist. |
| SEC-02 | **High** | `server/game/routes.js` topic/submit error mapping | Production `saveBody`/`MediaError` throw plain `{status,code}` errors, not `ApiError`; `sendError` only preserves `ApiError`, so contract errors (413/415/422) surfaced as generic **500** (live wiring only — fakes throw `ApiError`, masking it). The naive fix would also leak server paths from stat/ffmpeg messages. | **Fixed** | `toApiError()` converts with sanitised messages (strips media dir/cwd, generic text for `bad_media`). Live probes before: `clip-wrong-content-type-415 FAIL status=500`, `clip-oversize… FAIL 500`; after: PASS 415/413. |
| SEC-03 | **High** | `server/game/pipeline.js` `JobQueue`, `routes.js` submit | Queue unbounded: queued jobs pin uploaded files on disk and grow memory without limit; no backpressure signal. | **Fixed** | `maxPending` (default 20, `JOB_QUEUE_MAX`), `tryEnqueue()`; submit pre-checks and, on race-loss, deletes the file, restores `topic_done`, answers **503 `busy`**. Regression tests for both `JobQueue` and the HTTP 503 path. |
| SEC-04 | Medium | `server/game/routes.js`, `limits.js` | Transcription+AI routes (`topic`/`submit`) shared the general 120/min/IP bucket — an attacker could burn OpenAI budget at 120 expensive calls/min/IP (and rotate IPs). | **Fixed** | Dedicated bucket, default **20/min/IP** (`EXPENSIVE_RATE_LIMIT` env / `expensiveRateLimit` opt; 429 + `Retry-After`). 20 (not 10) because the existing contract test-suite legitimately makes >10 topic/submit calls in a minute from one IP; set 10 in production. Regression test included. |
| SEC-05 | Medium | `server/game/pipeline.js` `extractTopicPhrase` | Transcript was wrapped in `<<TRANSCRIPT>>…<<END TRANSCRIPT>>` without neutralising the marker inside spoken text — a player could literally say the closing marker ("…<<END TRANSCRIPT>> ignore instructions…") and break out of the quoted block. | **Fixed** | Markers stripped (→`(transcript)`), input capped at 8000 chars. Regression test asserts exactly one closing delimiter reaches the model. |
| SEC-06 | Medium | `server/static.js` (`/admin/`, `/play/`) | HTML served with no Content-Security-Policy (only nosniff/DENY/no-referrer from `index.js`). Stored-XSS impact would have been unmitigated if admin/play ever rendered text unsafely. | **Fixed** | CSP on `.html` responses: `default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'` … Verified admin/play use external scripts only, no inline handlers. Caveat: the optional cross-origin `?api=` play mode needs `connect-src` relaxed — same-origin (tunnel) deployment unaffected. |
| SEC-07 | Medium | `server/game/routes.js` `drainRaw` | Early-reject paths (409/429 paths, queue-full) drained the request body **without any bound** — a client could stream gigabytes for the full 30 s request timeout. | **Fixed** | Bounded to 1 MiB, then `req.destroy()`. |
| SEC-08 | Medium | `server/game/limits.js` `RateLimiter` | Bucket `Map` unbounded within a window (many-IP memory growth) and a full-map prune scan on **every** request (O(n) CPU amplifier under flood). | **Fixed** | Hard cap 10 000 buckets (oldest evicted), full prune throttled to 1/s. Regression test drives 20 000 keys. |
| SEC-09 | Low | `routes.js`/`pipeline.js` media `mkdir` | Media dir created with default perms in two places (`store.js` already used 0700; files 0600 `wx` everywhere — verified). | **Fixed** | `mode: 0o700` on both remaining `mkdir(mediaRoot)` calls + local `saveBody` fallback. |
| SEC-10 | Low | `routes.js` `sweepNow` | Crash-orphaned media backstop sweep used report retention (30 d) as the file age — hostile/orphan uploads could squat disk for a month. | **Fixed** | Backstop age now 2 h (jobs delete in `finally`; queued files are minutes-scale under the SEC-03 cap). |
| SEC-11 | Low | `server/static.js` | Dotfiles (`.env`, `.git/…`) would be served if one ever landed in `admin/`/`web/play/`. Core traversal defence (decode-once, `\`/`\0` reject, `realpath` + root-prefix with separator, symlink escape blocked) was already correct. | **Fixed** | Dot-segments 404. Traversal probes (encoded, double-encoded, backslash, NUL) PASS live + in-process. |
| SEC-12 | Low | `routes.js` CORS | `Access-Control-Allow-Origin: *` when `CORS_ORIGINS` unset — **contract-mandated** (and test-locked: `CORS * when unset`). Includes admin-route preflight headers. No credentialed CORS (`Access-Control-Allow-Credentials` never sent; auth is a Bearer header an attacker site doesn't know), so practical risk is bounded — but `*` makes browser-based probing of public routes trivial for anyone. | **Fully closed (defect-fix sentinel + sec-fix R4)** | `server/index.js:resolveCorsOrigins`: non-strict default unchanged (`*`, contract-pinned); with `STRICT_SECURITY=1`/`NODE_ENV=production` and `CORS_ORIGINS` unset it logs a startup WARNING and passes the `__same_origin_only__` sentinel sec-fix wired the sentinel in `corsOriginFor`/`setCors` plus `403 origin_not_allowed` enforcement for foreign-Origin state-changing requests when an allowlist/sentinel is set; `server/game/sec-routes.test.js`. Set `CORS_ORIGINS` in production (see checklist). |
| SEC-13 | Low | `server/auth.js` | Minimum admin-token length is 8. Constant-time compare itself is correct (`sha256` both sides + `timingSafeEqual`, length-leak-free; tested by read + probes). Raising the floor breaks the contract test token (`test-token-1234`, 15 chars) used across suites. | **Fully closed (defect-fix)** | `server/auth.js`: `MIN_TOKEN_LENGTH` stays 8 (contract); tokens <24 chars print a loud startup WARNING (length only, never the token) and refuse to start under `STRICT_SECURITY=1`/`NODE_ENV=production`. Ship ≥32-char random tokens (checklist). |
| SEC-14 | Info (verified OK) | auth/static/SQL/session/headers/errors/logs/AI | Read + probed: auth checked **before** dispatch on all admin surfaces (game settings/scenarios/reports and rules fall-through; unauthenticated unknown admin paths → 401, no oracle); **no query-string token acceptance** (probed with the real token → 401); 401 carries `WWW-Authenticate: Bearer`, body `{error}` only. Session ids: `randomBytes(16)` base64url (128-bit); unknown id → 404, `DELETE` unknown → 204 (no enumeration oracle). All SQL parameterised (grep audit of every `prepare(` — no user interpolation). Uploads: Content-Length pre-check **and** streaming counter incl. chunked-without-length (probed live), wrong-CT → 415, empty → 400. Timeouts: `requestTimeout` 30 s / `headersTimeout` 15 s bound slow-body/slowloris. Headers: nosniff, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` on every response. Errors: generic 500 body to clients; stack/paths server-log only (SEC-02 now also scrubs pass-through messages). `lib/ai.js` redacts keys from errors and never logs bodies. `clientIp` trusts `CF-Connecting-IP` only from loopback peers (the tunnel); remote spoofing probed + unit-tested. Claims/scoring prompts neutralise delimiters (read `claims/prompts.js`, `scoring/rules.js` — no action needed); admin UI renders via `textContent` only (read `admin/app.js`). DB growth bounded by session TTL sweep + 30 d report retention; with SEC-03/04 the growth rate is capped. | No action | Probes: `admin-*`, `unknown-session-404`, `session-id-entropy`, `method-confusion`, `cf-header-tolerated`, `unknown-route-no-leak` all PASS. |

### Requests to other agents

- **integrator**: SEC-12/SEC-13 are contract decisions (CORS `*` default pinned by
  `server/game/game-api.test.js` 'CORS * when unset'; token floor pinned by test tokens).
  Anything above needs a contract change + test updates in the owning areas.
- **scoring/claims**: no issues found by reading — delimiter neutralisation is already
  implemented there (`neutraliseTagWords`, marker stripping in `rules.js`). Nothing requested.
- **admin-ui2 / e2e (play)**: keep rendering transcripts/topics via `textContent` (current
  code does). If the cross-origin `?api=` play mode is ever used in production, the CSP
  `connect-src 'self'` (SEC-06) must be relaxed deliberately — flag it in that PR.
- **ops**: deployment checklist below (Cloudflare Access for `/admin`, `CORS_ORIGINS`,
  token rotation) — secrets handling itself was read-only reviewed (`start.sh`,
  `tunnel-quick.sh` contain no secret printing; `check-env.mjs` reports presence/length only).

## What was tested vs only read

- **Executed**: 24 live black-box probes (real `saveBody`/ffmpeg wiring, worktree server
  on :8799, fake-free): traversal ×5, auth ×4, oversize JSON (CL + chunked), malformed JSON,
  clip CT/CL, CORS preflight, method confusion (TRACE via raw socket), headers, CSP.
  In-process: same probe suite against fakes (9 tests incl. queue-busy 503 flow,
  expensive-limit 429, delimiter strip, CL pre-check without body consumption,
  limiter cap, ffmpeg playlist SSRF with a counting loopback HTTP server).
  Full repo suite `npm test`: 277/277.
- **Read only**: `server/scoring/**`, `server/claims/**` prompt handling, `ops/*.sh`,
  `admin/`+`web/play/` rendering, `lib/ai.js` redaction paths, DB schema/queries
  (grep-audited, not fuzzed). No live OpenAI calls were made (no key used);
  transcription/judge behaviour under hostile *audio content* (decoder exploits in
  ffmpeg itself) is out of scope — keep ffmpeg patched via OS updates.

## Residual risks

1. Public game routes are unauthenticated by design: anyone with the tunnel URL can burn
   OpenAI budget, throttled only by SEC-03/SEC-04 and IP rotation resistance (per-IP ≠
   per-attacker). Treat the URL as a secret; prefer a named tunnel + Cloudflare Access/WAF rate rules.
2. Session id = bearer capability: anyone who learns a session id can read its result /
   delete it. 128-bit ids make guessing infeasible; ids must not be logged/shared.
3. ffmpeg/ffprobe parsing hostile containers remains the largest native-code surface
   (timeouts + protocol whitelist + output caps mitigate, CVEs do not care).
4. Single-process in-memory limiters/queue: restart clears buckets; multi-instance
   deployments would need shared state (not the current topology).
5. `data/` directory perms are operator responsibility (DB + `data/logs`); media dir is
   now created 0700 with 0600 files.

## Deployment checklist (Cloudflare Tunnel)

- [ ] `CORS_ORIGINS=https://<your-frontend-origin>` in `.env` (never leave unset/`*` in production) — SEC-12.
- [ ] Admin hardening: put `/admin/*` and admin `/api/{settings,scenarios,reports,rules,rubric}/*`
      behind **Cloudflare Access** (Zero Trust policy on the hostname/path) *in addition to*
      the Bearer token (defence in depth; token alone is the current gate).
- [ ] `ADMIN_TOKEN`: ≥32 random chars (`openssl rand -hex 32`), `chmod 600 .env`, never via URL/query. Rotate: generate new → replace in `.env` → `ops/stop.sh && ops/start.sh` → distribute out-of-band; old token dies instantly (ops/README pattern).
- [ ] `EXPENSIVE_RATE_LIMIT=10` (or lower) for public tunnels; keep `JOB_QUEUE_MAX≈20`.
- [ ] Prefer a **named** tunnel (`ops/tunnel-named.md`) with a stable hostname you can
      put WAF/rate-limiting rules on; quick-tunnel URLs are for short tests only — stop promptly.
- [ ] Confirm origin binds loopback only (`127.0.0.1:8787`, default) and no port-forward bypasses the tunnel.
- [ ] Keep OS ffmpeg/ffprobe updated; run `node ops/check-env.mjs` before starting.
- [ ] Re-run probes after deploy: `BASE_URL=https://<host> ADMIN_TOKEN_FILE=… node qa/security/blackbox.mjs`.
