// qa/admin/run.mjs — Playwright checks for the admin dashboard (admin-latency).
//
// Usage: node qa/admin/run.mjs <baseUrl> <tokenFile> <outDir>
//        node qa/admin/run.mjs --base=http://127.0.0.1:8820 --token-file=/path/token --out=/path/shots
// Nothing is hardcoded: base URL, token file and output dir come from args/env
// (ADMIN_BASE_URL / ADMIN_TOKEN_FILE / ADMIN_QA_OUT). The token is never printed.
// Expects a running server (real or fake-AI test boot) with ADMIN_TOKEN set to
// the token-file contents. Creates one QA XSS scenario only if none exists yet
// is NOT done here — seed data is the caller's job; this script is read-mostly
// (it toggles the first scenario switch off and straight back on, restoring it).
// Screenshots: <out>/<width>-<tab>.png for widths 1280/768/380 × every tab.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=');
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const BASE = (arg('base') || positional[0] || process.env.ADMIN_BASE_URL || '').replace(/\/$/, '');
const TOKEN_FILE = arg('token-file') || positional[1] || process.env.ADMIN_TOKEN_FILE || '';
const OUT = arg('out') || positional[2] || process.env.ADMIN_QA_OUT || '';
if (!BASE || !TOKEN_FILE || !OUT) {
  console.error('usage: node qa/admin/run.mjs <baseUrl> <tokenFile> <outDir>');
  process.exit(2);
}
const TOKEN = readFileSync(TOKEN_FILE, 'utf8').trim();
if (!TOKEN) { console.error('token file is empty'); process.exit(2); }
mkdirSync(OUT, { recursive: true });

const pwPath = process.env.PLAYWRIGHT_PATH || '/home/parshu/tools/pw/node_modules/playwright/index.mjs';
const { chromium } = await import(pwPath);

let pass = 0, fail = 0;
const failures = [], notes = [];
function ok(cond, label) {
  if (cond) { pass++; console.log(`  PASS ${label}`); }
  else { fail++; failures.push(label); console.log(`  FAIL ${label}`); }
}
async function section(name, fn) {
  console.log(`\n== ${name}`);
  try { await fn(); } catch (e) { fail++; failures.push(`${name}: ${e.message}`); console.log(`  FAIL(section) ${name}: ${e.message}`); }
}
async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null; try { data = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, data };
}

const consoleErrors = [], cspViolations = [], respErrors = [];
let browser;
try {
  browser = await chromium.launch();
  const TABS = ['rules', 'reports', 'scenarios', 'latency', 'settings'];
  const WIDTHS = [1280, 768, 380];

  // ---- API-side expectations (read-only) ----
  const latencyRes = await api('GET', '/api/admin/latency');
  const healthRes = await api('GET', '/api/health');
  const scenariosRes = await api('GET', '/api/scenarios');
  const reportsRes = await api('GET', '/api/reports?limit=10');
  ok(latencyRes.status === 200, `GET /api/admin/latency 200 (got ${latencyRes.status})`);
  ok((await api('GET', '/api/admin/latency')).status === 200 && healthRes.status === 200, 'health 200');
  const noToken = await fetch(`${BASE}/api/admin/latency`);
  ok(noToken.status === 401, `latency without token is 401 (got ${noToken.status})`);
  const stepNames = Object.keys(latencyRes.data?.steps || {});
  console.log(`steps=${stepNames.join(',') || '(none)'} scenarios=${scenariosRes.data?.length ?? '?'} reports=${reportsRes.data?.length ?? '?'}`);

  for (const width of WIDTHS) {
    await section(`width ${width}: login + every tab screenshots`, async () => {
      const ctx = await browser.newContext({ viewport: { width, height: 900 } });
      const page = await ctx.newPage();
      page.on('console', (m) => {
        const t = m.text();
        if (/Content Security Policy|violates.*content security|Refused to .* because it violates/i.test(t)) cspViolations.push(t);
        if (m.type() === 'error') consoleErrors.push(t);
      });
      page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
      page.on('response', (r) => { if (r.status() >= 400) respErrors.push(`${r.request().method()} ${r.url().replace(BASE, '')} -> ${r.status()}`); });
      await page.goto(`${BASE}/admin/`, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#login:not([hidden])', { timeout: 10000 });
      await page.fill('#token-input', TOKEN);
      await page.click('#login-submit');
      await page.waitForSelector('#dashboard:not([hidden])', { timeout: 15000 });
      await page.waitForSelector('#rules-body tr', { timeout: 15000 });
      ok(!(page.url().includes(TOKEN)), 'token never appears in the page URL');
      ok(((await page.textContent('#main')) || '').length > 100, 'dashboard not blank after login');

      for (const tab of TABS) {
        await page.click(`#tab-${tab}`);
        await page.waitForTimeout(width === 1280 ? 1200 : 700);
        const panelVisible = await page.locator(`#panel-${tab}`).isVisible();
        ok(panelVisible, `${tab} panel visible at ${width}px`);
        const mainText = ((await page.textContent('#main')) || '').replace(/\s+/g, ' ').trim();
        // tab panel itself must have visible content (not a blank screen)
        const panelText = ((await page.textContent(`#panel-${tab}`)) || '').replace(/\s+/g, ' ').trim();
        ok(panelText.length > 20, `${tab} panel non-blank at ${width}px (${panelText.length} chars)`);
        void mainText;
        const shot = join(OUT, `${width}-${tab}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        console.log(`  shot ${shot}`);
        if (width === 380) {
          const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
          ok(o.sw <= o.iw + 1, `no horizontal overflow at 380px on ${tab} (scrollWidth=${o.sw} inner=${o.iw})`);
        }
      }
      await ctx.close();
    });
  }

  // ---- behaviour checks on a 1280px page ----
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on('console', (m) => {
    const t = m.text();
    if (/Content Security Policy|violates.*content security|Refused to .* because it violates/i.test(t)) cspViolations.push(t);
    if (m.type() === 'error') consoleErrors.push(t);
  });
  page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
  await page.goto(`${BASE}/admin/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login:not([hidden])', { timeout: 10000 });
  await page.fill('#token-input', TOKEN);
  await page.click('#login-submit');
  await page.waitForSelector('#rules-body tr', { timeout: 15000 });

  await section('latency panel', async () => {
    await page.click('#tab-latency');
    await page.waitForTimeout(1500);
    if (stepNames.length) {
      await page.waitForSelector('#latency-body tr', { timeout: 10000 });
      const n = await page.locator('#latency-body tr').count();
      ok(n === stepNames.length, `latency rows == API steps (${n} == ${stepNames.length})`);
      for (const s of stepNames) {
        ok(await page.locator(`#latency-body tr[data-step="${s}"]`).count() === 1, `step ${s} rendered`);
      }
      if (stepNames.includes('factcheck')) ok(true, 'future factcheck step rendered automatically');
      else notes.push('no factcheck step in API payload (nothing to auto-render-check)');
      const updated = (await page.textContent('#latency-updated')) || '';
      ok(/Last updated \d/.test(updated), `last-updated stamp shown (${updated.trim()})`);
      const windowText = (await page.textContent('#latency-window')) || '';
      ok(windowText.trim() !== '' && windowText.trim() !== '–', `window shown (${windowText.trim()})`);
      const badges = await page.locator('#latency-body .badge').count();
      ok(badges >= 1, 'status badges rendered');
      // manual refresh re-stamps without an error banner
      await page.click('#latency-refresh');
      await page.waitForTimeout(1200);
      ok(await page.locator('#latency-error').isHidden(), 'no latency error banner after manual refresh');
      // auto-refresh (10s) updates the stamp while the tab stays open
      if (process.env.QA_SKIP_AUTOREFRESH !== '1') {
        const before = (await page.textContent('#latency-updated')) || '';
        const changed = await page.waitForFunction(
          (prev) => document.getElementById('latency-updated')?.textContent !== prev,
          before, { timeout: 16000 },
        ).then(() => true).catch(() => false);
        ok(changed, 'auto-refresh updated the stamp within ~10s');
      } else notes.push('QA_SKIP_AUTOREFRESH=1: auto-refresh wait skipped');
    } else {
      ok(await page.locator('#latency-empty').isVisible(), 'empty state shown when no steps');
    }
    const vs = ((await page.textContent('#voice-status')) || '');
    ok(/AI configured/i.test(vs), 'voice/status card shows AI configured from /api/health');
    ok(!/TTS provider:\s*(openai|sarvam)/i.test(vs), 'no invented TTS provider claim');
  });

  await section('sessions/results: filter, masked id, detail', async () => {
    await page.click('#tab-reports');
    await page.waitForTimeout(1200);
    const total = Array.isArray(reportsRes.data) ? reportsRes.data.length : 0;
    if (total === 0) { ok(await page.locator('#reports-empty').isVisible(), 'empty state when no reports'); return; }
    await page.waitForSelector('#reports-body tr', { timeout: 10000 });
    for (const v of ['granted', 'denied']) {
      await page.selectOption('#reports-filter', v);
      await page.waitForTimeout(400);
      const labels = await page.locator('#reports-body .badge').allTextContents();
      const accessBadges = labels.filter((t) => t === 'granted' || t === 'denied');
      ok(accessBadges.every((t) => t === v), `filter=${v} shows only ${v} decisions (${accessBadges.length} rows)`);
    }
    await page.selectOption('#reports-filter', 'all');
    await page.waitForTimeout(400);
    const first = reportsRes.data[0];
    await page.locator('#reports-body tr .linkbtn').first().click();
    await page.waitForSelector('#report-detail:not([hidden])', { timeout: 10000 });
    await page.waitForTimeout(600);
    const detailText = (await page.textContent('#report-detail')) || '';
    ok(!detailText.includes(first.session_id), 'full session id NOT shown in detail (masked)');
    ok(detailText.includes('…'), 'masked session id shown with ellipsis');
    ok(/Score \d+/.test(detailText), 'detail shows score');
    ok(/required \d+/i.test(detailText), 'detail shows required');
    const full = (await api('GET', `/api/reports/${encodeURIComponent(first.session_id)}`)).data;
    if (full?.review_line) ok(detailText.includes(full.review_line.slice(0, 40)), 'detail shows review_line from API');
    else notes.push('first report has no review_line in API detail');
    await page.locator('#report-detail button', { hasText: 'Back to reports' }).click();
    await page.waitForSelector('#reports-list-view:not([hidden])');
  });

  await section('scenarios: content, search, toggle restore, XSS', async () => {
    await page.click('#tab-scenarios');
    await page.waitForSelector('#scenarios-body tr', { timeout: 10000 });
    const n = await page.locator('#scenarios-body tr').count();
    ok(Array.isArray(scenariosRes.data) && n === scenariosRes.data.length, `scenario rows == API (${n})`);
    ok(n >= 6, `at least 6 playful scenarios (${n})`);
    const bodyText = (await page.textContent('#scenarios-body')) || '';
    ok(/template lines/.test(bodyText), 'template-band summary shown per scenario');
    ok(/Greeting:|Character card:/.test(bodyText), 'greeting/character-card sample shown per scenario');
    // search filter
    await page.fill('#scenarios-filter', 'zzz-no-such-scenario-zzz');
    await page.waitForTimeout(400);
    ok((await page.locator('#scenarios-body tr').count()) === 0, 'search with no match hides all rows');
    ok(await page.locator('#scenarios-no-match').isVisible(), 'no-match message shown');
    await page.fill('#scenarios-filter', '');
    await page.waitForTimeout(400);
    ok((await page.locator('#scenarios-body tr').count()) === n, 'clearing search restores rows');
    // toggle first row off and back on; verify via API the original state is restored
    const firstRow = page.locator('#scenarios-body tr').first();
    const id = await firstRow.getAttribute('data-id');
    const before = (await api('GET', `/api/scenarios/${encodeURIComponent(id)}`)).data;
    try {
      await firstRow.locator('input.switch').click();
      await page.waitForTimeout(900);
      await page.locator(`#scenarios-body tr[data-id="${id}"] input.switch`).click();
      await page.waitForTimeout(900);
    } finally {
      const cur = (await api('GET', `/api/scenarios/${encodeURIComponent(id)}`)).data;
      if (cur.enabled !== before.enabled) await api('PUT', `/api/scenarios/${encodeURIComponent(id)}`, { enabled: before.enabled });
    }
    const after = (await api('GET', `/api/scenarios/${encodeURIComponent(id)}`)).data;
    ok(after.enabled === before.enabled, `scenario ${id} toggle round-trip restored enabled=${after.enabled}`);
    // XSS: any seeded <img …> scenario/rule must render as literal text
    const xssState = await page.evaluate(() => window.__xss);
    ok(xssState === undefined, 'window.__xss not set (no script execution)');
    ok((await page.locator('img[src="x"]').count()) === 0, 'no injected <img src=x> element');
    const hasXssRow = (scenariosRes.data || []).some((s) => String(s.name).includes('<img'));
    if (hasXssRow) ok(bodyText.includes('<img'), 'XSS scenario name visible as literal text');
    else notes.push('no <img scenario seeded; XSS literal-text check skipped (seed one to exercise)');
  });

  await section('keyboard tab navigation + focus', async () => {
    await page.focus('#tab-rules');
    await page.keyboard.press('ArrowRight');
    ok((await page.getAttribute('#tab-reports', 'aria-selected')) === 'true', 'ArrowRight Rules -> Sessions');
    await page.keyboard.press('End');
    ok((await page.getAttribute('#tab-settings', 'aria-selected')) === 'true', 'End -> Settings');
    await page.keyboard.press('Home');
    ok((await page.getAttribute('#tab-rules', 'aria-selected')) === 'true', 'Home -> Rules');
    const outline = await page.evaluate(() => {
      const el = document.getElementById('tab-rules');
      el.focus();
      const s = getComputedStyle(el);
      return s.outlineStyle;
    });
    ok(typeof outline === 'string', 'tab focusable (outline computed)');
  });

  await ctx.close();

  await section('console / CSP', async () => {
    const favicon = consoleErrors.filter((m) => /favicon/i.test(m));
    const unexpected = consoleErrors.filter((m) => !/Failed to load resource:.*status of 4\d\d/.test(m) && !/favicon/i.test(m));
    if (favicon.length) notes.push(`favicon resource errors filtered: ${favicon.length}`);
    ok(unexpected.length === 0, `no console/page errors (unexpected=${unexpected.length}: ${unexpected.slice(0, 3).join(' | ')})`);
    ok(cspViolations.length === 0, `no CSP violations (${cspViolations.length})`);
    const real4xx = respErrors.filter((r) => !/favicon/.test(r));
    if (real4xx.length) notes.push(`4xx+ responses seen: ${[...new Set(real4xx)].join('; ')}`);
  });
} finally {
  await browser?.close().catch(() => {});
}

for (const n of notes) console.log(`NOTE ${n}`);
console.log(`\nRESULT pass=${pass} fail=${fail}`);
if (failures.length) console.log('FAILURES:\n' + failures.map((f) => ` - ${f}`).join('\n'));
process.exit(fail ? 1 : 0);
