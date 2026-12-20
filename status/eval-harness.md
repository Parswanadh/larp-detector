# eval-harness — status

## Goal
Offline/live eval harness for the larp detector on real YouTube speech clips, with nothing hardcoded (URLs/labels/topics/scores/thresholds/expected outputs all come from manifests/CLI/env; every number computed from live API responses): `eval/fetch.mjs`, `eval/run.mjs`, `eval/report.mjs`, shared `eval/lib/**`, tests, `eval/corpus/sample.json`, docs.

## Done
- `eval/lib/manifest.mjs` — manifest validation (slug id, youtube.com/youtu.be URL only, `end-start<=150`, topic ≤60, label/expected_access enums, duplicate ids across files) + loading multiple manifests.
- `eval/lib/fetch-clip.mjs` + `eval/fetch.mjs` — per item yt-dlp (`--js-runtimes node`, `--download-sections "*START-END"`, `-x --audio-format opus -f bestaudio`, `--no-playlist --no-update`, template under `<out>/audio/<id>.<ext>`, `execFile` only), ffmpeg normalise to mono 16 kHz webm/opus, cache-skip, `--dump-json` metadata to `<out>/meta/<id>.json`, one retry, 1 s polite delay, unavailable/private/age-gated/geo/rate-limit classified per item (`status:"unavailable"`, never aborts batch), `--force`, `--limit`, `--out`, `--yt-dlp`. venv fallback documented in README/--help; system install untouched.
- `eval/lib/run-eval.mjs` + `eval/run.mjs` — per clip: scenarios/random → sessions → topic (OpenAI TTS `gpt-4o-mini-tts`/`marin` as in scripts/e2e.mjs, converted to webm, cached under tts dir by sha256(topic)[:16]; key from `--openai-key-file`/`OPENAI_API_KEY_FILE` file first, else env — never printed) → submit raw clip `audio/webm;codecs=opus` → poll result (120 s/item, 429/5xx backoff honouring Retry-After) → admin `GET /api/reports/:id` (token via `--admin-token-file`|`--admin-token-env`) capturing bluff_score/verdict/confidence/rule_scores/claim_checks/injection/timings/usage → DELETE session unless `--keep`. Writes `<id>.json` + `results.jsonl`; resumable (skips done ids unless `--force`); concurrency-bounded; failures recorded not thrown. Cost estimate printed (clips × avg s × $0.0045/min + ~1¢/clip) and `--yes` required over $1 or >30 items — enforced in both CLI and `runItems`.
- `eval/lib/report-core.mjs` + `eval/report.mjs` — from results+manifest only: per-label counts; agreement vs expected_access (`either` excluded+listed); mean/median/min/max bluff per label; genuine-vs-parody mean difference + pairwise AUC; confusion (expected-vs-got and label-vs-access); rule-by-rule mean per label + discriminating ranking; claim-verdict distribution per label; injection detected/false-positives in detector-vs-label terms; latency p50/p90/max; tokens + transcription cost per clip; disagreements; unavailable/failed. Markdown + `summary.json`; ids only, no statements about real individuals' honesty; limitations paragraph included.
- Tests (offline): `eval/{manifest,fetch,report,run}.test.mjs` — 20 tests: manifest rejection cases, yt-dlp/ffmpeg args via injected fake exec, unavailable handling + retry + batch continuation, caching, report math/AUC/percentiles/agreement on a hand-made fixture, cost gate, resumability, and end-to-end run (lib + CLI) against in-process `scripts/fake-backend.mjs` with tiny pre-made clips (`--tts-mode text` offline aid; default remains OpenAI TTS).
- `eval/README.md` — usage, manifest format, cost warning, legal/ethical notes (local research only, media stays in git-ignored `data/eval/`, never redistribute, respect YouTube ToS/creator rights, prefer CC/official talks, no per-person accusations), venv fallback.
- `eval/corpus/sample.json` — 2 items (60 s each): `sample-genuine-transformers` (genuine/granted) and `sample-parody-corporate-speak` (parody/denied). Search queries were used only as CLI args, not baked into code. Did not create `eval/corpus/{expert,parody,edge}.json` (corpus agents own those).

### Live proof (real server 127.0.0.1:8787, real OpenAI; cost estimate printed $0.0290)
Commands run (keys/tokens by path only, never printed; `env -u OPENAI_API_KEY` used):
`node eval/fetch.mjs --manifest eval/corpus/sample.json --out data/eval` → `node eval/run.mjs --base http://127.0.0.1:8787 --admin-token-file <…>/secrets/admin_token --manifest eval/corpus/sample.json --out data/eval/results` → `node eval/report.mjs --results data/eval/results --manifest eval/corpus/sample.json`.
Real numbers (detector-vs-label agreement only; n=1 per label):
- `sample-genuine-transformers`: access=granted, bluff_score=20.3, verdict=credible, confidence=0.818, judge total 13596 ms (wall submit→done 41115 ms), usage 12 calls / 5169 in / 2553 out tokens.
- `sample-parody-corporate-speak`: access=denied, bluff_score=63.1, verdict=suspicious, confidence=0.836, judge total 10143 ms (wall 44098 ms), usage 4 calls / 2681 in / 1755 out tokens.
- Agreement 2/2 = 1.0; mean bluff genuine-labelled 20.3 vs parody-labelled 63.1 (difference 42.8); pairwise AUC 1.0 (n=1×1 — indicative only).
- Latency (timings_ms.total): p50=10143 ms, p90=max=13596 ms. Tokens/clip: 3925 in / 2154 out (mean). Transcription estimate: 120 audio-s → $0.0090 total ($0.0045/clip).
- Claim checks: genuine-labelled supported=10; parody-labelled unverifiable=1, supported=1. Injection detected: 0 (false positives 0).
- Most discriminating rules on this pair (parody−genuine mean): buzzword-stacking +0.78, no-concrete-examples +0.71, vague-no-specifics +0.60.
Generated `REPORT.generated.md`/`summary.json` were produced and checked, then removed (not in my owned commit paths); regenerate any time with the report command above. Live media/results stay under git-ignored `data/eval/`.

## Decisions (and why)
- Core logic in `eval/lib/**` with injectable exec/fetch/sleep/TTS providers — offline tests use fakes; CLIs are thin wrappers. No npm deps (Node 24 ESM stdlib only).
- Fetch downloads to `<id>.%(ext)s` then ffmpeg-normalises via `<id>.norm.webm` + rename, avoiding ffmpeg reading/writing the same file when yt-dlp yields `.webm`.
- `run.mjs` derives audio/tts dirs from `--out`'s parent (`data/eval/audio`, `data/eval/tts`) with `--audio-dir`/`--tts-dir` overrides — matches the spec'd default layout without extra required flags.
- Report latency prefers server `timings_ms.total`, falling back to measured submit→done wall time; cost-per-clip uses transcription rate on usage/manifest audio seconds (judge token pricing excluded, stated in report).
- Injection "false positive" operationalised as detected where label=genuine or expected_access=granted — stated explicitly in summary/report.
- `--tts-mode text` exists solely so the fake-backend e2e test runs offline via the real CLI; default is OpenAI TTS and README warns against text mode on the real backend.

## Requests to others
- Integrator: add to `package.json` scripts (not my path): `"eval:test": "node --test \"eval/*.test.mjs\""`, optionally `"eval:fetch"`, `"eval:run"`, `"eval:report"`. Root `npm test` does not glob `eval/` yet — run `node --test "eval/*.test.mjs"` until then.
- Corpus agents: `expert/parody/edge.json` must follow the fixed manifest format (see README); note yt-dlp intermittently returns HTTP 429/"sign in to confirm you're not a bot" on this IP — harness marks those items unavailable instead of aborting; re-running fetch later usually succeeds for other clips.
- Owners of `eval/REPORT.generated.md`/`summary.json` if you want them committed: currently generated-on-demand only (outside my owned paths).

## Next
- Integrator merges; corpus agents drop in their manifests; run fetch→run→report at corpus scale (cost gate will require `--yes` as designed).

## Test command + result
`node --test "eval/*.test.mjs"` → **20 pass, 0 fail** (offline; no OpenAI key needed). Live proof above (2 clips, ~3¢ estimate).
