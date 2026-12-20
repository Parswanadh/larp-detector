// qa/admin/real-server.mjs — Playwright suite driving the REAL admin server.
// Usage: ADMIN_BASE_URL=http://127.0.0.1:8787 ADMIN_TOKEN_FILE=/path/token node qa/admin/real-server.mjs
//        (also accepts --base=URL --token-file=PATH). Token value is never printed.
// Creates only QA-prefixed data, cleans it up, restores threshold + toggled built-ins.
import { chromium } from '/home/parshu/tools/pw/node_modules/playwright/index.mjs';
import { readFileSync, writeFileSync } from 'node:fs';

const arg = (k) => (process.argv.find((a) => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=');
const BASE = (arg('base') || process.env.ADMIN_BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const TOKEN_FILE = arg('token-file') || process.env.ADMIN_TOKEN_FILE || '/home/parshu/projects/larp/secrets/admin_token';
const TOKEN = readFileSync(TOKEN_FILE, 'utf8').trim();
const TS = Date.now();
const SHOT = (n) => `/tmp/opencode/adminqa-${n}.png`;

let pass = 0, fail = 0; const failures = []; const notes = [];
function ok(cond, label) { if (cond) { pass++; console.log(`  PASS ${label}`); } else { fail++; failures.push(label); console.log(`  FAIL ${label}`); } }
async function section(name, fn) { console.log(`\n== ${name}`); try { await fn(); } catch (e) { fail++; failures.push(`${name}: ${e.message}`); console.log(`  FAIL(section) ${name}: ${e.message}`); } }
const slugify = (s) => String(s).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '');

async function api(method, path, body, token = TOKEN) {
  const res = await fetch(`${BASE}${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let data = null; try { data = JSON.parse(text); } catch {}
  return { status: res.status, data };
}

// ---- snapshot originals (restore targets) ----
const origSettings = (await api('GET', '/api/settings')).data;
const origRulesRes = await api('GET', '/api/rules');
const origRules = origRulesRes.data.rules;
const origById = Object.fromEntries(origRules.map((r) => [r.id, r]));
const origScenarios = (await api('GET', '/api/scenarios')).data;
const origReports = (await api('GET', '/api/reports?limit=10')).data;
const BUILTIN = origRules.find((r) => r.builtin && r.enabled) || origRules[0];
console.log(`base=${BASE} rules=${origRules.length} scenarios=${origScenarios.length} reports=${origReports.length} threshold=${origSettings.access_threshold}`);

const createdRuleIds = new Set(); const createdScenarioIds = new Set();
const consoleErrors = []; const resp4xx = [];
async function cleanup() {
  console.log('\n== cleanup/restore');
  try { await api('PUT', '/api/settings', { access_threshold: origSettings.access_threshold }); console.log('  threshold restored'); } catch (e) { console.log('  cleanup threshold:', e.message); }
  // restore builtin rule(s) to original editable fields
  for (const r of origRules.filter((x) => x.builtin)) {
    const cur = (await api('GET', '/api/rules')).data.rules.find((x) => x.id === r.id);
    if (cur && (cur.weight !== r.weight || cur.enabled !== r.enabled || cur.name !== r.name || cur.description !== r.description || cur.prompt !== r.prompt)) {
      await api('PUT', `/api/rules/${r.id}`, { name: r.name, description: r.description, category: r.category, signal: r.signal, weight: r.weight, enabled: r.enabled, prompt: r.prompt });
      console.log(`  restored builtin ${r.id}`);
    }
  }
  for (const id of createdRuleIds) { const r = await api('DELETE', `/api/rules/${encodeURIComponent(id)}`); console.log(`  delete rule ${id}: ${r.status}`); }
  // safety sweep: any QA rule still present
  const all = (await api('GET', '/api/rules')).data.rules;
  for (const r of all) if (!r.builtin && /QA Probe|QA XSS|<img/i.test(r.name)) { await api('DELETE', `/api/rules/${encodeURIComponent(r.id)}`); console.log(`  swept rule ${r.id}`); }
  for (const id of createdScenarioIds) { const r = await api('PUT', `/api/scenarios/${encodeURIComponent(id)}`, { enabled: false }); console.log(`  disable scenario ${id}: ${r.status}`); }
  const scAll = (await api('GET', '/api/scenarios')).data;
  for (const s of scAll) if (/QA Probe|QA XSS|<img/i.test(s.name) && s.enabled) { await api('PUT', `/api/scenarios/${encodeURIComponent(s.id)}`, { enabled: false }); console.log(`  swept-disable scenario ${s.id}`); }
}

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push(`pageerror: ${e.message}`));
page.on('response', (r) => { if (r.status() >= 400) resp4xx.push(`${r.request().method()} ${r.url().replace(BASE, '')} -> ${r.status()}`); });

async function login(token, expectFail = false) {
  await page.goto(`${BASE}/admin/`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login:not([hidden])', { timeout: 10000 });
  await page.fill('#token-input', token);
  await page.click('#login-submit');
  if (expectFail) { await page.waitForSelector('#login-error:not([hidden])', { timeout: 10000 }); }
  else { await page.waitForSelector('#dashboard:not([hidden])', { timeout: 15000 }); await page.waitForSelector('#rules-body tr', { timeout: 15000 }); }
}
const rowByRuleName = (name) => page.locator('#rules-body tr', { hasText: name }).first();

try {
  await section('login failure then success', async () => {
    await login('wrong-token-qa', true);
    ok((await page.textContent('#login-error')).includes('not accepted'), 'wrong token shows login error');
    ok(await page.locator('#dashboard').isHidden(), 'dashboard hidden after wrong token');
    await login(TOKEN);
    ok(true, 'correct token enters dashboard');
    const n = await page.locator('#rules-body tr').count();
    ok(n === 11, `rules tab shows 11 built-in rules (got ${n})`);
    ok((await page.textContent('#s-count')).includes('of 11'), 'summary count mentions 11');
  });

  await section('rules: toggle + weight inline + invalid weight', async () => {
    const row = page.locator(`#rules-body tr[data-id="${BUILTIN.id}"]`);
    const sw = row.locator('input.switch');
    await sw.click(); // toggle off (optimistic)
    await page.waitForFunction((id) => fetch('/api/rules', { headers: {} }).catch(() => null) && true, BUILTIN.id).catch(() => {});
    await page.waitForTimeout(800);
    let cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === BUILTIN.id);
    ok(cur.enabled === false, `toggle off persisted (enabled=${cur.enabled})`);
    await sw.click();
    await page.waitForTimeout(800);
    cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === BUILTIN.id);
    ok(cur.enabled === true, `toggle back on persisted (enabled=${cur.enabled})`);
    // weight inline
    const w = row.locator('input.weight-input');
    const newW = BUILTIN.weight >= 100 ? BUILTIN.weight - 1 : BUILTIN.weight + 2;
    await w.fill(String(newW)); await w.press('Tab'); await page.waitForTimeout(900);
    cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === BUILTIN.id);
    ok(cur.weight === newW, `weight inline change persisted (${cur.weight}==${newW})`);
    // invalid weight reverts + toast
    await w.fill('0'); await w.press('Tab'); await page.waitForTimeout(500);
    ok((await w.inputValue()) === String(newW), `invalid weight 0 reverted in input (got ${await w.inputValue()})`);
    cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === BUILTIN.id);
    ok(cur.weight === newW, 'invalid weight did not reach server');
    // restore original weight via UI
    await w.fill(String(BUILTIN.weight)); await w.press('Tab'); await page.waitForTimeout(900);
    cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === BUILTIN.id);
    ok(cur.weight === BUILTIN.weight, 'weight restored via UI');
  });

  await section('rules: add custom (client validation, create, edit, delete)', async () => {
    const name = `QA Probe Rule ${TS}`;
    await page.click('#add-rule');
    await page.waitForSelector('#rule-dialog[open]');
    await page.fill('#f-name', 'A'); await page.fill('#f-prompt', 'short');
    await page.click('#rule-save');
    await page.waitForSelector('#e-name:not([hidden])', { timeout: 5000 }).catch(() => {});
    ok(await page.locator('#e-name').isVisible(), 'client name error inline');
    ok(await page.locator('#e-prompt').isVisible(), 'client prompt error inline');
    await page.fill('#f-name', name);
    await page.fill('#f-description', 'QA probe description');
    await page.selectOption('#f-category', 'delivery'); await page.selectOption('#f-signal', 'audio');
    await page.fill('#f-weight', '7');
    await page.fill('#f-prompt', 'QA probe prompt describing scoring behaviour in detail for the scorer.');
    await page.click('#rule-save');
    await page.waitForSelector(`#rules-body tr[data-id="${slugify(name)}"]`, { timeout: 10000 });
    createdRuleIds.add(slugify(name));
    ok(true, 'custom rule row appears after UI create');
    let cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === slugify(name));
    ok(!!cur && cur.weight === 7 && cur.category === 'delivery', 'custom rule persisted via API');
    // edit via dialog
    const row = page.locator(`#rules-body tr[data-id="${slugify(name)}"]`);
    await row.getByRole('button', { name: 'Edit' }).click();
    await page.fill('#f-description', 'QA probe edited description'); await page.fill('#f-weight', '8');
    await page.click('#rule-save'); await page.waitForTimeout(1000);
    cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === slugify(name));
    ok(cur && cur.description === 'QA probe edited description' && cur.weight === 8, 'custom rule edit persisted');
    // delete via UI with confirm-ok
    await page.locator(`#rules-body tr[data-id="${slugify(name)}"]`).getByRole('button', { name: 'Delete' }).click();
    await page.waitForSelector('#confirm-dialog[open]');
    await page.click('#confirm-ok'); await page.waitForTimeout(1000);
    cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === slugify(name));
    ok(!cur, 'custom rule deleted via UI confirm');
    createdRuleIds.delete(slugify(name));
  });

  await section('rules: reset a built-in', async () => {
    // dirty the builtin weight via API, then reset via UI row button
    await api('PUT', `/api/rules/${BUILTIN.id}`, { weight: BUILTIN.weight >= 100 ? 1 : BUILTIN.weight + 3 });
    await page.click('#refresh'); await page.waitForTimeout(900);
    const row = page.locator(`#rules-body tr[data-id="${BUILTIN.id}"]`);
    await row.getByRole('button', { name: 'Reset' }).click();
    await page.waitForSelector('#confirm-dialog[open]');
    await page.click('#confirm-ok'); await page.waitForTimeout(1200);
    const cur = (await api('GET', '/api/rules')).data.rules.find((r) => r.id === BUILTIN.id);
    ok(cur.weight === BUILTIN.weight && cur.name === BUILTIN.name, `reset restored builtin weight/name (${cur.weight}/${cur.name})`);
  });

  await section('rules: history', async () => {
    await page.click('#toggle-history');
    await page.waitForSelector('#history:not([hidden])');
    const items = page.locator('#history-list button.history-item');
    ok((await items.count()) >= 2, `history lists versions (got ${await items.count()})`);
    await items.first().click();
    await page.waitForSelector('#history-detail table');
    ok(((await page.textContent('#history-detail')) || '').includes('Version'), 'history detail shows version snapshot');
  });

  await section('reports tab: list (earlier waitForSelector timeout investigation)', async () => {
    await page.click('#tab-reports');
    let visibleOk = true;
    try { await page.waitForSelector('#reports-body tr', { state: 'visible', timeout: 15000 }); }
    catch (e) { visibleOk = false; notes.push(`waitForSelector visible timed out: attached count=${await page.locator('#reports-body tr').count()} panelHidden=${await page.locator('#panel-reports').evaluate((el) => el.hidden)}`); }
    ok(visibleOk, "page.waitForSelector('#reports-body tr') visible succeeds after Reports click");
    const n = await page.locator('#reports-body tr').count();
    ok(n >= 1 && n <= 10, `reports rows rendered within first-page limit 10 (got ${n}; snapshot=${origReports.length}, shared server may gain rows concurrently)`);
    const moreVisible = await page.locator('#reports-more').isVisible().catch(() => false);
    if (moreVisible) {
      await page.click('#reports-more'); await page.waitForTimeout(1000);
      ok((await page.locator('#reports-body tr').count()) > n, 'load-more appended rows');
    } else notes.push(`load-more hidden (only ${n} <= limit 10) — pagination branch not exercised against real data`);
  });

  let deletedReportId = null;
  await section('reports: detail incl rule scores, claims, transcripts', async () => {
    await page.click('#tab-reports');
    await page.waitForSelector('#reports-body tr', { timeout: 10000 });
    await page.locator('#reports-body tr .linkbtn').first().click();
    await page.waitForSelector('#report-detail:not([hidden])');
    await page.waitForSelector('#report-detail table', { timeout: 10000 });
    const detailText = await page.textContent('#report-detail');
    ok(detailText.includes('Rule scores'), 'detail has Rule scores section');
    ok(detailText.includes('Claim checks'), 'detail has Claim checks section');
    ok(detailText.includes('Transcripts'), 'detail has Transcripts section');
    const tables = await page.locator('#report-detail table').count();
    ok(tables >= 2, `detail tables rendered (${tables})`);
    const pres = page.locator('#report-detail pre.transcript');
    ok((await pres.count()) >= 2, 'both transcripts rendered as <pre>');
    const topicTx = await pres.nth(0).textContent().catch(() => '');
    const larpTx = await pres.nth(1).textContent().catch(() => '');
    ok((topicTx || '').trim().length > 5 && (larpTx || '').trim().length > 5, `transcripts non-empty (topic ${topicTx?.length}, larp ${larpTx?.length})`);
    const firstId = origReports[0].session_id;
    const apiDetail = (await api('GET', `/api/reports/${firstId}`)).data;
    if (apiDetail?.rule_scores?.[0]) ok(detailText.includes(apiDetail.rule_scores[0].reasoning?.slice(0, 40) || '\0nope'), 'detail shows real rule reasoning from API report');
    await page.screenshot({ path: SHOT('reports-detail'), fullPage: true });
    ok(true, `screenshot ${SHOT('reports-detail')}`);
    // back to list
    await page.locator('#report-detail button', { hasText: 'Back to reports' }).click();
    await page.waitForSelector('#reports-list-view:not([hidden])');
    ok(true, 'back to list works');
  });

  await section('reports: delete with confirm (cancel, then confirm)', async () => {
    // Snapshot full report first so the deleted row is recoverable from /tmp (outside repo).
    const victim = origReports[0];
    const full = await api('GET', `/api/reports/${victim.session_id}`);
    writeFileSync(`/tmp/opencode/adminqa-report-backup-${victim.session_id}.json`, JSON.stringify(full.data, null, 2));
    notes.push(`pre-delete backup of ${victim.session_id} at /tmp/opencode/adminqa-report-backup-${victim.session_id}.json`);
    await page.locator('#reports-body tr .linkbtn').first().click();
    await page.waitForSelector('#report-detail:not([hidden])');
    await page.locator('#report-detail button', { hasText: 'Delete report' }).click();
    await page.waitForSelector('#confirm-dialog[open]');
    await page.click('#confirm-cancel'); await page.waitForTimeout(400);
    ok(await page.locator('#report-detail').isVisible(), 'confirm Cancel keeps detail open, nothing deleted');
    const still = await api('GET', `/api/reports/${victim.session_id}`);
    ok(still.status === 200, 'report still exists after Cancel');
    if (process.env.ADMIN_QA_SKIP_REPORT_DELETE === '1') {
      notes.push('ADMIN_QA_SKIP_REPORT_DELETE=1: confirm-delete step skipped on re-run (already verified in the first run); Cancel path verified');
      await page.locator('#report-detail button', { hasText: 'Back to reports' }).click().catch(() => {});
      return;
    }
    await page.locator('#report-detail button', { hasText: 'Delete report' }).click();
    await page.waitForSelector('#confirm-dialog[open]');
    await page.click('#confirm-ok');
    await page.waitForSelector('#reports-list-view:not([hidden])', { timeout: 10000 });
    await page.waitForTimeout(600);
    const gone = await api('GET', `/api/reports/${victim.session_id}`);
    ok(gone.status === 404, `report deleted via UI (API now ${gone.status})`);
    deletedReportId = victim.session_id;
    const ids = await page.locator('#reports-body tr').evaluateAll((els) => els.map((e) => e.dataset.id));
    ok(!ids.includes(victim.session_id), 'deleted row removed from list');
  });

  await section('scenarios: list, edit dialog client+server validation inline', async () => {
    await page.click('#tab-scenarios');
    await page.waitForSelector('#scenarios-body tr', { timeout: 10000 });
    await page.waitForTimeout(500);
    const n0 = await page.locator('#scenarios-body tr').count();
    ok(n0 >= 6, `scenarios list shows >=6 (got ${n0})`);
    const target = origScenarios[0];
    const row = page.locator(`#scenarios-body tr[data-id="${target.id}"]`);
    await row.getByRole('button', { name: 'Edit' }).click();
    await page.waitForSelector('#scenario-dialog[open]');
    await page.screenshot({ path: SHOT('scenarios-dialog'), fullPage: true });
    ok(true, `screenshot ${SHOT('scenarios-dialog')}`);
    ok((await page.inputValue('#sc-name')) === target.name, 'edit dialog populated with real name');
    // client validation: empty mission
    await page.fill('#sc-mission', '');
    await page.click('#scenario-save'); await page.waitForTimeout(400);
    ok(await page.locator('#e-sc-mission').isVisible(), 'client mission error inline (#e-sc-mission)');
    await page.fill('#sc-mission', target.mission);
    // client validation: start_larp without {topic}
    await page.fill('#sc-start_larp', 'No placeholder here.');
    await page.click('#scenario-save'); await page.waitForTimeout(400);
    ok(await page.locator('#e-sc-start_larp').isVisible(), 'client start_larp {topic} error inline');
    await page.fill('#sc-start_larp', target.script.start_larp);
    // server validation: character_card with only a name (client allows, server 400s)
    await page.fill('#cc-name', 'QA Card Only');
    await page.click('#scenario-save'); await page.waitForTimeout(900);
    const serverErrVisible = await page.locator('#e-cc-invitation').isVisible().catch(() => false);
    ok(serverErrVisible, 'character_card.invitation error shown inline (#e-cc-invitation) [client now mirrors server; previously server 400 mapped here]');
    if (!serverErrVisible) notes.push(`scenario server-validation probe: e-cc-invitation=${await page.textContent('#e-cc-invitation').catch(() => '?')} formError=${await page.textContent('#scenario-form-error').catch(() => '?')}`);
    ok(await page.locator('#scenario-dialog[open]').count() === 1, 'dialog stays open after validation errors');
    await page.click('#scenario-cancel');
    const after = (await api('GET', `/api/scenarios/${target.id}`)).data;
    ok(after.mission === target.mission && after.name === target.name, 'cancelled scenario unchanged on server');
  });

  await section('scenarios: create new via UI then disable it', async () => {
    const name = `QA Probe Scenario ${TS}`;
    await page.click('#add-scenario');
    await page.waitForSelector('#scenario-dialog[open]');
    await page.fill('#sc-name', name);
    await page.fill('#sc-mission', 'QA probe mission: talk like an expert about anything.');
    await page.fill('#sc-intro', 'Halt. QA probe intro line here.');
    await page.fill('#sc-ask_topic', "What's your topic?");
    await page.fill('#sc-thinking', 'Hmm, thinking…');
    await page.fill('#sc-judging_lines', 'First judging line.\nSecond judging line.');
    // templates + start_larp prefilled by dialog defaults; ensure start_larp has {topic}
    if (!(await page.inputValue('#sc-start_larp')).includes('{topic}')) await page.fill('#sc-start_larp', 'Alright, start LARPing about {topic}. Convince me.');
    await page.click('#scenario-save');
    await page.waitForSelector(`#scenarios-body tr[data-id="${slugify(name)}"]`, { timeout: 10000 });
    createdScenarioIds.add(slugify(name));
    ok(true, 'new scenario row appears after UI create');
    let cur = (await api('GET', `/api/scenarios/${slugify(name)}`)).data;
    ok(cur && cur.name === name && cur.enabled === true, 'created scenario persisted enabled');
    // disable via row toggle (tests partial PUT {enabled} against real server)
    const row = page.locator(`#scenarios-body tr[data-id="${slugify(name)}"]`);
    await row.locator('input.switch').click(); await page.waitForTimeout(900);
    cur = (await api('GET', `/api/scenarios/${slugify(name)}`)).data;
    ok(cur.enabled === false, `scenario disabled via UI toggle (enabled=${cur.enabled})`);
  });

  await section('settings: invalid then valid, restore original', async () => {
    await page.click('#tab-settings');
    await page.waitForFunction(() => document.getElementById('set-number').value !== '', null, { timeout: 10000 });
    ok((await page.inputValue('#set-number')) === String(origSettings.access_threshold), `settings loaded original threshold ${origSettings.access_threshold}`);
    await page.fill('#set-number', '0'); await page.click('#settings-save'); await page.waitForTimeout(400);
    ok(await page.locator('#e-access_threshold').isVisible(), 'invalid threshold 0 error inline');
    let cur = (await api('GET', '/api/settings')).data;
    ok(cur.access_threshold === origSettings.access_threshold, 'invalid threshold not saved');
    const alt = origSettings.access_threshold >= 99 ? 98 : origSettings.access_threshold + 1;
    await page.fill('#set-number', String(alt)); await page.click('#settings-save'); await page.waitForTimeout(800);
    cur = (await api('GET', '/api/settings')).data;
    ok(cur.access_threshold === alt, `valid threshold saved (${cur.access_threshold}==${alt})`);
    await page.fill('#set-number', String(origSettings.access_threshold)); await page.click('#settings-save'); await page.waitForTimeout(800);
    cur = (await api('GET', '/api/settings')).data;
    ok(cur.access_threshold === origSettings.access_threshold, 'threshold restored to original via UI');
  });

  await section('XSS probe: API-created <img onerror> names render as text', async () => {
    const xssName = `<img src=x onerror="window.__xss=1"> QA${TS}`; // TS suffix: scenarios cannot be deleted (no endpoint), avoid slug 409 on re-runs
    const ruleRes = await api('POST', '/api/rules', { name: xssName, description: 'xss probe', category: 'content', signal: 'transcript', weight: 5, enabled: true, prompt: 'QA XSS probe prompt with enough characters to pass.' });
    ok(ruleRes.status === 201, `XSS rule created via API (${ruleRes.status})`);
    if (ruleRes.data?.id) createdRuleIds.add(ruleRes.data.id);
    const baseSc = origScenarios[0];
    const scBody = { name: xssName, mission: 'QA XSS probe mission.', enabled: true, character_card: null, script: baseSc.script, templates: baseSc.templates };
    const scRes = await api('POST', '/api/scenarios', scBody);
    ok(scRes.status === 201, `XSS scenario created via API (${scRes.status})`);
    if (scRes.data?.id) createdScenarioIds.add(scRes.data.id);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#rules-body tr', { timeout: 15000 });
    const xssState = await page.evaluate(() => window.__xss);
    ok(xssState === undefined, 'window.__xss not set (rule name rendered as text)');
    ok((await page.locator('img[src="x"]').count()) === 0, 'no <img src=x> element injected from rule name');
    ok(((await page.textContent('#rules-body')) || '').includes('<img src=x'), 'rule XSS name visible as literal text');
    await page.click('#tab-scenarios');
    await page.waitForSelector('#scenarios-body tr', { timeout: 10000 }); await page.waitForTimeout(600);
    ok((await page.locator('img[src="x"]').count()) === 0, 'no <img src=x> element injected from scenario name');
    ok(((await page.textContent('#scenarios-body')) || '').includes('<img src=x'), 'scenario XSS name visible as literal text');
  });

  await section('keyboard tab navigation', async () => {
    await page.focus('#tab-rules');
    await page.keyboard.press('ArrowRight');
    ok((await page.getAttribute('#tab-reports', 'aria-selected')) === 'true' && (await page.evaluate(() => document.activeElement.id)) === 'tab-reports', 'ArrowRight -> Reports selected+focused');
    await page.keyboard.press('ArrowRight');
    ok((await page.getAttribute('#tab-scenarios', 'aria-selected')) === 'true', 'ArrowRight -> Scenarios');
    await page.keyboard.press('ArrowLeft');
    ok((await page.getAttribute('#tab-reports', 'aria-selected')) === 'true', 'ArrowLeft -> Reports');
    await page.keyboard.press('End');
    ok((await page.getAttribute('#tab-settings', 'aria-selected')) === 'true', 'End -> Settings');
    await page.keyboard.press('Home');
    ok((await page.getAttribute('#tab-rules', 'aria-selected')) === 'true', 'Home -> Rules');
  });

  await section('mobile 380px: no horizontal overflow', async () => {
    const mctx = await browser.newContext({ viewport: { width: 380, height: 812 } });
    const mp = await mctx.newPage();
    mp.on('pageerror', (e) => consoleErrors.push(`mobile pageerror: ${e.message}`));
    await mp.goto(`${BASE}/admin/`, { waitUntil: 'domcontentloaded' });
    await mp.waitForSelector('#login:not([hidden])', { timeout: 10000 });
    await mp.fill('#token-input', TOKEN); await mp.click('#login-submit');
    await mp.waitForSelector('#rules-body tr', { timeout: 15000 });
    const overflow = async (p, tab) => {
      if (tab) await p.click(tab);
      await p.waitForTimeout(700);
      return p.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth, bw: document.body.scrollWidth }));
    };
    let o = await overflow(mp, null);
    ok(o.sw <= o.iw + 1, `mobile rules no h-overflow (scrollWidth=${o.sw} inner=${o.iw})`);
    o = await overflow(mp, '#tab-reports');
    ok(o.sw <= o.iw + 1, `mobile reports no h-overflow (scrollWidth=${o.sw} inner=${o.iw})`);
    o = await overflow(mp, '#tab-scenarios');
    ok(o.sw <= o.iw + 1, `mobile scenarios no h-overflow (scrollWidth=${o.sw} inner=${o.iw})`);
    await mp.screenshot({ path: SHOT('mobile-380'), fullPage: true });
    ok(true, `screenshot ${SHOT('mobile-380')}`);
    await mctx.close();
  });

  await section('console errors (apart from expected 4xx responses)', async () => {
    // Chromium logs "Failed to load resource ... 4xx" for expected probes (bad-token 401, validation 400);
    // the task exempts expected 4xx. Fail only on other console/page errors.
    const unexpected = consoleErrors.filter((m) => !/Failed to load resource:.*status of 4\d\d/.test(m));
    ok(unexpected.length === 0, `no console/page errors apart from expected 4xx resource logs (unexpected=${unexpected.length}: ${unexpected.slice(0, 3).join(' | ')}; filtered4xx=${consoleErrors.length - unexpected.length})`);
    console.log(`  4xx responses seen (expected probes): ${[...new Set(resp4xx)].join('; ') || 'none'}`);
  });
} finally {
  await cleanup().catch((e) => console.log('cleanup error:', e.message));
  await browser.close().catch(() => {});
}

// final API verification of restoration
const finSettings = (await api('GET', '/api/settings')).data;
const finRules = (await api('GET', '/api/rules')).data.rules;
const qaLeft = finRules.filter((r) => !r.builtin && /QA Probe|QA XSS|<img/i.test(r.name));
const builtinDrift = finRules.filter((r) => r.builtin && origById[r.id] && (r.weight !== origById[r.id].weight || r.enabled !== origById[r.id].enabled || r.name !== origById[r.id].name));
console.log(`\nFINAL threshold=${finSettings.access_threshold} (orig ${origSettings.access_threshold}) qaCustomRulesLeft=${qaLeft.length} builtinDrift=${builtinDrift.map((r) => r.id).join(',') || 'none'}`);
for (const n of notes) console.log(`NOTE ${n}`);
console.log(`\nRESULT pass=${pass} fail=${fail}`);
if (failures.length) console.log('FAILURES:\n' + failures.map((f) => ` - ${f}`).join('\n'));
process.exit(fail ? 1 : 0);
