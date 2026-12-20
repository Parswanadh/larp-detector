import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { aggregate } from './aggregate.js';

const rule = (id, weight, signal = 'transcript') => ({ id, weight, signal });
const score = (rule_id, s, c) => ({ rule_id, score: s, confidence: c, reasoning: 'r' });

test('aggregate: hand-computed weighted bluff and confidence', () => {
  // a: w10 c1 s0.5 ; b: w10 c0.5 s1 -> bluff=100*(5+5)/(10+5)=66.7, conf=(10+5)/20=0.75
  const out = aggregate({
    rubricRules: [rule('a', 10), rule('b', 10)],
    rule_scores: [score('a', 0.5, 1), score('b', 1, 0.5)],
    wordCount: 120,
  });
  assert.equal(out.bluff_score, 66.7);
  assert.equal(out.confidence, 0.75);
  assert.equal(out.verdict, 'suspicious');
  assert.deepEqual(out.not_evaluated, []);
});

test('aggregate: band edges 25 / 50 / 75', () => {
  const mk = (s) =>
    aggregate({ rubricRules: [rule('a', 10)], rule_scores: [score('a', s, 1)], wordCount: 100 });
  assert.equal(mk(0.249).verdict, 'credible'); // 24.9
  assert.equal(mk(0.25).verdict, 'mixed'); // 25.0
  assert.equal(mk(0.499).verdict, 'mixed'); // 49.9
  assert.equal(mk(0.5).verdict, 'suspicious'); // 50.0
  assert.equal(mk(0.749).verdict, 'suspicious'); // 74.9
  assert.equal(mk(0.75).verdict, 'likely_larping'); // 75.0
  assert.equal(mk(0.149).bluff_score, 14.9);
  assert.equal(mk(0.15).bluff_score, 15);
});

test('aggregate: insufficient_data on few words or low confidence', () => {
  const few = aggregate({
    rubricRules: [rule('a', 10)],
    rule_scores: [score('a', 0.1, 1)],
    wordCount: 24,
  });
  assert.equal(few.verdict, 'insufficient_data');
  const lowConf = aggregate({
    rubricRules: [rule('a', 10)],
    rule_scores: [score('a', 0.1, 0.25)],
    wordCount: 200,
  });
  assert.equal(lowConf.confidence, 0.25);
  assert.equal(lowConf.verdict, 'insufficient_data');
  const exactly25Words = aggregate({
    rubricRules: [rule('a', 10)],
    rule_scores: [score('a', 0.1, 1)],
    wordCount: 25,
  });
  assert.equal(exactly25Words.verdict, 'credible');
});

test('aggregate: excludes video, unknown, low-confidence and missing rules', () => {
  const out = aggregate({
    rubricRules: [rule('a', 10), rule('vid', 5, 'video'), rule('low', 10), rule('gone', 10)],
    rule_scores: [
      score('a', 0.4, 1),
      score('vid', 1, 1),
      score('low', 1, 0.19),
      score('mystery', 1, 1),
    ],
    wordCount: 100,
  });
  assert.equal(out.bluff_score, 40);
  // CR-01: denominator = enabled non-video weight (a10+low10+gone10=30);
  // only a evaluated at c1 => 10/30 = 0.333 (was 1 under the old bug).
  assert.equal(out.confidence, 0.333);
  assert.equal(out.verdict, 'mixed'); // 0.333 >= 0.3, bluff 40
  assert.deepEqual(out.not_evaluated, ['vid', 'low', 'gone', 'mystery']);
});

test('aggregate CR-01: sparse evidence (1 of 10 scored) -> 0.1 / insufficient_data', () => {
  const rules = [rule('a', 10)];
  for (let i = 1; i < 10; i++) rules.push(rule('r' + i, 10));
  const out = aggregate({ rubricRules: rules, rule_scores: [score('a', 0, 1)], wordCount: 200 });
  // confidence = 10/100 = 0.1 < 0.3 => insufficient_data (=> denied/too_quiet via decide)
  assert.equal(out.confidence, 0.1);
  assert.equal(out.bluff_score, 0);
  assert.equal(out.verdict, 'insufficient_data');
  assert.equal(out.not_evaluated.length, 9);
});

test('aggregate hand-verified edges (PRD §8a formula)', () => {
  // (a) zero enabled rules: no denominator -> 0 / 0 / insufficient_data
  const zero = aggregate({ rubricRules: [], rule_scores: [], wordCount: 500 });
  assert.equal(zero.bluff_score, 0);
  assert.equal(zero.confidence, 0);
  assert.equal(zero.verdict, 'insufficient_data');
  assert.deepEqual(zero.not_evaluated, []);
  // disabled-only also has zero denominator (enabled:false excluded)
  const disabledOnly = aggregate({
    rubricRules: [{ id: 'd', weight: 10, signal: 'transcript', enabled: false }],
    rule_scores: [score('d', 1, 1)],
    wordCount: 500,
  });
  assert.equal(disabledOnly.confidence, 0);
  assert.equal(disabledOnly.verdict, 'insufficient_data');
  assert.deepEqual(disabledOnly.not_evaluated, ['d']);
});

test('aggregate hand-verified: all video -> 0 / insufficient_data', () => {
  const out = aggregate({
    rubricRules: [rule('v1', 10, 'video'), rule('v2', 5, 'video')],
    rule_scores: [score('v1', 1, 1), score('v2', 0, 1)],
    wordCount: 500,
  });
  assert.equal(out.bluff_score, 0);
  assert.equal(out.confidence, 0);
  assert.equal(out.verdict, 'insufficient_data');
  assert.deepEqual(out.not_evaluated, ['v1', 'v2']);
});

test('aggregate hand-verified: all conf<0.2 -> numerator 0, confidence 0', () => {
  // a w10 c0.19, b w30 c0.1: both excluded => Σwc=0, Σw=40 => conf 0
  const out = aggregate({
    rubricRules: [rule('a', 10), rule('b', 30)],
    rule_scores: [score('a', 1, 0.19), score('b', 1, 0.1)],
    wordCount: 500,
  });
  assert.equal(out.bluff_score, 0);
  assert.equal(out.confidence, 0);
  assert.equal(out.verdict, 'insufficient_data');
  assert.deepEqual(out.not_evaluated, ['a', 'b']);
});

test('aggregate hand-verified: weights unequal + one missing rule', () => {
  // a w30 c0.5 s0.8 ; b w10 c1 s0.2 ; c w60 missing
  // Σwcs = 30*.5*.8 + 10*1*.2 = 12+2 = 14 ; Σwc = 15+10 = 25
  // bluff = 100*14/25 = 56.0 ; conf = 25/(30+10+60)=0.25 <0.3 => insufficient_data
  const out = aggregate({
    rubricRules: [rule('a', 30), rule('b', 10), rule('c', 60)],
    rule_scores: [score('a', 0.8, 0.5), score('b', 0.2, 1)],
    wordCount: 300,
  });
  assert.equal(out.bluff_score, 56);
  assert.equal(out.confidence, 0.25);
  assert.equal(out.verdict, 'insufficient_data');
  assert.deepEqual(out.not_evaluated, ['c']);
});

test('aggregate hand-verified: single dominant rule', () => {
  // big w90 c1 s1 ; small w10 c1 s0 => Σwcs=90, Σwc=100, Σw=100
  // bluff=90, conf=1.0 => likely_larping
  const dominant = aggregate({
    rubricRules: [rule('big', 90), rule('small', 10)],
    rule_scores: [score('big', 1, 1), score('small', 0, 1)],
    wordCount: 300,
  });
  assert.equal(dominant.bluff_score, 90);
  assert.equal(dominant.confidence, 1);
  assert.equal(dominant.verdict, 'likely_larping');
  // same dominant rule alone scored, 9 small rules missing:
  // conf = 90/(90+9*10)=90/180=0.5, bluff 0 => credible (weight, not count, drives confidence)
  const rules = [rule('big', 90)];
  for (let i = 0; i < 9; i++) rules.push(rule('s' + i, 10));
  const sparse = aggregate({ rubricRules: rules, rule_scores: [score('big', 0, 1)], wordCount: 300 });
  assert.equal(sparse.confidence, 0.5);
  assert.equal(sparse.bluff_score, 0);
  assert.equal(sparse.verdict, 'credible');
});

test('aggregate CR-01 sanity: default rubric full run stays >= 0.6', () => {
  const seed = JSON.parse(readFileSync(new URL('../../contracts/default-rules.json', import.meta.url), 'utf8'));
  const enabled = seed.rules.filter((r) => r.enabled && r.signal !== 'video');
  assert.equal(enabled.reduce((s, r) => s + r.weight, 0), 105); // 95 transcript + 10 audio
  // Simulate a complete run after rules.js caps audio confidence at 0.5:
  // transcript c=0.9, audio c=0.5, all scores 0.2
  // Σwc = 95*0.9 + 10*0.5 = 90.5 ; conf = 90.5/105 = 0.862 ; bluff = 20
  const scores = enabled.map((r) => score(r.id, 0.2, r.signal === 'audio' ? 0.5 : 0.9));
  const out = aggregate({ rubricRules: enabled, rule_scores: scores, wordCount: 300 });
  assert.equal(out.confidence, 0.862);
  assert.ok(out.confidence >= 0.6);
  assert.equal(out.bluff_score, 20);
  assert.equal(out.verdict, 'credible');
  assert.deepEqual(out.not_evaluated, []);
});

test('aggregate: nothing evaluated -> 0 / insufficient_data', () => {
  const out = aggregate({
    rubricRules: [rule('vid', 5, 'video')],
    rule_scores: [score('vid', 1, 1)],
    wordCount: 500,
  });
  assert.equal(out.bluff_score, 0);
  assert.equal(out.confidence, 0);
  assert.equal(out.verdict, 'insufficient_data');
  assert.deepEqual(out.not_evaluated, ['vid']);
});

test('aggregate CR-17a: low-confidence FIRST duplicate blocks later valid score', () => {
  const out = aggregate({
    rubricRules: [rule('a', 10)],
    rule_scores: [score('a', 0, 0.1), score('a', 1, 1)],
    wordCount: 100,
  });
  assert.equal(out.bluff_score, 0);
  assert.equal(out.confidence, 0);
  assert.deepEqual(out.not_evaluated, ['a']);
});

test('aggregate CR-17b: zero-claim factual sentinel (s0 c0.2) does not count as evaluated', () => {
  const out = aggregate({
    rubricRules: [rule('a', 10), rule('factual-errors', 20)],
    rule_scores: [score('a', 1, 1), score('factual-errors', 0, 0.2)],
    wordCount: 100,
  });
  // sentinel excluded: only a counts (bluff 100, conf 10/30)
  assert.equal(out.bluff_score, 100);
  assert.equal(out.confidence, 0.333);
  assert.deepEqual(out.not_evaluated, ['factual-errors']);
  // a factual score with score > 0 at confidence 0.2 is not the sentinel and counts
  const counted = aggregate({
    rubricRules: [rule('a', 10), rule('factual-errors', 20)],
    rule_scores: [score('a', 1, 1), score('factual-errors', 0.5, 0.2)],
    wordCount: 100,
  });
  assert.equal(counted.bluff_score, 85.7);
  assert.equal(counted.confidence, 0.467);
  assert.deepEqual(counted.not_evaluated, []);
});

test('aggregate: duplicate scores keep the first, values clamped', () => {
  const out = aggregate({
    rubricRules: [rule('a', 10)],
    rule_scores: [score('a', 2, 3), score('a', 0, 0)],
    wordCount: 100,
  });
  assert.equal(out.bluff_score, 100);
  assert.equal(out.confidence, 1);
});
