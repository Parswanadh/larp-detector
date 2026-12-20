# crosscheck-beam status

## Goal
Independent second-opinion judge on the detector's real-clip eval: blind-score 27 transcripts, compare against detector results + manifests.

## Capability probe result
Cannot ingest video or audio directly (read tool reports model does not support image input; no audio input). Fallback ffmpeg keyframes produced 4 PNGs but they are not perceivable by this model either. Therefore I did NOT watch/hear expert-video.webm. For the judged clips I obtained transcripts via local whisper.cpp (ggml-base) on cached audio — text only, not perception.

## Done
- qa/crosscheck/beam/extract-blind.mjs (zero deps)
- qa/crosscheck/beam/compare.mjs (zero deps)
- qa/crosscheck/beam/verdicts.jsonl (27 clips, no transcripts)
- qa/crosscheck/beam/COMPARE.md, summary.json
- status/crosscheck-beam.md

## Numbers
- n clips judged: 27
- headline agreement (your vs detector access): 26/27 = 96.3%
- Pearson(your, detector bluff_score): 0.811
- AUC genuine-vs-parody: yours 1.000, detector 1.000
- your vs expected_access: 25/25 (100%); detector vs expected: 24/25 (96%)

## Disagreements
- voooza-fake-ceo-conference: parody, you=92 (denied) vs detector=40.9 (granted), expected denied. I think I'm right: self-contradictory CEO parody should be denied.

## Next
None (deadline passed); PR opened.