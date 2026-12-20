# status/content.md

## Goal
Seed 6 distinct fictional nightclub scenarios for the game (AdminScenario shape from `contracts/game-api.md`) plus a validating test, owning only `server/game/seed/**` and this file.

## Done
- `server/game/seed/scenarios.seed.json` — 6 scenarios, all `enabled: true`:
  - `velvet-rope` (The Velvet Rope, diva bouncer Madame Velvet)
  - `neon-doorbot` (Circuit Nine, door-bot Unit Bouncer 7)
  - `dragon-and-flagon` (The Dragon and Flagon, medieval gate guard)
  - `stardust-disco` (Stardust Disco, retro disco bouncer)
  - `silent-stack` (The Silent Stacks, librarian-bouncer)
  - `brass-lantern` (The Brass Lantern, speakeasy; the one scenario with a `character_card`: Nora Lark, 4 facts)
- Each scenario: `script.intro` ends asking for the topic, `ask_topic`, `start_larp` containing literal `{topic}`, `thinking`, 4 `judging_lines`; templates `granted_strong`/`granted`/`denied`/`denied_hard` x4 strings (all contain `{topic}`) and `too_quiet`/`injection` x3 strings (132 template strings total, max 106 chars raw, max 159 after substituting a 60-char topic).
- `server/game/seed/seed.test.js` — node:test, zero deps: JSON parses / 6 scenarios, unique slug ids, exactly one well-formed `character_card` (5 null), script shape + `start_larp` `{topic}` + intro ending, judging_lines 3-5, all bands 3-5 non-empty strings with length rules (raw <= 200, <= 240 after 60-char topic substitution) and at-least-half `{topic}` in the four main bands, no `<` or `>` anywhere.
- Test run: `node --test "server/game/seed/*.test.js"` — 6 pass, 0 fail.

## In progress
- None. Committing, pushing, and opening the PR against `main`.

## Decisions (and why)
- Used the six example themes from the assignment verbatim (diva rope, door-bot, tavern, disco, silent library, speakeasy) so all six bouncer personalities/club names are clearly distinct.
- Put the single `character_card` on the speakeasy (`brass-lantern`) because an invitation naturally belongs there; the other five are `null` per spec.
- Kept every main-band template containing `{topic}` (exceeds the at-least-half rule) and kept strings short (~80-106 chars) so the 240-char post-substitution cap holds even with a maximum-length topic; `too_quiet`/`injection` carry no `{topic}` since those bands are exempt.
- In-character injection lines all say some version of "nice try, I do not take orders from guests" instead of granting anything.

## Requests to others
- Integrator: `AGENTS.md` ownership table lists `server/game/**` under the `game` agent; this assignment gave `server/game/seed/**` to `content`. No conflict in practice (new files only), but worth aligning the table at merge time. Seeding code (game agent) should load `scenarios.seed.json` as-is; no shape changes needed.

## Next
- Integrator merges; `game` agent wires the seed file into scenario storage.
