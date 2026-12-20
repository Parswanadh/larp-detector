// Regression: the server streamed raw PCM (audio/pcm); the browser <audio> element cannot play it, so the
// frontend silently fell back to the robotic browser voice ("voice cut in the middle"). Clients that send
// `Accept: audio/wav` now get ONE complete playable WAV; the default raw-PCM stream is unchanged.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../index.js';
import { createFakeDeps } from '../game/fakes.js';
import { pcm16ToWav } from './speak-handler.js';
import { resetMetrics } from './metrics.js';

function fakeTts({ chunks = [Buffer.alloc(480, 1), Buffer.alloc(481, 2)], codec = 'pcm', fail = false } = {}) {
  const meta = { provider: 'openai', codec, sampleRate: codec === 'pcm' ? 24000 : undefined, channels: codec === 'pcm' ? 1 : undefined, contentType: codec === 'pcm' ? 'audio/pcm' : 'audio/mpeg' };
  return {
    async *synthesizeStream(_text, { onMeta } = {}) { onMeta?.(meta); if (fail) return; for (const c of chunks) yield c; },
    getStreamMeta: () => meta,
    async synthesize() { return Buffer.concat(chunks); },
  };
}
const postRaw = (port, path, body, headers = {}) => new Promise((resolve, reject) => {
  const data = Buffer.from(JSON.stringify(body));
  const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, ...headers } }, (res) => {
    const bufs = []; res.on('data', (d) => bufs.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(bufs) }));
  });
  req.on('error', reject); req.end(data);
});
async function boot(tts) {
  resetMetrics();
  const mediaDir = mkdtempSync(join(tmpdir(), 'wav-media-')); const fake = createFakeDeps({});
  const app = await createServer({ adminToken: 'wav-test-token-1234-abcdefghijklmnop', dbPath: ':memory:', port: 0, mediaDir, ai: fake.ai, deps: fake.deps, tts, greetingPoolSize: 0, sweepIntervalMs: 600_000 });
  const port = new URL(app.url).port;
  const sid = JSON.parse((await postRaw(port, '/api/sessions', {})).body.toString()).session_id;
  return { app, port, sid, close: async () => { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); } };
}

describe('pcm16ToWav', () => {
  test('44-byte RIFF/WAVE header, odd trailing byte trimmed, sample rate honoured', () => {
    const w = pcm16ToWav(Buffer.alloc(961, 7), 22050, 1);
    assert.equal(w.subarray(0, 4).toString(), 'RIFF'); assert.equal(w.subarray(8, 12).toString(), 'WAVE');
    assert.equal(w.readUInt32LE(24), 22050); assert.equal(w.readUInt16LE(22), 1); assert.equal(w.readUInt16LE(34), 16);
    assert.equal(w.readUInt32LE(40), 960); assert.equal(w.length, 44 + 960); assert.equal(w.readUInt32LE(4), 36 + 960);
  });
});

describe('POST /speak with Accept: audio/wav', () => {
  test('returns one complete WAV (Content-Length, not chunked); default is still the raw PCM stream', async () => {
    const s = await boot(fakeTts());
    try {
      const wav = await postRaw(s.port, `/api/sessions/${s.sid}/speak`, { kind: 'greeting' }, { Accept: 'audio/wav' });
      assert.equal(wav.status, 200, wav.body.toString());
      assert.equal(wav.headers['content-type'], 'audio/wav');
      assert.equal(wav.headers['transfer-encoding'], undefined);
      assert.equal(Number(wav.headers['content-length']), wav.body.length);
      assert.equal(wav.body.subarray(0, 4).toString(), 'RIFF');
      assert.equal(wav.body.length, 44 + 960);
      assert.equal(wav.headers['x-audio-codec'], 'wav');
      const pcm = await postRaw(s.port, `/api/sessions/${s.sid}/speak`, { kind: 'greeting' });
      assert.equal(pcm.status, 200); assert.equal(pcm.headers['content-type'], 'audio/pcm'); assert.match(String(pcm.headers['transfer-encoding']), /chunked/);
    } finally { await s.close(); }
  });
  test('mp3 provider output is passed through with audio/mpeg', async () => {
    const s = await boot(fakeTts({ codec: 'mp3', chunks: [Buffer.from('ID3....'), Buffer.from('frame')] }));
    try {
      const r = await postRaw(s.port, `/api/sessions/${s.sid}/speak`, { kind: 'greeting' }, { Accept: 'audio/wav' });
      assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'audio/mpeg'); assert.equal(r.body.toString(), 'ID3....frame');
    } finally { await s.close(); }
  });
  test('provider yields nothing -> 503 tts_unavailable JSON (client falls back to browser voice)', async () => {
    const s = await boot(fakeTts({ fail: true }));
    try {
      const r = await postRaw(s.port, `/api/sessions/${s.sid}/speak`, { kind: 'greeting' }, { Accept: 'audio/wav' });
      assert.equal(r.status, 503); assert.equal(JSON.parse(r.body.toString()).error, 'tts_unavailable');
    } finally { await s.close(); }
  });
});
