// One-off probe (not the graded eval): does the STRONG model generate
// ask/react lines that beat the plain templates? Subset: 6 scenarios ×
// (2 ask + 2 react), blind judged vs generic templates, 1 sample/pair.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAi } from '../../../server/lib/ai.js';
import { loadApiKey } from '../../../server/lib/config.js';
import { MODELS } from '../../../server/lib/models.js';
import { askNameLine, nameReactLine, NAME_TEMPLATES } from '../../../server/voice/name-lines.js';
import { fillNameSlot } from '../../../server/voice/lines.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const scenarios = readdirSync(join(ROOT, 'docs/voice/scenarios')).filter((f) => f.endsWith('.json')).sort()
  .map((f) => JSON.parse(readFileSync(join(ROOT, 'docs/voice/scenarios', f), 'utf8')));
const ai = createAi({ apiKey: loadApiKey(), retries: 1 });
const models = { fast: MODELS.strong }; // name-lines reads models.fast
const jobs = [];
for (const sc of scenarios) {
  const recent = [];
  for (let j = 0; j < 2; j++) {
    const line = await askNameLine({ ai, models, scenario: sc, timeoutMs: 30000, session: { recentLines: [...recent] } });
    jobs.push({ kind: 'ask_name', gen: line, base: NAME_TEMPLATES.ask_name[j % 6] }); recent.push(line);
    console.log('ask', sc.name, JSON.stringify(line));
  }
  for (const nm of ['Priya', 'Venkata']) {
    const line = await nameReactLine({ ai, models, scenario: sc, spokenName: nm, timeoutMs: 30000, session: { recentLines: [...recent] } });
    jobs.push({ kind: 'name_react', gen: line, base: fillNameSlot(NAME_TEMPLATES.name_react[jobs.length % 6], nm) }); recent.push(line);
    console.log('react', sc.name, nm, JSON.stringify(line));
  }
}
const schema = { type: 'object', additionalProperties: false, properties: { scores: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { idx: { type: 'integer' }, humanA: { type: 'integer' }, humanB: { type: 'integer' }, funnyA: { type: 'integer' }, funnyB: { type: 'integer' }, roboticA: { type: 'boolean' }, roboticB: { type: 'boolean' }, winner: { type: 'string', enum: ['A', 'B', 'tie'] } }, required: ['idx', 'humanA', 'humanB', 'funnyA', 'funnyB', 'roboticA', 'roboticB', 'winner'] } } }, required: ['scores'] };
let seed = 4242;
const rng = () => { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pairs = jobs.map((j, k) => { const flip = rng() < 0.5; return { k, kind: j.kind, flip, a: flip ? j.gen : j.base, b: flip ? j.base : j.gen }; });
const judged = [];
for (let b = 0; b < pairs.length; b += 8) {
  const batch = pairs.slice(b, b + 8);
  const input = batch.map((p, k) => `Pair ${k} (${p.kind}):\nA: "${p.a}"\nB: "${p.b}"`).join('\n\n');
  const r = await ai.respond({ model: MODELS.strong, instructions: 'You are judging short spoken lines from a playful nightclub-doorman game character. For each pair rate A and B on: human = sounds like a real quick-witted human (1-5, 5 best), funny = genuinely funny (1-5), robotic = robotic/formulaic markers present (true/false). Judge the text only. Also pick a winner per pair.', input: `Rate every pair below.\n\n${input}`, schema: { name: 'ab_scores', schema }, reasoning_effort: 'none', max_output_tokens: 1600, timeoutMs: 90000, totalTimeoutMs: 120000 });
  const byIdx = new Map((r?.json?.scores || []).map((s) => [s.idx, s]));
  batch.forEach((p) => { const s = byIdx.get(p.k - b); if (s) judged.push({ ...p, ...s }); });
}
const mean = (xs) => xs.length ? +(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2) : null;
for (const side of ['gen', 'base']) {
  const rows = judged.map((j) => {
    const genIsA = j.flip;
    const pick = (ka, kb) => ((side === 'gen') === genIsA ? j[ka] : j[kb]);
    return { human: pick('humanA', 'humanB'), funny: pick('funnyA', 'funnyB'), robotic: pick('roboticA', 'roboticB'), kind: j.kind };
  });
  console.log(side, 'human', mean(rows.map((r) => r.human)), 'funny', mean(rows.map((r) => r.funny)), 'roboticRate', +(rows.filter((r) => r.robotic).length / rows.length).toFixed(2),
    'askHuman', mean(rows.filter((r) => r.kind === 'ask_name').map((r) => r.human)), 'reactHuman', mean(rows.filter((r) => r.kind === 'name_react').map((r) => r.human)));
}
