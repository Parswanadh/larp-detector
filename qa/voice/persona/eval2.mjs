// Persona v2 eval: production generators in server/voice/lines.js vs
// (a) pre-persona main prompts and (b) PR #48 playful lines — both baselines
// REUSED from results.json (v1 eval, same 8 topics x scenario rotation, no
// regeneration spend). Judged blind pairwise by the strong model, 3 judge
// samples per pair (the ai.js wrapper exposes no temperature parameter, so
// samples rely on the model's default sampling; noted in results2.json).
// Usage:
//   env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/abs/secrets/openai_api_key \
//     node qa/voice/persona/eval2.mjs [--out results2.json] [--kinds greeting,topic,granted,denied]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAi } from '../../../server/lib/ai.js';
import { loadApiKey } from '../../../server/lib/config.js';
import { MODELS } from '../../../server/lib/models.js';
import { extractTopicAndReply, generateGreetingCandidates, generateReviewLines } from '../../../server/voice/lines.js';
import { antiRobotLint, varietyStats } from '../../../server/voice/persona.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const args = process.argv.slice(2);
const argVal = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const OUT = argVal('--out', join(HERE, 'results2.json'));
const KINDS_WANT = argVal('--kinds', 'greeting,topic,granted,denied').split(',').map((s) => s.trim()).filter(Boolean);
const SAMPLES = Number(argVal('--samples', '3'));

const SCENARIO_FILES = ['regional-manager-of-the-door.json', 'door-wellness-guru.json', 'over-prepared-intern.json'];
const scenarios = SCENARIO_FILES.map((f) => JSON.parse(readFileSync(join(ROOT, 'docs/voice/scenarios', f), 'utf8')));
const TOPICS = ['beekeeping', 'quantum computing', 'chess openings', 'deep-sea volcanoes', 'sourdough starter', 'knitting socks', 'black holes', 'jazz improvisation'];
const KINDS = ['greeting', 'topic', 'granted', 'denied'];

// Richer transcripts with ONE concrete detail each (v1 used a generic
// "studied X for years" filler that the models parroted — v2 must riff on
// the specific detail instead).
const TRANSCRIPTS = {
  'beekeeping': 'My topic is beekeeping. A strong hive holds about fifty thousand bees in summer, and the queen can lay two thousand eggs a day. I check the frames every ten days.',
  'quantum computing': 'My topic is quantum computing. A qubit can be in a superposition of zero and one at once, which is why factoring big numbers gets scary fast.',
  'chess openings': 'My topic is chess openings. The Sicilian Defence replies one e four c five and immediately fights for the centre instead of mirroring.',
  'deep-sea volcanoes': 'My topic is deep-sea volcanoes. Some vents boil water past three hundred degrees, yet whole ecosystems live around the chimneys.',
  'sourdough starter': 'My topic is sourdough starter. Mine is four years old, lives in a jam jar, and doubles in about six hours at room temperature.',
  'knitting socks': 'My topic is knitting socks. I knit cuff-down on nine-inch circulars and do the heel flap over sixty rows.',
  'black holes': 'My topic is black holes. Light cannot escape past the event horizon, and Sagittarius A is about four million times the mass of the Sun.',
  'jazz improvisation': 'My topic is jazz improvisation. I solo over rhythm changes, trading four-bar phrases with the drummer.',
};
const HIGHLIGHT = {
  'beekeeping': 'fifty thousand bees in summer', 'quantum computing': 'qubit in superposition',
  'chess openings': 'Sicilian Defence, one e four c five', 'deep-sea volcanoes': 'vents boiling past three hundred degrees',
  'sourdough starter': 'starter doubling in six hours', 'knitting socks': 'heel flap over sixty rows',
  'black holes': 'event horizon', 'jazz improvisation': 'trading four-bar phrases with the drummer',
};

// v1 job layout (must mirror eval.mjs): i in [0,40), scenario i%3,
// topic TOPICS[floor(i/3)%8], kind KINDS[i%4]. Baselines indexed by i.
const v1 = JSON.parse(readFileSync(join(HERE, 'results.json'), 'utf8'));
const jobs = [];
for (let i = 0; i < 40; i++) {
  const kind = KINDS[i % 4];
  if (!KINDS_WANT.includes(kind)) continue;
  jobs.push({ i, kind, scenario: scenarios[i % 3], topic: TOPICS[Math.floor(i / 3) % 8], baseline: v1.baseline.lines[i], playful48: v1.playful.lines[i] });
}
console.log(`eval2: ${jobs.length} jobs, kinds=${KINDS_WANT.join(',')}, judgeSamples=${SAMPLES}`);

const apiKey = loadApiKey();
if (!apiKey) { console.error('no OpenAI key via project config'); process.exit(2); }
const ai = createAi({ apiKey, retries: 1 });
const t0 = Date.now();
const usage = { calls: 0, input_tokens: 0, output_tokens: 0 };
const timed = async (fn) => { const s = Date.now(); const r = await fn(); return { r, ms: Date.now() - s }; };

// ---- generate v2 lines with the PRODUCTION generators ----
const v2 = new Array(jobs.length).fill(null);
const topicMs = [];
// greetings: one background batch per scenario, rotate through its lines
if (KINDS_WANT.includes('greeting')) {
  const byScenario = new Map();
  for (const sc of scenarios) {
    const lines = await generateGreetingCandidates({ ai, scenario: sc, models: MODELS, timeoutMs: 60000, count: 10, keep: 6 });
    byScenario.set(sc.name, lines.length ? lines : []);
    console.log(`greeting batch ${sc.name}: ${lines.length} kept`);
  }
  const used = new Map();
  jobs.forEach((job, idx) => {
    if (job.kind !== 'greeting') return;
    const pool = byScenario.get(job.scenario.name) || [];
    const n = used.get(job.scenario.name) || 0; used.set(job.scenario.name, n + 1);
    v2[idx] = pool.length ? pool[n % pool.length] : null;
  });
}
// topic reactions: single fast call each (latency-critical path)
for (let idx = 0; idx < jobs.length; idx++) {
  const job = jobs[idx];
  if (job.kind !== 'topic') continue;
  const { r, ms } = await timed(() => extractTopicAndReply({ ai, transcript: TRANSCRIPTS[job.topic], scenario: job.scenario, models: MODELS, timeoutMs: 30000 }));
  topicMs.push(ms);
  v2[idx] = r?.bouncer_line || `Alright, ${job.topic}. Go on then, convince me.`;
}
// verdict lines: strong + critic pass, facts supplied; cache per (scenario,topic)
const reviewCache = new Map();
for (let idx = 0; idx < jobs.length; idx++) {
  const job = jobs[idx];
  if (job.kind !== 'granted' && job.kind !== 'denied') continue;
  const key = `${job.scenario.name}|${job.topic}|${job.kind}`;
  if (!reviewCache.has(key)) {
    const granted = job.kind === 'granted';
    const facts = granted
      ? { score: 74, required: 60, access: 'granted', highlights: [HIGHLIGHT[job.topic]] }
      : { score: 41, required: 60, access: 'denied', highlights: [HIGHLIGHT[job.topic]] };
    const r = await generateReviewLines({ ai, transcript: TRANSCRIPTS[job.topic], topic: job.topic, scenario: job.scenario, models: MODELS, timeoutMs: 60000, facts });
    reviewCache.set(key, r);
  }
  const r = reviewCache.get(key);
  v2[idx] = (job.kind === 'granted' ? r?.granted : r?.denied) || null;
}
jobs.forEach((job, idx) => { if (!v2[idx]) v2[idx] = job.playful48; }); // never blank a pair; counted below
const v2Fallbacks = jobs.filter((j, idx) => v2[idx] === j.playful48).length;
console.log(`v2 generated in ${((Date.now() - t0) / 1000).toFixed(1)}s, fallbacks-to-v1-lines=${v2Fallbacks}`);

// ---- lint (single-line production gate, v2 lint) ----
function lintRate(lines, kindOf, topicOf) {
  let fails = 0; const reasons = {};
  lines.forEach((line, k) => {
    const v = antiRobotLint(line || '', { kind: kindOf(k), topic: topicOf(k) });
    if (!v.ok) { fails++; for (const r of v.reasons) reasons[r] = (reasons[r] || 0) + 1; }
  });
  return { fails, total: lines.length, rate: lines.length ? +(fails / lines.length).toFixed(3) : 0, reasons };
}
const kindOf = (k) => jobs[k].kind;
const topicOf = (k) => (jobs[k].kind === 'greeting' ? '' : jobs[k].topic);
const lint = {
  v2: lintRate(v2, kindOf, topicOf),
  baseline: lintRate(jobs.map((j) => j.baseline), kindOf, topicOf),
  playful48: lintRate(jobs.map((j) => j.playful48), kindOf, topicOf),
};

// ---- blind pairwise judging, 3 samples/pair ----
function mulberry(seed) { return () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const schema = {
  type: 'object', additionalProperties: false,
  properties: { scores: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
    idx: { type: 'integer' }, humanA: { type: 'integer' }, humanB: { type: 'integer' },
    funnyA: { type: 'integer' }, funnyB: { type: 'integer' }, roboticA: { type: 'boolean' }, roboticB: { type: 'boolean' },
    winner: { type: 'string', enum: ['A', 'B', 'tie'] },
  }, required: ['idx', 'humanA', 'humanB', 'funnyA', 'funnyB', 'roboticA', 'roboticB', 'winner'] } } },
  required: ['scores'],
};
async function judgeBatch(pairs) {
  const input = pairs.map((p, k) => `Pair ${k} (${p.kind}):\nA: "${p.a}"\nB: "${p.b}"`).join('\n\n');
  const r = await ai.respond({
    model: MODELS.strong,
    instructions: 'You are judging short spoken lines from a playful nightclub-doorman game character. For each pair rate A and B on: human = sounds like a real quick-witted human (1-5, 5 best), funny = genuinely funny (1-5), robotic = robotic/formulaic markers present (true/false). Judge the text only. Also pick a winner per pair.',
    input: `Rate every pair below.\n\n${input}`,
    schema: { name: 'ab_scores', schema }, reasoning_effort: 'none', max_output_tokens: 1200, timeoutMs: 60000, totalTimeoutMs: 90000,
  });
  if (r?.usage) { usage.calls++; usage.input_tokens += r.usage.input_tokens || 0; usage.output_tokens += r.usage.output_tokens || 0; }
  return r?.json?.scores || [];
}
async function judgeSide(sideKey, seedBase) {
  const all = [];
  for (let sample = 0; sample < SAMPLES; sample++) {
    const rng = mulberry(seedBase + sample * 7919);
    const pairs = jobs.map((job, k) => {
      const flip = rng() < 0.5;
      return { k, kind: job.kind, topic: job.topic, flipped: flip, a: flip ? v2[k] : job[sideKey], b: flip ? job[sideKey] : v2[k] };
    });
    for (let b = 0; b < pairs.length; b += 8) {
      const batch = pairs.slice(b, b + 8);
      const scores = await judgeBatch(batch);
      const byIdx = new Map(scores.map((s) => [s.idx, s]));
      batch.forEach((p) => { const s = byIdx.get(p.k - b); if (s) all.push({ ...p, sample, ...s }); });
    }
    console.log(`judged ${sideKey} sample ${sample + 1}/${SAMPLES}`);
  }
  return all;
}
const mean = (xs) => xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null;
function agg(judged) {
  const side = (which) => judged.map((j) => {
    const v2IsA = Boolean(j.flipped);
    const pick = (ka, kb) => (which === 'v2' ? (v2IsA ? j[ka] : j[kb]) : (v2IsA ? j[kb] : j[ka]));
    let winner = 'tie';
    if (j.winner === 'A' || j.winner === 'B') {
      const aIsV2 = v2IsA;
      const winnerIsV2 = (j.winner === 'A') === aIsV2;
      winner = winnerIsV2 ? 'v2' : 'other';
    }
    return { human: pick('humanA', 'humanB'), funny: pick('funnyA', 'funnyB'), robotic: pick('roboticA', 'roboticB'), winner, kind: j.kind };
  });
  const summarize = (rows) => ({
    n: rows.length, human: mean(rows.map((r) => r.human)), funny: mean(rows.map((r) => r.funny)),
    roboticRate: rows.length ? +(rows.filter((r) => r.robotic).length / rows.length).toFixed(3) : null,
    wins: rows.filter((r) => r.winner === 'v2').length, losses: rows.filter((r) => r.winner === 'other').length, ties: rows.filter((r) => r.winner === 'tie').length,
  });
  const v2rows = side('v2'), otherRows = side('other');
  const byKind = {};
  for (const kind of [...new Set(jobs.map((j) => j.kind))]) {
    byKind[kind] = { v2: summarize(v2rows.filter((r) => r.kind === kind)), other: summarize(otherRows.filter((r) => r.kind === kind)) };
  }
  return { v2: summarize(v2rows), other: summarize(otherRows), byKind };
}
const judgedBaseline = await judgeSide('baseline', 101);
const judged48 = await judgeSide('playful48', 90210);
const result = {
  generatedAt: new Date().toISOString(), version: 'v2 (persona-iter)', jobs: jobs.length, samplesPerPair: SAMPLES,
  judgeNote: 'ai.js respond() exposes no temperature parameter; 3 samples rely on default model sampling. Baselines reused from results.json (v1).',
  models: MODELS, lint,
  v2: { lines: v2, variety: varietyStats(v2.filter(Boolean)), fallbacksToV1: v2Fallbacks },
  topicStepMs: { samples: topicMs, p50: topicMs.length ? [...topicMs].sort((a, b) => a - b)[Math.floor(topicMs.length / 2)] : null },
  vsBaseline: agg(judgedBaseline), vsPlayful48: agg(judged48),
  judgedBaseline, judged48,
  usageJudgeOnly: usage, wallMs: Date.now() - t0,
};
console.log(JSON.stringify({ lint, topicStepMs: result.topicStepMs, vsBaseline: result.vsBaseline, vsPlayful48: result.vsPlayful48 }, null, 2));
writeFileSync(OUT, JSON.stringify(result, null, 2));
console.log(`wrote ${OUT}`);
