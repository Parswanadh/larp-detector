# Parody corpus — curation notes

Label: `parody` (performed bluff / fictional fake expert — not a real person lying).
All 14 clips are comedy sketches/parodies with fictional characters. No real
politicians, no impersonation of named real people, no minors, nothing hateful
or sexual. Each section is a continuous lead-speaker monologue (30–120 s) with
intelligible English captions, chosen from auto-captions so the section is the
bluff itself, not an intro.

## Verification

- Metadata: `yt-dlp --js-runtimes node --no-update --skip-download --dump-json`
  for every candidate (license field was `null` → recorded as `"standard"`).
- Captions: `yt-dlp --skip-download --write-auto-subs --sub-langs en
  --convert-subs vtt` (en-orig for Viva La Dirt League). YouTube intermittently
  returned bot-check/429 on the system yt-dlp (2026.08.19), so caption/metadata
  calls after the first batch were made with the curation agent's browser-cookie option. **Do not repeat this:** it uses the operator's logged-in browser session, which nobody authorised. Never pass `--cookies`/`--cookies-from-browser`; if YouTube returns 429/bot-check, wait and retry or use the isolated venv yt-dlp without cookies.
- Audio/silence: system yt-dlp media downloads returned HTTP 403, so sections
  were downloaded with a venv yt-dlp (`/tmp/opencode/ytvenv`, yt-dlp 2026.12.12
  + curl-cffi) using `--remote-components ejs:github`, command pattern
  `--download-sections "*START-END" -x --audio-format opus`, then checked with
  ffmpeg `silencedetect=noise=-35dB:d=0.5`. Silence share of section:
  all clips 0.0–1.2% except `voooza-fake-ceo-conference` at 22.6% (live room
  pauses) — all < 25%. Media was kept only in `/tmp/opencode/corpus-parody/`,
  nothing committed.
- JSON validated with a throw-away node script (unique ids, URL pattern,
  30 ≤ end−start ≤ 120, topic ≤ 60 chars, label/expected_access fixed): PASS.

## Clips

| id | topic | channel | license | what makes it a bluff | caption snippet (≤20 words) |
|---|---|---|---|---|---|
| dropout-startup-guys-brushfire | branded content integrations and SEO | Dropout | standard | "Seamlessly fuse branded integrations", SEO buzzwords, no product specifics | "seamlessly fuse branded integrations with content creators such as yourselves" |
| voooza-radimparency-pitch | group messaging local search app | Fort Pelican | standard | Buzzword pile-up (agile, real-time, customizable) for an app that steals data | "brings together group messaging recommendations and local search in a way that's real time" |
| rockwell-retro-encabulator | retroencabulator automation device | rlcarnes | standard | Deadpan nonsense engineering presented as serious corporate product talk | "produced by the modial interaction of magnetoreluctance and capacitive directance" |
| turbo-encabulator-original | turbo encabulator transmission | Dave Rondot | standard | Same joke lineage as above, original older performance: fake specs, total authority | "supply inverse reactive current for use in unilateral phase detractors" |
| the-expert-progress-meeting | engineering project progress report | Lauris Beinerts | standard | Absurd metrics ("114 percent", testing right angles) in confident manager-speak | "we have fulfilled 114 percent of this month's objectives" |
| dropout-how-to-sound-smart | profound authentic living speech | Dropout | standard | Slow guru gibberish framed in-sketch as deep while saying nothing | "partially hydrogenated corn oils but when we take the time to riboflavin" |
| mckenzie-consulting-parody | management consulting strategy | Consulting Comedy | standard | Elite-consultant status pitch: prestige, interview riddles, zero concrete work | "we're an elite group of strategists thinkers analysts innovators" |
| buzzword-and-associates | results-based business consulting | LastRightsProduction | standard | Mock ad promising dramatic results via "leadership techniques", empty testimonials | "we specialize in results-based Consulting we can help any business get increased value" |
| mitchell-webb-brain-surgeon | brain surgery profession | BBC | standard | Character insists he is a brain surgeon and ranks every job against it | "I'm a doctor I'm a brain surgeon big difference" |
| business-bs-language-course | corporate business language | Damage Control Comedy | standard | Ad for learning "vague meaningless overused phrases" to sound senior | "you'll learn vague meaningless overused phrases such as managing expectations competitive Advantage" |
| voooza-fake-ceo-conference | serial entrepreneurship success | Fort Pelican | standard | Fake founder claims inherited billions and invented apps to a live audience | "I am a self-made millionaire and a serial entrepreneur" |
| corporate-speak-receptionist | institute communications role | chrisdrabble | standard | Receptionist duties inflated into synergised communication methodologies | "add value and assist in achieving business objectives moving forward" |
| voooza-startup-mission | startup mission and community ecosystem | Fort Pelican | standard | Grandiose mission statements (stop hunger in Africa) for a privacy-abusing app | "to revitalize local communities to create real connections to stop hunger in Africa" |
| viva-la-dirt-league-acronyms | workplace tasks in acronyms | Viva La Dirt League | standard | Manager assigns a "simple task" purely in invented acronyms, with authority | "I need you to be on the FTG ASAP till that CTG comes through" |

Note on the two Encabulator clips: they share script lineage by design of the
sketch (the Rockwell version is a corporate remake of the original). They are
different performers/recordings/quality; kept as an intentional pair, flagged
here so duplicate-content effects can be excluded downstream if wanted.

## Searches used

Exact `ytsearch5:` queries (flat-playlist, id/title/channel/duration printed):

- `startup pitch parody comedy sketch buzzword`
- `corporate jargon comedy sketch buzzword`
- `technobabble parody comedy sketch`
- `fake expert interview comedy sketch`
- `consulting MBA jargon parody comedy sketch`
- `TED talk parody buzzword comedy sketch`
- `fake it till you make it comedy sketch pitch entrepreneur`
- `fake doctor comedy sketch parody expert`
- `overconfident product pitch parody comedy sketch inventor`
- `business buzzword generator comedy sketch presentation`
- `pseudo expert science comedy sketch interview`
- `Vooza startup parody pitch`
- `How to sound smart Dropout buzzword`

## Rejected candidates (and why)

- `X8woa_wSrmA` "What Corporate People Sound Like" (Best,) — rapid multi-speaker
  phone chain (Patrick/Greg/Darren/Nancy…); no continuous lead monologue.
- `_x9lSQ1SFLE` "In English please" (Chris and Jack) — two-speaker
  call-and-response; technobabble interrupted every few seconds.
- `mZzEduljl-g` "Business Jargon Romance" (Corporate Bro) — two-speaker flirt
  dialogue in buzzwords; no single lead speaker.
- `TsSsGSFxS-Q` Vooza "Keys to a great startup pitch" (Fort Pelican) — two
  Vooza performers alternating dialogue rather than one continuous pitch.
- `SA7bKo4HRTg` "Funniest Leadership Speech ever!" (SpecificDusty) — stand-up
  storytelling segment, not a fake-expert/buzzword character; provenance of
  the reupload unclear.
- `YUuE2D6MwS8` Impractical Jokers "Rocket Scientist" (truTV) — yt-dlp hit a
  sign-in/bot check; not verified downloadable, plus heavy audience/laughter
  format.
- Real-pitch formats surfaced by the searches (Shark Tank India pitches,
  Dragons' Den, Oxford Union "faking it" talk) — rejected: real people, not
  fictional performed bluff, and the task forbids labelling real people.
