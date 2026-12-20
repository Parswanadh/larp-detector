# admin-latency status

## Goal
Admin dashboard shows the new capabilities, polished: (1) latency panel from
`GET /api/admin/latency` vs budgets, auto-refresh, future steps (factcheck)
auto-render; (2) scenarios/characters polish for the 6 playful characters;
(3) sessions/results with score+required+decision+review_line+highlights,
masked ids, granted/denied filter; (4) voice/TTS/realtime visibility only if
an existing endpoint exposes it; (5) UX/a11y/responsive/neon-club dark;
(6) XSS-safe rendering, token handling unchanged.

## Done
- `admin/index.html` — new **Latency** tab (table + legend + voice/status
  card + refresh/auto-refresh + last-updated stamp + skeleton/empty/error
  states); Sessions tab renamed (id kept `tab-reports`) with decision filter;
  Scenarios with search + count.
- `admin/app.js` — latency loader/renderer (10 s auto-refresh only while the
  tab is open & visible, manual refresh, inline error banner, no toast spam),
  voice status from `/api/health` only; sessions enriched best-effort from
  report details (review_line/highlights/threshold), score = 100−bluff vs
  required = 100−threshold, masked session ids, result-card detail;
  scenarios rows show mission, greeting opener or character card, template
  lines/bands, enabled toggle with rollback-safe refresh.
- `admin/lib.js` (+`lib3.test.mjs`) — pure helpers: budgets mirroring
  `ops/latency-budgets.json` with server-`budgets` override, step→budget
  mapping, traffic-light status, step ordering (unknown steps incl.
  `factcheck` sort in automatically), `formatMs`, score/required, `maskId`,
  report filter.
- `admin/styles.css` — neon-club dark theme (play-app palette, WCAG AA
  text, gold focus outline), latency bars/ticks, skeletons, reduced-motion,
  760/430 px card layouts, wrapping tabs at 380 px.
- `admin/dev-mock.mjs` — mock `GET /api/admin/latency` + `ai_configured` in
  mock health so the panel works against the dev mock too.
- `qa/admin/run.mjs` — generic Playwright QA (base/token-file/out-dir args
  or env, nothing hardcoded, token never printed): 15 screenshots
  (1280/768/380 × 5 tabs) + assertions incl. 0 console errors / 0 CSP
  violations / XSS inertness / masked ids / toggle restore.
- `docs/ADMIN-UI.md` — what’s new, how it maps to endpoints, how to run QA,
  screenshot list. No server routes changed; no new endpoints invented.

## Verified
- Playwright against a fake-AI boot of the real server on :8820 (worktree
  code, metrics seeded incl. a `factcheck` step, 5 encounters via the public
  API: 3 granted / 2 denied, 7 scenarios incl. an `<img onerror>` probe):
  **91 pass / 0 fail**, twice (before/after screenshot-driven fixes).
  Screenshots read and iterated: `1280-latency.png`, `1280-scenarios.png`,
  `1280-reports.png`, `1280-rules.png`, `380-latency.png`,
  `380-scenarios.png` (+ rerun `1280-reports`/`380-latency` after fixes).
- `node --test admin/*.test.mjs`: 16/16 pass.
- Full `npm test`: 554 pass / 2 fail / 560 tests — the 2 failures are
  timing flakes in untouched files (`mock/client.test.mjs` pollResult,
  `server/game/game-api.test.js` judge-failure); both files pass isolated
  (28/28). No admin test failed in the full run.

## Requests
- **Backend/integrator**: no greeting-pool status endpoint exists, so pool
  depth/health is not shown (scenario edits already invalidate/refill
  server-side). Consider `GET /api/admin/greeting-pool` ({scenario_id, size,
  target, ready}) if per-character pool visibility is wanted.
- **Backend/integrator**: `/api/health` exposes only `ok/rubric_version/
  ai_configured`; active TTS provider and realtime availability are not
  exposed on any admin/health endpoint, so they are omitted rather than
  invented. If wanted, add e.g. `tts_provider` + `realtime_enabled` to
  `/api/health` (or an admin status endpoint) and the card will render them.
- **Backend (factcheck agent)**: any step name works — `factcheck` already
  auto-renders unbudgeted; to get a traffic light, add a
  `factcheck…` budget to `ops/latency-budgets.json` (the UI mirrors that
  file and also honours a `budgets` field on the latency response).
- Optional: `GET /api/reports` summary could carry `review_line`,
  `highlights`, `threshold` to avoid the per-row detail enrichment fetches.

## Next
- Integrator: merge; on the live server confirm the Latency tab against
  real samples (fake-boot numbers in QA shots are seeded/artificial).
- Follow-ups if endpoints land: greeting-pool counts, TTS provider +
  realtime flag in the voice card.
