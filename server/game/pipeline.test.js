import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sniffAudioOnly } from './pipeline.js';

async function withFile(bytes, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'pipeline-test-'));
  try {
    const p = join(dir, 'clip.bin');
    await writeFile(p, bytes);
    return await fn(p, bytes.length);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('sniffAudioOnly: real audio magic + audio/* type + small -> true', async () => {
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0x11]);
  assert.equal(await withFile(webm, (p, n) => sniffAudioOnly(p, { contentType: 'audio/webm', bytes: n })), true);
  assert.equal(await withFile(Buffer.from('ID3xxxx'), (p, n) => sniffAudioOnly(p, { contentType: 'audio/mpeg', bytes: n })), true);
  assert.equal(await withFile(Buffer.from('RIFFxxxxWAVE'), (p, n) => sniffAudioOnly(p, { contentType: 'audio/wav', bytes: n })), true);
});

test('sniffAudioOnly: video type, garbage bytes, oversize, missing file -> false (ffmpeg path)', async () => {
  const webm = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00]);
  assert.equal(await withFile(webm, (p, n) => sniffAudioOnly(p, { contentType: 'video/webm', bytes: n })), false);
  assert.equal(await withFile(Buffer.from('not media at all'), (p, n) => sniffAudioOnly(p, { contentType: 'audio/webm', bytes: n })), false);
  assert.equal(await withFile(webm, (p) => sniffAudioOnly(p, { contentType: 'audio/webm', bytes: 6 * 1024 * 1024 })), false);
  assert.equal(await sniffAudioOnly('/nonexistent/clip.webm', { contentType: 'audio/webm', bytes: 10 }), false);
  assert.equal(await withFile(webm, (p) => sniffAudioOnly(p, { contentType: 'audio/webm', bytes: 0 })), false);
});
