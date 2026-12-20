#!/usr/bin/env node
// Offline fuzz harness for server/hof/photo.js. Args only, e.g.:
//   node qa/hof/media/fuzz.mjs [--iterations=300] [--seed=1234] [--keep]
// Generates synthetic lavfi fixtures at runtime (no committed images),
// mutates them (bit flips, truncations, header splices, marker appends)
// with a seeded PRNG, and asserts processPhoto never crashes/hangs,
// only ever resolves with a valid 512x512 JPEG or rejects with a coded
// PhotoError, and never leaks temp dirs or limiter slots.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  MAX_BYTES,
  PhotoError,
  photoLimiterStats,
  processPhoto,
  sniffImageType,
} from '../../../server/hof/photo.js';

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  const out = { iterations: 300, seed: 1234, keep: false };
  for (const a of argv) {
    if (a === '--keep') out.keep = true;
    else if (a.startsWith('--iterations=')) out.iterations = Number(a.split('=')[1]);
    else if (a.startsWith('--seed=')) out.seed = Number(a.split('=')[1]);
    else throw new Error(`unknown arg: ${a}`);
  }
  if (!Number.isInteger(out.iterations) || out.iterations < 1) throw new Error('--iterations must be a positive integer');
  if (!Number.isFinite(out.seed)) throw new Error('--seed must be a number');
  return out;
}

// mulberry32: tiny deterministic PRNG so a failure reproduces from --seed.
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KNOWN_CODES = new Set([
  'too_large', 'empty', 'bad_type', 'bad_dimensions',
  'decode_failed', 'animated', 'timeout', 'busy',
]);

async function ff(args) {
  return execFileAsync('ffmpeg', ['-nostdin', '-y', '-v', 'error', ...args], { timeout: 30_000 });
}

function mutate(base, basesByKind, rand) {
  const mode = Math.floor(rand() * 5);
  const buf = Buffer.from(base); // copy; never mutate the fixture
  switch (mode) {
    case 0: { // bit flips
      const flips = 1 + Math.floor(rand() * 16);
      for (let i = 0; i < flips; i += 1) {
        const pos = Math.floor(rand() * buf.length);
        buf[pos] ^= 1 << Math.floor(rand() * 8);
      }
      return { kind: 'bitflips', buf };
    }
    case 1: // truncation
      return { kind: 'truncate', buf: buf.subarray(0, Math.floor(rand() * buf.length)) };
    case 2: { // header splice: another valid image's header over this body
      const kinds = Object.keys(basesByKind);
      const other = basesByKind[kinds[Math.floor(rand() * kinds.length)]];
      const headLen = 16 + Math.floor(rand() * 48);
      const merged = Buffer.concat([
        other.subarray(0, Math.min(headLen, other.length)),
        buf.subarray(headLen),
      ]);
      return { kind: 'header-splice', buf: merged };
    }
    case 3: { // append a second-container marker (polyglot bait)
      const markers = [
        Buffer.from('<script>alert(1)</script>'),
        Buffer.from('%PDF-1.7'),
        Buffer.from([0x50, 0x4b, 0x03, 0x04]),
        Buffer.from('GIF89a'),
        Buffer.from('<svg onload="x"/>'),
      ];
      return { kind: 'append-marker', buf: Buffer.concat([buf, markers[Math.floor(rand() * markers.length)]]) };
    }
    default: { // random byte overwrites in the header region
      const hits = 1 + Math.floor(rand() * 8);
      for (let i = 0; i < hits; i += 1) {
        buf[Math.floor(rand() * Math.min(64, buf.length))] = Math.floor(rand() * 256);
      }
      return { kind: 'header-bytes', buf };
    }
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const rand = rng(opts.seed);
  const work = await mkdtemp(join(tmpdir(), 'hof-fuzz-'));
  const tmpParent = join(work, 'tmpparent');
  const failures = [];
  const byOutcome = {};
  let maxMs = 0;
  try {
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=1', '-frames:v', '1', '-q:v', '3', join(work, 'base.jpg')]);
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=1', '-frames:v', '1', join(work, 'base.png')]);
    await ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=1', '-frames:v', '1', '-c:v', 'libwebp', join(work, 'base.webp')]);
    const basesByKind = {
      jpeg: await readFile(join(work, 'base.jpg')),
      png: await readFile(join(work, 'base.png')),
      webp: await readFile(join(work, 'base.webp')),
    };
    const bases = Object.values(basesByKind);

    for (let i = 0; i < opts.iterations; i += 1) {
      const base = bases[Math.floor(rand() * bases.length)];
      const { kind, buf } = mutate(base, basesByKind, rand);
      if (buf.length > MAX_BYTES) {
        byOutcome.too_large = (byOutcome.too_large ?? 0) + 1;
        continue;
      }
      const started = performance.now();
      try {
        const result = await processPhoto(buf, {
          tmpDir: tmpParent,
          probeTimeoutMs: 2000,
          encodeTimeoutMs: 3000,
        });
        const ms = performance.now() - started;
        maxMs = Math.max(maxMs, ms);
        if (result.width !== 512 || result.height !== 512 || sniffImageType(result.jpeg) !== 'jpeg'
          || result.sha256 !== createHash('sha256').update(result.jpeg).digest('hex')
          || result.bytes !== result.jpeg.length) {
          failures.push(`iter ${i} (${kind}): resolved with invalid result`);
        } else {
          byOutcome.ok = (byOutcome.ok ?? 0) + 1;
        }
      } catch (err) {
        const ms = performance.now() - started;
        maxMs = Math.max(maxMs, ms);
        if (!(err instanceof PhotoError) || !KNOWN_CODES.has(err.code)) {
          failures.push(`iter ${i} (${kind}): non-PhotoError or unknown code: ${err?.stack ?? err}`);
        } else {
          byOutcome[err.code] = (byOutcome[err.code] ?? 0) + 1;
        }
        if (ms > 9000) failures.push(`iter ${i} (${kind}): call took ${Math.round(ms)}ms (possible hang)`);
      }
    }

    const leftovers = (await readdir(tmpParent).catch(() => []))
      .filter((e) => e.startsWith('hof-photo-'));
    if (leftovers.length > 0) failures.push(`leaked temp dirs: ${leftovers.join(', ')}`);
    const stats = photoLimiterStats();
    if (stats.active !== 0 || stats.queued !== 0) failures.push(`limiter not drained: ${JSON.stringify(stats)}`);
  } finally {
    if (!opts.keep) {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    } else {
      console.log(`kept fuzz workdir: ${work}`);
    }
  }

  console.log(`iterations=${opts.iterations} seed=${opts.seed}`);
  console.log(`outcomes: ${JSON.stringify(byOutcome)}`);
  console.log(`max call ms=${Math.round(maxMs)}`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL ${f}`);
    console.error(`fuzz: ${failures.length} failure(s)`);
    process.exit(1);
  }
  console.log('fuzz: PASS (no crash/hang/leak; only coded rejections or valid 512x512 JPEGs)');
}

main().catch((err) => {
  console.error(`fuzz harness error: ${err?.stack ?? err}`);
  process.exit(1);
});
