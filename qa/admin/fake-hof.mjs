// qa/admin/fake-hof.mjs — disposable fake server for Hall of Fame admin QA.
//
// Implements PRD §6 *admin* HoF endpoints exactly (in-memory), plus the
// minimal non-HoF admin APIs qa/admin/run.mjs already exercises (rules,
// settings, scenarios, reports, latency, health) and static serving of
// admin/ with the same CSP as server/static.js (img-src 'self' data: —
// blob: is NOT allowed, so photos must be same-origin API URLs).
//
// Photo thumbs are procedurally generated PNG bytes (tiny pure-JS PNG
// encoder over zlib) served at /api/hof/photos/<id>.jpg — never real photos.
// Seeded with 24 entries (pending/approved/rejected/removed), including
// hostile names/topics/reviews, RTL text, emoji and 400-char strings, one
// DEMO pair and one entry whose approve always fails (hof_flaky500…)
// to exercise the admin UI's optimistic rollback.
//
// Usage:  ADMIN_TOKEN=devtoken PORT=8832 node qa/admin/fake-hof.mjs
//         (token via ADMIN_TOKEN env, default "devtoken"; never printed)
// Importing it does not listen: createFakeHofServer() returns an http.Server.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url)); // qa/admin
const adminDir = resolve(here, '..', '..', 'admin');
const rulesFile = resolve(here, '..', '..', 'contracts', 'default-rules.json');

/* ---------- tiny PNG encoder (RGB, zlib + CRC32) ---------- */
const CRC_TABLE = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
export function makePng(seedText = 'hof', w = 96, h = 96) {
  const seed = createHash('sha256').update(String(seedText)).digest();
  const [r0, g0, b0] = [seed[0], seed[1], seed[2]];
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    raw[row] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const o = row + 1 + x * 3;
      const checker = ((Math.floor(x / 12) + Math.floor(y / 12)) % 2) * 26;
      raw[o] = (r0 + Math.floor((x / w) * 90) + checker) & 0xff;
      raw[o + 1] = (g0 + Math.floor((y / h) * 90)) & 0xff;
      raw[o + 2] = (b0 + 80) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------- seed data ---------- */
const minutesAgo = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();
function entry(i, over = {}) {
  const id = over.id || `hof_entry_${String(i).padStart(4, '0')}_abcdefghij`;
  const hasPhoto = over.has_photo ?? (i % 2 === 0);
  return {
    id,
    display_name: over.display_name ?? `Player ${i}`,
    topic: over.topic ?? `topic ${i}`,
    score: over.score ?? 70 + (i % 25),
    required: 50,
    review_line: over.review_line ?? `Bouncer loved the ${over.topic ?? `topic ${i}`} act.`,
    scenario: over.scenario ?? { id: 'velvet-rope', name: 'Velvet Rope' },
    scenario_id: 'velvet-rope', scenario_name: 'Velvet Rope',
    status: over.status ?? 'pending',
    is_seed: over.is_seed ?? false,
    has_photo: hasPhoto,
    photo_url: hasPhoto ? `/api/hof/photos/${id}.jpg` : null,
    avatar_seed: `seed-${i}`,
    rank: over.rank ?? null,
    created_at: over.created_at ?? minutesAgo(30 + i * 17),
    approved_at: over.approved_at ?? null,
    removed_at: over.removed_at ?? null,
    remove_reason: over.remove_reason ?? '',
    audit: over.audit ?? [],
  };
}

export function seedEntries() {
  const list = [];
  // --- pending (10): first entries are clean text-only so keyboard/bulk QA is deterministic
  list.push(entry(1, { display_name: 'Priya Sharma', topic: 'sourdough baking', has_photo: false, created_at: minutesAgo(4) }));
  list.push(entry(2, { display_name: 'Marcus Vale', topic: 'deep sea tunnelling', has_photo: false, created_at: minutesAgo(65) }));
  list.push(entry(3, { display_name: '<img src=x onerror=window.__xss=1>', topic: 'quantum computing', has_photo: true, review_line: 'Slick — <img src=x onerror=alert(1)> smooth talker.', created_at: minutesAgo(9) }));
  list.push(entry(4, { display_name: 'مرحبا بالعالم', topic: 'שלום עולם — street food', has_photo: true, created_at: minutesAgo(120) }));
  list.push(entry(5, { display_name: '🎭 Neon Fox 🦊', topic: 'speedrunning chess', has_photo: true, created_at: minutesAgo(200) }));
  list.push(entry(6, { display_name: 'Longwinded Lou', topic: 'x'.repeat(400), review_line: 'r'.repeat(400), has_photo: false, created_at: minutesAgo(300) }));
  list.push(entry(7, { display_name: 'Photo Petra', topic: '<script>window.__xss=1</script> mycology', has_photo: true, created_at: minutesAgo(15) }));
  list.push(entry(8, { id: 'hof_flaky500pending1', display_name: 'Flaky Server Fiona', topic: 'vinyl mastering', has_photo: false, created_at: minutesAgo(45) }));
  list.push(entry(9, { display_name: 'Demo Dana', topic: 'moon cheese', has_photo: false, is_seed: true, created_at: minutesAgo(22) }));
  list.push(entry(10, { display_name: 'Quiet Quinn', topic: 'library science', has_photo: false, created_at: minutesAgo(500) }));
  // --- approved (8) ---
  for (let k = 0; k < 8; k++) {
    list.push(entry(11 + k, {
      status: 'approved', rank: k + 1, score: 98 - k * 3,
      display_name: k === 0 ? 'Champion Cleo' : `Wall Star ${k + 1}`,
      approved_at: minutesAgo(60 + k * 30), created_at: minutesAgo(200 + k * 40),
      is_seed: k === 6, has_photo: k % 3 !== 2,
    }));
  }
  // --- rejected (3) ---
  ['Inappropriate name', 'Spam / off-topic: buy followers at spam.example', 'Inappropriate photo'].forEach((why, k) => {
    list.push(entry(19 + k, {
      status: 'rejected', remove_reason: why, has_photo: k === 2,
      display_name: k === 0 ? '<b>Bad&nbsp;Name</b>' : `Rejected ${k + 1}`,
      audit: [{ at: minutesAgo(100 + k * 10), actor: 'admin', action: 'reject', reason: why }],
    }));
  });
  // --- removed (3) ---
  ['Privacy / takedown request', 'Impersonation / copyright', 'Removed after review: hostile topic'].forEach((why, k) => {
    list.push(entry(22 + k, {
      status: 'removed', remove_reason: why, removed_at: minutesAgo(50 + k * 20), has_photo: k !== 1,
      display_name: `Removed ${k + 1}`, rank: k + 2,
      audit: [{ at: minutesAgo(80 + k * 20), actor: 'admin', action: 'remove', reason: why }],
    }));
  });
  return list;
}

const DEFAULT_SETTINGS = { enabled: true, min_score: 65, board_size: 500, photo_review: 'admin', auto_approve_text: true, retention_days: 180, per_ip_daily_cap: 5, name_blocklist: ['spam', 'badword'], photos_enabled: true, persist_owner_token: true, contact: 'privacy@venue.example' };
const HOF_RANGES = { min_score: [0, 100], board_size: [10, 500], retention_days: [1, 3650], per_ip_daily_cap: [1, 1000] };

function validateHofSettings(body) {
  const details = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return [{ field: '', message: 'body must be a JSON object' }];
  const known = ['enabled', 'min_score', 'board_size', 'photo_review', 'auto_approve_text', 'retention_days', 'per_ip_daily_cap', 'name_blocklist', 'photos_enabled', 'persist_owner_token', 'contact'];
  for (const k of Object.keys(body)) if (!known.includes(k)) details.push({ field: k, message: 'unknown field' });
  if (typeof body.enabled !== 'boolean') details.push({ field: 'enabled', message: 'must be true or false' });
  for (const [field, [lo, hi]] of Object.entries(HOF_RANGES)) {
    if (!Number.isInteger(body[field]) || body[field] < lo || body[field] > hi) details.push({ field, message: `must be a whole number ${lo}-${hi}` });
  }
  if (!['admin', 'auto'].includes(body.photo_review)) details.push({ field: 'photo_review', message: 'must be admin or auto' });
  if (typeof body.auto_approve_text !== 'boolean') details.push({ field: 'auto_approve_text', message: 'must be true or false' });
  if (typeof body.photos_enabled !== 'boolean') details.push({ field: 'photos_enabled', message: 'must be true or false' });
  if (typeof body.persist_owner_token !== 'boolean') details.push({ field: 'persist_owner_token', message: 'must be true or false' });
  if (!(body.contact == null || (typeof body.contact === 'string' && body.contact.length <= 120))) details.push({ field: 'contact', message: 'must be text of at most 120 characters' });
  if (!Array.isArray(body.name_blocklist) || body.name_blocklist.some((x) => typeof x !== 'string' || !x.trim() || x.length > 64) || body.name_blocklist.length > 200) {
    details.push({ field: 'name_blocklist', message: 'must be a list of 1-64 character words (max 200)' });
  }
  return details;
}

/* ---------- server ---------- */
export function createFakeHofServer({ token = process.env.ADMIN_TOKEN || 'devtoken' } = {}) {
  let rulesCache = null;
  let thresholds = { access_threshold: 50 };
  let hofSettings = { ...DEFAULT_SETTINGS, name_blocklist: [...DEFAULT_SETTINGS.name_blocklist] };
  let entries = seedEntries();

  const digest = (s) => createHash('sha256').update(String(s)).digest();
  const tokenOk = (header) => {
    const m = /^Bearer (.*)$/.exec(header || '');
    return !!m && timingSafeEqual(digest(m[1]), digest(token));
  };
  const SEC = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
  function sendJson(res, status, body) {
    if (body === undefined) { res.writeHead(status, SEC); res.end(); return; }
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...SEC });
    res.end(JSON.stringify(body));
  }
  const fail = (res, status, error, message, details) => sendJson(res, status, details ? { error, message, details } : { error, message });
  async function readJson(req) {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new Error('too large'); chunks.push(c); }
    if (!size) return undefined;
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  const publicEntry = (e) => ({ ...e, masked_id: e.id.length > 10 ? `${e.id.slice(0, 6)}…${e.id.slice(-4)}` : '•••' });

  async function handleHof(req, res, path, query) {
    const method = req.method;
    // public photo thumbs (fake: any entry; a real server must gate these — see docs/ADMIN-UI.md request)
    let m = /^\/api\/hof\/photos\/([^/]+)\.(?:jpg|png)$/.exec(path);
    if (m && method === 'GET') {
      const id = decodeURIComponent(m[1]);
      const e = entries.find((x) => x.id === id);
      if (!e || !e.has_photo) return fail(res, 404, 'not_found', 'photo not found');
      const png = makePng(id);
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' });
      res.end(png); return true;
    }
    if (path === '/api/hof/stats' && method === 'GET') {
      const approved = entries.filter((e) => e.status === 'approved');
      // PRD §16.2/§16.6: real flags for the UI (image_moderation is env-controlled, read-only)
      return sendJson(res, 200, { total: approved.length, today: approved.filter((e) => e.created_at > minutesAgo(60 * 24)).length, top_score: approved.length ? Math.max(...approved.map((e) => e.score)) : null, enabled: hofSettings.enabled, retention_days: hofSettings.retention_days, image_moderation: process.env.HOF_IMAGE_MODERATION === '1', photos_enabled: hofSettings.photos_enabled, contact: hofSettings.contact || null });
    }
    if ((path === '/api/hof' || path === '/api/hof/') && method === 'GET') {
      const approved = entries.filter((e) => e.status === 'approved' && !e.is_seed).sort((a, b) => b.score - a.score || a.created_at.localeCompare(b.created_at));
      return sendJson(res, 200, { board: query.get('board') || 'alltime', entries: approved.map((e, i) => ({ ...publicEntry(e), rank: i + 1 })), total: approved.length, updated_at: new Date().toISOString(), next_cursor: null });
    }
    // everything below needs the admin token
    if (!tokenOk(req.headers.authorization)) { fail(res, 401, 'unauthorized', 'Unauthorized'); return true; }

    if (path === '/api/admin/hof/settings') {
      if (method === 'GET') return sendJson(res, 200, hofSettings);
      if (method === 'PUT') {
        let body; try { body = await readJson(req); } catch { return fail(res, 400, 'validation_failed', 'body is not valid JSON', [{ field: '', message: 'invalid JSON' }]); }
        const details = validateHofSettings(body);
        if (details.length) return fail(res, 400, 'validation_failed', 'validation failed', details);
        hofSettings = { ...body, name_blocklist: body.name_blocklist.map((x) => String(x).trim()).filter(Boolean) };
        return sendJson(res, 200, hofSettings);
      }
    }
    if (path === '/api/admin/hof/seed') {
      if (method === 'POST') {
        let body; try { body = await readJson(req); } catch { return fail(res, 400, 'validation_failed', 'invalid JSON', [{ field: '', message: 'invalid JSON' }]); }
        const count = body?.count;
        if (!Number.isInteger(count) || count < 1 || count > 50) return fail(res, 400, 'validation_failed', 'validation failed', [{ field: 'count', message: 'must be a whole number 1-50' }]);
        const created = [];
        for (let k = 0; k < count; k++) {
          const approvedSeed = k < Math.ceil(count / 3);
          const e = entry(1000 + entries.length + k, {
            display_name: `Demo Player ${entries.length + k + 1}`,
            topic: `demo topic ${k + 1}`,
            status: approvedSeed ? 'approved' : 'pending',
            approved_at: approvedSeed ? minutesAgo(5) : null,
            rank: approvedSeed ? 900 + k : null,
            is_seed: true, has_photo: k % 2 === 0, created_at: minutesAgo(2 + k),
          });
          entries.unshift(e); created.push(e);
        }
        return sendJson(res, 201, { count: created.length, created: created.map(publicEntry) });
      }
      if (method === 'DELETE') {
        const before = entries.length;
        entries = entries.filter((e) => !e.is_seed);
        return sendJson(res, 200, { removed: before - entries.length });
      }
    }
    if (path === '/api/admin/hof/export' && method === 'GET') {
      const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const lines = [['id', 'display_name', 'topic', 'score', 'required', 'review_line', 'scenario', 'status', 'is_seed', 'rank', 'created_at', 'remove_reason'].join(',')];
      for (const e of entries) lines.push([e.id, e.display_name, e.topic, e.score, e.required, e.review_line, e.scenario?.name || '', e.status, e.is_seed, e.rank ?? '', e.created_at, e.remove_reason].map(esc).join(','));
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="hall-of-fame-export.csv"', ...SEC });
      res.end(lines.join('\r\n') + '\r\n'); return true;
    }
    if (path === '/api/admin/hof' && method === 'GET') {
      const status = query.get('status') || 'pending';
      if (!['pending', 'approved', 'rejected', 'removed'].includes(status)) return fail(res, 400, 'validation_failed', 'validation failed', [{ field: 'status', message: 'must be pending, approved, rejected or removed' }]);
      let limit = Number(query.get('limit') || 20); if (!Number.isFinite(limit)) limit = 20;
      limit = Math.min(100, Math.max(1, Math.trunc(limit)));
      const cursorRaw = query.get('cursor'); // stable id cursor (last seen entry id), not a fragile offset
      const list = entries.filter((e) => e.status === status)
        .sort((a, b) => status === 'approved' ? ((a.rank ?? 9999) - (b.rank ?? 9999)) || b.score - a.score : b.created_at.localeCompare(a.created_at));
      let offset = 0;
      if (cursorRaw) { const idx = list.findIndex((e) => e.id === cursorRaw); offset = idx >= 0 ? idx + 1 : 0; }
      const page = list.slice(offset, offset + limit);
      const next = offset + page.length < list.length && page.length ? page[page.length - 1].id : null;
      return sendJson(res, 200, { entries: page.map(publicEntry), total: list.length, next_cursor: next, status });
    }
    m = /^\/api\/admin\/hof\/([^/]+)\/(approve|reject|remove)$/.exec(path);
    if (m && method === 'POST') {
      const id = decodeURIComponent(m[1]); const action = m[2];
      let body = {}; try { body = (await readJson(req)) || {}; } catch { return fail(res, 400, 'validation_failed', 'invalid JSON', [{ field: '', message: 'invalid JSON' }]); }
      const reason = typeof body.reason === 'string' ? body.reason : '';
      if (reason.length > 200) return fail(res, 400, 'validation_failed', 'validation failed', [{ field: 'reason', message: 'must be at most 200 characters' }]);
      const e = entries.find((x) => x.id === id);
      if (!e) return fail(res, 404, 'not_found', 'entry not found');
      if (action === 'approve' && e.id.startsWith('hof_flaky500')) return fail(res, 500, 'internal', 'forced failure (fake)');
      const nowIso = new Date().toISOString();
      if (action === 'approve') {
        if (e.status !== 'pending') return fail(res, 409, 'conflict', `entry is ${e.status}, not pending`);
        e.status = 'approved'; e.approved_at = nowIso;
        const maxRank = entries.reduce((mx, x) => Math.max(mx, x.status === 'approved' && typeof x.rank === 'number' ? x.rank : 0), 0);
        e.rank = maxRank + 1;
        e.audit.push({ at: nowIso, actor: 'admin', action: 'approve', reason });
      } else if (action === 'reject') {
        if (e.status !== 'pending') return fail(res, 409, 'conflict', `entry is ${e.status}, not pending`);
        e.status = 'rejected'; e.remove_reason = reason; e.audit.push({ at: nowIso, actor: 'admin', action: 'reject', reason });
      } else {
        if (e.status === 'removed' || e.status === 'rejected') return fail(res, 409, 'conflict', `entry is already ${e.status}`);
        e.status = 'removed'; e.remove_reason = reason; e.removed_at = nowIso; e.audit.push({ at: nowIso, actor: 'admin', action: 'remove', reason });
      }
      return sendJson(res, 200, publicEntry(e));
    }
    return false;
  }

  /* minimal non-HoF admin surface for qa/admin/run.mjs */
  const scenarios = [
    ['velvet-rope', 'Velvet Rope'], ['vinyl-vault', 'Vinyl Vault'], ['moon-cheese-society', 'Moon Cheese Society'],
    ['regional-manager', 'Regional Manager'], ['retired-wrestler', 'Retired Wrestler'], ['suspicious-grandmother', 'Suspicious Grandmother'],
  ].map(([id, name], i) => ({
    id, name, mission: `Mission for ${name}: talk like an expert.`, enabled: i !== 2, character_card: null,
    script: { intro: `Halt from ${name}. Topic?`, ask_topic: "What's your topic?", start_larp: 'Alright, start LARPing about {topic}. Convince me.', thinking: 'Hmm…', judging_lines: ['Line one.', 'Line two.'] },
    templates: { granted_strong: ['Great on {topic}.'], granted: ['Good on {topic}.'], denied: ['Not convinced on {topic}.'], denied_hard: ['No.'], too_quiet: ['Louder.'], injection: ['No tricks.'] },
  }));
  const reports = [0, 1].map((i) => ({
    session_id: `sess_qa_fake_${i}_abcdefgh`, scenario_id: 'velvet-rope', topic: `fake topic ${i}`, created_at: minutesAgo(30 + i * 40),
    rubric_version: 1, bluff_score: i ? 70 : 20, verdict: i ? 'suspicious' : 'credible', confidence: 0.8,
    access: i ? 'denied' : 'granted', band: i ? 'denied' : 'granted', review_line: `Fake review ${i} on fake topic ${i}.`,
    highlights: [], summary: 'fake summary', threshold: 50, rule_scores: [], claim_checks: [], injection: { detected: false, matches: [] },
    transcripts: { topic: 'fake topic', larp: 'fake larp transcript for QA' },
  }));

  async function handleApi(req, res, path, query) {
    if (path.startsWith('/api/hof') || path.startsWith('/api/admin/hof')) {
      const handled = await handleHof(req, res, path, query);
      if (handled !== false) return true;
    }
    const method = req.method;
    if (path === '/api/health' && method === 'GET') {
      const pending = entries.filter((e) => e.status === 'pending');
      const oldestMs = pending.length ? Date.now() - Math.min(...pending.map((e) => new Date(e.created_at).getTime())) : null;
      return sendJson(res, 200, { ok: true, rubric_version: 1, ai_configured: true, hof_pending: pending.length, hof_oldest_pending_age_ms: oldestMs });
    }
    if (!tokenOk(req.headers.authorization)) { fail(res, 401, 'unauthorized', 'Unauthorized'); return true; }
    if (path === '/api/admin/latency' && method === 'GET') {
      return sendJson(res, 200, { window: 200, steps: {
        session_create_ms: { n: 12, p50: 40, p90: 90, max: 140 },
        topic_total_ms: { n: 9, p50: 2400, p90: 3600, max: 4100 },
        tts_ttfb_greeting_ms: { n: 12, p50: 700, p90: 1400, max: 1900 },
        judge_total_ms: { n: 8, p50: 8200, p90: 10800, max: 12900 },
        factcheck: { n: 8, p50: 1600, p90: 2400, max: 2900 },
      } });
    }
    if (path === '/api/rules' && method === 'GET') {
      if (!rulesCache) { const raw = JSON.parse(await readFile(rulesFile, 'utf8')); rulesCache = raw.rules.map((r) => ({ ...r, builtin: true })); }
      return sendJson(res, 200, { version: 1, rules: rulesCache });
    }
    let m = /^\/api\/rules\/([^/]+)$/.exec(path);
    if (m && method === 'PUT') {
      if (!rulesCache) { const raw = JSON.parse(await readFile(rulesFile, 'utf8')); rulesCache = raw.rules.map((r) => ({ ...r, builtin: true })); }
      const rule = rulesCache.find((r) => r.id === decodeURIComponent(m[1]));
      if (!rule) return fail(res, 404, 'not_found', 'rule not found');
      const body = (await readJson(req)) || {};
      if ('weight' in body && (!Number.isInteger(body.weight) || body.weight < 1 || body.weight > 100)) return fail(res, 400, 'validation_failed', 'validation failed', [{ field: 'weight', message: 'must be 1-100' }]);
      Object.assign(rule, body); return sendJson(res, 200, rule);
    }
    if (path === '/api/settings' && method === 'GET') return sendJson(res, 200, thresholds);
    if (path === '/api/settings' && method === 'PUT') {
      const body = (await readJson(req)) || {};
      if (!Number.isInteger(body.access_threshold) || body.access_threshold < 1 || body.access_threshold > 99) return fail(res, 400, 'validation_failed', 'validation failed', [{ field: 'access_threshold', message: 'must be a whole number 1-99' }]);
      thresholds = { access_threshold: body.access_threshold }; return sendJson(res, 200, thresholds);
    }
    if (path === '/api/scenarios' && method === 'GET') return sendJson(res, 200, scenarios);
    m = /^\/api\/scenarios\/([^/]+)$/.exec(path);
    if (m && method === 'GET') { const sc = scenarios.find((s) => s.id === decodeURIComponent(m[1])); if (!sc) return fail(res, 404, 'not_found', 'not found'); return sendJson(res, 200, sc); }
    if (m && method === 'PUT') {
      const sc = scenarios.find((s) => s.id === decodeURIComponent(m[1]));
      if (!sc) return fail(res, 404, 'not_found', 'not found');
      const body = (await readJson(req)) || {};
      if ('enabled' in body) sc.enabled = !!body.enabled;
      return sendJson(res, 200, sc);
    }
    if (path === '/api/reports' && method === 'GET') {
      const limit = Math.min(200, Math.max(1, Number(query.get('limit') || 50) || 50));
      return sendJson(res, 200, reports.slice(0, limit).map(({ session_id, created_at, topic, scenario_id, access, bluff_score, verdict, confidence, rubric_version }) => ({ session_id, created_at, topic, scenario_id, access, bluff_score, verdict, confidence, rubric_version })));
    }
    m = /^\/api\/reports\/([^/]+)$/.exec(path);
    if (m && method === 'GET') { const r = reports.find((x) => x.session_id === decodeURIComponent(m[1])); if (!r) return fail(res, 404, 'not_found', 'not found'); return sendJson(res, 200, r); }
    fail(res, 404, 'not_found', 'no such route');
    return true;
  }

  const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
  const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'";
  async function serveStatic(res, pathname) {
    let rel = pathname.slice('/admin/'.length) || 'index.html';
    if (rel.endsWith('/')) rel += 'index.html';
    let decoded; try { decoded = decodeURIComponent(rel); } catch { return fail(res, 400, 'validation_failed', 'bad path'); }
    const file = resolve(adminDir, normalize(decoded));
    const type = TYPES[extname(file)];
    if (!file.startsWith(adminDir + sep) || !type) return fail(res, 404, 'not_found', 'not found');
    try {
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': type, 'Content-Security-Policy': CSP, ...SEC });
      res.end(data);
    } catch { fail(res, 404, 'not_found', 'not found'); }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost');
      if (pathname === '/' || pathname === '/admin') { res.writeHead(302, { Location: '/admin/' }); res.end(); return; }
      if (pathname.startsWith('/admin/')) return await serveStatic(res, pathname);
      if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname.replace(/\/+$/, '') || '/', searchParams);
      return fail(res, 404, 'not_found', 'not found');
    } catch (e) {
      console.error(e);
      if (!res.headersSent) fail(res, 500, 'internal', 'internal error'); else res.end();
    }
  });
  server.fakeHofState = () => ({ entries, settings: hofSettings });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || process.env.FAKE_HOF_PORT || 8832);
  const host = process.env.HOST || '127.0.0.1';
  const server = createFakeHofServer();
  server.listen(port, host, () => console.log(`fake-hof listening on http://${host}:${port}/admin/ (token from ADMIN_TOKEN env; in-memory state)`));
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
}
