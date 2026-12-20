# Hall of Fame — privacy, consent and data handling

**Design guidance, not legal advice.** The organiser/controller must confirm this
design and the shipped copy with counsel for their jurisdiction before a real
public launch. This document follows
[`docs/PRD-HALL-OF-FAME.md`](./PRD-HALL-OF-FAME.md) §3, §6 and §9 and
[`PRD.md`](../PRD.md) §13. Player-facing strings live in
[`docs/hof/copy.en.json`](./hof/copy.en.json) (plus `copy.hi.json`,
`copy.te.json` — machine-translated, native review pending, see `_meta`).
Operator steps are in [`docs/HOF-RUNBOOK.md`](./HOF-RUNBOOK.md).

## 1. The promise, in one paragraph

At the door the bouncer asks a name and, only if the camera is on, takes a
still photo. **That photo stays in the player's browser memory. Nothing is
uploaded at the door.** Only after the game ends, the player has got in with a
high score, and the player ticks the consent boxes on the “Make the Wall”
card may anything be posted — and even then the entry is public, on this
venue's server, until the player deletes it with their manage link, an admin
removes it, or the retention period (default 180 days) passes. A player may
post with a nickname, with a cartoon avatar instead of a photo, may skip the
photo entirely, and may play the whole game without joining the wall.

## 2. Data inventory

| Field | Purpose | Where stored | Who can see it | Retention | Deletion path |
|---|---|---|---|---|---|
| Display name (or alias), ≤24 chars after sanitising | Bouncer banter; shown on the wall | Session `player.name`; on posting, `hof_entries.display_name` in the game SQLite DB | Bouncer lines (game); public wall if posted; admin | Session rules (game); wall entry until deleted/removed or `retention_days` (default 180) | Owner delete via manage link; admin remove; retention purge |
| `spoken_name` (TTS-safe form of the name) | Safe text-to-speech / persona lines | Session only (derived, not a wall field) | TTS/persona services as spoken text | Session lifetime | Session delete/sweeper |
| Heard name + confidence (voice path, PRD §3) | Confirm chip so ASR never silently owns a name | Returned to the browser in the `POST /name` response; the confirmed name then follows the row above | Player (confirm chip) | Transient; the short name utterance follows the normal clip rules (audio deleted after processing) | Discard/refresh; session delete |
| Topic phrase (≤60 chars, sanitised) | Game flow; shown on wall detail card | Session DB; copied to `hof_entries.topic` on posting | Game; public wall detail; admin | As above | As above |
| Score, required score, review line, scenario id/name | Ranking, score ring, detail card | Session report; copied to `hof_entries` on posting | Public wall; admin | As above | As above |
| Door photo (only if the player later consents to post it) | Billboard/poster image | **Browser memory (Blob) until consent.** After consent: re-encoded 512×512 JPEG q80 under `data/hof/photos/` (content-hash filename, git-ignored), path + SHA-256 in `hof_entries.photo_path/photo_sha256` | Nobody until approved; then public wall (`GET /api/hof/photos/:id.jpg`, approved entries only); admin thumbs in the queue | Until owner/admin deletion or retention purge. Re-encode strips EXIF/GPS (`-map_metadata -1`) | Owner delete (entry **and** file, immediately, PRD §6); admin remove; retention purge |
| Cartoon avatar seed (`avatar_seed`) | Shown instead of a photo | Derived from the name; stored/shown as a seed, not an image file | Public wall | With the entry | With the entry |
| Consent record (`consent_json`: display/photo/age18 flags) | Proof of what was ticked, and when the entry was made | `hof_entries.consent_json` (server DB) | Admin/operator (audit); not shown publicly | With the entry; audit rows may outlive it (see below) | Entry deletion; audit handling is an open PRD question (Requests in `status/hof-privacy.md`) |
| `owner_token_hash` | Lets the owner delete without an account | Hash only, server DB. The token itself is returned **once** at posting, kept in the player's browser `localStorage`, and shown once as a manage/delete link | Owner (token); server stores only the hash | With the entry | Entry deletion deletes the hash |
| `claim_hash` (single-use claim tied to a done+granted session) | Eligibility: only a qualifying finished game may post, once | `hof_entries.claim_hash`; unique per entry | Server only | With the entry | Entry deletion |
| `ip_hash` (hashed IP) | Abuse caps (e.g. per-IP/day entry cap, default 5) | `hof_entries.ip_hash` | Admin/operator only; never public | With the entry | Entry deletion; salting/rotation is an open PRD question (see §12) |
| Timestamps (`created_at`, `approved_at`, `removed_at`) | Ranking ties, boards (today/week), retention | `hof_entries` | Date shown on the detail card; exact times admin-only | With the entry | Entry deletion / purge |
| Status + `is_seed` flag | pending/approved/rejected/removed; DEMO ribbon for seed data | `hof_entries.status/is_seed` | Admin; `is_seed` is visible as a DEMO ribbon publicly | With the entry | Purge (seed one-click purge in admin) |
| Admin audit (`hof_audit`: actor, action, entry id, reason, time) | Moderation accountability | `hof_audit` table | Admin/operator only | Operator's choice — **not specified in the PRD**; default proposal: keep while the entry exists + a short tail, then purge with the same job. Confirm before launch | Retention purge / manual |
| Admin settings (`hof_settings`) | `enabled`, `min_score`, `retention_days`, `photo_review`, `auto_approve_text`, caps, name blocklist | `hof_settings` table | Admin only | Until changed | Reset via admin settings |
| Session/game data (existing product, PRD.md §13) | Judging, audit of the game itself | Existing session/report tables; audio deleted right after judging (and by the 15-min sweeper) | Admin; player sees their own result | Transcripts/reports default 30 days (`REPORT_RETENTION_DAYS`); **session deletion never deletes a wall entry** — the entry stores only what is shown (PRD §6) | `DELETE /api/sessions/:id`; sweeper |

**Server-side photo handling (PRD §9, no trust in the client):** magic-byte
sniff, ≤400 KB, dimension/frame guard (≤4096², 1 frame) *before* decode
(decompression-bomb guard), ffmpeg protocol whitelist, re-encode to
512×512 JPEG q80 with metadata stripped, content-hash filename, served only
via the API route for approved entries with `nosniff`; no directory listing,
no path built from user input.

## 3. Data flow

```mermaid
flowchart LR
  A[Browser memory<br/>photo Blob + name] -->|only after<br/>qualify + tick boxes| B[POST /api/hof/entries<br/>+ photo upload]
  A -.->|refresh / leave / skip<br/>discarded, never uploaded| X[Discarded]
  B --> C[Server validation<br/>claim, consent, caps<br/>magic bytes, size, bomb guard]
  C --> D[Processed JPEG<br/>512x512 q80, EXIF stripped<br/>data/hof/photos/]
  D --> E{Moderation}
  E -->|photo_review=admin<br/>default| F[Pending queue]
  F -->|approve| G[Public city wall<br/>approved entries only]
  F -->|reject| H[Not shown]
  E -->|text-only auto-approve<br/>if enabled| G
  G -->|owner token delete /<br/>admin remove / 180d purge| I[Entry + photo file deleted]
```

Text version: browser memory → consent ticks → `POST /api/hof/entries`
(server re-checks eligibility, consent and caps) → photo re-encoded on disk
under `data/hof/photos/` → pending queue (photos always pending under the
default `photo_review=admin`) → approved → public. At no step does a photo
leave the device before the Wall consent (acceptance criterion PRD §14.2).

## 4. What is NEVER collected for the Hall of Fame

- No video, no audio clips, and no transcripts *for HoF purposes* (the game
  itself follows PRD.md §13: audio extracted, transcribed, deleted after
  judging; video is never stored or sent to a model).
- No raw (unprocessed) photo is kept — only the 512×512 re-encoded JPEG.
- No EXIF/GPS or other image metadata (stripped on re-encode).
- No face templates, embeddings, face detection/recognition, or any identity
  matching (PRD §1 non-goals). A photo is never used to identify a person.
- No device ids, advertising ids, fingerprints, account passwords, or
  social-graph data. There are no accounts/logins in v1.
- No photos of real people in seed/demo data — seeds are synthetic
  procedural avatars only, ribboned DEMO.

## 5. Lawful basis and consent

### India — DPDP Act 2023 (design notes, not legal advice)

- The **organiser is the data fiduciary/controller** for the wall (PRD §9).
  Whoever runs the venue/server decides why entries are kept and for how
  long; a hosting provider or the game vendor would be a processor acting on
  their instructions. The organiser must confirm this mapping with counsel.
- Posting to a **public** wall is done only on **free, specific, informed,
  unambiguous consent by clear affirmative action**: the three checkboxes
  (name+score display — required; photo — optional; 18+ — required for a
  photo), the plain statement of storage/visibility/retention/deletion, and
  a preview of exactly what will be shown (`wall.*` keys in
  `copy.en.json`). Unticked-by-default, no pre-ticking, no “post” button
  enabled until the required box is ticked.
- **Children are under 18 under the DPDP Act.** A photo may be posted only
  with the player's own “I am 18 or older” self-declaration (`consent.age18`).
  Known limitation, stated honestly in the PRD (§9) and here:
  **self-declaration is not age verification.** The organiser must decide,
  with counsel, whether an age-gated venue, staff check, or a stricter
  policy (e.g. no photos at all for youth events) is required. Text-only
  (name+score) posting still needs the display consent; organisers running
  under-18 audiences should consider disabling HoF or the photo option
  entirely (`photo_review`/settings, see runbook).
- Withdrawal must be as easy as giving consent: the manage link deletes the
  entry (and photo file) immediately, with no account and no phone call
  required. Refusing the photo, using a nickname/avatar, or pressing
  “Not now” must never block playing the game.
- Purpose limitation: name/photo/score are used only to show the wall entry
  the player chose to post — not for judging, not for marketing lists, not
  sold or shared for advertising.

### GDPR-style rights, mapped to product mechanisms (for EU/UK visitors)

| Right | Product mechanism |
|---|---|
| Access — “what do you hold about me?” | The manage link shows the entry; the stored fields are exactly the inventory in §2. For anything beyond that, the organiser answers requests via the takedown/complaint route in §6 (there is no account profile to dump). |
| Rectification — “fix my name” | Delete and re-post correctly, or ask staff/admin to remove and re-create. (A typo-fix admin edit is not in PRD §6 — see Requests.) |
| Erasure — “delete me” | Owner-token delete (immediate, entry + photo file); admin remove; retention purge after `retention_days`. |
| Withdraw consent / object | Same delete path; also “Not now” before posting means nothing is stored. |
| Portability | The entry is small and fully visible on the wall; a CSV export exists for admins (`GET /api/admin/hof/export`, no photos). A player-facing export is not in v1 — flag for the integrator if required. |
| Restriction / complaint | Takedown procedure below; complainants also keep any statutory regulator route in their jurisdiction. |

These mappings are a product checklist, not a legal opinion: whether GDPR,
DPDP, or both apply depends on where the organiser, servers and players are.

## 6. Takedown and complaints

Anyone (the player, a person pictured, a parent/guardian, a brand owner, or
staff) can ask for an entry to be removed — **no account or manage link is
needed to complain**:

1. Note the entry (name/score shown on the card, or the entry id from the
   URL if the build exposes one) and the reason.
2. Use the organiser's published contact (add one before launch — see
   go/no-go in the runbook; the game has no built-in “report” button in
   PRD §6) or tell any staff member at the venue.
3. **SLA suggestion: hide/remove within 24 hours** of a credible complaint,
   immediately (same hour) for a photo of a minor, a leaked/private image,
   or personal contact details. While a complaint is investigated, remove
   first and argue later — set the entry aside (`remove` with a reason in
   the audit log) rather than leaving it public.
4. Operator steps (admin clicks and API calls) are in
   [`docs/HOF-RUNBOOK.md`](./HOF-RUNBOOK.md) §3. The player-facing
   `wall.delete_confirm_*` flow is separate and self-service.
5. Removal deletes the entry and its photo file. The audit row keeps the
   fact/reason of removal for accountability (see §2 audit retention note).

## 7. Breach / incident outline

Suspected leak of a photo, a wrong-person post, or a compromised admin
token:

1. **Contain:** remove/hide the affected entry at once (admin remove);
   if the admin token may be compromised, rotate it (generate new →
   replace in `.env` → restart via `ops/stop.sh && ops/start.sh` →
   distribute out-of-band; the old token dies at once — pattern in
   `docs/DEPLOY.md` / `docs/SECURITY-REVIEW.md`).
2. **Preserve (privately):** note times, entry id, who acted, from
   `hof_audit` and server logs — without copying the photo or tokens into
   tickets/chats. Never print secrets or the admin token in logs.
3. **Assess:** whose photo/data, was it public, for how long, how many
   entries (check the queue/audit)? Look for a pattern (upload pipeline,
   admin access, tunnel exposure) — see `docs/SECURITY-REVIEW.md`
   deployment checklist (loopback bind, `CORS_ORIGINS`, Cloudflare Access
   on `/admin`, ≥32-char admin token).
4. **Notify:** the organiser/controller decides on notification duties and
   timelines with counsel under the applicable law (DPDP/GDPR clocks
   differ). Tell the affected player/person what happened and what was
   removed, in plain language.
5. **Fix and re-check:** patch the cause, re-run the relevant checks
   (`node docs/hof/check-copy.mjs` for copy, `npm test`, the security PoC
   suite `qa/security-hof/` when it lands), and record the outcome in the
   runbook's incident log. Do not re-enable public posting until the
   go/no-go items in the runbook pass again.

Full incident SOP: `docs/HOF-RUNBOOK.md` §5.

## 8. Third-party processors

| Processor | What it receives | What it never receives (HoF) | Notes |
|---|---|---|---|
| OpenAI (existing game pipeline) | Game audio for transcription; text for topic/lines/judging (PRD.md §9) | **HoF photos — unless `HOF_IMAGE_MODERATION=1` is turned on** (then only the processed image, for a safety check, with the variant copy in §9 below) | Key from env/`secrets/` only; never logged. Cost/rate limits as today. |
| Cloudflare Tunnel (`cloudflared` to the origin) | All traffic in transit (TLS to the edge, tunnel to loopback origin) | Nothing extra by design; the tunnel carries the same bytes as the API | Named tunnel + stable hostname for real events; quick tunnels for short tests only (`docs/DEPLOY.md`). Cloudflare is a transit processor, not a photo store. |
| Sarvam (optional TTS, `TTS_PROVIDER`/`auto`) | Text of bouncer/persona lines to speak — which can include `spoken_name` | Photos, scores, transcripts beyond the line text being spoken | Only receives anything if the organiser configures a Sarvam key and TTS uses it. |
| The venue's own server/host | Everything above, at rest: DB + `data/hof/photos/` | — | The organiser's choice of host is the main “processor” decision; keep `data/` perms tight (media dir pattern: 0700/0600). |

No analytics, advertising, crash-reporting, or social embeds are added by
HoF in v1. If the frontend build adds any, this table must be updated
before launch.

### Image-moderation variant (`HOF_IMAGE_MODERATION=1`, default off)

If the organiser turns this on, the image is sent to a third-party AI
provider (OpenAI moderation endpoint per PRD §9) for a safety check, and
the consent copy **must** change with it. The ready-made strings are
`wall.image_mod_on_notice`, `wall.image_mod_on_consent_photo` and
`wall.image_mod_on_plain_statement` in the copy JSON — the frontend must
swap them in whenever the flag is on (the server should expose the flag
state in the `hof` block/`stats` so the client never guesses; see
Requests). Default remains human review (`photo_review=admin`): photos
stay `pending` until a person approves them.

## 9. Cookies and browser storage

| Item | Key / name | Purpose | Notes |
|---|---|---|---|
| Owner token | `localStorage` key `larp.hof.owner.<id>` (PRD §3; `<id>` = entry id — confirm exact suffix with the build) | Lets the player delete their entry later, without an account | **Not a cookie.** Anyone with access to this browser/device can read it and could delete the entry — see the shared-device warning below. The server stores only a hash. |
| Game session id | Existing game storage (unchanged by HoF) | The running game session | Unchanged from today; HoF adds no new session cookie. |
| Cookies set by HoF | **None by design** | — | No tracking, no ad, no analytics cookies. If the shipped frontend sets any (e.g. a session cookie from hosting), inventory them here before launch and re-check with the build. |
| Door photo | In-memory `Blob` only | Preview/retake at the door and on the Wall card | Never written to `localStorage`/IndexedDB; refresh/leave discards it. |

**Shared-device (kiosk) warning — player-facing copy:**
`wall.manage_link_save_warning` (“On a shared or public device, copy the
link somewhere safe, then clear it from this browser when you are done.”)
plus `wall.manage_link_instructions` (“Anyone with the link can delete it,
so keep it private.”). Staff should say the same thing out loud for the
first days of an event. Whether `localStorage` is acceptable on shared
devices at all is flagged as a PRD question (Requests) — the safe pattern
is: show the manage link once, let the player copy it, and offer a
“clear my link from this browser” action.

## 10. Log hygiene (no exceptions)

- Never log: player names, photos or photo bytes/paths beyond the entry
  id, owner tokens (or manage links), claim tokens, session ids where
  avoidable, admin tokens, API keys, transcripts, or full error objects
  from upstream providers (the existing redaction pattern in
  `server/lib/ai.js`).
- Log ids, statuses, counts, timings and error **codes** instead
  (`hof_entry`, `hof_photo`, `hof_list` metrics per PRD §10). Entry ids
  are fine; display names are not.
- Admin audit (`hof_audit`) records actor/action/entry/reason — reasons
  are short operator text, still not a place to paste a name+photo combo
  or a token.
- If a log line ever contains a name or token, treat it as an incident
  (§7): scrub the log file, rotate the affected secret, and check backups
  that received a copy.

## 11. Retention defaults and how to change them

| Data | Default | How to change |
|---|---|---|
| Public wall entries + photo files | `retention_days` = **180 days**, then auto-purge (entry + file) | Admin settings (`GET\|PUT /api/admin/hof/settings`, PRD §6) — set before launch; re-check after the copy is printed, because `wall.plain_storage_statement` quotes “180 days” |
| Pending/rejected entries | Not stated in the PRD — proposal: purge with the same job after a short window (e.g. 30 days) | **Open PRD gap** (Requests). Until decided, operators purge manually via admin |
| Audit rows (`hof_audit`) | Not stated in the PRD | **Open PRD gap** (Requests) |
| Game transcripts/reports | 30 days (`REPORT_RETENTION_DAYS`, PRD.md §13) | Env var; unchanged by HoF |
| Door photo (not posted) | Lifetime of the page visit (memory only) | Nothing to change — by design |

Changing `retention_days` changes the promise made in the consent copy
and on the signage. Change the setting **and** the copy together, or the
UI must render the number from settings — confirm which with the build
(Requests). Backups can quietly extend real-world retention; see the
runbook backup notes.

## 12. Venue, kiosk and bystanders

- **Signage (print before launch):** `signage.title` / `signage.body` in
  the copy JSON state that a name may be asked and a photo may be taken,
  that the photo stays on the device unless the player qualifies and
  chooses to post it, that a nickname/avatar is fine, and that staff can
  remove an entry. Put the organiser's contact for complaints on the
  printed sign (not in the JSON — it is venue-specific).
- **Bystander capture:** door shots can catch friends, staff, or strangers
  in frame — people who never consented. Mitigations: the
  `door.photo_only_you` prompt (“Only you in the shot, please”), a staffed
  photo spot with a plain backdrop where possible, retake/skip always
  available, and the moderation queue rejecting shots with identifiable
  bystanders (runbook SOP). If a bystander asks for removal, treat it as a
  §6 takedown (24 h SLA, likely immediate).
- **Kiosks/shared devices:** players may be on a venue tablet. Warn about
  the manage link (§9), clear browser storage between players as part of
  the normal reset, and never leave an owner token on screen for the next
  person. Camera permission may be denied or absent on kiosks — the avatar
  fallback (`door.avatar_note`) keeps the game usable.
- **Big-screen spectators:** the wall is public by design; anything posted
  (name, score, review line, photo) may be photographed by the audience.
  The consent preview must show exactly that before posting.

## 13. Accessibility of the consent UI

PRD §10 bars: list view, focus order, aria labels, contrast AA, reduced
motion, touch targets ≥44 px, captions for any audio. For consent
specifically:

- Each checkbox is a real `<label>` + checkbox input (keyboard
  Space/Tab works, screen-reader name = the consent sentence itself), not
  a clickable div. The required/optional status is in text, not colour
  alone (`wall.consent_age18_photo_hint` explains the 18+ box).
- The plain statement (`wall.plain_storage_statement`) is visible text
  next to the boxes — not behind a tooltip, “details” link, or hover.
- Error messages (`wall.consent_required_missing`,
  `wall.age18_required_for_photo`, `wall.flagged_name_message`,
  `wall.rate_limit_message`) are associated with the control (`aria-describedby`/
  `role="alert"` pattern from the existing play UI), focus moves to the
  error summary on failed submit, and “Put me on the wall” is never the
  only way forward — “Not now” is equally reachable.
- The name confirm chip (`door.confirm_name_question`, yes/edit) is operable
  by keyboard and pointer, and the text name field is always visible for
  noisy venues and players who cannot use voice (PRD §3).
- Touch targets ≥44 px for Retake / Looks good / Skip and the delete
  confirm; the delete confirmation (`wall.delete_confirm_*`) needs a
  deliberate second tap, never a single accidental one.
- Motion: camera flash/countdown and the manage-link reveal must respect
  `prefers-reduced-motion`; no information is carried by animation alone.

## 14. Names are untrusted everywhere

Even a “nice” display name is attacker-controlled text (PRD §9): it is
length-capped, sanitised (NFKC, control/bidi/zero-width/markup/URL/digit-run
stripping per PRD §6), shown as **“Mystery Guest”** when the blocklist
flags it (`wall.flagged_name_message`), rendered as plain text (never
HTML) in the player UI and admin, and inserted into bouncer/persona
speech only via the sanitised `spoken_name` as quoted data — never
concatenated into model instructions unescaped. Impersonation words
(“admin”, “moderator”, brand/celebrity names) are flagged for human
review rather than silently accepted (runbook SOP).

## 15. Open PRD gaps found while writing this

Detail and requested decisions are in `status/hof-privacy.md` under
**Requests** (consent-timing nuance for the display checkbox, the
“180 days” string vs the setting, pending/audit retention, `localStorage`
owner token on shared devices, `ip_hash` salting/rotation, image-moderation
flag surfacing to the client, complaint contact/report button, name-fix
path, player export). None of them block writing this guidance; several
block a lawful public launch until the integrator/organiser decides.
