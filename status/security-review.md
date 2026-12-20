# security-review — status

## Goal
Adversarial review of the whole backend before internet exposure via Cloudflare Tunnel;
fix confirmed issues in owned paths; deliver black-box probes + findings doc. Deadline 16:38.

## Done
- Read end-to-end: `server/index.js`, `auth.js`, `static.js`, `db.js`, `game/{routes,limits,pipeline,db}.js`,
  `media/{store,ffmpeg,transcribe}.js`, `lib/ai.js`, `rules/*`, `scoring/*`+`claims/*` prompts (read-only),
  `ops/*.sh`, `admin/`+`web/play/` rendering. Zero-dep confirmed (`package.json`).
- `qa/security/blackbox.mjs` (24 probes; env `BASE_URL`/`ADMIN_TOKEN[_FILE]`, token never printed)
  + `qa/security/blackbox.test.mjs` (9 tests, in-process fakes + real ffmpeg loopback SSRF test).
- Live run vs worktree server :8799 (real saveBody/ffmpeg): **24 PASS / 0 FAIL** (initially 2 FAIL → SEC-02 fix).
- `docs/SECURITY-REVIEW.md`: findings SEC-01…SEC-14, threat model, residual risks, tunnel checklist.

## Fixes (all in owned paths)
- SEC-01 Critical: `-protocol_whitelist file` in ffprobe+ffmpeg; extracted-output size cap.
- SEC-02 High: plain media errors → `ApiError` with path-scrubbed messages (413/415/422 no longer 500).
- SEC-03 High: bounded job queue (`JOB_QUEUE_MAX`, default 20) + `503 busy`, session stays retryable.
- SEC-04 Medium: dedicated expensive-route limiter (default 20/min/IP, `EXPENSIVE_RATE_LIMIT`; use 10 in prod).
- SEC-05 Medium: topic-extraction transcript delimiter neutralisation + 8000-char cap.
- SEC-06 Medium: CSP on `/admin`+`/play` HTML. SEC-07: bounded `drainRaw` (1 MiB).
- SEC-08: rate-limiter bucket cap 10k + throttled prune. SEC-09: media dir 0700. SEC-10: media sweep backstop 2h.
- SEC-11: static dotfile segments 404. `server/index.js`: pass through new limiter/queue opts.

## In progress
- None. Committing + pushing + PR (no merge, per instructions).

## Decisions (and why)
- Expensive-limit default 20/min not 10: existing contract tests (game-api.test.js, one shared
  server/IP) make >10 topic+submit calls/min; 10 breaks them. Env-tunable; prod checklist says 10.
- Did not raise `MIN_TOKEN_LENGTH` (8): contract tests use a 15-char token everywhere; raising
  floor is an integrator/contract change → SEC-13 open recommendation (ship ≥32-char tokens).
- Did not change CORS `*` default: contract + test-locked ('CORS * when unset') → SEC-12 open,
  deployment must set `CORS_ORIGINS`. No credentialed CORS is ever emitted.
- No `-nostdin` on ffprobe: ffmpeg 6.1 ffprobe rejects it (verified live); whitelist covers the risk.
- CSP `connect-src 'self'`: breaks only the optional cross-origin `?api=` play mode — flagged in doc.

## Requests to others
- integrator: SEC-12 (CORS default) + SEC-13 (token floor) are contract decisions — see docs table.
- scoring/claims: nothing (delimiter neutralisation already correct, verified by read).
- admin-ui2/e2e: keep `textContent`-only rendering; flag CSP if `?api=` cross-origin mode ships.
- ops: apply deployment checklist (Cloudflare Access on admin paths, CORS_ORIGINS, rotation).

## Next
- Integrator: merge after review; ops: production env per checklist before tunnel exposure.

## Verification
- `npm test` → 277 pass / 0 fail.
- `node --test "qa/security/*.test.mjs"` → 9 pass / 0 fail.
- Live: `BASE_URL=http://127.0.0.1:8799 ADMIN_TOKEN=… node qa/security/blackbox.mjs` → 24 PASS / 0 FAIL.
