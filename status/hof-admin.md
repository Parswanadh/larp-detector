# hof-admin — Hall of Fame admin tab

**Goal:** Build the “Hall of Fame” admin tab (PRD §6 admin endpoints, §7 admin
experience, §16 v1.1 settings) in `admin/**`, extend `qa/admin/**` with a fake
HoF API + Playwright checks, document it in `docs/ADMIN-UI.md`. Deadline 19:25.

## Done

- **Tab** (`admin/index.html`, `admin/app.js`, `admin/styles.css`, helpers in
  `admin/lib.js`): Pending queue card grid (lazy same-origin photo thumbs,
  name/topic/score-vs-required bar/review line/scenario/age/masked ids,
  Approve/Reject(reason preset + free text ≤200)/Remove, keyboard
  A/R/J/K/`?` help overlay, bulk-approve clean text-only, optimistic UI with
  rollback, 20 s auto-poll + manual refresh, tab count badge, skeleton +
  “Nothing waiting — the door is quiet” empty state); Approved grid (rank when
  the server sends it, Remove with reason); Rejected/Removed log (status
  filter, reasons + audit trail, cursor Load more on all lists, page size 6);
  Settings form (enabled, min_score slider+number with current `required` +
  recommended `max(required+15,65)`, board_size 10–500, photo_review admin|auto
  with the third-party warning, auto_approve_text, retention_days + fixed
  pending-14d/rejected-7d info text, per_ip_daily_cap 1–1000, name_blocklist
  chips add/remove/import, §16 `photos_enabled` (“turn off for youth/school
  events”), `persist_owner_token` (“turn off for shared kiosks”), `contact`
  ≤120; read-only `image_moderation` chip from `GET /api/hof/stats`);
  client validation (`validateHofSettings`) + per-field mapping of server
  `details[]`; Demo seed/purge with confirm dialogs and DEMO ribbons; Export
  CSV via authorised fetch → blob (token never in a URL); photo viewer dialog
  (Esc, focus return); latency-strip HoF counters only when exposed.
- **Stored-XSS safety:** everything rendered with `textContent`/DOM APIs; only
  same-origin `/api/…` photo URLs accepted (`safeHofPhotoUrl`); hostile
  fixtures verified inert; no inline scripts/styles (one inline `style=` caught
  by QA and removed).
- **Fake API** `qa/admin/fake-hof.mjs` (own module, importable, no listen on
  import): PRD §6 admin endpoints + §16 stats fields, in-memory, 24 seeded
  entries (hostile `<img onerror>`/`<script>` names/topics/reviews, RTL,
  emoji, 400-char strings, DEMO pair, `hof_flaky500…` forced-500 approve),
  procedural PNG thumbs at `/api/hof/photos/<id>.jpg`, id-based cursor
  pagination, CSV export, plus the minimal non-HoF admin surface
  `qa/admin/run.mjs` needs. Boot:
  `ADMIN_TOKEN=devtoken PORT=8832 env -u OPENAI_API_KEY node qa/admin/fake-hof.mjs`
- **QA** `qa/admin/run.mjs` extended (HoF sections auto-skip with a note on
  pre-HoF servers): pending/XSS/DEMO/photo-viewer/help, keyboard approve,
  reject-with-reason, forced-500 rollback, bulk approve (fake only),
  approved/log/export, §16 settings validation + restore, responsive
  subviews at 768/380. Pure helpers unit-tested in `admin/libhof.test.mjs`.
- **Docs:** HoF section + screenshot list appended to `docs/ADMIN-UI.md`.

## Verified

- Fake server (:8832, fresh boot): `env -u OPENAI_API_KEY node qa/admin/run.mjs
  http://127.0.0.1:8832 <token-file> <out>` under the heavy lock →
  **RESULT pass=154 fail=0**, 0 console errors, 0 CSP violations (the 2 forced-500
  resource logs from the rollback fixture are filtered + noted).
- **Real server** (`origin/feat/hof-server` 25a8e9c, booted per
  `docs/HOF-SERVER.md` on :8830 from a disposable `/tmp` worktree with
  `adminDir` pointing at this branch’s `admin/`, fake AI, seeded 12 DEMO):
  same QA command → **RESULT pass=110 fail=0**. Destructive keyboard/bulk
  flows were skipped there (real seed creates approved entries only, pending
  queue empty — shown correctly as “Nothing waiting — the door is quiet”).
- Screenshots read (fake + real): `1280-hof.png`, `1280-hof-approved.png`,
  `1280-hof-log.png`, `1280-hof-settings.png`, `768-hof-pending.png`,
  `380-hof.png`, `380-hof-settings.png`, real `1280-hof.png` /
  `1280-hof-approved.png` — hostile text inert as literal text, DEMO ribbons,
  §16 settings/chip/retention note legible, no overflow at 380 px.
- `env -u OPENAI_API_KEY npm test` → **668 tests, 666 pass, 0 fail** (exit 0;
  the ⚠ review assertions in the log tail are pre-existing expected-failure
  markers, not failures).

## Requests

- **hof-server (blocking for pending photos):** the real photo route requires
  the Bearer token for non-approved entries, but an `<img>` cannot send it, so
  pending thumbnails 404 against the real server (the client degrades to the
  avatar tile instead of a broken image). Needs one of: short-lived signed
  thumb URLs in the admin list, an admin photo cookie/session, or
  `blob:` added to the admin CSP in `server/static.js` so the client can
  fetch+blob. Approved photos load directly today (`photo_thumb_url` shape
  already supported).
- **hof-server:** admin approved entries carry `rank: null` (rank only on the
  public board), so the Approved grid shows no `#rank` against the real
  server. Either include rank in `AdminHofEntry` for approved rows or accept
  score-order display.
- **hof-server:** `/api/health` exposes no HoF counters, so the latency strip
  shows no HoF pending/oldest-age rows against the real server (by design —
  omitted, not invented). Add `hof_pending` + `hof_oldest_pending_age_ms` to
  health if the integrator wants them there.
- **Integrator:** applied the §16 ranges from `contracts/hall-of-fame.md`
  (board_size 10–500, per_ip_daily_cap 1–1000); kept the stricter client caps
  from the task brief (reason ≤200 vs server ≤500, contact ≤120 vs server
  ≤200, seed 1–50 vs server 1–500) — server `details[]` mapping covers any
  server-side rejection regardless.

## Gaps / not verified

- Pending-photo thumbs against the **real** server (see Requests) — verified
  only against the fake, which serves thumbs without auth.
- Keyboard approve / reject / bulk approve / forced-500 rollback against the
  **real** server (its seed is approved-only; flows were verified against the
  fake, which has pending fixtures + the flaky-500 entry).
- `qa/admin/real-server.mjs` was **not** extended/run (it targets the live
  :8787 server; untouched per instructions).
- PAUSED per integrator priority change before any further runs: no
  additional Chromium/server runs after the two QA passes above.

## Next

- Integrator: merge after hof-server; decide the pending-photo auth mechanism
  (request above), then re-run `qa/admin/run.mjs` against the merged real
  server with a pending photo fixture to close that gap.
