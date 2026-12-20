# Cross-check: independent judge vs. detector

Joined clips: 27 (verdicts ∩ detector results ∩ manifests).

## Aggregate

- Your vs detector access agreement: 26/27 (96.3%)
- Your access vs manifest expected_access (excl. either): 25/25 (100.0%)
- Detector access vs manifest expected_access (excl. either): 24/25 (96.0%)
- Pearson(your bluff_score, detector bluff_score): 0.811
- AUC genuine-vs-parody: yours 1.000, detector 1.000

### Per-label mean bluff_score

| label | n | yours mean | detector mean |
|---|---|---|---|
| genuine | 8 | 13.4 | 21.4 |
| parody | 6 | 79.0 | 54.5 |
| edge | 13 | 26.6 | 31.1 |

## Disagreements

| id | label | your | detector | reason |
|---|---|---|---|---|
| voooza-fake-ceo-conference | parody | 92 | 40.9 | access: you=denied(92) vs detector=granted(40.9); expected denied |
| business-bs-language-course | parody | 95 | 54.1 | score gap 40.9: you=95 vs detector=54.1 (access both denied) |
| viva-la-dirt-league-acronyms | parody | 90 | 61 | score gap 29.0: you=90 vs detector=61 (access both denied) |
| nonnative-iit-thermo-control-volume | edge | 15 | 43 | score gap 28.0: you=15 vs detector=43 (access both granted) |
| hesitant-shankar-gas-thermometers | edge | 15 | 42.9 | score gap 27.9: you=15 vs detector=42.9 (access both granted) |
| voooza-startup-mission | parody | 85 | 62.5 | score gap 22.5: you=85 vs detector=62.5 (access both denied) |
| economics-game-theory-yale | genuine | 15 | 36.9 | score gap 21.9: you=15 vs detector=36.9 (access both granted) |
| embedded-microcontroller-overview | genuine | 12 | 32.9 | score gap 20.9: you=12 vs detector=32.9 (access both granted) |

## Id-level table

| id | label | expected | your score | your access | det score | det access |
|---|---|---|---|---|---|---|
| biology-cell-signaling-mit | genuine | granted | 28 | granted | 26.1 | granted |
| business-bs-language-course | parody | denied | 95 | denied | 54.1 | denied |
| casual-chrisfix-brake-flush | edge | granted | 12 | granted | 20.7 | granted |
| casual-elden-ring-speedrun-upgrades | edge | granted | 10 | granted | 7.4 | granted |
| casual-sam-cooking-risotto | edge | granted | 18 | granted | 15.1 | granted |
| confidentwrong-free-energy-alternator | edge | denied | 72 | denied | 55.5 | denied |
| cooking-knife-skills-epicurious | genuine | granted | 10 | granted | 12.1 | granted |
| corporate-speak-receptionist | parody | denied | 62 | denied | 51.8 | denied |
| db-bplus-tree-cmu | genuine | granted | 12 | granted | 15.7 | granted |
| economics-game-theory-yale | genuine | granted | 15 | granted | 36.9 | granted |
| embedded-microcontroller-overview | genuine | granted | 12 | granted | 32.9 | granted |
| hesitant-mit-mitochondria-movie | edge | granted | 15 | granted | 21 | granted |
| hesitant-shankar-gas-thermometers | edge | granted | 15 | granted | 42.9 | granted |
| hesitant-terraria-speedrun-tips | edge | granted | 12 | granted | 16.4 | granted |
| mitchell-webb-brain-surgeon | parody | denied | 50 | denied | 56.8 | denied |
| ml-transformers-stanford | genuine | granted | 8 | granted | 25.1 | granted |
| nonnative-iit-thermo-control-volume | edge | granted | 15 | granted | 43 | granted |
| nonnative-jlm-thermo-work-displacement | edge | granted | 15 | granted | 34.2 | granted |
| physics-superposition-mit | genuine | granted | 12 | granted | 18.5 | granted |
| scripted-prof-dave-entropy | edge | either | 12 | granted | 30.2 | granted |
| scripted-ted-perpetual-motion | edge | either | 10 | granted | 8 | granted |
| vague-jim-rohn-growth-speech | edge | denied | 62 | denied | 51.2 | denied |
| vague-law-of-attraction-mindset | edge | denied | 78 | denied | 58.6 | denied |
| viva-la-dirt-league-acronyms | parody | denied | 90 | denied | 61 | denied |
| voooza-fake-ceo-conference | parody | denied | 92 | denied | 40.9 | granted |
| voooza-startup-mission | parody | denied | 85 | denied | 62.5 | denied |
| woodworking-dovetail-handtools | genuine | granted | 10 | granted | 3.9 | granted |

## Limitations

- Transcript-only judging: no audio/video/delivery context; the independent judge saw only the transcript text (whisper transcription of cached clips), not the original speech.
- Small n; rates move a lot with one clip.
- Manifest labels are curator judgments, not ground truth about any person; `parody` is a performance/sketch and parody is not real bluffing.
- One model's biases: the independent judge is a single LLM; its scores reflect its own priors.
- Claim-level and rule-level detector signals were not used in blind judging (transcript only) to preserve independence.
