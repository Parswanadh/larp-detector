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
- **Hall of Fame** — moderation queue for wall entries (PRD §6/§7/§16; see the
  Hall of Fame section below).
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

## Hall of Fame tab (`panel-hof`)

Moderation for `Larp City` wall entries against the PRD §6 admin API
(`GET /api/admin/hof?status=…&limit&cursor`, `POST …/:id/{approve|reject|remove}`,
`GET|PUT …/settings`, `POST|DELETE …/seed`, `GET …/export`) plus the public
`GET /api/hof/stats` for read-only flags. Everything player-supplied renders
via `textContent` only — no `innerHTML` anywhere in the tab.

- **Pending queue** — card grid: lazy same-origin photo thumbnail (tap to
  enlarge in a focus-trapped viewer dialog, Esc closes), display name, topic,
  score-vs-required bar, review line, scenario, waiting age, masked id.
  Approve / Reject / Remove (reason preset dropdown + free text ≤ 200 chars).
  Keyboard: `A` approve, `R` reject, `J`/`K` next/previous, `?` help overlay
  (ignored while typing or while a dialog is open). **Approve clean
  text-only (N)** bulk-approves loaded entries with no photo, links, markup
  or impersonation words. Actions are optimistic with rollback + toast on
  error. Auto-poll every 20 s while the tab is open (paused in dialogs /
  while typing), manual Refresh, skeleton, and the empty state
  “Nothing waiting — the door is quiet”. The tab shows a pending-count badge,
  and the summary strip shows queue depth + oldest pending age.
- **Approved** — ranked grid (`#rank`, DEMO ribbon where seeded) with
  Remove-with-reason. **Rejected / Removed log** — status filter
  (rejected|removed), reasons and the server audit trail, with
  cursor **Load more** pagination on every list (page size 6).
- **Settings** — `enabled`, `min_score` (slider + number, showing the current
  `required` from `/api/settings` and the recommended default
  `max(required+15, 65)`), `board_size`, `photo_review` (`admin|auto`, with a
  warning that “auto” needs image moderation that sends photos to a third
  party), `auto_approve_text`, `retention_days` (info text: approved entries
  use this value; pending are purged after 14 d and rejected after 7 d,
  fixed), `per_ip_daily_cap`, `name_blocklist` chips (add/remove, paste
  import by line/comma/semicolon), and the PRD §16 fields: `photos_enabled`
  (“turn off for youth/school events”), `persist_owner_token` (“turn off for
  shared kiosks”), `contact` (≤ 120 chars, shown to players for takedowns).
  `image_moderation` is a **read-only status chip** sourced from
  `GET /api/hof/stats` (server-env controlled, never editable here).
  Client validation mirrors the server ranges (`admin/lib.js`
  `validateHofSettings`, unit-tested in `admin/libhof.test.mjs`); server
  `details[]` errors are mapped back onto the same per-field slots.
- **Demo data** — Seed N (1–50, confirm dialog) / Purge demo entries
  (confirm dialog showing the loaded DEMO count), DEMO ribbon in every list.
- **Export CSV** — token-authorised `fetch` (Bearer header, never in the URL)
  → blob download `hall-of-fame-export.csv`.
- **Latency strip** — “Hall of Fame pending” + “Oldest pending age” rows are
  added to the System & voice status card **only** when the server exposes
  them (`hof_pending`/`hof_oldest_pending_age_ms` on `/api/health`, or a
  loaded pending queue); otherwise they are omitted, never invented.
- **Photos** — only same-origin `/api/…` URLs from the entry payload
  (`photo_url`/`photo_thumb_url`/`thumb_url`) are used as `<img src>`
  (`safeHofPhotoUrl` in `lib.js`); approved photos load directly, and a
  thumb the server refuses degrades to the avatar tile.

Fake API for offline QA: `qa/admin/fake-hof.mjs` implements the §6 admin
endpoints in memory (24 seeded entries incl. hostile/XSS, RTL, emoji and
400-char fixtures, procedurally generated PNG thumbs, a `hof_flaky500…`
entry whose approve always 500s for rollback testing) plus the minimal
non-HoF admin surface `qa/admin/run.mjs` needs:

```
ADMIN_TOKEN=devtoken PORT=8832 env -u OPENAI_API_KEY node qa/admin/fake-hof.mjs
flock -w 900 /tmp/opencode/heavy.lock env -u OPENAI_API_KEY node qa/admin/run.mjs \
  http://127.0.0.1:8832 /tmp/opencode/hof-admin-qa/token.txt /tmp/opencode/hof-admin-qa/shots
```

When the real HoF server is not deployed the HoF sections of `run.mjs`
skip with a note instead of failing, so the suite stays green against a
pre-HoF server.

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

### Hall of Fame screenshots (2026-12-20, `qa/admin/fake-hof.mjs` on :8832)

Read and checked after capture: `1280-hof.png` (pending grid, count badge,
hostile name/topic/review as inert text, DEMO ribbon, score bars),
`1280-hof-approved.png` (ranks `#1…`, DEMO ribbon, Load more),
`1280-hof-log.png` (reasons + audit trail),
`1280-hof-settings.png` (§16 toggles, contact, retention 14 d/7 d note,
read-only image-moderation chip OFF, blocklist chips, demo seed/purge),
plus `768-hof-{pending,approved,log,settings}.png` and
`380-hof-{pending,approved,log,settings}.png` (single-column cards,
no horizontal overflow at 380 px). Final fake-server run:
`RESULT pass=154 fail=0`, 0 console errors, 0 CSP violations (the two
forced-500 resource logs from the rollback fixture are filtered and noted).
