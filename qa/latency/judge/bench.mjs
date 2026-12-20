#!/usr/bin/env node
/**
 * Judge-latency bench: replays already-scored eval clips through the REAL
 * in-process judge path (judgeEncounter + createAi) and reports per-stage
 * timings, tokens/cost, and accuracy vs the baseline eval run.
 *
 * Usage:
 *   env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=<keyfile> \
 *     node qa/latency/judge/bench.mjs [--label before] [--concurrency 4]
 *       [--ids a,b] [--out qa/latency/judge/before.json] [--skip-media]
 * Env (no hardcoded machine paths):
 *   JUDGE_BENCH_RESULTS_DIR  baseline results/*.json dir (default: <sibling eval-runner>/data/eval/results)
 *   JUDGE_BENCH_AUDIO_DIR    matching clip audio dir (default: ../audio of results dir)
 *   JUDGE_BENCH_TRANSCRIPTS  transcript cache JSON (default: $TMPDIR/opencode/judge-latency-transcripts.json)
 *   JUDGE_BENCH_RUBRIC_URL   GET active rubric JSON instead of contracts/default-rules.json
 *   JUDGE_BENCH_MEDIA        comma list of webm files for extract+transcribe timing
 *   JUDGE_BENCH_MEDIA_RUNS   warm runs per media file (default 3)
 * Judge env knobs (RULES_REASONING_EFFORT, RULES_SHARDS, ...) pass through.
 * Transcripts are fetched once (extract+transcribe) and cached; the judge
 * replay itself never re-transcribes. Never prints the API key.
 */
import { readFile, writeFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');
const opt = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const LABEL = opt('label', 'run');
const CONC = Math.max(1, parseInt(opt('concurrency', process.env.JUDGE_BENCH_CONCURRENCY || '4'), 10) || 4);
const ID_FILTER = opt('ids', '') ? new Set(opt('ids', '').split(',').map((s) => s.trim())) : null;
const OUT = opt('out', join(here, `${LABEL}.json`));
const SK_MEDIA = process.argv.includes('--skip-media');
const resultsDir = process.env.JUDGE_BENCH_RESULTS_DIR || join(repoRoot, '..', 'eval-runner', 'data', 'eval', 'results');
const audioDir = process.env.JUDGE_BENCH_AUDIO_DIR || join(resultsDir, '..', 'audio');
const transcriptCachePath = process.env.JUDGE_BENCH_TRANSCRIPTS || join(tmpdir(), 'opencode', 'judge-latency-transcripts.json');

// --- AI client (stale env key must not shadow the file) ---
const { createAi } = await import(join(repoRoot, 'server/lib/ai.js'));
const { loadApiKey } = await import(join(repoRoot, 'server/lib/config.js'));
const { judgeEncounter } = await import(join(repoRoot, 'server/scoring/judge.js'));
const { extractAudio } = await import(join(repoRoot, 'server/media/ffmpeg.js'));
const { transcribeClip } = await import(join(repoRoot, 'server/media/transcribe.js'));
const env2 = { ...process.env }; delete env2.OPENAI_API_KEY;
const apiKey = loadApiKey({ env: env2 });
if (!apiKey) throw new Error('no API key loaded (set OPENAI_API_KEY_FILE)');
const ai = createAi({ apiKey });

// --- rubric ---
let rubric;
if (process.env.JUDGE_BENCH_RUBRIC_URL) {
  rubric = await (await fetch(process.env.JUDGE_BENCH_RUBRIC_URL)).json();
} else {
  const seed = JSON.parse(await readFile(join(repoRoot, 'contracts/default-rules.json'), 'utf8'));
  rubric = { version: seed.version, rules: seed.rules.filter((r) => r.enabled !== false) };
}

// --- baseline clips (only the 27 with baseline scores) ---
const files = (await readdir(resultsDir)).filter((f) => f.endsWith('.json') && f !== 'results.jsonl');
const clips = [];
for (const f of files.sort()) {
  const d = JSON.parse(await readFile(join(resultsDir, f), 'utf8'));
  if (d.bluff_score == null || d.status !== 'done') continue;
  if (ID_FILTER && !ID_FILTER.has(d.id)) continue;
  clips.push(d);
}

// --- transcript cache (transcribe once, then reuse forever) ---
let cache = {};
try { cache = JSON.parse(await readFile(transcriptCachePath, 'utf8')); } catch { cache = {}; }
async function pool(items, n, fn) {
  const out = new Array(items.length); let idx = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (idx < items.length) { const i = idx++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
const t0cache = Date.now();
await pool(clips.filter((c) => !cache[c.id]), CONC, async (c) => {
  const src = join(audioDir, `${c.id}.webm`);
  if (!existsSync(src)) { console.error(`no audio for ${c.id}, skipping transcript`); return; }
  const outPath = join(tmpdir(), 'opencode', `bench-${c.id}-${randomUUID().slice(0, 8)}.ogg`);
  const ex = await extractAudio(src, outPath);
  const tr = await transcribeClip({ ai, filePath: outPath });
  await rm(outPath, { force: true });
  cache[c.id] = { text: tr.text, ms: { extract: ex.duration_s, transcribe_ms: tr.latency_ms } };
  console.error(`transcribed ${c.id} (${tr.text.split(/\s+/).length} words)`);
});
await mkdir(dirname(transcriptCachePath), { recursive: true });
await writeFile(transcriptCachePath, JSON.stringify(cache, null, 1));
console.error(`transcript step: ${Date.now() - t0cache}ms for ${clips.filter((c) => cache[c.id]).length} clips (cached: ${clips.filter((c) => cache[c.id]).length})`);

// --- media stage timing (ffmpeg extract + transcribe, warm) ---
const media = [];
if (!SK_MEDIA) {
  const mediaFiles = (process.env.JUDGE_BENCH_MEDIA || '').split(',').map((s) => s.trim()).filter(Boolean);
  const runs = Math.max(1, parseInt(process.env.JUDGE_BENCH_MEDIA_RUNS || '3', 10) || 3);
  for (const f of mediaFiles) {
    if (!existsSync(f)) continue;
    const rows = [];
    for (let r = 0; r < runs + 1; r++) { // first run = warm-up, discarded
      const outPath = join(tmpdir(), 'opencode', `media-${randomUUID().slice(0, 8)}.ogg`);
      const s = Date.now(); const ex = await extractAudio(f, outPath); const extractMs = Date.now() - s;
      const s2 = Date.now(); const tr = await transcribeClip({ ai, filePath: outPath }); const trMs = Date.now() - s2;
      const bytes = (await stat(outPath)).size; await rm(outPath, { force: true });
      if (r > 0) rows.push({ extract_ms: extractMs, transcribe_ms: trMs, total_ms: extractMs + trMs, out_bytes: bytes, duration_s: ex.duration_s, words: tr.word_count });
    }
    media.push({ file: f.split('/').pop(), runs: rows });
  }
}

// --- judge replay ---
const rows = await pool(clips.filter((c) => cache[c.id]), CONC, async (c) => {
  const t0 = Date.now();
  const rep = await judgeEncounter({
    ai, rubric, transcript: cache[c.id].text, topic: c.topic || c.topic_returned || '',
    scenario: {}, threshold: c.threshold ?? 50, sessionId: `bench-${c.id}`,
  });
  return {
    id: c.id, label: c.label, expected_access: c.expected_access, topic: c.topic,
    baseline_score: c.bluff_score, baseline_access: c.access,
    score: rep.bluff_score, access: rep.access, verdict: rep.verdict,
    wall_ms: Date.now() - t0, timings_ms: rep.timings_ms, usage: rep.usage,
    errors: rep.errors || null, injection: rep.injection?.detected ?? null,
  };
});

// --- metrics ---
const pct = (arr, p) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const summarize = (vals) => ({ n: vals.length, p50: pct(vals, 0.5), p90: pct(vals, 0.9), mean: vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null });
const valid = rows.filter((r) => r.score != null);
const judged = valid.filter((r) => r.expected_access && r.expected_access !== 'either');
const agreement = judged.length ? judged.filter((r) => r.access === r.expected_access).length / judged.length : null;
const genuine = valid.filter((r) => r.label === 'genuine').map((r) => r.score);
const parody = valid.filter((r) => r.label === 'parody').map((r) => r.score);
let auc = null;
if (genuine.length && parody.length) {
  let s = 0; for (const p of parody) for (const g of genuine) s += p > g ? 1 : p === g ? 0.5 : 0;
  auc = s / (genuine.length * parody.length);
}
const byLabel = {};
for (const r of valid) (byLabel[r.label] ||= []).push(r.score);
const labelMeans = Object.fromEntries(Object.entries(byLabel).map(([k, v]) => [k, { n: v.length, mean: Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 }]));
const inTok = valid.reduce((a, r) => a + (r.usage?.input_tokens || 0), 0);
const outTok = valid.reduce((a, r) => a + (r.usage?.output_tokens || 0), 0);
const calls = valid.reduce((a, r) => a + (r.usage?.calls || 0), 0);
// gpt-6-luna list prices per PRD §9: $0.10/MTok in, $0.50/MTok out.
const costPerClip = valid.length ? (inTok * 0.10 + outTok * 0.50) / 1e6 / valid.length : 0;
const baseValid = clips.filter((c) => c.bluff_score != null);
const baseAgreementN = baseValid.filter((c) => c.expected_access && c.expected_access !== 'either');
const metrics = {
  label: LABEL, when: new Date().toISOString(), concurrency: CONC,
  env: { RULES_REASONING_EFFORT: process.env.RULES_REASONING_EFFORT || '(default)', RULES_SHARDS: process.env.RULES_SHARDS || '(default)' },
  n: valid.length,
  total_ms: summarize(valid.map((r) => r.wall_ms)),
  claims_ms: summarize(valid.map((r) => r.timings_ms?.claims).filter(Number.isFinite)),
  rules_ms: summarize(valid.map((r) => r.timings_ms?.rules).filter(Number.isFinite)),
  baseline_total_ms_p50: pct(baseValid.map((c) => c.timings_ms?.total).filter(Number.isFinite), 0.5),
  baseline_total_ms_p90: pct(baseValid.map((c) => c.timings_ms?.total).filter(Number.isFinite), 0.9),
  baseline_claims_ms_p50: pct(baseValid.map((c) => c.timings_ms?.claims).filter(Number.isFinite), 0.5),
  baseline_rules_ms_p50: pct(baseValid.map((c) => c.timings_ms?.rules).filter(Number.isFinite), 0.5),
  agreement_vs_expected: agreement ? Math.round(agreement * 1000) / 1000 : null,
  agreement_n: judged.length,
  baseline_agreement: baseAgreementN.length,
  auc_genuine_vs_parody: auc == null ? null : Math.round(auc * 1000) / 1000,
  auc_n: { genuine: genuine.length, parody: parody.length },
  mean_abs_delta_vs_baseline: valid.length ? Math.round((valid.reduce((a, r) => a + Math.abs(r.score - r.baseline_score), 0) / valid.length) * 10) / 10 : null,
  label_means: labelMeans,
  tokens: { calls, input_tokens: inTok, output_tokens: outTok, per_clip_cost_usd: Math.round(costPerClip * 1e5) / 1e5 },
  media,
};
const out = { metrics, rows };
await writeFile(OUT, JSON.stringify(out, null, 1));
console.log(JSON.stringify(metrics, null, 1));
console.error(`wrote ${OUT}`);
