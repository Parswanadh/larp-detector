import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeAi } from './ai-fake.js';

test('fake: function handlers receive args and results pass through; calls recorded', async () => {
  const fake = createFakeAi({
    transcribe: (call) => ({ text: `t:${call.filePath}`, languages: [], latency_ms: 5, model: 'gpt-transcribe' }),
    respond: async (call) => ({ text: '{}', json: { saw: call.input }, usage: { input_tokens: 1, output_tokens: 2 }, latency_ms: 3, model: call.model }),
  });
  const t = await fake.transcribe({ filePath: '/x.wav' });
  assert.equal(t.text, 't:/x.wav');
  const r = await fake.respond({ model: 'm', instructions: 'i', input: 'hello' });
  assert.deepEqual(r.json, { saw: 'hello' });
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[0].kind, 'transcribe');
  assert.equal(fake.calls[0].args.filePath, '/x.wav');
  assert.equal(fake.calls[1].kind, 'respond');
  assert.equal(fake.calls[1].args.model, 'm');
});

test('fake: static results returned for every call', async () => {
  const staticT = { text: 'fixed', languages: [{ code: 'en' }], latency_ms: 1, model: 'gpt-transcribe' };
  const fake = createFakeAi({ transcribe: staticT, respond: { text: 'x', json: null, usage: { input_tokens: 0, output_tokens: 0 }, latency_ms: 0, model: 'm' } });
  assert.deepEqual(await fake.transcribe({ filePath: 'a' }), staticT);
  assert.deepEqual(await fake.transcribe({ filePath: 'b' }), staticT);
  assert.equal(fake.calls.length, 2);
});

test('fake: throwing handler still records the call and propagates', async () => {
  const fake = createFakeAi({ respond: () => { throw new Error('nope'); } });
  await assert.rejects(fake.respond({ model: 'm', instructions: '', input: 'q' }), /nope/);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].kind, 'respond');
});

test('fake: no handlers -> sensible defaults, calls recorded', async () => {
  const fake = createFakeAi();
  assert.deepEqual(await fake.transcribe({ filePath: 'x.wav' }),
    { text: '', languages: [], latency_ms: 0, model: 'gpt-transcribe' });
  const r = await fake.respond({ model: 'gpt-6-luna', instructions: '', input: 'q', schema: { name: 's', schema: {} } });
  assert.deepEqual(r.json, {});
  assert.equal(r.model, 'gpt-6-luna');
  const r2 = await fake.respond({ model: 'm', instructions: '', input: 'q' });
  assert.equal(r2.json, null);
  assert.equal(fake.calls.length, 3);
});
