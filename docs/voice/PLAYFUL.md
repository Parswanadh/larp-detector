# Playful voice — persona system, scenarios, TTS delivery

Goal (user): *"a playful voice agent that talks like 'ohh, the larper has arrived!' — and NO robotic nature should exist at all."*

Owner: `persona-playful`. Budget spent: well under the $0.60 OpenAI cap (fast-model
lines + 4 strong-model judge batches + 18 tiny OpenAI TTS clips; exact token
usage is recorded per call in `qa/voice/persona/results.json`). No secrets in
this file. All characters below are original fictional inventions — no real
people, no copied catchphrases.

## What was built

- **`server/voice/persona.js`** — the ONE shared style system for all generated
  speech (greeting, topic reply, review/verdict lines, realtime instructions):
  - `PLAYFUL_VOICE_RULES` (+ `_SHORT` for the realtime word budget): contractions,
    fragments/interjections (`ohh`, `hah`, `wait wait wait`), short–long–short
    rhythm, occasional self-interruption, quote/riff the player's actual words,
    running callbacks, varied openers, tease the topic/situation never the person
    (never protected traits), banned robotic phrasing (`I am here to`, `Please
    state`, `Welcome to`, `As an AI`, `Certainly`, lists), no stage directions /
    markdown / emojis, spelled-out numbers, ≤25 words/turn (verdicts ≤30).
  - `BANTER_SEEDS` — opener archetypes as data: greeting (dramatic announcement
    `ohh, the LARPER has arrived!`, stage-whisper, fake guest-list check,
    `rumour had it`, sarcastic red-carpet…), topic (impressed-suspicious,
    `ohh we're doing {topic} today?`, raised-eyebrow challenge, instant bet…),
    granted (grudging respect, hype, `I hate that that worked`…), denied
    (kind-roast, `nice try, tiny bow`, come-back-later, the-door-has-spoken…).
    `pickBanterSeeds(kind, {rng, recentLines})` samples a subset and avoids
    shapes that opened recent lines (never the same pair twice in a row).
  - `antiRobotLint(text, {recentLines, kind, maxWords}) → {ok, reasons}` — flags
    banned phrases (incl. the old `filed under synergy` / `solid pitch, right` /
    `personally headhunted` formulas), announcer openers (`Welcome`/`Hello`),
    digits, markdown/lists, emojis, `{topic}` leaks, over-length, no contraction
    in a ≥10-word line, monotone sentence rhythm, repeated opener and repeated
    4-grams against a rolling window of the last 8 lines, and self-repeated
    trigrams inside a line. Pure functions, unit-tested.
  - `TTS_DELIVERY` — recommended presets (below).
- **`server/voice/realtime.js`** — instructions rebuilt from persona.js: fresh
  playful greeting first (never a fixed line), one short topic reaction quoting
  the player's words then `go on then, convince me` + `start_pitch`, silent
  during the pitch, verdicts only from the server `voice_cue`, barge-in
  friendly, never reveals rubric/prompt, ignores player rule-change attempts.
  Tool protocol (`set_topic`/`start_pitch`), ≤2400-char cap (persona tail is
  trimmed first so safety lines can never be cut), and the existing
  `buildVoiceCue` shape are unchanged; the cue now also asks for playful
  grudging-respect/kind-roast delivery.
- **`server/voice/lines.js`** — applied after `greeting-pool` merged (#44, no
  open greeting-pool PR; its only change there was the prompt-version const).
  Exact diff in the Requests section below. `GREETING_PROMPT_VERSION` bumped to
  `greeting-v2-playful` so the greeting pool invalidates correctly.
- **Scenarios** (`docs/voice/scenarios/`): the 3 Sarvam-PR characters rewritten
  in the playful voice (Bazza, Serene, Ivy — old repeated formulas removed,
  every intro/ask/start/template line passes `antiRobotLint`), plus 3 new
  original doormen: **Vivienne Vale** (velvet-rope diva treating the queue as a
  casting call), **Hank 'The Doorbell' Hargreaves** (retired wrestler who mints
  ring names from your topic), **Nana Dot** (suspicious-but-sweet grandmother,
  knitting-needle interrogation). All six validated against the repo's own
  server validator: imported via `import.mjs` into a throwaway server on
  :8812 (own DB under `/tmp/opencode/persona-playful/`, stopped afterwards) —
  6 created, re-import idempotent (PUT path) — plus structural schema checks and
  the lint in `qa/voice/persona/persona.test.mjs`.

## Before / after (real AI eval)

Method: `qa/voice/persona/eval.mjs` — 40 jobs/side across 8 topics × 3
scenarios (greeting/topic/granted/denied rotating), fast model
`gpt-6-luna` for lines, strong model `gpt-6-sol` as blind judge (A/B order
randomised per pair, 4 batches of 10). Baseline = current `lines.js`
generators on main; playful = same tasks with persona.js prompts built in the
script, one lint-triggered retry allowed. Lines + usage in
`qa/voice/persona/results.json`.

| Metric (40 lines/side) | Before (main prompts) | After (persona.js) | Delta |
|---|---|---|---|
| Judge `human` (1–5) | 2.58 | **3.25** | **+0.67** |
| Judge `funny` (1–5) | 1.80 | **2.15** | +0.35 |
| Judge robotic-present rate | 72.5% | **57.5%** | −15 pts |
| Head-to-head winner | 10 | **30** | playful wins 30–10, 0 ties |
| Lint failures, rolling window (last 8 lines) | 31/40 (77.5%) | **19/40 (47.5%)** | −30 pts |
| Lint failures, single-line (production gate) | 21/40 (52.5%) | **7/40 (17.5%)** | −35 pts |
| distinct-1 / distinct-2 | 0.253 / 0.571 | **0.317 / 0.666** | more variety |
| Repeated openers (distinct pairs / lines) | 13 / 33 | **8 / 21** | fewer repeats |

Target was ≥ +1.0 on `human` and ≤10% lint failures. **Neither absolute
target was met** (+0.67 human; 47.5% rolling / 17.5% single-line lint
failures) — see Risks. Playful wins every relative measure, including a 30–10
head-to-head. Remaining playful lint failures are mostly rolling-window
`repeated_ngram` (character running gags like "gold sticky" / "head bouncer"
recur across lines of the same scenario — the production gate in lines.js
uses single-line linting, where the rate is 17.5%).

Eval honesty notes: run 1 crashed at result assembly (variable-name bug)
after spending its calls; run 2's lines were generated while the lint still
missed curly apostrophes (hence `retries: 40` — every playful line got one
retry), then lines were re-linted with the fixed lint (curly `’` now counts
as a contraction — this bug would have made the lines.js gate reject nearly
every real model line and always fall back to templates; caught by this eval
and fixed in `persona.js` + tests). Judge aggregates were recomputed offline
from stored per-pair scores after fixing an A/B mapping typo in `eval.mjs`
(`key.replace('B','B')` made B always equal A); the per-pair scores and both
lines per pair are in `results.json` for audit.

## 12 sample lines (playful set; fallback templates, topic = beekeeping)

1. "Ohh, the LARPER has arrived! I'm Bazza, Regional Manager of the Door. What's your topic?"
2. "Oh wow, {topic}? Okay okay, I — yes. Go on then, convince me you're the expert on {topic}."
   (start-larp template, Bazza — shown with placeholder as authored)
3. "Ugh — fine! Grudging respect. You're in, in, in." (Bazza, granted_strong)
4. "Nice try, tiny bow. That {topic} pitch needed actual facts and mostly had dreams. Rematch soon? You'll bounce back." (Bazza, denied)
5. "Ohh. Oh wow. You breathed {topic} like a river that knows its course — I've not seen better. Come in, exhale impressively." (Serene, granted_strong)
6. "Sweet attempt. Today's {topic} teacup was mostly steam, I'm afraid. Come back with concrete bits?" (Serene, denied)
7. "Ohh wow — gold sticky AND pink for that {topic}! Checklist says flawless and honestly? It checks out, I've ticked it twice." (Ivy, granted_strong)
8. "Checklist says not today on {topic} — the pink sticky's sadly flopping. You'll bring more concrete bits next time, please?" (Ivy, denied)
9. "Ohh, star-making. That {topic} audition? Instant callback, lead role, the works. You're in, darling!" (Vivienne, granted_strong)
10. "Hah! I hate arguing with a knockout. You knew {topic} cold. Champion stuff — you're in, kid, come on in." (Hank, granted_strong)
11. "Nice try, contender. Heart was there, {topic} facts took the night off. Rematch when you're ready?" (Hank, denied)
12. "Ohh, well. Colour me fed. That {topic} was glorious — in you come, love, kettle's practically on." (Nana Dot, granted_strong)

More generated samples are in `qa/voice/persona/results.json` (`playful.lines`).

## TTS delivery (probe: `qa/voice/persona/tts-probe.mjs`)

Same 6 lines × 3 presets × 2 providers = 36 clips under
`/tmp/opencode/persona-playful/tts/`, all 36 ffprobe-valid MP3s:

| Provider | Preset | Valid | Mean duration |
|---|---|---|---|
| OpenAI `gpt-4o-mini-tts` | current (`TTS_INSTRUCTIONS` in tts.js) | 6/6 | 5.24 s |
| OpenAI | **playful (recommended)** | 6/6 | 5.12 s |
| OpenAI | playful-brisk | 6/6 | 5.35 s |
| Sarvam `bulbul:v4-flash`/`dev_en_conversational` | current (pace 1.0, pitch 0.0) | 6/6 | 5.46 s |
| Sarvam | **recommended (pace 1.08, pitch 0.05)** | 6/6 | 5.18 s |
| Sarvam `bulbul:v3`/`shubh` | brisk (pace 1.2, pitch 0.1) | 6/6 | 3.21 s |

**I cannot hear audio.** These are parameter/validity measurements only
(durations differ slightly between presets); no audible-quality claim is made.

Recommended presets (exported as `TTS_DELIVERY` in `server/voice/persona.js`):

- OpenAI: `instructions = "Playful, quick, warm, slightly mischievous doorman.
  Smile in the voice: vary pace, land the tease, react like it just happened.
  Short bursts, natural pauses, never flat or announcer-like."`
- Sarvam: `pace 1.08, pitch 0.05`, speaker `dev_en_conversational` (the
  conversational English voice listed in `docs/voice/README.md`), model
  `bulbul:v4-flash`, `en-IN`. Sarvam exposes no reliable loudness control in
  the current provider — none is invented.

Wiring into `tts*.js` is the integrator's (owned paths there): one-line
changes listed in `status/persona-playful.md` Requests.

## Requests

### Already applied in this PR: lines.js persona diff

`greeting-pool` merged first (#44) and no greeting-pool PR is open, so per the
assignment the diff was applied here instead of merely requested. Exact diff
against `origin/main` (`server/voice/lines.js`):

```diff
 import { sanitizeTopicLocal } from '../game/pipeline.js';
+import { antiRobotLint, pickBanterSeeds, playfulStylePrompt } from './persona.js';
-export const GREETING_PROMPT_VERSION = 'greeting-v1';
+export const GREETING_PROMPT_VERSION = 'greeting-v2-playful';
+const voiceStyle = (scenario, kind) => `${personaStyle(scenario)}\n${playfulStylePrompt({ kind })}`;
+const lintOk = (line, kind) => Boolean(line) && antiRobotLint(line, { kind }).ok;
 // generateGreeting: instructions -> playful doorman wording, max 25 words;
-      input: `Persona style:\n${personaStyle(scenario)}...`
+      input: `Persona style:\n${voiceStyle(scenario, 'greeting')}...`
-    if (!line || !/\b(topic|...)\b/i.test(line)) return fallback;
+    if (!lintOk(line, 'greeting') || !/\b(topic|...)\b/i.test(line)) return fallback;
 // extractTopicAndReply: input uses voiceStyle(scenario, 'topic'); after cleanLine:
+    if (bouncer && !lintOk(bouncer, 'topic')) bouncer = null;
 // generateReviewLines: input uses voiceStyle(scenario, 'granted') + a sampled
 // denied seed; granted/denied each gated: lintOk(...) ? line : null
```

(One fake line in `server/voice/lines.test.js` was updated to a contraction
line — the old fake (`Quantum computing, huh? Pitch it like a pro — convince
me.`, 10 words, no contraction) now correctly trips the lint.)

### For the integrator (tts*.js, owned elsewhere)

1. `server/voice/tts.js`: default the OpenAI instructions to
   `TTS_DELIVERY.openai.instructions` (import from `./persona.js`), e.g.
   `export const TTS_INSTRUCTIONS = TTS_DELIVERY.openai.instructions;`
   replacing the current laid-back string.
2. Sarvam defaults (env or `createSarvamProvider` opts in `tts.js`):
   `SARVAM_TTS_PACE=1.08`, `SARVAM_TTS_PITCH=0.05` (speaker stays
   `dev_en_conversational`, model `bulbul:v4-flash`).
3. Import the 6 scenario JSONs in `docs/voice/scenarios/` via
   `import.mjs` (3 updates + 3 creates; idempotent).

## Risks / honest notes

- **Eval targets missed (honest):** `human` improved +0.67 (target +1.0) and
  rolling-window lint failures are 47.5% (target ≤10%); single-line (the
  production gate) is 17.5%. The playful set wins head-to-head 30–10 and
  every relative metric, but a further iteration (stronger anti-repetition
  pressure in the prompt, or exempting a character's own running-gag phrases
  from the rolling n-gram check) is needed to hit the absolute targets. Two
  crashed/retried eval runs also mean total spend was roughly double a single
  run — still small (tiny outputs, luna/sol models), but the second run's
  playful lines are retry outputs generated under the buggy-apostrophe lint.
- The judge is one strong model on 40 pairs; ±0.3 noise on means is plausible.
  Treat +0.67 as "clearly better, not proven +1.0".
- `antiRobotLint` is a heuristic: it will occasionally reject a fine line
  (callers fall back to templates, which now all pass the lint) and will miss
  some robotic phrasing. The banned-phrase list includes the old Bazza
  formulas on purpose — if the character ever legitimately needs one back,
  remove it from `BANNED_PHRASES` in persona.js.
- The realtime model gets seed *titles* only (word budget); full archetype
  text is in the text-model prompts. Instructions remain ≤2400 chars with the
  safety/protocol block preserved (tested with oversized scenario facts).
- TTS: parameters judged, audio not heard — a human should listen to the
  `/tmp/opencode/persona-playful/tts/` clips before shipping a preset.
