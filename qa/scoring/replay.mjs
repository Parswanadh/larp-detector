#!/usr/bin/env node
/**
 * Offline replay of stored eval reports through OLD vs NEW aggregate().
 *
 * Usage:
 *   node qa/scoring/replay.mjs [--rubric <path>] [--word-count <n>] <dir> [dir...]
 *
 * Each input dir is scanned (recursively) for *.json report records that carry
 * per-rule scores (`rule_scores`). Accepted record shapes:
 *   - a single report object with `rule_scores` (eval per-clip files)
 *   - a top-level array of such objects
 *   - an object with a `results` or `items` array (records without
 *     `rule_scores` are counted as skipped, e.g. qa/redteam runs)
 * Nothing about the corpus (paths, ids, labels) is hardcoded.
 *
 * The OLD aggregate below is a verbatim copy of server/scoring/aggregate.js
 * BEFORE the CR-17 fix; NEW is the current server/scoring/aggregate.js.
 * Access class is recomputed with decide() using each record's stored
 * threshold/injection, so a granted<->denied flip is a band flip.
 *
 * wordCount is not stored in eval reports, so per record it is inferred:
 * record.word_count/wordCount if present, else 0 when the stored verdict is
 * insufficient_data despite confidence >= 0.3 (the <25-word gate must have
 * fired at capture time), else --word-count (default 1000). The same inferred
 * value is fed to old and new, so deltas isolate the aggregate change.
 *
 * Prints per-clip old/new bluff, verdict, access and deltas, plus per-source
 * and overall agreement (vs expected_access, `either` excluded), AUC
 * (parody bluff vs genuine bluff) and flips. Exit code is always 0; the
 * printed GATE line is the ship/no-ship signal for CR-17b.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { aggregate } from '../../server/scoring/aggregate.js';
import { decide } from '../../server/scoring/decide.js';
import { aucPairwise } from '../../eval/lib/stats.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---- OLD aggregate: pre-CR-17 baseline (verbatim logic, see header) ----
function clamp01(v) { return Math.min(1, Math.max(0, v)); }
function finiteOr(v, fallback) { return typeof v === 'number' && Number.isFinite(v) ? v : fallback; }
function oldAggregate({ rule_scores = [], rubricRules = [], wordCount = 0 } = {}) {
  const scores = Array.isArray(rule_scores) ? rule_scores : [];
  const rubric = (Array.isArray(rubricRules) ? rubricRules : []).filter((r) => r && typeof r.id === 'string');
  const byId = new Map();
  for (const rule of rubric) if (!byId.has(rule.id)) byId.set(rule.id, rule);
  let totalWeight = 0;
  for (const rule of byId.values()) {
    if (rule.signal === 'video') continue;
    if (rule.enabled === false || rule.enabled === 0) continue;
    totalWeight += Math.max(0, finiteOr(rule.weight, 0));
  }
  let weightedScore = 0;
  let weightedConf = 0;
  const evaluated = new Set();
  const unknown = [];
  for (const entry of scores) {
    if (!entry || typeof entry.rule_id !== 'string') continue;
    const rule = byId.get(entry.rule_id);
    if (!rule) {
      if (!unknown.includes(entry.rule_id)) unknown.push(entry.rule_id);
      continue;
    }
    if (evaluated.has(rule.id)) continue; // first score wins
    if (rule.signal === 'video') continue;
    if (rule.enabled === false || rule.enabled === 0) continue;
    const confidence = clamp01(finiteOr(entry.confidence, 0));
    if (confidence < 0.2) continue;
    const score = clamp01(finiteOr(entry.score, 0));
    const weight = Math.max(0, finiteOr(rule.weight, 0));
    weightedScore += weight * confidence * score;
    weightedConf += weight * confidence;
    evaluated.add(rule.id);
  }
  const not_evaluated = [];
  for (const rule of rubric) {
    if (!evaluated.has(rule.id) && !not_evaluated.includes(rule.id)) not_evaluated.push(rule.id);
  }
  for (const id of unknown) if (!not_evaluated.includes(id)) not_evaluated.push(id);
  const bluff_score = weightedConf > 0 ? Math.round(((100 * weightedScore) / weightedConf) * 10) / 10 : 0;
  const confidence = totalWeight > 0 ? Math.round((weightedConf / totalWeight) * 1000) / 1000 : 0;
  let verdict;
  if (finiteOr(wordCount, 0) < 25 || confidence < 0.3) verdict = 'insufficient_data';
  else if (bluff_score < 25) verdict = 'credible';
  else if (bluff_score < 50) verdict = 'mixed';
  else if (bluff_score < 75) verdict = 'suspicious';
  else verdict = 'likely_larping';
  return { bluff_score, verdict, confidence, not_evaluated };
}
// ---- end OLD baseline ----

function parseArgs(argv) {
  const opts = { rubricPath: path.join(REPO_ROOT, 'contracts', 'default-rules.json'), wordCount: 1000, dirs: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--rubric') opts.rubricPath = argv[++i];
    else if (a === '--word-count') opts.wordCount = Number(argv[++i]);
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a.startsWith('--')) throw new Error(`unknown argument: ${a}`);
    else opts.dirs.push(a);
  }
  return opts;
}

function loadRubric(p) {
  const j = JSON.parse(readFileSync(p, 'utf8'));
  const rules = Array.isArray(j) ? j : j.rules;
  if (!Array.isArray(rules)) throw new Error(`rubric file ${p} has no rules[]`);
  return rules;
}

function* walkJson(dir) {
  for (const name of readdirSync(dir).sort()) {
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walkJson(p);
    else if (name.endsWith('.json')) yield p;
  }
}

function recordsFromJson(j) {
  if (Array.isArray(j)) return j;
  if (j && typeof j === 'object') {
    if (Array.isArray(j.rule_scores)) return [j];
    if (Array.isArray(j.results)) return j.results;
    if (Array.isArray(j.items)) return j.items;
  }
  return [];
}

function inferredWordCount(rec, fallback) {
  if (Number.isFinite(rec.word_count)) return rec.word_count;
  if (Number.isFinite(rec.wordCount)) return rec.wordCount;
  if (rec.verdict === 'insufficient_data' && Number.isFinite(rec.confidence) && rec.confidence >= 0.3) return 0;
  return fallback;
}

function accessFor(rec, agg) {
  return decide({
    bluff_score: agg.bluff_score,
    verdict: agg.verdict,
    threshold: Number.isFinite(rec.threshold) ? rec.threshold : 50,
    topic: typeof rec.topic === 'string' ? rec.topic : '',
    injection: rec.injection && typeof rec.injection === 'object' ? rec.injection : false,
    sessionId: rec.session_id ?? rec.id ?? '',
  }).access;
}

function summarize(rows) {
  const expected = rows.filter((r) => r.expected === 'granted' || r.expected === 'denied');
  const agree = (key) => expected.filter((r) => r[key] === r.expected).length;
  const aucOld = aucPairwise(rows.filter((r) => r.label === 'parody').map((r) => r.oldBluff),
    rows.filter((r) => r.label === 'genuine').map((r) => r.oldBluff));
  const aucNew = aucPairwise(rows.filter((r) => r.label === 'parody').map((r) => r.newBluff),
    rows.filter((r) => r.label === 'genuine').map((r) => r.newBluff));
  const flips = rows.filter((r) => r.oldAccess !== r.newAccess);
  const maxDelta = rows.reduce((m, r) => Math.max(m, Math.abs(r.dBluff)), 0);
  return {
    n: rows.length,
    agreeOld: `${agree('oldAccess')}/${expected.length}`,
    agreeNew: `${agree('newAccess')}/${expected.length}`,
    aucOld, aucNew, flips, maxDelta,
  };
}

const fmt = (x) => (typeof x === 'number' ? (Number.isFinite(x) ? String(x) : '-') : (x ?? '-'));

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || opts.dirs.length === 0) {
    console.log('Usage: node qa/scoring/replay.mjs [--rubric <path>] [--word-count <n>] <dir> [dir...]');
    process.exit(opts.help ? 0 : 2);
  }
  const rubricRules = loadRubric(opts.rubricPath);
  console.log(`rubric: ${opts.rubricPath} (${rubricRules.filter((r) => r.enabled !== false && r.signal !== 'video').reduce((s, r) => s + (r.weight || 0), 0)} enabled non-video weight)`);

  const allRows = [];
  rows: for (const dir of opts.dirs) {
    if (!existsSync(dir)) { console.log(`\n== ${dir} (missing, skipped)`); continue rows; }
    const files = statSync(dir).isDirectory() ? [...walkJson(dir)] : [dir];
    const rows = [];
    let skipped = 0;
    let storedMismatch = 0;
    for (const f of files) {
      let j;
      try { j = JSON.parse(readFileSync(f, 'utf8')); } catch { skipped++; continue; }
      for (const rec of recordsFromJson(j)) {
        if (!rec || !Array.isArray(rec.rule_scores) || rec.rule_scores.length === 0) { skipped++; continue; }
        if (rec.status && rec.status !== 'done') { skipped++; continue; }
        const wc = inferredWordCount(rec, opts.wordCount);
        const oldAgg = oldAggregate({ rule_scores: rec.rule_scores, rubricRules, wordCount: wc });
        const newAgg = aggregate({ rule_scores: rec.rule_scores, rubricRules, wordCount: wc });
        if (Number.isFinite(rec.bluff_score) && rec.bluff_score !== oldAgg.bluff_score) storedMismatch++;
        const row = {
          source: dir,
          id: rec.id ?? path.basename(f, '.json'),
          label: rec.label ?? null,
          expected: rec.expected_access ?? rec.expect?.access ?? null,
          oldBluff: oldAgg.bluff_score, newBluff: newAgg.bluff_score,
          dBluff: Math.round((newAgg.bluff_score - oldAgg.bluff_score) * 10) / 10,
          dConf: Math.round((newAgg.confidence - oldAgg.confidence) * 1000) / 1000,
          oldVerdict: oldAgg.verdict, newVerdict: newAgg.verdict,
          oldAccess: accessFor(rec, oldAgg), newAccess: accessFor(rec, newAgg),
        };
        rows.push(row);
        allRows.push(row);
      }
    }
    console.log(`\n== ${dir} (${rows.length} replayed, ${skipped} skipped records, old-vs-stored bluff mismatches: ${storedMismatch})`);
    console.log('id | label | expected | old bluff/verdict/access | new bluff/verdict/access | dBluff dConf | flip');
    for (const r of rows) {
      console.log(`${r.id} | ${fmt(r.label)} | ${fmt(r.expected)} | ${r.oldBluff}/${r.oldVerdict}/${r.oldAccess} | ${r.newBluff}/${r.newVerdict}/${r.newAccess} | ${r.dBluff} ${r.dConf} | ${r.oldAccess !== r.newAccess ? 'FLIP' : '-'}`);
    }
    const s = summarize(rows);
    console.log(`summary ${dir}: n=${s.n} agreement old=${s.agreeOld} new=${s.agreeNew} AUC old=${fmt(s.aucOld)} new=${fmt(s.aucNew)} flips=${s.flips.length}${s.flips.length ? ` (${s.flips.map((f) => f.id).join(', ')})` : ''} max|dBluff|=${s.maxDelta}`);
  }

  const t = summarize(allRows);
  console.log(`\nTOTAL: n=${t.n} agreement old=${t.agreeOld} new=${t.agreeNew} AUC old=${fmt(t.aucOld)} new=${fmt(t.aucNew)} flips=${t.flips.length}${t.flips.length ? ` (${t.flips.map((f) => f.id).join(', ')})` : ''} max|dBluff|=${t.maxDelta}`);
  const aucDrop = t.aucOld !== null && t.aucNew !== null && t.aucNew < t.aucOld;
  console.log(`GATE (CR-17b ship iff no access flips and AUC does not drop): ${t.flips.length === 0 && !aucDrop ? 'PASS' : 'FAIL'}`);
}

main();
