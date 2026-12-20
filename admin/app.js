// Admin dashboard. All server-provided text is rendered with textContent / DOM APIs only (never innerHTML).
import { api, ApiError, tokenStore } from './api.js';
import {
  LIMITS, computeShares, detailsToMap, diffRule, formatShare, slugify, validateField, validateRule,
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

boot();
