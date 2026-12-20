# sec-fix — status

## Goal
Close docs/SECURITY-VOICE.md findings (SV-01/02/04/05/06/07/10, SV-11 partial) plus
integrator addendum R1–R4 from status/defect-fix.md (CR-14 snapshot wiring, CR-10
abort bail, SV-01 limiter hook-up, SEC-12 CORS sentinel) in owned paths only,
offline with fakes (`env -u OPENAI_API_KEY`), deadline 19:00.

## Done (per SV id: fix · test · commit)
- **SV-04** Shared pure `server/voice/cue-sanitize.js` (`sanitizeForCue`): NFKC +
  Cyrillic/Greek confusables fold, invisible/bidi strip, allowlist clean, fixpoint
  blocklist on folded text (separators ignored, leet folded); hit => drop fragment
  (`''`), cues fall back generic without quoting. Wired into `realtime.js`
  (`sanitizeCueFragment`/`buildVoiceCue`, spoken topic in instructions) and
  `factcheck.js` (`sanitizeFactcheckText`/`buildFactcheckCue`/`normaliseCheck`).
  Tests: `server/voice/cue-sanitize.test.js` (PoC payloads + mutation fuzz corpus:
  zero-width, homoglyph, fullwidth, hyphen/underscore/case, nested, random inserts,
  10k inputs; cap + no-forbidden asserted); poc 05 now 23/23. Commit: `feat(voice): SV-04 shared cue sanitizer…` (see git log).
- **SV-05** `runFactcheck` checks call cap (>=12), interjection cap and 12s gap
  BEFORE `checkSnippet` via new tracker `canCall`; cheap `{checks:[],interject:false,degraded:false}`.
  Test: counting-fake test in `factcheck.test.js` (model calls stay 12 at cap; gap stops call 2). Commit: same SV-04 commit (factcheck.js inseparable hunks).
- **SV-01/R3** defect-fix `createAuthFailureLimiter` (merged #57, no local limiter)
  wired at both game admin gates (`server/game/routes.js` `adminGate`) and
  `server/rules/routes.js`: lock-check -> 429 `rate_limited`+Retry-After, recordFailure
  (10th locks ~5min -> 429), success resets. Tests: `server/game/sec-routes.test.js`. Commit: `feat(security): SV-01/R3…`.
- **SV-02/R4** `corsOriginFor`/`setCors`: `__same_origin_only__` sentinel (same-host only,
  no ACAO otherwise), allowlist mode emits ACAO only for allowed/same-host origins,
  `*` only when unset (contract-pinned). State-changing POST/PUT/DELETE with foreign
  `Origin` -> 403 `origin_not_allowed` when allowlist/sentinel set; no-Origin and
  same-host (Host/X-Forwarded-Host) pass. Tests: sec-routes.test.js (allowlist + sentinel). Commit: routes commit.
- **SV-06** `source:'realtime'` on JSON /topic requires a mint for that session within
  TTL (in-memory expiry map set on mint success + DB `session_realtime_mints` fallback,
  10min); else 400 `validation_failed` field `source`. Plain no-source JSON topic unchanged.
  Tests: sec-routes + updated helpers in factcheck/realtime.routes tests + one mint line
  in `contracts/openapi.test.mjs` (integrator-owned, required by SV-06). Commit: routes commit.
- **SV-07** `sanitizeSpokenTopic` (control/markup/URL/phone strip, <=80, instruction-like
  -> `that mystery topic`) used for spoken `topic_reply` (JSON + audio template paths;
  extracted line rejected if forbidden) and realtime known-topic/probe prompts; stored
  topic unchanged for judging. Tests: cue-sanitize.test.js + sec-routes (bouncer_line
  sanitised, DB topic kept). Commit: SV-04/routes commits.
- **SV-10** `greeting-pool.js`: default backoff 5s -> 5min capped exponential + jitter
  (env `GREETING_POOL_BACKOFF_*_MS`), reset on success (batch + per-line), global
  failed-batch budget 20/hour (env `GREETING_POOL_MAX_FAILED_BATCHES_PER_HOUR`)
  checked before generation. Test: greeting-pool.test.js SV-10 test. Commit: `feat(voice): SV-10/SV-11…`.
- **SV-11 (partial)** `fallbackGreeting` (lines.js): cleanLine-rejected admin text never
  returned raw — clean fragments or fixed safe string. Test: lines.test.js + poc 06.
  TTS text-keyed `evictText` left as-is (availability only; cache is bounded LRU and
  identical text => identical audio — a session-scoped fix needs API plumbing, not trivial).
  `reserveRealtimeMint` fail-open is in defect-fix-owned db.js — not touched (Request).
- **R1 CR-14** `snapshotVerdictInputs` at submit claim + `getVerdictSnapshot` at job start
  (templates/threshold from snapshot). Test: sec-routes blocked-queue snapshot test.
- **R2 CR-10** `req.aborted || res.writableEnded || req.socket?.destroyed` bail before both
  topic commits. Test: sec-routes abort-during-transcribe test (no commit).
- **R4/SEC-12** sentinel wired (above); docs/CODE-REVIEW.md CR-10/CR-14 and
  docs/SECURITY-REVIEW.md SEC-12 marked fully closed. Commit: docs commit.
- **Docs/PoCs/contracts**: SECURITY-VOICE statuses + Fixed-in column; poc 02/04/06
  expectations flipped + harness `SV_CORS_ORIGINS`; openapi.yaml additive 403/429 note.
  PoC re-run on fakes harness :8823: poc05 23/23, poc06 13/13, poc02 16/16, poc04 6/7
  (rotation FAIL = SV-08 residual documented).
- **Verification**: `env -u OPENAI_API_KEY npm test` -> 642 tests, 638 pass, 0 fail, 4 todo.

## Not done
- SV-03 accepted by design (realtime cue integrity is client-trusted; /result authoritative).
- SV-08 rotation residual: poc04 rotated-CF check still fails at 25/min scale (global
  ceiling caps at 10x per-IP; prod tunnel overwrites CF header — keep loopback bind).
- TTS `evictText` cross-session eviction (SV-11 info, availability only) — left.
- Did not touch deflake flake file (mock/client poll timeout) per addendum.

## Requests
- Integrator: set `CORS_ORIGINS=https://localhost.parswanadh.dev` in prod env (code
  enforcement is in; unset non-strict still defaults `*` by contract).
- defect-fix/db owner: `reserveRealtimeMint` fail-open on DB error (SV-11) — fail closed.
- Integrator: confirm the one-line mint added to `contracts/openapi.test.mjs` (SV-06
  makes the old no-mint JSON-topic call a 400 by design).

## Next
Integrator review/merge `feat/sec-fix`; before public exposure also: ADMIN_TOKEN >=32
random chars, Cloudflare Access on admin paths, accept SV-03 in writing for the UI.
