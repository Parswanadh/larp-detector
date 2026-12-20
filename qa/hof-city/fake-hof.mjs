#!/usr/bin/env node
// Fake Hall-of-Fame backend implementing PRD §6 player-facing GETs.
// Usage: node fake-hof.mjs [port=8833] [distDir] [--empty] [--error]
// Serves /api/hof, /api/hof/:id, /api/hof/stats, /api/hof/photos/:id.png
// and the built SPA from distDir same-origin. 300 seeded synthetic entries;
// procedural portraits are PNGs drawn here with a tiny pure-JS PNG encoder (zlib).
import http from 'node:http';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import zlib from 'node:zlib';

const args = process.argv.slice(2);
const port = Number(args.find((a) => /^\d+$/.test(a)) || 8833);
const distDir = args.find((a) => a.startsWith('/') || a.startsWith('.')) || '/tmp/opencode/hof-city/dist';
const EMPTY = args.includes('--empty');
const ERROR = args.includes('--error');

function crc32(buf) {
  let table = crc32.t || (crc32.t = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })());
  let c = 0xffffffff;
  for (const b of buf) c = table[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
export function encodePng(w, h, pixels) { // pixels: Uint8Array RGBA row-major
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { raw[y * (w * 4 + 1)] = 0; raw.set(pixels.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1); }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function hash(s) { let h = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function mulberry(a) { return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

const FIRST = ['Priya', 'Marco', 'Yuki', 'Zainab', 'Lukas', 'Amara', 'Kenji', 'Sofia', 'Ravi', 'Elena', 'Omar', 'Nina', 'Diego', 'Mei', 'Felix', 'Anya', 'Carlos', 'Ingrid', 'Tariq', 'Noor', 'Bruno', 'Sana', 'Viktor', 'Lena', 'Hassan'];
const LAST = ['K.', 'R.', 'M.', 'S.', 'P.', 'D.', 'V.', 'T.', 'A.', 'B.'];
const TOPICS = ['time-travel barista', 'dragon accountant', 'haunted lighthouse keeper', 'robot sommelier', 'underground chess champion', 'midnight florist', 'spy librarian', 'volcano tour guide', 'clockwork detective', 'pirate cartographer', 'sleep clinic dream thief', 'mermaid electrician'];
const SCEN = [{ id: 'nightclub', name: 'The Velvet Rope' }, { id: 'casino', name: 'Casino Royale-ish' }, { id: 'masquerade', name: 'Masked Ball' }];
const REVIEWS = ['Talked past the velvet rope like they owned the place.', 'The bouncer almost applauded. Almost.', 'Smooth enough to make security suspicious.', 'A pitch so good the queue clapped.', 'Cool under interrogation. Suspiciously cool.', 'Delivered the lie with a straight face and a wink.'];

function makeEntries(n) {
  const out = [];
  const now = Date.now();
  for (let i = 0; i < n; i++) {
    const rnd = mulberry(hash('seed-' + i));
    let name = `${FIRST[Math.floor(rnd() * FIRST.length)]} ${LAST[Math.floor(rnd() * LAST.length)]}`;
    if (i === 0) name = '#1 Champion';
    if (i === 6) name = '<img src=x onerror=alert(1)>';
    if (i === 7) name = '‮'.repeat(3) + 'RTL Tricky';
    if (i === 8) name = 'A'.repeat(200);
    if (i === 9) name = 'éclair ★';
    if (i === 10) name = '  Spaces   Everywhere  ';
    const score = i === 0 ? 99 : Math.round(99 - i * 0.22 - rnd() * 3);
    out.push({
      id: `e${i + 1}`, rank: i + 1, display_name: name,
      topic: TOPICS[Math.floor(rnd() * TOPICS.length)],
      score: Math.max(41, Math.min(99, score)), required: 70,
      review_line: REVIEWS[Math.floor(rnd() * REVIEWS.length)],
      photo_url: i % 3 !== 2 ? `/api/hof/photos/e${i + 1}.png` : null,
      avatar_seed: `seed-${i}`, scenario: SCEN[Math.floor(rnd() * SCEN.length)],
      is_seed: i < 12, created_at: new Date(now - i * 37 * 60000).toISOString(),
    });
  }
  out.sort((a, b) => b.score - a.score || a.created_at.localeCompare(b.created_at));
  out.forEach((e, idx) => { e.rank = idx + 1; });
  return out;
}
let ENTRIES = EMPTY ? [] : makeEntries(300);

function portraitPng(entry) {
  const rnd = mulberry(hash(entry.avatar_seed));
  const W = 128, H = 128, px = new Uint8Array(W * H * 4);
  const bg = [20 + rnd() * 40, 10 + rnd() * 25, 30 + rnd() * 40];
  const skin = [180 + rnd() * 60, 120 + rnd() * 60, 80 + rnd() * 40];
  const hair = [30 + rnd() * 120, 20 + rnd() * 60, 20 + rnd() * 80];
  const accent = [150 + rnd() * 100, 40 + rnd() * 60, 80 + rnd() * 80];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const o = (y * W + x) * 4;
    let r = bg[0], g = bg[1], b = bg[2];
    const dx = x - 64, dy = y - 56;
    if ((dx * dx) / 900 + (dy * dy) / 1156 < 1) { r = skin[0]; g = skin[1]; b = skin[2]; }
    if (y > 94) { r = accent[0] * 0.7; g = accent[1] * 0.7; b = accent[2] * 0.7; } // shoulders
    if (y > 86 && y <= 94 && Math.abs(dx) < 10) { r = skin[0] * 0.85; g = skin[1] * 0.85; b = skin[2] * 0.85; } // neck
    if (dy < -14 && (dx * dx) / 1156 + (dy * dy) / 700 < 1) { r = hair[0]; g = hair[1]; b = hair[2]; } // hair cap
    if (Math.abs(y - 58) < 3 && Math.abs(Math.abs(dx) - 12) < 4) { r = 20; g = 20; b = 20; } // eyes
    if (Math.abs(y - 74) < 2 && Math.abs(dx) < 10) { r = 130; g = 45; b = 55; } // mouth hint
    px[o] = r | 0; px[o + 1] = g | 0; px[o + 2] = b | 0; px[o + 3] = 255;
  }
  return encodePng(W, H, px);
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (p.startsWith('/api/hof') && ERROR) { res.writeHead(503, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'hof unavailable' })); }
  if (p === '/api/hof/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=10' });
    return res.end(JSON.stringify({ total: ENTRIES.length, today: ENTRIES.filter((e) => Date.now() - +new Date(e.created_at) < 864e5).length, top_score: ENTRIES[0]?.score ?? null, enabled: true }));
  }
  if (p === '/api/hof') {
    const board = url.searchParams.get('board') || 'alltime';
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit') || 300)));
    const cursor = url.searchParams.get('cursor');
    let list = ENTRIES;
    const now = Date.now();
    if (board === 'week') list = ENTRIES.filter((e) => now - +new Date(e.created_at) < 7 * 864e5);
    if (board === 'today') list = ENTRIES.filter((e) => now - +new Date(e.created_at) < 864e5);
    let start = 0;
    if (cursor) { const idx = list.findIndex((e) => e.id === cursor); if (idx >= 0) start = idx + 1; }
    const page = list.slice(start, start + limit);
    const next = start + limit < list.length ? page[page.length - 1]?.id ?? null : null;
    const body = JSON.stringify({ board, entries: page, total: list.length, updated_at: new Date().toISOString(), next_cursor: next });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=10', ETag: `"hof-${board}-${list.length}-${start}"` });
    return res.end(body);
  }
  const one = p.match(/^\/api\/hof\/photos\/(e\d+)\.png$/);
  if (one) {
    const e = ENTRIES.find((x) => x.id === one[1]);
    if (!e) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600, immutable', 'X-Content-Type-Options': 'nosniff' });
    return res.end(portraitPng(e));
  }
  const single = p.match(/^\/api\/hof\/(e\d+)$/);
  if (single) {
    const e = ENTRIES.find((x) => x.id === single[1]);
    if (!e) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"error":"not found"}'); }
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(e));
  }
  if (p === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (p === '/api/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true,"mock":true}'); }
  if (p.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{}'); }
  // SPA static
  let file = p === '/' ? join(distDir, 'index.html') : join(distDir, p);
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(distDir, 'index.html');
  if (!existsSync(file)) { res.writeHead(404); return res.end('no dist — build first'); }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
});
server.listen(port, () => console.log(`fake-hof on :${port} dist=${distDir} entries=${ENTRIES.length}`));
