// Playwright E2E for live fact-check interjections (live-client agent).
// Run: BASE_URL=http://127.0.0.1:8817 FAKE_WAV=/tmp/opencode/live-client/qa-wav/runA.wav \
//        EXPECT=challenge OUT_PREFIX=/tmp/opencode/live-client/shot-live \
//        node qa/frontend/live/e2e.mjs
// Env: BASE_URL, FAKE_WAV, EXPECT=challenge|none, QUERY, VIEWPORT=mobile|desktop.
// Prints RESULT {…}; exit 0 = assertions passed. The temp backend (port 8817,
// live-server worktree) serves the built fork SPA same-origin; /factcheck is the
// REAL endpoint when live-server has landed it, otherwise route-intercept with
// STUB_FACTCHECK=1 (see stub-factcheck.mjs for the standalone stub server).
import { chromium } from '/home/parshu/tools/pw/node_modules/playwright/index.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8817';
const QUERY = process.env.QUERY || '?lite=1&debug=1&voice=realtime';
const WAV = process.env.FAKE_WAV || '/tmp/opencode/live-client/qa-wav/runA.wav';
const OUT = process.env.OUT_PREFIX || '/tmp/opencode/live-client/shot-live';
const EXPECT = process.env.EXPECT || 'challenge';
const STUB = process.env.STUB_FACTCHECK === '1';
const mobile = process.env.VIEWPORT === 'mobile';

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${WAV}`,
    '--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--ignore-gpu-blocklist',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const page = await browser.newPage({ viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 } });
const consoleErrors = []; const pageErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 240)); });
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 240)));
const factcheckCalls = [];
const sessionReqs = [];
page.on('request', (r) => {
  const u = r.url();
  if (/\/factcheck/.test(u)) factcheckCalls.push({ at: Date.now(), body: (r.postData() || '').slice(0, 300) });
  if (/\/api\/sessions/.test(u)) sessionReqs.push({ method: r.method(), url: u.replace(BASE, ''), ct: r.headers()['content-type'] || '' });
});
if (STUB) {
  await page.route('**/factcheck', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    const wrong = /1850|brother/i.test(body.text || '');
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify(wrong
        ? { seq: body.seq, checks: [], interject: true, kind: 'challenge', cue: '[LIVE-CHECK:challenge] The player just claimed the tower finished in 1850. The true fact: it opened in 1889. React as the bouncer in ONE playful line, 15 words max, push back and hint at 1889; then stop.', latency_ms: 250, degraded: false }
        : { seq: body.seq, checks: [], interject: false, kind: null, cue: null, latency_ms: 180, degraded: false }),
    });
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bodyText = () => page.evaluate(() => document.body.innerText).catch(() => '');
async function clickText(text, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    const clicked = await page.evaluate((t) => {
      const el = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(t) && !b.disabled);
      if (el) { el.click(); return true; } return false;
    }, text).catch(() => false);
    if (clicked) return;
    if (Date.now() - t0 > timeout) throw new Error(`button not found: ${text}`);
    await sleep(400);
  }
}
async function waitFor(fn, label, timeout = 120000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(600);
  }
}
const latency = () => page.evaluate(() => window.__latency || null).catch(() => null);
const realtime = () => page.evaluate(() => window.__realtime || null).catch(() => null);

const result = { ok: false, steps: {}, errors: {} };
try {
  await page.goto(`${BASE}/${QUERY}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await clickText('Enter the Club');
  await clickText('Prepare Microphone', 30000);
  await clickText('Enable Mic', 30000);
  await waitFor(async () => page.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Start Encounter') && !b.disabled)), 'Start Encounter enabled');
  await clickText('Start Encounter');
  await sleep(800);
  await page.keyboard.press('KeyE').catch(() => {});
  await clickText('Speak to Victor', 15000).catch(async () => { await page.keyboard.press('KeyE'); });
  await sleep(1000);
  await page.screenshot({ path: `${OUT}-encounter.png` }).catch(() => {});

  // Poll live counters until an interjection fires (challenge run) or verdict arrives.
  const liveState = await waitFor(async () => {
    const rt = await realtime();
    const done = rt?.liveCounters && (rt.liveCounters.fired > 0 || EXPECT === 'none');
    const txt = await bodyText();
    if (/ACCESS (GRANTED|DENIED)/.test(txt)) return { rt, verdict: true };
    return done ? { rt } : null;
  }, 'live interjection or verdict', 150000).catch(async () => ({ rt: await realtime() }));
  await page.screenshot({ path: `${OUT}-live.png` }).catch(() => {});

  const verdictText = await waitFor(async () => {
    const t = await bodyText();
    return /ACCESS (GRANTED|DENIED)/.test(t) ? t : null;
  }, 'verdict', 120000).catch(() => '');
  await sleep(5000);
  await page.screenshot({ path: `${OUT}-verdict.png` }).catch(() => {});
  const lat = await latency(); const rt = await realtime();
  result.latency = lat; result.realtime = rt;
  result.factcheckCalls = factcheckCalls;
  result.liveCounters = rt?.liveCounters || liveState?.rt?.liveCounters || null;
  result.verdictHead = (verdictText || '').slice(0, 300);
  const steps = lat?.steps || {};
  const submitVideo = sessionReqs.some((r) => /\/submit$/.test(r.url) && /video\//.test(r.ct));
  result.checks = {
    factcheckCalled: factcheckCalls.length > 0,
    recordingUploadedWithVideo: submitVideo,
    verdictShown: /ACCESS (GRANTED|DENIED)/.test(verdictText || ''),
    transcriptToCueMs: steps.transcript_to_cue_ms ?? null,
    cueToFirstAudioMs: steps.cue_to_first_audio_ms ?? null,
    challengeFired: EXPECT === 'challenge' ? (result.liveCounters?.fired > 0) : (result.liveCounters?.fired === 0),
    noPageErrors: pageErrors.length === 0,
  };
  result.ok = result.checks.factcheckCalled && result.checks.recordingUploadedWithVideo
    && result.checks.verdictShown && result.checks.challengeFired && result.checks.noPageErrors;
  result.consoleErrors = consoleErrors; result.pageErrors = pageErrors;
} catch (e) {
  result.error = String(e);
  result.consoleErrors = consoleErrors; result.pageErrors = pageErrors;
  result.factcheckCalls = factcheckCalls;
  result.latency = await latency().catch(() => null);
  result.realtime = await realtime().catch(() => null);
  await page.screenshot({ path: `${OUT}-error.png` }).catch(() => {});
}
console.log('RESULT ' + JSON.stringify(result));
await browser.close();
process.exit(result.ok ? 0 : 1);
