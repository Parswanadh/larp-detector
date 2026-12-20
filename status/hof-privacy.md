# hof-privacy — status

## Goal
Privacy/consent pack for Hall of Fame (PRD `docs/PRD-HALL-OF-FAME.md` §9,
§3, §6, §14): player-facing consent/door/wall copy in 3 locales, a privacy
notice (`docs/HOF-PRIVACY.md`), and an organiser runbook
(`docs/HOF-RUNBOOK.md`). Docs/copy only — no production code.

## Done
- Read completely: `docs/PRD-HALL-OF-FAME.md`, `PRD.md` (§13 in
  particular), `docs/SECURITY-REVIEW.md`, `docs/SECURITY-VOICE.md`,
  `docs/DEPLOY.md` (env-table style), `docs/frontend/INTEGRATION.md`.
  Worktree synced first: `git fetch -q origin && git merge --no-edit
  origin/main` → already up to date.
- `docs/hof/copy.en.json` — 53 player-facing keys (+4 `_meta`): door
  prompts incl. the exact required camera consent line, the 3 consent
  checkboxes, plain storage/visibility/retention/deletion statement,
  success (approved/pending)/moderation-pending/error/photo-upload-error/
  rate-limit/duplicate/not-eligible/flagged-name messages, manage-link
  instructions + shared-device warning, delete-my-entry confirm,
  signage, `image_mod_on_*` variants to use only when
  `HOF_IMAGE_MODERATION` is on. Playful tone, plain language (≤ grade 8
  target); every string ≤240 chars.
- `docs/hof/copy.hi.json`, `docs/hof/copy.te.json` — same 57 flattened
  keys, placeholders (`{name}`, `{rank}`) preserved. `_meta.status` =
  `machine-translated-needs-native-review` in both. **Not yet
  native-reviewed — do not ship to a real hi/te audience as-is.**
- `docs/hof/check-copy.mjs` — fails on missing/extra keys vs `en`,
  empty or >240-char strings, and placeholder mismatches.
  `docs/hof/check-copy.test.mjs` — unit tests (shipped locales pass;
  missing/extra/overlong/placeholder cases fail as designed).
  Verified: `node -e` JSON.parse OK ×3;
  `node docs/hof/check-copy.mjs` → `copy check OK: en, hi, te — 57 keys
  each`; the checker initially caught 5 over-240 strings, which were
  shortened (proof it bites). `node --test
  docs/hof/check-copy.test.mjs` → 2 pass / 0 fail.
- `docs/HOF-PRIVACY.md` — data inventory (field/purpose/store/who/
  retention/deletion), mermaid + text flow (browser memory → consent →
  API → processed JPEG → public), never-collected list, DPDP Act 2023
  consent/children notes (self-declaration ≠ verification), GDPR-style
  rights mapped to manage-link/admin/purge, takedown+24 h SLA, breach
  outline, processors (OpenAI; Cloudflare in transit; optional Sarvam
  TTS; photos **not** sent anywhere unless image moderation is on),
  cookies/`localStorage` inventory (owner-token key, no tracking
  cookies), log-hygiene rules, retention defaults/how to change,
  venue/kiosk + signage + shared-device warning, bystander risk +
  `door.photo_only_you`, consent-UI accessibility. Headed: design
  guidance, not legal advice; organiser/controller must confirm with
  counsel.
- `docs/HOF-RUNBOOK.md` — enabling (`HOF_ENABLED`, admin settings,
  env-table style), moderation SOP (minors, nudity, hate, impersonation,
  brand abuse, personal data in names, weapons, bystanders),
  takedown SOP (admin clicks + curl shape), retention purge +
  verification, incident SOP (leaked/wrong-person photo, token
  rotation, flag-off brake), backup/restore for `data/hof/` **with**
  the DB, seed/DEMO safety + purge-before-event, pre-launch checklist
  and go/no-go list.

## In progress
- Nothing in-flight. Remaining work is the integrator/organiser
  decisions under Requests, then native hi/te review.

## Decisions (and why)
- Copy keys are nested (`door.*`, `wall.*`, `signage.*`, `common.*`) and
  flattened by the checker — frontend can load the JSON directly and
  index by stable key; `{name}`/`{rank}` are the only placeholders,
  enforced identical across locales by the checker.
- Image-moderation strings are *separate keys* (`wall.image_mod_on_*`),
  not edits to the base strings, so the flag-off copy can never
  accidentally claim a third party sees the photo, and the swap is
  explicit in code review.
- `wall.plain_storage_statement` quotes the default “180 days” because
  players need the number; shortening it to fit ≤240 chars nearly broke
  that — see Request 2 (tie the number to the setting or lock it).
- Takedown SLA written as a *suggestion* (24 h, same-hour for minors/
  leaks/contact data): the PRD sets no SLA, and inventing a legal duty
  in docs would be wrong; the organiser adopts or replaces it.
- Retention for pending/rejected entries and `hof_audit` rows is marked
  unspecified-in-PRD with a conservative operator proposal, rather than
  silently inventing a default the build may not implement.

## Requests (PRD gaps / contradictions — for integrator/organiser)
1. **Consent timing & scope.** The door collects a name (sent to server
   as `player.name`) and takes a photo *before* any consent checkbox
   exists; the only consent point is the Wall card after judging. PRD
   §6 requires `consent.display:true` always and `age18` “required for
   photo” (§9), but the API text does not state server-side conditional
   rules (display required? age18 required only when a photo follows?
   400 vs 403?). Decide + pin: (a) display tick mandatory at post;
   (b) age18 mandatory iff photo posted; (c) door-stage notice copy for
   name collection (players may never reach the Wall). Also: photo is
   *captured* before the 18+ question is ever asked — confirm that is
   acceptable since it is memory-only until consent, or gate capture.
2. **Retention number in copy vs setting.** `retention_days` is
   admin-editable (default 180, PRD §6) but the consent copy/signage
   must quote a number. Either render the number from settings/stats
   in the UI, or treat 180 as locked once printed. Also unspecified:
   retention for pending/rejected entries and for `hof_audit` rows,
   and purge-job cadence. Decide before launch; my docs flag all three.
3. **Minors policy.** DPDP: children = under 18; photo only with 18+
   self-declaration, which PRD §9 itself calls “a known limitation”
   (self-declaration is not verification). No guardian-consent flow, no
   venue age-gate assumption stated. Organiser + counsel must pick:
   age-gated venue / staff check / photos disabled for youth events /
   HoF off. Text-only posting by under-18s is also unaddressed.
4. **Owner token on shared devices.** `localStorage` key
   `larp.hof.owner.<id>` (suffix `<id>` undefined — entry id? session
   id?) is readable by the next kiosk user and by any same-origin
   script; the manage link is shown once and anyone holding it can
   delete. Decide: fragment vs query for the manage link (log/referrer
   leakage), a “clear my link from this browser” action, token
   lifetime/rotation, and whether kiosk deployments should skip
   persisting the token at all. Related: photo responses are
   `max-age=3600, immutable` (PRD §6) while delete copy promises
   removal “right away” — confirm cache behaviour on delete so the
   promise is not false for already-cached copies (CDN/browser).
5. **`ip_hash` (and token hashes) salting/rotation.** PRD says only
   “hashed IP”. An unsalted hash of an IPv4 address is dictionary-
   reversible, and entries live 180 days. Specify HMAC with a
   server-side secret (env/`secrets/`, never logged), whether/how it
   rotates without breaking per-IP caps or owner-token checks
   (separate keys for `ip_hash` vs `owner_token_hash` vs `claim_hash`),
   and hashing algorithm for the single-use claim/owner tokens.
6. **`HOF_IMAGE_MODERATION` surfacing.** The client must swap consent
   copy when the flag is on, but PRD §6 does not say where the flag
   state is exposed (`GET /result` hof block? `/stats`?). Pin it —
   guessing risks showing flag-off copy while photos are sent out.
7. **No complaint/report path in the API.** Takedown today depends on
   an organiser-published contact (not in copy JSON) + admin access;
   there is no player “report this entry” endpoint and no reporter
   rate-limit story. Decide whether v1 ships contact-only (docs
   assume this) or adds a report key/endpoint.
8. **Rectification is impossible as specified.** A typo'd name can only
   be fixed by delete + re-post, but the claim is single-use (409 on
   re-claim), so the player cannot re-post from the same game. Either
   allow claim reuse after owner-delete within the 15-min window, or
   accept an admin-only fix path. Same gap for portability: admin CSV
   export exists, player-facing export does not.
9. **`consent_json` after deletion.** Keeping consent proof conflicts
   with erasure; PRD §9 says owner delete removes “entry + photo file”
   but is silent on consent/audit rows. Decide retention + wording
   before promising deletion in copy.

## Next
- Integrator: rule on Requests 1–9 (esp. 1, 2, 6 before `hof-door`
  wires the Wall card; 3, 4, 5 before any public launch).
- Native-speaker review of `copy.hi.json` / `copy.te.json`, then flip
  their `_meta.status` and re-run `node docs/hof/check-copy.mjs`.
- `hof-door`/`hof-city`: load `copy.en.json` by key; swap
  `image_mod_on_*` only per Request 6's flag source.
- Organiser: adopt HOF-PRIVACY/HOF-RUNBOOK checklists, print signage,
  rehearse takedown on seed data.

Final report: this file is the status; PR:
https://github.com/Parswanadh/larp-detector/pull/61 (branch
`feat/hof-privacy`, not merged); verification =
`node docs/hof/check-copy.mjs` (OK, 57 keys × 3) and
`node --test docs/hof/check-copy.test.mjs` (2 pass / 0 fail).
