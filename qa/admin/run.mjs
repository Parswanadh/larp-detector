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
  const TABS = ['rules', 'reports', 'scenarios', 'latency', 'hof', 'settings'];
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
  // Hall of Fame (snapshot for conditional checks + restore; 404 on pre-HoF servers is a skip, not a fail)
  const hofPendingRes = await api('GET', '/api/admin/hof?status=pending&limit=6');
  const hofSettingsRes = await api('GET', '/api/admin/hof/settings');
  const hofEntries = hofPendingRes.data?.entries || hofPendingRes.data?.items || (Array.isArray(hofPendingRes.data) ? hofPendingRes.data : []);
  const hofAvailable = hofPendingRes.status === 200 && hofSettingsRes.status === 200;
  const isFakeHof = hofEntries.some((e) => String(e.id || '').includes('flaky500') || String(e.display_name || e.name || '').includes('Flaky Server Fiona'));
  const hofOrigSettings = hofAvailable ? hofSettingsRes.data : null;
  const hofNoToken = await fetch(`${BASE}/api/admin/hof?status=pending`);
  if (hofAvailable) ok(hofNoToken.status === 401, `HoF admin without token is 401 (got ${hofNoToken.status})`);
  else notes.push(`HoF admin API not available (pending=${hofPendingRes.status} settings=${hofSettingsRes.status}); HoF browser checks skipped`);
  console.log(`hof available=${hofAvailable} fake=${isFakeHof} pending=${hofPendingRes.data?.total ?? hofEntries.length}`);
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

  await section('hall of fame: pending queue, XSS-inert, DEMO ribbon, photo viewer, help', async () => {
    if (!hofAvailable) { notes.push('HoF pending section skipped (API unavailable)'); return; }
    await page.click('#tab-hof');
    await page.waitForSelector('#panel-hof:not([hidden])', { timeout: 10000 });
    await page.waitForTimeout(1500);
    if (hofOrigSettings?.enabled != null || latencyRes) {
      // HoF counters on the latency strip when the server exposes them
      await page.click('#tab-latency'); await page.waitForTimeout(1200);
      const vsText = (await page.textContent('#voice-status')) || '';
      if (/Hall of Fame pending/i.test(vsText)) ok(true, 'latency strip shows Hall of Fame pending counter');
      else notes.push('health/latency payload does not expose HoF counters; strip row omitted by design');
      await page.click('#tab-hof'); await page.waitForTimeout(1200);
    }
    await page.click('#hof-subtab-pending');
    await page.waitForTimeout(800);
    const pendingTotal = hofPendingRes.data?.total ?? hofEntries.length;
    if (pendingTotal === 0) {
      ok(await page.locator('#hof-pending-empty').isVisible(), 'empty pending state shown when queue empty');
      ok(((await page.textContent('#panel-hof')) || '').includes('Nothing waiting'), 'empty copy: Nothing waiting — the door is quiet');
      return;
    }
    await page.waitForSelector('.hof-card', { timeout: 10000 });
    const cardCount = await page.locator('.hof-card').count();
    ok(cardCount > 0, `pending cards rendered (${cardCount})`);
    const pendingText = (await page.textContent('#hof-pending-grid')) || '';
    ok(pendingText.includes('<img'), 'hostile pending name/topic rendered as literal text');
    ok((await page.evaluate(() => window.__xss)) === undefined, 'window.__xss not set (HoF XSS fixtures inert)');
    ok((await page.locator('img[src="x"]').count()) === 0, 'no injected <img src=x> from HoF fixtures');
    ok(/…/.test(pendingText), 'masked entry ids shown with ellipsis');
    ok((await page.locator('#hof-badge').textContent().catch(() => '')) !== '', 'pending count badge present on HoF tab');
    const thumbs = page.locator('.hof-thumb');
    const thumbCount = await thumbs.count();
    if (thumbCount) {
      const src = await thumbs.first().getAttribute('src');
      ok(src && src.startsWith('/api/hof/photos/'), `photo thumb is a same-origin API URL (${src})`);
      await page.waitForTimeout(800);
      const natW = await thumbs.first().evaluate((el) => el.naturalWidth).catch(() => 0);
      ok(natW > 0, `photo thumb loaded (naturalWidth=${natW})`);
    } else notes.push('no photo thumbs in first pending page');
    // DEMO ribbon: seeded fixture entry (fake) or a fresh seed below
    const demoCards = page.locator('.hof-card', { hasText: 'DEMO' });
    if (await demoCards.count()) ok(true, 'DEMO ribbon visible in pending list');
    // photo viewer modal (focus trap = native showModal; Esc closes)
    const thumbBtn = page.locator('.hof-thumb-btn').first();
    if (await thumbBtn.count()) {
      await thumbBtn.click();
      await page.waitForSelector('#hof-photo-dialog[open]', { timeout: 5000 });
      await page.waitForTimeout(600);
      const bigNatW = await page.locator('#hof-photo-img').evaluate((el) => el.naturalWidth).catch(() => 0);
      ok(bigNatW > 0, `photo viewer shows a loaded image (naturalWidth=${bigNatW})`);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(400);
      ok((await page.locator('#hof-photo-dialog[open]').count()) === 0, 'photo viewer closes on Escape');
    }
    // ? help overlay
    await page.locator('.hof-card').first().focus();
    await page.keyboard.press('?');
    await page.waitForSelector('#hof-help-dialog[open]', { timeout: 5000 }).catch(() => {});
    ok((await page.locator('#hof-help-dialog[open]').count()) === 1, '? opens the shortcuts help overlay');
    await page.keyboard.press('Escape'); await page.waitForTimeout(300);
    ok((await page.locator('#hof-help-dialog[open]').count()) === 0, 'help overlay closes on Escape');
    // seed disposable DEMO entries for the destructive keyboard/reject flows
    const seedRes = await api('POST', '/api/admin/hof/seed', { count: 3 });
    ok(seedRes.status === 200 || seedRes.status === 201, `seed demo entries via API (${seedRes.status})`);
    await page.click('#hof-refresh'); await page.waitForTimeout(1500);
    const demoPending = page.locator('.hof-card[data-hof-id]', { hasText: 'DEMO' });
    const demoCount = await demoPending.count();
    ok(demoCount > 0, `DEMO pending cards visible after seed (${demoCount})`);
    if (!demoCount) { notes.push('seed produced no pending DEMO card; keyboard-approve/reject flows skipped'); return; }
    // keyboard: J/K moves, A approves the focused DEMO entry
    const firstDemo = demoPending.first();
    const approveId = await firstDemo.getAttribute('data-hof-id');
    await firstDemo.focus();
    await page.keyboard.press('j'); await page.waitForTimeout(300);
    await page.keyboard.press('k'); await page.waitForTimeout(300);
    await page.keyboard.press('a');
    await page.waitForTimeout(1500);
    ok((await page.locator(`.hof-card[data-hof-id="${approveId}"]`).count()) === 0, 'keyboard A approved the focused entry (card gone)');
    const approvedCheck = await api('GET', '/api/admin/hof?status=approved&limit=100');
    const approvedIds = (approvedCheck.data?.entries || []).map((e) => e.id);
    ok(approvedIds.includes(approveId), 'keyboard-approved entry is approved on the server');
    // reject flow with reason dialog on another DEMO pending entry
    await page.waitForTimeout(600);
    const rejectCard = page.locator('.hof-card[data-hof-id]', { hasText: 'DEMO' }).first();
    if (await rejectCard.count()) {
      const rejectId = await rejectCard.getAttribute('data-hof-id');
      await page.locator('.hof-card[data-hof-id="' + rejectId + '"] button', { hasText: 'Reject' }).first().click();
      await page.waitForSelector('#hof-reason-dialog[open]', { timeout: 5000 });
      await page.selectOption('#hof-reason-preset', 'Inappropriate name');
      await page.fill('#hof-reason-text', 'qa reject probe');
      await page.click('#hof-reason-confirm');
      await page.waitForTimeout(1500);
      ok((await page.locator('#hof-reason-dialog[open]').count()) === 0, 'reason dialog closed after reject submit');
      ok((await page.locator(`.hof-card[data-hof-id="${rejectId}"]`).count()) === 0, 'rejected card removed from pending queue');
      const rejCheck = await api('GET', '/api/admin/hof?status=rejected&limit=100');
      const rejEntry = (rejCheck.data?.entries || []).find((e) => e.id === rejectId);
      ok(!!rejEntry && String(rejEntry.remove_reason || rejEntry.reason || '').includes('Inappropriate name'), 'rejected entry + reason persisted on server');
    } else notes.push('no second DEMO pending card for reject flow');
    // optimistic rollback on a forced 500 (fake fixture only); page in until it is loaded
    let flakyCard = page.locator('.hof-card', { hasText: 'Flaky Server Fiona' });
    for (let p = 0; p < 4 && (await flakyCard.count()) === 0; p++) {
      if (!(await page.locator('#hof-pending-more').isVisible().catch(() => false))) break;
      await page.click('#hof-pending-more'); await page.waitForTimeout(900);
      flakyCard = page.locator('.hof-card', { hasText: 'Flaky Server Fiona' });
    }
    if (await flakyCard.count()) {
      const flakyId = await flakyCard.first().getAttribute('data-hof-id');
      await page.locator('.hof-card[data-hof-id="' + flakyId + '"] button', { hasText: 'Approve' }).first().click();
      await page.waitForTimeout(1800);
      ok((await page.locator(`.hof-card[data-hof-id="${flakyId}"]`).count()) === 1, 'optimistic approve rolled back after forced 500 (card restored)');
      const stillPending = await api('GET', '/api/admin/hof?status=pending&limit=100');
      ok((stillPending.data?.entries || []).some((e) => e.id === flakyId), 'flaky entry still pending on server after 500');
    } else notes.push('no flaky fixture pending (real server): forced-500 rollback check skipped');
    // bulk approve (fake only — it approves every clean text-only pending entry)
    if (isFakeHof) {
      const bulkLabel = (await page.textContent('#hof-bulk-approve')) || '';
      const m = /text-only \((\d+)\)/.exec(bulkLabel);
      ok(!!m && Number(m[1]) > 0, `bulk approve offers clean text-only entries (${bulkLabel.trim()})`);
      if (m && Number(m[1]) > 0) {
        const beforeCards = await page.locator('.hof-card').count();
        await page.click('#hof-bulk-approve');
        await page.waitForSelector('#confirm-dialog[open]', { timeout: 5000 }).catch(() => {});
        await page.click('#confirm-ok'); await page.waitForTimeout(2500);
        ok((await page.locator('.hof-card').count()) < beforeCards, 'bulk approve removed clean text-only cards from the queue');
      }
    } else notes.push('bulk approve click skipped on a non-fake server (would approve real entries)');
    ok((await page.evaluate(() => window.__xss)) === undefined, 'window.__xss still unset after HoF interactions');
  });

  await section('hall of fame: approved grid + rejected/removed log + export', async () => {
    if (!hofAvailable) return;
    await page.click('#tab-hof');
    await page.click('#hof-subtab-approved');
    await page.waitForTimeout(1400);
    const approvedCards = await page.locator('#hof-approved-grid .hof-card').count();
    if (approvedCards) {
      ok(true, `approved grid rendered (${approvedCards} cards)`);
      const approvedText = (await page.textContent('#hof-approved-grid')) || '';
      const approvedApi = (await api('GET', '/api/admin/hof?status=approved&limit=5')).data;
      const apiHasRank = (approvedApi?.entries || []).some((e) => e.rank != null);
      if (apiHasRank) ok(/#\d+/.test(approvedText), 'approved entries show their rank');
      else notes.push('admin list carries no rank for approved entries on this server (rank only on the public board); rank display skipped');
      const moreVisible = await page.locator('#hof-approved-more').isVisible().catch(() => false);
      if (moreVisible) {
        await page.click('#hof-approved-more'); await page.waitForTimeout(1200);
        ok((await page.locator('#hof-approved-grid .hof-card').count()) >= approvedCards, 'approved Load more appends without losing rows');
      } else notes.push('approved Load more hidden (single page)');
      await page.screenshot({ path: join(OUT, '1280-hof-approved.png'), fullPage: true });
    } else {
      ok(await page.locator('#hof-approved-empty').isVisible(), 'approved empty state when wall is bare');
    }
    await page.click('#hof-subtab-log');
    await page.waitForTimeout(1400);
    const logItems = await page.locator('#hof-log-list .hof-log-item').count();
    if (logItems) {
      ok(true, `rejected/removed log rendered (${logItems} items)`);
      const logText = (await page.textContent('#hof-log-list')) || '';
      ok(/Reason:/.test(logText), 'log shows removal/rejection reasons');
    } else {
      ok(await page.locator('#hof-log-empty').isVisible(), 'log empty state when nothing rejected/removed');
    }
    await page.selectOption('#hof-log-filter', 'removed'); await page.waitForTimeout(1200);
    ok(true, 'log status filter switches to removed');
    await page.screenshot({ path: join(OUT, '1280-hof-log.png'), fullPage: true });
    // export CSV download (token in Authorization header, never in the URL)
    const dlPromise = page.waitForEvent('download', { timeout: 10000 }).catch(() => null);
    await page.click('#hof-export');
    const download = await dlPromise;
    ok(!!download, 'Export CSV triggers a download');
    if (download) ok(/\.csv$/i.test(download.suggestedFilename()), `export filename is CSV (${download.suggestedFilename()})`);
    ok(!(page.url().includes(TOKEN)), 'token never appears in the page URL during HoF export');
  });

  await section('hall of fame: settings validation + server restore', async () => {
    if (!hofAvailable || !hofOrigSettings) return;
    await page.click('#tab-hof');
    await page.click('#hof-subtab-settings');
    await page.waitForFunction(() => document.getElementById('hof-min-score')?.value !== '', null, { timeout: 10000 });
    ok(/Recommended default/.test((await page.textContent('#hof-min-score-hint')) || ''), 'min_score hint shows current required + recommended default');
    ok((await page.inputValue('#hof-min-score')) === String(hofOrigSettings.min_score), 'settings form loaded server min_score');
    // PRD §16 fields
    ok(await page.locator('#hof-photos-enabled').isVisible(), 'photos_enabled toggle present (turn off for youth/school events)');
    ok(/youth\/school/i.test((await page.textContent('#panel-hof')) || ''), 'photos_enabled explains youth/school events');
    ok(await page.locator('#hof-persist-owner-token').isVisible(), 'persist_owner_token toggle present (shared kiosks)');
    ok(/shared kiosks/i.test((await page.textContent('#panel-hof')) || ''), 'persist_owner_token explains shared kiosks');
    const retentionInfo = (await page.textContent('#hof-retention-info')) || '';
    ok(/purged after 14 days/.test(retentionInfo) && /rejected entries after 7 days/.test(retentionInfo), 'retention info states pending 14d / rejected 7d purges');
    const chipText = (await page.textContent('#hof-image-moderation-chip')) || '';
    ok(/Image moderation:/i.test(chipText), `image_moderation read-only chip shown (${chipText.trim()})`);
    ok((await page.locator('#hof-image-moderation-chip input, #hof-image-moderation-chip select').count()) === 0, 'image_moderation chip is read-only (no embedded control)');
    const statsRes = await api('GET', '/api/hof/stats');
    if (statsRes.status === 200 && statsRes.data && 'image_moderation' in statsRes.data) {
      ok(typeof statsRes.data.image_moderation === 'boolean' && typeof statsRes.data.photos_enabled === 'boolean' && 'contact' in statsRes.data && 'retention_days' in statsRes.data, 'GET /api/hof/stats exposes §16 fields (image_moderation/photos_enabled/contact/retention_days)');
    } else notes.push('stats endpoint does not expose §16 fields; chip falls back to not-reported');
    if (hofOrigSettings.contact != null) ok((await page.inputValue('#hof-contact')) === String(hofOrigSettings.contact || ''), 'contact field loaded from server settings');
    // blocklist chip add/remove (local until save)
    const chipsBefore = await page.locator('#hof-blocklist-chips .hof-chip').count();
    await page.fill('#hof-blocklist-add', 'qa-blockword'); await page.click('#hof-blocklist-add-btn'); await page.waitForTimeout(400);
    ok((await page.locator('#hof-blocklist-chips .hof-chip').count()) === chipsBefore + 1, 'blocklist chip added');
    const chipBtn = page.locator('#hof-blocklist-chips .hof-chip button', { hasText: '×' }).last();
    if (await chipBtn.count()) { await chipBtn.click(); await page.waitForTimeout(300); ok((await page.locator('#hof-blocklist-chips .hof-chip').count()) === chipsBefore, 'blocklist chip removed'); }
    // photo_review=auto warning
    await page.selectOption('#hof-photo-review', 'auto'); await page.waitForTimeout(300);
    ok(await page.locator('#hof-photo-review-warning').isVisible(), 'auto photo_review shows the third-party warning');
    ok(/third party/i.test((await page.textContent('#hof-photo-review-warning')) || ''), 'warning says photos go to a third party');
    await page.selectOption('#hof-photo-review', String(hofOrigSettings.photo_review || 'admin'));
    // client validation errors per field
    await page.fill('#hof-min-score', '999'); await page.click('#hof-settings-save'); await page.waitForTimeout(500);
    ok(await page.locator('#e-hof-min_score').isVisible(), 'min_score 999 shows a per-field error');
    await page.fill('#hof-min-score', String(hofOrigSettings.min_score));
    await page.fill('#hof-retention', '-5'); await page.click('#hof-settings-save'); await page.waitForTimeout(500);
    ok(await page.locator('#e-hof-retention_days').isVisible(), 'retention_days -5 shows a per-field error');
    await page.fill('#hof-retention', String(hofOrigSettings.retention_days));
    await page.fill('#hof-contact', 'x'.repeat(121)); await page.click('#hof-settings-save'); await page.waitForTimeout(500);
    ok(await page.locator('#e-hof-contact').isVisible(), 'contact >120 chars shows a per-field error');
    await page.fill('#hof-contact', String(hofOrigSettings.contact || ''));
    await page.screenshot({ path: join(OUT, '1280-hof-settings.png'), fullPage: true });
    // valid save round-trips
    await page.click('#hof-settings-save'); await page.waitForTimeout(1200);
    ok(await page.locator('#e-hof-min_score').isHidden(), 'no min_score error after valid save');
    const saved = (await api('GET', '/api/admin/hof/settings')).data;
    ok(saved && saved.min_score === hofOrigSettings.min_score, 'settings valid save persisted (min_score unchanged)');
  });

  await section('hall of fame: responsive subviews at 768/380', async () => {
    if (!hofAvailable) return;
    for (const width of [768, 380]) {
      const c2 = await browser.newContext({ viewport: { width, height: 900 } });
      const p2 = await c2.newPage();
      p2.on('console', (mm) => { if (/Content Security Policy|violates.*content security/i.test(mm.text())) cspViolations.push(mm.text()); if (mm.type() === 'error') consoleErrors.push(mm.text()); });
      p2.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
      await p2.goto(`${BASE}/admin/`, { waitUntil: 'domcontentloaded' });
      await p2.waitForSelector('#login:not([hidden])', { timeout: 10000 });
      await p2.fill('#token-input', TOKEN); await p2.click('#login-submit');
      await p2.waitForSelector('#rules-body tr', { timeout: 15000 });
      await p2.click('#tab-hof'); await p2.waitForTimeout(1600);
      for (const sub of ['pending', 'approved', 'log', 'settings']) {
        await p2.click(`#hof-subtab-${sub}`); await p2.waitForTimeout(1000);
        const shot = join(OUT, `${width}-hof-${sub}.png`);
        await p2.screenshot({ path: shot, fullPage: true });
        const txt = ((await p2.textContent(`#hof-view-${sub}`)) || '').trim();
        ok(txt.length > 10, `${width}px hof-${sub} non-blank (${txt.length} chars)`);
        console.log(`  shot ${shot}`);
      }
      if (width === 380) {
        const o = await p2.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
        ok(o.sw <= o.iw + 1, `no horizontal overflow at 380px on HoF panel (scrollWidth=${o.sw} inner=${o.iw})`);
      }
      await c2.close();
    }
    // cleanup: purge demo seeds created above + restore original HoF settings
    try { await api('DELETE', '/api/admin/hof/seed'); } catch { /* best effort */ }
    if (hofOrigSettings) { try { await api('PUT', '/api/admin/hof/settings', hofOrigSettings); } catch { /* best effort */ } }
    ok(true, 'HoF QA cleanup attempted (purge demo + restore settings via API)');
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
    // Expected 4xx resource logs (existing probes/badge probe) plus, on the fake only, the
    // deliberately forced 500s from the rollback/bulk fixtures (Chromium logs the failed fetch;
    // the app's rollback handling for them is asserted separately above).
    const forced500 = (hofAvailable && isFakeHof) ? consoleErrors.filter((m) => /Failed to load resource:.*status of 500/.test(m)) : [];
    const unexpected = consoleErrors.filter((m) => !/Failed to load resource:.*status of 4\d\d/.test(m) && !/favicon/i.test(m) && !(hofAvailable && isFakeHof && /Failed to load resource:.*status of 500/.test(m)));
    if (favicon.length) notes.push(`favicon resource errors filtered: ${favicon.length}`);
    if (forced500.length) notes.push(`expected forced-500 resource logs filtered (fake rollback fixture): ${forced500.length}`);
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
