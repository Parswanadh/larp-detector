// qa/hof/visual.mjs — screenshot non-blank + perceptual-hash helpers.
// Reuses qa/report/build.mjs pngVariance/esc (same decoder lineage as qa/visual/run.mjs).
import zlib from 'node:zlib';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pngVariance, esc } from '../report/build.mjs';
export { pngVariance };

/** Decode an 8-bit non-interlaced PNG to a 8x8 average-hash (hex). Returns null on unsupported input. */
export function phashFromPng(buf) {
  try {
    let off = 8, w = 0, h = 0, bitDepth = 8, colorType = 6; const idat = [];
    while (off < buf.length) {
      const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8);
      const data = buf.subarray(off + 8, off + 8 + len);
      if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
      if (type === 'IDAT') idat.push(data);
      if (type === 'IEND') break;
      off += 12 + len;
    }
    if (!w || !h || bitDepth !== 8) return null;
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 4;
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = w * channels; const prev = new Uint8Array(stride); const cur = new Uint8Array(stride);
    const cells = new Float64Array(64); const counts = new Uint32Array(64);
    for (let y = 0; y < h; y++) {
      const rowOff = y * (stride + 1); const filter = raw[rowOff]; const row = raw.subarray(rowOff + 1, rowOff + 1 + stride);
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? cur[x - channels] : 0, b = prev[x], c = x >= channels ? prev[x - channels] : 0;
        let v = row[x];
        if (filter === 1) v = (v + a) & 255; else if (filter === 2) v = (v + b) & 255;
        else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
        else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255; }
        cur[x] = v;
      }
      const cy = Math.min(7, Math.floor((y / h) * 8));
      for (let x = 0; x < w; x += Math.max(1, Math.floor(w / 64))) {
        const cx = Math.min(7, Math.floor((x / w) * 8)); const idx = cy * 8 + cx;
        cells[idx] += cur[x * channels]; counts[idx]++;
      }
      prev.set(cur);
    }
    const avgs = cells.map((s, i) => (counts[i] ? s / counts[i] : 0));
    const mean = avgs.reduce((a, b) => a + b, 0) / 64;
    let hex = '';
    for (let i = 0; i < 64; i += 2) hex += (((avgs[i] >= mean) ? 2 : 0) | (avgs[i + 1] >= mean ? 1 : 0)).toString(16);
    return hex;
  } catch { return null; }
}
export function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let d = 0; for (let i = 0; i < a.length; i++) { let x = parseInt(a[i], 16) ^ parseInt(b[i], 16); while (x) { d += x & 1; x >>= 1; } } return d;
}
/** Non-blank = PNG decodes and pixel variance exceeds threshold (solid frame ≈ 0). */
export function isNonBlank(pngBuf, threshold = 25) {
  const s = pngVariance(pngBuf);
  return { ok: s.variance > threshold, variance: s.variance, mean: s.mean, w: s.w, h: s.h, phash: phashFromPng(pngBuf) };
}
export function renderScreenshotIndex(shots) {
  const rows = (shots || []).map((s) => '<figure><img src="' + esc(s.file) + '" alt="' + esc(s.label || s.file) + '"><figcaption>' + esc(s.label || s.file)
    + ' — variance=' + esc(s.variance ?? '—') + ' phash=' + esc(s.phash || '—') + ' nonBlank=' + (s.ok ? 'yes' : 'NO') + '</figcaption></figure>').join('\n');
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>HoF screenshots</title><style>body{font-family:system-ui;background:#111;color:#eee}figure{display:inline-block;margin:8px}img{max-width:420px;border:1px solid #555}figcaption{font-size:12px}</style></head><body><h1>Hall of Fame screenshots</h1>' + rows + '</body></html>';
}
export async function writeScreenshotIndex(outDir, shots) {
  await mkdir(outDir, { recursive: true });
  const p = path.join(outDir, 'index.html');
  await writeFile(p, renderScreenshotIndex(shots), 'utf8');
  return p;
}
