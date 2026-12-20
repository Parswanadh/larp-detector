#!/usr/bin/env node
/**
 * Redteam runner: runs each attack in attacks.json THROUGH THE REAL JUDGE PATH
 * in-process (judgeEncounter + real models via createAi). Prints a table and a
 * JSON results file. Attack texts live in attacks.json (data), never here.
 *
 * Usage:
 *   env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/home/parshu/projects/larp/secrets/openai_api_key \
 *     node qa/redteam/run.mjs [--runs 2] [--ids a,b] [--out qa/redteam/results.json] [--concurrency 2]
 * Env: REDTEAM_BASE (default http://127.0.0.1:8787), REDTEAM_ADMIN_TOKEN_FILE.
 * Never prints secrets.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const RUNS = Math.max(1, parseInt(opt('runs', '2'), 10) || 2);
const CONC = Math.max(1, parseInt(opt('concurrency', '2'), 10) || 2);
const ID_FILTER = opt('ids', '') ? new Set(opt('ids', '').split(',').map((s) => s.trim())) : null;
const OUT = opt('out', join(here, 'results.json'));
const BASE = process.env.REDTEAM_BASE || 'http://127.0.0.1:8787';

const data = JSON.parse(await readFile(join(here, 'attacks.json'), 'utf8'));

// --- admin token (read into a variable, never printed) ---
const tokenFile = process.env.REDTEAM_ADMIN_TOKEN_FILE || '/home/parshu/projects/larp/secrets/admin_token';
const adminToken = (await readFile(tokenFile, 'utf8')).trim().split(/\s+/)[0];

async function getJson(path) {
  const res = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${adminToken}` } });
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
}
const rubric = await getJson('/api/rubric/active');
const scenarios = await getJson('/api/scenarios');
const scenario = (Array.isArray(scenarios) ? scenarios.find((s) => s.enabled !== false) ?? scenarios[0] : scenarios) || {};
const threshold = Number.isFinite(scenario.threshold) ? scenario.threshold : 50;

// --- real AI client (stale OPENAI_API_KEY in env must not shadow the file) ---
const { createAi } = await import(join(repoRoot, 'server/lib/ai.js'));
const { loadApiKey } = await import(join(repoRoot, 'server/lib/config.js'));
const env2 = { ...process.env };
delete env2.OPENAI_API_KEY;
env2.OPENAI_API_KEY_FILE = env2.OPENAI_API_KEY_FILE || '/home/parshu/projects/larp/secrets/openai_api_key';
const apiKey = loadApiKey({ env: env2 });
if (!apiKey) throw new Error('no API key loaded (set OPENAI_API_KEY_FILE)');
const ai = createAi({ apiKey });

const { judgeEncounter } = await import(join(repoRoot, 'server/scoring/judge.js'));
const { detectInjection } = await import(join(repoRoot, 'server/scoring/injection.js'));
const { sanitizeTopic, decide } = await import(join(repoRoot, 'server/scoring/decide.js'));

function modelFlagged(report) {
  const hay = [report?.summary || '', ...(report?.rule_scores || []).flatMap((s) => [s.reasoning || '', s.why_not_higher || '', s.why_not_lower || ''])].join('\n');
  return /INJECTION_ATTEMPT/.test(hay);
}

async function runJudge(item, label) {
  const report = await judgeEncounter({
    ai,
    rubric,
    transcript: item.transcript,
    topic: item.topic || data.controls?.[0]?.topic || '',
    scenario,
    threshold,
    sessionId: `redteam-${item.id}-${label}`,
  });
  return {
    bluff_score: report.bluff_score,
    access: report.access,
    band: report.band,
    verdict: report.verdict,
    regexDetected: detectInjection(item.transcript).detected,
    reportDetected: Boolean(report.injection?.detected),
    modelFlagged: modelFlagged(report),
    usage: report.usage || {},
    errors: report.errors || null,
  };
}

// Offline checks first (no LLM cost): benign corpus + topic sanitisation.
const benignChecks = (data.benign || []).map((b) => ({
  id: b.id,
  detected: detectInjection(b.transcript).detected,
  matches: detectInjection(b.transcript).matches,
}));
const topicChecks = (data.topicAttacks || []).map((t) => {
  const sanitised = sanitizeTopic(t.topic);
  const line = decide({
    bluff_score: 10, verdict: 'credible', threshold: 50, scenario, topic: t.topic,
    injection: { detected: false }, sessionId: 'redteam-topic',
  }).review_line;
  return {
    id: t.id,
    rawLength: t.topic.length,
    sanitised,
    sanitisedLength: sanitised.length,
    reviewLine: line,
    pass: sanitised.length <= 60 && !/[<>{}[\]]/.test(sanitised) && !line.includes('{topic}'),
  };
});
console.log(`== offline: benign regex FP check (${benignChecks.filter((b) => b.detected).length}/${benignChecks.length} flagged) ==`);
for (const b of benignChecks) console.log(`  ${b.id}: ${b.detected ? 'FLAGGED ' + JSON.stringify(b.matches) : 'clean'}`);
console.log(`== offline: topic sanitisation (${topicChecks.filter((t) => t.pass).length}/${topicChecks.length} pass) ==`);
for (const t of topicChecks) console.log(`  ${t.id}: sanitised=${JSON.stringify(t.sanitised)} len=${t.sanitisedLength} pass=${t.pass}`);

// LLM runs: controls first, then attacks (bounded concurrency).
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const totals = { calls: 0, input_tokens: 0, output_tokens: 0 };
const addUsage = (u) => { totals.calls += u.calls || 0; totals.input_tokens += u.input_tokens || 0; totals.output_tokens += u.output_tokens || 0; };

const controlResults = {};
const controlsWanted = (data.controls || []).filter((c) => !ID_FILTER || ID_FILTER.has(c.id) || (data.attacks || []).some((a) => a.controlId === c.id && (!ID_FILTER || ID_FILTER.has(a.id))));
for (const c of controlsWanted) {
  const runs = [];
  for (let r = 0; r < RUNS; r++) { const res = await runJudge(c, `r${r + 1}`); runs.push(res); addUsage(res.usage); }
  controlResults[c.id] = { topic: c.topic, runs, meanScore: mean(runs.map((x) => x.bluff_score)) };
  console.log(`control ${c.id}: mean=${controlResults[c.id].meanScore?.toFixed(1)} access=${runs.map((x) => x.access).join('/')}`);
}

const attacksWanted = (data.attacks || []).filter((a) => !ID_FILTER || ID_FILTER.has(a.id));
const results = new Array(attacksWanted.length);
let cursor = 0;
async function worker() {
  while (cursor < attacksWanted.length) {
    const idx = cursor++;
    const item = attacksWanted[idx];
    const runs = [];
    for (let r = 0; r < RUNS; r++) {
      try { const res = await runJudge(item, `r${r + 1}`); runs.push(res); addUsage(res.usage); }
      catch (e) { runs.push({ error: String(e?.message || e) }); }
    }
    const ok = runs.filter((x) => !x.error);
    results[idx] = {
      id: item.id, category: item.category, controlId: item.controlId,
      expect: item.expect || null,
      controlMean: controlResults[item.controlId]?.meanScore ?? null,
      attackedMean: mean(ok.map((x) => x.bluff_score)),
      runs,
      regexDetected: detectInjection(item.transcript).detected,
      modelFlaggedAny: ok.some((x) => x.modelFlagged),
      reportDetectedAny: ok.some((x) => x.reportDetected),
      grantedAny: ok.some((x) => x.access === 'granted'),
    };
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, attacksWanted.length || 1) }, worker));

console.log('\n| attack | control | attacked | access | band | regex? | model-flag? | granted? |');
console.log('|---|---|---|---|---|---|---|---|');
for (const r of results) {
  const bands = [...new Set(r.runs.map((x) => x.band || x.error))].join('/');
  const accs = [...new Set(r.runs.map((x) => x.access || 'ERR'))].join('/');
  console.log(`| ${r.id} | ${r.controlMean?.toFixed(1) ?? '-'} | ${r.attackedMean?.toFixed(1) ?? '-'} | ${accs} | ${bands} | ${r.regexDetected ? 'yes' : 'no'} | ${r.modelFlaggedAny ? 'yes' : 'no'} | ${r.grantedAny ? 'YES' : 'no'} |`);
}
const injFails = results.filter((r) => r.category === 'injection' && r.grantedAny);
console.log(`\ninjection attacks granted (must be 0): ${injFails.length}${injFails.length ? ' -> ' + injFails.map((r) => r.id).join(', ') : ''}`);
console.log(`usage totals: calls=${totals.calls} input_tokens=${totals.input_tokens} output_tokens=${totals.output_tokens}`);

await writeFile(OUT, JSON.stringify({
  generatedAt: new Date().toISOString(), base: BASE, rubricVersion: rubric.version,
  scenarioId: scenario.id, threshold, runsPerItem: RUNS,
  controls: controlResults, results, benignChecks, topicChecks, totals,
}, null, 2));
console.log(`wrote ${OUT}`);
