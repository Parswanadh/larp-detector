# status/rules-api.md

## Goal
Implement the Rules API exactly as in `contracts/api.md` (PRD §7, §15): zero-dependency Node ≥24 server (`node:http`, `node:sqlite`), bearer-token auth, rule CRUD + reset, rubric versioning, active-rubric endpoint, static `/admin/` hosting.

## Done
- `server/index.js` — `createServer({adminToken, dbPath, port, adminDir?})` → `Promise<{server, db, port, url, close()}>`; auto-starts only as main module (PORT default 8787, DB_PATH default `data/larp.sqlite`, binds 127.0.0.1). Exits 1 with a clear message if `ADMIN_TOKEN` is unset or < 8 chars. Security headers on every response, `Cache-Control: no-store` on `/api`.
- `server/db.js` — opens SQLite, executes `contracts/db.sql` (no duplicated schema), transaction helper, repo-root-relative paths.
- `server/auth.js` — Bearer parsing, constant-time compare (sha256 + `timingSafeEqual`).
- `server/static.js` — serves `admin/` at `/admin/` (index default, `/admin` → 301 `/admin/`, content types, realpath + prefix check against traversal/symlink escape, GET/HEAD only, 404 if `admin/` is missing).
- `server/rules/{http,validate,service,routes}.js` — strict validation, all error codes, seeding from `contracts/default-rules.json`, every mutation + snapshot in one `BEGIN IMMEDIATE` transaction, no-op updates add no version.
- `test/rules-api.test.js` — 62 tests (auth, seed, create/duplicate/validation, update, delete, reset, active rubric, versions/snapshots, atomicity, persistence across restart, static + path traversal, startup refusal without token). In-memory/temp-dir DBs, random ports, no network.
- Manual check with `ADMIN_TOKEN=testtoken1234 PORT=8791 DB_PATH=/tmp/opencode/rules-api-dev.sqlite npm start`: health, 401, active rubric, create 201, validation 400, built-in delete 409, versions list, `/admin` redirect all as expected; server killed afterwards.

## Test command and result
```
node --test "test/**/*.test.js"
ℹ tests 62 · suites 7 · pass 62 · fail 0
```
(`npm test` itself currently fails on Node 24 — see Requests.)

## In progress
Nothing.

## Decisions (and why)
- `createServer` is async (awaits listening so tests get the real port when `port: 0`); callers can `await` it either way.
- `DB_PATH` default resolves to `<repo>/data/larp.sqlite` (cwd-independent); a relative env `DB_PATH` is resolved against cwd.
- Validation: `name`, `description`, `prompt` are trimmed before length checks and storage. Integer weights only (`5.5` and `"5"` rejected). All errors are collected into `details`.
- `PUT` rejects `id`, `builtin`, `created_at`, `updated_at` as unknown fields (400) rather than silently ignoring them (immutability is explicit).
- Slug: NFKD-normalise and strip diacritics first ("Café" → `cafe`), then the contract rules (lowercase, non-alnum → `-`, collapse/trim, max 64).
- Reset restores every editable field including `enabled`; if the built-in already equals its default it is a no-op (200, no new version), consistent with "no-op updates create no version". Reset version label: `reset rule <id>`; other labels: `create rule <id>`, `update rule <id>`, `delete rule <id>`, `seed`.
- Rule ordering: built-ins first, then `created_at`, with `rowid` tie-break so seed order matches `default-rules.json`.
- Unknown routes / unsupported methods on `/api/*` (after auth) → 404 `not_found` (no 405 code in the contract). `PUT` on an unknown id → 404 (checked after body parsing, before field validation).
- Oversize body (>64 KB) → 413 `payload_too_large` (extra code, allowed by the task). Unexpected failures → 500 `internal_error`.
- `weight_share` with no enabled rules: `total_weight: 0`, `rules: []` (avoids NaN).
- 401 body is exactly `{"error":"unauthorized"}` (as in the contract) plus a `WWW-Authenticate: Bearer` header.
- No `GET /api/rules/:id` was added (not in the contract).

## Requests to others
- **integrator (`package.json`)**: `"test": "node --test test/"` fails on Node 24 (`Cannot find module '.../test'`; a directory argument is treated as a module path). Suggest `"test": "node --test"` (auto-discovers `test/**/*.test.js`) or `"node --test \"test/**/*.test.js\""`. Until then run the command above.
- **integrator (contracts, FYI, not blocking)**: `contracts/api.md` does not specify reset when the rule already equals its default (I chose no-op, no version), nor a 413/500 error code.
- **admin-ui**: static serving is `admin/index.html` at `/admin/`; relative asset URLs only (`./app.js`), served with `Cache-Control: no-cache`. API errors always carry `error` + `message` (+ `details[{field,message}]` for 400s); 401 has only `error`.

## Next
- Integrator: merge PR, fix the `npm test` script, wire `server/live/**` and others in later phases.
