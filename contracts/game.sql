-- Game tables (SQLite / node:sqlite). Applied AFTER contracts/db.sql by server/game/db.js. Integrator-owned.
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL                       -- JSON-encoded value
);

CREATE TABLE IF NOT EXISTS scenarios (
  id             TEXT PRIMARY KEY,          -- slug
  name           TEXT NOT NULL,
  mission        TEXT NOT NULL,
  character_json TEXT,                      -- JSON object or NULL
  script_json    TEXT NOT NULL,             -- {intro, ask_topic, start_larp, thinking, judging_lines[]}
  templates_json TEXT NOT NULL,             -- {band: [string,...]}
  enabled        INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id             TEXT PRIMARY KEY,
  scenario_id    TEXT NOT NULL REFERENCES scenarios(id),
  rubric_version INTEGER NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('created','topic_done','processing','done','error')),
  topic          TEXT,
  error_message  TEXT,
  topic_clip_path TEXT,                     -- temp files, deleted after use / on DELETE / by sweeper
  larp_clip_path  TEXT,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS transcripts (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  phase      TEXT NOT NULL CHECK (phase IN ('topic','larp')),
  text       TEXT NOT NULL,
  PRIMARY KEY (session_id, phase)
);

CREATE TABLE IF NOT EXISTS claim_checks (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  claim_id   TEXT NOT NULL,
  claim      TEXT NOT NULL,
  quote      TEXT,
  type       TEXT NOT NULL,
  verdict    TEXT NOT NULL,
  confidence REAL NOT NULL,
  correction TEXT,
  rationale  TEXT,
  model      TEXT,
  escalated  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_claim_checks_session ON claim_checks(session_id);

CREATE TABLE IF NOT EXISTS reports (
  session_id     TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  scenario_id    TEXT NOT NULL,
  topic          TEXT,
  created_at     TEXT NOT NULL,
  rubric_version INTEGER NOT NULL,
  bluff_score    REAL NOT NULL,
  verdict        TEXT NOT NULL,
  confidence     REAL NOT NULL,
  access         TEXT NOT NULL CHECK (access IN ('granted','denied')),
  review_line    TEXT NOT NULL,
  report_json    TEXT NOT NULL              -- full Report (see contracts/game-api.md)
);
CREATE INDEX IF NOT EXISTS idx_reports_created ON reports(created_at);
