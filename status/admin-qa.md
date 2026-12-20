# admin-qa status

## Goal
Drive the REAL server (http://127.0.0.1:8787, /admin/) with a Playwright suite covering login, Rules (11), Reports, Scenarios (6), Settings, XSS, keyboard nav and 380px layout; investigate the earlier Reports-tab `waitForSelector('#reports-body tr')` timeout + UI report-delete failure; fix real bugs in `admin/**`; restore all touched state.

## Done (bugs found/fixed)
- **Suite written**: `qa/admin/real-server.mjs` (Playwright from `/home/parshu/tools/pw/...`; base URL + token file via `--base/--token-file` args or `ADMIN_BASE_URL`/`ADMIN_TOKEN_FILE` env; token value never printed/hardcoded). Screenshots at `/tmp/opencode/adminqa-reports-detail.png`, `adminqa-scenarios-dialog.png`, `adminqa-mobile-380.png` — all three viewed; detail shows rule scores/claims/transcripts, dialog populated, mobile cards stack without overflow.
- **Earlier Reports timeout/delete: NOT reproduced — no UI bug found.** In run 1 `page.waitForSelector('#reports-body tr', {state:'visible'})` succeeded right after clicking Reports (2 rows), and delete-with-confirm worked end-to-end (204 → row removed → API GET 404). Most likely the earlier script raced boot/login or a short default timeout. No product fix made for this; see Requests.
- **Bug fixed (client/server validation mismatch)**: `admin/lib.js` `validateScenario` accepted a partial `character_card` (empty invitation/reason, empty facts) that the real server 400s (`server/game/routes.js`). The server error did map inline correctly (proven in run 1, `#e-cc-invitation`), but the client now mirrors the server up front (name 1–120, invitation/reason 1–500, facts 1–10 non-empty). Unit test added in `admin/lib2.test.mjs` (`node --test admin/*.test.mjs` → 11/11 pass).
- **Suite-only bugs fixed during runs** (not product bugs): Chromium "Failed to load resource 4xx" console logs for expected 401/400 probes now filtered; XSS probe names carry a timestamp suffix (scenarios can't be deleted — see Requests — so re-runs 409 on slug collision); reports-row assertion relaxed for the shared DB (concurrent agents added reports mid-run); `ADMIN_QA_SKIP_REPORT_DELETE=1` re-run guard so repeat runs don't keep deleting pre-existing reports.
- **Contract checks verified against the real server**: rule PUT is partial (`diffRule` changed-fields-only works: toggle, inline weight, edit all persisted); scenario edit sends full object **without** `id` (server 400s `id` as unknown field — proven by curl `details:[{field:"id",message:"unknown field"}]`); scenario row toggle sends partial `{enabled}` and the contract (`updateScenario`, "partial") + server accept it (disable verified); settings `access_threshold` field name matches; report delete 204/404 handled (`api.js` 204→null); version/history shapes match. No other UI↔server field-name mismatches found.
- **Data note (transparent)**: run 1 deleted ONE pre-existing report via the UI as instructed — session `ueoIU4oisnWv49uPehSnJA`. Full report JSON backed up *before* deletion to `/tmp/opencode/adminqa-report-backup-ueoIU4oisnWv49uPehSnJA.json` (outside repo) so it can be re-inserted into `reports` if wanted (session row still exists; only the `reports` row was deleted). Re-runs used `ADMIN_QA_SKIP_REPORT_DELETE=1`.
- **Cleanup/restore verified by API after every run**: threshold back to 50, built-in rules drift = none, all QA custom rules deleted, QA/XSS scenarios disabled (no delete endpoint — see Requests). Disabled QA scenarios left in DB: `qa-probe-scenario-1797763442277`, `qa-probe-scenario-1797763507064`, `qa-probe-scenario-1797763541125`, `qa-probe-scenario-1797763576736`, `img-src-x-onerror-window-xss-1`, `img-src-x-onerror-window-xss-1-qa1797763541125`, `img-src-x-onerror-window-xss-1-qa1797763576736` (all `enabled:false`).

## Verified vs not
Verified by actually running (real server):
- Login wrong-token error + correct-token dashboard; 11 rules listed.
- Rules: toggle off/on persisted, weight inline persisted, invalid weight `0` reverts + toast + not sent, add custom rule (client name/prompt inline errors, create, edit), delete custom rule via confirm, reset a built-in via UI, history list + version snapshot.
- Reports: list renders (visible selector), detail incl. rule scores (real reasoning text cross-checked vs API), claim checks, both transcripts, timings/models/usage; back-to-list; **delete-with-confirm-Cancel (keeps report) and confirm-OK (deleted, API 404, row gone)** — run 1 only.
- Scenarios: 6 listed; edit dialog populated; client errors inline for empty mission and `start_larp` without `{topic}`; `character_card.invitation` error inline (server-mapped in run 1, client-mirrored after fix); dialog stays open on errors; Cancel leaves server unchanged; create new scenario via UI then disable via toggle (persisted).
- Settings: loads 50; `0` rejected inline + not saved; valid save persisted; original restored via UI.
- XSS: API-created rule + scenario named `<img src=x onerror=...>` render as literal text, no `<img src=x>` element, `window.__xss` unset.
- Keyboard: ArrowRight/Left/Home/End tab nav moves selection + focus.
- Mobile 380px: `scrollWidth == innerWidth` (380) on Rules/Reports/Scenarios — no horizontal overflow; screenshot viewed.
- Console: no errors apart from Chromium's expected-4xx resource logs (401 bad-token, 400 validation probe).
- Results: run 1 = 67 pass / 1 fail (the console-log filter artifact above); final run = **66 pass / 0 fail** (`ADMIN_QA_SKIP_REPORT_DELETE=1 node qa/admin/real-server.mjs`). Unit: `node --test admin/*.test.mjs` = 11/11.

Not verified:
- Reports **load-more pagination branch**: real DB had ≤10 reports in every run, button correctly hidden; the `before` click-through was not exercised against >10 rows.
- Second/third run confirm-delete: intentionally skipped via env guard (verified in run 1).
- Mock server (`admin/dev-mock.mjs`) not re-run; `npm test` full suite not run (only `admin/*.test.mjs`, the part I touched).

## Requests to others
1. **game/server owner — no scenario DELETE endpoint** (gap found, cannot fix in `admin/**`): `DELETE /api/scenarios/qa-probe-scenario-1797763442277` → `404 {"error":"not_found"}` (verified live; openapi.yaml lists only GET/POST + GET/partial-PUT for `/api/scenarios/{id}`). Minimal repro: create scenario via POST, then DELETE it. Effect: admin-created scenarios (and QA probes above) can only be disabled, never removed. Suggest adding `DELETE /api/scenarios/{id}` (204, 404 when absent, conflict-refuse if referenced by sessions/reports if desired) + a UI delete button.
2. **game/server owner — reports pagination cursor**: `server/game/routes.js` list uses `WHERE created_at < ? ORDER BY created_at DESC, session_id DESC` with `before=<last created_at>` from the UI. Rows sharing the boundary timestamp would be skipped/duplicated across pages. Suggest a tuple cursor `(created_at, session_id)` (e.g. `before` + `before_id`) or keyset params. Code-inspection finding; not reproduced (too few reports).
3. **integrator/e2e owner — earlier Reports timeout**: not reproduced against the real UI (visible-selector + delete both pass). If the earlier quick script runs again, wait for `#dashboard:not([hidden])` and `#rules-body tr` before clicking Reports, and give the reports fetch a generous timeout; the tab loads lazily on first activation (`loaded.reports` guard in `admin/app.js`).

## Next
- Integrator: merge; consider Requests 1–2 for the game owner. Optional follow-up: seed >10 reports in a dev DB to exercise load-more, then drop `ADMIN_QA_SKIP_REPORT_DELETE` re-run guard usage in CI (default run deletes the newest pre-existing report intentionally — read the suite header).
