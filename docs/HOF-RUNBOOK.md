# Hall of Fame — organiser/operator runbook

For the person running the venue/server. Design and player promises are in
[`docs/HOF-PRIVACY.md`](./HOF-PRIVACY.md); player copy is in
[`docs/hof/copy.en.json`](./hof/copy.en.json). **This runbook is operational
guidance, not legal advice** — the organiser/controller confirms the setup
with counsel for their jurisdiction (see HOF-PRIVACY.md §5).

Commands below use `$ADMIN_TOKEN` from your shell/`​.env` — never paste the
real token (or any key) into chat, tickets, screenshots or logs, and never
print it (`echo $ADMIN_TOKEN` is forbidden). Admin routes are
`Authorization: Bearer …`; put `/admin` behind Cloudflare Access as well
(`docs/SECURITY-REVIEW.md` deployment checklist).

## 1. Enabling the feature

Feature flag `HOF_ENABLED` (default `0`, PRD §0/§12 rollout). Flag off ⇒
routes 404 and `/result` is unchanged, so this is safe to merge before it
is safe to launch.

1. Merge/deploy the HoF build with `HOF_ENABLED=0`; run `npm test`
   (offline, 0 fail) and `node ops/check-env.mjs`.
2. Back up first (see §6) — enabling HoF creates new tables
   (`hof_entries`, `hof_settings`, `hof_audit`, `CREATE TABLE IF NOT
   EXISTS`; existing tables are untouched) and a new `data/hof/` tree.
3. Set the environment, following the table style in `docs/DEPLOY.md`:

   | Var | Set for launch | Notes |
   |---|---|---|
   | `HOF_ENABLED` | `1` | Master flag. Routes 404 when not `1`. Restart required (env is read at start). |
   | `HOF_IMAGE_MODERATION` | leave unset/`0` unless you deliberately want AI photo checks | `1` sends photos to a third-party AI provider; consent copy must swap to the `wall.image_mod_on_*` strings (build must surface the flag — Requests in `status/hof-privacy.md`). Default and recommended: human review. |
   | `ADMIN_TOKEN` | ≥32 random chars (`openssl rand -hex 32`) | Server refuses <8; <24 warns/refuses in strict mode (SEC-13). `chmod 600 .env`. |
   | `CORS_ORIGINS` | `https://<your-frontend-origin>` only | Never leave `*` in production (SEC-12/SV-02). |
   | `EXPENSIVE_RATE_LIMIT` | `10` (or lower) for a public tunnel | Venue NAT caveat: many players share one IP — raise deliberately, knowingly. |

4. Restart supervised: `bash ops/stop.sh && bash ops/start.sh` (or
   `npm run ops:start`). Verify `GET /api/health`, then (with the flag on)
   `GET /api/hof/stats` → `enabled:true`.
5. Open the admin HoF tab and set **settings** before any player posts:
   `enabled`, `min_score` (default `max(required+15, 65)`),
   `photo_review:"admin"` (recommended; photos stay pending),
   `auto_approve_text` (text-only entries may auto-approve after the
   blocklist — turn off if you want every entry eyeballed),
   `retention_days` (default **180** — this number is quoted to players;
   if you change it, the copy must change too, see §7),
   `per_ip_daily_cap` (default 5 entries/day/IP), `name_blocklist`
   (review the multilingual seed list; add local profanity/impersonation
   terms).
6. Print the signage (`signage.*` copy + your complaint contact) and put
   the organiser's takedown contact somewhere public (§8 checklist).

Rollback = set `HOF_ENABLED=0` and restart. Data is retained while the
flag is off; routes 404. Rollback does not delete entries or photos.

## 2. Moderation SOP

Default: `photo_review=admin` — every photo entry waits in the pending
queue; text-only entries auto-approve only if `auto_approve_text=1` and
the name passes the blocklist. Queue target (PRD §11): p50 age ≤10 min
during events. Review in the admin HoF tab (approve/reject/remove with
reason; keyboard A/R). Record a short reason on every reject/remove —
reasons go to `hof_audit`, so write them without names/tokens (§10 of
HOF-PRIVACY.md).

**Approve** when all are true: the player is clearly the person in the
photo (or it is a deliberate avatar), consent flags include photo+18+ for
any photo, the name is a name/nickname a reasonable person would show
publicly, and nothing below applies.

**Reject/remove** (pick the closest reason; remove if already public):

| Case | Action |
|---|---|
| Face of a minor, or anyone who looks under 18 | Reject/remove **immediately**; re-check the 18+ flag. Self-declaration is not verification — if in doubt, reject the photo (offer avatar/text-only). |
| Nudity or sexualised image; intimate/private image of anyone | Remove immediately; treat as incident (§5) if someone else's image was posted. |
| Hateful/offensive content in image, name or review capture | Reject/remove. |
| Real-person impersonation: celebrity/brand/famous-person name or photo, “official” accounts | Reject/remove; impersonation words are *flagged for review*, not auto-blocked (PRD §9) — a human decides. |
| Brand/trademark abuse in the name (e.g. fake sponsor/staff claims) | Reject/remove; escalate to organiser if a brand complains. |
| Personal data in a name or photo: phone numbers, emails, addresses, ID documents, another venue's badges/tickets with codes | Reject/remove; digit-runs ≥6 are stripped server-side, but eyeball it anyway. |
| Weapons in the photo | Reject/remove (event policy may carve out obvious props — organiser decides in advance, writes it here: ____). |
| Bystanders: identifiable third parties who did not consent | Reject the photo; invite re-post with avatar or a solo retake. |
| Name flagged by the blocklist (`flagged:true`) | Entry shows as “Mystery Guest”; approve only if the rest is clean, else reject. |
| Duplicate/spam (same claim, cap floods) | Reject extras; check per-IP cap and `hof_audit` for a pattern before banning anything. |

Never approve from the thumbnail alone when the full-size detail matters
(open the entry card). Never copy a rejected photo into a chat/ticket to
“ask about it” — use the entry id.

## 3. Takedown SOP (step by step)

For any complaint (player, pictured person, parent/guardian, brand, staff)
without needing the manage link. **SLA suggestion: act within 24 h;
same-hour for a minor's photo, a private/leaked image, or contact details.**

1. Identify the entry: name/score on the wall card, `GET /api/hof/:id`
   (public, approved only), or search the admin tab.
2. **First hide, then investigate**: in the admin HoF tab open the entry →
   **Remove** with reason `takedown-<date>-<channel>` (e.g.
   `takedown-2026-12-20-venue`). Removal deletes the entry and its photo
   file immediately (player delete semantics, PRD §6) and writes the audit row.
3. API equivalent (token from your env, never printed):

   ```bash
   curl -s -X POST "$BASE/api/admin/hof/<entry-id>/remove" \
     -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
     -d '{"reason":"takedown-2026-12-20-venue"}'
   ```

   (`approve` / `reject` are the same shape.)
4. Verify: `GET /api/hof/<entry-id>` now 404s/empty and the photo URL
   (`GET /api/hof/photos/<id>.jpg`) no longer serves. Check the board
   (`GET /api/hof?board=alltime`) no longer lists it (cache ≤10 s,
   photo cache ≤3600 s immutable — see Requests: a removed photo's
   *cached* copies are an edge case to confirm with the build).
5. Reply to the complainant: what was removed, when, and the entry id.
   Do not share the photo.
6. If the complaint reveals a pattern (fake photos, a minor posted,
   harassment), pause new approvals, follow §5, and consider
   `photo_review=admin` + `auto_approve_text=0` until clear.

Player self-delete (no admin needed): the player opens their manage link →
“Delete my entry” → confirm (`wall.delete_confirm_*`) →
`DELETE /api/hof/entries/:id` with `X-Owner-Token` → 204, entry + photo
file gone immediately. Test this path in rehearsal (§8) with a throwaway
entry.

## 4. Retention purge — schedule and verification

- Setting: `retention_days` (admin settings, default 180). The purge job
  removes entries **and** photo files past the limit (PRD §9). Schedule:
  daily is enough at event scale; whatever the job cadence is, write it
  here once confirmed with the build: cadence ____, first run ____.
- **Verify after enabling and weekly during a run:** pick the oldest
  approved entry (`GET /api/admin/hof?status=approved&limit=…`), confirm
  `created_at` + `retention_days` maths, then after a purge confirm the
  entry 404s, its file is gone from `data/hof/photos/`, and the count in
  `GET /api/hof/stats` dropped. Log “purge verified <date>” below.
- Pending/rejected and audit-row retention are **not specified in the
  PRD** (Requests). Until decided: purge pending/rejected manually from
  the admin tab monthly, and do not let `hof_audit` grow unbounded —
  review counts before deleting audit rows (deletion procedure to be
  agreed with the integrator; never edit the DB by hand in production).
- A purge is deletion: rehearse on seed data first (§7), never by
  hand-deleting rows/files as a shortcut — hand edits desync DB and disk.

Purge log: ____

## 5. Incident SOP

**Leaked or wrong-person photo** (public when it should not be, or of the
wrong person): §3 remove first → §2 pattern check (queue, `hof_audit`,
who approved) → if a systemic cause is possible (admin token, upload
path), rotate `ADMIN_TOKEN` (§7 of HOF-PRIVACY.md: replace in `.env`,
`ops/stop.sh && ops/start.sh`, redistribute out-of-band) and/or set
`HOF_ENABLED=0` until fixed → tell the affected person plainly what was
removed and when → organiser decides notifications with counsel (DPDP/
GDPR clocks differ) → record here: date, entry id, cause, action. Do not
attach the photo to the incident note.

**Suspected token/key leak:** rotate first, investigate second. Keys live
only in env/`secrets/` (600); a key in a log/screenshot/commit is rotated,
never “taken back”. Check `docs/SECURITY-REVIEW.md` residual risks
(treat the tunnel URL as a secret; named tunnel + Access for `/admin`).

Flag-off is always available: `HOF_ENABLED=0` + restart stops new posts
and public reads (404) while you investigate. That is the emergency
brake — use it for a live leak.

## 6. Backup and restore for `data/hof/`

Photos are useless without the DB rows that name them, and DB rows point
at files by content-hash path. Back up **both, together**, with the
server stopped or using SQLite's online backup — never copy a live DB
file mid-write and never copy `data/hof/` alone.

1. Stop: `bash ops/stop.sh`.
2. Copy (paths relative to repo root; keep secrets out of the archive):
   the SQLite file (`DB_PATH`, default `data/larp.sqlite`) **and**
   `data/hof/` (photos) **and** your settings export (admin settings
   screen/JSON if available). Example shape only — adapt to your backup
   tool, and set restrictive permissions on the destination:

   ```bash
   # stopped-server snapshot, destination is your private backup storage
   tar -czf /path/to/private/hof-backup-<date>.tar.gz data/larp.sqlite data/hof
   chmod 600 /path/to/private/hof-backup-<date>.tar.gz
   ```

3. Restore: stop → unpack into a clean checkout dir (perms: photos dir
   0700, files 0600 as created by the media pipeline pattern) → start →
   verify: `GET /api/hof/stats` counts match the backup note, one known
   photo loads via `GET /api/hof/photos/<id>.jpg`, one owner-delete works
   on a throwaway entry, `node docs/hof/check-copy.mjs` passes.
4. Backups extend real retention: a 180-day purge does not purge old
   backup archives. Expire backups on a schedule at least as tight as
   `retention_days` + margin, and note the schedule here: ____.
   Seed/demo entries (§7) must never be in a production backup taken
   after a real event — purge seeds before backing up for launch.

## 7. Demo / seed data — safely

- Seed via admin only: `POST /api/admin/hof/seed {"count":N}` creates
  synthetic procedural avatars (no real people's photos), flagged
  `is_seed`, ribboned **DEMO** on the wall, excluded from stats.
- Use seeds for staging rehearsals, screenshots, and the takedown/
  purge rehearsal (§8). Seed names/scores are fake by construction —
  never seed with a real player's name/photo.
- **Purge before any real event:** admin “purge demo data”
  (`DELETE /api/admin/hof/seed`) or the button in the HoF tab; then
  verify `GET /api/hof/stats` shows no seed entries and the city has no
  DEMO ribbons. Do this *before* printing/backup steps for launch.
- Rollback (flag off) keeps seed data; a later flag-on shows it again —
  purge is a separate, deliberate step.

## 8. Pre-launch checklist and go/no-go

### Checklist (all boxes, in order)

- [ ] Copy reviewed: `docs/hof/copy.en.json` read aloud by the organiser;
      hi/te reviewed by a native speaker (they are currently
      machine-translated — `_meta.status` says so; do not ship hi/te UI
      to a real audience without that review). Consent checkboxes,
      plain statement, delete confirm and moderation-pending notice
      checked against HOF-PRIVACY.md §1–2.
- [ ] `node docs/hof/check-copy.mjs` passes (keys identical, ≤240 chars).
- [ ] Retention set deliberately (`retention_days` in admin settings) and
      the number in the printed/UI copy matches it (180 today).
- [ ] Moderation mode chosen: `photo_review:"admin"` (recommended),
      `auto_approve_text` decided, blocklist reviewed/seeded for the
      venue's languages, moderation owner + cover named for event hours.
- [ ] Minors policy decided with counsel (HOF-PRIVACY.md §5): age-gated
      venue? staff check? photos disabled for youth events? Written here: ____
- [ ] `ADMIN_TOKEN` ≥32 random chars, `.env` chmod 600, token never in
      URL/query/chat; rotation owner named.
- [ ] `CORS_ORIGINS` set to the real frontend origin only; server binds
      loopback (`127.0.0.1:8787`); named tunnel (not quick tunnel) for
      the event; Cloudflare Access in front of `/admin` **and** admin
      `/api/*` (defence in depth, token alone is not the gate).
- [ ] `HOF_ENABLED=1` set + restart done; `GET /api/hof/stats` →
      `enabled:true`; flag-off rollback rehearsed (set 0 → 404s → back).
- [ ] Signage printed (`signage.*` + complaint contact) and placed where
      the camera actually is; staff briefed on “only you in the shot”
      and the shared-device manage-link warning.
- [ ] Takedown rehearsal done on a seed entry: post → approve → complain
      → remove via admin → verify wall + photo URL gone → audit row
      present. Owner-delete rehearsal done with a manage link. Purge
      rehearsal done on seed data (§4).
- [ ] Backup taken (§6, DB + `data/hof/` together, server stopped),
      seeds purged *before* the launch backup, restore verified on a
      spare dir/port.
- [ ] Logs checked: no names/tokens/photos in a sample of
      `data/logs/server.log` after a full rehearsal game.
- [ ] Complaint contact published (signage + venue page/staff script)
      with the 24 h SLA (HOF-PRIVACY.md §6) staffed.

### Go / no-go

**Go** requires every box above, **plus** maintainer `npm test` green on
the deployed build and the HoF acceptance checks in PRD §14 passing.

**No-go** (any one blocks launch): hi/te copy shown to its audience
without native review; retention number in settings ≠ copy; photos
auto-approved with no human queue and a youth audience; complaint
contact unpublished or unstaffed; admin reachable by token alone on a
public hostname with a short/shared token; seeds still present; takedown
rehearsal not done; minors policy undecided.

When in doubt, launch text-only (`auto_approve_text` on, photos off via
settings/`photo_review` discipline) or flag-off (`HOF_ENABLED=0`) — the
game itself is unaffected either way.
