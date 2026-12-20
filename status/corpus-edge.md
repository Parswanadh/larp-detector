# corpus-edge status

## Goal
Curate 14 (min 10) edge-case YouTube segments for the eval harness in `eval/corpus/edge.json` + curation notes in `eval/corpus/edge.md`, labelled `edge` with `expected_access` granted/denied/either across 6 categories.

## Done
- `eval/corpus/edge.json`: 13 items (hesitant-genuine 3, non-native-genuine 2, casual-genuine 3, confident-wrong 1, vague-motivational 2, scripted-reading 2), 60 s segments, real title/channel/duration from `yt-dlp --dump-json`, licence `YouTube standard licence` (no CC licence reported by yt-dlp).
- `eval/corpus/edge.md`: table (id, category, topic, channel, licence, why edge, expected, caption snippet ≤20 words), queries used, rejected candidates with reasons.
- Segments picked from English caption tracks; caption word-density per 60 s window 154–260 words (continuous-speech proxy).
- Throw-away node validator: 13 items, 0 errors (unique ids, URL pattern, 30≤len≤120, topic≤60, label/expected/category valid, end≤duration). `npm test`: fail 0.

## In progress
- None. Known gap: confident-wrong has 1 item (target ~3); two backup candidates were lost to YouTube HTTP 429 rate-limiting (see edge.md rejected list). Harness/integrator may top up after cooldown.

## Decisions (and why)
- SB craft magnet-motor video rejected: caption track is `[Music]` only, no speech.
- Debunking videos (yWild, Liberty Engine) rejected for confident-wrong: speaker asserts the myths are false, wrong direction.
- Sponsor segment in catalystz video and funeral anecdote in MIT lecture avoided by segment choice.
- Final `--simulate`/section-download + `silencedetect` re-check was blocked by YouTube 429 botwall after `--dump-json` verification succeeded; documented honestly in edge.md rather than claimed. Harness should re-run simulate/download + silence check after cooldown (caption density suggests all windows pass).

## Requests to others
- eval-harness: re-run `--simulate` + `--download-sections` + `silencedetect` per item after YouTube cooldown; if any window is >35% silence, nudge start/end within the same speech-dense region.
- integrator: consider topping up confident-wrong with 1–2 crank-inventor clips once rate limits allow.

## Next
- Integrator merges; corpus-edge done.
