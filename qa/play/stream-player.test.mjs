// Offline tests for web/play/stream-player.js (fake AudioContext + slow reader).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStreamPlayer } from '../../web/play/stream-player.js';

const te = (s) => new TextEncoder().encode(s);

function fakeCtx() {
  const starts = [];
  return {
    currentTime: 0,
    state: 'running',
    resume: async () => {},
    destination: {},
    starts,
    createAnalyser() { return { fftSize: 0, connect() {} }; },
    createBuffer(channels, frames, sampleRate) {
      return { duration: frames / sampleRate, getChannelData: () => new Float32Array(frames) };
    },
    createBufferSource() {
      const src = {
        buffer: null,
        onended: null,
        connect() {},
        disconnect() {},
        stop() {},
        start(when) {
          starts.push(when);
          setTimeout(() => { try { src.onended?.(); } catch { /* ignore */ } }, 1);
        },
      };
      return src;
    },
  };
}

test('PCM: first audio is scheduled before a slow stream finishes; gap-free start times', async () => {
  const ctx = fakeCtx();
  const player = createStreamPlayer({ audioContext: ctx });
  assert.equal(player._pcmChunkBytes(24000), 4800); // ~100ms of 16-bit mono
  const chunkBytes = player._pcmChunkBytes(24000);
  const pcmChunk = new Uint8Array(chunkBytes); // silence
  let streamDoneAt = 0;
  const reader = {
    i: 0,
    async read() {
      await new Promise((r) => setTimeout(r, 30));
      if (this.i < 3) { this.i++; return { done: false, value: pcmChunk }; }
      streamDoneAt = performance.now();
      return { done: true, value: undefined };
    },
    cancel() {},
  };
  let firstAudioAt = null;
  const t0 = performance.now();
  const fakeFetch = async () => ({
    ok: true,
    headers: { get: (n) => ({ 'Content-Type': 'audio/pcm', 'X-Audio-Codec': 'pcm', 'X-Audio-Sample-Rate': '24000' })[n] || null },
    body: { getReader: () => reader },
  });
  const r = await player.playSpeak('http://x/speak', {}, {
    fetchImpl: fakeFetch,
    onFirstAudio: ({ at }) => { firstAudioAt = at; },
  });
  assert.equal(r.played, true);
  assert.equal(r.codec, 'pcm');
  assert.ok(firstAudioAt !== null && firstAudioAt < streamDoneAt, `first audio ${firstAudioAt - t0}ms must precede stream end ${streamDoneAt - t0}ms`);
  assert.ok(ctx.starts.length >= 3, `expected >=3 scheduled buffers, got ${ctx.starts.length}`);
  // Gap-free: successive starts increase by exactly the buffer duration (0.1s).
  for (let i = 1; i < ctx.starts.length; i++) {
    assert.ok(Math.abs(ctx.starts[i] - ctx.starts[i - 1] - 0.1) < 1e-6, `gap at ${i}: ${ctx.starts[i] - ctx.starts[i - 1]}`);
  }
});

test('pre-audio HTTP failure resolves played:false (caller falls back)', async () => {
  const player = createStreamPlayer({ audioContext: fakeCtx() });
  const r = await player.playSpeak('http://x/speak', {}, {
    fetchImpl: async () => ({ ok: false, status: 503, headers: { get: () => null }, body: null }),
  });
  assert.equal(r.played, false);
});

test('abort before first audio resolves played:false and stops scheduling', async () => {
  const ctx = fakeCtx();
  const player = createStreamPlayer({ audioContext: ctx });
  const ac = new AbortController();
  const reader = {
    async read() { await new Promise((r) => setTimeout(r, 20)); return { done: false, value: new Uint8Array(4800) }; },
    cancel() {},
  };
  const p = player.playSpeak('http://x/speak', {}, {
    signal: ac.signal,
    fetchImpl: async () => ({
      ok: true,
      headers: { get: (n) => ({ 'Content-Type': 'audio/pcm', 'X-Audio-Codec': 'pcm', 'X-Audio-Sample-Rate': '24000' })[n] || null },
      body: { getReader: () => reader },
    }),
  });
  setTimeout(() => ac.abort(), 5);
  const r = await p;
  assert.equal(r.played, false);
  assert.ok(ctx.starts.length <= 1);
  void te;
});
