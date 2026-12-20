# status — admin-ui agent

## Goal
Admin dashboard for the rubric at `/admin/` (PRD §7, §15): plain static HTML/CSS/vanilla ES modules, no build, no deps, no external requests, plus a zero-dependency mock server implementing `contracts/api.md` so the UI could be built without the real server.

## Done
Files (all under `admin/`): `index.html`, `app.js`, `api.js`, `lib.js` (pure helpers), `styles.css`, `dev-mock.mjs`, `lib.test.mjs`.
- Token gate (sessionStorage, verified via `GET /api/rules`, 401 → error + clear, Sign out; any later 401 returns to the form).
- Rules table with enabled switch, name + description + built-in/custom badge, category, signal, inline weight, client-computed weight-share bar (1 decimal, "off" for disabled), Edit / Reset (built-in) / Delete (custom). Summary: rubric version, enabled count, total enabled weight; non-blocking warning banner when no rule is enabled. Order = API order.
- Add/Edit `<dialog>`: all fields, slider + number sync, live char counters, prompt help text (0 = no bluff evidence, 1 = strong), client validation mirroring the contract, server `details[]` mapped to fields, 409 conflict on the name field, "Reset to default" for built-ins, PUT sends only changed fields, no request if nothing changed.
- Inline toggle/weight: optimistic update, serialised request queue, rollback + error toast on failure, authoritative refetch when the queue is idle.
- Confirm dialog for Delete and Reset (Cancel is the default-focused button).
- History panel: `GET /api/rubric/versions` (newest first) and read-only snapshot from `GET /api/rubric/versions/:v`.
- Security/CSP: all server text rendered via DOM APIs/`textContent`; no `innerHTML`, no inline handlers, no inline scripts/styles (bar width is set via CSSOM custom property). The mock sends `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; …`, and the UI ran with zero CSP violations.
- `dev-mock.mjs`: `PORT` (8790) / `ADMIN_TOKEN` (`devtoken`) / optional `HOST` (127.0.0.1). Implements every route, validation + unknown-field rejection, error codes, no-op PUT → no version, versions, seed from `contracts/default-rules.json`; serves `admin/` at `/admin/` (only whitelisted extensions, path-traversal safe, `/admin` → 302).

## Verification (what was actually run)
- `node --check` on all JS/MJS: OK.
- `node --test admin/lib.test.mjs`: 7/7 pass (validation boundaries, slugify, diff, share calculation, details mapping).
- Mock vs contract with curl on port 8790: health (no auth), 401 on missing/wrong token, list, create 201, conflict 409, validation 400 with `details`, unknown field 400, empty PUT 400, no-op PUT (no version bump), update, DELETE built-in 409, DELETE custom 204, DELETE missing 404, reset built-in 200 / custom 409 `not_builtin`, versions newest-first, snapshot, unknown version 404, `/rubric/active` with `weight_share`, malformed JSON 400, static serving + 404 for `dev-mock.mjs` and `..%2f` traversal.
- **Real browser run** (Playwright + the installed Chromium, scripted against the mock; script lived in `/tmp/opencode/ui-test.mjs`, not committed): 21 checks pass — login success/failure, reload persistence, toggle (optimistic, share recompute, version bump), inline weight (valid/invalid), add-rule client validation, XSS probe (`<img onerror>` in name/description rendered as plain text, no execution), duplicate-name error, PUT-only-changed-fields, no-op edit sends nothing, server `details` shown beside the field, rollback + error toast on injected 500, delete with cancel then confirm, built-in edit + Reset from dialog, Reset from row, history list/snapshot read-only, no-enabled warning, sign-out, stale token → login, no horizontal overflow at 380px. Console showed only the intentionally induced 401/400/500 resource errors — no JS errors or CSP violations.
- Screenshots (not committed): `/tmp/opencode/admin-ui-{1-dashboard,2-history,3-dark,4-mobile,5-dialog-mobile}.png`. I viewed dashboard, mobile and mobile-dialog: clean table on desktop, cards at 380px, dialog fits.

## Not verified
- Never run against the real `rules-api` server (it did not exist in my worktree) — only against my mock. Integration is the main remaining risk.
- Screen-reader behaviour and keyboard-only flow were reasoned about (native dialog/focus handling, labels, `aria-*`), not tested with assistive tech. The dark-theme screenshot was captured but not inspected; contrast ratios were not measured.
- Only Chromium was tested (no Firefox/WebKit).

## In progress
Nothing.

## Decisions (and why)
- Table → cards below 760px via CSS (`data-label`), so a real `<table>` is kept for desktop semantics.
- After every mutation the UI refetches `GET /api/rules` once the queue is idle, because `PUT/POST` return a Rule, not the new rubric version.
- Mock reset always appends a version (contract: "every … reset … appends one row"); only PUT is no-op-aware.
- Name `maxlength` in the dialog is 200 (not 60) so that over-long names show the validation message instead of silently truncating.
- Client slugify mirrors the mock's (NFKD, `[^a-z0-9]+` → `-`) to pre-detect id conflicts and preview the id; the server stays authoritative.

## Requests to others
- **rules-api / integrator (contracts ambiguity):** (1) the slug algorithm for `id = slug of name` is unspecified — what if the slug is empty (e.g. name "!!")? Mock returns 400 `validation_failed` on `name`. (2) Does `reset` of an already-default rule create a version? Mock: yes. (3) Does a no-op `PUT` return the unchanged Rule with 200? Mock: yes. (4) Version `change` strings are free text; the UI shows them verbatim. PRD §7 mentions "who/what changed" — the contract has no "who", so the UI shows only what/when.
- **rules-api:** serve `/admin/*` with a CSP like the mock's (`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`) plus `X-Content-Type-Options: nosniff`; the UI is written to satisfy it. Serve `/admin` → redirect to `/admin/` (the UI uses relative asset URLs).
- **integrator:** `npm test` only runs `test/`; `admin/lib.test.mjs` is run with `node --test admin/lib.test.mjs` (note: `node --test admin/` does not work on Node 24). Optionally add it to a script.

## Next
Integrator: merge after `rules-api`, then do one manual pass against the real server (`ADMIN_TOKEN=… npm start` → `/admin/`), mainly checking the error `details[]` shapes and the slug/conflict behaviour.
