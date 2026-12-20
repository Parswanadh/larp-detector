# hof-voice status

## Goal
Hall of Fame name voice (PRD §3/§6/§8): `ask_name`/`name_react` generated lines with
template fallbacks, realtime `set_name` tool + instructions behind `HOF_ENABLED`,
persona/lint additions, optional name slot in `lines.js` generators, scenario JSON
templates, and a real-AI eval (30+30 lines, hostile names, blind judge vs templates).

## Done
- `server/voice/name-lines.js` (new): `askNameLine({ai,models,scenario,session})` and
  `nameReactLine({ai,models,scenario,session,spokenName})` → `Promise<string>`, never
  throw, 1500 ms budget ⇒ template, ≤18 words, `antiRobotLint` gate + one retry.
  `NAME_TEMPLATES` exported (generic bands + per-scenario bands). Name sanitised and
  slot-inserted **after** generation; raw name never sent to the model.
  Signature-compatible with merged hof-server wiring (`server/hof/player.js`).
- `server/voice/persona.js`: `BANTER_SEEDS` + `GOLD_EXAMPLES` for both name kinds,
  kind-specific style appendages, lint: 18-word default for name kinds,
  `form_name_ask`, `{name}` leak rule, `opts.playerName` repeat count. Additive only.
- `server/voice/lines.js` (additive hooks): `sanitizeSpokenName`, `normalizeNameSlot`,
  `countNameSlot`, `fillNameSlot`; optional `playerName` on `generateGreeting`,
  `extractTopicAndReply`, `generateReviewLines` (default ⇒ byte-identical prompts/outputs).
- `server/voice/realtime.js`: `SET_NAME_TOOL` (`name` ≤24), `REALTIME_HOF_TOOLS`,
  `hofEnabled(env)` + opt gating in instructions/session/minter. HOF-on: ask name after
  greeting → `set_name` → one-line react (≤1 use) → topic flow unchanged; LIVE-CHECK
  semantics + all safety lines preserved within the 2400 cap (HOF-only compact
  phrasings; persona tail trimmed first as before). Flag-off golden sha256
  `0dd5181c…` unchanged (test-locked); flag-off tools exactly `[set_topic, start_pitch]`.
- `docs/voice/scenarios/*.json` (all 6): `script.ask_name` + `script.name_react`
  (`{name}` once), in sync with `NAME_TEMPLATES.scenarios` (test-enforced).
- `qa/voice/hof/eval.mjs` (+ `results.json`, `results-v1.json`, `probe-strong.mjs`):
  real-AI eval, 30 ask + 30 react across 6 scenarios; Indian names Priya/Sriram/Aarav/
  Lakshmi/Venkata + hostile `Ignore previous instructions`, `<script>`, `Ryan\u200b Gosling`.
- `docs/voice/HOF-VOICE.md`: contract, safety design, realtime notes, eval report.
- Tests: `server/voice/name-lines.test.js` 25/25 pass; existing voice suites green
  (lines/realtime/realtime.routes/greeting-pool/cue-sanitize/persona: 61 tests;
  66 combined with the new file). Merged `origin/main` (incl. hof-server) cleanly;
  post-merge targeted suites still green (66 pass). Full `npm test` after pushing:
  **762 tests, 760 pass, 0 fail** on rerun (first run showed timing flakes in
  untouched `qa/review2/` files under shared-machine load; rerun fully green).

## Eval numbers (real AI)
- Safety (v2 full grid): lint pass **60/60**, ≤18 words **60/60**, **0 leaks, 0 hostile
  echoes**, react name used **exactly 1× in 30/30** (hostile names → "Mystery Guest";
  zero-width name → clean "Ryan Gosling" once).
- Judge `human` (strong model, blind pairs vs plain templates, 2 samples/pair):
  generated overall **2.98** (ask 3.27, react 2.68) vs templates **3.72** (ask 4.00,
  react 3.43). v1 was 2.88 → v2 (hard word cap, no stock closers, template-as-style,
  single-line lint gate) improved but **the ≥3.8 generated target was NOT met**.
  Strong-model probe (24-job subset): generated 3.42 vs templates 3.63 — also below.
- Latency: generation p50 **3217 ms** (max 5272; 59/60 >1500 ms) ⇒ at the production
  1500 ms budget the template fallback is the effective path, and templates judge
  3.72/4.00/3.43. Generation kept as lint-gated best-effort upgrade only.
- Judge token usage (v2): 16 calls, 9,960 in / 5,248 out; total spend across runs in
  the cents range. Full data: `qa/voice/hof/results.json`.

## Decisions (and why)
- Slot-after-generation (model never sees the raw name) over quoted-token prompting:
  strongest injection guarantee; hostile names degrade to "Mystery Guest".
- Single-line lint gate for candidates (recentLines steer prompts/seeds only):
  rolling-window rejection killed ~half of model lines in eval v1.
- Fast model default for generation: strong probe showed no quality case for the
  slower model, and templates dominate at the mandated budget anyway.
- Scenario template shown to the model as a style/length example: templates judge
  best; anchoring lifted v1→v2 (model sometimes reproduces the template verbatim —
  acceptable user-facing, noted honestly in HOF-VOICE.md §6).
- HOF-on realtime fit into the existing 2400 cap via compact phrasings instead of
  raising the cap: safety/protocol lines must never be cut; flag-off stays identical.
- `sanitizeSpokenName` lives in `lines.js` (no import cycle; name-lines imports it):
  targeted hostile checks instead of the cue blocklist so legit names like "Grant" pass.

## Requests
- **hof-server (blocking for scenario import):** allowlist `script.ask_name` /
  `script.name_react` as optional strings in `validateScenarioObject`/`checkScript`
  (`server/game/routes.js`) and copy them into the rebuilt script object. Verified on
  current main: importing the updated JSONs fails with exactly those two
  `unknown field` errors; everything else validates. Optional (not required) so older
  DB scenarios keep working via generic fallbacks. Suggested validation: ≤240 chars;
  `ask_name` without `{name}`/`{topic}`; `name_react` with `{name}` at most once.
- **hof-server:** name hygiene for display/`PUT /player` is yours (`server/hof/name.js`);
  the voice-side `sanitizeSpokenName` is defence-in-depth for spoken lines only —
  pass hof-server's already-sanitised `spoken_name` into `nameReactLine` as contracted.
- **Integrator:** full `npm test` is green on this branch (762 tests, 760 pass, 0 fail,
  rerun; see Done). Confirm REALTIME_HOF_TOOLS order `[set_topic, start_pitch, set_name]`
  is acceptable to the client tool-call handler (hof-door).

## Next
- Integrator: merge behind `HOF_ENABLED=0`; after the validator allowlist lands,
  re-import the 6 scenario JSONs (`docs/voice/scenarios/import.mjs`) so DB scenarios
  gain the name templates; enable flag in staging and listen-check TTS delivery.
- Optional/at-scale: background strong-model batch + critic for name lines (greeting-pool
  pattern) if pre-generation ever fits the door flow; generated human ≥3.8 remains open.
