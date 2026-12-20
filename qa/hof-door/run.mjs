// Playwright verification for the HoF door + wall (hof-door).
// Args only: --out=<dir> --dist=<dir> --port=<basePort>
// Builds a synthetic fake-mic wav (sine bursts + silence), starts
// fake-hof.mjs instances, and drives Chromium with a fake camera/mic.
// NOTE: no TTS is available offline, so the fake-mic file is tones, not a
// spoken name; POST /name is answered by the fake (Priya, conf 0.92).
// The privacy assertion (zero photo uploads before Wall consent) is checked
// BOTH from the browser request log and the fake server's own counters.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/home/parshu/tools/pw/node_modules/playwright/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = a.match(/^--([^=]+)=(.*)$/); return m ? [m[1], m[2]] : [a.replace(/^--/, ''), true];
}));
const OUT = path.resolve(String(args.out || '/tmp/opencode/hof-door/qa'));
const DIST = path.resolve(String(args.dist || '/tmp/opencode/hof-door/dist'));
const BASE_PORT = Number(args.port || 8834);
mkdirSync(OUT, { recursive: true });
const shots = [];
const checks = {};
const timings = {};
function check(name, ok, detail = '') { checks[name] = ok ? true : `FAIL: ${detail}`; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`); }
async function shot(page, name) { const f = path.join(OUT, name); await page.screenshot({ path: f, fullPage: true }); shots.push(f); return f; }

// --- synthetic fake-mic wav: 1.5s tone, 3s silence, 6s tone, 4s silence (x2)
function makeWav(file) {
  const rate = 16000;
  const segs = [[440, 1.5], [0, 3], [440, 6], [0, 4], [440, 1.5], [0, 3], [440, 6], [0, 4]];
  const total = segs.reduce((a, [, d]) => a + Math.floor(rate * d), 0);
  const buf = Buffer.alloc(44 + total * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + total * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(total * 2, 40);
  let i = 44;
  for (const [freq, dur] of segs) {
    const n = Math.floor(rate * dur);
    for (let k = 0; k < n; k++) {
      const v = freq ? Math.round(12000 * Math.sin(2 * Math.PI * freq * k / rate)) : 0;
      buf.writeInt16LE(v, i); i += 2;
    }
  }
  writeFileSync(file, buf);
  return file;
}
const WAV = makeWav(path.join(OUT, 'fake-name.wav'));

const servers = [];
async function startServer(port, env) {
  const srv = spawn(process.execPath, [path.join(here, 'fake-hof.mjs'), `--dist=${DIST}`], {
    env: { ...process.env, PORT: String(port), FRONTEND_DIST: DIST, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stderr.on('data', (d) => process.stderr.write(`[fake-hof:${port}] ${d}`));
  servers.push(srv);
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    try { const r = await fetch(`http://127.0.0.1:${port}/api/hof/stats`); if (r.ok) return `http://127.0.0.1:${port}`; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`fake-hof on ${port} did not start`);
}

async function launchBrowser() {
  return chromium.launch({
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${WAV}`,
      '--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--ignore-gpu-blocklist',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
}

async function driveToVerdict(page, base, { voiceName = true, takePhoto = true, viewport } = {}) {
  const t0 = Date.now();
  await page.goto(`${base}/?lite=1&fast=1`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /Enter the Club/ }).click();
  await page.getByRole('button', { name: /Prepare Microphone/ }).waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: /Prepare Microphone/ }).click();
  // Door step
  await page.locator('#hof-name-input').waitFor({ timeout: 20000 });
  if (voiceName) {
    await page.getByRole('button', { name: /Say my name/, exact: true }).click();
    await page.getByText(/Is Priya right\?/).waitFor({ timeout: 25000 });
    await shot(page, 'door-confirm-1280.png');
    await page.getByRole('button', { name: /Yes, that's me/ }).first().click();
  } else {
    await page.locator('#hof-name-input').fill('Priya');
    await page.getByRole('button', { name: "That's me", exact: true }).click();
  }
  // Camera shot (or avatar fallback when takePhoto=false via Skip)
  if (takePhoto) {
    await page.getByRole('button', { name: /Take the shot/ }).waitFor({ timeout: 25000 });
    await shot(page, 'door-shot-1280.png');
    await page.getByRole('button', { name: /Take the shot/ }).click();
    await page.locator('img[alt="Your door camera photo"]').waitFor({ timeout: 20000 });
    await shot(page, 'door-polaroid-1280.png');
    await page.getByRole('button', { name: /Looks good/ }).click();
  } else {
    const skip = page.getByRole('button', { name: /Skip photo/ }).first();
    if (await skip.count()) await skip.click();
    else await page.getByRole('button', { name: /Step up to the rope/ }).click();
  }
  // Preparation
  await page.getByText(/Before You Step Up/).waitFor({ timeout: 20000 });
  const enable = page.getByRole('button', { name: /Enable Mic/ });
  if (await enable.count()) { await enable.click(); }
  await page.getByRole('button', { name: /Start Encounter/ }).waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: /Start Encounter/ }).click();
  // Approach: lite mode is near the bouncer; press through the E button.
  await page.getByRole('button', { name: /Speak to Victor/ }).waitFor({ timeout: 20000 });
  await page.getByRole('button', { name: /Speak to Victor/ }).click();
  await page.getByRole('heading', { name: /Access (Granted|Denied)/ }).waitFor({ timeout: 150000 });
  timings.driveToVerdictMs = Date.now() - t0;
  return page.getByRole('heading', { name: /Access (Granted|Denied)/ }).innerText();
}

async function main() {
  if (!existsSync(path.join(DIST, 'index.html'))) throw new Error(`dist not found at ${DIST} — build the fork first`);
  const browser = await launchBrowser();

  // ---------- Scenario A: granted fixture, voice name + photo + wall ----------
  const baseA = await startServer(BASE_PORT, {});
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    const reqLog = [];
    const consoleErrors = [];
    page.on('request', (r) => reqLog.push({ url: r.url(), method: r.method(), t: Date.now() }));
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
    page.on('pageerror', (e) => consoleErrors.push(String(e)));
    const verdict = await driveToVerdict(page, baseA, { voiceName: true, takePhoto: true });
    check('A verdict granted', /Granted/.test(verdict), verdict.trim());
    // Wall card appears; BEFORE consent the server must have zero photo uploads.
    await page.getByRole('dialog', { name: /Make the Wall/ }).waitFor({ timeout: 20000 });
    const preState = await (await fetch(`${baseA}/__hof_state`)).json();
    check('A privacy: server photoUploads==0 before consent', preState.photoUploads === 0, `photoUploads=${preState.photoUploads}`);
    const photoReqsBefore = reqLog.filter((r) => /\/hof\/entries\/[^/]+\/photo/.test(r.url));
    check('A privacy: no photo request before consent (browser log)', photoReqsBefore.length === 0, `${photoReqsBefore.length}`);
    const notifyBefore = reqLog.filter((r) => /\/hof\/entries/.test(r.url)).length;
    check('A privacy: no entry POST before consent', notifyBefore === 0, `${notifyBefore}`);
    await shot(page, 'wall-1280.png');
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.waitForTimeout(600);
    await shot(page, 'wall-768.png');
    await page.setViewportSize({ width: 380, height: 780 });
    await page.waitForTimeout(600);
    await shot(page, 'wall-380.png');
    await page.setViewportSize({ width: 1280, height: 900 });
    // Consent + submit
    await page.getByLabel(/Show my name and score/).check();
    await page.getByLabel(/Also show my photo/).check();
    await page.getByLabel(/18 or older/).check();
    const submitAt = Date.now();
    await page.getByRole('button', { name: /Put me on the wall/ }).click();
    await page.getByText(/You are (in the queue|on the wall!)/).waitFor({ timeout: 25000 });
    await shot(page, 'wall-success-1280.png');
    const postState = await (await fetch(`${baseA}/__hof_state`)).json();
    check('A after consent: server received exactly 1 photo upload', postState.photoUploads === 1, `photoUploads=${postState.photoUploads}`);
    const photoReqsAfter = reqLog.filter((r) => /\/hof\/entries\/[^/]+\/photo/.test(r.url) && r.t >= submitAt - 2000);
    check('A privacy: photo request only after consent submit', photoReqsAfter.length >= 1 && photoReqsBefore.length === 0);
    const pitchUpload = postState.uploads.find((u) => u.path.includes('/submit'));
    check('A recorder still works: pitch upload is video/*', !!pitchUpload && /^video\//.test(pitchUpload.contentType), JSON.stringify(postState.uploads));
    const manageVal = await page.locator('#hof-manage-link').inputValue();
    check('A manage link is fragment form', /\/hall-of-fame\/manage#[^&]+/.test(manageVal) && !manageVal.includes('&owner='), manageVal.slice(0, 90));
    const tokenStored = await page.evaluate(() => {
      const keys = Object.keys(localStorage).filter((k) => k.startsWith('larp.hof.owner.'));
      return keys.length === 1 ? localStorage.getItem(keys[0]) : null;
    });
    check('A owner token stored once after success', !!tokenStored && tokenStored.length >= 8);
    // Delete from success screen
    await page.getByRole('button', { name: /Delete my entry/ }).click();
    await page.getByText(/off the wall|deleted/i).waitFor({ timeout: 15000 });
    const afterDelete = await (await fetch(`${baseA}/__hof_state`)).json();
    check('A delete removes entry server-side', afterDelete.entries.length === 0);
    check('A no console/page errors', consoleErrors.length === 0, consoleErrors.slice(0, 3).join(' | '));
    await ctx.close();
  } catch (e) { check('A scenario completed', false, String(e?.stack || e).slice(0, 600)); }

  // ---------- Scenario B: denied fixture -> no wall card ----------
  const baseB = await startServer(BASE_PORT + 1, { HOF_FAKE_VERDICT: 'denied' });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    const verdict = await driveToVerdict(page, baseB, { voiceName: false, takePhoto: false });
    check('B verdict denied', /Denied/.test(verdict), verdict.trim());
    await page.waitForTimeout(3000);
    check('B no wall card on denied', (await page.getByRole('dialog', { name: /Make the Wall/ }).count()) === 0);
    await shot(page, 'denied-verdict-1280.png');
    await ctx.close();
  } catch (e) { check('B scenario completed', false, String(e?.stack || e).slice(0, 600)); }

  // ---------- Scenario C: flag off -> door + wall skipped ----------
  const baseC = await startServer(BASE_PORT + 2, { HOF_ENABLED: '0' });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${baseC}/?lite=1&fast=1`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /Enter the Club/ }).click();
    await page.getByRole('button', { name: /Prepare Microphone/ }).waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: /Prepare Microphone/ }).click();
    await page.getByText(/Before You Step Up/).waitFor({ timeout: 20000 });
    check('C flag-off: no door step', (await page.locator('#hof-name-input').count()) === 0);
    await ctx.close();
  } catch (e) { check('C scenario completed', false, String(e?.stack || e).slice(0, 600)); }

  // ---------- Scenario D: camera denied -> avatar fallback ----------
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.addInitScript(() => {
      const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (c) => {
        if (c && c.video) { const e = new Error('Permission denied'); e.name = 'NotAllowedError'; throw e; }
        return orig(c);
      };
    });
    await page.goto(`${baseA}/?lite=1&fast=1`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /Enter the Club/ }).click();
    await page.getByRole('button', { name: /Prepare Microphone/ }).waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: /Prepare Microphone/ }).click();
    await page.locator('#hof-name-input').waitFor({ timeout: 20000 });
    await page.locator('#hof-name-input').fill('Priya');
    await page.getByRole('button', { name: "That's me", exact: true }).click();
    await page.getByText(/Camera access was blocked|No camera found/).waitFor({ timeout: 25000 });
    check('D camera-denied shows avatar fallback', true);
    await shot(page, 'door-camera-denied-1280.png');
    await page.getByRole('button', { name: /Step up to the rope/ }).click();
    await page.getByText(/Before You Step Up/).waitFor({ timeout: 20000 });
    check('D camera-denied flow continues to preparation', true);
    await ctx.close();
  } catch (e) { check('D scenario completed', false, String(e?.stack || e).slice(0, 600)); }

  // ---------- Scenario E: photos_enabled=false skips camera ----------
  const baseE = await startServer(BASE_PORT + 3, { HOF_PHOTOS_ENABLED: '0' });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${baseE}/?lite=1&fast=1`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /Enter the Club/ }).click();
    await page.getByRole('button', { name: /Prepare Microphone/ }).waitFor({ timeout: 20000 });
    await page.getByRole('button', { name: /Prepare Microphone/ }).click();
    await page.locator('#hof-name-input').waitFor({ timeout: 20000 });
    await page.locator('#hof-name-input').fill('Priya');
    await page.getByRole('button', { name: "That's me", exact: true }).click();
    await page.getByText(/Before You Step Up/).waitFor({ timeout: 20000 });
    check('E photos_enabled=false skips camera step', (await page.getByRole('button', { name: /Take the shot/ }).count()) === 0);
    await ctx.close();
  } catch (e) { check('E scenario completed', false, String(e?.stack || e).slice(0, 600)); }

  // ---------- Scenario F: manage page reads fragment, forget works ----------
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`${baseA}/hall-of-fame/manage#someentry.sometoken`, { waitUntil: 'domcontentloaded' });
    await page.getByText(/Manage your wall entry/).waitFor({ timeout: 15000 });
    check('F manage page renders from fragment', true);
    await page.getByRole('button', { name: /Forget this on this device/ }).click();
    await page.getByText(/Forgotten on this device/).waitFor({ timeout: 10000 });
    check('F forget-on-device works', true);
    await shot(page, 'manage-page-1280.png');
    await ctx.close();
  } catch (e) { check('F scenario completed', false, String(e?.stack || e).slice(0, 600)); }

  await browser.close();
  const pass = Object.values(checks).every((v) => v === true);
  const thresholds = { pass, checks, timings, screenshots: shots, fakeWav: WAV, dist: DIST };
  writeFileSync(path.join(OUT, 'thresholds.json'), JSON.stringify(thresholds, null, 2));
  console.log(`\nOVERALL ${pass ? 'PASS' : 'FAIL'} — thresholds: ${path.join(OUT, 'thresholds.json')}`);
  if (!pass) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 2; })
  .finally(() => { for (const s of servers) { try { s.kill('SIGTERM'); } catch { /* ignore */ } } });
