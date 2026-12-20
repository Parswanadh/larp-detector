import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { promisify } from 'node:util';
import {
  MAX_BYTES,
  PhotoError,
  photoLimiterStats,
  processPhoto,
  sniffImageType,
} from './photo.js';

const execFileAsync = promisify(execFile);

async function ff(args) {
  return execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', ...args], { timeout: 30_000 });
}

async function probeFile(file) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'stream=codec_type,codec_name,width,height',
    '-show_entries', 'stream_tags',
    '-show_entries', 'format_tags',
    '-of', 'json',
    file,
  ], { timeout: 15_000 });
  return JSON.parse(stdout);
}

/** First RGB pixel of an 8x8 crop at (x,y) of an image file (PNG decode safe). */
async function pixelAt(file, x, y) {
  const { stdout } = await execFileAsync('ffmpeg', [
    '-nostdin', '-v', 'error', '-i', file,
    '-vf', `crop=8:8:${x}:${y}`,
    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ], { encoding: 'buffer', timeout: 15_000 });
  assert.ok(stdout.length >= 3, 'pixel extraction produced no data');
  return [stdout[0], stdout[1], stdout[2]];
}

// Minimal CRC32 (for repairing a patched PNG IHDR CRC in the bomb fixture).
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** EXIF APP1 segment declaring Orientation=6 (rotate 90 deg CW). */
function exifOrientationApp1(orientation) {
  const tiff = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, // II, magic, IFD0 at 8
    0x01, 0x00, // one entry
    0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, // tag 0x0112, SHORT, count 1
    orientation, 0x00, 0x00, 0x00, // value inline
    0x00, 0x00, 0x00, 0x00, // no next IFD
  ]);
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const seg = Buffer.alloc(4 + payload.length);
  seg[0] = 0xff; seg[1] = 0xe1;
  seg.writeUInt16BE(payload.length + 2, 2);
  payload.copy(seg, 4);
  return seg;
}

describe('hof photo pipeline', () => {
  let dir;
  let tmpParent;
  let validJpg; let validPng; let validWebp;
  let animWebp; let animPng; let animGif;
  let tinyPng; let widePng; let exifJpg;
  let bombPng; let truncatedJpg; let truncatedPng;

  async function leftoverTempDirs() {
    const entries = await readdir(tmpParent).catch(() => []);
    return entries.filter((e) => e.startsWith('hof-photo-'));
  }

  async function expectPhotoError(promise, code) {
    await assert.rejects(promise, (err) => {
      assert.ok(err instanceof PhotoError, `expected PhotoError, got ${err}`);
      assert.equal(err.code, code, `expected code ${code}, got ${err.code} (${err.message})`);
      return true;
    });
  }

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'hof-photo-fixtures-'));
    tmpParent = await mkdtemp(join(tmpdir(), 'hof-photo-tmpparent-'));

    // Valid stills (synthetic lavfi only; never a real person's photo).
    await ff(['-f', 'lavfi', '-i', 'color=c=red:size=320x240', '-frames:v', '1', '-q:v', '3', join(dir, 'valid.jpg')]);
    await ff(['-f', 'lavfi', '-i', 'color=c=blue:size=200x150', '-frames:v', '1', join(dir, 'valid.png')]);
    await ff(['-f', 'lavfi', '-i', 'color=c=green:size=180x180', '-frames:v', '1', '-c:v', 'libwebp', join(dir, 'valid.webp')]);

    // Animated variants.
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=128x128:rate=10:duration=1', '-c:v', 'libwebp', '-preset', 'picture', '-loop', '0', join(dir, 'anim.webp')]);
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=128x128:rate=5:duration=1', '-c:v', 'apng', '-f', 'apng', join(dir, 'anim.png')]);
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=128x128:rate=5:duration=1', '-f', 'gif', join(dir, 'anim.gif')]);

    // Dimension violations.
    await ff(['-f', 'lavfi', '-i', 'color=c=red:size=63x63', '-frames:v', '1', join(dir, 'tiny.png')]);
    await ff(['-f', 'lavfi', '-i', 'color=c=red:size=5000x100', '-frames:v', '1', join(dir, 'wide.png')]);

    // EXIF-rotated JPEG: stored 320x240 (left red / right blue in a PPM),
    // orientation 6 spliced in after SOI.
    const w = 320; const h = 240;
    const ppmHeader = Buffer.from(`P6\n${w} ${h}\n255\n`, 'latin1');
    const pixels = Buffer.alloc(w * h * 3);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const o = (y * w + x) * 3;
        if (x < w / 2) { pixels[o] = 255; pixels[o + 1] = 0; pixels[o + 2] = 0; }
        else { pixels[o] = 0; pixels[o + 1] = 0; pixels[o + 2] = 255; }
      }
    }
    await writeFile(join(dir, 'halves.ppm'), Buffer.concat([ppmHeader, pixels]));
    await ff(['-i', join(dir, 'halves.ppm'), '-q:v', '3', join(dir, 'halves.jpg')]);
    const halves = await readFile(join(dir, 'halves.jpg'));
    assert.equal(halves[0], 0xff); assert.equal(halves[1], 0xd8);
    exifJpg = join(dir, 'exif6.jpg');
    await writeFile(exifJpg, Buffer.concat([halves.subarray(0, 2), exifOrientationApp1(6), halves.subarray(2)]));

    // Decompression bomb: valid PNG with IHDR patched to 60000x60000 (CRC fixed).
    const png = Buffer.from(await readFile(join(dir, 'valid.png')));
    png.writeUInt32BE(60000, 16);
    png.writeUInt32BE(60000, 20);
    png.writeUInt32BE(crc32(png.subarray(12, 29)), 29);
    bombPng = join(dir, 'bomb.png');
    await writeFile(bombPng, png);

    // Truncated variants (first half of a valid file).
    truncatedJpg = join(dir, 'truncated.jpg');
    const jpgBuf = await readFile(join(dir, 'valid.jpg'));
    await writeFile(truncatedJpg, jpgBuf.subarray(0, Math.floor(jpgBuf.length / 2)));
    truncatedPng = join(dir, 'truncated.png');
    const pngBuf = await readFile(join(dir, 'valid.png'));
    await writeFile(truncatedPng, pngBuf.subarray(0, Math.floor(pngBuf.length / 2)));

    validJpg = join(dir, 'valid.jpg');
    validPng = join(dir, 'valid.png');
    validWebp = join(dir, 'valid.webp');
    animWebp = join(dir, 'anim.webp');
    animPng = join(dir, 'anim.png');
    animGif = join(dir, 'anim.gif');
    tinyPng = join(dir, 'tiny.png');
    widePng = join(dir, 'wide.png');
  });

  after(async () => {
    assert.deepEqual(await leftoverTempDirs(), [], 'no hof-photo temp dirs may leak');
    assert.deepEqual(photoLimiterStats().active, 0);
    assert.deepEqual(photoLimiterStats().queued, 0);
    await rm(dir, { recursive: true, force: true });
    await rm(tmpParent, { recursive: true, force: true });
  });

  test('exports and sniffImageType magic bytes', async () => {
    assert.equal(MAX_BYTES, 400 * 1024);
    assert.equal(sniffImageType(await readFile(validJpg)), 'jpeg');
    assert.equal(sniffImageType(await readFile(validPng)), 'png');
    assert.equal(sniffImageType(await readFile(validWebp)), 'webp');
    assert.equal(sniffImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
    assert.equal(sniffImageType(Buffer.from('GIF89a........')), null);
    assert.equal(sniffImageType(Buffer.alloc(3)), null);
    assert.equal(sniffImageType(null), null);
    assert.equal(sniffImageType(undefined), null);
  });

  test('valid JPEG/PNG/WebP -> 512x512 JPEG, sha256 of output, no EXIF bytes', async () => {
    for (const [file, kind] of [[validJpg, 'jpeg'], [validPng, 'png'], [validWebp, 'webp']]) {
      const input = await readFile(file);
      assert.equal(sniffImageType(input), kind);
      const result = await processPhoto(input, { tmpDir: tmpParent });
      assert.equal(result.width, 512);
      assert.equal(result.height, 512);
      assert.equal(result.bytes, result.jpeg.length);
      assert.ok(result.bytes > 0 && result.bytes < 200 * 1024, `output size ${result.bytes}`);
      assert.equal(sniffImageType(result.jpeg), 'jpeg');
      assert.equal(result.sha256, createHash('sha256').update(result.jpeg).digest('hex'));
      const outLatin = result.jpeg.toString('latin1');
      assert.ok(!outLatin.includes('Exif'), 'EXIF must be stripped');
      assert.ok(!outLatin.toLowerCase().includes('gps'), 'GPS must be stripped');
      const outFile = join(dir, `probe-${kind}.jpg`);
      await writeFile(outFile, result.jpeg);
      const probed = await probeFile(outFile);
      assert.equal(probed.streams.length, 1);
      assert.equal(probed.streams[0].codec_name, 'mjpeg');
      assert.equal(probed.streams[0].width, 512);
      assert.equal(probed.streams[0].height, 512);
      assert.deepEqual(await leftoverTempDirs(), []);
    }
  });

  test('Uint8Array input is accepted (subarray view respected)', async () => {
    const full = await readFile(validJpg);
    const view = new Uint8Array(full.buffer, full.byteOffset, full.byteLength);
    const result = await processPhoto(view, { tmpDir: tmpParent });
    assert.equal(result.width, 512);
  });

  test('EXIF orientation 6 is honoured: stored left/right becomes top/bottom', async () => {
    const result = await processPhoto(await readFile(exifJpg), { tmpDir: tmpParent });
    const outFile = join(dir, 'exif-out.jpg');
    await writeFile(outFile, result.jpeg);
    const topMid = await pixelAt(outFile, 248, 8);
    const bottomMid = await pixelAt(outFile, 248, 496);
    // Stored left half is red, right half blue. Orientation 6 (90 CW)
    // puts red on top and blue at the bottom. Without autorotate the
    // top-middle would be a red/blue boundary mix and left/right would
    // differ instead — top red + bottom blue proves rotation happened.
    assert.ok(topMid[0] > 150 && topMid[2] < 100, `top-mid should be red, got ${topMid}`);
    assert.ok(bottomMid[2] > 150 && bottomMid[0] < 100, `bottom-mid should be blue, got ${bottomMid}`);
    const outLatin = result.jpeg.toString('latin1');
    assert.ok(!outLatin.includes('Exif'), 'orientation EXIF must not survive re-encode');
  });

  test('size cap first: 0 bytes -> empty, 1 MB -> too_large, override honoured', async () => {
    await expectPhotoError(processPhoto(Buffer.alloc(0)), 'empty');
    await expectPhotoError(processPhoto(null), 'bad_type');
    const big = Buffer.alloc(1024 * 1024);
    (await readFile(validJpg)).copy(big);
    await expectPhotoError(processPhoto(big), 'too_large');
    await expectPhotoError(processPhoto(await readFile(validJpg), { maxBytes: 16 }), 'too_large');
    // Exactly at the cap is a sniff question, not a size rejection:
    // a valid JPEG padded with trailing zeros to MAX_BYTES re-encodes fine.
    const atCap = Buffer.alloc(MAX_BYTES);
    (await readFile(validJpg)).copy(atCap);
    const ok = await processPhoto(atCap, { tmpDir: tmpParent });
    assert.equal(ok.width, 512);
  });

  test('non-images -> bad_type (random, SVG, HTML, PDF, ZIP, GIF, BMP, HEIC, TIFF)', async () => {
    const randomBytes = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 37 + 11) % 256));
    await expectPhotoError(processPhoto(randomBytes), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.from('<!DOCTYPE html><html><body><script>alert(1)</script></body></html>')), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF')), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)])), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(64)])), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([Buffer.from('BM', 'latin1'), Buffer.alloc(64)])), 'bad_type');
    const heicSized = Buffer.alloc(64);
    heicSized.write('ftypheic', 4, 'latin1');
    await expectPhotoError(processPhoto(heicSized), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([Buffer.from([0x49, 0x49, 0x2a, 0x00]), Buffer.alloc(64)])), 'bad_type');
  });

  test('polyglots: valid image + second container -> bad_type', async () => {
    const jpg = await readFile(validJpg);
    const png = await readFile(validPng);
    await expectPhotoError(processPhoto(Buffer.concat([jpg, Buffer.from('<script>alert(1)</script>')])), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([jpg, Buffer.from('%PDF-1.7 trailing')])), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([jpg, Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(32)])), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([jpg, Buffer.from('GIF89a....')])), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([png, Buffer.from('<svg onload="alert(1)"/>')])), 'bad_type');
    await expectPhotoError(processPhoto(Buffer.concat([jpg, Buffer.from('<html><body>x</body></html>')])), 'bad_type');
  });

  test('animated WebP/APNG -> animated; GIF -> bad_type', async () => {
    await expectPhotoError(processPhoto(await readFile(animWebp)), 'animated');
    await expectPhotoError(processPhoto(await readFile(animPng)), 'animated');
    await expectPhotoError(processPhoto(await readFile(animGif)), 'bad_type');
  });

  test('dimensions: 63x63, 5000-wide, 60000x60000 bomb header -> bad_dimensions', async () => {
    await expectPhotoError(processPhoto(await readFile(tinyPng)), 'bad_dimensions');
    await expectPhotoError(processPhoto(await readFile(widePng)), 'bad_dimensions');
    await expectPhotoError(processPhoto(await readFile(bombPng)), 'bad_dimensions');
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  test('truncated JPEG/PNG -> decode_failed (no partial picture silently accepted)', async () => {
    await expectPhotoError(processPhoto(await readFile(truncatedJpg), { tmpDir: tmpParent }), 'decode_failed');
    await expectPhotoError(processPhoto(await readFile(truncatedPng), { tmpDir: tmpParent }), 'decode_failed');
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  test('sha256 stability: same input -> identical output bytes and hash', async () => {
    const input = await readFile(validJpg);
    const a = await processPhoto(input, { tmpDir: tmpParent });
    const b = await processPhoto(input, { tmpDir: tmpParent });
    assert.equal(a.sha256, b.sha256);
    assert.ok(a.jpeg.equals(b.jpeg), 'bitexact re-encode must be deterministic');
  });

  test('timeout: hung ffmpeg (fake binary) -> timeout + temp cleanup', async () => {
    const fakeBin = join(dir, 'fake-ffmpeg-hang.sh');
    await writeFile(fakeBin, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
    await chmod(fakeBin, 0o755);
    const started = Date.now();
    await expectPhotoError(
      processPhoto(await readFile(validJpg), { tmpDir: tmpParent, ffmpegPath: fakeBin, encodeTimeoutMs: 400 }),
      'timeout',
    );
    assert.ok(Date.now() - started < 5000, 'timeout must fire promptly, not after the sleep');
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  test('timeout: hung probe via injected spawnFn -> timeout + temp cleanup', async () => {
    const hangingSpawn = (file, args, options) => {
      if (String(file).includes('ffprobe')) return new Promise(() => {}); // never settles
      return execFileAsync(file, args, options);
    };
    await expectPhotoError(
      processPhoto(await readFile(validJpg), { tmpDir: tmpParent, spawnFn: hangingSpawn, probeTimeoutMs: 300 }),
      'timeout',
    );
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  test('missing ffmpeg binary -> decode_failed (no crash, temp cleaned)', async () => {
    await expectPhotoError(
      processPhoto(await readFile(validJpg), { tmpDir: tmpParent, ffmpegPath: join(dir, 'no-such-ffmpeg') }),
      'decode_failed',
    );
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  test('filename-shaped opts are ignored: no name ever reaches a path', async () => {
    const before = (await readdir(dir)).sort();
    const result = await processPhoto(await readFile(validJpg), {
      tmpDir: tmpParent,
      filename: '../../../evil.jpg',
      name: '../../etc/evil.png',
    });
    assert.equal(result.width, 512);
    assert.deepEqual((await readdir(dir)).sort(), before, 'no traversal file may appear');
    await assert.rejects(stat(join(dir, 'evil.jpg')));
    assert.deepEqual(await leftoverTempDirs(), []);
  });

  test('concurrency: 2 running + 8 queued, 11th -> busy; slots drain clean', async () => {
    const delayingSpawn = async (file, args, options) => {
      if (String(file).includes('ffmpeg')) {
        await new Promise((r) => setTimeout(r, 120));
      }
      return execFileAsync(file, args, options);
    };
    const input = await readFile(validJpg);
    const runs = Array.from({ length: 11 }, () =>
      processPhoto(input, { tmpDir: tmpParent, spawnFn: delayingSpawn }));
    const settled = await Promise.allSettled(runs);
    const busy = settled.filter((s) => s.status === 'rejected' && s.reason?.code === 'busy');
    const ok = settled.filter((s) => s.status === 'fulfilled');
    const other = settled.filter(
      (s) => s.status === 'rejected' && s.reason?.code !== 'busy',
    );
    assert.equal(busy.length, 1, `expected exactly 1 busy, got ${busy.length}: ${settled.map((s) => s.status === 'rejected' ? s.reason.code : 'ok').join(',')}`);
    assert.equal(ok.length, 10);
    assert.equal(other.length, 0, `unexpected errors: ${other.map((s) => String(s.reason)).join(' | ')}`);
    assert.deepEqual(photoLimiterStats(), { active: 0, queued: 0, maxConcurrent: 2, maxQueue: 8 });
    assert.deepEqual(await leftoverTempDirs(), []);
  });
});
