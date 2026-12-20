// Playwright hands-free drive of web/play against scripts/fake-backend.mjs.
// Uses Chromium fake media devices fed by a generated WAV of tone bursts
// separated by silence, so the page's own VAD starts/ends both clips.
// Run: node qa/play/e2e.mjs   (fake backend on 8803, closed on exit)
// Env: PLAY_E2E_PORT (default 8803), PLAY_E2E_SHOTS (dir, default ./screenshots)
import { chromium } from '/home/parshu/tools/pw/node_modules/playwright/index.mjs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeBackend } from '../../scripts/fake-backend.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const shotsDir = process.env.PLAY_E2E_SHOTS || path.join(here, 'screenshots');
const port = Number(process.env.PLAY_E2E_PORT || 8803);
const base = `http://127.0.0.1:${port}`;
let failures = 0;
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures += 1;
}

// Speech-like fake mic: repeating [0.4s silence, 2s tone, 1.6s silence] bursts.
async function writeFakeAudioWav(file) {
  const rate = 48000, cycle = 4, cycles = 8, n = rate * cycle * cycles;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const t = i / rate, phase = t % cycle;
    const v = phase >= 0.4 && phase < 2.4 ? Math.sin(2 * Math.PI * 440 * t) * 0.55 : 0;
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  await writeFile(file, buf);
}

const { server, sessions } = createFakeBackend({ judgeDelayMs: 1800 });
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
await mkdir(shotsDir, { recursive: true });
const wav = '/tmp/opencode/play-fake-audio.wav';
await writeFakeAudioWav(wav);

const browser = await chromium.launch({
  args: [
    '--no-sandbox',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${wav}`,
    '--autoplay-policy=no-user-gesture-required',
  ],
});

async function driveFlow({ label, viewport, blockSpeak, shotPrefix, timeoutMs = 120000 }) {
  const consoleErrors = [];
  const pageErrors = [];
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  if (blockSpeak) {
    await page.route('**/speak', (route) => route.fulfill({
      status: 503, contentType: 'application/json',
      body: JSON.stringify({ error: 'tts_unavailable', message: 'TTS unavailable (test)', details: [] }),
    }));
  }
  await page.goto(`${base}/play/?fast=1&debug=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#btnStart:not([hidden])');
  const overflow0 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  check(`${label}: no horizontal overflow at ${viewport.width}px`, overflow0);

  const statesSeen = new Set();
  const sampler = setInterval(async () => {
    try { statesSeen.add(await page.evaluate(() => window.__stateName?.())); } catch { /* navigating */ }
  }, 400);
  try {
    await page.click('#btnStart');
    await page.waitForSelector('#resultPanel:not([hidden])', { timeout: timeoutMs });
    // let verdict speech settle into `done` before the hero screenshot
    await page.waitForFunction(() => window.__stateName?.() === 'done', null, { timeout: 30000 }).catch(() => {});
    await page.screenshot({ path: path.join(shotsDir, `${shotPrefix}-result.png`) });
  } finally {
    clearInterval(sampler);
  }

  const data = await page.evaluate(() => ({
    state: window.__stateName?.(),
    sessionId: window.__sessionId,
    score: document.querySelector('#scoreValue')?.textContent,
    required: document.querySelector('#requiredValue')?.textContent,
    access: document.querySelector('#accessLabel')?.textContent,
    review: document.querySelector('#reviewLine')?.textContent,
    latency: window.__latency,
    caption: document.querySelector('#bouncerCaption')?.textContent,
  }));
  const sess = data.sessionId ? sessions.get(data.sessionId) : [...sessions.values()].at(-1);
  console.log(`${label}: states=${[...statesSeen].join(',')} data=${JSON.stringify({ ...data, latency: undefined })}`);
  console.log(`${label}: latency steps=${JSON.stringify(data.latency?.steps)} tts=${JSON.stringify(data.latency?.ttsMs)}`);
  // States can be fleeting when browser-voice fallback resolves instantly in
  // headless Chromium, so ttsMs evidence counts for the spoken-line checks.
  check(`${label}: greeting spoken (state seen)`, statesSeen.has('greeting') || typeof data.latency?.ttsMs?.greeting === 'number');
  check(`${label}: topic auto-listened`, statesSeen.has('listen_topic'));
  check(`${label}: bouncer reply state`, statesSeen.has('bouncer_reply') || typeof data.latency?.ttsMs?.topic_reply === 'number');
  check(`${label}: pitch state`, statesSeen.has('listen_larp'));
  check(`${label}: judging state`, statesSeen.has('judging'));
  check(`${label}: topic upload audio-only`,
    !!sess?.topicUpload && sess.topicUpload.mime.startsWith('audio/') && !sess.topicUpload.hasVideoTrack,
    JSON.stringify(sess?.topicUpload));
  check(`${label}: topic upload small`, !!sess?.topicUpload && sess.topicUpload.size > 0 && sess.topicUpload.size < 1_000_000,
    `size=${sess?.topicUpload?.size}`);
  check(`${label}: LARP upload has video track`,
    !!sess?.larpUpload && sess.larpUpload.mime.startsWith('video/') && sess.larpUpload.hasVideoTrack,
    JSON.stringify(sess?.larpUpload));
  check(`${label}: LARP upload low-bitrate size`, !!sess?.larpUpload && sess.larpUpload.size > 0 && sess.larpUpload.size < 3_000_000,
    `size=${sess?.larpUpload?.size}`);
  check(`${label}: score shown`, /^\d+$/.test(data.score || ''), data.score);
  check(`${label}: required marker shown`, /needs \d+/.test(data.required || ''), data.required);
  check(`${label}: access banner from server`, /ACCESS (GRANTED|DENIED)/.test(data.access || ''), data.access);
  check(`${label}: latency start->audio measured`, typeof data.latency?.steps?.startToFirstBouncerAudioMs === 'number',
    JSON.stringify(data.latency?.steps));
  check(`${label}: latency topic->reply measured`, typeof data.latency?.steps?.topicClipEndToReplyAudioStartMs === 'number');
  check(`${label}: latency larp->verdict measured`, typeof data.latency?.steps?.larpEndToVerdictTextMs === 'number');
  check(`${label}: no page errors`, pageErrors.length === 0, pageErrors.join(' | '));
  if (!blockSpeak) check(`${label}: no console errors`, consoleErrors.length === 0, consoleErrors.join(' | '));
  else console.log(`${label}: console errors (expected under forced 503): ${consoleErrors.length}`);
  await ctx.close();
  return data;
}

try {
  await driveFlow({
    label: 'desktop', viewport: { width: 1280, height: 900 }, blockSpeak: false, shotPrefix: 'desktop-1280',
  });

  // Mobile viewport: overflow + initial screenshot, quick start/cancel.
  {
    const ctx = await browser.newContext({ viewport: { width: 380, height: 800 } });
    const page = await ctx.newPage();
    await page.goto(`${base}/play/?fast=1&debug=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#btnStart:not([hidden])');
    await page.screenshot({ path: path.join(shotsDir, 'mobile-380-idle.png') });
    const noOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= 380);
    check('mobile: no horizontal overflow at 380px', noOverflow,
      await page.evaluate(() => `${document.documentElement.scrollWidth}`));
    await page.click('#btnStart');
    await page.waitForFunction(() => ['greeting', 'listen_topic', 'listen_larp'].includes(window.__stateName?.()), null, { timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(1200); // let the fake camera paint a frame
    await page.screenshot({ path: path.join(shotsDir, 'mobile-380-encounter.png') });
    await page.keyboard.press('Escape');
    await ctx.close();
  }

  await driveFlow({
    label: 'speak-503-fallback', viewport: { width: 1280, height: 900 }, blockSpeak: true, shotPrefix: 'fallback-1280', timeoutMs: 180000,
  });
} finally {
  await browser.close().catch(() => {});
  await new Promise((r) => server.close(r));
}
console.log(failures ? `\n${failures} FAILURE(S)` : '\nALL CHECKS PASSED');
process.exit(failures ? 1 : 0);
