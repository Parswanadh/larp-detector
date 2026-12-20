#!/usr/bin/env node
// Offline benchmark for server/hof/photo.js (docs/HOF-PHOTO.md numbers).
// Args only, e.g.:  node qa/hof/media/bench.mjs [--n=30]
// Generates a ~300 KB 1280x960 JPEG at runtime with ffmpeg lavfi
// (testsrc2 + mild noise; never commits a binary fixture), warms up,
// then times n sequential processPhoto() calls and reports p50/p90
// (nearest-rank), min/max/mean, parent RSS delta, and the encode
// child's peak RSS measured once via /usr/bin/time -v.
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { processPhoto } from '../../../server/hof/photo.js';

const execFileAsync = promisify(execFile);

function parseArgs(argv) {
  let n = 30;
  for (const a of argv) {
    if (a.startsWith('--n=')) n = Number(a.split('=')[1]);
    else throw new Error(`unknown arg: ${a}`);
  }
  if (!Number.isInteger(n) || n < 1) throw new Error('--n must be a positive integer');
  return { n };
}

function percentile(sorted, p) {
  // nearest-rank
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function main() {
  const { n } = parseArgs(process.argv.slice(2));
  const work = await mkdtemp(join(tmpdir(), 'hof-photo-bench-'));
  try {
    // Tune noise down until the fixture fits the 400 KB intake cap with
    // headroom (target ~300 KB). The lavfi noise filter in ffmpeg 6.1 has
    // no seed option, so the fixture is regenerated fresh on every run;
    // the loop guards the intake cap and the script reports the actual
    // byte size it timed.
    let fixture = null;
    for (const alls of [14, 12, 10, 8]) {
      const candidate = join(work, `bench-${alls}.jpg`);
      await execFileAsync('ffmpeg', [
        '-nostdin', '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=1280x960:rate=1',
        '-vf', `noise=alls=${alls}:allf=t`,
        '-frames:v', '1', '-q:v', '4', candidate,
      ], { timeout: 60_000 });
      const { size } = await stat(candidate);
      fixture = { path: candidate, bytes: size, alls };
      if (size >= 200 * 1024 && size <= 390 * 1024) break;
    }
    const input = await readFile(fixture.path);
    console.log(`fixture: 1280x960 JPEG noise alls=${fixture.alls} bytes=${fixture.bytes} (${(fixture.bytes / 1024).toFixed(1)} KiB)`);

    // Warmup (binary caches, allocator) — not timed.
    for (let i = 0; i < 3; i += 1) await processPhoto(input);

    const rssBefore = process.memoryUsage().rss;
    const samples = [];
    let lastSha = null;
    let outBytes = 0;
    for (let i = 0; i < n; i += 1) {
      const t0 = performance.now();
      const result = await processPhoto(input);
      samples.push(performance.now() - t0);
      lastSha = result.sha256;
      outBytes = result.bytes;
    }
    const rssAfter = process.memoryUsage().rss;
    const sorted = [...samples].sort((a, b) => a - b);
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length;
    console.log(`n=${n} sequential processPhoto (probe+encode, 512x512 q80)`);
    console.log(`p50 ms=${percentile(sorted, 50).toFixed(1)}`);
    console.log(`p90 ms=${percentile(sorted, 90).toFixed(1)}`);
    console.log(`min ms=${sorted[0].toFixed(1)} mean ms=${mean.toFixed(1)} max ms=${sorted[sorted.length - 1].toFixed(1)}`);
    console.log(`output bytes=${outBytes} sha256=${lastSha}`);
    console.log(`parent rss before MB=${(rssBefore / 1048576).toFixed(1)} after MB=${(rssAfter / 1048576).toFixed(1)} delta MB=${((rssAfter - rssBefore) / 1048576).toFixed(1)}`);

    // Encode-child peak RSS, one representative run under /usr/bin/time -v
    // with the same filter/quality settings processPhoto uses.
    const childOut = join(work, 'bench-child.jpg');
    try {
      const { stderr } = await execFileAsync('/usr/bin/time', ['-v', 'ffmpeg',
        '-nostdin', '-y', '-v', 'error',
        '-err_detect', 'explode', '-fflags', '+bitexact',
        '-protocol_whitelist', 'file', '-i', fixture.path,
        '-map', '0:v:0',
        '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=512:512:flags=lanczos,format=yuvj420p",
        '-frames:v', '1', '-c:v', 'mjpeg', '-q:v', '3', '-threads', '1',
        '-map_metadata', '-1', '-flags:v', '+bitexact', childOut,
      ], { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 });
      const match = /Maximum resident set size \(kbytes\)\s*:\s*(\d+)/.exec(stderr);
      if (match) {
        const kb = Number(match[1]);
        console.log(`encode child peak rss MB=${(kb / 1024).toFixed(1)} (time -v, single representative encode)`);
      } else {
        console.log('encode child peak rss: /usr/bin/time reported no maxrss line');
      }
    } catch (err) {
      console.log(`encode child peak rss: unavailable (${err?.message ?? err})`);
    }
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(`bench error: ${err?.stack ?? err}`);
  process.exit(1);
});
