import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildYtDlpDownloadArgs, buildYtDlpMetaArgs, buildFfmpegArgs, fetchOne, fetchManifest, classifyYtDlpError } from './lib/fetch-clip.mjs';

const item = {
  id: 'clip-one', url: 'https://www.youtube.com/watch?v=XYZabc12345',
  start: 30, end: 90, topic: 'a topic', label: 'genuine', expected_access: 'granted',
  source: { title: 'T', channel: 'C', license: null, duration_s: 300 },
};
const noSleep = async () => {};

// Fake exec: records calls, simulates yt-dlp download/meta and ffmpeg.
function makeFakeExec({ failDownload = null } = {}) {
  const calls = [];
  const execImpl = async (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    if (cmd === 'yt-dlp' && args.includes('--dump-json')) {
      return { stdout: JSON.stringify({ title: 'Meta Title', channel: 'Meta Channel', license: 'CC BY', duration: 300 }), stderr: '' };
    }
    if (cmd === 'yt-dlp') {
      if (failDownload) { const e = new Error('exit 1'); e.stderr = failDownload; e.stdout = ''; throw e; }
      const oi = args.indexOf('-o');
      const file = args[oi + 1].replace('%(ext)s', 'opus');
      await writeFile(file, 'fake-audio-bytes');
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'ffmpeg') {
      const dest = args[args.length - 1];
      await writeFile(dest, 'normalized-webm');
      return { stdout: '', stderr: '' };
    }
    throw new Error(`unexpected cmd ${cmd}`);
  };
  return { calls, execImpl };
}

test('fetch: yt-dlp args carry section range, js-runtimes, no shell strings', () => {
  const args = buildYtDlpDownloadArgs(item, 'data/eval/audio/clip-one.%(ext)s');
  assert.ok(args.includes('--js-runtimes') && args[args.indexOf('--js-runtimes') + 1] === 'node');
  assert.equal(args[args.indexOf('--download-sections') + 1], '*30-90');
  assert.ok(args.includes('--no-playlist') && args.includes('--no-update') && args.includes('-x'));
  assert.ok(args.includes('--audio-format') && args[args.indexOf('--audio-format') + 1] === 'opus');
  assert.ok(args.includes('-f') && args[args.indexOf('-f') + 1] === 'bestaudio');
  assert.ok(args.includes('data/eval/audio/clip-one.%(ext)s'));
  assert.equal(args[args.length - 1], item.url);
  // execFile-style: every arg is a separate string, no shell metacharacter bundles
  assert.ok(args.every((a) => typeof a === 'string'));
  const meta = buildYtDlpMetaArgs(item);
  assert.ok(meta.includes('--dump-json'));
  const ff = buildFfmpegArgs('in.opus', 'out.webm');
  assert.ok(ff.includes('-ac') && ff[ff.indexOf('-ac') + 1] === '1');
  assert.ok(ff.includes('-ar') && ff[ff.indexOf('-ar') + 1] === '16000');
});

test('fetch: downloads, normalises, writes meta', async () => {
  const out = await mkdtemp(path.join(tmpdir(), 'eval-fetch-'));
  const { calls, execImpl } = makeFakeExec();
  const rec = await fetchOne(item, { outDir: out, execImpl, sleepImpl: noSleep, delayMs: 0 });
  assert.equal(rec.status, 'ok');
  assert.ok(existsSync(path.join(out, 'audio', 'clip-one.webm')));
  assert.equal(await readFile(path.join(out, 'audio', 'clip-one.webm'), 'utf8'), 'normalized-webm');
  const meta = JSON.parse(await readFile(path.join(out, 'meta', 'clip-one.json'), 'utf8'));
  assert.equal(meta.source.title, 'Meta Title');
  assert.equal(meta.source.channel, 'Meta Channel');
  assert.ok(calls.some((c) => c.cmd === 'yt-dlp'));
  assert.ok(calls.some((c) => c.cmd === 'ffmpeg'));
});

test('fetch: caching — second fetchOne does not re-download', async () => {
  const out = await mkdtemp(path.join(tmpdir(), 'eval-fetch-'));
  const first = makeFakeExec();
  await fetchOne(item, { outDir: out, execImpl: first.execImpl, sleepImpl: noSleep });
  const downloads1 = first.calls.filter((c) => c.cmd === 'yt-dlp' && c.args.includes('--download-sections')).length;
  const second = makeFakeExec();
  const rec = await fetchOne(item, { outDir: out, execImpl: second.execImpl, sleepImpl: noSleep });
  assert.equal(rec.status, 'ok');
  assert.equal(rec.cached, true);
  assert.equal(second.calls.filter((c) => c.args.includes('--download-sections')).length, 0);
  assert.equal(downloads1, 1);
});

test('fetch: unavailable video marks unavailable, retries once, batch continues', async () => {
  const out = await mkdtemp(path.join(tmpdir(), 'eval-fetch-'));
  const { calls, execImpl } = makeFakeExec({ failDownload: 'ERROR: This video is unavailable. Private video.' });
  const rec = await fetchOne(item, { outDir: out, execImpl, sleepImpl: noSleep });
  assert.equal(rec.status, 'unavailable');
  assert.ok(rec.reason);
  const meta = JSON.parse(await readFile(path.join(out, 'meta', 'clip-one.json'), 'utf8'));
  assert.equal(meta.status, 'unavailable');
  // 2 attempts (initial + one retry), neither aborts
  assert.equal(calls.filter((c) => c.args.includes('--download-sections')).length, 2);

  // batch: one bad + one good via fetchManifest does not abort
  const good = { ...item, id: 'clip-two', url: 'https://youtu.be/abcDEF12345' };
  const mixed = makeFakeExec();
  // wrap: fail only clip-one downloads
  const wrapped = async (cmd, args) => {
    if (cmd === 'yt-dlp' && args.includes('--download-sections') && args.some((a) => a.includes('clip-one'))) {
      const e = new Error('exit 1'); e.stderr = 'ERROR: Sign in to confirm your age'; e.stdout = ''; throw e;
    }
    return mixed.execImpl(cmd, args);
  };
  const recs = await fetchManifest([item, good], { outDir: out, execImpl: wrapped, sleepImpl: noSleep, delayMs: 0 });
  assert.equal(recs[0].status, 'unavailable'); // age-gated
  assert.equal(recs[1].status, 'ok');
});

test('fetch: error classification covers private/age/geo/rate-limit', () => {
  assert.equal(classifyYtDlpError('Video unavailable').status, 'unavailable');
  assert.equal(classifyYtDlpError('Sign in to confirm your age').reason, 'age-gated');
  assert.equal(classifyYtDlpError('available in your country: blocked').reason, 'geo-blocked');
  assert.equal(classifyYtDlpError('HTTP Error 429: Too Many Requests').reason, 'rate-limited');
});
