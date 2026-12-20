// Rule storage + rubric versioning. Every mutation and its snapshot share one transaction.
import { loadDefaultRules, nowIso, transaction } from '../db.js';
import { ApiError, notFound, validationFailed } from './http.js';
import { slugify } from './validate.js';

const COLUMNS = 'id, name, description, category, signal, weight, enabled, builtin, prompt, created_at, updated_at';
const ORDER = 'ORDER BY builtin DESC, created_at ASC, rowid ASC';
const EDITABLE = ['name', 'description', 'category', 'signal', 'weight', 'enabled', 'prompt'];

function toRule(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    category: row.category,
    signal: row.signal,
    weight: row.weight,
    enabled: row.enabled === 1,
    builtin: row.builtin === 1,
    prompt: row.prompt,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const b2i = (b) => (b ? 1 : 0);

export function createRulesService(db) {
  const q = {
    all: db.prepare(`SELECT ${COLUMNS} FROM rules ${ORDER}`),
    enabled: db.prepare(`SELECT ${COLUMNS} FROM rules WHERE enabled = 1 ${ORDER}`),
    byId: db.prepare(`SELECT ${COLUMNS} FROM rules WHERE id = ?`),
    count: db.prepare('SELECT COUNT(*) AS n FROM rules'),
    insert: db.prepare(
      `INSERT INTO rules (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ),
    update: db.prepare(
      `UPDATE rules SET name=?, description=?, category=?, signal=?, weight=?, enabled=?, prompt=?, updated_at=? WHERE id=?`,
    ),
    remove: db.prepare('DELETE FROM rules WHERE id = ?'),
    latestVersion: db.prepare('SELECT MAX(version) AS v FROM rubric_versions'),
    addVersion: db.prepare('INSERT INTO rubric_versions (created_at, change, snapshot_json) VALUES (?, ?, ?)'),
    versions: db.prepare('SELECT version, created_at, change FROM rubric_versions ORDER BY version DESC'),
    versionRow: db.prepare('SELECT version, created_at, change, snapshot_json FROM rubric_versions WHERE version = ?'),
  };

  const listRules = () => q.all.all().map(toRule);
  const getRule = (id) => {
    const row = q.byId.get(id);
    return row ? toRule(row) : null;
  };
  const latestVersion = () => q.latestVersion.get().v ?? 0;

  /** Append a snapshot of the current rules; call inside the mutation's transaction. */
  function appendVersion(change, ts) {
    const info = q.addVersion.run(ts, change, JSON.stringify(listRules()));
    return Number(info.lastInsertRowid);
  }

  function requireRule(id) {
    const rule = getRule(id);
    if (!rule) throw notFound(`Rule '${id}' not found`);
    return rule;
  }

  function seedIfEmpty() {
    if (q.count.get().n > 0) return false;
    transaction(db, () => {
      const ts = nowIso();
      for (const r of loadDefaultRules()) {
        q.insert.run(r.id, r.name, r.description ?? '', r.category, r.signal, r.weight,
          b2i(r.enabled), 1, r.prompt, ts, ts);
      }
      appendVersion('seed', ts);
    });
    return true;
  }

  function createRule(input) {
    const id = slugify(input.name);
    if (!id) {
      throw validationFailed([{ field: 'name', message: 'must contain at least one letter or digit' }]);
    }
    return transaction(db, () => {
      if (getRule(id)) {
        throw new ApiError(409, 'conflict', `A rule with id '${id}' already exists`);
      }
      const ts = nowIso();
      q.insert.run(id, input.name, input.description, input.category, input.signal, input.weight,
        b2i(input.enabled), 0, input.prompt, ts, ts);
      appendVersion(`create rule ${id}`, ts);
      return getRule(id);
    });
  }

  /** Apply `changes` to rule `id`; returns {rule, changed}. A no-op writes nothing and adds no version. */
  function applyChanges(id, changes, changeLabel) {
    return transaction(db, () => {
      const current = requireRule(id);
      const next = { ...current };
      let changed = false;
      for (const f of EDITABLE) {
        if (f in changes && changes[f] !== current[f]) {
          next[f] = changes[f];
          changed = true;
        }
      }
      if (!changed) return { rule: current, changed: false };
      const ts = nowIso();
      q.update.run(next.name, next.description, next.category, next.signal, next.weight,
        b2i(next.enabled), next.prompt, ts, id);
      appendVersion(`${changeLabel} ${id}`, ts);
      return { rule: getRule(id), changed: true };
    });
  }

  const updateRule = (id, changes) => applyChanges(id, changes, 'update rule').rule;

  function deleteRule(id) {
    transaction(db, () => {
      const rule = requireRule(id);
      if (rule.builtin) {
        throw new ApiError(409, 'builtin_cannot_be_deleted',
          `Built-in rule '${id}' cannot be deleted; disable it instead`);
      }
      q.remove.run(id);
      appendVersion(`delete rule ${id}`, nowIso());
    });
  }

  function resetRule(id) {
    const current = requireRule(id);
    if (!current.builtin) {
      throw new ApiError(409, 'not_builtin', `Rule '${id}' is not a built-in rule`);
    }
    const def = loadDefaultRules().find((r) => r.id === id);
    if (!def) {
      throw new ApiError(409, 'not_builtin', `Rule '${id}' has no default definition`);
    }
    const defaults = {};
    for (const f of EDITABLE) defaults[f] = def[f] ?? (f === 'description' ? '' : undefined);
    return applyChanges(id, defaults, 'reset rule').rule;
  }

  function activeRubric() {
    const rules = q.enabled.all().map(toRule);
    const total = rules.reduce((s, r) => s + r.weight, 0);
    return {
      version: latestVersion(),
      total_weight: total,
      rules: rules.map((r) => ({ ...r, weight_share: Math.round((r.weight / total) * 1000) / 10 })),
    };
  }

  const listVersions = () => q.versions.all().map((v) => ({ ...v }));

  function getVersion(version) {
    const row = q.versionRow.get(version);
    if (!row) throw notFound(`Rubric version ${version} not found`);
    return {
      version: row.version,
      created_at: row.created_at,
      change: row.change,
      rules: JSON.parse(row.snapshot_json),
    };
  }

  return {
    seedIfEmpty, listRules, getRule: requireRule, createRule, updateRule, deleteRule, resetRule,
    activeRubric, listVersions, getVersion, latestVersion,
  };
}
