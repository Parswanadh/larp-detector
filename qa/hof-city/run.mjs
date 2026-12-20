#!/usr/bin/env node
// Hall of Fame city visual + perf QA.
// Usage: node run.mjs [baseUrl=http://localhost:8833] [outDir=./shots] [distDir]
// Spawns --empty/--error fake servers beside the main one for state shots.
// Exit 1 on blank pages, console errors, CSP violations, or threshold misses.
import { chromium } from '/home/parshu/tools/pw/node_modules/playwright/index.mjs';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const base = (process.argv[2] || 'http://localhost:8833').replace(/\/$/, '');
const outDir = process.argv[3] || join(here, 'shots');
const distDir = process.argv[4] || '/tmp/opencode/hof-city/dist';
const thresholds = JSON.parse(readFileSync(join(here, 'thresholds.json'), 'utf8'));
mkdirSync(outDir, { recursive: true });

const failures = [];
const results = {};
function check(name, ok, detail = '') {
  results[name] = { ok, detail };
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`);
  if (!ok) failures.push(`${name}: ${detail}`);
}
async function shot(page, name) {
  const p = join(outDir, name);
  await page.screenshot({ path: p });
  const buf = readFileSync(p);
  // crude blank check: unique-ish bytes / non-trivial size
  const unique = new Set(buf.subarray(0, 200000)).size;
  check(`shot:${name}`, buf.length > 12000 && unique > 40, `${buf.length}B uniq=${unique}`);
  return p;
}
function wireDiagnostics(page, bucket) {
  page.on('console', (m) => { if (m.type() === 'error') bucket.errors.push(`${m.text()} @${m.location()?.url ?? ''}`); });
  page.on('pageerror', (e) => bucket.errors.push(String(e)));
  page.on('requestfailed', (r) => bucket.errors.push(`requestfailed ${r.url()}`));
  page.addInitScript(() => {
    window.__csp = 0;
    document.addEventListener('securitypolicyviolation', () => { window.__csp++; }, { once: false });
  }).catch(() => undefined);
}
async function sampleFps(page, ms = 3000) {
  return page.evaluate(async (dur) => {
    const times = [];
    await new Promise((res) => {
      let last = performance.now(); let n = 0;
      const tick = (t) => {
        times.push(t - last); last = t;
        if (++n * 16 < dur && performance.now() - times._start < dur) requestAnimationFrame(tick);
        else res();
      };
      times._start = performance.now();
      requestAnimationFrame(tick);
      setTimeout(res, dur + 500);
    });
    const sorted = [...times].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)] || 999;
    const p95 = sorted[Math.floor(sorted.length * 0.95)] || 999;
    return { count: times.length, medianMs: med, p95Ms: p95, fpsMedian: 1000 / Math.max(1, med) };
  }, ms);
}

const SWIFTSHADER = ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'];
let browser;
const extraServers = [];
async function startFake(flag, port) {
  const child = spawn('node', [join(here, 'fake-hof.mjs'), String(port), distDir, flag], { stdio: 'ignore' });
  extraServers.push(child);
  for (let i = 0; i < 30; i++) {
    try { const r = await fetch(`http://localhost:${port}/api/hof/stats`); if (r.ok || flag === '--error') return child; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  return child;
}

try {
  browser = await chromium.launch({ args: SWIFTSHADER });
  const bucket = { errors: [] };
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  wireDiagnostics(page, bucket);

  await page.goto(`${base}/hall-of-fame`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4500);
  await shot(page, '01-first-view-1280.png');
  const info1 = await page.evaluate(() => window.__hofInfo ?? null).catch(() => null);
  console.log('renderer.info', JSON.stringify(info1));
  results.rendererInfo = info1;

  // Districts via nav buttons
  for (const [label, file] of [['Downtown Avenue', '02-downtown.png'], ['Midtown Streets', '03-midtown.png'], ['The Alley', '04-alley.png'], ['Outer Blocks', '05-outer.png']]) {
    await page.getByRole('button', { name: new RegExp(label) }).first().click().catch(() => undefined);
    await page.waitForTimeout(2200);
    await shot(page, file);
  }
  await page.getByRole('button', { name: /Skyline Tower/ }).first().click().catch(() => undefined);
  await page.waitForTimeout(1800);

  // FPS sampling on city view
  const fps = await sampleFps(page, 3000).catch((e) => ({ fpsMedian: 0, medianMs: 999, p95Ms: 999, err: String(e) }));
  console.log('fps(swiftshader)', JSON.stringify(fps));
  results.fpsSwiftshader = fps;
  check('fps-median-swiftshader', fps.fpsMedian >= thresholds.minFpsMedianSwiftshader, `median=${fps.fpsMedian?.toFixed(1)}`);
  check('frame-p95', fps.p95Ms <= thresholds.maxFrameP95Ms, `p95=${fps.p95Ms?.toFixed(1)}ms`);

  // Search -> fly
  await page.getByPlaceholder('Find a name…').fill('Priya');
  await page.waitForTimeout(600);
  await shot(page, '06-search.png');
  await page.locator('.hof-search-item').first().click().catch(() => undefined);
  await page.waitForTimeout(1800);
  await shot(page, '07-search-flyto.png');

  // List view + detail card
  await page.getByRole('button', { name: 'List view' }).click();
  await page.waitForTimeout(800);
  await shot(page, '08-list-view.png');
  const rows = await page.locator('.hof-table tbody tr').count();
  check('list-rows', rows >= 100, `rows=${rows}`);
  await page.locator('.hof-table tbody tr').first().click();
  await page.waitForTimeout(700);
  await shot(page, '09-detail-card.png');
  const detailVisible = await page.locator('.hof-detail-card').isVisible().catch(() => false);
  check('detail-card', detailVisible);
  const beatVisible = await page.getByRole('button', { name: 'Beat this score' }).isVisible().catch(() => false);
  check('beat-this-score', beatVisible);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
  await page.getByRole('button', { name: 'City view' }).click().catch(() => undefined);
  await page.waitForTimeout(800);

  // Heap across 5 navigations
  const heap0 = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0).catch(() => 0);
  for (let i = 0; i < 5; i++) {
    await page.goto(`${base}/`, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
    await page.waitForTimeout(900);
    await page.goto(`${base}/hall-of-fame`, { waitUntil: 'domcontentloaded' }).catch(() => undefined);
    await page.waitForTimeout(1500);
  }
  const heap1 = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? 0).catch(() => 0);
  const info5 = await page.evaluate(() => window.__hofInfo ?? null).catch(() => null);
  console.log('heap', heap0, heap1, 'infoAfter5Nav', JSON.stringify(info5));
  results.heap = { beforeMB: heap0 / 1048576, afterMB: heap1 / 1048576, infoAfter5Nav: info5 };
  check('heap-growth-5nav', (heap1 - heap0) / 1048576 <= thresholds.maxHeapGrowthAfter5NavMB, `${((heap1 - heap0) / 1048576).toFixed(1)}MB`);
  check('textures-after-5nav-bounded', !info5 || info5.textures < 400, `textures=${info5?.textures}`);

  // Mobile + tablet
  await page.setViewportSize({ width: 380, height: 800 });
  await page.goto(`${base}/hall-of-fame`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3500);
  await shot(page, '10-mobile-380.png');
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.waitForTimeout(2000);
  await shot(page, '11-tablet-768.png');
  await page.setViewportSize({ width: 1280, height: 800 });

  // Lite mode (?lite=1)
  await page.goto(`${base}/hall-of-fame?lite=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  await shot(page, '12-lite-mode.png');
  const liteCards = await page.locator('.hof-card').count();
  check('lite-cards', liteCards > 20, `cards=${liteCards}`);

  // Empty + error states via spawned fakes
  if (existsSync(join(distDir, 'index.html'))) {
    await startFake('--empty', 8834);
    await startFake('--error', 8835);
    const p2 = await browser.newPage();
    await p2.setViewportSize({ width: 1280, height: 800 });
    await p2.goto('http://localhost:8834/hall-of-fame', { waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(2500);
    await p2.screenshot({ path: join(outDir, '13-empty-state.png') });
    const emptyTxt = await p2.locator('text=The city is quiet').count();
    check('empty-state', emptyTxt > 0, `matches=${emptyTxt}`);
    await p2.goto('http://localhost:8835/hall-of-fame', { waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(2500);
    await p2.screenshot({ path: join(outDir, '14-error-state.png') });
    const errTxt = await p2.locator('text=flickered').count();
    check('error-state', errTxt > 0, `matches=${errTxt}`);
    await p2.close();
  }

  const csp = await page.evaluate(() => window.__csp ?? 0).catch(() => 0);
  check('csp-violations', csp <= thresholds.maxCspViolations, `csp=${csp}`);
  const extReqs = bucket.errors.filter((e) => e.includes('http') && !e.includes(base) && !e.includes('localhost'));
  check('console-errors', bucket.errors.length <= thresholds.maxConsoleErrors, bucket.errors.slice(0, 5).join(' | ') || 'none');
  results.consoleErrors = bucket.errors;
  results.externalErrors = extReqs;
} catch (e) {
  console.error('QA crashed', e);
  failures.push(`crash: ${e.message}`);
} finally {
  writeFileSync(join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  if (browser) await browser.close().catch(() => undefined);
  extraServers.forEach((c) => c.kill());
  console.log(failures.length ? `\nQA FAIL (${failures.length}):\n${failures.join('\n')}` : '\nQA PASS');
  process.exit(failures.length ? 1 : 0);
}
