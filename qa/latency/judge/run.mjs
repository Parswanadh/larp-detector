#!/usr/bin/env node
/**
 * One-command judge-latency bench for rerunning after the OpenAI spend
 * limit is raised. Thin wrapper around bench.mjs: fills in the eval-runner
 * results/audio dirs and the shared transcript cache when they exist, sets
 * nothing else, and forwards all args (e.g. --label js-after, --ids a,b).
 *
 * Usage:
 *   env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/path/to/key \
 *     node qa/latency/judge/run.mjs --label js-after
 *   node qa/latency/judge/run.mjs --dry-run   # print the bench command, run nothing
 *
 * Env overrides (same names as bench.mjs): JUDGE_BENCH_RESULTS_DIR,
 * JUDGE_BENCH_AUDIO_DIR, JUDGE_BENCH_TRANSCRIPTS, JUDGE_BENCH_RUBRIC_URL,
 * JUDGE_BENCH_MEDIA. Judge knobs (RULES_REASONING_EFFORT, RULES_SHARDS,
 * RULES_HEDGE_MS, CLAIMS_ESCALATE_TIMEOUT_MS, ...) pass through untouched.
 * Never prints the API key.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..', '..');

const env = { ...process.env };
delete env.OPENAI_API_KEY; // stale env key must not shadow the key file

if (!env.JUDGE_BENCH_RESULTS_DIR) {
  const sibling = join(repoRoot, '..', 'eval-runner', 'data', 'eval', 'results');
  const local = join(repoRoot, 'data', 'eval', 'results');
  if (existsSync(sibling)) env.JUDGE_BENCH_RESULTS_DIR = sibling;
  else if (existsSync(local)) env.JUDGE_BENCH_RESULTS_DIR = local;
}
if (!env.JUDGE_BENCH_AUDIO_DIR && env.JUDGE_BENCH_RESULTS_DIR) {
  const audio = join(env.JUDGE_BENCH_RESULTS_DIR, '..', 'audio');
  if (existsSync(audio)) env.JUDGE_BENCH_AUDIO_DIR = audio;
}
if (!env.JUDGE_BENCH_TRANSCRIPTS) {
  const shared = join(tmpdir(), 'opencode', 'judge-latency-transcripts.json');
  env.JUDGE_BENCH_TRANSCRIPTS = shared; // created by bench.mjs if missing
}

const bench = join(here, 'bench.mjs');
const args = process.argv.slice(2).filter((a) => a !== '--dry-run');
const shown = `node ${bench} ${args.join(' ')}`.trim();
if (process.argv.includes('--dry-run')) {
  console.log(`(dry-run) JUDGE_BENCH_RESULTS_DIR=${env.JUDGE_BENCH_RESULTS_DIR || '(bench default)'} JUDGE_BENCH_AUDIO_DIR=${env.JUDGE_BENCH_AUDIO_DIR || '(bench default)'} JUDGE_BENCH_TRANSCRIPTS=${env.JUDGE_BENCH_TRANSCRIPTS}`);
  console.log(shown);
  process.exit(0);
}

const res = spawnSync(process.execPath, [bench, ...args], { stdio: 'inherit', env });
process.exit(res.status ?? 1);
