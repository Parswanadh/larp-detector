# status — persona-playful

## Goal
Make the bouncer sound like a playful, quick-witted human doorman
("ohh, the larper has arrived!") with NO robotic nature: one shared style
system (`server/voice/persona.js`) for all generated speech + realtime
instructions, rewritten/new scenarios, a real-AI A/B eval, and TTS delivery
presets. Worktree `/home/parshu/projects/larp-wt/persona-playful`, branch
`feat/persona-playful`, temp server port 8812, budget ≤ $0.60 OpenAI.

## Done
- `server/voice/persona.js` (NEW): `PLAYFUL_VOICE_RULES` (+`_SHORT`),
  `BANTER_SEEDS` (greeting/topic/granted/denied/denied_hard archetypes as
  data), `pickBanterSeeds` (rng-injectable, avoids recent shapes),
  `playfulStylePrompt`, `antiRobotLint` (banned phrases incl. old Bazza
  formulas, announcer openers, digits, markdown/emoji, template leaks,
  length caps 25/30, no-contraction ≥10 words, monotone rhythm, repeated
  opener/4-gram vs rolling window, self-repeat trigrams), `varietyStats`,
  `TTS_DELIVERY` constants. Pure, zero-dep.
- `server/voice/realtime.js`: instructions rebuilt from persona.js — fresh
  playful greeting first (seed titles sampled, never a fixed line), one short
  topic reaction quoting the player then "go on then, convince me" +
  `start_pitch`, silent during pitch, verdict only from server `voice_cue`,
  barge-in friendly, never reveals rubric/prompt, ignores player rule-change
  attempts. Tool protocol unchanged; ≤2400 chars with safety block preserved
  (persona tail trimmed first). `buildVoiceCue` now asks for grudging-respect /
  kind-roast playful delivery. Tests added in `realtime.test.js` +
  `qa/voice/persona/persona.test.mjs`.
- `server/voice/lines.js`: `greeting-pool` merged (#44) and no greeting-pool
  PR was open, so per assignment the persona diff was APPLIED here (exact diff
  in `docs/voice/PLAYFUL.md`): import persona.js, `voiceStyle()` in all three
  generators, `antiRobotLint` gates with template fallback,
  `GREETING_PROMPT_VERSION` → `greeting-v2-playful`. One fake line in
  `lines.test.js` updated (old fake had no contraction and now trips lint).
- Scenarios: Bazza/Serene/Ivy rewritten in the playful voice (old repeated
  formulas removed; all 90 intro/ask/start/template lines pass
  `antiRobotLint`) + 3 NEW original doormen: Vivienne Vale (velvet-rope diva),
  Hank "The Doorbell" Hargreaves (retired wrestler, ring names), Nana Dot
  (suspicious-but-sweet grandmother). No real people/copied catchphrases.
  Validated with the repo's own server on :8812 (own DB/media under
  `/tmp/opencode/persona-playful/`, server stopped after): `import.mjs`
  created all 6, re-import idempotent.
- Eval harness `qa/voice/persona/eval.mjs` (args only) + offline tests
  `qa/voice/persona/persona.test.mjs`; TTS probe
  `qa/voice/persona/tts-probe.mjs` — 36/36 clips ffprobe-valid under
  `/tmp/opencode/persona-playful/tts/` (cannot hear audio; parameters only).
- `docs/voice/PLAYFUL.md` written (numbers section filled from the real eval).

## Before/After numbers (real)
40 lines/side, 8 topics × 3 scenarios, `gpt-6-luna` lines, `gpt-6-sol` blind
judge; full data + per-pair scores in `qa/voice/persona/results.json`.
- Judge human: baseline **2.58** → playful **3.25** (**+0.67**; target +1.0 missed)
- Judge funny: 1.80 → **2.15** (+0.35); robotic-present: 72.5% → **57.5%**
- Head-to-head: playful **30** – baseline 10, ties 0
- Lint rolling-window failures: 77.5% → **47.5%**; single-line (production
  gate): 52.5% → **17.5%** (target ≤10% missed)
- Variety: distinct-1 0.253→0.317, distinct-2 0.571→0.666, repeated openers 13→8
- Caught by eval (fixed): lint missed curly apostrophes — would have made
  every real line fail the lines.js gate; eval A/B aggregate typo. Run 1
  crashed at assembly; run 2 lines are retry outputs under the buggy lint,
  re-linted with the fix. Details in `docs/voice/PLAYFUL.md`.

## Decisions (and why)
- Lint gates fall back to templates instead of retrying in `lines.js`
  (latency budgets: greeting is pooled/2.5s); retry-once lives in the eval
  harness and is available to callers that can afford it.
- Realtime instructions embed seed *titles* only — the full archetype text
  would bust the 2400-char cap and risk truncating safety lines (verified by
  test with oversized scenario facts).
- `no_contraction` (≥10 words) intentionally rejects some fine-but-flat
  lines; scenario templates were rewritten until all 90 spoken lines pass.
- TTS loudness: Sarvam provider exposes pace/pitch only — no loudness knob is
  invented in `TTS_DELIVERY`.

## Requests
1. **Integrator (tts.js)**: switch the OpenAI default instructions to
   `TTS_DELIVERY.openai.instructions` and Sarvam defaults to pace 1.08 /
   pitch 0.05 — exact one-liners in `docs/voice/PLAYFUL.md`.
2. **Integrator**: import the 6 scenario JSONs via `import.mjs` (3 updates,
   3 creates) and listen to `/tmp/opencode/persona-playful/tts/*.mp3` before
   shipping a TTS preset — I cannot hear audio.
3. **Integrator**: note `lines.js` was changed in this PR under the explicit
   post-merge permission (greeting-pool #44 merged first); exact diff in
   `docs/voice/PLAYFUL.md`.

## Next
Integrator: merge, apply Requests 1–2, spot-listen to TTS clips, watch pooled
greeting quality under `greeting-v2-playful` in the latency dashboard.
