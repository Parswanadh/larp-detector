// Admin dashboard. All server-provided text is rendered with textContent / DOM APIs only (never innerHTML).
import { api, ApiError, tokenStore } from './api.js';
import {
  LIMITS, TEMPLATE_BANDS, computeShares, countTemplates, detailsToMap, diffRule, filterReports, formatMs, formatPercent01, formatScore,
  formatShare, LATENCY_STATUS_LABEL, latencyStatus, budgetForStep, linesToText, maskId, parseLines, requiredFromThreshold,
  scoreFromBluff, slugify, sortLatencySteps, validateField, validateRule, validateScenario, validateThreshold,
  HOF_DEFAULT_SETTINGS, HOF_LIMITS, composeHofReason, formatAge, hofCounters, hofEntryName, hofPhotoUrl, hofReason,
  hofScenarioName, isCleanTextEntry, normalizeHofList, parseBlocklistText, recommendedMinScore, validateHofSettings,
} from './lib.js';

const $ = (id) => document.getElementById(id);

/** Tiny DOM builder. Children may be nodes or strings (strings become text nodes). */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'value') el.value = v;
    else if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const state = {
  rules: [],
  version: null,
  inflight: 0,
  historyOpen: false,
  historySelected: null,
};

/* ---------- notifications ---------- */
function toast(message, kind = 'info', ms = kind === 'error' ? 9000 : 4000) {
  const node = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    h('span', { text: message }),
    h('button', { type: 'button', class: 'toast-x', 'aria-label': 'Dismiss', text: '×', on: { click: () => node.remove() } }));
  $('toasts').append(node);
  setTimeout(() => node.remove(), ms);
}

function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

/* ---------- auth / boot ---------- */
function showLogin(errorMessage) {
  $('boot-status').hidden = true;
  $('dashboard').hidden = true;
  $('signout').hidden = true;
  $('login').hidden = false;
  const err = $('login-error');
  err.hidden = !errorMessage;
  err.textContent = errorMessage || '';
  $('token-input').value = '';
  $('token-input').focus();
}

function signOut(message) {
  stopLatencyTimer();
  stopHofTimer();
  tokenStore.clear();
  state.rules = [];
  state.version = null;
  state.historyOpen = false;
  for (const d of document.querySelectorAll('dialog[open]')) d.close();
  showLogin(message);
}

/** Central error reporting; 401 always drops back to the token form. */
function reportError(prefix, e) {
  if (e instanceof ApiError && e.status === 401) {
    signOut('The server rejected the admin token. Please enter it again.');
    return;
  }
  toast(`${prefix}: ${e.message || e}`, 'error');
}

async function boot() {
  if (!tokenStore.get()) { showLogin(); return; }
  $('boot-status').hidden = false;
  $('boot-status').textContent = 'Loading…';
  try {
    await loadRules();
    enterDashboard();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) {
      tokenStore.clear();
      showLogin('The saved token was rejected. Please enter it again.');
    } else {
      $('boot-status').textContent = '';
      $('boot-status').append(
        `${e.message} `,
        h('button', { type: 'button', class: 'btn', text: 'Retry', on: { click: boot } }),
      );
    }
  }
}

function enterDashboard() {
  $('login').hidden = true;
  $('boot-status').hidden = true;
  $('dashboard').hidden = false;
  $('signout').hidden = false;
  render();
  probeHofBadge().catch(() => {});
}

$('login-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const token = $('token-input').value.trim();
  const err = $('login-error');
  if (!token) {
    err.hidden = false;
    err.textContent = 'Enter the admin token.';
    $('token-input').focus();
    return;
  }
  $('login-submit').disabled = true;
  try {
    const data = await api('GET', '/api/rules', undefined, token);
    tokenStore.set(token);
    applyRulesResponse(data);
    enterDashboard();
    $('main').focus();
  } catch (e) {
    tokenStore.clear();
    err.hidden = false;
    err.textContent = e.status === 401 ? 'That token was not accepted.' : e.message;
    $('token-input').value = '';
    $('token-input').focus();
  } finally {
    $('login-submit').disabled = false;
  }
});
$('signout').addEventListener('click', () => signOut());

/* ---------- data ---------- */
function applyRulesResponse(data) {
  state.rules = Array.isArray(data.rules) ? data.rules : [];
  state.version = data.version;
}

async function loadRules() {
  applyRulesResponse(await api('GET', '/api/rules'));
}

async function refresh() {
  try {
    const data = await api('GET', '/api/rules');
    // A newer optimistic change is pending: don't overwrite it with a stale response.
    if (state.inflight > 0) return;
    applyRulesResponse(data);
    render();
    if (state.historyOpen) await loadHistory(true);
  } catch (e) { reportError('Could not refresh', e); }
}

/** Serialise all mutations so optimistic updates and rollbacks stay ordered. */
let queue = Promise.resolve();
function enqueue(fn) {
  state.inflight += 1;
  const run = queue.then(fn);
  queue = run.catch(() => {}).then(() => {
    state.inflight -= 1;
    if (state.inflight === 0 && !$('dashboard').hidden) return refresh();
    return undefined;
  });
  return run;
}

/* ---------- rendering ---------- */
function render() {
  const focusKey = document.activeElement?.dataset?.focus;
  const { totalWeight, enabledCount, shares } = computeShares(state.rules);
  $('s-version').textContent = state.version == null ? '–' : `v${state.version}`;
  $('s-count').textContent = `${enabledCount} of ${state.rules.length}`;
  $('s-weight').textContent = String(totalWeight);
  $('no-enabled').hidden = enabledCount > 0;

  const body = $('rules-body');
  body.replaceChildren(...state.rules.map((r) => ruleRow(r, shares.get(r.id))));
  if (state.rules.length === 0) {
    body.append(h('tr', {}, h('td', { colspan: 7, class: 'empty', text: 'No rules yet.' })));
  }
  if (focusKey) {
    for (const el of body.querySelectorAll('[data-focus]')) {
      if (el.dataset.focus === focusKey) { el.focus(); break; }
    }
  }
}

function cell(label, ...children) {
  return h('td', { 'data-label': label }, ...children);
}

function ruleRow(rule, share) {
  const toggle = h('input', {
    type: 'checkbox', role: 'switch', class: 'switch',
    'aria-label': `Enabled: ${rule.name}`, dataset: { focus: `${rule.id}:enabled` },
    on: { change: (ev) => patchRule(rule.id, { enabled: ev.target.checked }) },
  });
  toggle.checked = rule.enabled;

  const weight = h('input', {
    type: 'number', class: 'weight-input', min: LIMITS.weight.min, max: LIMITS.weight.max, step: 1,
    inputmode: 'numeric', 'aria-label': `Weight: ${rule.name}`, dataset: { focus: `${rule.id}:weight` },
    on: {
      change: (ev) => {
        const raw = ev.target.value.trim();
        const n = raw === '' ? NaN : Number(raw);
        const msg = validateField('weight', n);
        if (msg) {
          ev.target.value = String(rule.weight);
          toast(`Weight for “${rule.name}” ${msg}.`, 'error');
          return;
        }
        if (n !== rule.weight) patchRule(rule.id, { weight: n });
      },
    },
  });
  weight.value = String(rule.weight);

  const bar = h('div', { class: `share${share == null ? ' off' : ''}` });
  if (share == null) {
    bar.append(h('span', { class: 'share-off', text: 'off' }));
  } else {
    const fill = h('span', { class: 'share-fill' });
    fill.style.setProperty('--w', `${share}%`);
    bar.append(
      h('span', { class: 'share-track', role: 'img', 'aria-label': `${formatShare(share)} of total weight` }, fill),
      h('span', { class: 'share-num', text: formatShare(share) }),
    );
  }

  const actions = h('div', { class: 'actions' },
    h('button', {
      type: 'button', class: 'btn small', text: 'Edit', 'aria-label': `Edit ${rule.name}`,
      on: { click: () => openRuleDialog(rule) },
    }));
  if (rule.builtin) {
    actions.append(h('button', {
      type: 'button', class: 'btn small', text: 'Reset', 'aria-label': `Reset ${rule.name} to default`,
      on: { click: () => resetRule(rule) },
    }));
  } else {
    actions.append(h('button', {
      type: 'button', class: 'btn small danger', text: 'Delete', 'aria-label': `Delete ${rule.name}`,
      on: { click: () => deleteRule(rule) },
    }));
  }

  return h('tr', { class: rule.enabled ? '' : 'disabled-row', dataset: { id: rule.id } },
    cell('Enabled', toggle),
    cell('Rule',
      h('div', { class: 'rule-name' },
        h('span', { class: 'name', text: rule.name }),
        h('span', { class: `badge ${rule.builtin ? 'builtin' : 'custom'}`, text: rule.builtin ? 'built-in' : 'custom' })),
      rule.description ? h('div', { class: 'rule-desc muted', text: rule.description }) : null),
    cell('Category', rule.category),
    cell('Signal', rule.signal),
    cell('Weight', weight),
    cell('Weight share', bar),
    cell('Actions', actions));
}

/* ---------- inline updates (optimistic) ---------- */
function patchRule(id, changes) {
  const rule = state.rules.find((r) => r.id === id);
  if (!rule) return Promise.resolve();
  const prev = {};
  for (const k of Object.keys(changes)) prev[k] = rule[k];
  Object.assign(rule, changes);
  render();
  return enqueue(async () => {
    try {
      await api('PUT', `/api/rules/${encodeURIComponent(id)}`, changes);
    } catch (e) {
      const cur = state.rules.find((r) => r.id === id);
      if (cur) for (const k of Object.keys(prev)) if (cur[k] === changes[k]) cur[k] = prev[k];
      render();
      reportError(`Could not update “${rule.name}” (change reverted)`, e);
    }
  });
}

/* ---------- confirm dialog ---------- */
function confirmDialog({ title, message, confirmLabel, danger = false }) {
  const cd = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-msg').textContent = message;
  const ok = $('confirm-ok');
  ok.textContent = confirmLabel;
  ok.classList.toggle('danger-solid', danger);
  ok.classList.toggle('primary', !danger);
  return new Promise((resolve) => {
    const onClose = () => {
      cd.removeEventListener('close', onClose);
      resolve(cd.returnValue === 'ok');
    };
    cd.addEventListener('close', onClose);
    cd.returnValue = 'cancel';
    cd.showModal();
    $('confirm-cancel').focus(); // safe default for destructive actions
  });
}

async function deleteRule(rule) {
  const yes = await confirmDialog({
    title: 'Delete rule?',
    message: `Delete the custom rule “${rule.name}”? This creates a new rubric version and cannot be undone (you can re-create it).`,
    confirmLabel: 'Delete', danger: true,
  });
  if (!yes) return;
  try {
    await enqueue(() => api('DELETE', `/api/rules/${encodeURIComponent(rule.id)}`));
    toast(`Deleted “${rule.name}”.`, 'success');
  } catch (e) { reportError(`Could not delete “${rule.name}”`, e); }
}

async function resetRule(rule, { fromDialog = false } = {}) {
  const yes = await confirmDialog({
    title: 'Reset to default?',
    message: `Restore the built-in rule “${rule.name}” to its default name, description, weight, prompt and enabled state? Your edits to it will be lost.`,
    confirmLabel: 'Reset', danger: true,
  });
  if (!yes) return false;
  try {
    await enqueue(() => api('POST', `/api/rules/${encodeURIComponent(rule.id)}/reset`));
    toast(`Reset “${rule.name}” to default.`, 'success');
    if (fromDialog) $('rule-dialog').close();
    return true;
  } catch (e) {
    reportError(`Could not reset “${rule.name}”`, e);
    return false;
  }
}

/* ---------- add / edit dialog ---------- */
const FORM_FIELDS = ['name', 'description', 'category', 'signal', 'weight', 'prompt'];
const dlg = { el: $('rule-dialog'), form: $('rule-form'), editing: null, trigger: null };

function fieldEl(name) { return $(`f-${name}`); }

function setFieldError(name, message) {
  const p = $(`e-${name}`);
  const input = fieldEl(name);
  p.hidden = !message;
  p.textContent = message || '';
  if (input) {
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
}

function setFormError(message) {
  const p = $('rule-form-error');
  p.hidden = !message;
  p.textContent = message || '';
}

function clearErrors() {
  for (const f of FORM_FIELDS) setFieldError(f, '');
  setFormError('');
}

function updateCounters() {
  const d = fieldEl('description').value.length;
  $('c-description').textContent = `${d} / ${LIMITS.description.max}`;
  const p = fieldEl('prompt').value.length;
  const ok = p >= LIMITS.prompt.min && p <= LIMITS.prompt.max;
  $('c-prompt').textContent = `${p} / ${LIMITS.prompt.max} characters (minimum ${LIMITS.prompt.min})`;
  $('c-prompt').classList.toggle('bad', !ok && p > 0);
  if (!dlg.editing) {
    const slug = slugify(fieldEl('name').value);
    $('rule-id-line').textContent = slug ? `ID will be “${slug}”.` : '';
  }
}

function openRuleDialog(rule) {
  dlg.editing = rule || null;
  dlg.trigger = document.activeElement;
  clearErrors();
  $('rule-dialog-title').textContent = rule ? 'Edit rule' : 'Add custom rule';
  $('rule-id-line').textContent = rule ? `ID: ${rule.id} · ${rule.builtin ? 'built-in' : 'custom'} (ID cannot be changed)` : '';
  fieldEl('name').value = rule ? rule.name : '';
  fieldEl('description').value = rule ? rule.description : '';
  fieldEl('category').value = rule ? rule.category : 'content';
  fieldEl('signal').value = rule ? rule.signal : 'transcript';
  fieldEl('weight').value = String(rule ? rule.weight : 10);
  $('f-weight-range').value = String(rule ? rule.weight : 10);
  $('f-enabled').checked = rule ? rule.enabled : true;
  fieldEl('prompt').value = rule ? rule.prompt : '';
  $('rule-reset').hidden = !(rule && rule.builtin);
  $('rule-save').disabled = false;
  updateCounters();
  dlg.el.showModal();
  fieldEl('name').focus();
}

function readForm() {
  const raw = fieldEl('weight').value.trim();
  return {
    name: fieldEl('name').value.trim(),
    description: fieldEl('description').value,
    category: fieldEl('category').value,
    signal: fieldEl('signal').value,
    weight: raw === '' ? NaN : Number(raw),
    enabled: $('f-enabled').checked,
    prompt: fieldEl('prompt').value,
  };
}

/** Show errors; returns true if any were shown. Focuses the first invalid control. */
function showErrors(errors) {
  let first = null;
  const general = [];
  for (const { field, message } of errors) {
    if (FORM_FIELDS.includes(field)) {
      setFieldError(field, message);
      first = first || field;
    } else {
      general.push(field ? `${field}: ${message}` : message);
    }
  }
  setFormError(general.join('; '));
  if (first) fieldEl(first).focus();
  return errors.length > 0;
}

fieldEl('name').addEventListener('input', updateCounters);
fieldEl('description').addEventListener('input', updateCounters);
fieldEl('prompt').addEventListener('input', updateCounters);
for (const f of FORM_FIELDS) {
  // Clear a field's error as soon as the user edits it; re-validate on blur.
  fieldEl(f).addEventListener('input', () => setFieldError(f, ''));
}
$('f-weight-range').addEventListener('input', (ev) => { fieldEl('weight').value = ev.target.value; setFieldError('weight', ''); });
fieldEl('weight').addEventListener('input', (ev) => {
  const n = Number(ev.target.value);
  if (Number.isInteger(n) && n >= 1 && n <= 100) $('f-weight-range').value = String(n);
});
for (const f of ['name', 'prompt', 'weight', 'description']) {
  fieldEl(f).addEventListener('blur', () => {
    if (!dlg.el.open) return;
    const v = readForm()[f];
    setFieldError(f, validateField(f, v));
  });
}

$('rule-cancel').addEventListener('click', () => dlg.el.close());
dlg.el.addEventListener('close', () => {
  const t = dlg.trigger;
  dlg.trigger = null;
  if (t && document.contains(t)) t.focus();
  else $('add-rule').focus();
});
$('rule-reset').addEventListener('click', async () => {
  if (dlg.editing) await resetRule(dlg.editing, { fromDialog: true });
});

dlg.form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  clearErrors();
  const values = readForm();
  const editing = dlg.editing;

  // Create: full object. Edit: only changed fields.
  let payload;
  if (editing) {
    payload = diffRule(editing, values);
    if (Object.keys(payload).length === 0) {
      dlg.el.close();
      toast('No changes to save.', 'info');
      return;
    }
  } else {
    payload = values;
  }
  const errors = validateRule(payload, { partial: !!editing });
  if (!editing) {
    const slug = slugify(values.name);
    if (!errors.some((e) => e.field === 'name')) {
      if (!slug) errors.push({ field: 'name', message: 'must contain letters or numbers' });
      else if (state.rules.some((r) => r.id === slug)) {
        errors.push({ field: 'name', message: `a rule with ID “${slug}” already exists` });
      }
    }
  }
  if (showErrors(errors)) return;

  $('rule-save').disabled = true;
  try {
    const saved = await enqueue(() => (editing
      ? api('PUT', `/api/rules/${encodeURIComponent(editing.id)}`, payload)
      : api('POST', '/api/rules', payload)));
    dlg.el.close();
    toast(editing ? `Saved “${saved.name}”.` : `Added “${saved.name}”.`, 'success');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { reportError('Save failed', e); return; }
    if (e instanceof ApiError && e.code === 'conflict') {
      showErrors([{ field: 'name', message: e.message || 'a rule with this ID already exists' }]);
    } else if (e instanceof ApiError && e.code === 'validation_failed') {
      const map = detailsToMap(e.details);
      const list = Object.entries(map).map(([field, message]) => ({ field, message }));
      if (list.length === 0) list.push({ field: '', message: e.message });
      showErrors(list);
    } else if (e instanceof ApiError && e.code === 'not_found') {
      setFormError('This rule no longer exists (it may have been deleted elsewhere). Close the dialog and refresh.');
    } else {
      setFormError(e.message || 'Save failed.');
    }
  } finally {
    $('rule-save').disabled = false;
  }
});

/* ---------- history ---------- */
async function loadHistory(keepSelection = false) {
  const list = $('history-list');
  try {
    const versions = await api('GET', '/api/rubric/versions');
    list.replaceChildren(...versions.map((v) => h('li', {},
      h('button', {
        type: 'button', class: 'history-item', dataset: { version: v.version },
        'aria-pressed': String(state.historySelected === v.version),
        on: { click: () => selectVersion(v.version) },
      },
      h('span', { class: 'hv', text: `v${v.version}` }),
      h('span', { class: 'hc', text: v.change }),
      h('time', { class: 'ht muted', datetime: v.created_at, text: fmtTime(v.created_at) })))));
    if (keepSelection && state.historySelected != null) await selectVersion(state.historySelected, true);
  } catch (e) { reportError('Could not load rubric history', e); }
}

async function selectVersion(v, silent = false) {
  state.historySelected = v;
  for (const b of $('history-list').querySelectorAll('button')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.version) === v));
  }
  const box = $('history-detail');
  if (!silent) box.replaceChildren(h('p', { class: 'muted', text: 'Loading…' }));
  try {
    const snap = await api('GET', `/api/rubric/versions/${encodeURIComponent(v)}`);
    const rows = snap.rules.map((r) => h('tr', {},
      h('td', { 'data-label': 'Rule', text: r.name }),
      h('td', { 'data-label': 'Weight', text: String(r.weight) }),
      h('td', { 'data-label': 'Enabled', text: r.enabled ? 'on' : 'off', class: r.enabled ? '' : 'muted' })));
    box.replaceChildren(
      h('h3', { text: `Version ${snap.version}` }),
      h('p', { class: 'muted small' }, `${snap.change} · `, h('time', { datetime: snap.created_at, text: fmtTime(snap.created_at) })),
      h('div', { class: 'table-wrap' },
        h('table', { class: 'snapshot' },
          h('caption', { class: 'sr-only', text: `Rules in version ${snap.version} (read-only)` }),
          h('thead', {}, h('tr', {},
            h('th', { scope: 'col', text: 'Rule' }),
            h('th', { scope: 'col', text: 'Weight' }),
            h('th', { scope: 'col', text: 'Enabled' }))),
          h('tbody', {}, rows))));
  } catch (e) {
    box.replaceChildren(h('p', { class: 'error-text', text: `Could not load version ${v}: ${e.message}` }));
    if (e instanceof ApiError && e.status === 401) reportError('History', e);
  }
}

$('toggle-history').addEventListener('click', async () => {
  state.historyOpen = !state.historyOpen;
  $('history').hidden = !state.historyOpen;
  $('toggle-history').setAttribute('aria-expanded', String(state.historyOpen));
  if (state.historyOpen) {
    await loadHistory();
    $('history-h').scrollIntoView({ block: 'nearest' });
  }
});

/* ---------- toolbar ---------- */
$('add-rule').addEventListener('click', () => openRuleDialog(null));
$('refresh').addEventListener('click', refresh);

/* ================= Phase 2: tabs, settings, reports, scenarios ================= */
const TAB_NAMES = ['rules', 'reports', 'scenarios', 'latency', 'hof', 'settings'];
let activeTab = 'rules';
const loaded = { reports: false, scenarios: false, settings: false, latency: false, hof: false };
function activateTab(name, focus = false) {
  activeTab = name;
  for (const n of TAB_NAMES) {
    const tab = $(`tab-${n}`); const panel = $(`panel-${n}`);
    tab.setAttribute('aria-selected', String(n === name));
    tab.tabIndex = n === name ? 0 : -1;
    panel.hidden = n !== name;
  }
  if (focus) $(`tab-${name}`).focus();
  if (name === 'settings') loadSettings().catch((e) => reportError('Could not load settings', e));
  if (name === 'reports' && !loaded.reports) loadReports(true).catch((e) => reportError('Could not load reports', e));
  if (name === 'scenarios') loadScenarios().catch((e) => reportError('Could not load scenarios', e));
  if (name === 'latency') { loadLatency(false).catch(() => {}); loadVoiceStatus().catch(() => {}); startLatencyTimer(); }
  else stopLatencyTimer();
  if (name === 'hof') { activateHofView(hofView, false); loadHofCurrent().catch(() => {}); if (hofSubview === 'settings') loadHofSettings().catch(() => {}); startHofTimer(); }
  else stopHofTimer();
}
for (const n of TAB_NAMES) $(`tab-${n}`).addEventListener('click', () => activateTab(n));
$('tablist').addEventListener('keydown', (ev) => {
  const focused = (ev.target.id || '').replace(/^tab-/, '');
  const idx = TAB_NAMES.includes(focused) ? TAB_NAMES.indexOf(focused) : TAB_NAMES.indexOf(activeTab);
  let next = null;
  if (ev.key === 'ArrowRight') next = TAB_NAMES[(idx + 1) % TAB_NAMES.length];
  else if (ev.key === 'ArrowLeft') next = TAB_NAMES[(idx - 1 + TAB_NAMES.length) % TAB_NAMES.length];
  else if (ev.key === 'Home') next = TAB_NAMES[0];
  else if (ev.key === 'End') next = TAB_NAMES[TAB_NAMES.length - 1];
  if (next) { ev.preventDefault(); activateTab(next, true); }
});

/* ---------- Settings ---------- */
function setSettingsError(msg) { const p = $('e-access_threshold'); p.hidden = !msg; p.textContent = msg || ''; $('set-number').setAttribute('aria-invalid', msg ? 'true' : 'false'); if (!msg) $('set-number').removeAttribute('aria-invalid'); }
async function loadSettings() {
  const data = await api('GET', '/api/settings');
  $('set-range').value = String(data.access_threshold); $('set-number').value = String(data.access_threshold);
  loaded.settings = true;
}
$('set-range').addEventListener('input', (ev) => { $('set-number').value = ev.target.value; setSettingsError(''); });
$('set-number').addEventListener('input', (ev) => { const n = Number(ev.target.value); if (Number.isInteger(n) && n >= 1 && n <= 99) $('set-range').value = String(n); setSettingsError(''); });
$('settings-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const raw = $('set-number').value.trim(); const v = raw === '' ? NaN : Number(raw);
  const msg = validateThreshold(v);
  if (msg) { setSettingsError(msg); $('set-number').focus(); return; }
  setSettingsError(''); $('settings-form-error').hidden = true;
  try {
    const saved = await api('PUT', '/api/settings', { access_threshold: v });
    $('set-range').value = String(saved.access_threshold); $('set-number').value = String(saved.access_threshold);
    toast(`Access threshold saved: ${saved.access_threshold}.`, 'success');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { reportError('Save failed', e); return; }
    const map = e instanceof ApiError ? detailsToMap(e.details) : {};
    if (map.access_threshold) setSettingsError(map.access_threshold);
    else { const p = $('settings-form-error'); p.hidden = false; p.textContent = e.message || 'Save failed.'; }
  }
});

/* ---------- Reports ---------- */
const REPORT_PAGE = 10;
let reportItems = [];
function bluffBar(score) {
  const pct = typeof score === 'number' ? Math.max(0, Math.min(100, score)) : 0;
  const fill = h('span', { class: 'share-fill' }); fill.style.setProperty('--w', `${pct}%`);
  return h('div', { class: 'share' }, h('span', { class: 'share-track', role: 'img', 'aria-label': `Bluff score ${formatScore(score)}` }, fill), h('span', { class: 'share-num', text: formatScore(score) }));
}
function badge(text, cls) { return h('span', { class: `badge ${cls || ''}`.trim(), text: String(text ?? '–') }); }
function scoreBar(score, required, bluff) {
  const ok = score != null && required != null ? score >= required : null;
  const pct = score == null ? 0 : Math.max(0, Math.min(100, score));
  const fill = h('span', { class: `share-fill${ok === false ? ' score-bad' : ok ? ' score-ok' : ''}` });
  fill.style.setProperty('--w', `${pct}%`);
  const label = score == null ? 'Score –' : `Score ${score}${required != null ? ` of ${required} required` : ''}`;
  void bluff; // bluff is shown as a subline under the bar by the cell renderer
  return h('div', { class: 'share' },
    h('span', { class: 'share-track', role: 'img', 'aria-label': label }, fill),
    h('span', { class: 'share-num', text: score == null ? '–' : String(score) }));
}
let reportsFilter = 'all';
let reportsExhausted = false;
/** Fill review_line/highlights/threshold for summary rows from their detail (best-effort). */
async function enrichReports(items) {
  await Promise.allSettled(items.map(async (r) => {
    try {
      const d = await api('GET', `/api/reports/${encodeURIComponent(r.session_id)}`);
      if (d && typeof d === 'object') {
        if (typeof d.review_line === 'string') r.review_line = d.review_line;
        if (Array.isArray(d.highlights)) r.highlights = d.highlights;
        if (typeof d.threshold === 'number') r.threshold = d.threshold;
      }
    } catch { /* summary row still renders without enrichment */ }
  }));
}
function renderReports() {
  const body = $('reports-body');
  const shown = filterReports(reportItems, reportsFilter);
  body.replaceChildren(...shown.map((r) => {
    const topicBtn = h('button', { type: 'button', class: 'linkbtn', text: r.topic || '(no topic)', 'aria-label': `View report ${r.topic || ''}`, on: { click: () => openReport(r.session_id) } });
    const score = scoreFromBluff(r.bluff_score);
    const required = requiredFromThreshold(r.threshold);
    const topicCell = [topicBtn];
    if (r.review_line) topicCell.push(h('span', { class: 'cell-sub clamp', title: r.review_line, text: `“${r.review_line}”` }));
    if (Array.isArray(r.highlights) && r.highlights.length) topicCell.push(h('span', { class: 'cell-sub', text: `★ ${String(r.highlights[0])}` }));
    return h('tr', { dataset: { id: r.session_id } },
      cell('Time', h('time', { datetime: r.created_at, text: fmtTime(r.created_at) })),
      cell('Topic', ...topicCell),
      cell('Scenario', r.scenario_id),
      cell('Decision', badge(r.access, r.access)),
      cell('Score / required', h('div', {}, scoreBar(score, required, r.bluff_score),
        h('span', { class: 'cell-sub', text: `${required == null ? 'required –' : `required ${required}`} · bluff ${formatScore(r.bluff_score)}` }))),
      cell('Verdict', badge(r.verdict, `verdict-${r.verdict}`)),
      cell('Confidence', formatPercent01(r.confidence)),
      cell('Rubric', r.rubric_version == null ? '–' : `v${r.rubric_version}`));
  }));
  $('reports-empty').hidden = reportItems.length > 0;
  $('reports-no-match').hidden = !(reportItems.length > 0 && shown.length === 0);
  $('reports-count').textContent = reportItems.length
    ? `${shown.length} of ${reportItems.length} loaded${reportsFilter !== 'all' ? ` · ${reportsFilter}` : ''}${reportsExhausted ? '' : ' · more may be available'}`
    : '';
  $('reports-more').hidden = reportsExhausted;
}
async function loadReports(reset = false) {
  if (reset) { reportItems = []; reportsExhausted = false; $('report-detail').hidden = true; $('reports-list-view').hidden = false; }
  const skel = $('reports-skeleton');
  if (reset) { skel.hidden = false; }
  try {
    const before = (!reset && reportItems.length) ? reportItems[reportItems.length - 1].created_at : null;
    const qs = new URLSearchParams({ limit: String(REPORT_PAGE) }); if (before) qs.set('before', before);
    const data = await api('GET', `/api/reports?${qs.toString()}`);
    const page = Array.isArray(data) ? data : [];
    await enrichReports(page);
    reportItems = reset ? page : [...reportItems, ...page];
    loaded.reports = true;
    reportsExhausted = page.length < REPORT_PAGE;
    renderReports();
  } finally { skel.hidden = true; }
}
$('reports-more').addEventListener('click', () => loadReports(false).catch((e) => reportError('Could not load more reports', e)));
$('reports-refresh').addEventListener('click', () => loadReports(true).catch((e) => reportError('Could not load reports', e)));
$('reports-filter').addEventListener('change', (ev) => { reportsFilter = ev.target.value; renderReports(); });

function kvList(pairs) {
  return h('dl', { class: 'kv' }, pairs.map(([k, v]) => h('div', {}, h('dt', { text: k }), h('dd', { text: v == null || v === '' ? '–' : String(v) }))));
}
function dataTable(headers, rows) {
  const bodyRows = rows.length ? rows : [h('tr', {}, h('td', { colspan: headers.length, class: 'empty', text: 'None.' }))];
  const table = h('table', { class: 'data-table' },
    h('thead', {}, h('tr', {}, headers.map((t) => h('th', { scope: 'col', text: t })))),
    h('tbody', {}, bodyRows));
  return h('div', { class: 'table-wrap' }, table);
}
async function openReport(sessionId) {
  const box = $('report-detail');
  box.hidden = false; $('reports-list-view').hidden = true;
  box.replaceChildren(h('p', { class: 'muted', text: 'Loading report…' }));
  let r;
  try { r = await api('GET', `/api/reports/${encodeURIComponent(sessionId)}`); }
  catch (e) { reportError('Could not load report', e); box.hidden = true; $('reports-list-view').hidden = false; return; }
  const ruleName = (rs) => rs.name || state.rules.find((x) => x.id === rs.rule_id)?.name || rs.rule_id;
  const ruleRows = (r.rule_scores || []).map((rs) => h('tr', {},
    cell('Rule', h('div', {}, h('div', { class: 'rule-name', text: ruleName(rs) }), h('div', { class: 'mono muted', text: rs.rule_id || '' }))),
    cell('Score', bluffBar(typeof rs.score === 'number' ? rs.score * 100 : rs.score)),
    cell('Confidence', formatPercent01(rs.confidence)),
    cell('Reasoning', rs.reasoning || '–'),
    cell('Why not higher / lower', h('div', {}, h('div', {}, `Not higher: ${rs.why_not_higher || '–'}`), h('div', {}, `Not lower: ${rs.why_not_lower || '–'}`))),
    cell('Evidence', h('ul', {}, (rs.evidence || []).map((ev) => h('li', { text: typeof ev === 'string' ? ev : (ev.quote || '') }))))));
  const claimRows = (r.claim_checks || []).map((c) => h('tr', {},
    cell('Claim', c.claim || '–'), cell('Quote', c.quote || '–'), cell('Type', c.type || '–'),
    cell('Verdict', badge(c.verdict, `verdict-${c.verdict}`)), cell('Confidence', formatPercent01(c.confidence)),
    cell('Correction', c.correction || '–'), cell('Rationale', c.rationale || '–'),
    cell('Escalated', c.escalated ? 'Yes' : 'No')));
  const timings = r.timings_ms ? Object.entries(r.timings_ms).map(([k, v]) => [k, `${v} ms`]) : [];
  const models = r.models ? Object.entries(r.models).map(([k, v]) => [k, v]) : [];
  const usage = r.usage ? Object.entries(r.usage).map(([k, v]) => [k, v]) : [];
  box.replaceChildren(
    h('div', { class: 'toolbar' },
      h('button', { type: 'button', class: 'btn', text: '← Back to reports', on: { click: () => { box.hidden = true; $('reports-list-view').hidden = false; } } }),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn danger', text: 'Delete report', on: { click: async () => {
        const yes = await confirmDialog({ title: 'Delete report?', message: 'Delete this report permanently?', confirmLabel: 'Delete', danger: true });
        if (!yes) return;
        try { await api('DELETE', `/api/reports/${encodeURIComponent(r.session_id)}`); reportItems = reportItems.filter((x) => x.session_id !== r.session_id); box.hidden = true; $('reports-list-view').hidden = false; renderReports(); toast('Report deleted.', 'success'); }
        catch (e) { reportError('Could not delete report', e); }
      } } })),
    h('h2', { text: r.topic || 'Report' }),
    h('div', { class: 'card result-card' },
      h('div', { class: 'rule-name' },
        badge(r.access, r.access),
        h('span', { class: 'big-score', text: scoreFromBluff(r.bluff_score) == null ? 'Score –' : `Score ${scoreFromBluff(r.bluff_score)}` }),
        h('span', { class: 'muted', text: requiredFromThreshold(r.threshold) == null ? '' : `required ${requiredFromThreshold(r.threshold)} (threshold ${r.threshold})` })),
      r.review_line ? h('blockquote', { class: 'review-line', text: r.review_line }) : null,
      (r.highlights && r.highlights.length) ? h('ul', {}, r.highlights.map((x) => h('li', { text: `★ ${String(x)}` }))) : null),
    kvList([['Access', r.access], ['Score', scoreFromBluff(r.bluff_score)], ['Required', requiredFromThreshold(r.threshold)], ['Review line', r.review_line], ['Summary', r.summary], ['Band', r.band], ['Bluff score', formatScore(r.bluff_score)], ['Verdict', r.verdict], ['Confidence', formatPercent01(r.confidence)], ['Rubric version', r.rubric_version == null ? '–' : `v${r.rubric_version}`], ['Threshold', r.threshold], ['Scenario', r.scenario_id], ['Session', maskId(r.session_id)], ['Created', fmtTime(r.created_at)]]),
    (r.highlights && r.highlights.length) ? h('div', { class: 'card' }, h('h3', { text: 'Highlights' }), h('ul', {}, r.highlights.map((x) => h('li', { text: String(x) })))) : h('span', { hidden: true }),
    h('h3', { text: 'Rule scores' }), dataTable(['Rule', 'Score', 'Confidence', 'Reasoning', 'Why not higher/lower', 'Evidence'], ruleRows),
    h('h3', { text: 'Claim checks' , class: 'mt' }), dataTable(['Claim', 'Quote', 'Type', 'Verdict', 'Confidence', 'Correction', 'Rationale', 'Escalated'], claimRows),
    h('h3', { text: 'Injection' , class: 'mt' }),
    h('p', {}, `Detected: ${r.injection?.detected ? 'yes' : 'no'}`),
    (r.injection?.matches?.length) ? h('ul', {}, r.injection.matches.map((x) => h('li', { text: String(x) }))) : h('span', { hidden: true }),
    (r.not_evaluated?.length) ? h('p', { class: 'muted' }, `Not evaluated: ${r.not_evaluated.join(', ')}`) : h('span', { hidden: true }),
    h('h3', { text: 'Transcripts' , class: 'mt' }),
    h('h4', { text: 'Topic transcript' }), h('pre', { class: 'transcript', text: r.transcripts?.topic || '–' }),
    h('h4', { text: 'LARP transcript' }), h('pre', { class: 'transcript', text: r.transcripts?.larp || '–' }),
    h('h3', { text: 'Timings' , class: 'mt' }), kvList(timings),
    h('h3', { text: 'Models' }), kvList(models),
    h('h3', { text: 'Usage' }), kvList(usage),
  );
  box.querySelector('button')?.focus();
}

/* ---------- Scenarios ---------- */
let scenarioItems = [];
const SC_ERR = { name: 'e-sc-name', mission: 'e-sc-mission', enabled: null, 'character_card.name': 'e-cc-name', 'character_card.invitation': 'e-cc-invitation', 'character_card.reason': 'e-cc-reason', 'character_card.facts': 'e-cc-facts', 'script.intro': 'e-sc-intro', 'script.ask_topic': 'e-sc-ask_topic', 'script.start_larp': 'e-sc-start_larp', 'script.thinking': 'e-sc-thinking', 'script.judging_lines': 'e-sc-judging_lines' };
function scError(field, message) {
  const id = field.startsWith('templates.') ? `e-${field.replace('templates.', 'tpl-')}` : SC_ERR[field];
  if (!id || !$(id)) return false;
  const p = $(id); p.hidden = !message; p.textContent = message || '';
  return true;
}
function clearScenarioErrors() { for (const id of [...Object.values(SC_ERR), ...TEMPLATE_BANDS.map((b) => `e-tpl-${b}`), 'scenario-form-error']) { const el = $(id); if (el) { el.hidden = true; el.textContent = ''; } } }
function showScenarioErrors(errors) {
  const general = []; let firstEl = null;
  for (const { field, message } of errors) {
    if (field.startsWith('templates.')) { if (scError(field, message)) firstEl = firstEl || $(`tpl-${field.slice(10)}`); }
    else if (scError(field, message)) { const map = { name: 'sc-name', mission: 'sc-mission', 'script.intro': 'sc-intro', 'script.ask_topic': 'sc-ask_topic', 'script.start_larp': 'sc-start_larp', 'script.thinking': 'sc-thinking', 'script.judging_lines': 'sc-judging_lines', 'character_card.name': 'cc-name', 'character_card.invitation': 'cc-invitation', 'character_card.reason': 'cc-reason', 'character_card.facts': 'cc-facts' }; firstEl = firstEl || $(map[field]); }
    else general.push(field ? `${field}: ${message}` : message);
  }
  if (general.length) { const p = $('scenario-form-error'); p.hidden = false; p.textContent = general.join('; '); }
  if (firstEl) firstEl.focus();
  return errors.length > 0;
}
function buildTemplateFields() {
  const wrap = $('sc-templates'); wrap.replaceChildren(...TEMPLATE_BANDS.map((band) => h('div', { class: 'field' },
    h('label', { for: `tpl-${band}`, text: band }),
    h('textarea', { id: `tpl-${band}`, rows: 3, 'aria-describedby': `e-tpl-${band}` }),
    h('p', { class: 'error-text', id: `e-tpl-${band}`, hidden: true }))));
}
buildTemplateFields();
function readScenarioForm() {
  const ccName = $('cc-name').value.trim(), ccInv = $('cc-invitation').value.trim(), ccReason = $('cc-reason').value.trim(), facts = parseLines($('cc-facts').value);
  const character_card = (!ccName && !ccInv && !ccReason && !facts.length) ? null : { name: ccName, invitation: ccInv, reason: ccReason, facts };
  const templates = {}; for (const b of TEMPLATE_BANDS) templates[b] = parseLines($(`tpl-${b}`).value);
  return { name: $('sc-name').value.trim(), mission: $('sc-mission').value, character_card, enabled: $('sc-enabled').checked,
    script: { intro: $('sc-intro').value, ask_topic: $('sc-ask_topic').value, start_larp: $('sc-start_larp').value, thinking: $('sc-thinking').value, judging_lines: parseLines($('sc-judging_lines').value) },
    templates };
}
let editingScenario = null;
function openScenarioDialog(sc) {
  editingScenario = sc || null; clearScenarioErrors();
  $('scenario-dialog-title').textContent = sc ? 'Edit scenario' : 'New scenario';
  $('scenario-id-line').textContent = sc ? `ID: ${sc.id}` : 'ID will be generated from the name.';
  $('sc-name').value = sc?.name || ''; $('sc-mission').value = sc?.mission || ''; $('sc-enabled').checked = sc ? !!sc.enabled : true;
  const cc = sc?.character_card; $('cc-name').value = cc?.name || ''; $('cc-invitation').value = cc?.invitation || ''; $('cc-reason').value = cc?.reason || ''; $('cc-facts').value = linesToText(cc?.facts || []);
  $('sc-intro').value = sc?.script?.intro || ''; $('sc-ask_topic').value = sc?.script?.ask_topic || '';
  $('sc-start_larp').value = sc?.script?.start_larp || 'Alright, start LARPing about {topic}. Convince me.';
  $('sc-thinking').value = sc?.script?.thinking || ''; $('sc-judging_lines').value = linesToText(sc?.script?.judging_lines || []);
  for (const b of TEMPLATE_BANDS) $(`tpl-${b}`).value = linesToText(sc?.templates?.[b] || [`Review line for ${b} about {topic}.`]);
  $('scenario-dialog').showModal(); $('sc-name').focus();
}
$('scenario-cancel').addEventListener('click', () => $('scenario-dialog').close());
$('scenario-form').addEventListener('submit', async (ev) => {
  ev.preventDefault(); clearScenarioErrors();
  const values = readScenarioForm();
  const errors = validateScenario(values);
  if (!editingScenario) { const slug = slugify(values.name); if (slug && scenarioItems.some((s) => s.id === slug) && !errors.some((e) => e.field === 'name')) errors.push({ field: 'name', message: `a scenario with ID “${slug}” already exists` }); }
  if (showScenarioErrors(errors)) return;
  $('scenario-save').disabled = true;
  try {
    const saved = editingScenario ? await api('PUT', `/api/scenarios/${encodeURIComponent(editingScenario.id)}`, values) : await api('POST', '/api/scenarios', values);
    $('scenario-dialog').close(); toast(`Saved scenario “${saved.name}”.`, 'success'); await loadScenarios();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { reportError('Save failed', e); return; }
    if (e instanceof ApiError && e.code === 'validation_failed') { const map = detailsToMap(e.details); const list = Object.entries(map).map(([field, message]) => ({ field, message })); if (!list.length) list.push({ field: '', message: e.message }); showScenarioErrors(list); }
    else if (e instanceof ApiError && e.code === 'conflict') showScenarioErrors([{ field: 'name', message: e.message }]);
    else { const p = $('scenario-form-error'); p.hidden = false; p.textContent = e.message; }
  } finally { $('scenario-save').disabled = false; }
});
let scenariosFilter = '';
function scenarioNameCell(sc) {
  const parts = [h('span', { class: 'sc-name', text: sc.name })];
  if (sc.mission) parts.push(h('span', { class: 'cell-sub clamp', title: sc.mission, text: sc.mission }));
  const cc = sc.character_card;
  if (cc && typeof cc === 'object' && cc.name) {
    parts.push(h('span', { class: 'cell-sub', text: `Character card: ${cc.name}${cc.invitation ? ` — ${cc.invitation}` : ''}` }));
  } else if (sc.script?.intro) {
    parts.push(h('span', { class: 'cell-sub clamp', title: sc.script.intro, text: `Greeting: “${sc.script.intro}”` }));
  }
  const bands = sc.templates && typeof sc.templates === 'object' ? Object.values(sc.templates).filter((a) => Array.isArray(a) && a.length).length : 0;
  parts.push(h('span', { class: 'cell-sub', text: `${countTemplates(sc.templates)} template lines${bands ? ` · ${bands} bands` : ''}` }));
  return h('div', {}, ...parts);
}
function renderScenarios() {
  const body = $('scenarios-body');
  const q = scenariosFilter.trim().toLowerCase();
  const shown = q ? scenarioItems.filter((sc) => [sc.name, sc.id, sc.mission, sc.character_card?.name, sc.script?.intro].some((v) => typeof v === 'string' && v.toLowerCase().includes(q))) : scenarioItems;
  body.replaceChildren(...shown.map((sc) => {
    const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'switch', 'aria-label': `Enabled: ${sc.name}`, on: { change: async (ev2) => { try { const saved = await api('PUT', `/api/scenarios/${encodeURIComponent(sc.id)}`, { enabled: ev2.target.checked }); Object.assign(sc, saved || { enabled: ev2.target.checked }); renderScenarios(); toast(`Scenario “${sc.name}” ${ev2.target.checked ? 'enabled' : 'disabled'}.`, 'success'); } catch (e) { ev2.target.checked = !ev2.target.checked; reportError('Could not update scenario', e); } } } });
    toggle.checked = !!sc.enabled;
    return h('tr', { dataset: { id: sc.id }, class: sc.enabled ? '' : 'disabled-row' },
      cell('Character', scenarioNameCell(sc)), cell('ID', h('span', { class: 'mono', text: sc.id })),
      cell('Enabled', toggle), cell('# templates', String(countTemplates(sc.templates))),
      cell('Actions', h('div', { class: 'actions' }, h('button', { type: 'button', class: 'btn small', text: 'Edit', 'aria-label': `Edit ${sc.name}`, on: { click: () => openScenarioDialog(sc) } }))));
  }));
  const enabledCount = scenarioItems.filter((s) => s.enabled).length;
  $('scenarios-count').textContent = scenarioItems.length ? `${shown.length} of ${scenarioItems.length} · ${enabledCount} enabled` : '';
  $('scenarios-empty').hidden = scenarioItems.length > 0;
  $('scenarios-no-match').hidden = !(scenarioItems.length > 0 && shown.length === 0);
}
async function loadScenarios() {
  scenarioItems = await api('GET', '/api/scenarios'); loaded.scenarios = true;
  renderScenarios();
}
$('add-scenario').addEventListener('click', () => openScenarioDialog(null));
$('scenarios-refresh').addEventListener('click', () => loadScenarios().catch((e) => reportError('Could not load scenarios', e)));
$('scenarios-filter').addEventListener('input', (ev) => { scenariosFilter = ev.target.value; renderScenarios(); });

/* ---------- Latency panel + voice status ---------- */
const LATENCY_REFRESH_MS = 10000;
let latencyTimer = null;
let latencyFirstLoad = true;
function startLatencyTimer() {
  stopLatencyTimer();
  latencyTimer = setInterval(() => {
    if (activeTab !== 'latency' || document.hidden || $('latency-auto')?.checked === false) return;
    loadLatency(false).catch(() => {});
  }, LATENCY_REFRESH_MS);
}
function stopLatencyTimer() {
  if (latencyTimer != null) { clearInterval(latencyTimer); latencyTimer = null; }
}
function latBarTrack(kind, value, scale, budgetValue, status) {
  const pct = (v) => (v == null || !Number.isFinite(Number(v)) || !scale ? 0 : Math.max(0, Math.min(100, (Number(v) / scale) * 100)));
  const fill = h('span', { class: `lat-fill ${kind}${kind === 'p90' ? ` ${status}` : ''}` });
  fill.style.setProperty('--w', `${pct(value)}%`);
  const trackChildren = [fill];
  if (budgetValue != null && Number.isFinite(Number(budgetValue))) {
    const tick = h('span', { class: 'lat-tick', 'aria-hidden': 'true' });
    tick.style.setProperty('--x', `${pct(budgetValue)}%`);
    trackChildren.push(tick);
  }
  return h('div', { class: 'lat-row' },
    h('span', { class: 'lat-tag', 'aria-hidden': 'true', text: kind }),
    h('span', { class: 'lat-track' }, ...trackChildren));
}
function renderLatency(data) {
  const steps = (data && typeof data === 'object' && data.steps && typeof data.steps === 'object') ? data.steps : {};
  const names = sortLatencySteps(steps);
  const budgetsPayload = data && typeof data === 'object' ? data.budgets : undefined;
  $('latency-window').textContent = data && data.window != null ? String(data.window) : '–';
  $('latency-empty').hidden = names.length > 0;
  $('latency-table-wrap').hidden = names.length === 0;
  const globalMaxP90 = names.reduce((m, n) => Math.max(m, Number(steps[n]?.p90) || 0), 0);
  const rows = names.map((step) => {
    const st = steps[step] || {};
    const budget = budgetForStep(step, budgetsPayload);
    const status = latencyStatus(st, budget);
    const scale = budget ? Math.max(Number(st.p90) || 0, budget.p90 * 1.15, 1) : Math.max(globalMaxP90, Number(st.p90) || 0, 1);
    const aria = `${step}: p50 ${formatMs(st.p50)}, p90 ${formatMs(st.p90)}, max ${formatMs(st.max)}, n ${st.n ?? 0}` +
      (budget ? `, budget p50 ${formatMs(budget.p50)}, p90 ${formatMs(budget.p90)}` : ', no budget') +
      `, status ${LATENCY_STATUS_LABEL[status]}`;
    const bars = h('div', { class: 'lat-bars', role: 'img', 'aria-label': aria },
      latBarTrack('p50', st.p50, scale, budget?.p50, status),
      latBarTrack('p90', st.p90, scale, budget?.p90, status));
    return h('tr', { dataset: { step } },
      cell('Step', h('span', { class: 'lat-step mono', text: step })),
      cell('n', h('span', { class: 'num', text: st.n == null ? '–' : String(st.n) })),
      cell('p50', h('span', { class: 'num', text: formatMs(st.p50) })),
      cell('p90', h('span', { class: 'num', text: formatMs(st.p90) })),
      cell('Max', h('span', { class: 'num', text: formatMs(st.max) })),
      cell('Budget p50 / p90', budget ? h('span', { class: 'num', text: `${formatMs(budget.p50)} / ${formatMs(budget.p90)}` }) : '–'),
      cell('Status', badge(LATENCY_STATUS_LABEL[status], `lat-${status}`)),
      cell('p50 · p90 vs budget', bars));
  });
  $('latency-body').replaceChildren(...rows);
}
async function loadLatency(manual) {
  const errEl = $('latency-error');
  const skel = $('latency-skeleton');
  if (latencyFirstLoad) { skel.hidden = false; $('latency-table-wrap').hidden = true; }
  try {
    const data = await api('GET', '/api/admin/latency');
    latencyFirstLoad = false;
    errEl.hidden = true; errEl.textContent = '';
    renderLatency(data);
    const now = new Date();
    $('latency-updated').textContent = `Last updated ${now.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
    loaded.latency = true;
  } catch (e) {
    latencyFirstLoad = false;
    if (e instanceof ApiError && e.status === 401) { reportError('Could not load latency', e); throw e; }
    errEl.hidden = false;
    errEl.textContent = `Could not load latency data: ${e.message || e}`;
    $('latency-updated').textContent = 'Last updated – (load failed)';
    if (manual) reportError('Could not load latency', e);
    // keep any previously rendered table behind the error banner; only hide skeleton
    if (!$('latency-body').children.length) $('latency-table-wrap').hidden = true;
    if (manual) throw e;
  } finally { skel.hidden = true; }
}
$('latency-refresh').addEventListener('click', async () => {
  $('latency-refresh').disabled = true;
  try { await loadLatency(true); loadVoiceStatus().catch(() => {}); }
  catch { /* inline banner + toast already shown */ }
  finally { $('latency-refresh').disabled = false; }
});
async function loadVoiceStatus() {
  const box = $('voice-status');
  try {
    const hdata = await api('GET', '/api/health');
    const hoF = hofCounters(hdata, hofState?.pending);
    const rows = [
      h('div', {}, h('dt', { text: 'Status' }), h('dd', { text: hdata?.ok ? 'ok' : 'not ok' })),
      h('div', {}, h('dt', { text: 'AI configured' }), h('dd', { text: hdata?.ai_configured ? 'yes' : 'no' })),
      h('div', {}, h('dt', { text: 'Rubric version' }), h('dd', { text: hdata?.rubric_version == null ? '–' : `v${hdata.rubric_version}` })),
    ];
    // HoF counters only when the server actually exposes them (health fields or a loaded queue).
    if (hoF.pending != null) {
      rows.push(h('div', {}, h('dt', { text: 'Hall of Fame pending' }), h('dd', { text: String(hoF.pending) })));
      rows.push(h('div', {}, h('dt', { text: 'Oldest pending age' }), h('dd', { text: hoF.oldestPendingAge || '–' })));
    }
    box.replaceChildren(...rows);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { reportError('Could not load status', e); return; }
    box.replaceChildren(h('div', {}, h('dt', { text: 'Status' }), h('dd', { text: 'unavailable' })));
  }
}

/* ================= Hall of Fame tab (PRD §6/§7) ================= */
const HOF_PAGE = 6;
const HOF_REFRESH_MS = 20000;
const hofState = {
  pending: [], approved: [], log: [],
  pendingTotal: null, approvedTotal: null, logTotal: null,
  pendingCursor: null, approvedCursor: null, logCursor: null,
  required: null, settingsLoaded: false,
};
let hofSubview = 'pending';
let hofView = 'pending';
let hofLogStatus = 'rejected';
let hofTimer = null;
let hofSelectedId = null;
let hofBlocklist = [];
let hofPhotoTrigger = null;
let hofHelpTrigger = null;

function stopHofTimer() { if (hofTimer != null) { clearInterval(hofTimer); hofTimer = null; } }
function startHofTimer() {
  stopHofTimer();
  hofTimer = setInterval(() => {
    if (activeTab !== 'hof' || document.hidden || document.querySelector('dialog[open]')) return;
    if (document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName)) return;
    loadHofCurrent(true).catch(() => {});
  }, HOF_REFRESH_MS);
}
function setHofError(msg) {
  const p = $('hof-error'); if (!p) return;
  p.hidden = !msg; p.textContent = msg || '';
}
function hofKindIds() { return [['pending', 'pending'], ['approved', 'approved'], ['log', 'log']]; }
function updateHofSummary() {
  const pendingCount = hofState.pendingTotal != null ? hofState.pendingTotal : hofState.pending.length;
  let oldest = '–';
  const times = hofState.pending.map((e) => new Date(e.created_at).getTime()).filter(Number.isFinite);
  if (times.length) oldest = formatAge(new Date(Math.min(...times)).toISOString());
  if ($('hof-pending-count')) $('hof-pending-count').textContent = String(pendingCount);
  if ($('hof-oldest')) $('hof-oldest').textContent = oldest;
  if ($('hof-approved-count')) $('hof-approved-count').textContent = String(hofState.approvedTotal != null ? hofState.approvedTotal : hofState.approved.length);
  for (const id of ['hof-badge', 'hof-subbadge-pending']) {
    const el = $(id); if (!el) continue;
    el.hidden = !(pendingCount > 0); el.textContent = String(pendingCount);
  }
  const bulk = $('hof-bulk-approve');
  if (bulk) {
    const n = hofState.pending.filter(isCleanTextEntry).length;
    bulk.textContent = `Approve clean text-only (${n})`;
    bulk.disabled = n === 0;
  }
  const demoCount = [...hofState.pending, ...hofState.approved, ...hofState.log].filter((e) => e && e.is_seed).length;
  if ($('hof-demo-note')) $('hof-demo-note').textContent = demoCount ? `${demoCount} DEMO entr${demoCount === 1 ? 'y' : 'ies'} in the loaded lists.` : 'No DEMO entries in the loaded lists.';
  if ($('hof-pending-note')) $('hof-pending-note').textContent = hofState.pending.length ? `${hofState.pending.length} loaded` : '';
}
async function probeHofBadge() {
  try {
    const [pendingData, approvedData] = await Promise.all([
      api('GET', `/api/admin/hof?status=pending&limit=1`),
      api('GET', `/api/admin/hof?status=approved&limit=1`).catch(() => null),
    ]);
    hofState.pendingTotal = normalizeHofList(pendingData).total;
    if (approvedData) hofState.approvedTotal = normalizeHofList(approvedData).total;
    updateHofSummary();
  } catch { /* HoF flag off / not deployed yet: badge stays hidden, no toast spam on boot */ }
}
function hofScoreBar(entry) {
  const required = entry.required ?? hofState.required ?? null;
  return h('div', {},
    scoreBar(typeof entry.score === 'number' ? entry.score : null, required, null),
    h('span', { class: 'cell-sub', text: `score ${entry.score ?? '–'} · required ${required ?? '–'}` }));
}
function hofCard(entry, mode) {
  const name = hofEntryName(entry);
  const url = hofPhotoUrl(entry);
  const scenario = hofScenarioName(entry);
  const headChildren = [];
  if (url) {
    const img = h('img', { class: 'hof-thumb', loading: 'lazy', alt: 'Entry photo' });
    img.src = url;
    const btn = h('button', { type: 'button', class: 'hof-thumb-btn', 'aria-label': `View larger photo for ${name}`, on: { click: (ev) => openHofPhoto(entry, ev.currentTarget) } }, img);
    // If the server refuses the thumb for pending entries (Bearer-only route an <img> cannot send),
    // degrade to the avatar tile instead of a broken image. Real-server fix requested in status/hof-admin.md.
    img.addEventListener('error', () => {
      const initials = name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';
      btn.replaceWith(h('div', { class: 'hof-avatar', 'aria-hidden': 'true', text: initials }));
    });
    headChildren.push(btn);
  } else {
    const initials = name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';
    headChildren.push(h('div', { class: 'hof-avatar', 'aria-hidden': 'true', text: initials }));
  }
  const titleParts = [h('span', { class: 'hof-name', text: name })];
  if (entry.is_seed) titleParts.push(h('span', { class: 'hof-demo-ribbon', text: 'DEMO' }));
  if (mode === 'approved' && entry.rank != null) titleParts.push(h('span', { class: 'hof-rank', text: `#${entry.rank}` }));
  headChildren.push(h('div', {},
    h('div', { class: 'rule-name' }, ...titleParts),
    h('span', { class: 'mono muted small', text: maskId(entry.id) }),
    url ? h('span', { class: 'cell-sub', text: 'Photo included — tap the thumbnail to enlarge' }) : h('span', { class: 'cell-sub', text: 'Text only (no photo)' })));
  const body = [
    h('div', { class: 'hof-card-head' }, ...headChildren),
    h('div', { class: 'hof-meta' },
      h('div', {}, `Topic: ${entry.topic || '–'}`),
      scenario ? h('div', {}, `Scenario: ${scenario}`) : null,
      h('div', {}, `Waiting ${formatAge(entry.created_at)} · ${fmtTime(entry.created_at)}`)),
    hofScoreBar(entry),
  ];
  if (entry.review_line) body.push(h('blockquote', { class: 'hof-review', text: entry.review_line }));
  const reason = hofReason(entry);
  if (reason) body.push(h('p', { class: 'hof-meta' }, `Reason: ${reason}`));
  if (Array.isArray(entry.audit) && entry.audit.length) {
    body.push(h('ul', { class: 'hof-meta' }, entry.audit.map((a) => h('li', { text: `${a.action || 'audit'}${a.reason ? ` — ${a.reason}` : ''}${a.at ? ` · ${fmtTime(a.at)}` : ''}${a.actor ? ` · ${a.actor}` : ''}` }))));
  }
  const actions = [];
  if (mode === 'pending') {
    actions.push(
      h('button', { type: 'button', class: 'btn small primary', text: 'Approve', 'aria-label': `Approve ${name}`, on: { click: () => approveHof(entry) } }),
      h('button', { type: 'button', class: 'btn small danger', text: 'Reject', 'aria-label': `Reject ${name}`, on: { click: (ev) => rejectHof(entry, 'reject', ev.currentTarget) } }),
      h('button', { type: 'button', class: 'btn small', text: 'Remove', 'aria-label': `Remove ${name}`, on: { click: (ev) => rejectHof(entry, 'remove', ev.currentTarget) } }));
  } else if (mode === 'approved') {
    actions.push(h('button', { type: 'button', class: 'btn small danger', text: 'Remove', 'aria-label': `Remove ${name} from the wall`, on: { click: (ev) => rejectHof(entry, 'remove', ev.currentTarget) } }));
  }
  if (actions.length) body.push(h('div', { class: 'hof-actions' }, ...actions));
  const card = h('article', {
    class: `hof-card${hofSelectedId === entry.id ? ' selected' : ''}`, tabindex: '0',
    dataset: { hofId: String(entry.id || '') }, 'aria-label': `Hall of Fame entry ${name}`,
  }, ...body);
  card.addEventListener('focusin', () => { hofSelectedId = entry.id; for (const c of card.parentElement?.querySelectorAll('.hof-card') || []) c.classList.toggle('selected', c === card); });
  return card;
}
function renderHofPending() {
  const grid = $('hof-pending-grid'); if (!grid) return;
  const focusedId = document.activeElement?.dataset?.hofId || null;
  grid.replaceChildren(...hofState.pending.map((e) => hofCard(e, 'pending')));
  $('hof-pending-empty').hidden = hofState.pending.length > 0;
  $('hof-pending-more').hidden = !hofState.pendingCursor;
  updateHofSummary();
  if (focusedId) { const el = grid.querySelector(`[data-hof-id="${CSS.escape(focusedId)}"]`); if (el) el.focus({ preventScroll: true }); }
}
function renderHofApproved() {
  const grid = $('hof-approved-grid'); if (!grid) return;
  grid.replaceChildren(...hofState.approved.map((e) => hofCard(e, 'approved')));
  $('hof-approved-empty').hidden = hofState.approved.length > 0;
  $('hof-approved-more').hidden = !hofState.approvedCursor;
  updateHofSummary();
}
function renderHofLog() {
  const list = $('hof-log-list'); if (!list) return;
  list.replaceChildren(...hofState.log.map((e) => {
    const reason = hofReason(e);
    const auditTxt = Array.isArray(e.audit) && e.audit.length
      ? e.audit.map((a) => `${a.action || ''}${a.reason ? `: ${a.reason}` : ''}`).join(' · ') : '';
    return h('div', { class: 'hof-log-item', dataset: { hofId: String(e.id || '') } },
      h('div', { class: 'rule-name' },
        h('span', { class: 'hof-name', text: hofEntryName(e) }),
        e.is_seed ? h('span', { class: 'hof-demo-ribbon', text: 'DEMO' }) : null,
        h('span', { class: `badge ${e.status === 'removed' ? 'denied' : 'verdict-suspicious'}`, text: e.status || hofLogStatus })),
      h('span', { class: 'cell-sub', text: `Topic: ${e.topic || '–'} · Score ${e.score ?? '–'} · ${maskId(e.id)} · ${fmtTime(e.created_at)}` }),
      e.review_line ? h('span', { class: 'cell-sub', text: `“${e.review_line}”` }) : null,
      reason ? h('span', { class: 'cell-sub', text: `Reason: ${reason}` }) : null,
      auditTxt ? h('span', { class: 'cell-sub', text: `Audit: ${auditTxt}` }) : null);
  }));
  $('hof-log-empty').hidden = hofState.log.length > 0;
  $('hof-log-more').hidden = !hofState.logCursor;
  if ($('hof-log-note')) $('hof-log-note').textContent = hofState.log.length ? `${hofState.log.length} loaded · ${hofLogStatus}` : '';
  updateHofSummary();
}
function renderHofCurrent() {
  if (hofSubview === 'pending') renderHofPending();
  else if (hofSubview === 'approved') renderHofApproved();
  else if (hofSubview === 'log') renderHofLog();
  updateHofSummary();
}
async function loadHofList(kind, append = false) {
  const skeletonId = kind === 'pending' ? 'hof-pending-skeleton' : null;
  if (skeletonId && !append && !hofState.pending.length) $(skeletonId).hidden = false;
  try {
    const status = kind === 'log' ? hofLogStatus : kind;
    const qs = new URLSearchParams({ status, limit: String(HOF_PAGE) });
    const cursor = append ? hofState[`${kind}Cursor`] : null;
    if (cursor) qs.set('cursor', String(cursor));
    const data = await api('GET', `/api/admin/hof?${qs.toString()}`);
    const norm = normalizeHofList(data);
    setHofError('');
    const key = kind;
    if (append) {
      const seen = new Set(hofState[key].map((e) => String(e.id)));
      hofState[key] = [...hofState[key], ...norm.entries.filter((e) => !seen.has(String(e.id)))];
    } else hofState[key] = norm.entries;
    hofState[`${kind}Cursor`] = norm.nextCursor;
    hofState[`${kind}Total`] = norm.total;
    const firstReq = norm.entries.find((e) => typeof e.required === 'number');
    if (firstReq) hofState.required = firstReq.required;
    $('hof-updated').textContent = `Last updated ${new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;
    renderHofCurrent();
    return norm;
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { reportError('Could not load Hall of Fame', e); throw e; }
    setHofError(`Could not load the Hall of Fame queue: ${e.message || e}`);
    throw e;
  } finally { if (skeletonId) $(skeletonId).hidden = true; }
}
async function loadHofCurrent(silent = false) {
  try {
    if (hofSubview === 'settings') { await loadHofSettings(true); return; }
    await loadHofList(hofSubview === 'log' ? 'log' : hofSubview, false);
  } catch (e) { if (!silent) { /* inline banner already set */ } }
}
function hofTakeOut(originKind, id) {
  const list = hofState[originKind];
  const idx = list.findIndex((e) => String(e.id) === String(id));
  if (idx < 0) return null;
  const [entry] = list.splice(idx, 1);
  if (hofState[`${originKind}Total`] != null) hofState[`${originKind}Total`] = Math.max(0, hofState[`${originKind}Total`] - 1);
  return { entry, idx };
}
function hofPutBack(originKind, snap) {
  if (!snap) return;
  const list = hofState[originKind];
  if (!list.some((e) => String(e.id) === String(snap.entry.id))) list.splice(Math.min(snap.idx, list.length), 0, snap.entry);
  if (hofState[`${originKind}Total`] != null) hofState[`${originKind}Total`] += 1;
}
async function hofAct(entry, action, originKind, reason = '') {
  const snap = hofTakeOut(originKind, entry.id);
  renderHofCurrent();
  try {
    await api('POST', `/api/admin/hof/${encodeURIComponent(entry.id)}/${action}`, reason ? { reason } : {});
    toast(`${action === 'approve' ? 'Approved' : action === 'reject' ? 'Rejected' : 'Removed'} “${hofEntryName(entry)}”.`, 'success');
    probeHofBadge().catch(() => {});
    return true;
  } catch (e) {
    hofPutBack(originKind, snap);
    renderHofCurrent();
    reportError(`Could not ${action} “${hofEntryName(entry)}” (change reverted)`, e);
    return false;
  }
}
async function approveHof(entry) { return hofAct(entry, 'approve', 'pending', ''); }
/* reason dialog */
let hofReasonResolve = null;
let hofReasonValue = null;
function updateHofReasonCount() { $('hof-reason-count').textContent = `${$('hof-reason-text').value.length} / ${HOF_LIMITS.reason.max}`; }
function askHofReason({ title, confirmLabel, subject }) {
  return new Promise((resolve) => {
    hofReasonResolve = resolve; hofReasonValue = null;
    $('hof-reason-title').textContent = title;
    $('hof-reason-confirm').textContent = confirmLabel;
    $('hof-reason-subject').textContent = subject;
    $('hof-reason-preset').value = '';
    $('hof-reason-text').value = '';
    $('e-hof-reason').hidden = true; $('hof-reason-error').hidden = true;
    updateHofReasonCount();
    const dlg = $('hof-reason-dialog');
    if (!dlg.open) dlg.showModal();
    $('hof-reason-preset').focus();
  });
}
$('hof-reason-text')?.addEventListener('input', () => { updateHofReasonCount(); $('e-hof-reason').hidden = true; });
$('hof-reason-preset')?.addEventListener('change', () => { $('e-hof-reason').hidden = true; });
$('hof-reason-cancel')?.addEventListener('click', () => $('hof-reason-dialog').close());
$('hof-reason-dialog')?.addEventListener('close', () => { const r = hofReasonResolve; hofReasonResolve = null; if (r) r(hofReasonValue); });
$('hof-reason-form')?.addEventListener('submit', (ev) => {
  ev.preventDefault();
  const { reason, error } = composeHofReason($('hof-reason-preset').value, $('hof-reason-text').value);
  const err = $('e-hof-reason');
  if (error) { err.hidden = false; err.textContent = error; $('hof-reason-text').focus(); return; }
  if (!reason) { err.hidden = false; err.textContent = 'Choose a reason or add a short detail.'; $('hof-reason-preset').focus(); return; }
  hofReasonValue = reason;
  $('hof-reason-dialog').close();
});
async function rejectHof(entry, action, trigger) {
  const originKind = action === 'remove' && hofSubview === 'approved' ? 'approved' : 'pending';
  const reason = await askHofReason({
    title: action === 'reject' ? 'Reject entry' : 'Remove entry',
    confirmLabel: action === 'reject' ? 'Reject' : 'Remove',
    subject: `${hofEntryName(entry)} · ${maskId(entry.id)} · score ${entry.score ?? '–'}`,
  });
  if (trigger) { /* focus returns via browser after dialog; keep card focus simple */ }
  if (reason == null) return false;
  return hofAct(entry, action, originKind, reason);
}
/* photo viewer + help */
function openHofPhoto(entry, trigger) {
  const url = hofPhotoUrl(entry);
  if (!url) { toast('No photo on this entry.', 'error'); return; }
  hofPhotoTrigger = trigger || document.activeElement;
  $('hof-photo-caption').textContent = `${hofEntryName(entry)} · score ${entry.score ?? '–'} · ${maskId(entry.id)}`;
  const img = $('hof-photo-img');
  img.alt = `Photo for ${hofEntryName(entry)}`;
  img.src = url;
  const dlg = $('hof-photo-dialog');
  if (!dlg.open) dlg.showModal();
  $('hof-photo-close').focus();
}
$('hof-photo-close')?.addEventListener('click', () => $('hof-photo-dialog').close());
$('hof-photo-dialog')?.addEventListener('close', () => { if (hofPhotoTrigger && document.contains(hofPhotoTrigger)) hofPhotoTrigger.focus(); });
function openHofHelp(trigger) {
  hofHelpTrigger = trigger || document.activeElement;
  const dlg = $('hof-help-dialog');
  if (!dlg.open) dlg.showModal();
  $('hof-help-close').focus();
}
$('hof-help-close')?.addEventListener('click', () => $('hof-help-dialog').close());
$('hof-help-dialog')?.addEventListener('close', () => { if (hofHelpTrigger && document.contains(hofHelpTrigger)) hofHelpTrigger.focus(); });
$('hof-help-btn')?.addEventListener('click', (ev) => openHofHelp(ev.currentTarget));
/* sub-tabs */
const HOF_SUBVIEWS = ['pending', 'approved', 'log', 'settings'];
function activateHofView(name, focus = false) {
  hofSubview = name; hofView = name;
  for (const n of HOF_SUBVIEWS) {
    const tab = $(`hof-subtab-${n}`); const panel = $(`hof-view-${n}`);
    if (!tab || !panel) continue;
    tab.setAttribute('aria-selected', String(n === name));
    tab.tabIndex = n === name ? 0 : -1;
    panel.hidden = n !== name;
  }
  if (focus) $(`hof-subtab-${name}`)?.focus();
}
for (const n of HOF_SUBVIEWS) $(`hof-subtab-${n}`)?.addEventListener('click', () => { activateHofView(n); loadHofCurrent().catch(() => {}); });
$('hof-subtablist')?.addEventListener('keydown', (ev) => {
  const focused = (ev.target.id || '').replace(/^hof-subtab-/, '');
  const idx = HOF_SUBVIEWS.includes(focused) ? HOF_SUBVIEWS.indexOf(focused) : HOF_SUBVIEWS.indexOf(hofSubview);
  let next = null;
  if (ev.key === 'ArrowRight') next = HOF_SUBVIEWS[(idx + 1) % HOF_SUBVIEWS.length];
  else if (ev.key === 'ArrowLeft') next = HOF_SUBVIEWS[(idx - 1 + HOF_SUBVIEWS.length) % HOF_SUBVIEWS.length];
  else if (ev.key === 'Home') next = HOF_SUBVIEWS[0];
  else if (ev.key === 'End') next = HOF_SUBVIEWS[HOF_SUBVIEWS.length - 1];
  if (next) { ev.preventDefault(); activateHofView(next, true); loadHofCurrent().catch(() => {}); }
});
$('hof-refresh')?.addEventListener('click', async () => { $('hof-refresh').disabled = true; try { await loadHofCurrent(); probeHofBadge().catch(() => {}); } finally { $('hof-refresh').disabled = false; } });
$('hof-pending-more')?.addEventListener('click', () => loadHofList('pending', true).catch(() => {}));
$('hof-approved-more')?.addEventListener('click', () => loadHofList('approved', true).catch(() => {}));
$('hof-log-more')?.addEventListener('click', () => loadHofList('log', true).catch(() => {}));
$('hof-log-filter')?.addEventListener('change', (ev) => { hofLogStatus = ev.target.value; hofState.log = []; hofState.logCursor = null; loadHofList('log', false).catch(() => {}); });
$('hof-bulk-approve')?.addEventListener('click', async () => {
  const candidates = hofState.pending.filter(isCleanTextEntry);
  if (!candidates.length) return;
  const yes = await confirmDialog({ title: 'Approve clean text-only entries?', message: `Approve ${candidates.length} text-only entr${candidates.length === 1 ? 'y' : 'ies'} with no photo, links, markup or impersonation words? Everything else stays in the queue.`, confirmLabel: 'Approve all', danger: false });
  if (!yes) return;
  const snaps = [];
  for (const e of candidates) snaps.push({ ...hofTakeOut('pending', e.id), kind: 'pending' });
  renderHofCurrent();
  const failed = [];
  for (const e of candidates) {
    try { await api('POST', `/api/admin/hof/${encodeURIComponent(e.id)}/approve`, {}); }
    catch (err) { failed.push(e); if (err instanceof ApiError && err.status === 401) { reportError('Bulk approve failed', err); break; } }
  }
  for (const e of failed) { const s = snaps.find((x) => x && String(x.entry.id) === String(e.id)); hofPutBack('pending', s); }
  renderHofCurrent();
  if (failed.length) toast(`Bulk approve: ${candidates.length - failed.length} approved, ${failed.length} reverted after a server error.`, 'error');
  else toast(`Approved ${candidates.length} clean text-only entries.`, 'success');
  probeHofBadge().catch(() => {});
});
/* queue keyboard shortcuts */
document.addEventListener('keydown', (ev) => {
  if (activeTab !== 'hof' || $('dashboard').hidden) return;
  if (document.querySelector('dialog[open]')) return; // dialogs handle their own keys (Esc = native close)
  const tag = document.activeElement?.tagName || '';
  if (/INPUT|TEXTAREA|SELECT/.test(tag) || document.activeElement?.isContentEditable) return;
  if (ev.key === '?') { ev.preventDefault(); openHofHelp(document.activeElement); return; }
  if (hofSubview !== 'pending') return;
  const grid = $('hof-pending-grid');
  const cards = grid ? [...grid.querySelectorAll('.hof-card')] : [];
  if (!cards.length) return;
  const focusedIdx = cards.findIndex((c) => c === document.activeElement);
  const selectedIdx = cards.findIndex((c) => String(c.dataset.hofId) === String(hofSelectedId));
  const curIdx = focusedIdx >= 0 ? focusedIdx : selectedIdx;
  const focusCard = (i) => { const c = cards[Math.max(0, Math.min(cards.length - 1, i))]; if (c) { c.focus(); hofSelectedId = hofState.pending.find((e) => String(e.id) === String(c.dataset.hofId))?.id; } };
  if (ev.key === 'j' || ev.key === 'J') { ev.preventDefault(); focusCard(curIdx < 0 ? 0 : curIdx + 1); }
  else if (ev.key === 'k' || ev.key === 'K') { ev.preventDefault(); focusCard(curIdx < 0 ? 0 : curIdx - 1); }
  else if (ev.key === 'a' || ev.key === 'A') {
    const entry = hofState.pending.find((e) => String(e.id) === String(cards[curIdx >= 0 ? curIdx : 0]?.dataset.hofId)) || hofState.pending[0];
    if (entry) { ev.preventDefault(); approveHof(entry); }
  } else if (ev.key === 'r' || ev.key === 'R') {
    const entry = hofState.pending.find((e) => String(e.id) === String(cards[curIdx >= 0 ? curIdx : 0]?.dataset.hofId)) || hofState.pending[0];
    if (entry) { ev.preventDefault(); rejectHof(entry, 'reject', document.activeElement); }
  }
});
/* settings */
const HOF_FIELD_EL = { enabled: 'hof-enabled', min_score: 'hof-min-score', board_size: 'hof-board-size', photo_review: 'hof-photo-review', auto_approve_text: 'hof-auto-text', retention_days: 'hof-retention', per_ip_daily_cap: 'hof-per-ip', name_blocklist: 'hof-blocklist-add', photos_enabled: 'hof-photos-enabled', persist_owner_token: 'hof-persist-owner-token', contact: 'hof-contact' };
function updateHofImageModerationChip(value) {
  const chip = $('hof-image-moderation-chip'); if (!chip) return;
  if (value === true) { chip.textContent = 'Image moderation: ON (server env — read-only)'; chip.className = 'badge lat-warn'; }
  else if (value === false) { chip.textContent = 'Image moderation: OFF (server env — read-only)'; chip.className = 'badge lat-ok'; }
  else { chip.textContent = 'Image moderation: not reported by server'; chip.className = 'badge'; }
}
function setHofFieldError(field, message) {
  const p = $(`e-hof-${field}`); if (!p) return;
  p.hidden = !message; p.textContent = message || '';
  const input = $(HOF_FIELD_EL[field]);
  if (input) { if (message) input.setAttribute('aria-invalid', 'true'); else input.removeAttribute('aria-invalid'); }
}
function clearHofSettingsErrors() { for (const f of Object.keys(HOF_FIELD_EL)) setHofFieldError(f, ''); const p = $('hof-settings-error'); p.hidden = true; p.textContent = ''; }
function showHofSettingsErrors(errors) {
  clearHofSettingsErrors();
  let first = null; const general = [];
  for (const { field, message } of errors) {
    if (HOF_FIELD_EL[field]) { setHofFieldError(field, message); first = first || field; }
    else general.push(field ? `${field}: ${message}` : message);
  }
  if (general.length) { const p = $('hof-settings-error'); p.hidden = false; p.textContent = general.join('; '); }
  if (first) $(HOF_FIELD_EL[first])?.focus();
  return errors.length > 0;
}
function updateHofMinScoreHint() {
  const req = hofState.required;
  const el = $('hof-min-score-hint');
  if (el) el.textContent = `Current required score to get in: ${req == null ? '–' : req} · Recommended default: ${recommendedMinScore(req)}`;
}
function renderHofBlocklist() {
  const wrap = $('hof-blocklist-chips'); if (!wrap) return;
  wrap.replaceChildren(...hofBlocklist.map((word, i) => h('span', { class: 'hof-chip' },
    h('span', { text: word }),
    h('button', { type: 'button', 'aria-label': `Remove blocklist word ${word}`, text: '×', on: { click: () => { hofBlocklist.splice(i, 1); renderHofBlocklist(); } } }))));
  if (!hofBlocklist.length) wrap.append(h('span', { class: 'muted small', text: 'No blocked words yet.' }));
}
function fillHofSettings(data) {
  const s = { ...HOF_DEFAULT_SETTINGS, ...(data && typeof data === 'object' ? data : {}) };
  if (typeof s.enabled === 'boolean') $('hof-enabled').checked = s.enabled;
  $('hof-min-score').value = String(s.min_score); $('hof-min-score-range').value = String(s.min_score);
  $('hof-board-size').value = String(s.board_size);
  $('hof-photo-review').value = ['admin', 'auto'].includes(s.photo_review) ? s.photo_review : 'admin';
  $('hof-photo-review-warning').hidden = $('hof-photo-review').value !== 'auto';
  $('hof-auto-text').checked = !!s.auto_approve_text;
  $('hof-retention').value = String(s.retention_days);
  $('hof-per-ip').value = String(s.per_ip_daily_cap);
  $('hof-photos-enabled').checked = s.photos_enabled !== false;
  $('hof-persist-owner-token').checked = s.persist_owner_token !== false;
  $('hof-contact').value = s.contact == null ? '' : String(s.contact);
  if ('image_moderation' in s) updateHofImageModerationChip(s.image_moderation === true);
  hofBlocklist = Array.isArray(s.name_blocklist) ? [...s.name_blocklist] : [];
  if (typeof s.required === 'number') hofState.required = s.required;
  updateHofMinScoreHint();
  renderHofBlocklist();
}
async function loadHofSettings(force = false) {
  if (hofState.settingsLoaded && !force) return;
  try {
    const [hofSettings, thresholdData, hofStats] = await Promise.all([
      api('GET', '/api/admin/hof/settings'),
      api('GET', '/api/settings').catch(() => null),
      // PRD §16.2/§16.6: public stats carries the real retention/image_moderation/photos/contact flags (never hard-coded)
      api('GET', '/api/hof/stats').catch(() => null),
    ]);
    if (thresholdData && typeof thresholdData.access_threshold === 'number') hofState.required = 100 - thresholdData.access_threshold;
    fillHofSettings(hofSettings);
    if (hofStats && typeof hofStats === 'object') {
      if ('image_moderation' in hofStats) updateHofImageModerationChip(hofStats.image_moderation === true);
    }
    hofState.settingsLoaded = true;
    setHofError('');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { reportError('Could not load Hall of Fame settings', e); throw e; }
    if (e instanceof ApiError && e.status === 404) setHofError('Hall of Fame is not available on this server yet (settings endpoint 404). Enable HOF_ENABLED and deploy the HoF server routes.');
    else setHofError(`Could not load Hall of Fame settings: ${e.message || e}`);
    throw e;
  }
}
function readHofSettingsForm() {
  const num = (id) => { const v = $(id).value.trim(); return v === '' ? NaN : Number(v); };
  return {
    enabled: $('hof-enabled').checked,
    min_score: num('hof-min-score'),
    board_size: num('hof-board-size'),
    photo_review: $('hof-photo-review').value,
    auto_approve_text: $('hof-auto-text').checked,
    retention_days: num('hof-retention'),
    per_ip_daily_cap: num('hof-per-ip'),
    name_blocklist: [...hofBlocklist],
    photos_enabled: $('hof-photos-enabled').checked,
    persist_owner_token: $('hof-persist-owner-token').checked,
    contact: $('hof-contact').value.trim(),
  };
}
$('hof-min-score-range')?.addEventListener('input', (ev) => { $('hof-min-score').value = ev.target.value; setHofFieldError('min_score', ''); });
$('hof-min-score')?.addEventListener('input', (ev) => { const n = Number(ev.target.value); if (Number.isInteger(n) && n >= 0 && n <= 100) $('hof-min-score-range').value = String(n); setHofFieldError('min_score', ''); });
$('hof-photo-review')?.addEventListener('change', (ev) => { $('hof-photo-review-warning').hidden = ev.target.value !== 'auto'; setHofFieldError('photo_review', ''); });
$('hof-photos-enabled')?.addEventListener('change', () => setHofFieldError('photos_enabled', ''));
$('hof-persist-owner-token')?.addEventListener('change', () => setHofFieldError('persist_owner_token', ''));
$('hof-contact')?.addEventListener('input', () => setHofFieldError('contact', ''));
function hofAddBlocklistWord(raw) {
  const word = String(raw || '').trim();
  if (!word) return;
  if (word.length > HOF_LIMITS.blocklist_item.max) { setHofFieldError('name_blocklist', `each word must be 1-${HOF_LIMITS.blocklist_item.max} characters`); return; }
  setHofFieldError('name_blocklist', '');
  if (!hofBlocklist.some((w) => w.toLowerCase() === word.toLowerCase())) hofBlocklist.push(word);
  renderHofBlocklist();
}
$('hof-blocklist-add-btn')?.addEventListener('click', () => { hofAddBlocklistWord($('hof-blocklist-add').value); $('hof-blocklist-add').value = ''; $('hof-blocklist-add').focus(); });
$('hof-blocklist-add')?.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); $('hof-blocklist-add-btn').click(); } });
$('hof-blocklist-import-btn')?.addEventListener('click', () => {
  const words = parseBlocklistText($('hof-blocklist-import').value);
  for (const w of words) if (!hofBlocklist.some((x) => x.toLowerCase() === w.toLowerCase())) hofBlocklist.push(w);
  renderHofBlocklist();
  toast(`Imported blocklist words (${words.length} parsed). Save settings to apply.`, 'success');
});
$('hof-settings-form')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const values = readHofSettingsForm();
  if (showHofSettingsErrors(validateHofSettings(values))) return;
  $('hof-settings-save').disabled = true;
  try {
    const saved = await api('PUT', '/api/admin/hof/settings', values);
    fillHofSettings(saved && typeof saved === 'object' && ('min_score' in saved) ? saved : values);
    hofState.settingsLoaded = true;
    toast('Hall of Fame settings saved.', 'success');
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { reportError('Save failed', e); return; }
    if (e instanceof ApiError && (e.code === 'validation_failed' || Array.isArray(e.details))) {
      const map = detailsToMap(e.details);
      const list = Object.entries(map).map(([field, message]) => ({ field, message }));
      if (!list.length) list.push({ field: '', message: e.message });
      showHofSettingsErrors(list);
    } else {
      const p = $('hof-settings-error'); p.hidden = false; p.textContent = e.message || 'Save failed.';
    }
  } finally { $('hof-settings-save').disabled = false; }
});
/* demo seed / purge + export */
async function hofReloadAll() {
  hofState.pending = []; hofState.approved = []; hofState.log = [];
  hofState.pendingCursor = hofState.approvedCursor = hofState.logCursor = null;
  hofState.pendingTotal = hofState.approvedTotal = hofState.logTotal = null;
  await loadHofCurrent();
  probeHofBadge().catch(() => {});
}
$('hof-seed-btn')?.addEventListener('click', async () => {
  const raw = $('hof-seed-count').value.trim();
  const count = raw === '' ? NaN : Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > 50) { toast('Seed count must be a whole number 1-50.', 'error'); $('hof-seed-count').focus(); return; }
  const yes = await confirmDialog({ title: 'Seed demo entries?', message: `Seed ${count} DEMO entries? They are synthetic, ribboned DEMO in the admin lists, and can be purged with one click.`, confirmLabel: 'Seed demo entries', danger: false });
  if (!yes) return;
  try {
    const data = await api('POST', '/api/admin/hof/seed', { count });
    const created = data?.count ?? data?.created ?? data?.seeded ?? count;
    toast(`Seeded ${created} demo entries.`, 'success');
    await hofReloadAll();
  } catch (e) { reportError('Could not seed demo entries', e); }
});
$('hof-purge-demo')?.addEventListener('click', async () => {
  const known = [...hofState.pending, ...hofState.approved, ...hofState.log].filter((e) => e && e.is_seed).length;
  const yes = await confirmDialog({ title: 'Purge demo entries?', message: known ? `Purge ${known} DEMO entr${known === 1 ? 'y' : 'ies'} in the loaded lists (and any other demo entries on the server)? This cannot be undone.` : 'Purge all DEMO entries on the server? This cannot be undone.', confirmLabel: 'Purge demo entries', danger: true });
  if (!yes) return;
  try {
    const data = await api('DELETE', '/api/admin/hof/seed');
    const removed = data?.removed ?? data?.count ?? null;
    toast(removed == null ? 'Demo entries purged.' : `Purged ${removed} demo entries.`, 'success');
    await hofReloadAll();
  } catch (e) { reportError('Could not purge demo entries', e); }
});
$('hof-export')?.addEventListener('click', async () => {
  const btn = $('hof-export'); btn.disabled = true;
  try {
    const res = await fetch('/api/admin/hof/export', { headers: { Authorization: `Bearer ${tokenStore.get()}` } });
    if (!res.ok) {
      let msg = `Export failed (${res.status})`;
      try { const d = await res.json(); if (d?.message) msg = d.message; } catch { /* keep default */ }
      throw new ApiError(res.status, 'export_failed', msg);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: 'hall-of-fame-export.csv' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Hall of Fame CSV exported.', 'success');
  } catch (e) { reportError('Could not export Hall of Fame CSV', e); }
  finally { btn.disabled = false; }
});

boot();
