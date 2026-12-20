// Real verification: drive the BUILT frontend (served by our Node server at
// FRONTEND_DIR) in Chromium and prove it talks to the API on the SAME origin.
//
// Prereqs: server running with FRONTEND_DIR set, e.g.
//   env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/path/secrets/openai_api_key \
//     ADMIN_TOKEN=<random, never printed> PORT=8805 \
//     DB_PATH=/tmp/opencode/fe-host/db.sqlite MEDIA_DIR=/tmp/opencode/fe-host/media \
//     FRONTEND_DIR=$PWD/data/frontend/current node server/index.js
// Run: node qa/frontend/host/real-verify.mjs [--base http://127.0.0.1:8805]
//        [--shots /tmp/opencode/fe-host]
// Exit 0 iff: landing renders, /api/health + /api/scenarios/random succeed
// same-origin, briefing -> session creation works, and there are ZERO CSP
// violations. Stops before recording/submitting audio (no AI spend).
import { chromium } from '/home/parshu/tools/pw/node_modules/playwright/index.mjs';
import { mkdir } from 'node:fs/promises';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const base = (opt('--base', process.env.FRONTEND_VERIFY_BASE || 'http://127.0.0.1:8805')).replace(/\/+$/, '');
const shots = opt('--shots', process.env.FRONTEND_VERIFY_SHOTS || '/tmp/opencode/fe-host');
await mkdir(shots, { recursive: true });

const network = []; // {method, url, status, ms}
const failed = [];
const consoleMsgs = [];
const pageErrors = [];
const starts = new Map();

const browser = await chromium.launch({
  args: [
    '--no-sandbox',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--enable-unsafe-swiftshader',
    '--use-gl=swiftshader',
    '--ignore-gpu-blocklist',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const page = await ctx.newPage();
page.on('request', (req) => starts.set(req, Date.now()));
page.on('response', (res) => {
  const req = res.request();
  const t0 = starts.get(req);
  network.push({
    method: req.method(),
    url: res.url(),
    status: res.status(),
    ms: t0 ? Date.now() - t0 : null,
  });
});
page.on('requestfailed', (req) => {
  failed.push({ method: req.method(), url: req.url(), error: req.failure()?.errorText || 'failed' });
});
page.on('console', (m) => consoleMsgs.push({ type: m.type(), text: m.text() }));
page.on('pageerror', (e) => pageErrors.push(String(e)));

const checks = [];
const check = (name, ok, extra = '') => {
  checks.push({ name, ok: !!ok, extra });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
};
const isCsp = (t) => /Content Security Policy|violates the following Content Security Policy|Refused to .* because it violates/i.test(t);
const visibleText = async () => (await page.evaluate(() => document.body?.innerText || '')).slice(0, 600);
const buttonTexts = async () =>
  page.evaluate(() => [...document.querySelectorAll('button')].map((b) => (b.innerText || '').trim()).filter(Boolean));

let exitCode = 0;
try {
  const t0 = Date.now();
  const resp = await page.goto(`${base}/`, { waitUntil: 'load', timeout: 60000 });
  check('GET / returns 200', resp && resp.status() === 200, `status=${resp?.status()}`);
  const headers = resp ? resp.headers() : {};
  check('index has CSP header', !!headers['content-security-policy']);
  if (headers['content-security-policy']) {
    console.log(`CSP: ${headers['content-security-policy']}`);
    check('CSP has no unsafe-inline/unsafe-eval', !/unsafe-inline|unsafe-eval/.test(headers['content-security-policy']));
  }
  await page.waitForTimeout(3500);
  await page.screenshot({ path: `${shots}/01-landing.png` });
  const title = await page.title();
  check('landing title', /BLUFF/i.test(title), title);
  const text1 = await visibleText();
  check('landing copy visible', /BLUFF YOUR|WAY IN/i.test(text1));
  const canvasCount = await page.evaluate(() => document.querySelectorAll('canvas').length);
  check('3D canvas mounted', canvasCount > 0, `canvas=${canvasCount}`);

  // Same-origin API probes from inside the page (proves the built base URL).
  const probes = await page.evaluate(async () => {
    const out = {};
    for (const p of ['/api/health', '/api/scenarios/random']) {
      try {
        const r = await fetch(p);
        const j = await r.json().catch(() => null);
        out[p] = { status: r.status, keys: j ? Object.keys(j) : [], origin: new URL(r.url).origin };
      } catch (e) {
        out[p] = { error: String(e) };
      }
    }
    return out;
  });
  console.log(`same-origin probes: ${JSON.stringify(probes)}`);
  check('page-context GET /api/health 200 same-origin',
    probes['/api/health']?.status === 200 && probes['/api/health']?.origin === base);
  check('page-context GET /api/scenarios/random 200 same-origin',
    probes['/api/scenarios/random']?.status === 200 && probes['/api/scenarios/random']?.origin === base);
  check('no request left this origin for /api (no :8794)',
    !network.some((n) => n.url.includes(':8794')) && !network.some((n) => n.url.includes('localhost:8794')));

  // Click through: Enter the Club -> briefing (scenarios/random) -> Prepare
  // Microphone (POST /api/sessions) -> preparation. Stop before recording.
  const enter = page.getByRole('button', { name: /Enter the Club/i });
  await enter.click({ timeout: 15000 });
  await page.getByRole('button', { name: /Prepare Microphone/i }).waitFor({ timeout: 20000 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${shots}/02-briefing.png` });
  check('briefing reached after Enter the Club', true);

  await page.getByRole('button', { name: /Prepare Microphone/i }).click();
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${shots}/03-preparation.png` });
  const text3 = await visibleText();
  console.log(`after Prepare Microphone, buttons: ${JSON.stringify(await buttonTexts())}`);
  console.log(`body text snippet: ${text3.replace(/\s+/g, ' ').slice(0, 300)}`);
  const sessionReq = network.find((n) => n.method === 'POST' && /\/api\/sessions$/.test(new URL(n.url).pathname));
  check('POST /api/sessions succeeded same-origin', !!sessionReq && sessionReq.status >= 200 && sessionReq.status < 300,
    sessionReq ? `${sessionReq.url} -> ${sessionReq.status}` : 'not seen');

  // One more safe step: enable the (fake) mic and start the encounter.
  // This exercises getUserMedia under Permissions-Policy mic=(self) but
  // never records or submits audio — no AI spend.
  const enableMic = page.getByRole('button', { name: /ENABLE MIC/i });
  if (await enableMic.isVisible().catch(() => false)) {
    await enableMic.click();
    await page.waitForTimeout(1500);
    console.log(`after ENABLE MIC, buttons: ${JSON.stringify(await buttonTexts())}`);
    const startEnc = page.getByRole('button', { name: /START ENCOUNTER/i });
    if (await startEnc.isEnabled().catch(() => false)) {
      await startEnc.click();
      await page.waitForTimeout(2500);
      await page.screenshot({ path: `${shots}/04-encounter.png` });
      console.log(`after START ENCOUNTER, buttons: ${JSON.stringify(await buttonTexts())}`);
      console.log(`encounter text: ${(await visibleText()).replace(/\s+/g, ' ').slice(0, 300)}`);
    } else {
      check('START ENCOUNTER enabled after fake mic', false);
    }
  }
  console.log(`total elapsed: ${Date.now() - t0}ms`);
} catch (err) {
  exitCode = 1;
  console.log(`FAIL driver error: ${String(err).slice(0, 500)}`);
  await page.screenshot({ path: `${shots}/99-failure.png` }).catch(() => {});
} finally {
  const cspViolations = consoleMsgs.filter((m) => isCsp(m.text));
  const consoleErrors = consoleMsgs.filter((m) => m.type === 'error' && !isCsp(m.text));
  console.log('\n--- network (URL, status, ms) ---');
  for (const n of network) console.log(`${n.method} ${n.url} -> ${n.status} (${n.ms ?? '?'}ms)`);
  console.log('--- failed requests ---');
  for (const f of failed) console.log(`${f.method} ${f.url} -> ${f.error}`);
  if (!failed.length) console.log('(none)');
  console.log('--- console errors (non-CSP) ---');
  for (const m of consoleErrors) console.log(m.text);
  if (!consoleErrors.length) console.log('(none)');
  console.log('--- page errors ---');
  for (const e of pageErrors) console.log(e);
  if (!pageErrors.length) console.log('(none)');
  console.log(`--- CSP violations: ${cspViolations.length} ---`);
  for (const m of cspViolations) console.log(m.text);
  check('zero CSP violations', cspViolations.length === 0);
  check('zero failed requests', failed.length === 0, failed.map((f) => f.url).join(', '));
  if (checks.some((c) => !c.ok)) exitCode = 1;
  console.log(`\nRESULT: ${checks.filter((c) => c.ok).length}/${checks.length} checks passed; exit=${exitCode}`);
  await browser.close().catch(() => {});
  process.exit(exitCode);
}
