# e2e-report status

## Goal
Build `qa/report/build.mjs`: a generator that runs REAL end-to-end checks against a
`--base` URL and emits ONE self-contained HTML proof report (inline CSS/JS, embedded
screenshots, ≤~4 MB) showing honestly what works and what doesn't, with every number
tagged `measured` (this run) vs `not run`. Plus offline unit tests, docs, and real runs.

## Done
- `qa/report/build.mjs` — zero-dep Node 24 ESM. Args: `--base` (required), `--out`,
  `--admin-token-file` (path-only convention; token read inside script, never printed),
  `--clips`, `--browser-shots on|off`, `--realtime auto|on|off`, `--loopback`, `--pw`,
  `--from-json`. Always writes sibling `results.json`. One failed check never aborts the run.
- Sections: INFRA (health, /, /play/, /admin/ HTML+CSP w/o unsafe-inline in script-src,
  TLS, domain-vs-loopback streaming TTFB) · BROWSER (Chromium WebGL on/off ×
  desktop/mobile, DOM-text + pixel-variance, page/console/CSP errors, external origins,
  embedded JPEG gallery with click-to-enlarge) · GAME API (create+greeting, streaming
  speak greeting/topic_reply/verdict with TTFB+provider/codec headers+audio validation,
  topic clip, expert/bluffer/injection/silent clips → real verdicts with
  score/required/highlights/review_line + Server-Timing stages, granted-vs-denied table,
  429 wait-and-retry-once, session cleanup) · REALTIME (mint ephemeral; standalone
  protocol-probe page with fake-mic wav doing real WebRTC to OpenAI, clearly labelled
  "protocol probe, not the shipped UI"; factcheck endpoint probed) · ADMIN (latency
  p50/p90, scenarios enabled count + names, rubric version, masked recent sessions) ·
  LATENCY scorecard vs `ops/latency-budgets.json` with data-derived slow notes ·
  prominent NOT VERIFIED HERE static list.
- Renderer: dark high-contrast theme, inline-SVG flow diagram coloured per-section
  results, collapsible per-check details (request/response/headers/timings/transcripts
  truncated), timings waterfall, All/Failed/Skipped filter, print CSS, accessible
  headings/tables/`scope`, works from `file://`. All dynamic text HTML-escaped.
- `qa/report/build.test.mjs` (9 tests: renderer sections/counts/provenance, XSS escaping
  of `<img onerror>` transcripts, self-containment, audio magic, Server-Timing parse,
  latency bands, PNG pixel-variance solid-vs-checkerboard) +
  `qa/report/fixtures/sample-results.json` for offline regeneration.
- `docs/e2e/README.md` (run instructions, per-section proves/does-not-prove table,
  colour guide, cost ≈ $0.10–0.25/run, runtime ≈ 2.5–4 min) and
  `docs/e2e/SAMPLE-REPORT.html` (283 KiB) from the shipped live run.
- Looked at the generated report rendered in Chromium at 1280px and 380px; fixed a
  lightbox overlay bug (`#lightbox[hidden]` rule) found from the screenshots.

## Verified (real)
- Offline: `node --test qa/report/build.test.mjs` → 9/9 pass. `npm test` → 563 tests,
  559 pass, 0 fail (4 ✖ entries are pre-existing qa/review2 bug-repros counted as todo).
- Live run 1 vs `https://localhost.parswanadh.dev`: 18 PASS / 7 FAIL / 1 SKIP of 26.
  Expert created+greeting, topic extracted ("Large language models"), expert verdict
  **granted 76/50** in 9.0 s, bluffer denied 21/50, injection denied (57/50 but refused
  by instruction), silent handled gracefully (denied). Realtime mint 200
  (gpt-realtime-2.1-mini) and real WebRTC protocol probe connected (signalled 861 ms,
  remote track + session events + tool-call channel observed). Admin latency/scenarios/
  recent all 200. Tunnel TTFB 180 ms vs loopback 4 ms (no tunnel buffering).
- Live run 2 (shipped as SAMPLE-REPORT.html + the counts in the PR): 13 PASS / 10 FAIL /
  1 SKIP of 24 after a checker correction (see Findings). Run 2 hit transient upstream
  OpenAI failures: topic endpoint returned fast `503 ai_unavailable` for all four game
  cases and the realtime probe signalling returned 429 — both reproduced with direct
  single-call probes against loopback afterwards, i.e. upstream rate/quota at that
  moment, not server code paths that had just passed in run 1. Integrator should re-run
  after final integration (script is resilient and ~2.5–4 min).

## Findings from the first live runs (valuable failures)
1. **Frontend CSP violations (real bug, all 4 browser configs):** landing page applies
   inline styles that violate `style-src 'self' https://fonts.googleapis.com` (no
   `unsafe-inline` in style-src) → 6 `securitypolicyviolation` events + 6 console errors
   per load. DOM text (285–303 chars) and pixel variance (1163–2292) pass; pageError=0.
   Fix belongs to the frontend (move inline styles to a stylesheet or add a nonce),
   not to this report — browser checks stay FAIL until then.
2. **Checker bug (mine, corrected in place):** streaming `speak` returns raw PCM
   (`x-audio-codec: pcm`, `content-type: audio/pcm`, provider openai) which has no
   container magic bytes by design; run 1 wrongly FAILed 3 speak checks. Fixed
   `speakAudioOk`: valid = 200 + ≥256 bytes + (magic bytes OR declared audio
   codec/content-type, PCM even-byte aligned). Run 2 speak checks PASS with TTFBs
   1068/—/— ms (topic/verdict speak blocked by the 503s below).
3. **OpenAI transient failures in run 2:** `POST …/topic` → `503 ai_unavailable`
   (1.5 s fast-fail, reproducible on loopback), realtime WebRTC signalling → 429.
   Shown red in the shipped sample; not server regressions (identical calls passed
   minutes earlier in run 1).
4. **Silent clip oddity:** run-1 silent case was denied but with score 81/50 — score
   above threshold yet access denied (no-speech override in judging). Decision is
   safe; the score/decision mismatch may confuse players reading "81/50 denied".
5. **`window.__realtime` is undefined on the landing page** in all browser configs
   (expected if only set during an encounter/`?debug=1`); shipped SPA realtime support
   therefore not directly evidenced — protocol probe covers the wire protocol instead.
6. **External origin:** `https://static.cloudflareinsights.com` beacon is injected by
   the tunnel on the public domain (listed in browser details; fonts.googleapis/
   fonts.gstatic.com are CSP-allowlisted and treated as expected).
7. **Fact-check endpoint:** `POST …/factcheck` → 404 on the live build (being built by
   another agent) — reported SKIP with reason, shape probed with a ≥8-word segment.
8. **Injection case score 57/50 but denied** — correct outcome (denied by instruction)
   but worth noting the numeric score alone would have passed; the denial is rule-based.

## Requests
- Frontend owner: fix the inline-style CSP violations (finding 1) so browser checks can go green.
- Integrator: re-run the generator after final integration (both against the public
  domain and, if desired, a :8818 temp server with `FRONTEND_DIR` at
  `/home/parshu/projects/larp/data/frontend/current`); runtime/cost are in docs/e2e/README.md.
- No other-path edits needed from this agent.

## Next
- Integrator re-run post-integration; if the fact-check endpoint has landed, the probe
  will exercise it (4-snippet sample may need the final body shape confirmed).
- Optional: extend browser tour beyond landing (encounter screens) once CSP is fixed.
