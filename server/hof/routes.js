// Hall of Fame routes (PRD §6) — separately mounted handler like server/rules/routes.js.
// Behind HOF_ENABLED (env OR admin setting): disabled => every HoF route 404
// and no HoF table is touched. Mounted in server/index.js after the game handler.
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError, discardBody, notFound, sendJson, unauthorized, validationFailed } from '../rules/http.js';
import { isAuthorized } from '../auth.js';
import { RateLimiter, clientIp, createAuthFailureLimiter } from '../game/limits.js';
import { record as recordLatency } from '../voice/metrics.js';
import {
  audit, ensureHofDb, getHofPlayer, getHofSettings, hofSetting, imageModerationEnabled, isHofEnabled, setHofSetting, sha256Hex,
} from './db.js';
import { sanitizePlayerName, MYSTERY_NAME } from './name.js';
import {
  checkEligibility, claimHashForSession, computeResultScore, dailyIpHash, resolveClaimSecret, verifyClaim,
} from './eligibility.js';
import { BoardCache, BOARDS, decodeAdminCursor, encodeCursor, fetchBoard, publicEntry, rankEstimate } from './ranking.js';
import { purgeExpired, startRetentionJob } from './retention.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (d) => validationFailed(d);
const MAX_PHOTO_BYTES = 400 * 1024;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const SEED_NAMES = ['Priya', 'Marco', 'Yuki', 'Aisha', 'Lars', 'Zoe', 'Omar', 'Ines', 'Kenji', 'Freya', 'Diego', 'Mei', 'Tomasz', 'Anya', 'Ravi', 'Sana'];
const SEED_TOPICS = ['quantum computing', 'sourdough baking', 'deep-sea diving', 'jazz history', 'urban gardening', 'chess openings', 'volcanoes', 'train travel', 'fermentation', 'lighthouse keeping'];
const SEED_LINES = [
  'You LARPed that like you lived it. Doors are open.',
  'Specific, concrete details throughout — rope lifts.',
  'Cold open, warm finish. The bouncer is impressed.',
  'You knew the topic inside out. Stride in.',
];

function decodeSeg(s) { try { return decodeURIComponent(s); } catch { throw notFound(); } }

async function readJson(req, { required = true } = {}) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new ApiError(413, 'payload_too_large', 'Request body too large'); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) { if (required) throw bad([{ field: '(body)', message: 'JSON object body required' }]); return {}; }
  let p; try { p = JSON.parse(raw); } catch { throw bad([{ field: '(body)', message: 'invalid JSON' }]); }
  if (!isObj(p)) throw bad([{ field: '(body)', message: 'must be a JSON object' }]);
  return p;
}
async function readRawLimited(req, max) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > max) throw new ApiError(413, 'payload_too_large', 'Request body too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}

function csvCell(v) {
  let s = String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001f\u007f]/g, ' ');
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[",]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}
export function toCsv(rows, columns) {
  const lines = [columns.map(csvCell).join(',')];
  for (const r of rows) lines.push(columns.map((c) => csvCell(r[c])).join(','));
  return lines.join('\r\n') + '\r\n';
}
export { csvCell };

export function createHofHandler(opts = {}) {
  const { db, adminToken } = opts;
  const nowFn = opts.now || (() => Date.now());
  const enabledOpt = typeof opts.enabled === 'boolean' ? { enabled: opts.enabled } : {};
  const isEnabled = () => isHofEnabled(db, enabledOpt);
  // Touch tables only when enabled.
  if (isEnabled()) { try { ensureHofDb(db); } catch {} }

  const photosDir = opts.photosDir || process.env.HOF_PHOTOS_DIR || join(process.cwd(), 'data', 'hof', 'photos');
  const secret = () => resolveClaimSecret({ secret: opts.secret, secretDir: opts.secretDir, dataDir: opts.dataDir });
  const cache = new BoardCache({ nowFn: () => nowFn() });
  const listLimiter = new RateLimiter(opts.listRateLimit || { limit: Number(process.env.HOF_LIST_RATE_LIMIT) || 120, windowMs: 60_000 });
  listLimiter.start(60000);
  const entryLimiter = new RateLimiter(opts.entryRateLimit || { limit: Number(process.env.HOF_ENTRY_RATE_LIMIT) || 5, windowMs: 3600_000 });
  entryLimiter.start(60000);
  const generalLimiter = new RateLimiter(opts.rateLimit || { limit: 120, windowMs: 60_000 });
  generalLimiter.start(60000);
  const authLimiter = opts.authFailureLimiter || createAuthFailureLimiter();

  let retention = null;
  const startRetention = () => {
    if (retention || !isEnabled()) return;
    try {
      retention = startRetentionJob(db, {
        photosDir,
        // re-read now/settings on every hourly run (testable purge function)
        nowMs: () => nowFn(),
        retentionDays: () => getHofSettings(db).retention_days,
        intervalMs: opts.retentionIntervalMs ?? 3600_000,
      });
    } catch {}
  };
  startRetention();

  const CORS_SAME = '__same_origin_only__';
  const corsOrigins = opts.corsOrigins ?? process.env.CORS_ORIGINS ?? '';
  const sameHost = (req, origin) => {
    try {
      const oh = new URL(origin).host.toLowerCase();
      const xfh = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase();
      return oh === xfh || oh === String(req.headers.host || '').trim().toLowerCase();
    } catch { return false; }
  };
  const corsList = (!corsOrigins || corsOrigins === CORS_SAME) ? [] : String(corsOrigins).split(',').map((s) => s.trim()).filter(Boolean);
  const originAllowed = (req) => {
    const o = req.headers.origin; if (!o) return true;
    if (corsOrigins === CORS_SAME) return sameHost(req, o);
    if (!corsList.length) return true;
    return corsList.includes(o) || sameHost(req, o);
  };
  const setCors = (req, res, admin = false) => {
    let acao = '*';
    if (corsOrigins === CORS_SAME) { const o = req.headers.origin; acao = (o && sameHost(req, o)) ? o : ''; }
    else if (corsList.length) { const o = req.headers.origin; acao = o ? (originAllowed(req) ? o : '') : corsList[0]; }
    if (acao) res.setHeader('Access-Control-Allow-Origin', acao);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', admin ? 'Content-Type, Authorization' : 'Content-Type, Authorization, X-Owner-Token');
    res.setHeader('Vary', 'Origin');
  };
  const checkOrigin = async (req, res, admin) => {
    setCors(req, res, admin);
    if (['POST', 'PUT', 'DELETE'].includes(req.method) && (corsList.length || corsOrigins === CORS_SAME) && req.headers.origin && !originAllowed(req)) {
      await discardBody(req).catch(() => {});
      throw new ApiError(403, 'origin_not_allowed', 'Origin not allowed');
    }
  };
  async function adminGate(req, res) {
    const ip = clientIp(req);
    const lock = authLimiter.check(ip);
    if (!lock.ok) { res.setHeader('Retry-After', String(lock.retryAfter)); await discardBody(req).catch(() => {}); throw new ApiError(429, 'rate_limited', 'Too many failed attempts'); }
    if (!isAuthorized(req, adminToken)) {
      const f = authLimiter.recordFailure(ip);
      await discardBody(req).catch(() => {});
      if (!f.ok) { res.setHeader('Retry-After', String(f.retryAfter)); throw new ApiError(429, 'rate_limited', 'Too many failed attempts'); }
      throw unauthorized();
    }
    authLimiter.reset(ip);
  }
  const rateLimited = async (req, res, limiter) => {
    const rl = limiter.check(clientIp(req));
    if (!rl.ok) { res.setHeader('Retry-After', String(rl.retryAfter)); await discardBody(req).catch(() => {}); throw new ApiError(429, 'rate_limited', 'Too many requests'); }
  };
  const nowIso = () => new Date(nowFn()).toISOString();
  const settings = () => getHofSettings(db);
  const invalidate = () => cache.invalidate();

  function sessionVerdict(sessionId) {
    const session = db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId);
    if (!session) return { session: null };
    const rep = db.prepare('SELECT * FROM reports WHERE session_id=?').get(sessionId);
    let rj = {};
    if (rep?.report_json) { try { rj = JSON.parse(rep.report_json); } catch {} }
    const bluff = Number(rj.bluff_score ?? rep?.bluff_score ?? 100);
    const th = Number(rj.threshold ?? 50);
    const computed = computeResultScore({ access: rep?.access, bluffScore: bluff, threshold: th, report: rj });
    return { session, rep, rj, ...computed, access: rep?.access };
  }

  function ownerTokenOk(row, presented) {
    if (!presented || !row.owner_token_hash) return false;
    const a = Buffer.from(sha256Hex(presented), 'hex');
    const b = Buffer.from(String(row.owner_token_hash), 'hex');
    return a.length === b.length && timingSafeEqual(a, b);
  }
  const presentedOwner = (req) => String(req.headers['x-owner-token'] || '');

  async function deletePhotoFile(row) {
    if (!row?.photo_path) return;
    const safe = String(row.photo_path).split(/[\\/]/).pop();
    if (!/^[a-f0-9]{64}\.jpg$/i.test(safe)) return;
    try { await rm(join(photosDir, safe), { force: true }); } catch {}
  }

  async function resolvePhotoProcessor() {
    if (typeof opts.processPhoto === 'function') return opts.processPhoto;
    if (typeof opts.deps?.processPhoto === 'function') return opts.deps.processPhoto;
    try {
      const m = await import('./photo.js');
      if (typeof m.processPhoto === 'function') return m.processPhoto;
      if (typeof m.default === 'function') return m.default;
    } catch {}
    return null;
  }

  function adminEntry(row) {
    // Masked: no claim_hash / owner_token_hash / ip_hash / photo_path ever leaves.
    const base = publicEntry(row, {});
    return {
      ...base,
      status: row.status,
      photo_thumb_url: row.photo_path ? `/api/hof/photos/${row.id}.jpg` : null,
      approved_at: row.approved_at || null,
      removed_at: row.removed_at || null,
      remove_reason: row.remove_reason || null,
      consent: safeParse(row.consent_json),
    };
  }
  function safeParse(s) { try { const o = JSON.parse(s || '{}'); return isObj(o) ? o : {}; } catch { return {}; } }

  async function handle(req, res, pathname, urlObj) {
    const method = req.method;
    const parts = pathname.split('/').filter(Boolean).map(decodeSeg); // ['api', ...]
    const rest = parts.slice(1);
    const isHof = rest[0] === 'hof' || (rest[0] === 'admin' && rest[1] === 'hof');
    if (!isHof) return false;
    if (!isEnabled()) { await discardBody(req).catch(() => {}); throw notFound(); }
    try { ensureHofDb(db); } catch {}
    const url = urlObj || new URL(req.url, 'http://localhost');
    const isAdmin = rest[0] === 'admin';

    if (method === 'OPTIONS') {
      setCors(req, res, isAdmin); res.writeHead(204); res.end(); return true;
    }
    if (!isAdmin) await checkOrigin(req, res, false); else await checkOrigin(req, res, true);

    // ---------------- player ----------------
    if (!isAdmin) {
      // GET /api/hof/stats (before /:id)
      if (method === 'GET' && rest.length === 2 && rest[1] === 'stats') {
        await rateLimited(req, res, generalLimiter);
        let total = 0, today = 0, top = null;
        try {
          total = db.prepare("SELECT COUNT(*) n FROM hof_entries WHERE status='approved' AND is_seed=0").get().n;
          const cutoff = new Date(nowFn() - 24 * 3600 * 1000).toISOString();
          today = db.prepare("SELECT COUNT(*) n FROM hof_entries WHERE status='approved' AND is_seed=0 AND created_at >= ?").get(cutoff).n;
          top = db.prepare("SELECT MAX(score) m FROM hof_entries WHERE status='approved' AND is_seed=0").get()?.m ?? null;
        } catch {}
        const s = settings();
        return sendJson(res, 200, {
          total, today, top_score: top, enabled: isEnabled(),
          retention_days: s.retention_days,
          image_moderation: typeof opts.imageModeration === 'boolean' ? opts.imageModeration : imageModerationEnabled(),
          photos_enabled: s.photos_enabled,
          contact: s.contact,
        });
      }
      // GET /api/hof/photos/:id.jpg
      if (method === 'GET' && rest.length === 3 && rest[1] === 'photos') {
        const m = /^([A-Za-z0-9_-]+)\.jpg$/.exec(rest[2]);
        if (!m) throw notFound();
        if (!settings().photos_enabled) throw new ApiError(403, 'forbidden', 'Photos are disabled');
        const row = db.prepare('SELECT * FROM hof_entries WHERE id=?').get(m[1]);
        const adminOk = row && row.status !== 'approved' && isAuthorized(req, adminToken);
        if (!row || (row.status !== 'approved' && !adminOk)) throw notFound();
        if (!row.photo_path || !/^[a-f0-9]{64}\.jpg$/i.test(String(row.photo_path))) throw notFound();
        const sha = String(row.photo_sha256 || '').toLowerCase();
        let data;
        try { data = await readFile(join(photosDir, String(row.photo_path).split(/[\\/]/).pop())); }
        catch { throw notFound(); }
        const etag = `"${/^[a-f0-9]{64}$/.test(sha) ? sha : createHash('sha256').update(data).digest('hex')}"`;
        res.setHeader('Cache-Control', 'public, max-age=300'); // §16.4: content-hash path, NOT immutable
        res.setHeader('ETag', etag);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Type', 'image/jpeg');
        if (String(req.headers['if-none-match'] || '') === etag) { res.writeHead(304); res.end(); return true; }
        res.writeHead(200, { 'Content-Length': String(data.length) });
        res.end(data);
        return true;
      }
      // GET /api/hof?board=&limit=&cursor=
      if (method === 'GET' && rest.length === 1) {
        const t0 = nowFn();
        await rateLimited(req, res, listLimiter);
        const board = url.searchParams.get('board') || 'alltime';
        if (!BOARDS.includes(board)) throw bad([{ field: 'board', message: 'must be alltime, week or today' }]);
        let limit = 50;
        if (url.searchParams.has('limit')) {
          const raw = url.searchParams.get('limit');
          if (!/^\d+$/.test(raw)) throw bad([{ field: 'limit', message: 'must be an integer 1-100' }]);
          limit = Number(raw); if (limit < 1 || limit > 100) throw bad([{ field: 'limit', message: 'must be 1-100' }]);
        }
        const cursor = url.searchParams.get('cursor') || null;
        const s = settings();
        const key = `${board}|${limit}|${cursor || ''}|${s.board_size}`;
        let payload = cache.get(key);
        if (!payload) {
          try { payload = fetchBoard(db, { board, limit, cursor, nowMs: nowFn(), boardSize: s.board_size }); }
          catch (e) { if (e.code === 'bad_cursor') throw bad([{ field: 'cursor', message: 'invalid cursor' }]); throw e; }
          cache.set(key, payload);
        }
        const body = { board: payload.board, entries: payload.entries, total: payload.total, updated_at: payload.updated_at, next_cursor: payload.next_cursor };
        const etag = `"${createHash('sha256').update(JSON.stringify(body)).digest('hex')}"`;
        res.setHeader('Cache-Control', 'public, max-age=10');
        res.setHeader('ETag', etag);
        recordLatency('hof_list', Math.max(0, nowFn() - t0));
        if (String(req.headers['if-none-match'] || '') === etag) { res.writeHead(304); res.end(); return true; }
        return sendJson(res, 200, body);
      }
      // GET /api/hof/:id
      if (method === 'GET' && rest.length === 2) {
        await rateLimited(req, res, generalLimiter);
        const row = db.prepare("SELECT * FROM hof_entries WHERE id=? AND status='approved'").get(rest[1]);
        if (!row) throw notFound();
        // Dense rank = 1 + distinct approved scores above this score.
        return sendJson(res, 200, publicEntry(row, { rank: rankEstimate(db, row.score) }));
      }
      // POST /api/hof/entries
      if (method === 'POST' && rest.length === 2 && rest[1] === 'entries') {
        const t0 = nowFn();
        await rateLimited(req, res, entryLimiter);
        const body = await readJson(req);
        for (const k of Object.keys(body)) if (!['session_id', 'claim', 'display_name', 'consent'].includes(k)) throw bad([{ field: k, message: 'unknown field' }]);
        if (typeof body.session_id !== 'string' || !body.session_id) throw bad([{ field: 'session_id', message: 'must be a non-empty string' }]);
        if (typeof body.claim !== 'string' || !body.claim) throw bad([{ field: 'claim', message: 'must be a non-empty string' }]);
        if (body.display_name !== undefined && body.display_name !== null && typeof body.display_name !== 'string') throw bad([{ field: 'display_name', message: 'must be a string' }]);
        if (!isObj(body.consent)) throw bad([{ field: 'consent', message: 'consent is required' }]);
        for (const k of Object.keys(body.consent)) if (!['display', 'photo', 'age18'].includes(k)) throw bad([{ field: `consent.${k}`, message: 'unknown field' }]);
        if (body.consent.display !== true) throw bad([{ field: 'consent.display', message: 'consent.display must be true' }]);
        for (const k of ['photo', 'age18']) if (body.consent[k] !== undefined && typeof body.consent[k] !== 'boolean') throw bad([{ field: `consent.${k}`, message: 'must be a boolean' }]);
        const wantPhoto = body.consent.photo === true;
        const age18 = body.consent.age18 === true;
        // §16.1: age18 true iff a photo will be uploaded (400 per field)
        if (wantPhoto && !age18) throw bad([{ field: 'consent.age18', message: 'age18 consent is required for a photo' }]);
        if (!wantPhoto && age18) throw bad([{ field: 'consent.age18', message: 'age18 consent is only for photo entries' }]);

        const s = settings();
        const sec = secret();
        const claimHash = claimHashForSession(sec, body.session_id);
        if (db.prepare('SELECT id FROM hof_entries WHERE claim_hash=?').get(claimHash)) {
          throw new ApiError(409, 'already_claimed', 'This session is already on the Hall of Fame');
        }
        const v = sessionVerdict(body.session_id);
        if (!v.session || !v.rep) throw new ApiError(403, 'not_eligible', 'Not eligible for the Hall of Fame');
        const elig = checkEligibility({
          session: v.session, access: v.access, score: v.score, required: v.required,
          decision_reason: v.decision_reason, report: v.rj, effectiveMinScore: s.min_score, nowMs: nowFn(),
        });
        if (!elig.eligible) throw new ApiError(403, 'not_eligible', 'Not eligible for the Hall of Fame');
        const ver = verifyClaim({ sessionId: body.session_id, score: v.score, claim: body.claim, secret: sec, nowMs: nowFn() });
        if (!ver.ok) throw new ApiError(403, 'not_eligible', 'Invalid or expired claim');
        // per-IP daily cap (soft)
        const ipHash = dailyIpHash(sec, clientIp(req), nowFn()); // §16.5 daily-rotated HMAC
        const dayCutoff = new Date(nowFn() - 24 * 3600 * 1000).toISOString();
        const todayCount = db.prepare('SELECT COUNT(*) n FROM hof_entries WHERE ip_hash=? AND is_seed=0 AND created_at>=?').get(ipHash, dayCutoff).n;
        if (todayCount >= s.per_ip_daily_cap) { res.setHeader('Retry-After', '3600'); throw new ApiError(429, 'rate_limited', 'Daily Hall of Fame limit reached'); }

        let displayName;
        let nameFlag = null;
        if (typeof body.display_name === 'string' && body.display_name.trim()) {
          nameFlag = sanitizePlayerName(body.display_name, { blocklist: s.name_blocklist });
          displayName = nameFlag.name;
        } else {
          const p = getHofPlayer(db, body.session_id);
          displayName = p?.name || MYSTERY_NAME;
          nameFlag = { flagged: !!p?.flagged, blocked: displayName === MYSTERY_NAME };
        }
        let scenarioName = v.session.scenario_id;
        try { const sc = db.prepare('SELECT name FROM scenarios WHERE id=?').get(v.session.scenario_id); if (sc?.name) scenarioName = sc.name; } catch {}
        const status = (!wantPhoto && s.auto_approve_text && !nameFlag.flagged)
          ? 'approved'
          : (s.photo_review === 'auto' && !nameFlag.flagged ? 'approved' : 'pending');
        const entryId = randomBytes(16).toString('base64url');
        const ownerToken = randomBytes(32).toString('base64url');
        const ts = nowIso();
        const avatarSeed = `a-${createHash('sha256').update(`${displayName}.${claimHash}`).digest('hex').slice(0, 16)}`;
        const topic = String(v.rj.topic || v.session.topic || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
        const review = String(v.rep.review_line || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
        db.prepare(`INSERT INTO hof_entries(id,claim_hash,display_name,topic,score,required,review_line,scenario_id,scenario_name,avatar_seed,status,is_seed,owner_token_hash,consent_json,ip_hash,created_at,approved_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(entryId, claimHash, displayName, topic, v.score, v.required, review, v.session.scenario_id, scenarioName,
            avatarSeed, status, 0, sha256Hex(ownerToken),
            JSON.stringify({ display: true, photo: wantPhoto, age18 }), ipHash, ts, status === 'approved' ? ts : null);
        audit(db, { actor: 'player', action: 'entry_created', entryId, at: ts });
        invalidate();
        recordLatency('hof_entry', Math.max(0, nowFn() - t0));
        return sendJson(res, 201, {
          entry_id: entryId,
          status,
          rank_estimate: rankEstimate(db, v.score),
          owner_token: ownerToken,
          photo_upload: wantPhoto,
        });
      }
      // POST /api/hof/entries/:id/photo
      if (method === 'POST' && rest.length === 4 && rest[1] === 'entries' && rest[3] === 'photo') {
        const t0 = nowFn();
        const row = db.prepare('SELECT * FROM hof_entries WHERE id=?').get(rest[2]);
        if (!row) { await discardBody(req).catch(() => {}); throw notFound(); }
        if (!ownerTokenOk(row, presentedOwner(req))) { await discardBody(req).catch(() => {}); throw new ApiError(403, 'forbidden', 'Owner token required'); }
        if (['removed', 'rejected'].includes(row.status)) { await discardBody(req).catch(() => {}); throw new ApiError(409, 'conflict', 'Entry is not accepting photos'); }
        if (!settings().photos_enabled) { await discardBody(req).catch(() => {}); throw new ApiError(403, 'forbidden', 'Photos are disabled'); }
        const consent = safeParse(row.consent_json);
        if (!(consent.photo === true && consent.age18 === true)) { await discardBody(req).catch(() => {}); throw new ApiError(403, 'forbidden', 'Photo consent is required'); }
        if ((row.photo_count || 0) >= 3) { await discardBody(req).catch(() => {}); res.setHeader('Retry-After', '3600'); throw new ApiError(429, 'rate_limited', 'Photo upload limit reached for this entry'); }
        const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (!PHOTO_TYPES.includes(ct)) { await discardBody(req).catch(() => {}); throw new ApiError(415, 'unsupported_media_type', 'Unsupported media type'); }
        const buf = await readRawLimited(req, MAX_PHOTO_BYTES);
        if (!buf.length) throw bad([{ field: '(body)', message: 'image body is required' }]);
        const proc = await resolvePhotoProcessor();
        if (!proc) throw new ApiError(503, 'photo_unavailable', 'Photo processing unavailable');
        let out;
        try { out = await proc(buf, { maxBytes: MAX_PHOTO_BYTES, contentType: ct }); }
        catch (e) {
          const code = String(e?.code || 'validation_failed');
          if (code === 'payload_too_large') throw new ApiError(413, 'payload_too_large', 'Photo too large');
          if (code === 'unsupported_media_type' || code === 'not_image' || code === 'invalid_image') throw new ApiError(415, 'unsupported_media_type', 'Unsupported media type');
          if (typeof e?.status === 'number' && e.status >= 400 && e.status < 500) throw new ApiError(e.status, code.length < 64 ? code : 'validation_failed', 'Invalid photo');
          throw bad([{ field: '(body)', message: 'invalid photo' }]);
        }
        const jpeg = out?.jpeg ? Buffer.from(out.jpeg) : null;
        const sha = String(out?.sha256 || '').toLowerCase();
        if (!jpeg || !jpeg.length || !/^[a-f0-9]{64}$/.test(sha)) throw new ApiError(500, 'internal_error', 'Internal server error');
        await mkdir(photosDir, { recursive: true, mode: 0o700 });
        const fname = `${sha}.jpg`;
        await writeFile(join(photosDir, fname), jpeg, { mode: 0o600 });
        if (row.photo_path && row.photo_path !== fname) await deletePhotoFile(row);
        const s = settings();
        const newStatus = s.photo_review === 'auto' ? (row.status === 'removed' ? row.status : 'approved') : 'pending';
        const ts = nowIso();
        db.prepare('UPDATE hof_entries SET photo_path=?, photo_sha256=?, photo_count=photo_count+1, status=?, approved_at=? WHERE id=?')
          .run(fname, sha, newStatus, newStatus === 'approved' ? (row.approved_at || ts) : row.approved_at, row.id);
        audit(db, { actor: 'owner', action: 'photo_uploaded', entryId: row.id, at: ts });
        invalidate();
        recordLatency('hof_photo', Math.max(0, nowFn() - t0));
        return sendJson(res, 200, { status: newStatus, photo_url: `/api/hof/photos/${row.id}.jpg` });
      }
      // DELETE /api/hof/entries/:id
      if (method === 'DELETE' && rest.length === 3 && rest[1] === 'entries') {
        const row = db.prepare('SELECT * FROM hof_entries WHERE id=?').get(rest[2]);
        if (!row) throw notFound();
        if (!ownerTokenOk(row, presentedOwner(req))) throw new ApiError(403, 'forbidden', 'Owner token required');
        await deletePhotoFile(row);
        db.prepare('DELETE FROM hof_entries WHERE id=?').run(row.id);
        audit(db, { actor: 'owner', action: 'entry_deleted', entryId: row.id, at: nowIso() });
        invalidate();
        res.writeHead(204); res.end(); return true;
      }
      throw notFound();
    }

    // ---------------- admin ----------------
    await adminGate(req, res);
    // /api/admin/hof/settings
    if (rest.length === 3 && rest[2] === 'settings') {
      if (method === 'GET') {
        const s = settings();
        return sendJson(res, 200, {
          enabled: s.enabled, min_score: s.min_score, board_size: s.board_size,
          photo_review: s.photo_review, auto_approve_text: s.auto_approve_text,
          retention_days: s.retention_days, per_ip_daily_cap: s.per_ip_daily_cap,
          name_blocklist: s.name_blocklist,
          photos_enabled: s.photos_enabled, persist_owner_token: s.persist_owner_token, contact: s.contact,
        });
      }
      if (method === 'PUT') {
        const body = await readJson(req);
        const allowed = ['enabled', 'min_score', 'board_size', 'photo_review', 'auto_approve_text', 'retention_days', 'per_ip_daily_cap', 'name_blocklist', 'photos_enabled', 'persist_owner_token', 'contact'];
        const errors = [];
        for (const k of Object.keys(body)) if (!allowed.includes(k)) errors.push({ field: k, message: 'unknown field' });
        if (!Object.keys(body).length) errors.push({ field: '(body)', message: 'at least one field is required' });
        if ('enabled' in body && typeof body.enabled !== 'boolean') errors.push({ field: 'enabled', message: 'must be a boolean' });
        if ('min_score' in body && (!Number.isInteger(body.min_score) || body.min_score < 0 || body.min_score > 100)) errors.push({ field: 'min_score', message: 'must be an integer 0-100' });
        if ('board_size' in body && (!Number.isInteger(body.board_size) || body.board_size < 10 || body.board_size > 500)) errors.push({ field: 'board_size', message: 'must be an integer 10-500' });
        if ('photo_review' in body && !['admin', 'auto'].includes(body.photo_review)) errors.push({ field: 'photo_review', message: "must be 'admin' or 'auto'" });
        if ('auto_approve_text' in body && typeof body.auto_approve_text !== 'boolean') errors.push({ field: 'auto_approve_text', message: 'must be a boolean' });
        if ('retention_days' in body && (!Number.isInteger(body.retention_days) || body.retention_days < 1 || body.retention_days > 3650)) errors.push({ field: 'retention_days', message: 'must be an integer 1-3650' });
        if ('per_ip_daily_cap' in body && (!Number.isInteger(body.per_ip_daily_cap) || body.per_ip_daily_cap < 1 || body.per_ip_daily_cap > 1000)) errors.push({ field: 'per_ip_daily_cap', message: 'must be an integer 1-1000' });
        if ('name_blocklist' in body && (!Array.isArray(body.name_blocklist) || body.name_blocklist.length > 200 || body.name_blocklist.some((x) => typeof x !== 'string' || [...x].length > 64))) errors.push({ field: 'name_blocklist', message: 'must be an array of up to 200 strings of at most 64 chars' });
        if ('photos_enabled' in body && typeof body.photos_enabled !== 'boolean') errors.push({ field: 'photos_enabled', message: 'must be a boolean' });
        if ('persist_owner_token' in body && typeof body.persist_owner_token !== 'boolean') errors.push({ field: 'persist_owner_token', message: 'must be a boolean' });
        if ('contact' in body && body.contact !== null && (typeof body.contact !== 'string' || [...body.contact].length > 200)) errors.push({ field: 'contact', message: 'must be a string of at most 200 characters or null' });
        if (errors.length) throw bad(errors);
        for (const k of allowed) if (k in body) setHofSetting(db, k, k === 'name_blocklist' ? body[k].map((x) => x.trim()).filter(Boolean) : body[k]);
        audit(db, { actor: 'admin', action: 'settings_updated', at: nowIso() });
        const s = settings();
        return sendJson(res, 200, {
          enabled: s.enabled, min_score: s.min_score, board_size: s.board_size,
          photo_review: s.photo_review, auto_approve_text: s.auto_approve_text,
          retention_days: s.retention_days, per_ip_daily_cap: s.per_ip_daily_cap,
          name_blocklist: s.name_blocklist,
          photos_enabled: s.photos_enabled, persist_owner_token: s.persist_owner_token, contact: s.contact,
        });
      }
      throw notFound();
    }
    // /api/admin/hof/seed
    if (rest.length === 3 && rest[2] === 'seed') {
      if (method === 'POST') {
        const body = await readJson(req, { required: false });
        for (const k of Object.keys(body)) if (k !== 'count') throw bad([{ field: k, message: 'unknown field' }]);
        const count = body.count === undefined ? 12 : body.count;
        if (!Number.isInteger(count) || count < 1 || count > 500) throw bad([{ field: 'count', message: 'must be an integer 1-500' }]);
        let scenarioId = 'velvet-rope'; let scenarioName = 'Velvet Rope';
        try { const sc = db.prepare('SELECT id,name FROM scenarios ORDER BY created_at ASC LIMIT 1').get(); if (sc) { scenarioId = sc.id; scenarioName = sc.name; } } catch {}
        const now = nowFn();
        for (let i = 0; i < count; i++) {
          const name = SEED_NAMES[i % SEED_NAMES.length];
          const score = count === 1 ? 80 : Math.round(60 + (i * (98 - 60)) / (count - 1));
          const ts = new Date(now - i * 10 * 60 * 1000).toISOString();
          const id = randomBytes(16).toString('base64url');
          const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
          db.prepare(`INSERT INTO hof_entries(id,claim_hash,display_name,topic,score,required,review_line,scenario_id,scenario_name,avatar_seed,status,is_seed,consent_json,created_at,approved_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(id, sha256Hex(`hof-seed:${randomBytes(16).toString('hex')}`), name,
              SEED_TOPICS[i % SEED_TOPICS.length], score, 50, SEED_LINES[i % SEED_LINES.length],
              scenarioId, scenarioName, `seed-${slug}-${i % SEED_NAMES.length}`, 'approved', 1,
              JSON.stringify({ display: true, photo: false, age18: false, seed: true }), ts, ts);
        }
        audit(db, { actor: 'admin', action: 'seed_created', at: nowIso() });
        invalidate();
        return sendJson(res, 201, { created: count, seeded: true, count });
      }
      if (method === 'DELETE') {
        await discardBody(req).catch(() => {});
        db.prepare('DELETE FROM hof_entries WHERE is_seed=1').run();
        audit(db, { actor: 'admin', action: 'seed_purged', at: nowIso() });
        invalidate();
        res.writeHead(204); res.end(); return true;
      }
      throw notFound();
    }
    // /api/admin/hof/export
    if (method === 'GET' && rest.length === 3 && rest[2] === 'export') {
      const rows = db.prepare('SELECT * FROM hof_entries ORDER BY created_at ASC, id ASC').all();
      const cols = ['id', 'display_name', 'topic', 'score', 'required', 'review_line', 'scenario_id', 'scenario_name', 'status', 'is_seed', 'created_at', 'approved_at', 'removed_at', 'remove_reason'];
      const csv = toCsv(rows.map((r) => ({ ...r, is_seed: r.is_seed === 1 ? '1' : '0' })), cols);
      audit(db, { actor: 'admin', action: 'exported', at: nowIso() });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="hall-of-fame-export.csv"');
      res.setHeader('Cache-Control', 'no-store');
      res.writeHead(200); res.end(csv); return true;
    }
    // /api/admin/hof list
    if (method === 'GET' && rest.length === 2) {
      const status = url.searchParams.get('status');
      if (status !== null && !['pending', 'approved', 'rejected', 'removed'].includes(status)) throw bad([{ field: 'status', message: 'must be pending, approved, rejected or removed' }]);
      let limit = 50;
      if (url.searchParams.has('limit')) {
        const raw = url.searchParams.get('limit');
        if (!/^\d+$/.test(raw)) throw bad([{ field: 'limit', message: 'must be an integer 1-100' }]);
        limit = Number(raw); if (limit < 1 || limit > 100) throw bad([{ field: 'limit', message: 'must be 1-100' }]);
      }
      const cursorRaw = url.searchParams.get('cursor');
      const cur = cursorRaw ? decodeAdminCursor(cursorRaw) : null;
      if (cursorRaw && !cur) throw bad([{ field: 'cursor', message: 'invalid cursor' }]);
      const where = []; const params = [];
      if (status) { where.push('status=?'); params.push(status); }
      if (cur) { where.push('(created_at < ? OR (created_at = ? AND id < ?))'); params.push(cur.created_at, cur.created_at, cur.id); }
      const wsql = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = db.prepare(`SELECT COUNT(*) n FROM hof_entries ${status ? 'WHERE status=?' : ''}`).get(...(status ? [status] : [])).n;
      const rows = db.prepare(`SELECT * FROM hof_entries ${wsql} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...params, limit + 1);
      const page = rows.slice(0, limit);
      const next_cursor = rows.length > limit && page.length ? encodeCursor({ created_at: page[page.length - 1].created_at, id: page[page.length - 1].id, score: 0 }) : null;
      return sendJson(res, 200, { entries: page.map(adminEntry), total, next_cursor });
    }
    // /api/admin/hof/:id/{approve|reject|remove}
    if (method === 'POST' && rest.length === 4) {
      const [ , , id, action] = rest;
      if (!['approve', 'reject', 'remove'].includes(action)) throw notFound();
      const body = await readJson(req, { required: false });
      for (const k of Object.keys(body)) if (k !== 'reason') throw bad([{ field: k, message: 'unknown field' }]);
      if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') throw bad([{ field: 'reason', message: 'must be a string' }]);
      if (typeof body.reason === 'string' && [...body.reason].length > 500) throw bad([{ field: 'reason', message: 'must be at most 500 characters' }]);
      const row = db.prepare('SELECT * FROM hof_entries WHERE id=?').get(id);
      if (!row) throw notFound();
      const ts = nowIso();
      const reason = typeof body.reason === 'string' ? body.reason.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500) : null;
      if (action === 'approve') {
        if (row.status !== 'pending') throw new ApiError(409, 'conflict', 'Only pending entries can be approved');
        db.prepare("UPDATE hof_entries SET status='approved', approved_at=?, removed_at=NULL, remove_reason=NULL WHERE id=?").run(ts, row.id);
      } else if (action === 'reject') {
        if (row.status !== 'pending') throw new ApiError(409, 'conflict', 'Only pending entries can be rejected');
        db.prepare("UPDATE hof_entries SET status='rejected', removed_at=?, remove_reason=? WHERE id=?").run(ts, reason, row.id);
      } else {
        if (row.status === 'removed') throw new ApiError(409, 'conflict', 'Entry already removed');
        await deletePhotoFile(row);
        db.prepare("UPDATE hof_entries SET status='removed', removed_at=?, remove_reason=?, photo_path=NULL, photo_sha256=NULL WHERE id=?").run(ts, reason, row.id);
      }
      audit(db, { actor: 'admin', action: `entry_${action}d`, entryId: row.id, reason, at: ts });
      invalidate();
      const updated = db.prepare('SELECT * FROM hof_entries WHERE id=?').get(row.id);
      return sendJson(res, 200, adminEntry(updated));
    }
    await discardBody(req).catch(() => {});
    throw notFound();
  }

  async function close() {
    try { retention?.stop(); } catch {}
    try { listLimiter.stop(); } catch {}
    try { entryLimiter.stop(); } catch {}
    try { generalLimiter.stop(); } catch {}
  }
  return { handle, close, cache, isEnabled, purgeExpired: (o = {}) => purgeExpired(db, { photosDir, retentionDays: settings().retention_days, ...o }), photosDir };
}
export { purgeExpired };
