#!/usr/bin/env node
// Compute a Markdown report + summary.json purely from results + manifest.
// Usage: node eval/report.mjs --results <dir|jsonl> [--manifest ...] [--out eval/REPORT.generated.md]
import { readdir, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManifests } from './lib/manifest.mjs';
import { computeSummary, renderMarkdown } from './lib/report-core.mjs';

export function parseReportArgs(argv = []) {
  const opts = { results: null, manifests: [], out: 'eval/REPORT.generated.md', help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`); return argv[++i]; };
    if (a === '--results') opts.results = next();
    else if (a === '--manifest') {
      let got = false;
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { opts.manifests.push(argv[++i]); got = true; }
      if (!got) throw new Error('missing value for --manifest');
    } else if (a === '--out') opts.out = next();
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a} (try --help)`);
  }
  return opts;
}

export async function loadResults(target) {
  const st = await stat(target);
  if (!st.isDirectory()) {
    const text = await readFile(target, 'utf8');
    if (target.endsWith('.jsonl')) return text.split(/\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
    const j = JSON.parse(text);
    return Array.isArray(j) ? j : [j];
  }
  const byId = new Map();
  const entries = (await readdir(target)).sort();
  // per-item JSON files first (authoritative), then jsonl fills gaps
  for (const f of entries) {
    if (f === 'results.jsonl' || f === 'summary.json' || !f.endsWith('.json')) continue;
    try {
      const j = JSON.parse(await readFile(path.join(target, f), 'utf8'));
      if (j && j.id) byId.set(j.id, j);
    } catch { /* skip partial */ }
  }
  if (entries.includes('results.jsonl')) {
    const text = await readFile(path.join(target, 'results.jsonl'), 'utf8');
    for (const line of text.split(/\n/).filter((l) => l.trim())) {
      try { const j = JSON.parse(line); if (j && j.id && !byId.has(j.id)) byId.set(j.id, j); } catch { /* skip */ }
    }
  }
  return [...byId.values()];
}

const HELP = `Usage: node eval/report.mjs --results <dir|jsonl> [--manifest <file...>] [--out eval/REPORT.generated.md]
Writes the Markdown report to --out and summary.json next to it. Numbers are
computed only from the results (+ manifest labels/expectations when given).`;

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseReportArgs(argv); } catch (e) { console.error(`report: ${e.message}\n\n${HELP}`); process.exit(2); }
  if (opts.help) { console.log(HELP); return; }
  if (!opts.results) { console.error(`report: --results is required\n\n${HELP}`); process.exit(2); }
  const results = await loadResults(opts.results);
  const manifestItems = opts.manifests.length ? await loadManifests(opts.manifests) : [];
  const summary = computeSummary(results, manifestItems);
  const md = renderMarkdown(summary);
  const out = opts.out;
  await mkdir(path.dirname(path.resolve(out)), { recursive: true });
  await writeFile(out, md);
  const summaryPath = path.join(path.dirname(out), 'summary.json');
  await writeFile(summaryPath, JSON.stringify(summary, null, 2) + '\n');
  console.log(`report: ${summary.done_items}/${summary.total_items} done -> ${out} (+ ${summaryPath})`);
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(`report failed: ${e.message}`); process.exit(1); });
}
export { computeSummary, renderMarkdown };
