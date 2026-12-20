// Ranking + boards (PRD §4): dense rank, score DESC / created_at ASC,
// boards alltime(cap)/week(7d)/today(24h), 5s in-memory cache, cursor paging.

export const BOARDS = ['alltime', 'week', 'today'];

export function encodeCursor(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}
export function decodeCursor(s) {
  if (typeof s !== 'string' || !s || s.length > 512) return null;
  try {
    const o = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    if (!o || typeof o !== 'object') return null;
    if (typeof o.score !== 'number' || typeof o.created_at !== 'string' || typeof o.id !== 'string') return null;
    if (Number.isNaN(Date.parse(o.created_at))) return null;
    if (!/^[A-Za-z0-9_-]+$/.test(o.id)) return null;
    return o;
  } catch { return null; }
}
export function decodeAdminCursor(s) {
  if (typeof s !== 'string' || !s || s.length > 512) return null;
  try {
    const o = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    if (!o || typeof o.created_at !== 'string' || typeof o.id !== 'string') return null;
    if (Number.isNaN(Date.parse(o.created_at))) return null;
    return o;
  } catch { return null; }
}

export function boardCutoff(board, nowMs) {
  if (board === 'week') return new Date(nowMs - 7 * 24 * 3600 * 1000).toISOString();
  if (board === 'today') return new Date(nowMs - 24 * 3600 * 1000).toISOString();
  return null;
}

export function publicEntry(row, { rank } = {}) {
  return {
    id: row.id,
    rank: rank ?? null,
    display_name: row.display_name,
    topic: row.topic || '',
    score: row.score,
    required: row.required,
    review_line: row.review_line || '',
    photo_url: row.photo_path ? `/api/hof/photos/${row.id}.jpg` : null,
    avatar_seed: row.avatar_seed || row.id,
    scenario: { id: row.scenario_id || null, name: row.scenario_name || row.scenario_id || '' },
    is_seed: row.is_seed === 1,
    created_at: row.created_at,
  };
}

/** Dense rank for a hypothetical score among approved entries. */
export function rankEstimate(db, score) {
  try {
    const r = db.prepare("SELECT COUNT(DISTINCT score) AS n FROM hof_entries WHERE status='approved' AND score > ?").get(Number(score));
    return (r?.n ?? 0) + 1;
  } catch { return null; }
}

export class BoardCache {
  constructor({ ttlMs = 5000, nowFn = () => Date.now() } = {}) {
    this.ttlMs = ttlMs; this.nowFn = nowFn; this.map = new Map();
  }
  get(key) {
    const e = this.map.get(key);
    if (!e) return null;
    if (e.expires <= this.nowFn()) { this.map.delete(key); return null; }
    return e.value;
  }
  set(key, value) {
    if (this.map.size >= 64) { const k = this.map.keys().next().value; if (k !== undefined) this.map.delete(k); }
    this.map.set(key, { value, expires: this.nowFn() + this.ttlMs });
  }
  invalidate() { this.map.clear(); }
}

/**
 * Fetch one board page. Returns {entries (public), total, updated_at, next_cursor}.
 * total = entries on the board (approved, within cap for alltime).
 */
export function fetchBoard(db, { board = 'alltime', limit = 50, cursor = null, nowMs, boardSize = 500 } = {}) {
  if (!BOARDS.includes(board)) throw Object.assign(new Error('invalid board'), { code: 'bad_board' });
  const now = Number(nowMs ?? Date.now());
  const cap = board === 'alltime' ? Math.min(500, Math.max(1, Number(boardSize) || 500)) : Number.POSITIVE_INFINITY;
  const cutoff = boardCutoff(board, now);
  const where = ["status='approved'"];
  const params = [];
  if (cutoff) { where.push('created_at >= ?'); params.push(cutoff); }
  const whereSql = where.join(' AND ');
  let total = 0;
  try { total = db.prepare(`SELECT COUNT(*) AS n FROM hof_entries WHERE ${whereSql}`).get(...params).n; } catch { total = 0; }
  if (board === 'alltime') total = Math.min(total, cap);
  let updated_at = null;
  try {
    const r = db.prepare(`SELECT MAX(COALESCE(approved_at, created_at)) AS u FROM hof_entries WHERE ${whereSql}`).get(...params);
    updated_at = r?.u || null;
  } catch {}

  const cur = cursor ? decodeCursor(cursor) : null;
  if (cursor && !cur) throw Object.assign(new Error('invalid cursor'), { code: 'bad_cursor' });
  const qParams = [...params];
  let cursorSql = '';
  if (cur) {
    cursorSql = ' AND (score < ? OR (score = ? AND (created_at > ? OR (created_at = ? AND id > ?))))';
    qParams.push(cur.score, cur.score, cur.created_at, cur.created_at, cur.id);
  }
  // Fetch window: for alltime we must enforce the cap offset-free (cursor walks the capped set).
  // Simplest correct approach: fetch at most cap(+1) rows from the start when no cursor is
  // cheap enough at these sizes (<=500), then slice by cursor in SQL as above with LIMIT cap.
  const fetchLimit = board === 'alltime' ? cap + 1 : limit + 1;
  let rows = [];
  // Dense rank must be board-global, not page-local: rank = 1 + (#distinct
  // approved scores strictly greater than this row's score on this board).
  const rankSubWhere = cutoff ? "s.status='approved' AND s.created_at >= ? AND s.score > hof_entries.score" : "s.status='approved' AND s.score > hof_entries.score";
  const rankParams = cutoff ? [cutoff] : [];
  try {
    rows = db.prepare(`SELECT *, (SELECT COUNT(DISTINCT score) FROM hof_entries s WHERE ${rankSubWhere}) + 1 AS _rank
      FROM hof_entries WHERE ${whereSql}${cursorSql}
      ORDER BY score DESC, created_at ASC, id ASC LIMIT ?`).all(...rankParams, ...qParams, fetchLimit);
  } catch {
    rows = db.prepare(`SELECT * FROM hof_entries WHERE ${whereSql}${cursorSql} ORDER BY score DESC, created_at ASC, id ASC LIMIT ?`)
      .all(...qParams, fetchLimit).map((r) => ({ ...r, _rank: null }));
  }
  let lastScore = null; let rankCounter = 0;
  const entries = rows.map((r) => {
    let rank = r._rank;
    if (rank == null) { if (r.score !== lastScore) { rankCounter += 1; lastScore = r.score; } rank = rankCounter; }
    else { lastScore = r.score; }
    return publicEntry(r, { rank: Number(rank) });
  });
  let pageEntries = entries;
  let next_cursor = null;
  if (board === 'alltime') {
    // rows beyond cap are dropped; next_cursor only within cap.
    const cappedTotalSeen = entries.length;
    pageEntries = entries.slice(0, Math.min(limit, cap));
    if (cur) { /* entries already start after cursor */ }
    // Determine if more capped entries remain after this page.
    const remainingInCap = cappedTotalSeen - pageEntries.length;
    const hasMore = remainingInCap > 0 || entries.length > cap;
    if (hasMore && pageEntries.length) {
      const last = pageEntries[pageEntries.length - 1];
      const rawLast = rows[pageEntries.length - 1];
      next_cursor = encodeCursor({ score: rawLast.score, created_at: rawLast.created_at, id: rawLast.id });
    }
  } else {
    if (entries.length > limit) {
      pageEntries = entries.slice(0, limit);
      const rawLast = rows[limit - 1];
      next_cursor = encodeCursor({ score: rawLast.score, created_at: rawLast.created_at, id: rawLast.id });
    }
  }
  // For alltime with a cursor, cap means: position offset must not exceed cap.
  // Count rows before cursor to enforce it cheaply:
  if (board === 'alltime' && cur) {
    try {
      const before = db.prepare(`SELECT COUNT(*) AS n FROM hof_entries WHERE status='approved' AND (score > ? OR (score = ? AND (created_at < ? OR (created_at = ? AND id <= ?))))`)
        .get(cur.score, cur.score, cur.created_at, cur.created_at, cur.id).n;
      if (before >= cap) { pageEntries = []; next_cursor = null; }
    } catch {}
  }
  return { board, entries: pageEntries, total, updated_at, next_cursor };
}
