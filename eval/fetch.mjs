#!/usr/bin/env node
// Download [start,end] audio sections for manifest items via yt-dlp + ffmpeg.
// Usage: node eval/fetch.mjs --manifest <file...> [--out data/eval] [--yt-dlp <path>] [--limit N] [--force]
// Media and metadata stay under <out> (default data/eval, git-ignored).
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifests } from './lib/manifest.mjs';
import { parseFetchArgs, fetchManifest } from './lib/fetch-clip.mjs';

const HELP = `Usage: node eval/fetch.mjs --manifest <file...> [--out data/eval] [--yt-dlp <path>] [--limit N] [--force]
Downloads only the [start,end] audio section per item with yt-dlp
(--js-runtimes node, --download-sections "*START-END", opus/bestaudio),
normalises with ffmpeg to mono 16 kHz webm/opus, caches under <out>/audio,
and writes yt-dlp metadata to <out>/meta/<id>.json. Unavailable/private/
age-gated/geo-blocked/rate-limited items are marked unavailable, not fatal.
If the system yt-dlp is broken, use a venv (do not modify the system install):
  python3 -m venv /tmp/opencode/ytvenv && /tmp/opencode/ytvenv/bin/pip install -U yt-dlp
  node eval/fetch.mjs --manifest ... --yt-dlp /tmp/opencode/ytvenv/bin/yt-dlp`;

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseFetchArgs(argv); } catch (e) { console.error(`fetch: ${e.message}\n\n${HELP}`); process.exit(2); }
  if (opts.help) { console.log(HELP); return; }
  if (!opts.manifests.length) { console.error(`fetch: --manifest is required\n\n${HELP}`); process.exit(2); }
  const items = await loadManifests(opts.manifests);
  const selected = opts.limit ? items.slice(0, opts.limit) : items;
  console.log(`fetch: ${selected.length} item(s) -> ${opts.out}`);
  const records = await fetchManifest(items, { outDir: opts.out, ytDlp: opts.ytDlp, force: opts.force, limit: opts.limit });
  for (const r of records) console.log(`${r.id}: status=${r.status}${r.cached ? ' (cached)' : ''}${r.reason ? ` reason=${r.reason}` : ''} audio=${r.audio ?? '-'}`);
  const bad = records.filter((r) => r.status !== 'ok').length;
  console.log(`fetch done: ${records.length - bad} ok, ${bad} not ok`);
  return records;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`fetch failed: ${e.message}`); process.exit(1); });
}
export { parseFetchArgs };
