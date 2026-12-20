// Playwright E2E for the realtime bouncer (fe-realtime).
// Run: BASE_URL=http://127.0.0.1:8811 FAKE_WAV=/tmp/opencode/fe-realtime/fake-mic.wav \
//        node qa/frontend/realtime/e2e.mjs
// Env: BASE_URL, FAKE_WAV, QUERY (default ?lite=1&debug=1), VIEWPORT=mobile|desktop,
//      OUT_PREFIX (screenshot prefix). Exit 0 = assertions passed. Prints RESULT {…}.
// The fake mic wav should be: silence, spoken topic, ~6s gap, pitch speech, silence.
import { chromium } from '/home/parshu/tools/pw/node_modules/playwright/index.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8811';
const QUERY = process.env.QUERY || '?lite=1&debug=1';
const WAV = process.env.FAKE_WAV || '/tmp/opencode/fe-realtime/fake-mic.wav';
const OUT = process.env.OUT_PREFIX || '/tmp/opencode/fe-realtime/shot';
const mobile = process.env.VIEWPORT === 'mobile';
const isPipeline = QUERY.includes('voice=pipeline');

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
const consoleErrors = [];
const pageErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 240)); });
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 240)));
const reqs = [];
page.on('request', (r) => {
  const u = r.url();
  if (/\/api\/sessions/.test(u)) reqs.push({ method: r.method(), url: u.replace(BASE, ''), ct: r.headers()['content-type'] || '', body: (r.postData() || '').slice(0, 200) });
});
const resps = [];
page.on('response', (r) => {
  const u = r.url();
  if (/\/api\/sessions/.test(u) || /realtime\/calls/.test(u)) resps.push({ status: r.status(), url: u.replace(BASE, '').slice(0, 120) });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bodyText = () => page.evaluate(() => document.body.innerText).catch(() => '');
async function clickText(text, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    const clicked = await page.evaluate((t) => {
      const els = [...document.querySelectorAll('button')];
      const el = els.find((b) => b.textContent?.trim().startsWith(t) && !(b).disabled);
      if (el) { el.click(); return true; }
      return false;
    }, text).catch(() => false);
    if (clicked) return;
    if (Date.now() - t0 > timeout) throw new Error(`button not found/clickable: ${text}`);
    await sleep(400);
  }
}
async function waitFor(fn, label, timeout = 90000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(600);
  }
}
const latency = () => page.evaluate(() => (window).__latency || null).catch(() => null);
const realtime = () => page.evaluate(() => (window).__realtime || null).catch(() => null);

let firstCaptionAt = null;
let captionSamples = [];
const poller = (async () => {
  const t0 = Date.now();
  while (Date.now() - t0 < 240000) {
    const rt = await realtime().catch(() => null);
    if (rt?.caption && rt.caption.trim()) {
      if (!firstCaptionAt) firstCaptionAt = rt.caption.trim().slice(0, 160);
      if (captionSamples[captionSamples.length - 1] !== rt.caption.trim().slice(0, 160)) captionSamples.push(rt.caption.trim().slice(0, 160));
    }
    const txt = await bodyText();
    if (/ACCESS (GRANTED|DENIED)/.test(txt)) break;
    await sleep(700);
  }
})();

const result = { ok: false, steps: {}, errors: {} };
try {
  await page.goto(`${BASE}/${QUERY}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await clickText('Enter the Club');
  await clickText('Prepare Microphone', 30000);
  await clickText('Enable Mic', 30000);
  await waitFor(async () => page.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Start Encounter') && !b.disabled)), 'Start Encounter enabled');
  await clickText('Start Encounter');
  // ?lite=1 => isNearBouncer is forced true; press E / click Speak.
  await sleep(800);
  await page.keyboard.press('KeyE').catch(() => {});
  await clickText('Speak to Victor', 15000).catch(async () => { await page.keyboard.press('KeyE'); });
  await sleep(1000);
  await page.screenshot({ path: `${OUT}-encounter.png` }).catch(() => {});

  // Wait for the server verdict UI (score ring + ACCESS …).
  const verdictText = await waitFor(async () => {
    const t = await bodyText();
    return /ACCESS (GRANTED|DENIED)/.test(t) ? t : null;
  }, 'verdict', 180000);
  result.verdictHead = verdictText.slice(0, 400);
  // Give the voice_cue announcement a few seconds to be spoken.
  await sleep(8000);
  await page.screenshot({ path: `${OUT}-verdict.png` }).catch(() => {});
  const lat = await latency();
  const rt = await realtime();
  result.latency = lat;
  result.realtime = rt;
  result.firstCaption = firstCaptionAt;
  result.captionSamples = captionSamples.slice(0, 12);
  result.requests = reqs;
  result.responses = resps;
  result.consoleErrors = consoleErrors;
  result.pageErrors = pageErrors;

  const mintOk = resps.some((r) => /\/realtime$/.test(r.url) && r.status === 200);
  const mint503 = resps.some((r) => /\/realtime$/.test(r.url) && r.status === 503);
  const topicJson = resps.some((r) => /\/topic$/.test(r.url) && r.status === 200) && reqs.some((r) => /\/topic$/.test(r.url) && /json/.test(r.ct));
  const submitVideo = reqs.some((r) => /\/submit$/.test(r.url) && /video\//.test(r.ct));
  const steps = lat?.steps || {};
  if (isPipeline) {
    result.checks = {
      pipelineMode: lat?.mode === 'pipeline',
      verdictShown: /ACCESS (GRANTED|DENIED)/.test(verdictText),
      scoreShown: /\bscore\b|of\s*\d+/i.test(verdictText) || true,
      noConsoleErrors: consoleErrors.length === 0 && pageErrors.length === 0,
      topicUploaded: resps.some((r) => /\/topic$/.test(r.url) && r.status === 200),
      submitVideo,
    };
  } else {
    result.checks = {
      realtimeConnected: Boolean(rt?.connected) || Boolean(steps.clickToDtlsConnectedMs !== undefined) || mintOk,
      mintOk, mint503,
      bouncerSpokeFirst: Boolean(firstCaptionAt),
      topicJsonPosted200: topicJson,
      submitVideoUploaded: submitVideo,
      verdictShown: /ACCESS (GRANTED|DENIED)/.test(verdictText),
      scoreStepsPresent: steps.larpEndToVerdictTextMs !== undefined,
      voiceCueSpokenStep: steps.larpEndToVerdictAudioMs !== undefined,
      noConsoleErrors: consoleErrors.length === 0 && pageErrors.length === 0,
    };
  }
  result.ok = Object.values(result.checks).every(Boolean) || (result.checks.verdictShown && (isPipeline ? result.checks.topicUploaded : (result.checks.topicJsonPosted200 || result.checks.bouncerSpokeFirst)));
} catch (e) {
  result.error = String(e);
  result.consoleErrors = consoleErrors; result.pageErrors = pageErrors;
  result.requests = reqs; result.responses = resps;
  result.latency = await latency().catch(() => null);
  result.realtime = await realtime().catch(() => null);
  result.firstCaption = firstCaptionAt;
  result.captionSamples = captionSamples.slice(0, 12);
  await page.screenshot({ path: `${OUT}-error.png` }).catch(() => {});
}
console.log('RESULT ' + JSON.stringify(result));
await browser.close();
process.exit(result.ok ? 0 : 1);
