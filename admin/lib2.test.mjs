import test from 'node:test';
import assert from 'node:assert/strict';
import { TEMPLATE_BANDS, countTemplates, formatPercent01, linesToText, parseLines, validateScenario, validateThreshold } from './lib.js';

test('threshold 1-99 integer', () => {
  assert.equal(validateThreshold(1), null); assert.equal(validateThreshold(99), null); assert.equal(validateThreshold(50), null);
  assert.notEqual(validateThreshold(0), null); assert.notEqual(validateThreshold(100), null);
  assert.notEqual(validateThreshold(1.5), null); assert.notEqual(validateThreshold('50'), null);
});
test('parseLines trims and drops blanks', () => {
  assert.deepEqual(parseLines(' a \n\n b\r\n c '), ['a', 'b', 'c']);
  assert.equal(linesToText(['a', 'b']), 'a\nb');
  assert.equal(countTemplates({ granted: ['x', 'y'], denied: ['z'] }), 3);
  assert.equal(formatPercent01(0.74), '74%');
});
const goodScenario = () => ({
  name: 'Velvet Rope', mission: 'Talk like an expert.', enabled: true, character_card: null,
  script: { intro: 'Halt.', ask_topic: "What's your topic?", start_larp: 'Start LARPing about {topic}.', thinking: 'Hmm.', judging_lines: ['One…', 'Two…'] },
  templates: Object.fromEntries(TEMPLATE_BANDS.map((b) => [b, [`Line about {topic} for ${b}`]])),
});
test('validateScenario mirrors server character_card rules (found by real-server QA)', () => {
  const partial = goodScenario(); partial.character_card = { name: 'Only a name', invitation: '', reason: '', facts: [] };
  const errs = validateScenario(partial).map((e) => e.field);
  assert.ok(errs.includes('character_card.invitation'), errs.join(','));
  assert.ok(errs.includes('character_card.reason'), errs.join(','));
  assert.ok(errs.includes('character_card.facts'), errs.join(','));
  assert.ok(!errs.includes('character_card.name'), errs.join(','));
  const goodCc = goodScenario(); goodCc.character_card = { name: 'Ada', invitation: 'Come in', reason: 'You were invited', facts: ['likes tea'] };
  assert.deepEqual(validateScenario(goodCc), []);
  const tooMany = goodScenario(); tooMany.character_card = { name: 'Ada', invitation: 'Come in', reason: 'Invited', facts: Array(11).fill('x') };
  assert.ok(validateScenario(tooMany).some((e) => e.field === 'character_card.facts'));
});
test('validateScenario accepts good, rejects missing {topic} and band counts', () => {
  assert.deepEqual(validateScenario(goodScenario()), []);
  const bad = goodScenario(); bad.script.start_larp = 'Start LARPing.';
  assert.ok(validateScenario(bad).some((e) => e.field === 'script.start_larp'));
  const bad2 = goodScenario(); bad2.templates.granted = ['1', '2', '3', '4', '5', '6'];
  assert.ok(validateScenario(bad2).some((e) => e.field === 'templates.granted'));
  const bad3 = goodScenario(); bad3.script.judging_lines = ['only'];
  assert.ok(validateScenario(bad3).some((e) => e.field === 'script.judging_lines'));
  const bad4 = goodScenario(); delete bad4.templates.injection;
  assert.ok(validateScenario(bad4).some((e) => e.field === 'templates.injection'));
});
