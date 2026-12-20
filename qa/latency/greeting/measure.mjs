#!/usr/bin/env node
// Measure POST /api/sessions latency + greeting variety + speak latency
// against a RUNNING server. Args only (no secrets, no cookies, no defaults
// beyond localhost:8809). The server must already be running with real AI;
// choose pool mode via its env (GREETING_POOL_SIZE=0 => legacy inline).
//
// Usage:
//   node qa/latency/greeting/measure.mjs --base-url http://127.0.0.1:8809 \
//     --scenario-id velvet-rope --count 20 --label pool-on [--out result.json]
import { writeFileSync } from 'node:fs';

function parseArgs(argv) {
  const out = { baseUrl: 'http://127.0.0.1:8809', scenarioId: 'velvet-rope', count: 20, label: 'run', out: null, speak: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--base-url') out.baseUrl = next();
    else if (a === '--scenario-id') out.scenarioId = next();
    else if (a === '--count') out.count = Number(next());
    else if (a === '--label') out.label = next();
    else if (a === '--out') out.out = next();
    else if (a === '--no-speak') out.speak = false;
    else if (a === '--help' || a === '-h') { console.log('measure.mjs --base-url URL --scenario-id ID --count N --label NAME [--out FILE] [--no-speak]'); process.exit(0); }
    else throw new Error(`unknown arg ${a}`);
  }
  if (!Number.isInteger(out.count) || out.count < 1) throw new Error('--count must be a positive integer');
  return out;
}

const pct = (sorted, p) => {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
};

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = args.baseUrl.replace(/\/+$/, '');
  const latencies = [];
  const greetings = [];
  const sessionIds = [];

  for (let i = 0; i < args.count; i++) {
    const t0 = performance.now();
    const res = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario_id: args.scenarioId }),
    });
    const ms = performance.now() - t0;
    const text = await res.text();
    if (res.status !== 201) throw new Error(`create #${i} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    const json = JSON.parse(text);
    latencies.push(ms);
    greetings.push(json.greeting);
    sessionIds.push(json.session_id);
  }

  // Speak check on one fresh session (pooled lines are pre-synthesised while
  // filling; legacy lines only start synthesis during the create response).
  let speak = null;
  if (args.speak) {
    const res = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario_id: args.scenarioId }),
    });
    const json = await res.json();
    if (res.status === 201 && json.session_id) {
      sessionIds.push(json.session_id);
      const t0 = performance.now();
      const sp = await fetch(`${base}/api/sessions/${json.session_id}/speak`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'greeting' }),
      });
      const buf = Buffer.from(await sp.arrayBuffer());
      speak = { status: sp.status, ms: Math.round(performance.now() - t0), bytes: buf.length, contentType: sp.headers.get('content-type'), greeting: json.greeting };
    }
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const result = {
    label: args.label,
    base_url: base,
    scenario_id: args.scenarioId,
    count: args.count,
    create_ms: {
      p50: Math.round(pct(sorted, 50)),
      p90: Math.round(pct(sorted, 90)),
      min: Math.round(sorted[0]),
      max: Math.round(sorted[sorted.length - 1]),
      all: latencies.map((x) => Math.round(x)),
    },
    distinct_greetings: new Set(greetings).size,
    greetings_sample: greetings.slice(0, 6),
    speak,
    at: new Date().toISOString(),
  };
  console.log(JSON.stringify(result, null, 2));

  // Tidy up the throwaway sessions (not timed).
  for (const id of sessionIds) {
    try { await fetch(`${base}/api/sessions/${id}`, { method: 'DELETE' }); } catch {}
  }
  if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2) + '\n');
}

main().catch((e) => { console.error(`measure failed: ${e?.message || e}`); process.exit(1); });
