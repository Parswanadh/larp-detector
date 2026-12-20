// Retention purge (PRD §9 + §16.2): approved entries live retention_days
// (default 180); pending 14 d; rejected 7 d; removed retention_days;
// hof_audit kept 365 d; ip_hash NULLed after 30 d (daily-rotated, §16.5).
// Testable function; hourly unref'd timer when started via startRetentionJob.
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

const DAY = 24 * 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

export async function purgeExpired(db, { nowMs, retentionDays = 180, photosDir, removeFile } = {}) {
  const now = Number(typeof nowMs === 'function' ? nowMs() : (nowMs ?? Date.now()));
  const daysVal = typeof retentionDays === 'function' ? retentionDays() : retentionDays;
  const days = Number.isFinite(Number(daysVal)) ? Number(daysVal) : 180;
  const rmFile = removeFile || ((p) => rm(p, { force: true }));

  // ip_hash nulling (30 d) — before deletion so surviving rows lose the hash.
  let ipNulled = 0;
  try {
    const r = db.prepare('UPDATE hof_entries SET ip_hash=NULL WHERE ip_hash IS NOT NULL AND created_at < ?').run(iso(now - 30 * DAY));
    ipNulled = r?.changes ?? 0;
  } catch {}

  const clauses = [
    // [status, timestamp expr, cutoff]
    ['approved', 'COALESCE(approved_at, created_at)', iso(now - days * DAY)],
    ['pending', 'created_at', iso(now - 14 * DAY)],
    ['rejected', 'COALESCE(removed_at, created_at)', iso(now - 7 * DAY)],
    ['removed', 'COALESCE(removed_at, created_at)', iso(now - days * DAY)],
  ];
  let purged = 0; let files = 0;
  for (const [status, expr, cutoff] of clauses) {
    let rows = [];
    try { rows = db.prepare(`SELECT id, photo_path FROM hof_entries WHERE status=? AND ${expr} < ?`).all(status, cutoff); } catch { continue; }
    for (const r of rows) {
      if (r.photo_path && photosDir) {
        const safe = String(r.photo_path).split(/[\\/]/).pop();
        try { await rmFile(join(photosDir, safe)); files += 1; } catch {}
      }
    }
    if (rows.length) {
      try {
        const d = db.prepare(`DELETE FROM hof_entries WHERE status=? AND ${expr} < ?`).run(status, cutoff);
        purged += d?.changes ?? rows.length;
      } catch {}
    }
  }
  // Audit log: 365 days, {at, actor, action, entry_id, reason} only (no names).
  let auditPurged = 0;
  try {
    const r = db.prepare('DELETE FROM hof_audit WHERE at < ?').run(iso(now - 365 * DAY));
    auditPurged = r?.changes ?? 0;
  } catch {}
  return { purged, files, ip_nulled: ipNulled, audit_purged: auditPurged };
}

export function startRetentionJob(db, opts = {}) {
  const intervalMs = opts.intervalMs ?? 3600_000;
  let stopped = false;
  const run = () => {
    if (stopped) return;
    Promise.resolve()
      .then(() => purgeExpired(db, opts))
      .then((r) => { if (opts.onPurge) opts.onPurge(r); })
      .catch(() => {});
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref?.();
  return { stop() { stopped = true; clearInterval(timer); }, timer, run };
}
