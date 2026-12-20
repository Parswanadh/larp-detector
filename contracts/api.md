# Admin / Rules API contract (v1)

Base: `http://localhost:8787`. JSON everywhere. Rule shape: `contracts/rubric.schema.json#/$defs/Rule`.
Changing this file requires a PR reviewed by the integrator; agents must not edit it.

## Auth
All `/api/*` routes except `GET /api/health` require `Authorization: Bearer <ADMIN_TOKEN>`.
`ADMIN_TOKEN` comes from the environment; the server refuses to start without it.
Missing/wrong token -> `401 {"error":"unauthorized"}`. Compare tokens in constant time.
Static admin UI at `/admin/` is served without auth (it shows a token prompt and keeps the token in `sessionStorage`).

## Errors
`{"error":"<code>","message":"<human text>","details":[{"field":"weight","message":"must be 1-100"}]}`
Codes: `unauthorized` 401, `validation_failed` 400, `not_found` 404, `conflict` 409, `builtin_cannot_be_deleted` 409, `not_builtin` 409.

## Routes
| Method + path | Body | Success | Notes |
|---|---|---|---|
| `GET /api/health` | - | `200 {"ok":true,"rubric_version":N}` | no auth |
| `GET /api/rules` | - | `200 {"version":N,"rules":[Rule]}` | all rules, builtin first, then by created_at |
| `POST /api/rules` | `{name, description?, category, signal, weight, enabled?, prompt}` | `201 Rule` | `id` = slug of `name`; if taken -> `409 conflict`. `builtin=false`. `enabled` defaults true |
| `PUT /api/rules/:id` | any subset of `{name, description, category, signal, weight, enabled, prompt}` | `200 Rule` | `id` and `builtin` are immutable. Empty body -> 400 |
| `DELETE /api/rules/:id` | - | `204` | built-in rules -> `409 builtin_cannot_be_deleted` (disable instead) |
| `POST /api/rules/:id/reset` | - | `200 Rule` | built-in only: restore from `contracts/default-rules.json`; custom -> `409 not_builtin` |
| `GET /api/rubric/active` | - | `200 {"version":N,"total_weight":W,"rules":[Rule & {"weight_share":0-100}]}` | enabled rules only. `weight_share` = weight / total_weight * 100, rounded to 1 decimal. This is what the scorer consumes |
| `GET /api/rubric/versions` | - | `200 [{"version":N,"created_at":"...","change":"..."}]` | newest first |
| `GET /api/rubric/versions/:v` | - | `200 {"version":N,"created_at":"...","change":"...","rules":[Rule]}` | full snapshot |

## Rubric versioning
Every successful `POST`, `PUT`, `DELETE`, `reset` (and first-run seeding, `change:"seed"`) appends one row to `rubric_versions`
in the same DB transaction as the rule change. Responses that return `version` return the latest version number.
No-op updates (same values) do not create a version.

## Validation
- `name`: 2-60 chars, trimmed. `description`: <= 240 chars. `prompt`: 10-1000 chars.
- `category` in `content|delivery|video`; `signal` in `transcript|audio|video`; `weight` integer 1-100; `enabled` boolean.
- Unknown fields -> 400.
