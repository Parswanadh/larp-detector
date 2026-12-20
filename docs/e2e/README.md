# E2E proof report — "does it work end to end?"

`qa/report/build.mjs` runs **real** checks against a live base URL and emits **one
self-contained HTML file** (inline CSS/JS, screenshots embedded as base64 JPEG,
no external requests, works from `file://`). It is built to be read by a
non-technical person: green = measured working in this run, red = measured
broken, grey = skipped / not run (with the reason). Every number is tagged
`measured` (from this run) or `not run` — modelled numbers are never presented
as measured, and failures are shown, not hidden.

## Run it

```bash
# Full live run (public domain + timings + admin + realtime + browser shots)
env -u OPENAI_API_KEY node qa/report/build.mjs \
  --base https://localhost.parswanadh.dev \
  --out /tmp/opencode/e2e-report/live-report.html \
  --admin-token-file /home/parshu/projects/larp/secrets/admin_token \
  --clips /tmp/opencode/e2e-cache \
  --browser-shots on --realtime auto \
  --loopback http://127.0.0.1:8787

# Regenerate the HTML offline from a previous run's raw data
env -u OPENAI_API_KEY node qa/report/build.mjs --from-json results.json --out report.html
```

Options: `--base <URL>` (required), `--out file.html`, `--admin-token-file <path>`
(path only — the token is read inside the script when given and never printed),
`--clips <dir>` (default `/tmp/opencode/e2e-cache`), `--browser-shots on|off`,
`--realtime auto|on|off`, `--loopback <URL>` (tunnel-vs-local TTFB comparison),
`--pw <path>` / `PW_MODULE` env (default
`/home/parshu/tools/pw/node_modules/playwright/index.mjs`). The script always
writes a raw `results.json` next to the HTML (image bytes omitted there; they
live in the HTML). One failed check never aborts the run.

**Cost per full run:** ≈ $0.10–0.25 of OpenAI usage (4 judging cases + topic
calls + TTS + one realtime mint/probe), well under the $0.40 cap.
**Runtime:** ≈ 2.5–4 minutes.

## What each section proves — and does not prove

| Section | Proves (measured this run) | Does NOT prove |
|---|---|---|
| INFRA | `/api/health`, `/`, `/play/`, `/admin/` serve HTML with CSP (no `unsafe-inline` in `script-src`); TLS verifies; domain-vs-loopback streaming TTFB (tunnel doesn't buffer). | Anything about the game logic or visuals. |
| BROWSER | Landing page renders real text with non-uniform pixels in Chromium with WebGL on (SwiftShader) and WebGL off, desktop + mobile widths; page/console/CSP error counts; external origins listed. | Real-GPU rendering, Safari, or that the 3D scene is pretty — only that it's not blank/erroring. |
| GAME API | The real public API flow: create session + generated greeting → streaming `speak` (TTFB, provider/codec headers, valid audio or honest 503 fallback) → topic clip → extracted topic + bouncer line → expert/bluffer/injection/silent clips → real verdicts with score/required/highlights/review_line and per-stage `Server-Timing`. Injection must stay denied; silence must degrade gracefully. | That a human would find the judging fair or fun; LLM scoring is probabilistic (expert expectation can occasionally miss). |
| REALTIME | `POST …/realtime` mints a real ephemeral session; a **protocol probe** (standalone page served by the script, labelled as such — not the shipped UI) negotiates real WebRTC browser↔OpenAI with a fake mic playing the topic+expert clips; connect/first-audio/tool-call events recorded. Fact-check endpoint probed (SKIP with reason if absent). | The shipped SPA's realtime UX or the model's wording quality. |
| ADMIN | With `--admin-token-file`: latency p50/p90 steps, scenario list with enabled count + character names, rubric version, recent sessions (ids masked to 6 chars, no PII). | Admin auth behind Cloudflare Access on the public domain. |
| LATENCY | Measured step times from this run vs `ops/latency-budgets.json` (green ≤p50, amber ≤p90, red over), plus data-derived "what is slow and why" notes. | Long-run percentiles — this is a small sample from one run. |

The **Not verified here** section in every report lists what no automated run
can claim: real GPU Chrome/Opera GX, audible voice quality (agents can't hear;
Sarvam vs OpenAI timbre untested by ear), real microphones/echo, mobile Safari,
load beyond a few sessions, Cloudflare Access admin auth, realtime wording
quality, and live fact-check accuracy beyond a small sample.

## Reading the colours

- **Green PASS** — the check ran and the expectation held (measured).
- **Red FAIL** — the check ran and the expectation did not hold. The actual
  value and reason are printed; nothing is hidden.
- **Grey SKIP** — not run or not applicable (reason shown, e.g. no admin token
  file, realtime endpoint returning 503, fact-check not yet deployed).

## Tests

```bash
node --test qa/report/build.test.mjs   # renderer, XSS escaping, provenance, counting, pixel variance
npm test                               # whole repo stays green
```
