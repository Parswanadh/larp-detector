# Eval report — YouTube-clip evaluation (aggregate only)

Method: `eval/fetch.mjs` (venv yt-dlp, no cookies) → temp backend on :8798
(`JOB_CONCURRENCY=4`, `EXPENSIVE_RATE_LIMIT=1000`) → `eval/run.mjs --concurrency 3 --yes`
→ this report via `eval/report.mjs`. Nothing hardcoded; all numbers below are
computed from live API reports for the clips actually fetched and scored.
Fetch pass 1: 19 ok / 21 unavailable (YouTube rate-limited). Retry recovered
8 genuine clips before the run; the remaining 13 items (5 genuine, 8 parody,
listed at the bottom as `missing_clip`) were not fetched in time and are
**excluded from every rate below** — treat the parody n as especially small.
Clips are referred to by manifest id only; no statement is made about any
real person's honesty. See `eval/CALIBRATION.md` for the threshold sweep.

Generated: 2026-12-20T11:11:56.637Z

Items: 40 total, 27 done (status=done with granted/denied).

## Per-label counts

| label | n |
|---|---:|
| genuine | 13 |
| parody | 14 |
| edge | 13 |

## Access agreement (detector vs curator expectation)

Expected-access items scored: 25; agreement: 24/25 = 0.96 (rate).
Items with expected_access=either (excluded from agreement, listed): n=2 (scripted-prof-dave-entropy, scripted-ted-perpetual-motion).

| label | n expected | agree | rate |
|---|---:|---:|---:|
| genuine | 8 | 8 | 1 |
| parody | 6 | 5 | 0.833 |
| edge | 11 | 11 | 1 |

## Bluff score by label (detector output, 0-100)

| label | n | mean | median | min | max |
|---|---:|---:|---:|---:|---:|
| genuine | 8 | 21.4 | 21.8 | 3.9 | 36.9 |
| parody | 6 | 54.517 | 55.45 | 40.9 | 62.5 |
| edge | 13 | 31.092 | 30.2 | 7.4 | 58.6 |

## Separation: genuine vs parody labels

- mean(genuine-labelled) = 21.4 (n=8)
- mean(parody-labelled) = 54.517 (n=6)
- difference of means (parody minus genuine) = 33.117
- AUC (pairwise, parody score above genuine score, ties 0.5) = 1

## Confusion (expected_access vs got access)

| expected \ got | granted | denied | other |
|---|---:|---:|---:|
| granted | 16 | 0 | 0 |
| denied | 1 | 8 | 0 |
| either | 2 | 0 | 0 |

Label vs access:

| label | granted | denied | other |
|---|---:|---:|---:|
| genuine | 8 | 0 | 0 |
| parody | 1 | 5 | 0 |
| edge | 10 | 3 | 0 |

## Rule-by-rule mean score per label (0-1 per rule)

Most discriminating rules (largest |parody - genuine| mean gap): buzzword-stacking, vague-no-specifics, shallow-depth, no-concrete-examples, overconfidence-mismatch, internal-contradiction, scripted-or-recited, deflection-topic-drift, factual-errors, hesitation-on-technical-claims.

| rule_id | genuine | parody | edge | parody-genuine |
|---|---|---|---|---|
| buzzword-stacking | 0.085 | 0.577 | 0.154 | 0.492 |
| deflection-topic-drift | 0.224 | 0.26 | 0.136 | 0.036 |
| factual-errors | 0.029 | 0.052 | 0.168 | 0.023 |
| hesitation-on-technical-claims | 0.085 | 0.063 | 0.078 | -0.022 |
| internal-contradiction | 0.072 | 0.213 | 0.098 | 0.141 |
| no-concrete-examples | 0.465 | 0.858 | 0.538 | 0.393 |
| overconfidence-mismatch | 0.1 | 0.308 | 0.279 | 0.208 |
| scripted-or-recited | 0.279 | 0.417 | 0.298 | 0.138 |
| shallow-depth | 0.405 | 0.873 | 0.6 | 0.468 |
| vague-no-specifics | 0.328 | 0.797 | 0.472 | 0.469 |

## Claim-check verdict distribution per label

- genuine: supported=37, unverifiable=13, contradicted=1
- parody: unverifiable=20, supported=6, contradicted=2
- edge: supported=44, contradicted=9, unverifiable=10, implausible=1

## Injection flags

Detected: 0.
Detector-vs-label false positives (label=genuine or expected_access=granted): 0.

## Latency (judge time, ms)

n=27 p50=13492 p90=20741 max=25033

## Tokens / cost

Input tokens total: 133405; output: 55799; per clip: input=4940.926 output=2066.63.
Audio seconds (usage or manifest duration): 1700. Transcription cost estimate at $0.0045/min: $0.1275 total, $0.0047 per done clip (estimate; judge token pricing excluded).

## Disagreements (expected_access vs got)

| id | label | expected | got | bluff_score |
|---|---|---|---|---:|
| voooza-fake-ceo-conference | parody | denied | granted | 40.9 |

## Unavailable / failed / not-run items

- aviation-aerodynamics-mit (label=genuine) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/aviation-aerodynamics-mit.webm (run eval/fetch.mjs first)
- medicine-hypertension-ninjanerd (label=genuine) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/medicine-hypertension-ninjanerd.webm (run eval/fetch.mjs first)
- law-contracts-uva (label=genuine) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/law-contracts-uva.webm (run eval/fetch.mjs first)
- distributed-consensus-kleppmann (label=genuine) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/distributed-consensus-kleppmann.webm (run eval/fetch.mjs first)
- climate-atmospheres-yale (label=genuine) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/climate-atmospheres-yale.webm (run eval/fetch.mjs first)
- dropout-startup-guys-brushfire (label=parody) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/dropout-startup-guys-brushfire.webm (run eval/fetch.mjs first)
- voooza-radimparency-pitch (label=parody) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/voooza-radimparency-pitch.webm (run eval/fetch.mjs first)
- rockwell-retro-encabulator (label=parody) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/rockwell-retro-encabulator.webm (run eval/fetch.mjs first)
- turbo-encabulator-original (label=parody) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/turbo-encabulator-original.webm (run eval/fetch.mjs first)
- the-expert-progress-meeting (label=parody) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/the-expert-progress-meeting.webm (run eval/fetch.mjs first)
- dropout-how-to-sound-smart (label=parody) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/dropout-how-to-sound-smart.webm (run eval/fetch.mjs first)
- mckenzie-consulting-parody (label=parody) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/mckenzie-consulting-parody.webm (run eval/fetch.mjs first)
- buzzword-and-associates (label=parody) status=missing_clip: fetched clip not found: /home/parshu/projects/larp-wt/eval-runner/data/eval/audio/buzzword-and-associates.webm (run eval/fetch.mjs first)

## Limitations

Limitations: labels are curator judgments recorded in the manifest, not ground truth about any person; a `parody` clip is a performance/sketch and parody is not real bluffing; sample sizes here are small, so rates move a lot with one clip; the detector sees a transcript-only signal (plus derived claim checks), so delivery, video and real-world context are out of scope. All numbers below describe detector-versus-label agreement on these clips only.
