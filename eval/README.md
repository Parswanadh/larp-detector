# Eval harness — detector vs. curator-labelled real speech clips

Evaluates the larp-detector backend against real YouTube speech clips.
**Nothing is hardcoded**: no URLs, labels, topics, scores, thresholds or
expected outputs live in code. Everything comes from manifest files, CLI
flags or env vars, and every reported number is computed from live API
responses (the admin report per clip).

## Quota / cost warning

`run.mjs` drives the real backend, which calls paid OpenAI APIs
(transcription + judge). It prints a cost estimate first
(clips × avg seconds × $0.0045/min + ~1¢/clip) and **refuses to run without
`--yes`** when the estimate exceeds $1 or there are more than 30 items.
Topic clips are synthesised with OpenAI TTS and cached by topic-text hash,
so re-runs of the same topic do not re-pay for TTS.

## Manifest format (fixed)

A JSON array of items:

```json
{
  "id": "slug",
  "url": "https://www.youtube.com/watch?v=...",
  "start": 30, "end": 90,
  "topic": "short topic phrase <=60 chars",
  "label": "genuine | parody | edge",
  "expected_access": "granted | denied | either",
  "notes": "why this clip / why this label",
  "source": { "title": "...", "channel": "...", "license": "...", "duration_s": 350 }
}
```

Rules enforced by `lib/manifest.mjs`: `id` is a slug; URL host is
`youtube.com`/`youtu.be` only; `end > start` and `end - start <= 150`;
`topic` ≤ 60 chars; `label`/`expected_access` are the enums above;
ids are unique across all manifest files given on one command line.
See `eval/corpus/sample.json` for a tiny two-item example.
(`eval/corpus/{expert,parody,edge}.json` are written by the corpus agents.)

## Usage

### 1. Fetch clips

```bash
node eval/fetch.mjs --manifest eval/corpus/sample.json [--out data/eval] [--yt-dlp <path>] [--limit N] [--force]
```

Per item, downloads **only** the `[start,end]` audio section with yt-dlp
(`--js-runtimes node`, `--download-sections "*START-END"`, `-x --audio-format
opus -f bestaudio`, `--no-playlist`, `--no-update`, output template under
`<out>/audio/<id>.<ext>`) via `execFile` (never a shell string), then
normalises with ffmpeg to mono 16 kHz `audio/webm;codecs=opus`,
`<out>/audio/<id>.webm`, ≤150 s. yt-dlp metadata (title/channel/license/
duration via `--dump-json`) is recorded in `<out>/meta/<id>.json`.
Already-fetched clips are skipped (cache). Unavailable / private /
age-gated / geo-blocked / rate-limited items are marked
`status:"unavailable"` with a reason in their meta file and **never abort
the batch**; each download is retried once, with a polite 1 s delay
between items.

If the installed yt-dlp is broken, do **not** modify the system install;
use a venv instead:

```bash
python3 -m venv /tmp/opencode/ytvenv && /tmp/opencode/ytvenv/bin/pip install -U yt-dlp
node eval/fetch.mjs --manifest ... --yt-dlp /tmp/opencode/ytvenv/bin/yt-dlp
```

### 2. Run clips through the real API

```bash
node eval/run.mjs --base http://127.0.0.1:8787 \
  --admin-token-file /path/to/admin_token   # or --admin-token-env VAR
  --manifest eval/corpus/sample.json \
  [--concurrency 2] [--out data/eval/results] [--audio-dir ...] [--tts-dir ...]
  [--openai-key-file P] [--limit N] [--force] [--keep] [--yes]
```

For each fetched clip it plays the game exactly like the frontend:
`GET /api/scenarios/random` → `POST /api/sessions` → `POST .../topic`
with a short spoken clip of `item.topic` (OpenAI TTS, same approach as
`scripts/e2e.mjs`, cached in `<out-parent>/tts/` keyed by a hash of the
topic text; key read from `OPENAI_API_KEY_FILE`/`--openai-key-file` when
set — that file wins over `OPENAI_API_KEY` — else the env var) →
`POST .../submit` with the raw YouTube clip (`audio/webm;codecs=opus`) →
poll `GET .../result` (120 s per-item timeout, 429/5xx backoff) → with the
admin token `GET /api/reports/:id` captures `bluff_score`, `verdict`,
`confidence`, per-rule scores, `claim_checks`, `injection`, timings and
usage → `DELETE` the session unless `--keep`.

Outputs: one `<id>.json` per item plus `results.jsonl` in `--out`.
**Resumable**: already-`done` ids are skipped unless `--force`. All
failures are recorded per item, never thrown mid-batch.

Offline testing aid: `--tts-mode text` makes the topic clip's bytes be the
topic text itself (for `scripts/fake-backend.mjs`, which reads markers
from clip bytes). Never use it against the real backend.

### 3. Report

```bash
node eval/report.mjs --results data/eval/results \
  [--manifest eval/corpus/sample.json] [--out eval/REPORT.generated.md]
```

Computes purely from results (+ manifest labels/expectations): per-label
counts; access agreement vs `expected_access` (`either` excluded from
accuracy but listed); mean/median/min/max `bluff_score` per label;
genuine-vs-parody separation (difference of means + pairwise AUC);
confusion matrix; rule-by-rule mean score per label (which rules
discriminate); claim-check verdict distribution per label; injection
flags/false-positives (in detector-vs-label terms); judge-latency
percentiles (p50/p90/max); tokens and transcription cost per clip;
disagreement list; unavailable/failed items. Writes Markdown plus a
machine-readable `summary.json` next to it. The report refers to clips by
manifest id only and makes no statements about any real person's honesty.

## Tests (offline, no API key needed)

Root `npm test` does not glob `eval/` yet (see Requests in
`status/eval-harness.md`), so run:

```bash
node --test "eval/*.test.mjs"
```

Covers manifest validation, yt-dlp argument construction via an injected
fake `exec`, unavailable-video handling, fetch caching, report math on a
hand-made fixture (AUC/agreement/percentiles), the cost gate, resumability,
and an end-to-end `run.mjs` run against the in-process fake backend
(`scripts/fake-backend.mjs`) with pre-made tiny clips.

## Legal / ethical notes

- **Local research use only.** Clips are downloaded to the git-ignored
  `data/eval/` directory and must never be committed or redistributed.
- Respect YouTube's Terms of Service and creators' rights; prefer
  CC-licensed videos or official talks (talks, lectures, panels) when
  curating manifests, and keep clips as short as the evaluation needs.
- Labels are curator judgments about *clip style*, not facts about a
  person. A `parody` clip is a performance — parody is not real bluffing.
  Do not publish per-person accusations or "who is lying" claims based on
  this harness; report only detector-vs-label agreement rates, by clip id.
- Secrets (admin token, OpenAI key) are loaded from files/env by path
  only and are never printed, logged or committed. Tests and offline
  runs need no real key.

## Layout

| Path | What |
|---|---|
| `eval/fetch.mjs` | CLI: download+normalise sections |
| `eval/run.mjs` | CLI: drive the public API per clip |
| `eval/report.mjs` | CLI: results → Markdown + `summary.json` |
| `eval/lib/manifest.mjs` | manifest validation/loading |
| `eval/lib/fetch-clip.mjs` | yt-dlp/ffmpeg invocation (injectable exec) |
| `eval/lib/run-eval.mjs` | game-flow driver, TTS topic clips, cost gate use |
| `eval/lib/report-core.mjs` | summary computation + Markdown rendering |
| `eval/lib/stats.mjs`, `eval/lib/cost.mjs` | percentiles/AUC; cost estimate |
| `eval/corpus/sample.json` | tiny 2-item sample manifest (own tests/live proof) |
| `eval/*.test.mjs` | offline tests |

## No browser cookies, ever
Never pass `--cookies` or `--cookies-from-browser` to yt-dlp from this repo or from agents: that borrows the operator's logged-in YouTube/Google session, which nobody has authorised. If YouTube answers 429 / "confirm you're not a bot", wait and retry later, lower the rate, or use the isolated venv yt-dlp (`/tmp/opencode/ytvenv`) **without** cookies.
