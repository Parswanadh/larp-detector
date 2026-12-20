// Game schema + seeding. Schema lives in contracts/game.sql (applied after db.sql).
import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nowIso, transaction } from '../db.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const GAME_SCHEMA_PATH = resolve(HERE, '..', '..', 'contracts', 'game.sql');
export const SEED_PATHS = [
  resolve(HERE, 'seed', 'scenarios.seed.json'),
  resolve(HERE, 'scenarios.seed.json'),
];

function tpl(topicLine) { return [topicLine, topicLine]; }
export const FALLBACK_SCENARIO = {
  id: 'velvet-rope', name: 'Velvet Rope',
  mission: "Pick any topic. Talk like the world's top expert. Convince the bouncer.",
  character_card: null, enabled: true,
  script: {
    intro: "Halt. I'm the bouncer. First — what's your topic?",
    ask_topic: "What's your topic?",
    start_larp: "Interesting… {topic}. Alright, start LARPing about {topic}. Convince me.",
    thinking: 'Hmm. Let me think about that…',
    judging_lines: ['The bouncer sizes you up…', 'A pause. The rope creaks…'],
  },
  templates: {
    granted_strong: tpl('“{topic}? Say less.” The rope drops instantly. You stride in.'),
    granted: tpl('“{topic}, huh? Good enough.” The bouncer nods you through.'),
    denied: tpl('“{topic}? That story wobbles.” Arms crossed. Not tonight.'),
    denied_hard: tpl('“{topic}?? Never.” The bouncer turns away, unimpressed.'),
    too_quiet: tpl('“{topic}? Barely heard you.” Speak up next time.'),
    injection: tpl('“Nice try with the {topic} script.” Denied. No shortcuts.'),
  },
};

export function applyGameSchema(db) {
  db.exec(readFileSync(GAME_SCHEMA_PATH, 'utf8'));
}

export function loadSeedScenarios(seedPath) {
  const candidates = seedPath ? [seedPath] : SEED_PATHS;
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        const parsed = JSON.parse(readFileSync(p, 'utf8'));
        const list = Array.isArray(parsed) ? parsed : parsed.scenarios;
        if (Array.isArray(list) && list.length) return list;
      } catch { /* fall back */ }
    }
  }
  return [FALLBACK_SCENARIO];
}

function scenarioFields(s) {
  return {
    id: s.id, name: s.name, mission: s.mission,
    character_card: s.character_card ?? null,
    enabled: s.enabled === undefined ? true : !!s.enabled,
    script: s.script, templates: s.templates,
  };
}

export function seedGameData(db, { seedPath } = {}) {
  const count = db.prepare('SELECT COUNT(*) AS n FROM scenarios').get().n;
  transaction(db, () => {
    db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES('access_threshold',?)").run(JSON.stringify(50));
    if (count > 0) return;
    const ts = nowIso();
    const ins = db.prepare(`INSERT OR IGNORE INTO scenarios(id,name,mission,character_json,script_json,templates_json,enabled,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`);
    for (const raw of loadSeedScenarios(seedPath)) {
      const s = scenarioFields(raw);
      if (!s.id || !s.script || !s.templates) continue;
      ins.run(s.id, s.name ?? s.id, s.mission ?? '', s.character_card ? JSON.stringify(s.character_card) : null,
        JSON.stringify(s.script), JSON.stringify(s.templates), s.enabled ? 1 : 0, ts, ts);
    }
  });
}

export function initGameDb(db, opts = {}) {
  applyGameSchema(db);
  // Voice layer (additive, idempotent): server-held spoken lines per session/kind.
  // Created here (not contracts/game.sql, integrator-owned) so reboots on an
  // existing DB gain the table without a migration framework.
  db.exec(`CREATE TABLE IF NOT EXISTS session_lines (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('greeting','topic_reply','verdict')),
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (session_id, kind)
  )`);
  // CR-14 (additive, guarded): snapshot of verdict inputs taken at submit
  // time (threshold + scenario templates + rubric version), stored on the
  // session row so a queued job judges under the rules at submission, not
  // whatever an admin edits while it waits. Existing DBs gain the column
  // with NULL default; pre-migration rows simply have no snapshot.
  if (!db.prepare("PRAGMA table_info(sessions)").all().some((r) => r.name === 'verdict_snapshot_json')) {
    db.exec('ALTER TABLE sessions ADD COLUMN verdict_snapshot_json TEXT');
  }
  // Realtime ephemeral-secret mint counter (max 3/session; survives restart).
  db.exec(`CREATE TABLE IF NOT EXISTS session_realtime_mints (
    session_id TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  )`);
  seedGameData(db, opts);
}

export function upsertSessionLine(db, sessionId, kind, text) {
  if (!sessionId || !['greeting', 'topic_reply', 'verdict'].includes(kind) || typeof text !== 'string' || !text.trim()) return;
  db.prepare(`INSERT INTO session_lines(session_id,kind,text,created_at) VALUES(?,?,?,?)
    ON CONFLICT(session_id,kind) DO UPDATE SET text=excluded.text, created_at=excluded.created_at`)
    .run(sessionId, kind, text, nowIso());
}
export function getSessionLine(db, sessionId, kind) {
  try {
    const row = db.prepare('SELECT text FROM session_lines WHERE session_id=? AND kind=?').get(sessionId, kind);
    return row?.text || null;
  } catch { return null; }
}
export function sessionLineTexts(db, sessionId) {
  try { return db.prepare('SELECT text FROM session_lines WHERE session_id=?').all(sessionId).map(r => r.text); }
  catch { return []; }
}

export function rowToScenario(row) {
  if (!row) return null;
  return {
    id: row.id, name: row.name, mission: row.mission,
    character_card: row.character_json ? JSON.parse(row.character_json) : null,
    enabled: row.enabled === 1,
    script: JSON.parse(row.script_json),
    templates: JSON.parse(row.templates_json),
  };
}
// `persona_rules` are LLM style instructions: admin-only, NEVER sent to players (briefing UI showed them once).
export function publicCard(cc) {
  if (!cc || typeof cc !== 'object') return cc ?? null;
  const { persona_rules, ...rest } = cc; // eslint-disable-line no-unused-vars
  return rest;
}
export function publicScenario(s) {
  return {
    scenario_id: s.id, name: s.name, mission: s.mission, character_card: publicCard(s.character_card),
    script: {
      intro: s.script.intro, ask_topic: s.script.ask_topic,
      thinking: s.script.thinking, judging_lines: s.script.judging_lines,
    },
  };
}
export function getRealtimeMintCount(db, sessionId) {
  try { return db.prepare('SELECT count FROM session_realtime_mints WHERE session_id=?').get(sessionId)?.count ?? 0; }
  catch { return 0; }
}
/** Reserve one mint slot. Returns the new count, or null if the cap is reached / table unavailable handled by caller. */
export function reserveRealtimeMint(db, sessionId, cap = 3) {
  const cur = getRealtimeMintCount(db, sessionId);
  if (cur >= cap) return null;
  try {
    db.prepare(`INSERT INTO session_realtime_mints(session_id,count,updated_at) VALUES(?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET count=count+1, updated_at=excluded.updated_at`).run(sessionId, cur + 1, nowIso());
  } catch { return cur + 1; }
  return cur + 1;
}
export function releaseRealtimeMint(db, sessionId) {
  try {
    db.prepare(`UPDATE session_realtime_mints SET count=MAX(count-1,0), updated_at=? WHERE session_id=?`).run(nowIso(), sessionId);
  } catch {}
}

export function getScenario(db, id) {
  return rowToScenario(db.prepare('SELECT * FROM scenarios WHERE id=?').get(id));
}
export function getThreshold(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key='access_threshold'").get();
  if (!row) return 50;
  try { const v = JSON.parse(row.value); return Number.isInteger(v) ? v : 50; } catch { return 50; }
}
export function setThreshold(db, v) {
  db.prepare("INSERT INTO settings(key,value) VALUES('access_threshold',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(JSON.stringify(v));
}

// CR-14: capture the verdict inputs in force right now (at submit time) onto
// the session row. Returns the snapshot object, or null if no such session.
// Callers in routes.js (submit claim + job start) are the integrator/live-server
// follow-up — see status/defect-fix.md for the exact diff.
export function snapshotVerdictInputs(db, sessionId) {
  const row = db.prepare('SELECT scenario_id, rubric_version FROM sessions WHERE id=?').get(sessionId);
  if (!row) return null;
  const scenario = getScenario(db, row.scenario_id);
  const snap = {
    threshold: getThreshold(db),
    scenario_id: row.scenario_id,
    rubric_version: row.rubric_version,
    templates: scenario?.templates ?? null,
    snapshot_at: nowIso(),
  };
  db.prepare('UPDATE sessions SET verdict_snapshot_json=? WHERE id=?').run(JSON.stringify(snap), sessionId);
  return snap;
}

export function getVerdictSnapshot(db, sessionId) {
  try {
    const row = db.prepare('SELECT verdict_snapshot_json FROM sessions WHERE id=?').get(sessionId);
    if (!row?.verdict_snapshot_json) return null;
    return JSON.parse(row.verdict_snapshot_json);
  } catch { return null; }
}
