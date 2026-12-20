// Topic-step latency bench. Usage:
//   node qa/latency/topic/bench.mjs --base http://127.0.0.1:8801 --clip /path/topic.webm --runs 10 [--cold 3] [--content-type audio/webm]
// Creates one session (topic may be overwritten while topic_done) and POSTs the clip repeatedly.
// Prints per-run ms + Server-Timing parsing and p50/p90 summary (warm = all runs after the first unless --cold given).
import { readFile } from 'node:fs/promises';

function arg(name, dflt) { const i = process.argv.indexOf('--' + name); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt; }
export function parseServerTiming(h) {
  const out = {};
  for (const part of String(h || '').split(',')) {
    const m = part.trim().match(/^([\w-]+)(?:;dur=([\d.]+))?/);
    if (m) out[m[1]] = m[2] != null ? Number(m[2]) : 0;
  }
  return out;
}
export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}
export function summarize(label, values) {
  const s = [...values].sort((a, b) => a - b);
  return `${label}: n=${s.length} p50=${percentile(s, 50) ?? '-'}ms p90=${percentile(s, 90) ?? '-'}ms min=${s[0] ?? '-'} max=${s[s.length - 1] ?? '-'} all=[${s.join(',')}]`;
}

async function main() {
  const base = String(arg('base', 'http://127.0.0.1:8801')).replace(/\/+$/, '');
  const clipPath = arg('clip', '/tmp/opencode/e2e-cache/topic.webm');
  const runs = Number(arg('runs', '10'));
  const contentType = arg('content-type', clipPath.endsWith('.webm') ? 'audio/webm' : 'audio/mpeg');
  const clip = await readFile(clipPath);
  const created = await (await fetch(base + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  const sid = created.session_id;
  if (!sid) throw new Error('no session_id from create');
  console.log(`session=${sid} clip=${clipPath} bytes=${clip.length} greeting=${JSON.stringify(created.greeting || null)}`);
  const rows = [];
  for (let i = 0; i < runs; i++) {
    const t0 = Date.now();
    const res = await fetch(`${base}/api/sessions/${sid}/topic`, { method: 'POST', headers: { 'Content-Type': contentType }, body: clip });
    const ms = Date.now() - t0;
    const st = parseServerTiming(res.headers.get('server-timing'));
    const json = await res.json().catch(() => ({}));
    rows.push({ ms, st });
    console.log(`run ${i + 1}: status=${res.status} client=${ms}ms server-timing=${JSON.stringify(st)} topic=${JSON.stringify(json.topic)} bouncer=${JSON.stringify(json.bouncer_line)}`);
    if (res.status !== 200) throw new Error(`topic failed ${res.status}`);
  }
  const warm = rows.slice(1);
  console.log(summarize('client warm (excl first)', warm.map(r => r.ms)));
  if (rows[0]) console.log(`first(cold-ish)=${rows[0].ms}ms timing=${JSON.stringify(rows[0].st)}`);
  for (const k of ['extract', 'stt', 'llm', 'total']) {
    const v = warm.map(r => r.st[k]).filter(x => x != null);
    if (v.length) console.log(summarize(`server-timing ${k} warm`, v));
  }
}
if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
