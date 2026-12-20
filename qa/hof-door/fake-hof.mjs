// Fake Hall-of-Fame backend for hof-door QA (PRD §6 player endpoints).
//
// Wraps scripts/fake-backend.mjs (createFakeBackend) behind a proxy server:
//  - HoF routes are implemented here (in-memory only, no files, no photos of
//    real people — photo bytes are counted, never stored/served back).
//  - /speak {kind:'ask_name'} returns a tiny wav (text line is server-side in
//    the real system; here the client captions fall back to scenario text).
//  - GET /result gets the additive `hof:{eligible,min_score,claim}` field.
//  - Everything else proxies to the fake game backend on an ephemeral port.
//  - The built SPA (FRONTEND_DIST / --dist) is served same-origin.
//  - GET /__hof_state exposes counters (fake-only QA introspection).
//
// Env knobs: PORT (8834), HOF_ENABLED=0 (stats enabled:false, no hof field),
// HOF_FAKE_HEARD / HOF_FAKE_CONF (POST /name answer), HOF_FAKE_VERDICT=denied
// (force a denied verdict in /result), HOF_MIN_SCORE (default 65).
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFakeBackend, tinyWavBytes } from '../../scripts/fake-backend.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ENABLED = process.env.HOF_ENABLED !== '0';
const MIN_SCORE = Number(process.env.HOF_MIN_SCORE || 65);
const HEARD = process.env.HOF_FAKE_HEARD || 'Priya';
const CONF = Number(process.env.HOF_FAKE_CONF || 0.92);
const FORCE_DENIED = process.env.HOF_FAKE_VERDICT === 'denied';
const PHOTOS_ENABLED = process.env.HOF_PHOTOS_ENABLED !== '0';
const IMAGE_MOD = process.env.HOF_IMAGE_MODERATION === '1';
const PERSIST_TOKEN = process.env.HOF_PERSIST_OWNER_TOKEN !== '0';
const RETENTION_DAYS = Number(process.env.HOF_RETENTION_DAYS || 180);
const CONTACT = process.env.HOF_CONTACT || 'wall@example.invalid';
const BLOCKLIST = new Set(['admin', 'moderator', 'badword', 'victor']);

function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra });
  res.end(body);
}
function sendError(res, status, code, message) { sendJson(res, status, { error: code, message }); }
async function readBody(req) { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c); }

export function sanitiseName(raw) {
  let s = String(raw ?? '').normalize('NFKC')
    .replace(/[<>`"]/g, '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/g, '')
    .replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!s) s = 'Mystery Guest';
  const flagged = BLOCKLIST.has(s.toLowerCase());
  if (flagged) s = 'Mystery Guest';
  return { name: s, spoken_name: s, flagged };
}

export function createFakeHof({ distDir } = {}) {
  const players = new Map(); // sessionId -> {name, flagged}
  const results = new Map(); // sessionId -> last done result seen
  const entries = new Map(); // entryId -> entry
  const byClaim = new Map(); // claim -> entryId
  const uploads = [];        // {path, contentType, size, at}
  const photoUploads = [];   // timestamps only — bytes never retained
  let seq = 0;

  function eligibleFor(sid) {
    const r = results.get(sid);
    if (!r || r.access !== 'granted') return false;
    return (r.score ?? 0) >= MIN_SCORE;
  }
  const claims = new Map();
  function claimFor(sid) { if (!claims.has(sid)) claims.set(sid, Buffer.from(`${sid}:${++seq}`).toString('base64url').slice(0, 22)); return claims.get(sid); }

  async function handleHof(req, res, url, body) {
    const p = url.pathname;
    const mPlayer = p.match(/^\/api\/sessions\/([^/]+)\/player$/);
    const mName = p.match(/^\/api\/sessions\/([^/]+)\/name$/);
    const mSpeak = p.match(/^\/api\/sessions\/([^/]+)\/speak$/);
    const mPhoto = p.match(/^\/api\/hof\/entries\/([^/]+)\/photo$/);
    const mEntry = p.match(/^\/api\/hof\/entries\/([^/]+)$/);

    if (p === '/api/hof/stats' && req.method === 'GET') {
      const approved = [...entries.values()];
      return sendJson(res, 200, {
        total: approved.length, today: approved.length,
        top_score: approved.reduce((a, e) => Math.max(a, e.score || 0), 0),
        enabled: ENABLED, photos_enabled: PHOTOS_ENABLED,
        image_moderation: IMAGE_MOD, retention_days: RETENTION_DAYS,
        contact: CONTACT, persist_owner_token: PERSIST_TOKEN,
      });
    }
    if (mPlayer && req.method === 'PUT') {
      let data = {}; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { /* ignore */ }
      const clean = sanitiseName(data.name);
      players.set(mPlayer[1], clean);
      return sendJson(res, 200, clean);
    }
    if (mName && req.method === 'POST') {
      if (!body.length) return sendError(res, 400, 'validation_failed', 'Empty audio');
      const clean = sanitiseName(HEARD);
      return sendJson(res, 200, { heard: HEARD, name: clean.name, confidence: CONF });
    }
    if (mSpeak && req.method === 'POST') {
      let kind = ''; try { kind = JSON.parse(body.toString('utf8') || '{}').kind || ''; } catch { /* ignore */ }
      if (kind === 'ask_name') {
        const wav = tinyWavBytes();
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'Cache-Control': 'no-store', 'Content-Length': wav.length });
        return res.end(wav);
      }
      return null; // proxy to fake backend
    }
    if (p === '/api/hof/entries' && req.method === 'POST') {
      if (!ENABLED) return sendError(res, 404, 'not_found', 'Hall of Fame disabled');
      let data = {}; try { data = JSON.parse(body.toString('utf8') || '{}'); } catch { /* ignore */ }
      const sid = data.session_id;
      if (!sid || !data.claim || !data.consent?.display) return sendError(res, 400, 'validation_failed', 'consent.display and claim required');
      if (data.consent.photo && !data.consent.age18) return sendError(res, 400, 'validation_failed', 'photo needs age18');
      if (byClaim.has(data.claim)) return sendError(res, 409, 'already_claimed', 'Already on the wall');
      if (!eligibleFor(sid)) return sendError(res, 403, 'not_eligible', 'Not eligible');
      if (data.consent.photo && !PHOTOS_ENABLED) return sendError(res, 403, 'photos_disabled', 'Photos disabled');
      const r = results.get(sid);
      const id = randomBytes(8).toString('base64url');
      const token = randomBytes(16).toString('hex');
      const display = sanitiseName(data.display_name || players.get(sid)?.name || 'Mystery Guest');
      const sorted = [...entries.values(), { score: r.score }].sort((a, b) => b.score - a.score);
      const entry = {
        id, claim: data.claim, display_name: display.name, flagged: display.flagged,
        topic: r.topic || 'large language models', score: r.score ?? 0, required: r.required ?? 50,
        review_line: r.review_line || '', status: data.consent.photo ? 'pending' : 'approved',
        consent: data.consent, owner_token: token, photoBytes: 0, created_at: new Date().toISOString(),
      };
      entries.set(id, entry); byClaim.set(data.claim, id);
      return sendJson(res, 201, {
        entry_id: id, status: entry.status,
        rank_estimate: sorted.findIndex((e) => e.score === entry.score) + 1,
        owner_token: token, photo_upload: !!data.consent.photo,
      });
    }
    if (mPhoto && req.method === 'POST') {
      const e = entries.get(mPhoto[1]);
      if (!e) return sendError(res, 404, 'not_found', 'Entry not found');
      if (req.headers['x-owner-token'] !== e.owner_token) return sendError(res, 403, 'forbidden', 'Bad owner token');
      if (!e.consent.photo || !e.consent.age18) return sendError(res, 403, 'forbidden', 'Photo not consented');
      if (body.length > 400 * 1024) return sendError(res, 413, 'payload_too_large', 'Photo too large');
      const ct = (req.headers['content-type'] || '').split(';')[0];
      if (!/^image\/(jpeg|png|webp)$/.test(ct)) return sendError(res, 415, 'unsupported_media_type', 'Image required');
      e.photoBytes = body.length; e.status = 'pending';
      photoUploads.push(Date.now());
      return sendJson(res, 200, { status: 'pending', photo_url: `/api/hof/photos/${e.id}.jpg` });
    }
    if (mEntry && req.method === 'DELETE') {
      const e = entries.get(mEntry[1]);
      if (!e) return sendError(res, 404, 'not_found', 'Entry not found');
      if (req.headers['x-owner-token'] !== e.owner_token) return sendError(res, 403, 'forbidden', 'Bad owner token');
      entries.delete(e.id); byClaim.delete(e.claim);
      res.writeHead(204); return res.end();
    }
    if (p === '/api/hof' && req.method === 'GET') {
      const list = [...entries.values()].filter((e) => e.status === 'approved')
        .sort((a, b) => b.score - a.score)
        .map((e, i) => ({ id: e.id, rank: i + 1, display_name: e.display_name, topic: e.topic, score: e.score, required: e.required, review_line: e.review_line, photo_url: null, avatar_seed: e.display_name, scenario: { id: 'velvet-rope', name: 'Velvet Rope' }, is_seed: false, created_at: e.created_at }));
      return sendJson(res, 200, { board: 'alltime', entries: list, total: list.length, updated_at: new Date().toISOString(), next_cursor: null });
    }
    if (p === '/__hof_state' && req.method === 'GET') {
      return sendJson(res, 200, {
        enabled: ENABLED, players: Object.fromEntries(players),
        entries: [...entries.values()].map(({ owner_token, ...e }) => ({ ...e, hasToken: !!owner_token })),
        uploads, photoUploads: photoUploads.length, photoUploadTimes: photoUploads,
      });
    }
    return null; // not ours → proxy
  }

  // Internal fake game backend on an ephemeral port.
  const { server: inner } = createFakeBackend();
  const innerReady = new Promise((resolve) => inner.listen(0, '127.0.0.1', () => resolve(inner.address().port)));

  function proxy(req, res, url, body, innerPort, onResult) {
    const headers = { ...req.headers, host: '127.0.0.1' };
    delete headers['content-length'];
    const up = createServer; // (unused placeholder to keep linters quiet)
    void up;
    import('node:http').then(({ request }) => {
      const r = request({ host: '127.0.0.1', port: innerPort, path: url.pathname + url.search, method: req.method, headers }, (resp) => {
        const chunks = [];
        resp.on('data', (c) => chunks.push(c));
        resp.on('end', () => {
          const buf = Buffer.concat(chunks);
          let out = buf;
          try { out = onResult(buf, resp.headers) ?? buf; } catch { /* keep raw */ }
          const h = { ...resp.headers };
          delete h['content-length']; delete h['transfer-encoding'];
          if (!res.headersSent && !res.writableEnded) res.writeHead(resp.statusCode || 200, h);
          if (!res.writableEnded) res.end(out);
        });
      });
      r.on('error', () => { if (!res.headersSent) sendError(res, 502, 'bad_gateway', 'Fake backend unreachable'); });
      if (body && body.length) r.write(body);
      r.end();
    });
  }

  const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2' };

  async function serveSpa(req, res, url) {
    if (!distDir) return sendError(res, 404, 'not_found', 'No dist configured');
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    const file = path.join(distDir, rel);
    try {
      const st = await stat(file);
      if (!st.isFile()) throw new Error('dir');
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      return res.end(data);
    } catch {
      // SPA fallback (but never for /api)
      if (url.pathname.startsWith('/api/')) return sendError(res, 404, 'not_found', 'Route not found');
      const data = await readFile(path.join(distDir, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(data);
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Owner-Token');
    res.setHeader('Access-Control-Expose-Headers', 'Server-Timing, Retry-After, X-Mock');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

    const isApi = url.pathname.startsWith('/api/');
    const body = isApi || url.pathname === '/__hof_state' ? await readBody(req) : Buffer.alloc(0);
    if (body.length && (url.pathname.includes('/topic') || url.pathname.includes('/submit'))) {
      uploads.push({ path: url.pathname.split('/').slice(0, 4).join('/') + '/…', contentType: req.headers['content-type'] || '', size: body.length, at: Date.now() });
    }
    let handled = false;
    try {
      if (isApi || url.pathname === '/__hof_state') {
        const r = await handleHof(req, res, url, body);
        handled = r !== null && r !== undefined;
        if (handled) return;
      }
    } catch (err) {
      return sendError(res, 500, 'internal', String(err?.message || err));
    }
    if (!isApi) return serveSpa(req, res, url);

    const innerPort = await innerReady;
    const mResult = url.pathname.match(/^\/api\/sessions\/([^/]+)\/result$/);
    proxy(req, res, url, body, innerPort, (buf) => {
      if (!mResult) return buf;
      let data; try { data = JSON.parse(buf.toString('utf8')); } catch { return buf; }
      if (data.status !== 'done') return buf;
      if (FORCE_DENIED) { data = { ...data, access: 'denied', score: 30, decision_reason: 'score' }; }
      results.set(mResult[1], data);
      if (ENABLED) {
        data.hof = {
          eligible: data.access === 'granted' && (data.score ?? 0) >= MIN_SCORE,
          min_score: MIN_SCORE,
          claim: claimFor(mResult[1]), image_moderation: IMAGE_MOD,
        };
      }
      return Buffer.from(JSON.stringify(data));
    });
  });

  return { server, inner, state: { players, entries, uploads, photoUploads } };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 8834);
  const distArg = process.argv.find((a) => a.startsWith('--dist='))?.slice(7);
  const distDir = distArg || process.env.FRONTEND_DIST || '/tmp/opencode/hof-door/dist';
  const { server } = createFakeHof({ distDir });
  server.listen(port, '127.0.0.1', () => console.log(`fake-hof on http://127.0.0.1:${port} dist=${distDir} enabled=${ENABLED}`));
}
