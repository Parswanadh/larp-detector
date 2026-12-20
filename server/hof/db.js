// Hall of Fame own tables (PRD §6). Created IF NOT EXISTS through the shared
// sqlite handle; NO changes to existing tables. When the feature is disabled
// callers must not call ensureHofDb (flag-off => no table touched).
import { createHash } from 'node:crypto';

export const HOF_TABLES = ['hof_entries', 'hof_settings', 'hof_audit', 'hof_player'];

export function hofTableExists(db, name) {
  try {
    return !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch { return false; }
}

export function ensureHofDb(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS hof_entries (
  id TEXT PRIMARY KEY,
  claim_hash TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  topic TEXT NOT NULL DEFAULT '',
  score INTEGER NOT NULL,
  required INTEGER NOT NULL,
  review_line TEXT NOT NULL DEFAULT '',
  scenario_id TEXT,
  scenario_name TEXT,
  avatar_seed TEXT,
  photo_path TEXT,
  photo_sha256 TEXT,
  photo_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','removed')),
  is_seed INTEGER NOT NULL DEFAULT 0 CHECK (is_seed IN (0,1)),
  owner_token_hash TEXT,
  consent_json TEXT NOT NULL DEFAULT '{}',
  ip_hash TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  removed_at TEXT,
  remove_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_hof_board ON hof_entries(status, score DESC, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_hof_created ON hof_entries(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hof_status_created ON hof_entries(status, created_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS hof_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hof_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  entry_id TEXT,
  reason TEXT
);
CREATE TABLE IF NOT EXISTS hof_player (
  session_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  spoken_name TEXT NOT NULL,
  flagged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT
);
`);
  return db;
}

export function hofSettingRaw(db, key) {
  if (!hofTableExists(db, 'hof_settings')) return null;
  try {
    const r = db.prepare('SELECT value FROM hof_settings WHERE key=?').get(key);
    return r ? r.value : null;
  } catch { return null; }
}
function parseSetting(raw, fallback) {
  if (raw == null) return fallback;
  try { return JSON.parse(raw); } catch { return raw; }
}
export function hofSetting(db, key, fallback = null) {
  return parseSetting(hofSettingRaw(db, key), fallback);
}
export function setHofSetting(db, key, value) {
  ensureHofDb(db);
  db.prepare('INSERT INTO hof_settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(value));
}

/** Env flag: HOF_ENABLED=1/true. */
export function hofEnvEnabled(env = process.env) {
  const v = String(env?.HOF_ENABLED ?? '0').trim().toLowerCase();
  return v === '1' || v === 'true';
}
/**
 * Effective flag = env OR admin setting `enabled`. Peek only: never creates
 * tables (missing table => setting absent). opts.enabled overrides in tests.
 */
export function isHofEnabled(db, opts = {}) {
  if (typeof opts.enabled === 'boolean') return opts.enabled;
  if (hofEnvEnabled(opts.env || process.env)) return true;
  const v = hofSetting(db, 'enabled', null);
  return v === true || v === 1 || v === '1' || v === 'true';
}

/** HOF_IMAGE_MODERATION=1/true (env only, §9/§16.6). Default false. */
export function imageModerationEnabled(env = process.env) {
  const v = String(env?.HOF_IMAGE_MODERATION ?? '0').trim().toLowerCase();
  return v === '1' || v === 'true';
}

export function getAccessThreshold(db) {
  try {
    const r = db.prepare("SELECT value FROM settings WHERE key='access_threshold'").get();
    if (!r) return 50;
    const v = JSON.parse(r.value);
    return Number.isInteger(v) ? v : 50;
  } catch { return 50; }
}

export function defaultMinScore(required) {
  const r = Number.isFinite(Number(required)) ? Number(required) : 50;
  return Math.max(r + 15, 65);
}

/** Effective settings object (types coerced to the §6 shape). */
export function getHofSettings(db, { threshold } = {}) {
  const th = threshold ?? getAccessThreshold(db);
  const required = Math.min(100, Math.max(0, 100 - th));
  const rawMin = hofSetting(db, 'min_score', null);
  const block = hofSetting(db, 'name_blocklist', []);
  return {
    enabled: isHofEnabled(db),
    min_score: Number.isInteger(rawMin) ? rawMin : defaultMinScore(required),
    min_score_explicit: rawMin != null,
    board_size: clampInt(hofSetting(db, 'board_size', 500), 10, 500, 500),
    photo_review: hofSetting(db, 'photo_review', 'admin') === 'auto' ? 'auto' : 'admin',
    auto_approve_text: hofSetting(db, 'auto_approve_text', true) !== false,
    retention_days: clampInt(hofSetting(db, 'retention_days', 180), 1, 3650, 180),
    per_ip_daily_cap: clampInt(hofSetting(db, 'per_ip_daily_cap', 5), 1, 1000, 5),
    name_blocklist: Array.isArray(block) ? block.filter((x) => typeof x === 'string').slice(0, 200) : [],
    // §16 v1.1 decisions
    photos_enabled: hofSetting(db, 'photos_enabled', true) !== false,
    persist_owner_token: hofSetting(db, 'persist_owner_token', true) !== false,
    contact: (() => { const c = hofSetting(db, 'contact', null); return typeof c === 'string' && c.trim() ? c.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || null : null; })(),
  };
}
export function clampInt(v, lo, hi, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n >= lo && n <= hi ? n : fallback;
}

const cleanReason = (s) => (s == null ? null : String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500) || null);
export function audit(db, { actor = 'system', action, entryId = null, reason = null, at } = {}) {
  try {
    if (!hofTableExists(db, 'hof_audit')) return;
    db.prepare('INSERT INTO hof_audit(at,actor,action,entry_id,reason) VALUES(?,?,?,?,?)')
      .run(at || new Date().toISOString(), String(actor).slice(0, 32), String(action).slice(0, 64),
        entryId ? String(entryId).slice(0, 128) : null, cleanReason(reason));
  } catch {}
}

export function sha256Hex(input) {
  return createHash('sha256').update(String(input), 'utf8').digest('hex');
}

export function upsertHofPlayer(db, sessionId, { name, spoken_name, flagged }, at) {
  ensureHofDb(db);
  const ts = at || new Date().toISOString();
  db.prepare(`INSERT INTO hof_player(session_id,name,spoken_name,flagged,created_at,updated_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET name=excluded.name, spoken_name=excluded.spoken_name, flagged=excluded.flagged, updated_at=excluded.updated_at`)
    .run(sessionId, name, spoken_name, flagged ? 1 : 0, ts, ts);
}
export function getHofPlayer(db, sessionId) {
  if (!hofTableExists(db, 'hof_player')) return null;
  try {
    const r = db.prepare('SELECT * FROM hof_player WHERE session_id=?').get(sessionId);
    if (!r) return null;
    return { name: r.name, spoken_name: r.spoken_name, flagged: r.flagged === 1, created_at: r.created_at, updated_at: r.updated_at };
  } catch { return null; }
}
export function deleteHofPlayer(db, sessionId) {
  try {
    if (hofTableExists(db, 'hof_player')) db.prepare('DELETE FROM hof_player WHERE session_id=?').run(sessionId);
  } catch {}
}
