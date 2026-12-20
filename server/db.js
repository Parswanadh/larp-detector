// SQLite access (node:sqlite). Schema lives in contracts/db.sql and is executed at startup.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SCHEMA_PATH = resolve(REPO_ROOT, 'contracts', 'db.sql');
export const DEFAULT_RULES_PATH = resolve(REPO_ROOT, 'contracts', 'default-rules.json');
export const DEFAULT_DB_PATH = resolve(REPO_ROOT, 'data', 'larp.sqlite');

export function openDatabase(dbPath = DEFAULT_DB_PATH) {
  if (dbPath !== ':memory:') {
    const abs = resolve(dbPath);
    mkdirSync(dirname(abs), { recursive: true });
    dbPath = abs;
  }
  const db = new DatabaseSync(dbPath);
  db.exec(readFileSync(SCHEMA_PATH, 'utf8'));
  return db;
}

/** Built-in rules as shipped in contracts/default-rules.json (read fresh each call). */
export function loadDefaultRules() {
  const parsed = JSON.parse(readFileSync(DEFAULT_RULES_PATH, 'utf8'));
  return parsed.rules;
}

/** Run fn inside a single IMMEDIATE transaction; rolls back if fn throws. */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* already rolled back */
    }
    throw err;
  }
}

export const nowIso = () => new Date().toISOString();
