import { test } from 'node:test';
import assert from 'node:assert/strict';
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
  assert.equal(out.confidence, 1);
  assert.deepEqual(out.not_evaluated, ['vid', 'low', 'gone', 'mystery']);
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

test('aggregate: duplicate scores keep the first, values clamped', () => {
  const out = aggregate({
    rubricRules: [rule('a', 10)],
    rule_scores: [score('a', 2, 3), score('a', 0, 0)],
    wordCount: 100,
  });
  assert.equal(out.bluff_score, 100);
  assert.equal(out.confidence, 1);
});
