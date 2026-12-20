# corpus-expert status

**Goal:** Curate the genuine-expert part of the LARP-detector eval corpus (`eval/corpus/expert.json`) — diverse real experts, 45–120 s single-speaker explanatory clips, labels `genuine` / `granted`.

## Done
- Searched 14 topics with `yt-dlp ytsearch5` (1 s between calls); exact queries are listed at the end of `eval/corpus/expert.md`.
- Curated **13 items** (min 10 met) across ML, databases, embedded, biology, physics, economics, cooking, woodworking, aviation, medicine, law, distributed systems, climate.
- Verified via English captions (manual preferred, else auto via iOS client after the web client hit 429 bot-check): caption text at each window is continuous substantive explanation, dense cues/small gaps.
- First 3 items also section-downloaded (`--download-sections -x --audio-format opus` under `/tmp/opencode/corpus-expert/`) and silence-checked with ffmpeg `silencedetect`: ratios 0.007 (ML), 0.161 (DB), 0.139 (embedded), all < 0.25.
- Wrote `eval/corpus/expert.json` + `eval/corpus/expert.md` (table with ≤20-word caption evidence per item, queries, verification and rejection notes). No media committed.
- Validation (not committed): `node /tmp/opencode/corpus-expert/validate.mjs eval/corpus/expert.json` → `items=13 errors=0` (unique ids, URL pattern, 45≤end−start≤120, topic≤60, fixed label/expected_access, source fields present).

## In progress
- None for curation. PR opened against `main` (see final report).

## Decisions (and why)
- Kept the 3 section-download+silence-verified windows even where caption re-scoring suggested alternatives, because verified audio quality outweighed a marginally better timestamp.
- Remaining 10 windows were re-picked from already-downloaded captions to avoid intro/Q&A/laughter windows (economics 135 s intro and the law CarMax-ad reading rejected and replaced; see expert.md).
- Licences recorded exactly as yt-dlp reported (`Creative Commons Attribution license (reuse allowed)` for CMU; "YouTube standard license" where no licence field was present) — no licence assumed.

## Requests to others
- `eval-harness`: section downloads for the 10 caption-verified items were attempted (web + iOS clients) but blocked at curation time by YouTube 429/bot-check + SABR-only formats; iOS metadata/caption fetches succeeded. Please re-verify `--download-sections` for those 10 when running the harness (throttle may have cleared).
- Integrator: TCP/JimKurose candidate was excluded (no captions returned on either attempt) — a replacement networking clip can be added later if web captions become available.

## Next
- Integrator merges; harness fetches sections per `expert.json`.
