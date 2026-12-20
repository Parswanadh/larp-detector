// Retention purge (PRD §9): delete entries older than retention_days plus
// their photo files. Testable function; hourly unref'd timer when started.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function purgeExpired(db, { nowMs, retentionDays = 180, photosDir, removeFile } = {}) {
  const now = Number(nowMs ?? Date.now());
  const days = Number.isFinite(Number(retentionDays)) ? Number(retentionDays) : 180;
  const cutoff = new Date(now - days * 24 * 3600 * 1000).toISOString();
  let rows = [];
  try { rows = db.prepare('SELECT id, photo_path FROM hof_entries WHERE created_at < ?').all(cutoff); } catch { return { purged: 0, files: 0 }; }
  let files = 0;
  const rmFile = removeFile || ((p) => rm(p, { force: true }));
  for (const r of rows) {
    if (r.photo_path && photosDir) {
      const safe = String(r.photo_path).split(/[\\/]/).pop();
      try { await rmFile(join(photosDir, safe)); files += 1; } catch {}
    }
  }
  if (rows.length) {
    try { db.prepare('DELETE FROM hof_entries WHERE created_at < ?').run(cutoff); } catch {}
  }
  return { purged: rows.length, files };
}

export function startRetentionJob(db, opts = {}) {
  const intervalMs = opts.intervalMs ?? 3600_000;
  let stopped = false;
  const run = () => {
    if (stopped) return;
    Promise.resolve()
      .then(() => purgeExpired(db, opts))
      .catch(() => {});
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return { stop() { stopped = true; clearInterval(timer); }, timer, run };
}
