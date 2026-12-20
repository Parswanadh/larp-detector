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
  seedGameData(db, opts);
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
export function publicScenario(s) {
  return {
    scenario_id: s.id, name: s.name, mission: s.mission, character_card: s.character_card ?? null,
    script: {
      intro: s.script.intro, ask_topic: s.script.ask_topic,
      thinking: s.script.thinking, judging_lines: s.script.judging_lines,
    },
  };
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
