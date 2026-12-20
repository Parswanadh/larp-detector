import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAi, AiError } from './ai.js';

function jsonRes(obj, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}
function fast(opts = {}) {
  return createAi({ apiKey: 'sk-test', backoffMs: 1, randomImpl: () => 0, ...opts });
}

test('AiError carries code/status/retryable and works with object arg', () => {
  const e = new AiError('boom', { code: 'x', status: 429, retryable: true });
  assert.ok(e instanceof Error);
  assert.equal(e.code, 'x'); assert.equal(e.status, 429); assert.equal(e.retryable, true);
  const e2 = new AiError({ code: 'y', message: 'hi' });
  assert.equal(e2.message, 'hi'); assert.equal(e2.code, 'y'); assert.equal(e2.status, null);
});

test('respond without schema: posts correct body, reads output[].content[].text + usage', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) };
    return jsonRes({
      model: 'gpt-6-luna', status: 'completed',
      output: [{ type: 'reasoning', content: [] }, { type: 'message', content: [{ type: 'output_text', text: 'hello there' }] }],
      usage: { input_tokens: 11, output_tokens: 7 },
    });
  };
  const ai = fast({ fetchImpl });
  const r = await ai.respond({
    model: 'gpt-6-luna', instructions: 'Be brief.', input: 'Say hi',
    reasoning_effort: 'none', max_output_tokens: 50, service_tier: 'default',
  });
  assert.equal(r.text, 'hello there');
  assert.equal(r.json, null);
  assert.deepEqual(r.usage, { input_tokens: 11, output_tokens: 7 });
  assert.equal(r.model, 'gpt-6-luna');
  assert.equal(typeof r.latency_ms, 'number'); assert.ok(r.latency_ms >= 0);
  assert.equal(seen.url, 'https://api.openai.com/v1/responses');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers.Authorization, 'Bearer sk-test');
  assert.equal(seen.init.headers['Content-Type'], 'application/json');
  assert.equal(seen.body.model, 'gpt-6-luna');
  assert.equal(seen.body.instructions, 'Be brief.');
  assert.equal(seen.body.input, 'Say hi');
  assert.deepEqual(seen.body.reasoning, { effort: 'none' });
  assert.equal(seen.body.max_output_tokens, 50);
  assert.equal(seen.body.service_tier, 'default');
  assert.equal(seen.body.text, undefined);
});

test('respond with schema: strict json_schema format and parsed json', async () => {
  const schema = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'], additionalProperties: false,
  };
  let body;
  const fetchImpl = async (_url, init) => {
    body = JSON.parse(init.body);
    return jsonRes({ model: 'm', output_text: JSON.stringify({ answer: '42' }), usage: { input_tokens: 3, output_tokens: 2 } });
  };
  const r = await fast({ fetchImpl }).respond({
    model: 'm', instructions: 'i', input: 'q', schema: { name: 'smoke', schema },
  });
  assert.deepEqual(r.json, { answer: '42' });
  assert.deepEqual(body.text, { format: { type: 'json_schema', name: 'smoke', schema, strict: true } });
});

test('respond: output_text preferred; bad JSON with schema -> AiError bad_json, no retry', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonRes({ model: 'm', output_text: 'not json', usage: {} }); };
  const schema = { type: 'object', properties: {}, required: [], additionalProperties: false };
  await assert.rejects(
    fast({ fetchImpl, retries: 2 }).respond({ model: 'm', instructions: 'i', input: 'q', schema: { name: 's', schema } }),
    (e) => e instanceof AiError && e.code === 'bad_json' && e.retryable === false,
  );
  assert.equal(calls, 1);
});

test('respond: 400 is not retried, surfaces code/status', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonRes({ error: { code: 'invalid_request', message: 'bad' } }, { status: 400 }); };
  await assert.rejects(
    fast({ fetchImpl, retries: 2 }).respond({ model: 'm', instructions: '', input: 'q' }),
    (e) => e instanceof AiError && e.status === 400 && e.retryable === false && e.code === 'invalid_request',
  );
  assert.equal(calls, 1);
});

test('respond: 429 with Retry-After 0 then success (retried)', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) return jsonRes({ error: { code: 'rate_limited', message: 'slow down' } }, { status: 429, headers: { 'Retry-After': '0' } });
    return jsonRes({ model: 'm', output_text: 'ok', usage: { input_tokens: 1, output_tokens: 1 } });
  };
  const r = await fast({ fetchImpl, retries: 2 }).respond({ model: 'm', instructions: '', input: 'q' });
  assert.equal(r.text, 'ok'); assert.equal(calls, 2);
});

test('respond: persistent 500 exhausts retries with retryable AiError', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonRes({ error: { message: 'boom' } }, { status: 500 }); };
  await assert.rejects(
    fast({ fetchImpl, retries: 2 }).respond({ model: 'm', instructions: '', input: 'q' }),
    (e) => e.code === 'http_500' && e.status === 500 && e.retryable === true,
  );
  assert.equal(calls, 3);
});

test('respond: network error retried then succeeds', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls === 1) throw new TypeError('fetch failed');
    return jsonRes({ model: 'm', output_text: 'back', usage: {} });
  };
  const r = await fast({ fetchImpl, retries: 1 }).respond({ model: 'm', instructions: '', input: 'q' });
  assert.equal(r.text, 'back'); assert.equal(calls, 2);
});

test('respond: per-request timeout via AbortController -> code timeout, retryable', async () => {
  const fetchImpl = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
  });
  await assert.rejects(
    fast({ fetchImpl, timeoutMs: 20, retries: 0 }).respond({ model: 'm', instructions: '', input: 'q' }),
    (e) => e instanceof AiError && e.code === 'timeout' && e.retryable === true,
  );
});

test('respond: caller signal already aborted -> code aborted, fetch never called', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonRes({}); };
  const c = new AbortController(); c.abort();
  await assert.rejects(
    fast({ fetchImpl }).respond({ model: 'm', instructions: '', input: 'q', signal: c.signal }),
    (e) => e.code === 'aborted' && e.retryable === false,
  );
  assert.equal(calls, 0);
});

test('error messages redact the api key and key-shaped strings', async () => {
  const secret = ['sk-', 'test', 'secret', 'value', '1234567890'].join(''); // synthetic, not a real key
  const fetchImpl = async () => jsonRes(
    { error: { code: 'invalid_api_key', message: `bad key ${secret} and sk-otherleakedvalue999` } },
    { status: 401 },
  );
  await assert.rejects(
    createAi({ apiKey: secret, fetchImpl, backoffMs: 1 }).respond({ model: 'm', instructions: '', input: 'q' }),
    (e) => e.code === 'invalid_api_key' && !e.message.includes('testsecretvalue') && !e.message.includes('otherleakedvalue'),
  );
});

test('missing api key throws without calling fetch', async () => {
  let calls = 0;
  const ai = createAi({ apiKey: '', fetchImpl: async () => { calls++; } });
  await assert.rejects(ai.respond({ model: 'm', instructions: '', input: 'q' }),
    (e) => e.code === 'missing_api_key');
  assert.equal(calls, 0);
});

test('transcribe: multipart form (model/prompt/keywords/languages/file) parsed response', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-test-'));
  try {
    const filePath = join(dir, 'tone.wav');
    await writeFile(filePath, Buffer.from('RIFFfake-wav-bytes'));
    let seen;
    const fetchImpl = async (url, init) => {
      seen = { url, init };
      return jsonRes({ text: 'hello world', languages: [{ code: 'en' }] });
    };
    const r = await fast({ fetchImpl }).transcribe({
      filePath, prompt: 'keep fillers', keywords: ['alpha', 'beta'], languages: ['en', 'fr'],
    });
    assert.equal(r.text, 'hello world');
    assert.deepEqual(r.languages, [{ code: 'en' }]);
    assert.equal(r.model, 'gpt-transcribe');
    assert.equal(typeof r.latency_ms, 'number');
    assert.equal(seen.url, 'https://api.openai.com/v1/audio/transcriptions');
    assert.equal(seen.init.headers.Authorization, 'Bearer sk-test');
    assert.equal(seen.init.headers['Content-Type'], undefined); // fetch sets boundary
    const form = seen.init.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get('model'), 'gpt-transcribe');
    assert.equal(form.get('prompt'), 'keep fillers');
    assert.deepEqual(form.getAll('keywords[]'), ['alpha', 'beta']);
    assert.deepEqual(form.getAll('languages[]'), ['en', 'fr']);
    const file = form.get('file');
    assert.equal(file.name, 'tone.wav');
    assert.equal(file.size, Buffer.byteLength('RIFFfake-wav-bytes'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('transcribe: identical clip bytes hit the cache (no second API call)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-test-'));
  try {
    const p1 = join(dir, 'one.wav'); const p2 = join(dir, 'two.wav');
    await writeFile(p1, 'same-audio-bytes'); await writeFile(p2, 'same-audio-bytes');
    let calls = 0;
    const fetchImpl = async () => { calls++; return jsonRes({ text: 'cached words', languages: [{ code: 'en' }] }); };
    const ai = fast({ fetchImpl });
    const a = await ai.transcribe({ filePath: p1, prompt: 'keep fillers' });
    const b = await ai.transcribe({ filePath: p2, prompt: 'keep fillers' });
    assert.equal(a.text, 'cached words'); assert.equal(b.text, 'cached words');
    assert.equal(calls, 1, 'second identical clip must not re-call the API');
    // different prompt -> different cache key -> a real call
    await ai.transcribe({ filePath: p1, prompt: 'other prompt' });
    assert.equal(calls, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

const hungBodyRes = () => ({
  ok: true, status: 200, headers: new Headers(),
  text: () => new Promise(() => {}), // never settles, ignores abort signal
});
const okRes = () => jsonRes({ model: 'm', output_text: 'ok', usage: {}, text: 'ok', languages: [] });

test('CR-08 respond: hung response BODY (never resolves) times out instead of hanging forever', async () => {
  const t0 = Date.now();
  await assert.rejects(
    fast({ fetchImpl: async () => hungBodyRes(), timeoutMs: 30, retries: 0, totalTimeoutMs: 2000 })
      .respond({ model: 'm', instructions: '', input: 'q' }),
    (e) => e instanceof AiError && e.code === 'timeout' && e.retryable === true,
  );
  assert.ok(Date.now() - t0 < 1500, 'hung body must be bounded by per-attempt timeout');
});

test('CR-08 respond: hung body retried within total budget, then succeeds', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return calls === 1 ? hungBodyRes() : okRes(); };
  const r = await fast({ fetchImpl, timeoutMs: 30, retries: 1, totalTimeoutMs: 5000 })
    .respond({ model: 'm', instructions: '', input: 'q' });
  assert.equal(r.text, 'ok'); assert.equal(calls, 2);
});

test('CR-08 respond: per-call timeoutMs override bounds a hung body', async () => {
  await assert.rejects(
    fast({ fetchImpl: async () => hungBodyRes(), timeoutMs: 5000, retries: 0 })
      .respond({ model: 'm', instructions: '', input: 'q', timeoutMs: 30, totalTimeoutMs: 2000 }),
    (e) => e.code === 'timeout' && e.retryable === true,
  );
});

test('total deadline: Retry-After beyond remaining budget is not slept through (no retry past deadline)', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonRes({ error: { message: 'slow' } }, { status: 429, headers: { 'Retry-After': '5' } }); };
  const t0 = Date.now();
  await assert.rejects(
    fast({ fetchImpl, retries: 5, timeoutMs: 1000, totalTimeoutMs: 120 }).respond({ model: 'm', instructions: '', input: 'q' }),
    (e) => e.status === 429,
  );
  assert.ok(Date.now() - t0 < 1500);
  assert.equal(calls, 1);
});

test('caller signal abort during hung body -> aborted, non-retryable, no retry', async () => {
  let calls = 0;
  const c = new AbortController();
  setTimeout(() => c.abort(), 20);
  await assert.rejects(
    fast({ fetchImpl: async () => { calls++; return hungBodyRes(); }, timeoutMs: 5000, retries: 2, totalTimeoutMs: 5000 })
      .respond({ model: 'm', instructions: '', input: 'q', signal: c.signal }),
    (e) => e.code === 'aborted' && e.retryable === false,
  );
  assert.equal(calls, 1);
});

test('CR-08 transcribe: hung body times out (timeoutMs bounds body read)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-test-'));
  try {
    const filePath = join(dir, 'a.wav');
    await writeFile(filePath, 'x');
    const t0 = Date.now();
    await assert.rejects(
      fast({ fetchImpl: async () => hungBodyRes(), timeoutMs: 30, retries: 0, totalTimeoutMs: 2000 }).transcribe({ filePath }),
      (e) => e.code === 'timeout' && e.retryable === true,
    );
    assert.ok(Date.now() - t0 < 1500);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('transcribe: 503 retried then success; missing file -> file_read_error', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ai-test-'));
  try {
    const filePath = join(dir, 'a.wav');
    await writeFile(filePath, 'x');
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      if (calls === 1) return jsonRes({ error: { message: 'down' } }, { status: 503 });
      return jsonRes({ text: 'ok', languages: [] });
    };
    const r = await fast({ fetchImpl, retries: 1 }).transcribe({ filePath });
    assert.equal(r.text, 'ok'); assert.equal(calls, 2);
    await assert.rejects(
      fast({ fetchImpl }).transcribe({ filePath: join(dir, 'nope.wav') }),
      (e) => e instanceof AiError && e.code === 'file_read_error' && e.retryable === false,
    );
  } finally { await rm(dir, { recursive: true, force: true }); }
});
