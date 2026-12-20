-- SQLite (node:sqlite). Owned by the integrator; change only via PR to contracts/.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS rules (
  id          TEXT PRIMARY KEY,                       -- slug, immutable
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category    TEXT NOT NULL CHECK (category IN ('content','delivery','video')),
  signal      TEXT NOT NULL CHECK (signal IN ('transcript','audio','video')),
  weight      INTEGER NOT NULL CHECK (weight BETWEEN 1 AND 100),
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  builtin     INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0,1)),
  prompt      TEXT NOT NULL,                          -- scoring instruction given to the judge model
  created_at  TEXT NOT NULL,                          -- ISO-8601 UTC
  updated_at  TEXT NOT NULL
);

-- Every rubric change appends an immutable snapshot, so any past score can be
-- traced to the exact rules that produced it.
CREATE TABLE IF NOT EXISTS rubric_versions (
  version       INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at    TEXT NOT NULL,
  change        TEXT NOT NULL,                        -- e.g. "create rule x", "update rule y", "seed"
  snapshot_json TEXT NOT NULL                         -- JSON array of all Rule objects at that moment
);

-- Runtime agents write notes per participant profile before any context compaction.
CREATE TABLE IF NOT EXISTS agent_notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  profile_id TEXT NOT NULL,
  session_id TEXT,
  agent      TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('observation','progress','pre_compaction','final')),
  note       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_notes_profile ON agent_notes(profile_id, created_at);
