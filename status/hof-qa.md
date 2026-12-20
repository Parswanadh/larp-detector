# hof-qa status

## Goal
Build the Hall of Fame QA harness (PRD §6 contract suite, fake API, fixtures/seed, e2e
journey, visual + perf probes, report section, runbook + §14 AC matrix) that runs against
a faithful fake now and the real `feat/hof-server` build unchanged later.

## Done
- `qa/hof/fake-api.mjs` — faithful in-memory PRD §6 fake (player/name/result+hof, entries,
  photo upload with metadata-strip stand-in + bomb/polyglot guards, boards/ranks/ETag,
  stats, admin CRUD/settings/seed/export, CORS/Origin, admin throttle, per-IP cap,
  fake-only `/__hof_test__/sessions` hook). Standalone on `--port=8835` (enabled by default).
- `qa/hof/contract.test.mjs` — 18 black-box tests (§6 shapes/codes/headers, flag-off golden
  `/result`, sanitiser table, eligibility, consent, claim single-use + concurrency,
  photo guards + EXIF, pagination/dense-rank ties, admin auth/throttle/seed/export,
  owner delete, no-PII scan, hostile inputs incl. JSON bomb, CORS, rate cap).
  `HOF_BASE_URL` mode runs the same tests against a real server (hook-dependent ones SKIP).
- `qa/hof/fixtures.mjs` — pure-JS PNG encoder (zlib), deterministic procedural avatars
  (geometric/cartoon, never real people), valid PNG/JPEG/WebP, EXIF/oversize/polyglot/bomb fixtures.
- `scripts/hof-seed.mjs` — `--base/--admin-token-file/--count/--purge/--no-photo`;
  admin seed endpoint first, player-endpoint fallback with procedural avatars; honest counts.
- `qa/hof/e2e.mjs` — journey (door name → photo held locally → verdict → consent → entry+
  photo → approval → list visible; denied 403; owner delete) with request-log assertion
  “no photo before consent”, EXIF byte-scan, photo-404-before-approval, Playwright
  screenshots 1280/768/380 + WebGL-off, CSP/console = 0. UI selectors probed on real stack.
- `qa/hof/visual.mjs` — reuses `qa/report/build.mjs` `pngVariance`; phash/Hamming/non-blank/index.
- `qa/hof/perf.mjs` — §10 budget probes (list/photo/create/upload at 500 seeded), flag on/off ±5%.
- `qa/report/hof-section.mjs` + one-import hook in `qa/report/build.mjs` (`HALL OF FAME` section,
  measured/not-run provenance).
- `docs/HOF-QA.md` — runbook (commands, ports, flock, $0), §14 AC matrix, go/no-go checklist.

## Verified (against FAKE; `feat/hof-server` did not exist at build time — checked 18:34)
- `env -u OPENAI_API_KEY node --test qa/hof/contract.test.mjs` → 18 pass, 0 fail.
- `env -u OPENAI_API_KEY node --test qa/hof/harness.test.mjs` → 9 pass (fixtures/visual/perf/section/seed).
- `env -u OPENAI_API_KEY npm test` → **673 tests, 671 pass, 0 fail, 2 todo** (pre-existing
  review2 todos; baseline was 646 tests / 644 pass / 2 todo → +27 new passing).
- E2E: `flock -w 900 /tmp/opencode/heavy.lock env -u OPENAI_API_KEY node qa/hof/e2e.mjs --fake /tmp/opencode/hof-e2e`
  → 17/17 ok (incl. EXIF stripped 264→207 bytes, photo 404 pre-approval, 0 CSP/console).
- Seed CLI: admin seed 12 → HTTP 201; `--purge` → `{"purged":512}` after perf seeding.
- Perf CLI (fake, loopback — indicative only): list p50 12 ms ≤50, photo 4 ms ≤30,
  create 4 ms ≤150, upload 4 ms ≤800 (`qa/hof/perf.mjs --count 500 --runs 20`).
- Evidence report: `qa/report/build.mjs` vs fake → `HALL OF FAME (5/6 passed)`
  (city-render SKIP/not-run without injected screenshotFn; game-admin FAILs are the fake
  lacking game admin endpoints, shown honestly).

## Requests
- `hof-server`: when `feat/hof-server` lands, integrator re-runs contract suite with
  `HOF_BASE_URL` + real admin token; provide either a judged-granted fixture path or accept
  hook-dependent SKIPs for eligibility/entry tests (`/__hof_test__` is fake-only by design).
- `hof-media`: real 512² re-encode + ffprobe guards are yours; fake only strips metadata.
  AC-4 stays open until your suite runs on the integrated build.
- `hof-city`/`hof-door`/`hof-admin`: e2e probes `[data-hof-door], #hof-name,
  input[name=player_name], [data-testid*=hof]` and admin-UI approval; tell integrator if
  final selectors differ so `qa/hof/e2e.mjs` can be pointed at them.
- Integrator: real-GPU/phone fps, real camera, retention-job and log-PII audits are NOT
  verifiable in this harness (see docs/HOF-QA.md matrix) — schedule device pass before go-live.

## Next
- Integrator: merge, re-run contract + e2e + perf against integrated stack, run
  `qa/report/build.mjs` for the evidence report, work the go/no-go checklist in docs/HOF-QA.md.
- `hof-sec` PoCs (`qa/security-hof/**`) complement the contract hostile-input tests.
