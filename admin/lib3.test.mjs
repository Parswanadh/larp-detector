// DOM-free checks of the admin-latency helpers in lib.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LATENCY_BUDGETS, budgetForStep, filterReports, formatMs, latencyStatus,
  maskId, normalizeBudgets, requiredFromThreshold, scoreFromBluff, sortLatencySteps,
} from './lib.js';

test('budgets mirror ops/latency-budgets.json', () => {
  assert.deepEqual({ ...LATENCY_BUDGETS.greeting_tts_first_byte_ms }, { p50: 1000, p90: 2000 });
  assert.deepEqual({ ...LATENCY_BUDGETS.topic_reply_ttfb_ms }, { p50: 2500, p90: 4000 });
  assert.deepEqual({ ...LATENCY_BUDGETS.verdict_text_ms }, { p50: 7000, p90: 11000 });
  assert.deepEqual({ ...LATENCY_BUDGETS.verdict_ttfb_ms }, { p50: 9000, p90: 13000 });
});

test('budgetForStep maps live step names, unknown steps (factcheck) render with no budget', () => {
  assert.equal(budgetForStep('tts_ttfb_greeting_ms')?.id, 'greeting_tts_first_byte_ms');
  assert.equal(budgetForStep('tts_ttfb_topic_reply_ms')?.id, 'topic_reply_ttfb_ms');
  assert.equal(budgetForStep('tts_ttfb_verdict_ms')?.id, 'verdict_ttfb_ms');
  assert.equal(budgetForStep('judge_total_ms')?.id, 'verdict_text_ms');
  assert.equal(budgetForStep('time_to_result_ms')?.id, 'verdict_text_ms');
  assert.equal(budgetForStep('session_create_ms'), null);
  assert.equal(budgetForStep('factcheck'), null); // renders automatically, just unbudgeted
  assert.equal(budgetForStep('factcheck_ms'), null);
  // exact key + server-supplied override (flat and nested shapes)
  assert.equal(budgetForStep('verdict_text_ms')?.p90, 11000);
  assert.equal(budgetForStep('factcheck', { factcheck: { p50: 1000, p90: 2000 } })?.p90, 2000);
  assert.equal(budgetForStep('factcheck_ms', { budgets: { factcheck: { p50: 500, p90: 900 } } })?.p90, 900);
  assert.deepEqual(normalizeBudgets(null), {});
  assert.deepEqual(normalizeBudgets({ budgets: { x: { p50: '10', p90: 20 } } }), { x: { p50: 10, p90: 20 } });
});

test('latencyStatus traffic light: ok / warn(p50 over) / bad(p90 over) / none', () => {
  const b = { p50: 1000, p90: 2000 };
  assert.equal(latencyStatus({ n: 5, p50: 500, p90: 1500 }, b), 'ok');
  assert.equal(latencyStatus({ n: 5, p50: 1200, p90: 1900 }, b), 'warn');
  assert.equal(latencyStatus({ n: 5, p50: 500, p90: 2100 }, b), 'bad');
  assert.equal(latencyStatus({ n: 5, p50: 5000, p90: 9000 }, b), 'bad');
  assert.equal(latencyStatus({ n: 0, p50: null, p90: null }, b), 'none');
  assert.equal(latencyStatus({ n: 5, p50: 1, p90: 2 }, null), 'none');
});

test('sortLatencySteps puts known steps first in pipeline order, unknowns alphabetical after', () => {
  assert.deepEqual(
    sortLatencySteps({ judge_total_ms: {}, factcheck: {}, session_create_ms: {}, zz_new: {}, aa_new: {} }),
    ['session_create_ms', 'factcheck', 'judge_total_ms', 'aa_new', 'zz_new'],
  );
  assert.deepEqual(sortLatencySteps(null), []);
});

test('formatMs / score / required / maskId / filterReports', () => {
  assert.equal(formatMs(850), '850 ms');
  assert.equal(formatMs(999.4), '999 ms');
  assert.equal(formatMs(2600), '2.6 s');
  assert.equal(formatMs(12340), '12.3 s');
  assert.equal(formatMs(null), '–');
  assert.equal(scoreFromBluff(12.4), 88);
  assert.equal(scoreFromBluff(120), 0);
  assert.equal(scoreFromBluff('x'), null);
  assert.equal(requiredFromThreshold(50), 50);
  assert.equal(requiredFromThreshold(0), null);
  assert.equal(maskId('abcdefghijklmnopqrstuv'), 'abcdef…stuv');
  assert.equal(maskId('short'), '•••');
  assert.equal(maskId(''), '–');
  const items = [{ access: 'granted' }, { access: 'denied' }];
  assert.equal(filterReports(items, 'granted').length, 1);
  assert.equal(filterReports(items, 'denied').length, 1);
  assert.equal(filterReports(items, 'all').length, 2);
  assert.equal(filterReports(items, 'bogus').length, 2);
});
