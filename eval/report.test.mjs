import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeSummary, renderMarkdown } from './lib/report-core.mjs';
import { percentile, aucPairwise, median } from './lib/stats.mjs';
import { estimateCost, requiresYes } from './lib/cost.mjs';

function res(id, label, expected, access, score, extra = {}) {
  return {
    id, label, expected_access: expected, status: 'done', access, bluff_score: score,
    verdict: access === 'granted' ? 'credible' : 'likely_larping', confidence: 0.8,
    timings_ms: { total: extra.latency ?? 1000 }, usage: { input_tokens: 100, output_tokens: 50, audio_seconds: 60 },
    rule_scores: extra.rules || [{ rule_id: 'rule-a', score: extra.ruleA ?? 0.1 }, { rule_id: 'rule-b', score: extra.ruleB ?? 0.2 }],
    claim_checks: extra.claims || [], injection: { detected: !!extra.injection }, duration_s: 60,
  };
}

const fixture = [
  res('g1', 'genuine', 'granted', 'granted', 10, { ruleA: 0.1, latency: 1000 }),
  res('g2', 'genuine', 'granted', 'granted', 20, { ruleA: 0.3, latency: 2000 }),
  res('g3', 'genuine', 'granted', 'denied', 60, { ruleA: 0.5, latency: 3000, injection: true }),
  res('p1', 'parody', 'denied', 'denied', 80, { ruleA: 0.9, latency: 4000, claims: [{ verdict: 'implausible' }, { verdict: 'supported' }] }),
  res('p2', 'parody', 'denied', 'denied', 90, { ruleA: 0.8, latency: 5000, claims: [{ verdict: 'contradicted' }] }),
  res('e1', 'edge', 'either', 'granted', 50, { latency: 6000 }),
  { id: 'u1', label: 'genuine', expected_access: 'granted', status: 'unavailable', reason: 'unavailable/private' },
];

test('stats: percentiles + median nearest-rank', () => {
  assert.equal(percentile([1000, 2000, 3000, 4000, 5000, 6000], 50), 3000);
  assert.equal(percentile([1000, 2000, 3000, 4000, 5000, 6000], 90), 6000);
  assert.equal(percentile([], 50), null);
  assert.equal(median([10, 20]), 15);
});

test('stats: AUC pairwise with ties', () => {
  assert.equal(aucPairwise([80, 90], [10, 20, 60]), 1);
  assert.equal(aucPairwise([50], [50]), 0.5);
  assert.equal(aucPairwise([10], [90]), 0);
  assert.equal(aucPairwise([], [1]), null);
});

test('report: agreement, separation, confusion, rules, claims, injection, latency', () => {
  const s = computeSummary(fixture, []);
  assert.equal(s.total_items, 7);
  assert.equal(s.done_items, 6);
  assert.equal(s.per_label_counts.genuine, 4); // incl unavailable u1
  // agreement: expected items = g1,g2,g3,p1,p2 (e1 either excluded, u1 not done)
  assert.equal(s.agreement.n_expected, 5);
  assert.equal(s.agreement.n_agree, 4);
  assert.ok(Math.abs(s.agreement.rate - 0.8) < 1e-9);
  assert.deepEqual(s.agreement.either_ids, ['e1']);
  assert.equal(s.agreement.by_label.genuine.rate, 2 / 3);
  assert.equal(s.agreement.by_label.parody.rate, 1);
  // bluff stats
  assert.equal(s.bluff_by_label.genuine.mean, 30);
  assert.equal(s.bluff_by_label.genuine.median, 20);
  assert.equal(s.bluff_by_label.parody.max, 90);
  // separation
  assert.equal(s.separation.mean_difference_parody_minus_genuine, 85 - 30);
  assert.equal(s.separation.auc_parody_vs_genuine, 1);
  // confusion
  assert.equal(s.confusion_expected_vs_got.granted.granted, 2);
  assert.equal(s.confusion_expected_vs_got.granted.denied, 1);
  assert.equal(s.confusion_expected_vs_got.either.granted, 1);
  assert.equal(s.label_vs_access.genuine.denied, 1);
  // rules discriminate: rule-a mean genuine 0.3, parody 0.85
  assert.ok(Math.abs(s.rules['rule-a'].perLabel.genuine.mean - 0.3) < 1e-9);
  assert.ok(Math.abs(s.rules['rule-a'].perLabel.parody.mean - 0.85) < 1e-9);
  assert.equal(s.discriminating_rules[0], 'rule-a');
  // claims
  assert.equal(s.claim_verdicts_by_label.parody.implausible, 1);
  assert.equal(s.claim_verdicts_by_label.parody.contradicted, 1);
  // injection false positive: g3 genuine
  assert.deepEqual(s.injection.false_positive_ids, ['g3']);
  // latency done items: 1000..6000 -> p50 3000 p90 6000 max 6000
  assert.equal(s.latency_ms.p50, 3000);
  assert.equal(s.latency_ms.p90, 6000);
  assert.equal(s.latency_ms.max, 6000);
  // tokens/cost
  assert.equal(s.tokens.input_total, 600);
  assert.equal(s.tokens.per_clip.input, 100);
  assert.ok(s.cost.measured_transcription_usd_estimate > 0);
  // disagreements + unavailable
  assert.deepEqual(s.disagreements.map((d) => d.id), ['g3']);
  assert.equal(s.disagreements[0].expected, 'granted');
  assert.equal(s.unavailable_or_failed[0].id, 'u1');
});

test('report: markdown has limitations, ids only, no honesty claims about people', () => {
  const md = renderMarkdown(computeSummary(fixture, []));
  assert.match(md, /Limitations/);
  assert.match(md, /parody is not real bluffing/);
  assert.match(md, /detector-versus-label agreement/);
  assert.match(md, /g3/);
  assert.doesNotMatch(md, /is lying|is a liar|dishonest person|genuinely honest/i);
});

test('cost: estimate + gate', () => {
  const items = Array.from({ length: 2 }, () => ({ start: 0, end: 60 }));
  const est = estimateCost(items);
  assert.equal(est.clips, 2);
  assert.ok(Math.abs(est.transcribeUsd - 2 * 0.0045) < 1e-9);
  assert.ok(Math.abs(est.totalUsd - (2 * 0.0045 + 0.02)) < 1e-9);
  assert.equal(requiresYes({ items }), false);
  const big = Array.from({ length: 31 }, () => ({ start: 0, end: 60 }));
  assert.equal(requiresYes({ items: big }), true);
  const pricey = Array.from({ length: 20 }, () => ({ start: 0, end: 150 }));
  // 20*(2.5min*0.0045 + 0.01)=20*0.02125=0.425 -> not gated by $; make >$1:
  const pricey2 = Array.from({ length: 60 }, () => ({ start: 0, end: 150 }));
  assert.equal(requiresYes({ items: pricey2 }), true);
  assert.ok(requiresYes({ estimate: pricey2.length ? estimateCost(pricey2) : null }));
  assert.equal(requiresYes({ items: pricey }), false);
});
