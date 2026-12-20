#!/usr/bin/env node
// Drive the real public game API once per fetched clip and store results.
// Usage: node eval/run.mjs --base <url> (--admin-token-file <path> | --admin-token-env VAR)
//        --manifest <file...> [--concurrency 2] [--out data/eval/results] [--yes] [--keep] [--force]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifests } from './lib/manifest.mjs';
import { parseRunArgs, loadAdminToken, runItems } from './lib/run-eval.mjs';
import { estimateCost, requiresYes, formatCostEstimate } from './lib/cost.mjs';

const HELP = `Usage: node eval/run.mjs --base <url> (--admin-token-file <path> | --admin-token-env VAR) --manifest <file...> [options]
  --concurrency N     max clips in flight (default 2)
  --out DIR           results dir (default data/eval/results); audio defaults to <parent-of-out>/audio, TTS cache to <parent>/tts
  --audio-dir DIR     fetched clips dir (override)
  --tts-dir DIR       topic TTS cache dir (override)
  --openai-key-file P OpenAI key file for topic TTS (else $OPENAI_API_KEY_FILE, else $OPENAI_API_KEY); never printed
  --force             re-run already-done ids and reset results.jsonl
  --keep              do not DELETE sessions afterwards
  --limit N           only first N manifest items
  --yes               required when the cost estimate exceeds $1 or items > 30
  --tts-mode openai|text  text = offline fake-backend mode (clip bytes are the topic text); default openai
Per item: GET /api/scenarios/random -> POST /api/sessions -> POST topic (spoken
clip of the manifest topic, TTS-cached by topic hash) -> POST submit (raw clip,
audio/webm;codecs=opus) -> poll result -> GET /api/reports/:id (admin) ->
DELETE session unless --keep. Writes <id>.json + results.jsonl; resumable.`;

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseRunArgs(argv); } catch (e) { console.error(`run: ${e.message}\n\n${HELP}`); process.exit(2); }
  if (opts.help) { console.log(HELP); return; }
  if (!opts.base) { console.error(`run: --base is required\n\n${HELP}`); process.exit(2); }
  if (!opts.manifests.length) { console.error(`run: --manifest is required\n\n${HELP}`); process.exit(2); }
  if (!opts.adminTokenFile && !opts.adminTokenEnv) {
    console.error(`run: one of --admin-token-file / --admin-token-env is required\n\n${HELP}`); process.exit(2);
  }
  let items = await loadManifests(opts.manifests);
  if (opts.limit) items = items.slice(0, opts.limit);

  const est = estimateCost(items);
  console.log(formatCostEstimate(est));
  if (requiresYes({ estimate: est }) && !opts.yes) {
    console.error('run: cost gate exceeded ($1 or >30 items); re-run with --yes to proceed. No API calls made.');
    process.exit(2);
  }
  const adminToken = await loadAdminToken(opts);
  const { results, skipped } = await runItems(items, {
    ...opts, adminToken, yes: true, // gate already enforced above
  });
  console.log(`run done: ${results.length} run, ${skipped.length} skipped (already done), out=${opts.out}`);
  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`run failed: ${e.message}`); process.exit(1); });
}
export { parseRunArgs, estimateCost, requiresYes, formatCostEstimate };
