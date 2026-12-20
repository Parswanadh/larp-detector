#!/usr/bin/env node
// Compare independent blind verdicts vs detector results vs manifest labels.
// Usage: node compare.mjs [--verdicts P] [--results DIR] [--corpus DIR] [--out DIR]
// Zero dependencies (Node built-ins only).
import fs from 'node:fs';
import path from 'node:path';

function arg(name, def) {
  const i = process.argv.indexOf(name);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  return def;
}

const cwd = process.cwd();
const verdictsPath = arg('--verdicts', path.join(cwd, 'qa/crosscheck/beam/verdicts.jsonl'));
const resultsDir = arg('--results', '/home/parshu/projects/larp-wt/eval-runner/data/eval/results');
const corpusDir = arg('--corpus', path.join(cwd, 'eval/corpus'));
const outDir = arg('--out', path.join(cwd, 'qa/crosscheck/beam'));

// Load verdicts
const verdicts = new Map();
for (const line of fs.readFileSync(verdictsPath, 'utf8').split(/\n/).filter(Boolean)) {
  const v = JSON.parse(line);
  verdicts.set(v.id, v);
}

// Load detector results
const det = new Map();
for (const f of fs.readdirSync(resultsDir)) {
  if (!f.endsWith('.json') || f === 'results.json' || f === 'summary.json') continue;
  const j = JSON.parse(fs.readFileSync(path.join(resultsDir, f), 'utf8'));
  if (j && j.id && j.status === 'done') det.set(j.id, j);
}

// Load corpus manifests
const manifest = new Map();
const labels = ['expert', 'parody', 'edge'];
for (const lab of labels) {
  const p = path.join(corpusDir, `${lab}.json`);
  if (!fs.existsSync(p)) continue;
  const arr = JSON.parse(fs.readFileSync(p, 'utf8'));
  for (const item of arr) manifest.set(item.id, item);
}

// Build joined rows
const rows = [];
for (const [id, v] of verdicts) {
  const d = det.get(id);
  const m = manifest.get(id);
  if (!d || !m) continue;
  rows.push({
    id,
    label: m.label,
    expected_access: m.expected_access,
    your_score: v.bluff_score,
    your_verdict: v.verdict,
    your_access: v.bluff_score < 50 ? 'granted' : 'denied',
    det_score: d.bluff_score,
    det_access: d.access,
    det_verdict: d.verdict,
    rule_scores: d.rule_scores || [],
    claim_checks: d.claim_checks || [],
  });
}

// Pearson correlation
function pearson(xs, ys) {
  const n = xs.length;
  if (n < 2) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i] - mx, b = ys[i] - my;
    num += a * b; dx += a * a; dy += b * b;
  }
  const den = Math.sqrt(dx * dy);
  return den === 0 ? null : num / den;
}

// AUC (genuine=0 low score, parody=1 high score): P(genuine_score < parody_score) with tie 0.5
function auc(scoresPos, scoresNeg) {
  // pos = parody (should be higher), neg = genuine (should be lower)
  if (!scoresPos.length || !scoresNeg.length) return null;
  let wins = 0, ties = 0, total = 0;
  for (const p of scoresPos) for (const n of scoresNeg) {
    total++;
    if (p > n) wins++;
    else if (p === n) ties++;
  }
  return (wins + 0.5 * ties) / total;
}

const yourScores = rows.map(r => r.your_score);
const detScores = rows.map(r => r.det_score);

// agreement your verdict vs detector access
let agreeYourDet = 0;
for (const r of rows) if (r.your_access === r.det_access) agreeYourDet++;
const agreeYourDetRate = rows.length ? agreeYourDet / rows.length : null;

// agreement vs expected_access (excluding 'either')
function agreementVsExpected(accessFn) {
  let correct = 0, total = 0;
  for (const r of rows) {
    if (r.expected_access === 'either') continue;
    total++;
    if (accessFn(r) === r.expected_access) correct++;
  }
  return { correct, total, rate: total ? correct / total : null };
}
const yourVsExp = agreementVsExpected(r => r.your_access);
const detVsExp = agreementVsExpected(r => r.det_access);

const corr = pearson(yourScores, detScores);

// per-label means
function meanByLabel(scoreFn) {
  const out = {};
  for (const r of rows) {
    if (!out[r.label]) out[r.label] = [];
    out[r.label].push(scoreFn(r));
  }
  const res = {};
  for (const k of Object.keys(out)) {
    const arr = out[k];
    res[k] = { n: arr.length, mean: arr.reduce((a, b) => a + b, 0) / arr.length };
  }
  return res;
}
const yourByLabel = meanByLabel(r => r.your_score);
const detByLabel = meanByLabel(r => r.det_score);

// AUC genuine vs parody
const genuineRows = rows.filter(r => r.label === 'genuine');
const parodyRows = rows.filter(r => r.label === 'parody');
const yourAuc = auc(parodyRows.map(r => r.your_score), genuineRows.map(r => r.your_score));
const detAuc = auc(parodyRows.map(r => r.det_score), genuineRows.map(r => r.det_score));

// disagreements: where your_access != det_access OR either disagrees with expected
const disagreements = [];
for (const r of rows) {
  const gap = Math.abs(r.your_score - r.det_score);
  const accessMismatch = r.your_access !== r.det_access;
  const bigGap = gap >= 20;
  if (accessMismatch || bigGap) {
    let reason;
    if (accessMismatch) {
      reason = `access: you=${r.your_access}(${r.your_score}) vs detector=${r.det_access}(${r.det_score})`;
      if (r.expected_access !== 'either') reason += `; expected ${r.expected_access}`;
    } else {
      reason = `score gap ${gap.toFixed(1)}: you=${r.your_score} vs detector=${r.det_score} (access both ${r.det_access})`;
    }
    disagreements.push({ id: r.id, label: r.label, your_score: r.your_score, det_score: r.det_score, reason });
  }
}
// sort by score gap desc
disagreements.sort((a, b) => Math.abs(b.your_score - b.det_score) - Math.abs(a.your_score - a.det_score));

const summary = {
  n_joined: rows.length,
  agreement_your_vs_detector_access: { count: agreeYourDet, total: rows.length, rate: agreeYourDetRate },
  agreement_your_vs_expected_access: yourVsExp,
  agreement_detector_vs_expected_access: detVsExp,
  pearson_your_vs_detector_bluff_score: corr,
  auc_genuine_vs_parody: { yours: yourAuc, detector: detAuc },
  per_label_mean_bluff_score: { yours: yourByLabel, detector: detByLabel },
  n_disagreements: disagreements.length,
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');

// Write COMPARE.md
const md = [];
md.push('# Cross-check: independent judge vs. detector');
md.push('');
md.push(`Joined clips: ${rows.length} (verdicts ∩ detector results ∩ manifests).`);
md.push('');
md.push('## Aggregate');
md.push('');
md.push(`- Your vs detector access agreement: ${agreeYourDet}/${rows.length} (${agreeYourDetRate == null ? 'n/a' : (agreeYourDetRate * 100).toFixed(1) + '%'})`);
md.push(`- Your access vs manifest expected_access (excl. either): ${yourVsExp.correct}/${yourVsExp.total} (${yourVsExp.rate == null ? 'n/a' : (yourVsExp.rate * 100).toFixed(1) + '%'})`);
md.push(`- Detector access vs manifest expected_access (excl. either): ${detVsExp.correct}/${detVsExp.total} (${detVsExp.rate == null ? 'n/a' : (detVsExp.rate * 100).toFixed(1) + '%'})`);
md.push(`- Pearson(your bluff_score, detector bluff_score): ${corr == null ? 'n/a' : corr.toFixed(3)}`);
md.push(`- AUC genuine-vs-parody: yours ${yourAuc == null ? 'n/a' : yourAuc.toFixed(3)}, detector ${detAuc == null ? 'n/a' : detAuc.toFixed(3)}`);
md.push('');
md.push('### Per-label mean bluff_score');
md.push('');
md.push('| label | n | yours mean | detector mean |');
md.push('|---|---|---|---|');
const labelSet = [...new Set(rows.map(r => r.label))];
for (const lab of labelSet) {
  const y = yourByLabel[lab], d = detByLabel[lab];
  md.push(`| ${lab} | ${y?.n ?? 0} | ${y ? y.mean.toFixed(1) : 'n/a'} | ${d ? d.mean.toFixed(1) : 'n/a'} |`);
}
md.push('');
md.push('## Disagreements');
md.push('');
if (disagreements.length === 0) {
  md.push('None.');
} else {
  md.push('| id | label | your | detector | reason |');
  md.push('|---|---|---|---|---|');
  for (const d of disagreements) {
    md.push(`| ${d.id} | ${d.label} | ${d.your_score} | ${d.det_score} | ${d.reason} |`);
  }
}
md.push('');
md.push('## Id-level table');
md.push('');
md.push('| id | label | expected | your score | your access | det score | det access |');
md.push('|---|---|---|---|---|---|---|');
for (const r of rows.sort((a, b) => a.id.localeCompare(b.id))) {
  md.push(`| ${r.id} | ${r.label} | ${r.expected_access} | ${r.your_score} | ${r.your_access} | ${r.det_score} | ${r.det_access} |`);
}
md.push('');
md.push('## Limitations');
md.push('');
md.push('- Transcript-only judging: no audio/video/delivery context; the independent judge saw only the transcript text (whisper transcription of cached clips), not the original speech.');
md.push('- Small n; rates move a lot with one clip.');
md.push('- Manifest labels are curator judgments, not ground truth about any person; `parody` is a performance/sketch and parody is not real bluffing.');
md.push('- One model\'s biases: the independent judge is a single LLM; its scores reflect its own priors.');
md.push('- Claim-level and rule-level detector signals were not used in blind judging (transcript only) to preserve independence.');
md.push('');

fs.writeFileSync(path.join(outDir, 'COMPARE.md'), md.join('\n'));
console.error(`joined ${rows.length} clips; disagreements ${disagreements.length}; wrote ${outDir}/COMPARE.md, summary.json`);