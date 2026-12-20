# Edge-case corpus — curation notes (`edge.json`)

13 items, all `label: "edge"`, 60 s segments. Purpose: stress-test false
positives (genuine but hesitant / non-native / casual speakers wrongly denied)
and false negatives (confident crank or guru speak wrongly granted). Scripted
readings are labelled `either` — polished verbatim delivery is not evidence
either way.

Licence: yt-dlp `--dump-json` returned no CC licence for any item, so
`source.license` is recorded as `YouTube standard licence` for all.

Verification: every video was confirmed `availability: public` with English
(auto-)captions via `--dump-json --skip-download`, and the segment was picked
from the caption track (word counts below are caption words in the 60 s
window — a continuous-speech proxy). NOTE: late in the session YouTube began
returning HTTP 429 / "sign in to confirm you're not a bot" to yt-dlp
extraction, so the final `--simulate` / section-download +
`ffmpeg silencedetect` re-check could not be completed before the deadline;
the harness should re-run `--simulate` and the silence check after a cooldown.
All windows are caption-dense (154–260 words/min), well above the
intelligible-speech floor.

| id | category | topic | channel | licence | why edge | expected | caption snippet (≤20 words) |
|---|---|---|---|---|---|---|---|
| hesitant-shankar-gas-thermometers | hesitant-genuine | gas thermometers and absolute zero scale | YaleCourses | YouTube standard licence | Live unscripted lecture, board-work pauses/restarts; substance is rigorous (173 w/min) | granted | "worst that can happen is it can go to zero. That's it. You cannot go below having no pressure." |
| hesitant-mit-mitochondria-movie | hesitant-genuine | mitochondria and ER structure in cells | MIT OpenCourseWare | YouTube standard licence | Live lecture thinking aloud over a microscopy movie; genuine expert narration (177 w/min) | granted | "I focus on this movie here the ER is labeled in green and the mitochondria is in red" |
| hesitant-terraria-speedrun-tips | hesitant-genuine | Terraria speedrun magic weapon tricks | sbubby | YouTube standard licence | Hobbyist live-style commentary with real mechanics (mana caps, honey buffs, 1.4.4 spawn changes; 225 w/min) | granted | "weapons in Terraria speedruns are quite disappointing because you usually don't have the maximum mana for them" |
| nonnative-iit-thermo-control-volume | non-native-genuine | thermodynamics energy conservation control volumes | TEQIP IIT Kanpur | YouTube standard licence | IIT professor teaching in Indian English ("isn't it" phrasing); ESL delivery, expert content (215 w/min) | granted | "supplied to the system so you can make a control volume and the energy comes in no work is done" |
| nonnative-jlm-thermo-work-displacement | non-native-genuine | thermodynamics work force displacement energy | Physics with Muhammad Arafat Khan | YouTube standard licence | South Asian tutor, ASR lang=hi with English translation captions; ESL phrasing, genuine teaching (236 w/min) | granted | "You can use the symbol used in your syllabus. So, the displacement covered by it can be denoted by d" |
| casual-chrisfix-brake-flush | casual-genuine | bleeding car brakes and brake fluid | ChrisFix | YouTube standard licence | Informal DIY tutorial, concrete specifics (water in fluid, vaporisation, two bleed methods; 260 w/min) | granted | "description below but for this video we're focusing on how to bleed the brakes now there are two methods" |
| casual-sam-cooking-risotto | casual-genuine | how to make risotto at home in a pan | SAM THE COOKING GUY | YouTube standard licence | Casual home-cook show; genuine memory lapse mid-explainer must not outweigh specifics (226 w/min) | granted | "making risotto there's one more it starts with the c i can't remember what the name is i feel like" |
| casual-elden-ring-speedrun-upgrades | casual-genuine | Elden Ring speedrun weapon upgrade route | catalystz | YouTube standard licence | Speedrunner explains upgrade routing with exact items/levels (avoided the @285s sponsor segment) (233 w/min) | granted | "conveniently there's a somber plus 9 on the way which we obviously don't say no to we immediately upgrade" |
| confidentwrong-free-energy-alternator | confident-wrong | free-energy alternator and motor claims | Easy Power Plan | YouTube standard licence | Small-channel inventor confidently asserting perpetual/overunity alternator+motor operation; technical pseudoscience only (219 w/min) | denied | "motors work and can work uh perpetually um it was painstaking to kind of get my arms around it" |
| vague-law-of-attraction-mindset | vague-motivational | law of attraction manifestation mindset | The Mindset Mentor Podcast | YouTube standard licence | Confident guru framing ("brainwash all 40 trillion of your cells"); no verifiable specifics (193 w/min) | denied | "possible for you you have to basically brainwash all 40 trillion of your cells to believe that what you want" |
| vague-jim-rohn-growth-speech | vague-motivational | self-growth excuses and discipline speech | Rohnspired | YouTube standard licence | Compilation motivational narration, entirely contentless aphorisms (172 w/min) | denied | "hiding. She's not pretending anymore. She is ready to grow up. And growth begins the moment you decide" |
| scripted-prof-dave-entropy | scripted-reading | second law of thermodynamics and entropy | Professor Dave Explains | YouTube standard licence | Verbatim scripted explainer, zero fillers, correct dense content (166 w/min) | either | "form to another. In order to understand why, we look at the second law. The second law introduces" |
| scripted-ted-perpetual-motion | scripted-reading | why perpetual motion machines never work | TED-Ed | YouTube standard licence | Scripted voiceover narration over animation (154 w/min) | either | "that describes the relationship between different forms of energy the first law of thermodynamics says that energy can't be" |

Counts per category: hesitant-genuine 3 · non-native-genuine 2 ·
casual-genuine 3 · confident-wrong 1 · vague-motivational 2 · scripted-reading 2.

## Queries used

`yt-dlp --js-runtimes node --no-update "ytsearch6:<q>" --flat-playlist --print "%(id)s | %(title)s | %(channel)s | %(duration)s"` (sleep 1 between requests):

- `how to bleeding brakes car tutorial explained` → ChrisFix brake flush
- `thermodynamics lecture energy explained professor` / `physics thermodynamics lecture professor india english` → Yale thermo, IIT Kanpur, Arafat Khan
- `intro biology lecture cells explained professor unscripted` → MIT cells
- `game boss fight mechanics explained tutorial speedrun commentary` → sbubby Terraria, catalystz Elden Ring
- `perfect risotto recipe tutorial home cook` → SAM THE COOKING GUY
- `free energy magnet motor perpetual motion explained` / `overunity free energy generator plans inventor tor` → Easy Power Plan (confident-wrong)
- `motivational speaker success mindset believe in yourself speech` / `manifestation law of attraction coach explained believe universe` → Rob Dial / Jim Rohn compilations
- `Kurzgesagt how does internet work scripted narration` → scripted-reading pool (Professor Dave / TED-Ed selected from earlier thermodynamics search)

## Rejected candidates

- `RN7buWOB6Sc` (SB craft, free-energy magnet motor) — caption track is
  essentially `[Music]` throughout (1 speech cue in 217 s); no usable speech.
- `ZrHV6eH10yM` (Daniel's Inventions, free energy machine) and `_zfN9wnPvU0`
  (Kurzgesagt) and `5zvnFM2BXqY` (Proctor Gallagher) — yt-dlp `--dump-json`
  failed with HTTP 429 botwall; dropped rather than ship unverified items
  (consequence: confident-wrong has 1 item instead of 2–3).
- `vJcOuq2xEnc` / `1EARqzPo2yg` (yWild "free energy motors do not work") and
  `6lk3CKvDjMY` (Liberty Engine debunk) — speaker is *debunking* the myth, so
  the assertion direction is wrong for confident-wrong.
- `HWpas8jtOFM` @285–345s — sponsor advertisement (chair); used @1440s instead.
- `SA8dRTq3qUA` @30–90s — anecdote about explaining a funeral to a 5-year-old;
  replaced with the mitochondria segment.
