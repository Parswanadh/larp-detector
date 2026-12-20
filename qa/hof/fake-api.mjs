// qa/hof/fake-api.mjs — faithful in-memory fake of PRD-HALL-OF-FAME §6.
// Used by qa/hof contract/perf/e2e tests until feat/hof-server lands; the same
// contract tests run black-box against HOF_BASE_URL (real server) unchanged.
// Standalone: node qa/hof/fake-api.mjs [--port 8835] [--enabled 1|0]
//   env: HOF_FAKE_PORT, HOF_ENABLED, HOF_ADMIN_TOKEN, HOF_CORS_ORIGINS
// Test-only hook (fake only, never on real server): POST /__hof_test__/sessions
//   {access,score,required,decision_reason,injection,no_speech,age_ms,topic,review_line}
//   -> {session_id, claim}  (claim also via GET /result when eligible+enabled)
import http from 'node:http';
import crypto from 'node:crypto';
import { makeProceduralAvatar, sniffImage, sha256hex } from './fixtures.mjs';

export const DEFAULT_BLOCKLIST = ['spam', 'casino', 'crypto giveaway'];
export const DEFAULT_SETTINGS = {
  enabled: false, min_score: 65, board_size: 500, photo_review: 'admin',
  auto_approve_text: true, retention_days: 180, per_ip_daily_cap: 5,
  name_blocklist: [...DEFAULT_BLOCKLIST],
};
const BLOCKED_WORDS = new Set(['admin', 'moderator', 'support', 'official']);

export function sanitizeName(raw, blocklist = DEFAULT_SETTINGS.name_blocklist) {
  let s = String(raw ?? '').normalize('NFKC');
  s = s.replace(/[\0-\x1f\x7f]/g, ' ');                                   // control + NUL
  s = s.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, ''); // zero-width + bidi
  s = s.replace(/<[^>]*>/g, ' ');                                          // markup
  s = s.replace(/https?:\/\/\S+|www\.\S+/gi, ' ');                         // URLs
  s = s.replace(/\d{6,}/g, ' ');                                           // digit runs >=6
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return { name: '', flagged: true };
  const lower = s.toLowerCase();
  const blocked = (blocklist || []).some((w) => w && lower.includes(String(w).toLowerCase()))
    || BLOCKED_WORDS.has(lower) || /<script|javascript:|onerror/i.test(s);
  if (blocked) return { name: 'Mystery Guest', flagged: true };
  let name = s;
  if (/^[\p{Lu}\s.'-]+$/u.test(s) || /^[\p{Ll}\s.'-]+$/u.test(s)) {
    name = s.toLowerCase().replace(/(^|[\s.'-])(\p{L})/gu, (_m, a, c) => a + c.toUpperCase());
  }
  return { name: name.slice(0, 24), flagged: false };
}
export function spokenName(name) {
  return String(name || '').replace(/[<>&"']/g, ' ').replace(/[\u200b-\u200f\u202a-\u202e]/g, '').replace(/\s+/g, ' ').trim() || 'Mystery Guest';
}
/** Strip EXIF/GPS: drop JPEG APP1..APP15 (keep APP0/JFIF) and PNG eXIf chunks. Fake re-encode stand-in. */
export function stripImageMetadata(buf, mime) {
  if (mime === 'image/jpeg' && buf[0] === 0xff && buf[1] === 0xd8) {
    const out = [buf.subarray(0, 2)]; let off = 2;
    while (off + 4 <= buf.length && buf[off] === 0xff) {
      const marker = buf[off + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const len = buf.readUInt16BE(off + 2);
      if (len < 2 || off + 2 + len > buf.length) break;
      const isAppN = marker >= 0xe1 && marker <= 0xef;
      if (!isAppN) out.push(buf.subarray(off, off + 2 + len));
      off += 2 + len;
    }
    out.push(buf.subarray(off));
    return Buffer.concat(out);
  }
  if (mime === 'image/png') {
    const out = [buf.subarray(0, 8)]; let off = 8;
    while (off + 12 <= buf.length) {
      const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8);
      if (type !== 'eXIf') out.push(buf.subarray(off, off + 12 + len));
      off += 12 + len; if (type === 'IEND') break;
    }
    return Buffer.concat(out);
  }
  return buf;
}
function errBody(code, message, details) { return { error: code, message, ...(details ? { details } : {}) }; }
function parseBodyJson(text) { if (!text) return {}; return JSON.parse(text); }
function csvCell(v) { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }

export function createFakeHofServer(opts = {}) {
  const adminToken = opts.adminToken ?? process.env.HOF_ADMIN_TOKEN ?? 'hof-test-admin-token';
  const corsOrigins = opts.corsOrigins ?? process.env.HOF_CORS_ORIGINS ?? '';
  const now = opts.now ?? (() => Date.now());
  const settings = { ...DEFAULT_SETTINGS, ...(opts.settings || {}) };
  if (opts.enabled !== undefined) settings.enabled = !!opts.enabled;
  else if (process.env.HOF_ENABLED !== undefined) settings.enabled = process.env.HOF_ENABLED === '1';
  const sessions = new Map(); const entries = new Map(); const audit = [];
  let seq = 0;
  const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
  const rand = (n = 24) => crypto.randomBytes(n).toString('base64url');
  const ipOf = (req) => (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '127.0.0.1').toString().split(',')[0].trim();
  const adminFails = new Map(); // ip -> [ts]
  const entryCreatesByIpDay = new Map();

  function newSession(fields = {}) {
    const id = 'sess_' + rand(18); const t = now();
    const claim = rand(24);
    const s = {
      id, status: fields.status ?? 'done', access: fields.access ?? 'granted',
      score: fields.score ?? 82, required: fields.required ?? 50,
      decision_reason: fields.decision_reason ?? 'score',
      injection: !!fields.injection, no_speech: !!fields.no_speech,
      topic: fields.topic ?? 'large language models',
      review_line: fields.review_line ?? 'Confident, specific, and hard to trip up.',
      scenario_id: fields.scenario_id ?? 'velvet-rope', scenario_name: fields.scenario_name ?? 'Velvet Rope',
      created_at: t - (fields.age_ms ?? 0), claimed: false, claim_hash: hash(claim),
      player: null, _claim: claim,
    };
    sessions.set(id, s); return s;
  }
  function eligible(s) {
    if (!settings.enabled || !s || s.status !== 'done') return false;
    return s.access === 'granted' && s.decision_reason === 'score' && !s.injection && !s.no_speech
      && s.score >= settings.min_score && (now() - s.created_at) < 15 * 60 * 1000;
  }
  function resultBody(s) {
    const base = { status: s.status, access: s.access, score: s.score, required: s.required, review_line: s.review_line, highlights: ['Clear structure'] };
    if (settings.enabled) {
      const hof = { eligible: eligible(s), min_score: settings.min_score };
      if (hof.eligible && !s.claimed) hof.claim = s._claim;
      base.hof = hof;
    }
    return base;
  }
  function withRanks(list) {
    const sorted = [...list].sort((a, b) => b.score - a.score || a.created_at - b.created_at);
    const distinct = [...new Set(sorted.map((e) => e.score))].sort((a, b) => b - a);
    const rankOf = new Map(distinct.map((sc, i) => [sc, i + 1]));
    return sorted.map((e) => ({ ...e, rank: rankOf.get(e.score) }));
  }
  function publicEntry(e) {
    return {
      id: e.id, rank: e.rank ?? null, display_name: e.display_name, topic: e.topic,
      score: e.score, required: e.required, review_line: e.review_line,
      photo_url: e.photo ? `/api/hof/photos/${e.id}.jpg` : null,
      avatar_seed: e.avatar_seed, scenario: { id: e.scenario_id, name: e.scenario_name },
      is_seed: e.is_seed, created_at: new Date(e.created_at).toISOString(),
    };
  }
  function adminEntry(e) {
    return { ...publicEntry(e), status: e.status, photo_thumb_url: e.photo ? `/api/hof/photos/${e.id}.jpg` : null, session_id_masked: e.session_id ? e.session_id.slice(0, 6) + '…' : null, remove_reason: e.remove_reason ?? null };
  }
  function boardFilter(board, t) {
    const from = board === 'today' ? t - 24 * 3600 * 1000 : board === 'week' ? t - 7 * 24 * 3600 * 1000 : 0;
    return [...entries.values()].filter((e) => e.status === 'approved' && e.created_at >= from);
  }
  function encodeCursor(o, board) { return Buffer.from(JSON.stringify({ o, board }), 'utf8').toString('base64url'); }
  function decodeCursor(c, board) {
    try { const v = JSON.parse(Buffer.from(String(c), 'base64url').toString('utf8')); if (typeof v.o !== 'number' || v.board !== board) return null; return v.o; } catch { return null; }
  }
  function etagFor(bodyStr) { return '"' + hash(bodyStr).slice(0, 32) + '"'; }

  async function readBody(req, cap = 2 * 1024 * 1024) {
    const chunks = []; let total = 0; let over = false;
    for await (const ch of req) { total += ch.length; if (total > cap) { over = true; continue; } chunks.push(ch); }
    if (over) throw Object.assign(new Error('payload too large'), { status: 413, code: 'payload_too_large' });
    return Buffer.concat(chunks);
  }
  function sameOrigin(req) { const o = req.headers.origin; if (!o) return true; try { return new URL(o).host === req.headers.host; } catch { return false; } }
  function originAllowed(req) {
    if (!corsOrigins) return true;
    const list = corsOrigins.split(',').map((s) => s.trim()).filter(Boolean);
    return sameOrigin(req) || list.includes(req.headers.origin);
  }
  function sendJson(req, res, status, obj, extra = {}) {
    const body = JSON.stringify(obj);
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ...extra };
    if (corsOrigins) { if (originAllowed(req)) headers['Access-Control-Allow-Origin'] = req.headers.origin || '*'; }
    else headers['Access-Control-Allow-Origin'] = '*';
    headers['Access-Control-Allow-Methods'] = 'GET,POST,PUT,DELETE,OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Owner-Token';
    headers['Vary'] = 'Origin';
    res.writeHead(status, headers); res.end(body); return body;
  }
  function sendErr(req, res, status, code, message, details) { return sendJson(req, res, status, errBody(code, message, details)); }
  function checkAdmin(req, res) {
    const ip = ipOf(req); const t = now();
    const fails = (adminFails.get(ip) || []).filter((x) => t - x < 60 * 1000); adminFails.set(ip, fails);
    if (fails.length >= 5) { sendErr(req, res, 429, 'rate_limited', 'Too many failed admin attempts'); return false; }
    const auth = req.headers.authorization || '';
    if (auth !== 'Bearer ' + adminToken) { fails.push(t); adminFails.set(ip, fails); sendErr(req, res, 401, 'unauthorized', 'Admin token required'); return false; }
    return true;
  }
  function hallPage() {
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Hall of Fame — Larp City</title></head><body>'
      + '<main><h1>Hall of Fame</h1><p data-hof-city>Larp City skyline</p><ol data-hof-list id="hof-list"></ol>'
      + '<script>fetch("/api/hof?limit=100").then(r=>r.json()).then(d=>{document.getElementById("hof-list").innerHTML=(d.entries||[]).map(e=>"<li data-hof-entry>"+e.display_name+" — "+e.score+"</li>").join("")||"<li>The city is quiet</li>"}).catch(()=>{})</script>'
      + '</main></body></html>';
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname; const method = req.method;
    try {
      if (method === 'OPTIONS') { sendJson(req, res, 204, {}); res.end(); return; }
      // Origin check for mutating HoF/admin routes when an allowlist is configured (mirror server/game/routes.js R4)
      if (['POST', 'PUT', 'DELETE'].includes(method) && corsOrigins && req.headers.origin
        && (p.startsWith('/api/hof') || p.startsWith('/api/admin/hof') || p.startsWith('/api/sessions')) && !originAllowed(req)) {
        await readBody(req).catch(() => {}); return sendErr(req, res, 403, 'origin_not_allowed', 'Origin not allowed');
      }
      // ----- minimal existing-game surface (health/scenarios/session/result) -----
      if (p === '/api/health' && method === 'GET') return sendJson(req, res, 200, { ok: true, rubric_version: 1, ai_configured: false });
      if (p === '/api/scenarios/random' && method === 'GET') return sendJson(req, res, 200, { scenario_id: 'velvet-rope', name: 'Velvet Rope', mission: 'Bluff', script: { intro: 'Halt.', ask_topic: "What's your topic?" } });
      if (p === '/hall-of-fame' || p === '/hall') { res.writeHead(200, { 'Content-Type': 'text/html', 'X-Content-Type-Options': 'nosniff' }); return res.end(hallPage()); }
      if (p === '/' && method === 'GET') { res.writeHead(200, { 'Content-Type': 'text/html', 'X-Content-Type-Options': 'nosniff' }); return res.end(hallPage()); }

      // test hook (fake only)
      if (p === '/__hof_test__/sessions' && method === 'POST') {
        const body = parseBodyJson((await readBody(req)).toString('utf8') || '{}');
        const s = newSession(body);
        return sendJson(req, res, 201, { session_id: s.id, claim: s._claim });
      }
      if (p === '/__hof_test__/settings' && method === 'POST') {
        const body = parseBodyJson((await readBody(req)).toString('utf8') || '{}');
        Object.assign(settings, body); return sendJson(req, res, 200, { settings });
      }

      let m;
      if ((m = p.match(/^\/api\/sessions$/)) && method === 'POST') {
        await readBody(req).catch(() => {});
        const s = newSession({ status: 'created', access: 'denied', score: 0 });
        return sendJson(req, res, 201, { session_id: s.id, scenario_id: s.scenario_id, greeting: 'Halt.' });
      }
      if ((m = p.match(/^\/api\/sessions\/([^/]+)\/result$/)) && method === 'GET') {
        const s = sessions.get(m[1]); if (!s) return sendErr(req, res, 404, 'not_found', 'Session not found');
        return sendJson(req, res, 200, resultBody(s), { 'Cache-Control': 'no-store' });
      }
      // ----- flag gate: everything HoF below 404s when disabled -----
      const isHof = p.startsWith('/api/hof') || p.startsWith('/api/admin/hof') || /^\/api\/sessions\/[^/]+\/(player|name)$/.test(p);
      if (!settings.enabled && isHof) { await readBody(req).catch(() => {}); return sendErr(req, res, 404, 'not_found', 'Not found'); }

      if ((m = p.match(/^\/api\/sessions\/([^/]+)\/player$/)) && (method === 'PUT' || method === 'POST')) {
        const s = sessions.get(m[1]); if (!s) return sendErr(req, res, 404, 'not_found', 'Session not found');
        let body; try { body = parseBodyJson((await readBody(req, 64 * 1024)).toString('utf8')); } catch { return sendErr(req, res, 400, 'validation_failed', 'Invalid JSON'); }
        if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > 24) return sendErr(req, res, 400, 'validation_failed', 'name must be 1..24 chars');
        const { name, flagged } = sanitizeName(body.name, settings.name_blocklist);
        s.player = { name, flagged };
        return sendJson(req, res, 200, { name, spoken_name: spokenName(name), flagged });
      }
      if ((m = p.match(/^\/api\/sessions\/([^/]+)\/name$/)) && method === 'POST') {
        const s = sessions.get(m[1]); if (!s) return sendErr(req, res, 404, 'not_found', 'Session not found');
        const buf = await readBody(req, 1024 * 1024 + 1).catch((e) => { throw e; });
        if (!buf.length) return sendErr(req, res, 400, 'validation_failed', 'Empty audio');
        const low = buf.includes(Buffer.from('lowconf'));
        const heard = low ? 'Aarav?' : 'Priya Sharma';
        const conf = low ? 0.42 : 0.92;
        const { name, flagged } = sanitizeName(heard.replace('?', ''), settings.name_blocklist);
        return sendJson(req, res, 200, { heard, name: flagged ? 'Mystery Guest' : name, confidence: conf });
      }
      // ----- public HoF -----
      if (p === '/api/hof/stats' && method === 'GET') {
        const approved = [...entries.values()].filter((e) => e.status === 'approved');
        const t = now(); const today = approved.filter((e) => e.created_at >= t - 24 * 3600 * 1000).length;
        return sendJson(req, res, 200, { total: approved.length, today, top_score: approved.length ? Math.max(...approved.map((e) => e.score)) : 0, enabled: settings.enabled });
      }
      if (p === '/api/hof' && method === 'GET') {
        const board = url.searchParams.get('board') || 'alltime';
        if (!['alltime', 'week', 'today'].includes(board)) return sendErr(req, res, 400, 'validation_failed', 'board must be alltime|week|today');
        let limit = Number(url.searchParams.get('limit') ?? 100);
        if (!Number.isInteger(limit) || limit < 1) return sendErr(req, res, 400, 'validation_failed', 'limit must be a positive integer');
        limit = Math.min(limit, 100);
        let offset = 0; const cursor = url.searchParams.get('cursor');
        if (cursor) { const o = decodeCursor(cursor, board); if (o === null) return sendErr(req, res, 400, 'validation_failed', 'Invalid cursor'); offset = o; }
        const ranked = withRanks(boardFilter(board, now())).slice(0, settings.board_size || 500);
        const total = ranked.length;
        const pageEntries = ranked.slice(offset, offset + limit).map(publicEntry);
        const body = { board, entries: pageEntries, total, updated_at: new Date(now()).toISOString(), next_cursor: offset + limit < total ? encodeCursor(offset + limit, board) : null };
        const etag = etagFor(JSON.stringify({ board, entries: pageEntries, total }));
        if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=10', 'X-Content-Type-Options': 'nosniff' }); return res.end(); }
        return sendJson(req, res, 200, body, { 'Cache-Control': 'public, max-age=10', ETag: etag });
      }
      if (p === '/api/hof/entries' && method === 'POST') {
        const raw = await readBody(req, 64 * 1024).catch((e) => { throw e; });
        let body; try { body = parseBodyJson(raw.toString('utf8')); } catch { return sendErr(req, res, 400, 'validation_failed', 'Invalid JSON'); }
        const { session_id, claim, consent } = body;
        if (!consent || consent.display !== true) return sendErr(req, res, 400, 'validation_failed', 'display consent is required');
        if (consent.photo && consent.age18 !== true) return sendErr(req, res, 400, 'validation_failed', 'age18 consent is required for photo');
        if (typeof consent.photo !== 'boolean' || typeof consent.age18 !== 'boolean') return sendErr(req, res, 400, 'validation_failed', 'consent.photo and consent.age18 must be booleans');
        const s = sessions.get(session_id);
        if (!s) return sendErr(req, res, 404, 'not_found', 'Session not found');
        // --- atomic claim check+consume (no await in between: exactly one 201 under concurrency) ---
        if (s.claimed || !claim || hash(claim) !== s.claim_hash) {
          if (s.claimed) return sendErr(req, res, 409, 'conflict', 'Session already claimed');
          return sendErr(req, res, 403, 'not_eligible', 'Invalid or expired claim');
        }
        if (!eligible(s)) return sendErr(req, res, 403, 'not_eligible', 'Player is not eligible for the Hall of Fame');
        const day = new Date(now()).toISOString().slice(0, 10); const ip = ipOf(req);
        const key = ip + '|' + day;
        const cnt = entryCreatesByIpDay.get(key) || 0;
        if (cnt >= settings.per_ip_daily_cap) return sendErr(req, res, 429, 'rate_limited', 'Daily entry cap reached for this IP');
        s.claimed = true; entryCreatesByIpDay.set(key, cnt + 1);
        // --- end atomic section ---
        const displayRaw = body.display_name ?? s.player?.name ?? 'Mystery Guest';
        if (typeof displayRaw !== 'string' || displayRaw.length > 24) return sendErr(req, res, 400, 'validation_failed', 'display_name must be <=24 chars');
        const { name: display_name } = sanitizeName(displayRaw, settings.name_blocklist);
        const owner_token = rand(32);
        const status = consent.photo ? (settings.photo_review === 'auto' ? 'approved' : 'pending')
          : (settings.auto_approve_text ? 'approved' : 'pending');
        const e = {
          id: 'hof_' + rand(12), session_id: s.id, claim_hash: hash(claim), display_name,
          topic: s.topic, score: s.score, required: s.required, review_line: s.review_line,
          scenario_id: s.scenario_id, scenario_name: s.scenario_name,
          photo: null, photo_sha256: null, status, is_seed: false,
          owner_token_hash: hash(owner_token), consent_json: JSON.stringify(consent),
          ip_hash: hash(ip), created_at: now(), approved_at: status === 'approved' ? now() : null,
          removed_at: null, remove_reason: null, avatar_seed: hash(display_name + s.id).slice(0, 16),
          photo_uploads: 0,
        };
        entries.set(e.id, e);
        const approvedHigher = [...entries.values()].filter((x) => x.status === 'approved' && x.score > e.score).length;
        return sendJson(req, res, 201, { entry_id: e.id, status: e.status, rank_estimate: approvedHigher + 1, owner_token, photo_upload: !!consent.photo });
      }
      if ((m = p.match(/^\/api\/hof\/entries\/([^/]+)\/photo$/)) && method === 'POST') {
        const e = entries.get(m[1]); if (!e || e.status === 'removed') return sendErr(req, res, 404, 'not_found', 'Entry not found');
        const tok = req.headers['x-owner-token'];
        if (!tok || hash(tok) !== e.owner_token_hash) return sendErr(req, res, 403, 'forbidden', 'Invalid owner token');
        let consent; try { consent = JSON.parse(e.consent_json); } catch { consent = {}; }
        if (!consent.photo || !consent.age18) return sendErr(req, res, 400, 'validation_failed', 'Photo consent (photo + age18) is required');
        if (e.photo_uploads >= 3) return sendErr(req, res, 429, 'rate_limited', 'Photo upload limit for this entry reached');
        const buf = await readBody(req, 400 * 1024 + 1).catch((err) => { throw err; });
        if (!buf.length) return sendErr(req, res, 400, 'validation_failed', 'Empty photo body');
        const mime = sniffImage(buf);
        if (!mime) return sendErr(req, res, 415, 'unsupported_media_type', 'Photo must be JPEG, PNG or WebP');
        const declared = (req.headers['content-type'] || '').split(';')[0].trim();
        if (declared && declared !== mime && !(declared === 'image/jpg' && mime === 'image/jpeg')) return sendErr(req, res, 415, 'unsupported_media_type', 'Declared Content-Type does not match image bytes');
        // polyglot guard: script payload after image data is still stored stripped of metadata only;
        // real server re-encodes; fake rejects obvious HTML/script polyglots.
        if (buf.includes(Buffer.from('<script', 'latin1'))) return sendErr(req, res, 415, 'unsupported_media_type', 'Polyglot payload rejected');
        // decompression-bomb guard (mirror of real ffprobe guard): header dimensions before decode
        if (mime === 'image/png' && buf.length >= 24 && (buf.readUInt32BE(16) > 4096 || buf.readUInt32BE(20) > 4096)) return sendErr(req, res, 400, 'validation_failed', 'Image dimensions exceed 4096px');
        if (mime === 'image/jpeg') { let o = 2; while (o + 9 < buf.length && buf[o] === 0xff) { const mk = buf[o + 1]; if (mk === 0xc0 || mk === 0xc2) { const hh = buf.readUInt16BE(o + 5), ww = buf.readUInt16BE(o + 7); if (ww > 4096 || hh > 4096) return sendErr(req, res, 400, 'validation_failed', 'Image dimensions exceed 4096px'); break; } const ln = buf.readUInt16BE(o + 2); if (ln < 2) break; o += 2 + ln; } }
        const stored = stripImageMetadata(buf, mime);
        e.photo = stored; e.photo_mime = mime; e.photo_sha256 = sha256hex(stored); e.photo_uploads++;
        return sendJson(req, res, 200, { status: e.status, photo_url: `/api/hof/photos/${e.id}.jpg` });
      }
      if ((m = p.match(/^\/api\/hof\/entries\/([^/]+)$/)) && method === 'DELETE') {
        const e = entries.get(m[1]); if (!e) return sendErr(req, res, 404, 'not_found', 'Entry not found');
        const tok = req.headers['x-owner-token'];
        if (!tok || hash(tok) !== e.owner_token_hash) return sendErr(req, res, 403, 'forbidden', 'Invalid owner token');
        entries.delete(e.id); audit.push({ at: now(), actor: 'owner', action: 'remove', entry_id: e.id });
        res.writeHead(204, { 'X-Content-Type-Options': 'nosniff' }); return res.end();
      }
      if ((m = p.match(/^\/api\/hof\/photos\/([^/]+)\.jpg$/)) && method === 'GET') {
        const e = entries.get(m[1]);
        if (!e || e.status !== 'approved' || !e.photo) return sendErr(req, res, 404, 'not_found', 'Photo not found');
        res.writeHead(200, {
          'Content-Type': e.photo_mime || 'image/jpeg',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'public, max-age=3600, immutable',
          ETag: '"' + (e.photo_sha256 || '').slice(0, 32) + '"',
        });
        return res.end(e.photo);
      }
      if ((m = p.match(/^\/api\/hof\/([^/]+)$/)) && method === 'GET') {
        const e = entries.get(m[1]);
        if (!e || e.status !== 'approved') return sendErr(req, res, 404, 'not_found', 'Entry not found');
        const ranked = withRanks(boardFilter('alltime', now()));
        const found = ranked.find((x) => x.id === e.id) || e;
        return sendJson(req, res, 200, publicEntry(found));
      }
      // ----- admin HoF -----
      if (p === '/api/admin/hof/settings' && (method === 'GET' || method === 'PUT')) {
        if (!checkAdmin(req, res)) return;
        if (method === 'GET') return sendJson(req, res, 200, { ...settings });
        let body; try { body = parseBodyJson((await readBody(req, 64 * 1024)).toString('utf8')); } catch { return sendErr(req, res, 400, 'validation_failed', 'Invalid JSON'); }
        const allowed = ['enabled', 'min_score', 'board_size', 'photo_review', 'auto_approve_text', 'retention_days', 'per_ip_daily_cap', 'name_blocklist'];
        for (const k of Object.keys(body)) if (!allowed.includes(k)) return sendErr(req, res, 400, 'validation_failed', 'Unknown setting: ' + k);
        if (body.min_score !== undefined && (!Number.isInteger(body.min_score) || body.min_score < 0 || body.min_score > 100)) return sendErr(req, res, 400, 'validation_failed', 'min_score must be int 0..100');
        if (body.photo_review !== undefined && !['admin', 'auto'].includes(body.photo_review)) return sendErr(req, res, 400, 'validation_failed', 'photo_review must be admin|auto');
        if (body.name_blocklist !== undefined && (!Array.isArray(body.name_blocklist) || body.name_blocklist.some((x) => typeof x !== 'string'))) return sendErr(req, res, 400, 'validation_failed', 'name_blocklist must be string[]');
        Object.assign(settings, body);
        return sendJson(req, res, 200, { ...settings });
      }
      if (p === '/api/admin/hof/export' && method === 'GET') {
        if (!checkAdmin(req, res)) return;
        const rows = [...entries.values()].sort((a, b) => a.created_at - b.created_at)
          .map((e) => [e.id, e.display_name, e.topic, e.score, e.required, e.status, e.is_seed ? 1 : 0, new Date(e.created_at).toISOString()].map(csvCell).join(','));
        const csv = ['id,display_name,topic,score,required,status,is_seed,created_at', ...rows].join('\n') + '\n';
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'X-Content-Type-Options': 'nosniff' }); return res.end(csv);
      }
      if (p === '/api/admin/hof/seed' && method === 'POST') {
        if (!checkAdmin(req, res)) return;
        let body; try { body = parseBodyJson((await readBody(req, 64 * 1024)).toString('utf8')); } catch { return sendErr(req, res, 400, 'validation_failed', 'Invalid JSON'); }
        const count = body.count;
        if (!Number.isInteger(count) || count < 1 || count > 500) return sendErr(req, res, 400, 'validation_failed', 'count must be int 1..500');
        const names = ['Priya', 'Marco', 'Aisha', 'Kenji', 'Lena', 'Omar', 'Sofia', 'Diego', 'Yuki', 'Fatima', 'Ivan', 'Mei'];
        for (let i = 0; i < count; i++) {
          const id = 'hof_seed_' + rand(10);
          const e = {
            id, session_id: null, claim_hash: null, display_name: `${names[i % names.length]} ${String.fromCharCode(65 + (i % 26))}. (demo)`,
            topic: ['quantum computing', 'jazz history', 'sourdough', 'chess openings'][i % 4],
            score: 99 - i, required: 50, review_line: 'Demo entry — seeded for the city skyline.',
            scenario_id: 'velvet-rope', scenario_name: 'Velvet Rope',
            photo: makeProceduralAvatar('seed-' + i + '-' + id), photo_mime: 'image/png',
            photo_sha256: sha256hex(makeProceduralAvatar('seed-' + i + '-' + id)),
            status: 'approved', is_seed: true, owner_token_hash: hash('seed-' + id),
            consent_json: JSON.stringify({ display: true, photo: true, age18: true }),
            ip_hash: hash('seed'), created_at: now() - i * 1000, approved_at: now(), removed_at: null, remove_reason: null,
            avatar_seed: hash('seed' + i).slice(0, 16), photo_uploads: 1,
          };
          entries.set(id, e);
        }
        audit.push({ at: now(), actor: 'admin', action: 'seed', entry_id: null });
        return sendJson(req, res, 201, { seeded: count });
      }
      if (p === '/api/admin/hof/seed' && method === 'DELETE') {
        if (!checkAdmin(req, res)) return;
        let purged = 0; for (const [id, e] of entries) if (e.is_seed) { entries.delete(id); purged++; }
        return sendJson(req, res, 200, { purged });
      }
      if (p === '/api/admin/hof' && method === 'GET') {
        if (!checkAdmin(req, res)) return;
        const status = url.searchParams.get('status');
        let limit = Number(url.searchParams.get('limit') ?? 100); if (!Number.isInteger(limit) || limit < 1) limit = 100; limit = Math.min(limit, 100);
        let offset = 0; const cursor = url.searchParams.get('cursor');
        if (cursor) { const o = (() => { try { return JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')).o; } catch { return null; } })(); if (typeof o !== 'number') return sendErr(req, res, 400, 'validation_failed', 'Invalid cursor'); offset = o; }
        let list = [...entries.values()].sort((a, b) => b.created_at - a.created_at);
        if (status) list = list.filter((e) => e.status === status);
        const total = list.length;
        const rankedAll = withRanks([...entries.values()].filter((e) => e.status === 'approved'));
        const rankMap = new Map(rankedAll.map((e) => [e.id, e.rank]));
        const pageEntries = list.slice(offset, offset + limit).map((e) => adminEntry({ ...e, rank: rankMap.get(e.id) ?? null }));
        return sendJson(req, res, 200, { entries: pageEntries, total, next_cursor: offset + limit < total ? Buffer.from(JSON.stringify({ o: offset + limit }), 'utf8').toString('base64url') : null });
      }
      if ((m = p.match(/^\/api\/admin\/hof\/([^/]+)\/(approve|reject|remove)$/)) && method === 'POST') {
        if (!checkAdmin(req, res)) return;
        const e = entries.get(m[1]); if (!e) return sendErr(req, res, 404, 'not_found', 'Entry not found');
        let body = {}; try { body = parseBodyJson((await readBody(req, 64 * 1024)).toString('utf8') || '{}'); } catch { /* reason optional */ }
        const action = m[2];
        e.status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'removed';
        if (action === 'approve') e.approved_at = now();
        if (action !== 'approve') { e.removed_at = now(); e.remove_reason = typeof body.reason === 'string' ? body.reason.slice(0, 200) : null; }
        audit.push({ at: now(), actor: 'admin', action, entry_id: e.id, reason: e.remove_reason });
        return sendJson(req, res, 200, adminEntry(e));
      }
      await readBody(req).catch(() => {});
      return sendErr(req, res, 404, 'not_found', 'Not found');
    } catch (e) {
      if (e && e.status) return sendErr(req, res, e.status, e.code || 'error', e.message);
      return sendErr(req, res, 500, 'internal_error', 'Internal error');
    }
  });
  return {
    server, settings, sessions, entries, audit,
    listen(port = 0) { return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port))); },
    close() { return new Promise((r) => server.close(r)); },
    setEnabled(v) { settings.enabled = !!v; },
    newSession,
  };
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.argv.find((a) => a.startsWith('--port='))?.split('=')[1] ?? process.env.HOF_FAKE_PORT ?? 8835);
  const fake = createFakeHofServer({ enabled: process.env.HOF_ENABLED !== '0' });
  await fake.listen(port);
  console.log(`hof fake-api on http://127.0.0.1:${port} enabled=${fake.settings.enabled}`);
}
