# Hall of Fame — server runbook (hof-server)

Contract: `contracts/hall-of-fame.md` (authoritative, PRD §6 + §16 v1.1).
Code: `server/hof/` (`routes.js` mounted in `server/index.js` after the game
handler; door-check hooks in `server/game/routes.js`). Flag: `HOF_ENABLED`
(env `1`/`true` **OR** admin setting `enabled:true`; default off ⇒ all HoF
routes 404, `/result` shape unchanged, no HoF tables touched).

## Temp dev server on :8830 with fake AI (for frontend agents)

Own DB/media/photos under `/tmp/opencode/hof-server/`; fake AI/deps (no
network, no ffmpeg, no real key). Run from this worktree:

```bash
mkdir -p /tmp/opencode/hof-server
cd /home/parshu/projects/larp-wt/hof-server
env -u OPENAI_API_KEY ADMIN_TOKEN=dev-admin-token-123456 HOF_ENABLED=1 \
  node --input-type=module -e "
import { createServer } from './server/index.js';
import { createFakeDeps } from './server/game/fakes.js';
const fake = createFakeDeps();
await createServer({ adminToken: process.env.ADMIN_TOKEN, dbPath: '/tmp/opencode/hof-server/test.db', port: 8830, mediaDir: '/tmp/opencode/hof-server/media', ai: fake.ai, deps: fake.deps, hofEnabled: true, hofSecret: 'dev-only-secret-change-me-123456', hofPhotosDir: '/tmp/opencode/hof-server/photos' });
console.log('hof dev server on http://127.0.0.1:8830');
"
```

Smoke (seed demo entries so the city/board has content):

```bash
curl -s -X POST http://127.0.0.1:8830/api/admin/hof/seed \
  -H "Authorization: Bearer dev-admin-token-123456" -H 'Content-Type: application/json' \
  -d '{"count":12}'
curl -s 'http://127.0.0.1:8830/api/hof?board=alltime&limit=5'
curl -s http://127.0.0.1:8830/api/hof/stats
```

Notes: base URL for frontends = `http://127.0.0.1:8830`. The fake judge
grants a normal pitch with score 90 (≥ default `hof.min_score` 65), so the
full door→topic→submit→result→claim→entry flow works offline. Photo upload
uses `server/hof/photo.js` from `hof-media` once it lands; until then it
returns `503 photo_unavailable` on this server (the fake photo processor is
wired in tests via `createFakeDeps().deps.processPhoto`). Do **not** reuse
the dev secret/token outside local dev. The standalone script fake
(`node scripts/fake-backend.mjs`, port 8795) also implements the HoF routes
in-memory.

## Endpoints (summary; see contracts/hall-of-fame.md for exact schemas)

| Route | Notes |
|---|---|
| `PUT /api/sessions/{id}/player` | sanitised name, blocklist ⇒ Mystery Guest |
| `POST /api/sessions/{id}/name` | raw audio ≤1 MB/8 s → `{heard,name,confidence}` |
| `POST /api/sessions/{id}/speak` kinds `ask_name`/`name_react` | dynamic import of `server/voice/name-lines.js`, template fallback |
| `GET /api/sessions/{id}/result` | additive `hof:{eligible,min_score,image_moderation,claim?}` when enabled |
| `POST /api/hof/entries` | 201 once-only `owner_token`; 403 not eligible, 409 claimed, 400 consent (age18 iff photo) |
| `POST /api/hof/entries/{id}/photo` | `X-Owner-Token`, ≤400 KB, ≤3/entry; 403 no consent / photos disabled |
| `DELETE /api/hof/entries/{id}` | `X-Owner-Token` ⇒ 204 + file deleted |
| `GET /api/hof?board&limit&cursor` | dense rank, ETag, `Cache-Control: public, max-age=10`, 5 s cache |
| `GET /api/hof/{id}` · `GET /api/hof/stats` | stats include `retention_days,image_moderation,photos_enabled,contact` |
| `GET /api/hof/photos/{id}.jpg` | approved only (+admin pending), `public, max-age=300`, ETag sha256 |
| `GET /api/admin/hof` · `POST /api/admin/hof/{id}/{approve\|reject\|remove}` | masked admin list / moderation state machine |
| `GET\|PUT /api/admin/hof/settings` | incl. `photos_enabled,persist_owner_token,contact` |
| `POST\|DELETE /api/admin/hof/seed` · `GET /api/admin/hof/export` | demo seed/purge; CSV-injection-safe export, no photos |

## Tests

```bash
env -u OPENAI_API_KEY node --test "server/hof/*.test.js" "contracts/openapi.test.mjs"
env -u OPENAI_API_KEY npm test   # full suite (Node 24 glob patterns)
```

## Deviations / decisions worth knowing

- `claim_hash = HMAC(server_secret, session_id)`: one entry per session even
  if `/result` re-mints a token; the session id is never stored on entries.
- Effective enable = env **OR** admin setting. Flag-off peeks at
  `sqlite_master` only, so no HoF table is created/touched. Because a fully
  off server 404s admin routes too, first enablement is via `HOF_ENABLED=1`.
- Impersonation words (`admin`, …) are `flagged:true` with the name kept
  (PRD §9 review-not-block); blocklist/injection ⇒ `Mystery Guest`.
- Admin list `id` is returned in full (moderation actions need it); masking
  means no `claim_hash`/`owner_token_hash`/`ip_hash`/`photo_path` is emitted.
- Retention (§16.2): approved/removed `retention_days` (180), pending 14 d,
  rejected 7 d, audit 365 d, `ip_hash` NULLed after 30 d; startup + hourly.
- No reporting endpoint (§16.7 — deliberately not built); contact-only via
  `settings.contact`, surfaced in stats/settings.
