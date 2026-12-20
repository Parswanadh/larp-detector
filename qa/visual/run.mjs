#!/usr/bin/env node
// Visual QA: catches blank/black screens.
// Usage: node qa/visual/run.mjs <baseURL> <outDir>
//   e.g. node qa/visual/run.mjs http://127.0.0.1:8810/ /tmp/opencode/fe-blank/shots-after
// Asserts per screenshot: non-trivial DOM text AND non-uniform pixels
// (PNG decoded with zlib below — no browser canvas involved).
// Exits non-zero if any checked screen is blank/uniform.
import fs from 'node:fs';
import zlib from 'node:zlib';
import path from 'node:path';

const BASE = process.argv[2];
const OUT = process.argv[3];
if (!BASE || !OUT) { console.error('usage: node qa/visual/run.mjs <baseURL> <outDir>'); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });

let chromium;
try { ({ chromium } = await import('/home/parshu/tools/pw/node_modules/playwright/index.mjs')); }
catch { ({ chromium } = await import('playwright')); }

// --- tiny PNG decoder (8-bit RGB/RGBA/gray, non-interlaced) for pixel stats ---
function pngVariance(buf) {
  let off = 8, w = 0, h = 0, bitDepth = 8, colorType = 6;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
    if (type === 'IDAT') idat.push(data);
    if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!w || bitDepth !== 8) return { variance: -1, mean: -1, w, h };
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  const prev = new Uint8Array(stride); const cur = new Uint8Array(stride);
  let sum = 0, sq = 0, n = 0;
  for (let y = 0; y < h; y++) {
    const rowOff = y * (stride + 1); const filter = raw[rowOff];
    const row = raw.subarray(rowOff + 1, rowOff + 1 + stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? cur[x - channels] : 0, b = prev[x], c = x >= channels ? prev[x - channels] : 0;
      let v = row[x];
      if (filter === 1) v = (v + a) & 255; else if (filter === 2) v = (v + b) & 255;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
      else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255; }
      cur[x] = v;
    }
    if (y % 8 === 0) for (let x = 0; x < stride; x += channels) { const g = cur[x]; sum += g; sq += g * g; n++; }
    prev.set(cur);
  }
  const mean = n ? sum / n : 0;
  return { variance: n ? sq / n - mean * mean : 0, mean, w, h };
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
}

async function assertScreen(page, name) {
  const text = await page.evaluate(() => document.getElementById('root')?.innerText || '').catch(() => '');
  const shot = await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  const stats = pngVariance(shot);
  const nonUniform = stats.variance > 25; // a solid-black frame has variance ~0
  const hasText = (text.trim().length >= 20);
  check(name, nonUniform && hasText, `textLen=${text.trim().length} pixelVar=${stats.variance?.toFixed(1)} mean=${stats.mean?.toFixed(1)} "${text.trim().slice(0, 60).replace(/\s+/g, ' ')}"`);
  return { text, stats };
}

async function tour(browserArgs, suffix, viewport, extraUrl = '') {
  const browser = await chromium.launch({ args: [...browserArgs, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
  const ctx = await browser.newContext({ viewport, permissions: ['microphone'] });
  const page = await ctx.newPage();
  const errors = [], external = [];
  page.on('pageerror', (e) => errors.push(String(e.stack || e.message)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('request', (r) => { try { const u = new URL(r.url()); if (!['127.0.0.1', 'localhost'].includes(u.hostname)) external.push(u.origin); } catch { /* */ } });
  await page.goto(new URL(extraUrl || suffix, BASE).href, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((e) => errors.push(`goto: ${e.message}`));
  await page.waitForTimeout(3000);
  const tag = `${suffix.replace(/[^\w-]/g, '') || 'root'}-${viewport.width}x${viewport.height}`;
  await assertScreen(page, `${tag}-landing`);
  // Advance as far as the UI/backend allows; screenshot every screen reached.
  for (const [label, sel] of [['briefing', 'text=ENTER THE CLUB'], ['preparation', 'text=/PREPARE MICROPHONE/i'], ['encounter', 'text=/START ENCOUNTER/i']]) {
    const btn = page.locator(sel).first();
    if (await btn.count() && await btn.isVisible().catch(() => false)) {
      await btn.click().catch(() => {});
      await page.waitForTimeout(2500);
      await assertScreen(page, `${tag}-${label}`);
    } else break;
  }
  const webglErr = errors.filter((e) => /WebGL context/i.test(e));
  check(`${tag}-no-webgl-pageerror`, webglErr.length === 0, webglErr[0]?.slice(0, 120) || 'none');
  console.log(`  external origins (${tag}): ${[...new Set(external)].join(', ') || '(none)'}`);
  await browser.close();
  return errors;
}

const ON = ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'];
const OFF = ['--disable-gpu', '--disable-3d-apis', '--disable-webgl', '--use-gl=disabled'];
const DESKTOP = { width: 1280, height: 800 }, MOBILE = { width: 380, height: 800 };

await tour(ON, 'webgl-on', DESKTOP);
await tour(OFF, 'webgl-off', DESKTOP);
await tour(OFF, 'webgl-off-debug', DESKTOP, '?debug=1');
await tour(ON, 'webgl-on', MOBILE);
await tour(OFF, 'webgl-off-mobile', MOBILE);

// webglcontextlost: synthetic event on the live canvas must switch to lite, UI survives.
{
  const browser = await chromium.launch({ args: ON });
  const page = await (await browser.newContext({ viewport: DESKTOP })).newPage();
  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(3000);
  const dispatched = await page.evaluate(() => {
    const c = document.querySelector('canvas');
    if (!c) return 'no-canvas';
    c.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    return 'dispatched';
  });
  await page.waitForTimeout(1500);
  console.log(`contextlost dispatch: ${dispatched}`);
  await assertScreen(page, 'contextlost-after');
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed; screenshots in ${OUT}`);
process.exit(failed.length ? 1 : 0);
