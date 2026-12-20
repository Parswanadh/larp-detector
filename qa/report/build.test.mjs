import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { readFile } from 'node:fs/promises';
import { esc, renderReport, countChecks, pngVariance, audioMagic, latencyStatus, trunc, maskId, parseServerTiming } from './build.mjs';

const fixture = {
  meta: { base: 'http://127.0.0.1:8787', timestamp: '2026-12-20T00:00:00Z', gitCommit: 'abc1234', serverCommit: 'n/a' },
  checks: [
    { section: 'INFRA', id: 'infra.health', name: 'Health', expected: '200', status: 'PASS', actual: 'HTTP 200', durationMs: 12, provenance: 'measured', detail: {} },
    { section: 'GAME API', id: 'game.topic', name: 'Topic', expected: 'topic extracted', status: 'FAIL', actual: 'HTTP 500', durationMs: 40, provenance: 'measured', detail: { transcript: '<img src=x onerror=alert(1)>' } },
    { section: 'REALTIME', id: 'realtime.mint', name: 'Realtime', expected: '200', status: 'SKIP', actual: 'unavailable', durationMs: null, provenance: 'not run', detail: {} },
  ],
  gallery: [], cases: [], waterfall: [],
  latency: [{ step: 'verdict_text_ms', measuredMs: 6500, budgetP50: 7000, budgetP90: 11000 }],
};

test('renderer: sections, verdict counts, provenance tags', () => {
  const html = renderReport(fixture);
  assert.match(html, /1 of 3 checks passed/);
  assert.match(html, /WORKS, WITH FAILURES SHOWN BELOW/);
  assert.match(html, /INFRA/); assert.match(html, /GAME API/); assert.match(html, /REALTIME/);
  assert.match(html, /provenance: measured/); assert.match(html, /provenance: not run/);
  assert.match(html, /Not verified here/);
  assert.match(html, /Latency scorecard/);
  assert.doesNotMatch(html, /https?:\/\/(?!127\.0\.0\.1)/); // no external resources (base URL text excluded by lookahead host)
});

test('renderer: XSS in transcript is escaped, never raw', () => {
  const html = renderReport(fixture);
  assert.doesNotMatch(html, /<img src=x onerror/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
});

test('renderer is self-contained: inline CSS/JS only', () => {
  const html = renderReport(fixture);
  assert.match(html, /<style>/);
  assert.doesNotMatch(html, /<script src=/);
  assert.doesNotMatch(html, /<link[^>]+href=/);
});

test('countChecks', () => {
  assert.deepEqual(countChecks(fixture.checks), { PASS: 1, FAIL: 1, SKIP: 1, total: 3 });
  assert.deepEqual(countChecks([]), { PASS: 0, FAIL: 0, SKIP: 0, total: 0 });
});

test('esc escapes html metachars', () => {
  assert.equal(esc('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.equal(trunc('abcdef', 3), 'abc…[truncated]');
  assert.equal(maskId('abcdefghij'), 'abcdef…');
});

test('audioMagic detects containers', () => {
  assert.equal(audioMagic(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0])), 'webm/matroska');
  assert.equal(audioMagic(Buffer.from('ID3....')), 'mp3 (ID3)');
  assert.equal(audioMagic(Buffer.from('OggSxxxx')), 'ogg/opus');
  assert.equal(audioMagic(Buffer.from('RIFFxxxxWAVE')), 'wav');
  assert.equal(audioMagic(Buffer.from('zzzz')), null);
});

test('parseServerTiming + latencyStatus', () => {
  assert.deepEqual(parseServerTiming('extract;dur=10, stt;dur=200, llm;dur=900, total;dur=1200'), { extract: 10, stt: 200, llm: 900, total: 1200 });
  assert.equal(latencyStatus(500, { p50: 1000, p90: 2000 }), 'within p50 budget');
  assert.equal(latencyStatus(1500, { p50: 1000, p90: 2000 }), 'within p90 budget');
  assert.equal(latencyStatus(3000, { p50: 1000, p90: 2000 }), 'over p90 budget');
  assert.equal(latencyStatus(null, { p50: 1, p90: 2 }), 'not measured');
});

// minimal PNG encoder (8-bit RGB, filter 0 rows) for variance tests
const CRC_TABLE = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function makePng(w, h, pixel) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < h; y++) { const row = Buffer.alloc(1 + w * 3); for (let x = 0; x < w; x++) { const [r, g, b] = pixel(x, y); row[1 + x * 3] = r; row[2 + x * 3] = g; row[3 + x * 3] = b; } rows.push(row); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}

test('pngVariance: solid frame ~0, checkerboard high, garbage -1', () => {
  const solid = pngVariance(makePng(16, 16, () => [0, 0, 0]));
  assert.ok(Math.abs(solid.variance) < 1, 'solid variance ' + solid.variance);
  const check = pngVariance(makePng(16, 16, (x, y) => ((x + y) % 2 ? [255, 255, 255] : [0, 0, 0])));
  assert.ok(check.variance > 1000, 'checker variance ' + check.variance);
  assert.equal(pngVariance(Buffer.from('not a png')).variance, -1);
});

test('fixture file on disk renders', async () => {
  const data = JSON.parse(await readFile(new URL('./fixtures/sample-results.json', import.meta.url), 'utf8'));
  const html = renderReport(data);
  assert.match(html, /checks passed/);
});
