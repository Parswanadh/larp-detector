#!/usr/bin/env node
// Measure POST /api/sessions latency + greeting variety + speak latency
// against a RUNNING server. Args only (no secrets, no cookies, no defaults
// beyond localhost:8809). The server must already be running with real AI;
// choose pool mode via its env (GREETING_POOL_SIZE=0 => legacy inline).
//
// Usage:
//   node qa/latency/greeting/measure.mjs --base-url http://127.0.0.1:8809 \
//     --scenario-id velvet-rope --count 20 --label pool-on [--pace-ms 2000] [--out result.json]
//
// --pace-ms spaces creates out (steady-state per-player arrivals). With the
// default 0, creates burst: the pool drains faster than background refill
// (~1 generation/1.8s) and later creates use the template fallback — still
// fast, but not steady state. The speak check runs FIRST, on a fresh session
// from the warmed pool, before the timed loop.
import { writeFileSync } from 'node:fs';

function parseArgs(argv) {
  const out = { baseUrl: 'http://127.0.0.1:8809', scenarioId: 'velvet-rope', count: 20, label: 'run', out: null, speak: true, paceMs: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--base-url') out.baseUrl = next();
    else if (a === '--scenario-id') out.scenarioId = next();
    else if (a === '--count') out.count = Number(next());
    else if (a === '--label') out.label = next();
    else if (a === '--out') out.out = next();
    else if (a === '--pace-ms') out.paceMs = Number(next());
    else if (a === '--no-speak') out.speak = false;
    else if (a === '--help' || a === '-h') { console.log('measure.mjs --base-url URL --scenario-id ID --count N --label NAME [--pace-ms MS] [--out FILE] [--no-speak]'); process.exit(0); }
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

  const createOnce = async () => {
    const t0 = performance.now();
    const res = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario_id: args.scenarioId }),
    });
    const ms = performance.now() - t0;
    const text = await res.text();
    if (res.status !== 201) throw new Error(`create failed: HTTP ${res.status} ${text.slice(0, 200)}`);
    return { ms, json: JSON.parse(text) };
  };

  // Speak check FIRST, on a fresh session from the warmed pool (its line was
  // pre-synthesised while filling, long before this create). In legacy mode
  // synthesis only starts during the create response, so speak waits on the
  // in-flight synthesis. This create is reported separately from the loop.
  let speak = null;
  if (args.speak) {
    const { ms, json } = await createOnce();
    sessionIds.push(json.session_id);
    const t0 = performance.now();
    const sp = await fetch(`${base}/api/sessions/${json.session_id}/speak`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'greeting' }),
    });
    const buf = Buffer.from(await sp.arrayBuffer());
    speak = { status: sp.status, ms: Math.round(performance.now() - t0), bytes: buf.length, contentType: sp.headers.get('content-type'), greeting: json.greeting, create_ms: Math.round(ms) };
    if (args.paceMs > 0) await new Promise((r) => setTimeout(r, args.paceMs));
  }

  for (let i = 0; i < args.count; i++) {
    const { ms, json } = await createOnce();
    latencies.push(ms);
    greetings.push(json.greeting);
    sessionIds.push(json.session_id);
    if (args.paceMs > 0 && i < args.count - 1) await new Promise((r) => setTimeout(r, args.paceMs));
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  const result = {
    label: args.label,
    base_url: base,
    scenario_id: args.scenarioId,
    count: args.count,
    pace_ms: args.paceMs,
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
