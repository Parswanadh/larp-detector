// qa/hof/fixtures.mjs — synthetic image fixtures for Hall of Fame QA.
// Tiny pure-JS PNG encoder (zlib). NEVER real people: solid/geometric/cartoon
// procedural avatars only (PRD §9). Deterministic: same seed -> same bytes.
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const CRC_TABLE = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** Encode RGB(A) pixels. pixel(x,y)->[r,g,b] (alpha 255). Filter-0 rows. */
export function encodePng(w, h, pixel) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const rows = [];
  for (let y = 0; y < h; y++) {
    const row = Buffer.alloc(1 + w * 3);
    for (let x = 0; x < w; x++) { const [r, g, b] = pixel(x, y); row[1 + x * 3] = r & 255; row[2 + x * 3] = g & 255; row[3 + x * 3] = b & 255; }
    rows.push(row);
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
/** Deterministic PRNG (mulberry32) from a string seed. */
export function seededRng(str) {
  let h = 2166136261 >>> 0; const s = String(str);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  let a = h >>> 0;
  return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** Cartoon/geometric procedural avatar (face silhouette), seeded by name. No real person. */
export function makeProceduralAvatar(seed = 'demo', size = 64) {
  const rnd = seededRng(seed);
  const hue = Math.floor(rnd() * 360), accent = Math.floor(rnd() * 360);
  const bg = [20 + Math.floor(rnd() * 40), 16, 48];
  const skin = [180 + Math.floor(rnd() * 60), 130 + Math.floor(rnd() * 50), 90 + Math.floor(rnd() * 50)];
  const hairC = [Math.floor(rnd() * 200), Math.floor(rnd() * 120), Math.floor(rnd() * 120)];
  const eyeDx = 0.32 + rnd() * 0.08;
  const hsl = (h, s, l) => { const f = (n) => { const k = (n + h / 30) % 12; const a = s * Math.min(l, 1 - l); const v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); return Math.round(255 * v); }; return [f(0), f(8), f(4)]; };
  const bgC = hsl(hue, 0.5, 0.22), acC = hsl(accent, 0.8, 0.55);
  void bg;
  return encodePng(size, size, (x, y) => {
    const u = x / size, v = y / size;
    // background gradient + neon band
    let c = [bgC[0], bgC[1], Math.min(255, bgC[2] + Math.floor(v * 40))];
    if (Math.abs(v - 0.12) < 0.02) c = acC;
    if (Math.abs(v - 0.9) < 0.015) c = acC;
    // shoulders (shirt)
    if (v > 0.78 && Math.abs(u - 0.5) < 0.34 - (v - 0.78) * 0.4) c = acC;
    // head ellipse
    const dx = (u - 0.5) / 0.21, dy = (v - 0.42) / 0.26;
    if (dx * dx + dy * dy < 1) c = skin;
    // hair cap (top of head)
    if (dx * dx + dy * dy < 1 && v < 0.3 + Math.abs(u - 0.5) * 0.3) c = hairC;
    // eyes
    const eye = (cx) => Math.abs(u - cx) < 0.035 && Math.abs(v - 0.42) < 0.022;
    if (eye(0.5 - eyeDx / 2) || eye(0.5 + eyeDx / 2)) c = [15, 15, 25];
    // mouth arc (approx: thin band)
    if (Math.abs(u - 0.5) < 0.07 && Math.abs(v - 0.55) < 0.012) c = [90, 40, 40];
    return c;
  });
}
// 8x8 solid JPEG/WebP generated once with ffmpeg lavfi (no real people); embedded for offline determinism.
const TINY_JPEG_B64 = '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgKCgsKCw0NDQ0NDRAPEBAQEBAQEBAQEBASEhIVFRUSEhIQEBISFBQVFRcXFxUVFRUXFxkZGR4eHBwjIyQrKzP/xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAIAAgDASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z';
const WEBP_B64 = 'UklGRjgAAABXRUJQVlA4ICwAAACQAQCdASoIAAgAAgA0JaACdLoAA5gA/vmTb/+QH/+QH/+QH/8gP+IXeyAwAA==';
export function makeTinyJpeg() { return Buffer.from(TINY_JPEG_B64, 'base64'); }
export function makeTinyWebp() { return Buffer.from(WEBP_B64, 'base64'); }
export function makeValidPng(w = 16, h = 16) { return encodePng(w, h, (x, y) => [(x * 16) & 255, (y * 16) & 255, 128]); }
/** JPEG with an EXIF APP1 segment (Orientation=6 + GPS-ish marker) inserted after SOI. */
export function makeExifJpeg() {
  const jpg = makeTinyJpeg();
  const exifPayload = Buffer.concat([
    Buffer.from('Exif\0\0', 'latin1'),
    Buffer.from('II*\0\x08\0\0\0\x01\0\x06\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0', 'latin1'),
    Buffer.from('GPS-MARKER-SECRET-XYZ', 'latin1'),
  ]);
  const segLen = Buffer.alloc(2); segLen.writeUInt16BE(exifPayload.length + 2);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1]), segLen, exifPayload]);
  return Buffer.concat([jpg.subarray(0, 2), app1, jpg.subarray(2)]);
}
/** Oversize body (>400 KB default cap) with valid PNG magic. */
export function makeOversizePng(bytes = 450 * 1024) {
  const head = makeValidPng(8, 8);
  const buf = Buffer.alloc(bytes, 0x41); head.copy(buf); return buf;
}
/** Polyglot: image magic prefix + script payload (must be rejected / never served as html). */
export function makePolyglot() {
  return Buffer.concat([makeTinyJpeg(), Buffer.from('<script>window.__xss=1</script><!--', 'latin1')]);
}
/** Decompression-bomb header: PNG IHDR claims 10000x10000, truncated IDAT. */
export function makeBombPngHeader() {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(10000, 0); ihdr.writeUInt32BE(10000, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.from([0x78, 0x9c, 0x00])), chunk('IEND', Buffer.alloc(0))]);
}
export function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 137 && buf[1] === 80 && buf[2] === 78 && buf[3] === 71) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
export function sha256hex(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
export const FIXTURE_BUILDERS = { png: makeValidPng, jpeg: makeTinyJpeg, webp: makeTinyWebp, exifJpeg: makeExifJpeg, oversizePng: makeOversizePng, polyglot: makePolyglot, bombPngHeader: makeBombPngHeader, avatar: makeProceduralAvatar };
