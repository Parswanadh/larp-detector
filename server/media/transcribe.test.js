import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { transcribeClip, DEFAULT_TRANSCRIBE_PROMPT } from './transcribe.js';

/** Inline fake AI (mirrors the documented `ai.transcribe` shape; no import from server/lib). */
function fakeAi(result) {
  const calls = [];
  return {
    calls,
    async transcribe(args) {
      calls.push(args);
      return typeof result === 'function' ? result(args) : result;
    },
  };
}

describe('transcribeClip', () => {
  test('default prompt asks for verbatim transcript keeping fillers/repetitions/false starts', async () => {
    const ai = fakeAi({ text: '  um hello uh world like  ', latency_ms: 42, model: 'fake-model' });
    const result = await transcribeClip({ ai, filePath: '/tmp/clip.ogg' });

    assert.equal(ai.calls.length, 1);
    assert.equal(ai.calls[0].filePath, '/tmp/clip.ogg');
    const prompt = ai.calls[0].prompt;
    assert.equal(typeof prompt, 'string');
    assert.match(prompt, /verbatim/i);
    assert.match(prompt, /filler/i);
    assert.match(prompt, /um/i);
    assert.match(prompt, /uh/i);
    assert.match(prompt, /like/i);
    assert.match(prompt, /repetition/i);
    assert.match(prompt, /false start/i);
    // The exported default is the same prompt used when none is supplied.
    assert.equal(prompt, DEFAULT_TRANSCRIBE_PROMPT);

    assert.equal(result.text, 'um hello uh world like');
    assert.equal(result.word_count, 5);
    assert.equal(result.latency_ms, 42);
  });

  test('custom prompt is passed through', async () => {
    const ai = fakeAi({ text: 'hello', latency_ms: 7 });
    const result = await transcribeClip({ ai, filePath: '/tmp/a.ogg', prompt: 'custom prompt here' });
    assert.equal(ai.calls[0].prompt, 'custom prompt here');
    assert.equal(result.text, 'hello');
    assert.equal(result.word_count, 1);
    assert.equal(result.latency_ms, 7);
  });

  test('latency_ms is measured when the ai result does not provide it', async () => {
    const ai = fakeAi({ text: 'one two three' });
    const result = await transcribeClip({ ai, filePath: '/tmp/a.ogg' });
    assert.equal(result.word_count, 3);
    assert.equal(typeof result.latency_ms, 'number');
    assert.ok(result.latency_ms >= 0);
  });

  test('empty / whitespace transcript -> word_count 0', async () => {
    const ai = fakeAi({ text: '   ', latency_ms: 3 });
    const result = await transcribeClip({ ai, filePath: '/tmp/a.ogg' });
    assert.equal(result.text, '');
    assert.equal(result.word_count, 0);
    assert.equal(result.latency_ms, 3);
  });

  test('missing ai.transcribe -> throws', async () => {
    await assert.rejects(transcribeClip({ ai: {}, filePath: '/tmp/a.ogg' }), TypeError);
    await assert.rejects(transcribeClip({ filePath: '/tmp/a.ogg' }), TypeError);
  });

  test('missing filePath -> throws', async () => {
    const ai = fakeAi({ text: 'x' });
    await assert.rejects(transcribeClip({ ai }), TypeError);
  });
});
