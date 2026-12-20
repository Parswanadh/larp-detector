# Admin UI — `admin/` (static SPA, no build step)

Served by `server/static.js` at `/admin/` with a strict same-origin CSP
(`script-src 'self'; style-src 'self'` — no inline scripts/styles; bar widths
and budget-tick positions are set via CSSOM custom properties, as before).
Plain HTML/CSS/JS (`index.html`, `app.js`, `api.js`, `lib.js`, `styles.css`),
zero dependencies. The token lives in `sessionStorage` only, is sent as a
Bearer header, never logged and never put in a URL. All server-provided text
is rendered with `textContent`/DOM APIs (never `innerHTML`).

## Tabs

- **Rules** — rubric table with weight-share bars, inline weight/enable
  editing, add/edit/delete/reset custom rules, rubric history (unchanged).
- **Sessions** — recent encounters: decision (granted/denied badge), score
  (convincingness = 100 − bluff) vs required (100 − threshold in force when
  judged), review line and first highlight under the topic, verdict,
  confidence, rubric. Filter by granted/denied (applies to loaded rows).
  Opening a row shows a result card (decision, score vs required, review
  line, highlights) followed by the full audit detail; session ids are
  masked (`abcdef…stuv`). Rows are enriched best-effort with their detail
  payload so review line/highlights appear in the list.
- **Scenarios** — the playful characters: name, mission, greeting opener
  (`script.intro`) or character card (name/invitation) when one exists,
  template-line count and band count, enabled switch, Edit dialog
  (mission, character card, script including greeting lines, review
  templates per band), plus live search by name/mission/id. Edits go
  through the existing `PUT /api/scenarios/:id`, which server-side
  invalidates/refills that scenario's greeting pool — there is **no**
  greeting-pool status endpoint, so pool counts are intentionally not shown.
- **Latency** — rolling per-step timings from admin-only
  `GET /api/admin/latency` (`{window, steps:{<step>:{n,p50,p90,max}}}`,
  optional `budgets` honoured if the server ever sends one): table with
  n/p50/p90/max, budget, traffic-light status and paired p50/p90 bars with
  budget ticks. Budgets mirror `ops/latency-budgets.json`
  (greeting TTS first byte 1.0 s/2.0 s, topic-reply TTFB 2.5 s/4.0 s,
  verdict text 7 s/11 s, verdict TTFB 9 s/13 s); steps without a budget
  (e.g. `session_create_ms`, and a future `factcheck`) render automatically
  with a neutral “No budget” status. Status rule: green = p50 & p90 within
  budget, amber = p50 over but p90 within, red = p90 over. Auto-refresh
  every 10 s while the tab is open (toggleable), manual **Refresh now**,
  last-updated stamp, skeleton while the first load is in flight, and
  inline empty/error states (auto-refresh failures keep the last table
  behind an error banner instead of toasting every 10 s).
  A read-only **System & voice status** card shows what `/api/health`
  actually exposes (`ok`, `ai_configured`, `rubric_version`). The active
  TTS provider and realtime availability are not exposed by any
  admin/health endpoint, so they are deliberately not shown/invented.
- **Settings** — access-threshold slider/number (unchanged).

## UX / accessibility

Neon-club dark theme matched to the play app (`web/play/play.css` plum/
violet/gold palette; all text ≥ WCAG AA on its surface, primary button
white-on-`#7c3aed` = 5.7:1). Gold `:focus-visible` outlines, full keyboard
tab navigation (arrows/Home/End), status conveyed by text + colour (never
colour alone), accessible tables (captions, scoped headers, `data-label`
card layout ≤760 px), loading skeletons (latency, sessions), and
`prefers-reduced-motion` disables animation/transitions. Responsive at
1280 / 768 / 380 px with no horizontal overflow at 380 px.

## QA

`qa/admin/run.mjs` — nothing hardcoded; pass base URL, token file and out
dir (positional or `--base/--token-file/--out`, or env
`ADMIN_BASE_URL`/`ADMIN_TOKEN_FILE`/`ADMIN_QA_OUT`). It logs in, screenshots
every tab at 1280/768/380 (`<width>-<tab>.png` in the out dir), and asserts:
latency rows match `GET /api/admin/latency` (incl. auto-rendered future
steps such as `factcheck` when present), manual + 10 s auto-refresh stamps,
401 without a token, sessions filter/masked ids/detail score+required+
review line, scenarios count/search/toggle-restore, XSS literal rendering
(seeded `<img src=x onerror=…>` scenario stays inert text — `window.__xss`
unset, no injected element), keyboard tabs, no blank screens, no horizontal
overflow at 380 px, and **0 console/page errors + 0 CSP violations**.
Seed first with a fake-AI boot (`server/index.js` `createServer` +
`server/game/fakes.js`, metrics seeded via `server/voice/metrics.js`)
or any server that has scenarios/reports/latency samples, then:

```
env -u OPENAI_API_KEY node qa/admin/run.mjs http://127.0.0.1:8820 <token-file> <out-dir>
```

Pure helper logic (budgets, traffic lights, masking, filters) is unit
tested in `admin/lib3.test.mjs`.

## Screenshots (2026-12-20 QA run, fake-AI seeded server on :8820)

Fresh captures in the QA out dir (15 files: `1280|768|380` ×
`rules|reports|scenarios|latency|settings`, named `<width>-<tab>.png`), e.g.
`1280-latency.png` (green/amber/red rows, `factcheck` step auto-rendered),
`1280-scenarios.png` (6 seeded characters + XSS probe row as inert text),
`1280-reports.png` (score/required + review lines + granted/denied),
`380-latency.png` / `380-scenarios.png` (card layout, no overflow).
