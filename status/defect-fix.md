# defect-fix — status

## Goal
Close open P2s CR-10/12/14/17/18 + SEC-12/13 (additive hardening), then SV-08/SV-09
and the SV-01 helper from sec-voice PR #51 (merged via origin/main merge e99ef7c).

## Done (per defect: fix · test · commit)
- **CR-12** sliding-window rate limiter ends 2x boundary burst · `test/defect-fix.test.js`
  boundary + age-out + bounded-memory tests; qa/review todo flipped · `985a64a`
- **SEC-13** `server/auth.js`: <24-char token warns loudly (length only); refuses under
  `STRICT_SECURITY=1`/`NODE_ENV=production`; 8-char floor + contract tokens unchanged ·
  warn/strict unit tests · `e8e0a1f`
- **SEC-12** `server/index.js:resolveCorsOrigins`: non-strict `*` unchanged; strict+unset
  warns and passes `__same_origin_only__` sentinel; `STRICT_SECURITY` documented in
  DEPLOY.md · strict/non-strict integration tests · `e8e0a1f`
- **CR-14 (db part)** `server/game/db.js`: guarded `sessions.verdict_snapshot_json`
  migration (PRAGMA check, NULL default, existing rows preserved) +
  `snapshotVerdictInputs`/`getVerdictSnapshot` (threshold+templates+rubric_version) ·
  snapshot-survives-edit/restart + old-schema migration tests · `00c8c90`
- **CR-10 (index part)** `server/index.js:routeTimeoutMs`: default 30s, topic/submit 120s,
  streaming speak 180s reset-on-write; global `requestTimeout`=max-budget backstop,
  `headersTimeout` 15s + `keepAliveTimeout` 5s unchanged · helper classification +
  slow-topic (350ms vs 120ms default budget) + slow-speak integration tests · `74aeb85`
- **SV-08** `server/game/limits.js`: `normalizeIp` (bare IP literals only, IPv4-mapped
  unwrap, IPv6 lower-case; junk/brackets/commas rejected, loopback trust kept) +
  IP-independent global ceiling (default 10× per-IP, `GLOBAL_EXPENSIVE_RATE_LIMIT` env) ·
  clientIp + rotation/global + env tests · `7764f36`
- **SV-09** `server/static.js`: `.map` 404 unless `SERVE_SOURCEMAPS=1` (admin/play SPA +
  frontend); `sanitizeConnectSrcExtra` keeps only bare `https://host[:port]`/`wss://…`
  (rejects `*`, `data:`, `blob:`, http/ws incl. wildcards, `;`/quotes/paths; log+ignore) ·
  sanitizer + .map 404/200 integration tests · `7764f36`
- **SV-01 helper** `createAuthFailureLimiter({max=10,windowMs=60000,lockMs=300000})` in
  `server/game/limits.js` (check/recordFailure/reset/prune, 10k-key bound, no lock
  extension) · lock/reset/window/bounded tests · `7764f36`. Wiring = Request below.
- Docs: CODE-REVIEW rows CR-10/12/14 updated; SECURITY-REVIEW rows SEC-12/13 updated;
  DEPLOY env rows for `STRICT_SECURITY`, `GLOBAL_EXPENSIVE_RATE_LIMIT`, `SERVE_SOURCEMAPS`.

## Not done / Requests (exact diffs for owners)
### R1 — live-server (routes.js): CR-14 wiring (snapshot at submit, use at job time)
```diff
--- a/server/game/routes.js
+++ b/server/game/routes.js
-import { ..., getThreshold, ... } from './db.js';
+import { ..., getThreshold, getVerdictSnapshot, snapshotVerdictInputs, ... } from './db.js';
 // submit claim (~line 756): after the atomic claim succeeds, inside the same flow:
+        snapshotVerdictInputs(db, sessionId); // CR-14: freeze threshold+templates+rubric_version at submit
 // job start (~lines 366-367):
-      const scenario=getScenario(db,row.scenario_id);
-      const threshold=getThreshold(db);
+      const snap=getVerdictSnapshot(db,sessionId);
+      const scenario=snap?.templates ? {...getScenario(db,row.scenario_id), templates:snap.templates} : getScenario(db,row.scenario_id);
+      const threshold=snap?.threshold ?? getThreshold(db);
```
(Also pass `threshold` already snapshotted into the report as today.)

### R2 — live-server (routes.js): CR-10 `req.aborted` bail before topic commit
At both topic commits (~lines 650 and 724, before the UPDATE transaction):
```diff
+          if (req.aborted || res.writableEnded) return; // CR-10: client gone — do not commit/spend more
```

### R3 — integrator/live-server: SV-01 hook-up for `createAuthFailureLimiter`
```diff
--- a/server/game/routes.js
+++ b/server/game/routes.js
+import { createAuthFailureLimiter, clientIp } from './limits.js'; // clientIp already imported in this file
+export const authFailureLimiter = createAuthFailureLimiter(); // near other limiters (~line 222)
 // both admin gates (lines 958 and 964 after the #52 merge; 856/862 before it):
-      if(!isAuthorized(req,adminToken)){ await discardBody(req).catch(()=>{}); throw unauthorized(); }
+      { const _lock=authFailureLimiter.check(clientIp(req));
+        if(!_lock.ok){ res.setHeader('Retry-After',String(_lock.retryAfter)); await discardBody(req).catch(()=>{}); throw new ApiError(429,'rate_limited','Too many failed attempts'); } }
+      if(!isAuthorized(req,adminToken)){ const _rl=authFailureLimiter.recordFailure(clientIp(req)); await discardBody(req).catch(()=>{});
+        if(!_rl.ok){ res.setHeader('Retry-After',String(_rl.retryAfter)); throw new ApiError(429,'rate_limited','Too many failed attempts'); } throw unauthorized(); }
+      authFailureLimiter.reset(clientIp(req));
--- a/server/rules/routes.js
+++ b/server/rules/routes.js
+import { createAuthFailureLimiter } from '../game/limits.js'; // + clientIp from same module
 // createApiHandler: const authFailureLimiter = createAuthFailureLimiter();
 // line ~28 gate: same check/recordFailure/reset shape as above (429 rate_limited + Retry-After).
```
### R4 — live-server (routes.js): SEC-12 sentinel semantics
In `corsOriginFor` (~line 271), before the `!corsOrigins` branch:
```diff
+    if (corsOrigins === '__same_origin_only__') { const o=req.headers.origin; try { if (o && new URL(o).host === req.headers.host) return o; } catch {} return ''; }
```
and in `setCors`, skip setting `Access-Control-Allow-Origin` when the helper returns `''`.

### R5 — judge-speed: CR-17 + CR-18 (failing `todo` tests written, precise)
- CR-17 in `test/defect-fix.test.js`: low-confidence FIRST duplicate (c=0.1) must block a
  later valid duplicate per "first wins" (`server/scoring/aggregate.js` evaluated-only-on-
  success). Zero-claim factual sub-case still needs the integrator decision noted in docs.
- CR-18 in `test/defect-fix.test.js`: evidence quote present only after char 50000 must be
  dropped — validate against `safeTranscript`, not the original (`server/scoring/rules.js`).

## Verification
- `env -u OPENAI_API_KEY npm test` → (pre-#52-merge) 585/580/0/5; final after merging
  origin/main #52–#54: 623 tests, 619 pass, 0 fail, 4 todo (2 new CR-17/18 todos).
- Flaky files 5×: `node --test "qa/chaos/*.test.mjs" "qa/review2/*.test.mjs" "qa/review/*.test.mjs"`
  → 5/5 runs: 70 tests, 67 pass, 0 fail, 3 todo each.

## Next
Integrator: apply R1–R4 (small routes.js diffs) + assign R5 to judge-speed; then flip the
CR-17/18 todos and close CR-10/CR-14 doc rows fully. No public API/response-shape changes made.
