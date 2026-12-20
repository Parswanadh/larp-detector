# HOF QA — Hall of Fame test harness runbook

Owner: `hof-qa` · Scope: `qa/hof/**` (except `qa/hof/media/**`), `scripts/hof-seed.mjs`,
`qa/report/hof-section.mjs`, this doc. Everything is offline-first (fakes, no OpenAI key):
always run with `env -u OPENAI_API_KEY`. Zero npm deps; Node 24 ESM. Expected cost: **$0**.

Until `feat/hof-server` merges, the harness runs against a faithful in-memory fake of
PRD §6 (`qa/hof/fake-api.mjs`). The same contract tests run black-box against the real
server by setting `HOF_BASE_URL` — tests that need the fake-only seeding hook
(`POST /__hof_test__/sessions`) SKIP honestly when it is absent (real server instead needs
a judged granted fixture session; see “Requests” in `status/hof-qa.md`).

## Commands

```bash
# 1. Contract conformance (PRD §6): boots the fake in-process, ~1 s
env -u OPENAI_API_KEY node --test qa/hof/contract.test.mjs
#    …against a real server (feat/hof-server):
HOF_BASE_URL=http://127.0.0.1:8835 HOF_ADMIN_TOKEN=<token> \
  env -u OPENAI_API_KEY node --test qa/hof/contract.test.mjs

# 2. Offline unit tests: fixtures / visual / perf helpers / report section / seed args
env -u OPENAI_API_KEY node --test qa/hof/harness.test.mjs

# 3. Full repo suite (must stay green; baseline at branch point: 646 tests)
env -u OPENAI_API_KEY npm test

# 4. Standalone fake (temp port 8835, HOF_ENABLED=1 by default for the fake)
env -u OPENAI_API_KEY node qa/hof/fake-api.mjs --port=8835
#    Admin token for the fake: hof-test-admin-token (test only, not a secret)

# 5. Seed / purge demo entries (synthetic procedural avatars only — no real people)
printf 'hof-test-admin-token' > /tmp/opencode/hof-admin-token.txt   # or real ADMIN_TOKEN file
env -u OPENAI_API_KEY node scripts/hof-seed.mjs --base http://127.0.0.1:8835 \
  --admin-token-file /tmp/opencode/hof-admin-token.txt --count 12
env -u OPENAI_API_KEY node scripts/hof-seed.mjs --base http://127.0.0.1:8835 \
  --admin-token-file /tmp/opencode/hof-admin-token.txt --purge

# 6. Performance probes (PRD §10 budgets; 500 entries, list/photo/entry-create/upload)
env -u OPENAI_API_KEY node qa/hof/perf.mjs --base http://127.0.0.1:8835 \
  --admin-token-file /tmp/opencode/hof-admin-token.txt --count 500 --runs 30
#    Flag on/off regression on existing endpoints (±5% p50):
env -u OPENAI_API_KEY node qa/hof/perf.mjs --base http://127.0.0.1:8835 \
  --admin-token-file /tmp/opencode/hof-admin-token.txt \
  --base-off http://127.0.0.1:8836 --base-on http://127.0.0.1:8835 --runs 30

# 7. E2E journey + screenshots (Chromium — MUST hold the heavy lock; ~20–40 s)
flock -w 900 /tmp/opencode/heavy.lock \
  env -u OPENAI_API_KEY node qa/hof/e2e.mjs --fake /tmp/opencode/hof-e2e
#    …against the integrated stack:
flock -w 900 /tmp/opencode/heavy.lock \
  env -u OPENAI_API_KEY node qa/hof/e2e.mjs http://127.0.0.1:<port> /tmp/opencode/hof-e2e \
  --admin-token-file /path/to/admin-token
#    Quick API-only pass (no browser):
env -u OPENAI_API_KEY node qa/hof/e2e.mjs --fake --no-browser /tmp/opencode/hof-e2e

# 8. E2E evidence report incl. the 'HALL OF FAME' section (qa/report/hof-section.mjs)
env -u OPENAI_API_KEY node qa/report/build.mjs --base http://127.0.0.1:8835 \
  --admin-token-file /tmp/opencode/hof-admin-token.txt --out /tmp/opencode/hof-report/report.html
```

Rules baked into the above: at most one server/stack at a time on the assigned temp port
(8835 for the fake); Chromium only under `flock -w 900 /tmp/opencode/heavy.lock`; never
touch the supervised server on :8787; tokens come from files, are never printed, and the
fake's demo token above is a public test fixture, not a secret.

## What each piece proves

| Artifact | Proves |
|---|---|
| `qa/hof/contract.test.mjs` (18 tests) | Every PRD §6 endpoint: shapes, status/error codes, `nosniff`/cache/ETag headers, flag-off 404s + golden `/result` keys, pagination/cursors, dense ranks & ties, boards, claim single-use (incl. concurrency), consent validation, owner-token delete, admin auth + throttle, per-IP caps, CORS/Origin, no-PII scan, hostile inputs (XSS/SSML/bidi/zero-width/emoji/NUL/very long/JSON bomb), photo guards (oversize/polyglot/bomb/mime-mismatch/EXIF). |
| `qa/hof/fake-api.mjs` | Faithful §6 fake (in-memory): name sanitiser, eligibility, ranking, settings, seed/export, EXIF-stripping stand-in re-encode, fake-only test hook. Mirrors game conventions (`{error,message}`, `not_found`/`validation_failed`/`not_eligible`/`rate_limited`/`origin_not_allowed`, CORS/Origin R4 behaviour). |
| `qa/hof/fixtures.mjs` | On-the-fly test images: valid PNG/JPEG/WebP, EXIF JPEG, oversize, polyglot, bomb header; deterministic procedural avatars (pure-JS PNG encoder, zlib). No real-person photos anywhere. |
| `scripts/hof-seed.mjs` | Admin seed endpoint when present; else player-endpoint fallback with fixture sessions + procedural avatar uploads. `--purge` removes seed data. Honest created/failed counts. |
| `qa/hof/e2e.mjs` | Journey: door name → photo held locally → verdict/eligibility → consent → entry+photo → admin approval → visible in list & `/hall-of-fame` → denied path 403 → owner delete. Asserts no photo request before consent (request log), EXIF stripped (byte scan), photo 404 before approval, screenshots 1280/768/380 WebGL on + 1280 off, CSP violations 0, console errors 0. UI selectors are probed on the integrated stack; phases that only the API could run are labelled. |
| `qa/hof/visual.mjs` | Reuses `qa/report/build.mjs` `pngVariance`; adds 8×8 average perceptual hash, Hamming distance, non-blank gate, screenshot index HTML. |
| `qa/hof/perf.mjs` | p50/p90 for `GET /api/hof`, photo GET, entry create, photo upload vs PRD §10 budgets (50/30/150/800 ms); flag-off/on existing-endpoint comparison within ±5% (ops/latency-check style). Steps needing a fixture hook SKIP honestly on the real server until seeded sessions exist. |
| `qa/report/hof-section.mjs` | `HALL OF FAME` section in the e2e evidence report: flag state, list/ranking sanity, stats consistency, privacy scan, photo guards, city-render (SKIP/not-run unless a screenshot fn is injected). `measured`/`not run` provenance exactly like other sections. Hooked into `qa/report/build.mjs` (one import + one collector call). |

## PRD §14 acceptance-criteria matrix

| # | Criterion (short) | Proven by (exact check) | Status on fake | Needs real stack/hardware? |
|---|---|---|---|---|
| 1 | Name by voice (confirm chip) + typing; unsafe → Mystery Guest + flagged | Contract: `PUT …/player` sanitiser table; `POST …/name` shape/confidence/400/413. Voice *line* use + confirm chip are `hof-door`/`hof-voice` UI. | API ✅ / UI chip ⏳ | Real ASR accuracy + realtime `set_name` need live AI (offline fakes only here); bouncer-line rendering needs integrated UI. |
| 2 | Camera shot retake/skip; **no photo request before consent** | `qa/hof/e2e.mjs`: `photo.held-locally`, `photo.no-request-before-consent` (request log). Fake-camera capture UI is `hof-door`; e2e probes its selectors on the integrated stack. | API journey ✅ / door UI ⏳ | Real camera permission UX needs a real device/browser profile; Chromium fake camera used here. |
| 3 | Eligible can post; visible after approval; ineligible/denied/injection/no-speech 403 | Contract eligibility table + `e2e.mjs` (`verdict.eligible`, `wall.visible-in-list`, `denied.cannot-post`). | ✅ (fake) | Re-verify on real stack with judged fixtures. |
| 4 | Photo pipeline strips EXIF/GPS, rejects non-images/polyglots/oversize/bombs; 512² JPEG; approved-only | Contract photo tests + `hof-media` suite (`qa/hof/media/**`, sibling agent). Fake re-encode is a stand-in (metadata strip only). | Fake ✅ / real re-encode ⏳ (`hof-media`) | ffmpeg re-encode + 512² output verified by `hof-media` tests on the real server. |
| 5 | City renders WebGL on/off, 1280/768/380, ≥50 fps desktop, list keyboard-nav, detail + “Beat this score”, “Find me” | `e2e.mjs` screenshots (SwiftShader + WebGL-off) + visual non-blank/phash; `hof-section` city-render check. fps/list/detail/Find-me are `hof-city` UI. | Screenshots ✅ (fake page) / city UI ⏳ | **Real GPU fps, phone frame rates, touch/keyboard “Find me” flight: NOT verifiable here** (SwiftShader software GL only). Real-device pass required. |
| 6 | Admin approve/reject/remove, threshold, seed/purge; owner delete; retention purge | Contract admin tests + seed `--purge`; retention job is `hof-server` (fake has `retention_days` setting only). Admin *UI* tab is `hof-admin`. | API ✅ / retention job ⏳ | Retention purge needs real server clock job; verify after merge. |
| 7 | Flag off ⇒ 404/unchanged; `npm test` green; OpenAPI conformance; PoC suite | Contract flag-off test (golden `/result` keys) against fake; `hof-sec` owns PoCs (`qa/security-hof/**`). OpenAPI additions land with `hof-server`. | Flag-off ✅ (fake) | OpenAPI conformance + PoC rerun on integrated build by integrator. |
| 8 | No secret/PII in logs; no real-person photos; screenshots attached | Contract no-PII scan; `hof-section` privacy check; fixtures are procedural only; e2e writes screenshots + `index.html` + JSON. Log scanning of the *real* server is `hof-sec`/integrator. | ✅ (responses) | Full log audit on live server at rollout. |

Items that **cannot** be verified without real hardware/services (honest list):
real-GPU/phone fps and WebGL behaviour, real camera/mic quality and permission flows,
Mobile Safari, live ASR name accuracy, audible TTS/persona quality, Cloudflare-Access
admin auth on the public domain, and load beyond the small probe samples.

## Go / no-go checklist for `HOF_ENABLED=1` on the live server

- [ ] `feat/hof-server` merged; `HOF_BASE_URL` contract run (step 1) green against the real build (hook-dependent tests replaced by judged fixtures or explicitly accepted as SKIP).
- [ ] `env -u OPENAI_API_KEY npm test` green with ≥ pre-HoF pass count, 0 fail.
- [ ] Fake-stack e2e (step 7) and integrated-stack e2e both green; screenshots read by a human and attached via the evidence report (step 8), `HALL OF FAME` section shows no FAIL.
- [ ] Perf probe (step 6) within §10 budgets at 500 entries; flag on/off existing-endpoint p50 within ±5%.
- [ ] `hof-media` photo suite green (real re-encode, bomb/polyglot guards); `hof-sec` PoC suite 0 findings ≥ Medium.
- [ ] Admin UI tab smoke: approve/reject/remove, threshold change, seed 12 → purge, export CSV (no photos).
- [ ] Privacy: `docs/HOF-PRIVACY.md` present, `photo_review=admin`, consent copy matches moderation mode, retention set by organiser, seed data is DEMO-ribboned or purged before public exposure.
- [ ] Rollback rehearsed: `HOF_ENABLED=0` ⇒ HoF routes 404 and `/result` unchanged (contract flag-off test), no live-server restart performed outside the integrator's window.
- [ ] Real-device spot check (phone + desktop GPU): city fps, camera capture, “Find me”, owner delete from manage link.

Any unchecked box = **no-go** until the integrator records why it is waived here.
