// Manual live smoke test (NOT part of npm test). Costs a few cents.
// Usage:
//   env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/home/parshu/projects/larp/secrets/openai_api_key node server/lib/smoke.mjs
// (Unset OPENAI_API_KEY first if your shell has a stale one: loadApiKey prefers env over file, per contract.)
// Never prints the API key.
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createAi } from './ai.js';
import { loadApiKey } from './config.js';

const execFileP = promisify(execFile);

const apiKey = loadApiKey({});
if (!apiKey) {
  console.error('smoke: no API key found (set OPENAI_API_KEY or OPENAI_API_KEY_FILE)');
  process.exit(1);
}
const ai = createAi({ apiKey });

function fmtErr(e) {
  // Deliberately no `message`: API errors can echo a masked key fragment.
  return { code: e?.code ?? 'error', status: e?.status ?? null, retryable: e?.retryable ?? false };
}

// 1) Tiny structured respond call.
try {
  const schema = {
    type: 'object',
    properties: { answer: { type: 'string' } },
    required: ['answer'],
    additionalProperties: false,
  };
  const r = await ai.respond({
    model: 'gpt-6-luna',
    instructions: 'Answer with a single short word.',
    input: 'What colour is a clear daytime sky? Reply in the schema.',
    schema: { name: 'smoke', schema },
    reasoning_effort: 'none',
    max_output_tokens: 64,
  });
  console.log(JSON.stringify({ respond: { json: r.json, latency_ms: r.latency_ms, usage: r.usage } }));
} catch (e) {
  console.log(JSON.stringify({ respond_error: fmtErr(e) }));
}

// 2) Transcribe a 1-second 440 Hz sine wav generated with ffmpeg.
let dir;
try {
  dir = await mkdtemp(join(tmpdir(), 'ai-smoke-'));
  const wav = join(dir, 'tone.wav');
  await execFileP('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', wav]);
  const t = await ai.transcribe({ filePath: wav });
  console.log(JSON.stringify({ transcribe: { latency_ms: t.latency_ms, text_length: t.text.length } }));
} catch (e) {
  console.log(JSON.stringify({ transcribe_error: fmtErr(e) }));
} finally {
  if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
}
