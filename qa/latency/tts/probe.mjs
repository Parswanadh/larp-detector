// Provider shoot-out: OpenAI vs Sarvam, streaming vs whole-file.
// Usage (keys via *_FILE env, never printed):
//   env -u OPENAI_API_KEY SARVAM_API_KEY_FILE=... OPENAI_API_KEY_FILE=... \
//     node qa/latency/tts/probe.mjs --runs 10 [--write]
// Each run rotates through the same 3 sentences. Prints a markdown table.
import { readFileSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
import { createTts } from '../../../server/voice/tts.js';
import { summarize } from '../../../ops/latency-check.mjs';

const SENTENCES = [
  'Hey there, welcome in. What is your topic tonight?',
  'Quantum computing, huh? Bold choice. Pitch it like a pro and convince me.',
  'Access granted. You clearly know your stuff, so come on in.',
];

function keyFromFile(path) {
  return readFileSync(path, 'utf8').trim().split(/\s+/)[0];
}

async function timeStream(tts, text) {
  const t0 = performance.now();
  let first = null; let bytes = 0; let chunks = 0; let meta = null;
  for await (const c of tts.synthesizeStream(text, { onMeta: (m) => { meta = m; } })) {
    if (first === null) first = performance.now() - t0;
    bytes += c.length; chunks++;
  }
  return { firstByteMs: first === null ? null : Math.round(first), totalMs: Math.round(performance.now() - t0), bytes, chunks, meta };
}

async function main() {
  const ri = process.argv.indexOf('--runs');
  const runs = ri >= 0 ? Number(process.argv[ri + 1]) || 10 : 10;
  const write = process.argv.includes('--write');
  const sarvamKey = keyFromFile(process.env.SARVAM_API_KEY_FILE);
  const openaiKey = keyFromFile(process.env.OPENAI_API_KEY_FILE);
  // Fresh instances per config so the in-memory cache never skews timings.
  const mk = (provider) => provider === 'sarvam'
    ? createTts({ provider, sarvamApiKey: sarvamKey, env: process.env })
    : createTts({ provider, apiKey: openaiKey, env: process.env });

  const configs = [];
  async function runConfig(label, fn) {
    const rows = [];
    let meta = null; let failed = 0;
    for (let i = 0; i < runs; i++) {
      const text = SENTENCES[i % SENTENCES.length];
      try { const r = await fn(text); rows.push(r); meta = r.meta || meta; }
      catch { failed++; }
    }
    const sFirst = summarize(rows.map((r) => r.firstByteMs).filter((v) => v != null));
    const sTotal = summarize(rows.map((r) => r.totalMs));
    const bytes = rows.map((r) => r.bytes);
    configs.push({
      label, failed, meta,
      firstP50: sFirst.p50, firstP90: sFirst.p90,
      totalP50: sTotal.p50, totalP90: sTotal.p90, totalMax: sTotal.max,
      n: sTotal.n, bytesP50: summarize(bytes).p50,
      rows,
    });
    console.log(`${label}: n=${sTotal.n} failed=${failed} firstP50=${sFirst.p50}ms totalP50=${sTotal.p50}ms bytesP50=${summarize(bytes).p50}`);
  }

  await runConfig('Sarvam stream (linear16 PCM)', async (text) => {
    const tts = mk('sarvam');
    const r = await timeStream(tts, text);
    return { ...r, meta: r.meta ? `${r.meta.provider}/${r.meta.model}/${r.meta.voice}/${r.meta.codec}@${r.meta.sampleRate}Hz` : null };
  });
  await runConfig('Sarvam REST (base64 MP3 via stream-buffer collect*)', async (text) => {
    const tts = mk('sarvam');
    const t0 = performance.now();
    const buf = await tts.synthesize(text);
    return { firstByteMs: null, totalMs: Math.round(performance.now() - t0), bytes: buf.length, meta: 'sarvam mp3 buffer' };
  });
  await runConfig('Sarvam REST API (POST /text-to-speech)', async (text) => {
    const t0 = performance.now();
    const res = await fetch('https://api.sarvam.ai/text-to-speech', {
      method: 'POST',
      headers: { 'api-subscription-key': sarvamKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, language_code: 'en-IN', model: 'bulbul:v4-flash', speaker: 'dev_en_conversational', output_audio_codec: 'mp3' }),
    });
    const headersMs = Math.round(performance.now() - t0);
    if (!res.ok) throw new Error(`sarvam rest ${res.status}`);
    const j = await res.json();
    const bytes = j.audios?.[0] ? Buffer.from(j.audios[0], 'base64').length : 0;
    return { firstByteMs: headersMs, totalMs: Math.round(performance.now() - t0), bytes, meta: 'sarvam REST mp3 (headers=first byte)' };
  });
  await runConfig('OpenAI stream (pcm)', async (text) => {
    const tts = mk('openai');
    const r = await timeStream(tts, text);
    return { ...r, meta: r.meta ? `${r.meta.provider}/${r.meta.model}/${r.meta.voice}/${r.meta.codec}@${r.meta.sampleRate}Hz` : null };
  });
  await runConfig('OpenAI buffer (mp3, whole file)', async (text) => {
    const tts = mk('openai');
    const t0 = performance.now();
    const buf = await tts.synthesize(text);
    return { firstByteMs: null, totalMs: Math.round(performance.now() - t0), bytes: buf.length, meta: 'openai mp3 buffer' };
  });

  const lines = [];
  lines.push('# TTS latency shoot-out');
  lines.push('');
  lines.push(`Runs per config: ${runs} (rotating 3 sentences). Fresh client per utterance (no cache).`);
  lines.push('');
  lines.push('| Config | n | Failed | Meta | First-byte p50 | First-byte p90 | Total p50 | Total p90 | Total max | Bytes p50 |');
  lines.push('|---|---:|---:|---|---:|---:|---:|---:|---:|---:|');
  for (const c of configs) {
    lines.push(`| ${c.label} | ${c.n} | ${c.failed} | ${c.meta || '-'} | ${c.firstP50 ?? '-'} ms | ${c.firstP90 ?? '-'} ms | ${c.totalP50 ?? '-'} ms | ${c.totalP90 ?? '-'} ms | ${c.totalMax ?? '-'} ms | ${c.bytesP50 ?? '-'} |`);
  }
  lines.push('');
  lines.push('* Sarvam "REST (buffer)" collects the HTTP-stream MP3 into one Buffer via `synthesize()`; the next row is the true REST base64 endpoint.');
  lines.push('');
  lines.push('Sentences: ' + SENTENCES.map((s) => `"${s}"`).join(' '));
  const md = lines.join('\n') + '\n';
  console.log('\n' + md);
  if (write) writeFileSync(new URL('./RESULTS.md', import.meta.url), md);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
