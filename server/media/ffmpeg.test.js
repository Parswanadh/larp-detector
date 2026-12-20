import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import { extractAudio, MediaError } from './ffmpeg.js';

const execFileAsync = promisify(execFile);

async function ff(args) {
  return execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', ...args], { timeout: 30_000 });
}

async function probeStreams(file) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,channels',
    '-show_entries', 'format=duration',
    '-of', 'json',
    file,
  ]);
  return JSON.parse(stdout);
}

describe('extractAudio', () => {
  let dir;
  let wav1;
  let webmAudio1;
  let webmPipe2; // MediaRecorder-style: no duration header
  let webmAv1;
  let webmVideoOnly1;
  let garbage;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'media-ffmpeg-test-'));
    wav1 = join(dir, 'tone.wav');
    webmAudio1 = join(dir, 'tone-audio.webm');
    webmPipe2 = join(dir, 'pipe-audio.webm');
    webmAv1 = join(dir, 'av.webm');
    webmVideoOnly1 = join(dir, 'video-only.webm');
    garbage = join(dir, 'garbage.bin');

    await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'pcm_s16le', wav1]);
    await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'libopus', webmAudio1]);

    // Streamed (piped) webm: muxer cannot seek back, so no duration header —
    // like a browser MediaRecorder blob. ffprobe reports format {} here.
    const { stdout } = await execFileAsync(
      'ffmpeg',
      ['-nostdin', '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, timeout: 30_000 },
    );
    await writeFile(webmPipe2, stdout);

    await ff([
      '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x64:rate=5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:v', 'libvpx-vp9', '-b:v', '50k',
      '-c:a', 'libopus',
      '-shortest', webmAv1,
    ]);
    await ff([
      '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x64:rate=5',
      '-c:v', 'libvpx-vp9', '-b:v', '50k',
      webmVideoOnly1,
    ]);
    await writeFile(garbage, Buffer.from('this is definitely not media '.repeat(16)));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('wav -> ogg opus, mono, duration probed from output', async () => {
    const out = join(dir, 'out-wav.ogg');
    const result = await extractAudio(wav1, out, { maxSeconds: 240 });
    assert.equal(result.path, out);
    assert.ok(result.bytes > 0);
    assert.ok(Math.abs(result.duration_s - 1) < 0.35, `duration ${result.duration_s}`);
    const info = await stat(out);
    assert.equal(result.bytes, info.size);
    assert.equal(info.mode & 0o777, 0o600, 'extracted audio must be mode 0600');
    const probed = await probeStreams(out);
    assert.equal(probed.streams.length, 1);
    assert.equal(probed.streams[0].codec_type, 'audio');
    assert.equal(probed.streams[0].codec_name, 'opus');
    assert.equal(Number(probed.streams[0].channels), 1);
  });

  test('audio-only webm (MediaRecorder-style input) extracts fine', async () => {
    const out = join(dir, 'out-audio-webm.ogg');
    const result = await extractAudio(webmAudio1, out);
    assert.ok(result.bytes > 0);
    assert.ok(Math.abs(result.duration_s - 1) < 0.35, `duration ${result.duration_s}`);
  });

  test('video+audio webm drops video, keeps audio', async () => {
    const out = join(dir, 'out-av.ogg');
    const result = await extractAudio(webmAv1, out);
    assert.ok(result.bytes > 0);
    const probed = await probeStreams(out);
    assert.ok(probed.streams.every((s) => s.codec_type === 'audio'), JSON.stringify(probed.streams));
  });

  test('piped webm with no duration header: duration from output, too-long truncated+marked', async () => {
    const inProbe = await probeStreams(webmPipe2);
    assert.equal(inProbe.format?.duration, undefined, 'fixture should have no duration header');
    const out = join(dir, 'out-pipe.ogg');
    const result = await extractAudio(webmPipe2, out, { maxSeconds: 1 });
    assert.ok(Math.abs(result.duration_s - 1) < 0.35, `duration ${result.duration_s}`);
    assert.equal(result.truncated, true);
  });

  test('video-only (no audio stream) -> MediaError no_audio', async () => {
    const out = join(dir, 'out-video-only.ogg');
    await assert.rejects(extractAudio(webmVideoOnly1, out), (err) => {
      assert.ok(err instanceof MediaError, String(err));
      assert.equal(err.code, 'no_audio');
      return true;
    });
  });

  test('garbage bytes -> MediaError bad_media', async () => {
    const out = join(dir, 'out-garbage.ogg');
    await assert.rejects(extractAudio(garbage, out), (err) => {
      assert.ok(err instanceof MediaError, String(err));
      assert.equal(err.code, 'bad_media');
      return true;
    });
  });

  test('missing input file -> MediaError bad_media', async () => {
    await assert.rejects(extractAudio(join(dir, 'does-not-exist.wav'), join(dir, 'x.ogg')), (err) => {
      assert.ok(err instanceof MediaError);
      assert.equal(err.code, 'bad_media');
      return true;
    });
  });

  test('input clearly longer than maxSeconds -> MediaError too_long', async () => {
    const threeSec = join(dir, 'tone3.wav');
    await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'pcm_s16le', threeSec]);
    await assert.rejects(extractAudio(threeSec, join(dir, 'out-long.ogg'), { maxSeconds: 1 }), (err) => {
      assert.ok(err instanceof MediaError, String(err));
      assert.equal(err.code, 'too_long');
      return true;
    });
  });

  test('mp3 output path uses libmp3lame', async () => {
    const out = join(dir, 'out.mp3');
    const result = await extractAudio(wav1, out);
    assert.ok(result.bytes > 0);
    const probed = await probeStreams(out);
    assert.equal(probed.streams[0].codec_name, 'mp3');
  });

  test('missing ffmpeg/ffprobe binary -> MediaError ffmpeg_missing', async () => {
    await assert.rejects(
      extractAudio(wav1, join(dir, 'out-missing-bin.ogg'), { ffprobePath: '/nonexistent/ffprobe-xyz' }),
      (err) => {
        assert.ok(err instanceof MediaError, String(err));
        assert.equal(err.code, 'ffmpeg_missing');
        return true;
      },
    );
  });
});
