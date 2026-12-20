#!/usr/bin/env node
// UI end-to-end + frame-time QA. Usage:
//   node qa/ui/run.mjs <baseUrl> <outDir> <wavPath> [--lite] [--nogl] [--walk] [--sizes=1280x800,768x1024,380x800]
//                      [--thresholds=qa/ui/thresholds.json] [--pw=<playwright index.mjs>] [--query=a=b]
// Drives the full hands-free flow (landing -> verdict) in Chromium with a fake mic fed from <wavPath>
// (spoken topic, ~3 s silence, spoken pitch), records per-screen frame-time stats, screenshots, console
// errors, CSP violations, network requests. Exits non-zero on blank screens / errors / threshold breaches.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2);
const pos = argv.filter((a) => !a.startsWith('--'));
const flag = (n, d = null) => { const a = argv.find((x) => x === `--${n}` || x.startsWith(`--${n}=`)); return a ? (a.includes('=') ? a.split('=').slice(1).join('=') : true) : d; };
const [baseUrl, outDir, wav] = pos;
if (!baseUrl || !outDir || !wav) { console.error('usage: run.mjs <baseUrl> <outDir> <wavPath> [flags]'); process.exit(2); }
fs.mkdirSync(outDir, { recursive: true });
const here = path.dirname(new URL(import.meta.url).pathname);
let thr = JSON.parse(fs.readFileSync(flag('thresholds', path.join(here, 'thresholds.json')), 'utf8'));
const pwPath = flag('pw', process.env.PW_INDEX || '/home/parshu/tools/pw/node_modules/playwright/index.mjs');
const { chromium } = await import(pathToFileURL(pwPath).href);
const lite = !!flag('lite'); const nogl = !!flag('nogl'); const walk = !!flag('walk');
const sizes = String(flag('sizes', '1280x800,768x1024,380x800')).split(',').map((s) => s.split('x').map(Number));
const extraQuery = flag('query', '');
if (thr.gl3d && !lite && !nogl) thr = { ...thr, ...thr.gl3d }; // software-GL 3D is far slower than a real GPU
const stub = flag('stub', ''); // granted|denied: stub AI-dependent endpoints (use when the real AI key is unavailable)
const stubAudio = flag('stub-audio', '');

const INIT = () => {
  const q = { frames: [], marks: [], long: [], shifts: 0, last: performance.now(), renders: {} };
  window.__qa = q;
  const tick = (t) => { q.frames.push([t, t - q.last]); q.last = t; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) q.long.push([e.startTime, e.duration]); }).observe({ entryTypes: ['longtask'] }); } catch {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) if (!e.hadRecentInput) q.shifts += e.value; }).observe({ entryTypes: ['layout-shift'] }); } catch {}
  window.__qaSnap = (label) => {
    const now = performance.now();
    const start = q.marks.length ? q.marks[q.marks.length - 1].t : 0;
    const d = q.frames.filter((f) => f[0] >= start && f[0] <= now).map((f) => f[1]).sort((a, b) => a - b);
    const pct = (p) => (d.length ? d[Math.min(d.length - 1, Math.floor(d.length * p))] : 0);
    const longs = q.long.filter((l) => l[0] >= start);
    const m = { label, t: now, durMs: now - start, frames: d.length, fps: d.length / Math.max(0.001, (now - start) / 1000),
      p50: pct(0.5), p95: pct(0.95), max: d.length ? d[d.length - 1] : 0,
      jank50: d.filter((x) => x > 50).length, longTasks: longs.length, longTaskMs: longs.reduce((a, b) => a + b[1], 0),
      heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null, shifts: q.shifts };
    q.marks.push({ t: now, ...m });
    return m;
  };
  window.__streams = [];
  try { const g = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = async (c) => { const st = await g(c); window.__streams.push(st); return st; }; } catch {}
  window.__cspViolations = [];
  document.addEventListener('securitypolicyviolation', (e) => window.__cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`));
};

const args = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`,
  '--autoplay-policy=no-user-gesture-required', '--ignore-gpu-blocklist',
  ...(nogl ? ['--disable-gpu', '--disable-3d-apis'] : ['--enable-unsafe-swiftshader', '--use-gl=swiftshader'])];
const browser = await chromium.launch({ headless: true, args });
const failures = [];
const report = { baseUrl, lite, nogl, sizes: {}, };
const fail = (m) => { failures.push(m); console.error('FAIL:', m); };

for (const [w, h] of sizes) {
  const tag = `${w}`;
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, permissions: ['microphone', 'camera'] });
  const page = await ctx.newPage();
  await page.addInitScript(INIT);
  if (stub) {
    let polls = 0;
    await page.route('**/api/sessions/*/speak', (r) => stubAudio && fs.existsSync(stubAudio)
      ? r.fulfill({ status: 200, contentType: 'audio/mpeg', body: fs.readFileSync(stubAudio) }) : r.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"not_found"}' }));
    await page.route('**/api/sessions/*/topic', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ topic: 'Quantum error correction', bouncer_line: 'Ooh, quantum error correction? Bold. Pitch it to me and make me believe you.' }) }));
    await page.route('**/api/sessions/*/submit', (r) => r.fulfill({ status: 202, contentType: 'application/json', body: '{"status":"processing"}' }));
    await page.route('**/api/sessions/*/result', (r) => { polls += 1; r.fulfill(polls < 3
      ? { status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'processing', stage: 'judging' }) }
      : { status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'done', access: stub === 'granted' ? 'granted' : 'denied', score: stub === 'granted' ? 78 : 31, required: 50, review_line: stub === 'granted' ? 'Okay okay, you actually know your stuff. Velvet rope is yours.' : 'Nice try, larper. Come back when you can explain it without the buzzwords.', highlights: ['Strong opening', 'Hand-wavy on the maths'] }) }); });
  }
  const errors = []; const reqs = []; const screens = []; const contrasts = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('request', (r) => { const u = new URL(r.url()); if (u.pathname.startsWith('/api')) reqs.push({ m: r.method(), p: u.pathname, size: (r.postDataBuffer() || []).length, ct: r.headers()['content-type'] || '' }); });
  const q = new URLSearchParams(extraQuery); if (lite) q.set('lite', '1');
  const url = `${baseUrl.replace(/\/$/, '')}/?${q}`;
  const shot = async (name) => {
    const snap = await page.evaluate((n) => window.__qaSnap(n), name);
    const file = path.join(outDir, `${tag}-${name}.png`);
    await page.screenshot({ path: file });
    const lumBuf = await page.screenshot();
    snap.lum = await page.evaluate(async (b64) => {
      const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
      const c = document.createElement('canvas'); c.width = 320; c.height = Math.round(320 * img.height / img.width); const g = c.getContext('2d'); g.drawImage(img, 0, 0, c.width, c.height);
      const d = g.getImageData(0, 0, c.width, c.height).data; let sum = 0, bright = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) { const y = (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255; sum += y; if (y > 0.2) bright++; n++; }
      return { mean: sum / n, brightPct: bright / n };
    }, lumBuf.toString('base64'));
    const minLum = thr.minMeanLuminance?.[name] ?? thr.minMeanLuminance?.default;
    if (minLum && snap.lum.mean < minLum) fail(`${tag} ${name}: mean luminance ${(snap.lum.mean * 100).toFixed(1)}% < ${(minLum * 100).toFixed(0)}%`);
    const blank = await page.evaluate(() => { const t = (document.body.innerText || '').trim(); return t.length < 3; });
    if (blank) fail(`${tag} ${name}: blank (no text)`);
    snap.file = file; screens.push(snap);
    const t = thr.screens?.[name] || thr.default;
    if (t) {
      if (snap.p95 > t.p95MsMax) fail(`${tag} ${name}: frame p95 ${snap.p95.toFixed(1)}ms > ${t.p95MsMax}`);
      if (snap.longTaskMs > t.longTaskMsMax) fail(`${tag} ${name}: long-task ${snap.longTaskMs.toFixed(0)}ms > ${t.longTaskMsMax}`);
    }
  };
  const contrast = async (sel, name) => {
    const loc = page.locator(sel).first();
    if (!(await loc.count())) return;
    const box = await loc.boundingBox(); if (!box || box.width < 4) return;
    const buf = await page.screenshot({ clip: { x: Math.max(0, box.x), y: Math.max(0, box.y), width: Math.min(box.width, w - box.x), height: Math.min(box.height, h - box.y) } });
    const r = await page.evaluate(async (b64) => {
      const img = new Image(); img.src = 'data:image/png;base64,' + b64; await img.decode();
      const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const g = c.getContext('2d'); g.drawImage(img, 0, 0);
      const d = g.getImageData(0, 0, c.width, c.height).data; const L = [];
      const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      for (let i = 0; i < d.length; i += 4) L.push(0.2126 * lin(d[i]) + 0.7152 * lin(d[i + 1]) + 0.0722 * lin(d[i + 2]));
      L.sort((a, b) => a - b); const bg = L[Math.floor(L.length * 0.5)], fg = L[Math.floor(L.length * 0.985)];
      return { bg, fg, ratio: (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05) };
    }, buf.toString('base64'));
    if (r.ratio < thr.minContrast) fail(`${tag} ${name}: text/background contrast ${r.ratio.toFixed(2)} < ${thr.minContrast}`);
    contrasts.push({ name, ratio: +r.ratio.toFixed(2) });
  };
  const textBtn = (re) => page.getByRole('button', { name: re });
  try {
    await page.goto(url, { waitUntil: 'load' });
    await page.waitForTimeout(2500);
    await shot('landing');
    await textBtn(/enter|club|rope|in/i).first().click();
    await page.waitForTimeout(1200);
    const micLive = await page.evaluate(() => (window.__streams || []).some((st) => st.getAudioTracks().some((t) => t.readyState === 'live')));
    if (!micLive) fail(`${tag}: mic track not live right after the Enter click (mic must be requested in the first gesture)`);
    await page.getByText(/continue|brief|mission/i).first().waitFor({ timeout: 20000 });
    await page.waitForTimeout(1200); await shot('briefing');
    const cont = page.locator('button').filter({ hasText: /mic check|prepare|continue/i }).last();
    await cont.click();
    await page.waitForTimeout(800);
    const mic = page.locator('button').filter({ hasText: /mic|microphone|allow|enable/i }).first();
    if (await mic.count()) await mic.click().catch(() => {});
    await page.waitForTimeout(1500); await shot('preparation');
    const enter = page.locator('button').filter({ hasText: /enter|start|club|approach|walk|go/i }).last();
    await enter.click();
    await page.waitForTimeout(1500);
    if (!lite && walk) { await page.keyboard.down('KeyW'); }
    await page.waitForTimeout(2500); await shot('encounter-approach');
    const speakBtn = page.locator('button').filter({ hasText: /speak to|talk to|\[E\]/i }).first();
    for (let i = 0; i < 40 && !(await speakBtn.count()); i++) await page.waitForTimeout(500);
    await page.keyboard.up('KeyW');
    if (!(await speakBtn.count())) throw new Error('never got near the bouncer (use --lite or --walk)');
    await speakBtn.click();
    // greeting should be requested and a caption shown
    await page.waitForTimeout(1200); await shot('greeting');
    await page.getByText(/your turn|topic/i).first().waitFor({ timeout: 30000 });
    await page.waitForTimeout(800); await shot('listening-topic');
    await page.getByText(/pitch|convince/i).first().waitFor({ timeout: 90000 });
    await page.waitForTimeout(1500); await shot('listening-pitch');
    await page.getByText(/judg|think|weigh|verdict|hmm/i).first().waitFor({ timeout: 120000 }).catch(() => {});
    await shot('judging');
    await page.getByText(/granted|denied|welcome|not tonight|score/i).first().waitFor({ timeout: 120000 });
    await page.waitForTimeout(2500); await shot('verdict');
    await contrast('h2', 'verdict-title'); await contrast('.font-serif.italic', 'verdict-quote');
    const verdictText = await page.evaluate(() => document.body.innerText);
    if (!/\d+/.test(verdictText)) fail(`${tag}: no score rendered`);
    await page.waitForTimeout(2500);
    // leave -> DELETE
    const leave = page.locator('button').filter({ hasText: /main menu|leave|exit|walk away|go home/i }).first();
    if (await leave.count()) await leave.click();
    await page.waitForTimeout(1500);
  } catch (e) { fail(`${tag}: flow error: ${e.message}`); try { await page.screenshot({ path: path.join(outDir, `${tag}-ERROR.png`) }); } catch {} }
  const csp = await page.evaluate(() => window.__cspViolations).catch(() => []);
  if (csp.length) fail(`${tag}: CSP violations: ${csp.join('; ')}`);
  const realErr = errors.filter((e) => !/favicon|Failed to load resource.*(404)/.test(e));
  if (realErr.length) fail(`${tag}: console errors: ${realErr.slice(0, 4).join(' | ')}`);
  const topicReq = reqs.find((r) => r.p.endsWith('/topic'));
  const larpReq = reqs.find((r) => /\/(larp|submit|pitch|clip)/.test(r.p) && r.m === 'POST');
  const speaks = reqs.filter((r) => r.p.endsWith('/speak')).length;
  const dels = reqs.filter((r) => r.m === 'DELETE').length;
  if (w === sizes[0][0]) {
    if (!topicReq) fail(`${tag}: no topic upload`);
    if (!speaks) fail(`${tag}: no speak requests`);
    if (!dels) fail(`${tag}: no DELETE on leave`);
    if (!larpReq) fail(`${tag}: no pitch upload`);
  }
  report.sizes[tag] = { contrasts, screens, errors, csp, reqs: reqs.map((r) => `${r.m} ${r.p} ${r.size}B ${r.ct.slice(0, 30)}`) };
  await ctx.close();
}
await browser.close();
fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ ...report, failures }, null, 2));
for (const [t, s] of Object.entries(report.sizes)) for (const x of s.screens) console.log(`${t} ${x.label.padEnd(18)} fps=${x.fps.toFixed(1)} p50=${x.p50.toFixed(1)} p95=${x.p95.toFixed(1)} lum=${(x.lum?.mean * 100).toFixed(1)}%/${(x.lum?.brightPct * 100).toFixed(0)}%>20 max=${x.max.toFixed(0)} jank50=${x.jank50} long=${x.longTasks}/${x.longTaskMs.toFixed(0)}ms heap=${x.heapMB?.toFixed(0)}MB cls=${x.shifts.toFixed(3)}`);
console.log(failures.length ? `\n${failures.length} FAILURE(S)` : '\nALL OK');
process.exit(failures.length ? 1 : 0);
