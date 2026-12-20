import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseServerTiming, percentile } from './bench.mjs';

test('parseServerTiming + percentile', () => {
  assert.deepEqual(parseServerTiming('extract;dur=0, stt;dur=559, llm;dur=1905, total;dur=2450'), { extract: 0, stt: 559, llm: 1905, total: 2450 });
  assert.equal(percentile([10, 20, 30, 40], 50), 20);
  assert.equal(percentile([10, 20, 30, 40], 90), 40);
});
