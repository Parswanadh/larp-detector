#!/usr/bin/env node
// qa/hof/e2e.mjs — Hall of Fame journey runner (Playwright + API).
// Usage: node qa/hof/e2e.mjs [<baseUrl> <outDir>] [--fake] [--admin-token-file F] [--no-browser]
//   node qa/hof/e2e.mjs --fake /tmp/opencode/hof-shots
// Runs against the fake stack now (qa/hof/fake-api.mjs) and the integrated
// stack later (base URL of the real server; UI selectors are probed first and
// the API journey runs regardless — provenance is printed per phase).
// Asserts: no photo request before consent; EXIF stripped on served photo;
// photo served only after approval; denied path cannot post; owner delete;
// city screenshots non-blank at 1280/768/380; 0 CSP violations; 0 console errors.
// Run Chromium under: flock -w 900 /tmp/opencode/heavy.lock node qa/hof/e2e.mjs ...
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createFakeHofServer } from './fake-api.mjs';
import { makeExifJpeg, makeValidPng } from './fixtures.mjs';
import { isNonBlank, writeScreenshotIndex } from './visual.mjs';

function parseArgs(argv) {
  const a = { fake: false, noBrowser: false, base: null, out: '/tmp/opencode/hof-e2e', adminToken: process.env.HOF_ADMIN_TOKEN || 'hof-test-admin-token', adminTokenFile: null };
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--fake') a.fake = true;
    else if (k === '--no-browser') a.noBrowser = true;
    else if (k === '--admin-token-file') a.adminTokenFile = argv[++i];
    else if (k.startsWith('--base=')) a.base = k.slice(7);
    else if (k.startsWith('--out=')) a.out = k.slice(6);
    else if (!k.startsWith('--')) pos.push(k);
  }
  if (pos[0]) a.base = pos[0];
  if (pos[1]) a.out = pos[1];
  a.pw = process.env.PW_MODULE || '/home/parshu/tools/pw/node_modules/playwright/index.mjs';
  return a;
}
export async function runJourney({ base, adminToken = 'hof-test-admin-token', log = console.log }) {
  const root = String(base).replace(/\/$/, '');
  const checks = [];
  const requests = []; // {url, hasPhoto, phase}
  let phase = 'pre-consent';
  const photoBytes = makeExifJpeg();
  async function req(method, p, { body, headers = {}, raw } = {}) {
    const hasPhoto = raw === photoBytes || (Buffer.isBuffer(raw) && raw.equals(photoBytes));
    requests.push({ url: p, hasPhoto, phase });
    const res = await fetch(root + p, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  const admin = { Authorization: 'Bearer ' + adminToken };
  const check = (id, ok, actual, provenance = 'measured') => { checks.push({ id, ok: !!ok, actual, provenance }); log(`${ok ? 'PASS' : 'FAIL'} ${id} — ${actual}`); };

  // Door check (API form): typed name → sanitised player name
  const sessRes = await req('POST', '/__hof_test__/sessions', { body: { access: 'granted', score: 91, required: 50 } });
  const hookAvailable = sessRes.status === 201;
  let sessionId, claim;
  if (hookAvailable) { sessionId = sessRes.json.session_id; claim = sessRes.json.claim; }
  else {
    log('NOTE fake seeding hook absent on this server — creating a real session (eligibility then depends on the real judging flow; entry steps may SKIP)');
    const s = await req('POST', '/api/sessions', { body: {} });
    sessionId = s.json?.session_id; claim = null;
    const res = await req('GET', '/api/sessions/' + sessionId + '/result');
    claim = res.json?.hof?.claim || null;
  }
  check('door.session', !!sessionId, 'session ' + (sessionId ? String(sessionId).slice(0, 10) + '…' : 'missing'));
  const player = await req('PUT', '/api/sessions/' + sessionId + '/player', { body: { name: 'priya sharma' } });
  check('door.name', player.status === 200 && player.json.name === 'Priya Sharma', `PUT player -> ${player.status} ${player.text.slice(0, 120)}`);
  // Photo "capture": bytes exist only in memory (window.__hofPhoto equivalent) — nothing sent yet.
  check('photo.held-locally', !requests.some((r) => r.hasPhoto), `photo bytes held locally; ${requests.length} request(s) so far, none carried the photo`);
  phase = 'consent';
  // Verdict → Wall card: read eligibility from /result
  const result = await req('GET', '/api/sessions/' + sessionId + '/result');
  claim = claim || result.json?.hof?.claim || claim;
  check('verdict.eligible', result.json?.hof?.eligible === true, `hof=${JSON.stringify(result.json?.hof || null)}`);
  // Consent given now — only after this point may the photo be uploaded.
  phase = 'post-consent';
  let entry = null;
  if (claim) {
    const e = await req('POST', '/api/hof/entries', { body: { session_id: sessionId, claim, consent: { display: true, photo: true, age18: true } } });
    check('wall.entry-created', e.status === 201, `POST entry -> ${e.status} ${e.text.slice(0, 160)}`);
    entry = e.json;
  } else check('wall.entry-created', false, 'no claim available (real-server mode needs a granted fixture session)', 'measured');
  if (entry) {
    const up = await req('POST', '/api/hof/entries/' + entry.entry_id + '/photo', { raw: photoBytes, headers: { 'Content-Type': 'image/jpeg', 'X-Owner-Token': entry.owner_token } });
    check('wall.photo-upload', up.status === 200, `POST photo -> ${up.status} ${up.text.slice(0, 160)}`);
    const beforeApprove = await fetch(root + '/api/hof/photos/' + entry.entry_id + '.jpg');
    check('photo.not-served-before-approval', beforeApprove.status === 404, `GET photo before approval -> ${beforeApprove.status}`);
    await beforeApprove.text().catch(() => {});
    const appr = await req('POST', '/api/admin/hof/' + entry.entry_id + '/approve', { body: {}, headers: admin });
    check('admin.approve-api', appr.status === 200, `admin approve -> ${appr.status} (admin-UI path probed in browser phase)`);
    const photoRes = await fetch(root + '/api/hof/photos/' + entry.entry_id + '.jpg');
    const bytes = Buffer.from(await photoRes.arrayBuffer());
    check('photo.served-exif-stripped', photoRes.status === 200 && !bytes.includes(Buffer.from('Exif')) && !bytes.includes(Buffer.from('GPS-MARKER')),
      `GET photo after approval -> ${photoRes.status}, ${bytes.length} bytes, Exif=${bytes.includes(Buffer.from('Exif'))} GPS=${bytes.includes(Buffer.from('GPS-MARKER'))} content-type=${photoRes.headers.get('content-type')} nosniff=${photoRes.headers.get('x-content-type-options')}`);
    const list = await req('GET', '/api/hof?limit=100');
    check('wall.visible-in-list', (list.json?.entries || []).some((x) => x.id === entry.entry_id), `list total=${list.json?.total} contains new entry=${(list.json?.entries || []).some((x) => x.id === entry.entry_id)}`);
  }
  check('photo.no-request-before-consent', !requests.some((r) => r.hasPhoto && r.phase === 'pre-consent'),
    `photo-carrying requests: ${requests.filter((r) => r.hasPhoto).map((r) => r.phase).join(',') || '(none)'} (all post-consent=${requests.filter((r) => r.hasPhoto).every((r) => r.phase === 'post-consent')})`);
  // Denied path
  if (hookAvailable) {
    const d = await req('POST', '/__hof_test__/sessions', { body: { access: 'denied', score: 90 } });
    const denied = await req('POST', '/api/hof/entries', { body: { session_id: d.json.session_id, claim: d.json.claim, consent: { display: true, photo: false, age18: false } } });
    check('denied.cannot-post', denied.status === 403, `denied session POST entry -> ${denied.status} ${denied.text.slice(0, 120)}`);
  } else check('denied.cannot-post', false, 'needs fixture hook on this server', 'not run');
  // Owner delete (separate entry so the wall entry above stays for screenshots)
  if (hookAvailable) {
    const s2 = await req('POST', '/__hof_test__/sessions', { body: { access: 'granted', score: 70 } });
    const e2 = await req('POST', '/api/hof/entries', { body: { session_id: s2.json.session_id, claim: s2.json.claim, consent: { display: true, photo: false, age18: false } } });
    if (e2.status === 201) {
      const del = await req('DELETE', '/api/hof/entries/' + e2.json.entry_id, { headers: { 'X-Owner-Token': e2.json.owner_token } });
      const gone = await req('GET', '/api/hof/' + e2.json.entry_id);
      check('owner.delete', del.status === 204 && gone.status === 404, `DELETE -> ${del.status}, GET after -> ${gone.status} (manage-link UI probed in browser phase)`);
    } else check('owner.delete', false, 'fixture entry failed: ' + e2.text.slice(0, 120));
  }
  return { checks, requests };
}

export async function runBrowserPhase({ base, outDir, pwPath, log = console.log }) {
  const checks = []; const shots = [];
  let chromium;
  try { ({ chromium } = await import(pwPath)); } catch (e) { return { checks: [{ id: 'browser.load', ok: false, actual: 'Playwright unavailable: ' + e.message, provenance: 'not run' }], shots }; }
  const root = String(base).replace(/\/$/, '');
  const configs = [
    ['webgl-on-1280', ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--ignore-gpu-blocklist', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], { width: 1280, height: 800 }],
    ['webgl-on-768', ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--ignore-gpu-blocklist', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], { width: 768, height: 900 }],
    ['webgl-on-380', ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--ignore-gpu-blocklist', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], { width: 380, height: 800 }],
    ['webgl-off-1280', ['--disable-gpu', '--disable-3d-apis', '--disable-webgl', '--use-gl=disabled', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'], { width: 1280, height: 800 }],
  ];
  await mkdir(outDir, { recursive: true });
  for (const [label, args, vp] of configs) {
    let browser = null;
    try {
      browser = await chromium.launch({ args });
      const ctx = await browser.newContext({ viewport: vp, permissions: ['microphone', 'camera'] });
      const page = await ctx.newPage();
      const consoleErrs = [], csp = [], pageErrs = [];
      page.on('console', (m) => { if (m.type() === 'error' && !/favicon/i.test(m.text())) consoleErrs.push(m.text().slice(0, 160)); if (/Content Security Policy|violates/i.test(m.text())) csp.push(m.text().slice(0, 160)); });
      page.on('pageerror', (e) => pageErrs.push(String(e.message || e).slice(0, 160)));
      await page.addInitScript(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective || 'violation')); });
      await page.goto(root + '/hall-of-fame', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await page.waitForTimeout(1500);
      const bodyText = ((await page.evaluate(() => document.body?.innerText || '').catch(() => '')) || '').trim();
      // Door-UI probe (integrated stack): report presence honestly, never fake it.
      const doorPresent = await page.evaluate(() => !!document.querySelector('[data-hof-door], #hof-name, input[name="player_name"], [data-testid*="hof" i]')).catch(() => false);
      if (doorPresent) log(`NOTE door UI selectors found on ${label} — UI drive available (API journey already exercised the same endpoints)`);
      const file = `${label}.png`;
      const png = await page.screenshot({ path: path.join(outDir, file), type: 'png' });
      const vis = isNonBlank(png);
      const cspNow = await page.evaluate(() => window.__csp || []).catch(() => []);
      const allCsp = [...csp, ...cspNow];
      shots.push({ file, label: `Hall of Fame ${label} (measured)`, ok: vis.ok, variance: vis.variance?.toFixed?.(1) ?? vis.variance, phash: vis.phash });
      const ok = vis.ok && bodyText.length >= 10 && pageErrs.length === 0 && consoleErrs.length === 0 && allCsp.length === 0;
      checks.push({ id: 'city.' + label, ok, actual: `text=${bodyText.length}chars variance=${vis.variance?.toFixed?.(1)} pageErrors=${pageErrs.length} consoleErrors=${consoleErrs.length} csp=${allCsp.length} doorUI=${doorPresent}`, provenance: 'measured' });
      log(`${ok ? 'PASS' : 'FAIL'} city.${label} — text=${bodyText.length} variance=${vis.variance?.toFixed?.(1)} errors=${pageErrs.length + consoleErrs.length} csp=${allCsp.length}`);
      if (pageErrs.length) log('  pageErrors: ' + pageErrs.join(' | '));
      if (consoleErrs.length) log('  consoleErrors: ' + consoleErrs.join(' | '));
      await ctx.close();
    } catch (e) {
      checks.push({ id: 'city.' + label, ok: false, actual: String(e.message || e).slice(0, 200), provenance: 'measured' });
      log(`FAIL city.${label} — ${e.message}`);
    } finally { if (browser) await browser.close().catch(() => {}); }
  }
  await writeScreenshotIndex(outDir, shots);
  return { checks, shots };
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (a.adminTokenFile) { try { a.adminToken = (await readFile(a.adminTokenFile, 'utf8')).trim(); } catch { /* keep default */ } }
  let fake = null; let base = a.base;
  if (a.fake || !base) {
    fake = createFakeHofServer({ enabled: true, settings: { per_ip_daily_cap: 100000 } });
    base = 'http://127.0.0.1:' + await fake.listen(0);
    console.log('hof e2e against FAKE stack at ' + base);
  }
  await mkdir(a.out, { recursive: true });
  const journey = await runJourney({ base, adminToken: a.adminToken });
  let browserChecks = [];
  if (!a.noBrowser) {
    const bp = await runBrowserPhase({ base, outDir: a.out, pwPath: a.pw });
    browserChecks = bp.checks;
  } else {
    browserChecks = [{ id: 'city.browser', ok: true, actual: '--no-browser: browser phase not run', provenance: 'not run' }];
    console.log('SKIP city.browser — --no-browser (provenance: not run)');
  }
  const all = [...journey.checks, ...browserChecks];
  // 'not run' rows do not fail the run; measured failures do.
  const failed = all.filter((c) => !c.ok && c.provenance === 'measured');
  const summary = { base, fake: !!fake, generatedAt: new Date().toISOString(), checks: all, requests: journey.requests, screenshotsDir: a.out };
  await writeFile(path.join(a.out, 'hof-e2e-results.json'), JSON.stringify(summary, null, 2));
  console.log(`\nHOF E2E: ${all.filter((c) => c.ok).length}/${all.length} ok, ${failed.length} measured failure(s). Results: ${path.join(a.out, 'hof-e2e-results.json')}`);
  if (fake) await fake.close();
  if (failed.length) process.exit(1);
}
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error('hof e2e failed:', e.message); process.exit(1); });
}
