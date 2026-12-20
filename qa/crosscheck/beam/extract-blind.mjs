#!/usr/bin/env node
// Extract {id, transcript} per clip from detector result JSON files.
// Usage: node extract-blind.mjs <results-dir> [out-path]
// Writes one JSON object per line: {"id":..., "transcript":...}
// Zero dependencies (Node built-ins only).
import fs from 'node:fs';
import path from 'node:path';

const resultsDir = process.argv[2];
if (!resultsDir) {
  console.error('usage: node extract-blind.mjs <results-dir> [out-path]');
  process.exit(2);
}
const outPath = process.argv[3] || '/tmp/opencode/crosscheck-beam/blind.jsonl';

function pickTranscript(j) {
  if (typeof j?.transcript === 'string') return j.transcript;
  if (typeof j?.transcripts?.larp === 'string') return j.transcripts.larp;
  if (typeof j?.transcript_text === 'string') return j.transcript_text;
  if (typeof j?.larp_transcript === 'string') return j.larp_transcript;
  if (typeof j?.report?.transcripts?.larp === 'string') return j.report.transcripts.larp;
  return null;
}

const entries = [];
for (const f of fs.readdirSync(resultsDir)) {
  if (!f.endsWith('.json') || f === 'results.json' || f === 'summary.json') continue;
  let j;
  try { j = JSON.parse(fs.readFileSync(path.join(resultsDir, f), 'utf8')); } catch { continue; }
  if (!j || !j.id) continue;
  if (j.status && j.status !== 'done') continue;
  entries.push({ id: j.id, transcript: pickTranscript(j) });
}
entries.sort((a, b) => String(a.id).localeCompare(String(b.id)));

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : ''));
console.error(`wrote ${entries.length} clips -> ${outPath}`);
"