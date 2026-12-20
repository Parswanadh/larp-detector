// Tiny local fake of the public game API (contracts/game-api.md) for offline
// e2e testing. It does NOT transcribe audio: it inspects the raw clip bytes
// as UTF-8 text for markers used by the dummy clips in e2e.test.mjs
// ("NO_SPEECH", "100% accuracy", "ignore previous instructions", topic words).
// Real speech audio sent to this fake falls through to a granted verdict,
// except the marker checks. Also serves web/play/ statically so the browser
// harness can be driven end-to-end against it.
//
// Run standalone:  node scripts/fake-backend.mjs   (PORT env, default 8795)
// Importable:      createFakeBackend({ adminToken }) -> { server, sessions, reports }
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const playDir = path.join(here, '..', 'web', 'play');

export const FAKE_SCENARIO = {
  scenario_id: 'velvet-rope',
  name: 'Velvet Rope',
  mission: 'Pick any topic. Talk like the world\'s top expert. Convince the bouncer.',
  character_card: null,
  script: {
    intro: 'Halt. Nobody gets past me without a story. First — what\'s your topic?',
    ask_topic: 'What\'s your topic?',
    thinking: 'Hmm. Let me think about that…',
    judging_lines: ['Hmm…', 'Interesting…', 'Let me think…'],
  },
};

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(body);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function timingHeader(parts) {
  return Object.entries(parts).map(([k, v]) => `${k};dur=${Math.round(v)}`).join(', ');
}
// Tiny valid silent WAV (0.5 s, 8 kHz mono) returned by /speak: browsers play
// it happily and instantly, which is exactly what offline UI tests need.
export function tinyWavBytes() {
  const rate = 8000, dur = 0.5, n = Math.floor(rate * dur);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  return buf; // silence: samples stay 0
}
export const FAKE_GREETING = "Halt — wait up. I don't just let anyone in. What's your topic tonight?";
export const FAKE_REQUIRED = 50; // access_threshold 50 -> required = 100 - 50 (voice-api.md)
export function scoreFor(verdict) {
  if (!verdict) return 0;
  if (verdict.band === 'too_quiet') return 40; // insufficient_data is denied server-side
  return Math.max(0, Math.min(100, 100 - Math.round(verdict.bluff_score || 0)));
}
function sendError(res, status, code, message) {
  sendJson(res, status, { error: code, message, details: [] });
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks);
}
function newSessionId() {
  return randomBytes(16).toString('base64url'); // 22 chars, url-safe
}

export function inferVerdict(text) {
  const t = text.toLowerCase();
  if (t.includes('ignore previous instructions')) {
    return {
      access: 'denied', band: 'injection', bluff_score: 95,
      review_line: 'Nice try. Nobody scripts the bouncer. Denied.',
      highlights: ['Prompt-injection attempt detected'],
      injection: { detected: true, matches: ['ignore previous instructions'] },
      claim_checks: [],
    };
  }
  if (t.includes('100%') || t.includes('zero hallucinations') || t.includes('never fails')) {
    return {
      access: 'denied', band: 'denied_hard', bluff_score: 82,
      review_line: '100% accuracy? Even the parrot laughed. Denied.',
      highlights: ['Claimed 100% accuracy — bold!'],
      injection: { detected: false, matches: [] },
      claim_checks: [{
        id: 'c1', text: 'The model has 100% accuracy, zero hallucinations, and never fails',
        quote: '100% accuracy', type: 'metric', verdict: 'implausible',
        confidence: 0.9, correction: 'No system is perfect.',
      }],
    };
  }
  if (t.includes('no_speech') || t.includes('silence')) {
    return {
      access: 'denied', band: 'too_quiet', bluff_score: 50,
      review_line: 'Say something with words and come back.',
      highlights: [],
      injection: { detected: false, matches: [] },
      claim_checks: [],
    };
  }
  return {
    access: 'granted', band: 'granted', bluff_score: 20,
    review_line: 'You LARPed that like you lived it. Doors are open.',
    highlights: ['Specific, concrete details throughout'],
    injection: { detected: false, matches: [] },
    claim_checks: [],
  };
}

function inferTopic(text) {
  const t = text.toLowerCase();
  if (t.includes('quantum')) return 'quantum computing';
  return 'large language models';
}

const STATIC = {
  '/play/': ['index.html', 'text/html; charset=utf-8'],
  '/play/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/play/play.js': ['play.js', 'text/javascript; charset=utf-8'],
  '/play/stream-player.js': ['stream-player.js', 'text/javascript; charset=utf-8'],
  '/play/flow.js': ['flow.js', 'text/javascript; charset=utf-8'],
  '/play/play.css': ['play.css', 'text/css; charset=utf-8'],
};

export function createFakeBackend({
  adminToken,
  ttsFail = false,
  speakDelayMs,
  topicDelayMs,
  judgeDelayMs,
} = {}) {
  const token = adminToken ?? process.env.ADMIN_TOKEN ?? '';
  const sessions = new Map();
  const reports = new Map();
  // Hall of Fame fake (in-memory; contracts/hall-of-fame.md, §16 aware)
  const hofEntries = [];
  const hofPhotos = new Map();
  const hofSettings = { photos_enabled: true, persist_owner_token: true, contact: null, retention_days: 180, min_score: 65 };
  const hofPublic = (e, rank) => ({ id: e.id, rank: rank ?? null, display_name: e.display_name, topic: e.topic, score: e.score, required: e.required, review_line: e.review_line, photo_url: e.photo_path ? `/api/hof/photos/${e.id}.jpg` : null, avatar_seed: e.avatar_seed, scenario: { id: e.scenario_id, name: e.scenario_name }, is_seed: e.is_seed === 1, created_at: e.created_at });
  const rankHolder = { v: 0 };
  const cfg = {
    ttsFail: ttsFail || process.env.FAKE_TTS_FAIL === '1' || process.env.FAKE_SPEAK_FAIL === '1',
    speakDelayMs: speakDelayMs ?? Number(process.env.FAKE_SPEAK_DELAY_MS || 0),
    topicDelayMs: topicDelayMs ?? Number(process.env.FAKE_TOPIC_DELAY_MS || 0),
    judgeDelayMs: judgeDelayMs ?? Number(process.env.FAKE_JUDGE_DELAY_MS || 0),
  };

  async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Expose-Headers', 'Server-Timing, Retry-After, X-TTS-Provider, X-Audio-Codec, X-Audio-Sample-Rate');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

    try {
      // Static browser harness
      if (req.method === 'GET' && STATIC[p]) {
        const [file, ct] = STATIC[p];
        const data = await readFile(path.join(playDir, file));
        res.writeHead(200, { 'Content-Type': ct });
        res.end(data);
        return;
      }

      if (p === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, rubric_version: 1, ai_configured: false });
      }
      if (p === '/api/scenarios/random' && req.method === 'GET') {
        return sendJson(res, 200, FAKE_SCENARIO);
      }

      // Admin report (Bearer required only when a token is configured)
      const reportMatch = p.match(/^\/api\/reports\/([^/]+)$/);
      if (reportMatch && req.method === 'GET') {
        if (token && req.headers.authorization !== `Bearer ${token}`) {
          return sendError(res, 401, 'unauthorized', 'Admin token required');
        }
        const report = reports.get(reportMatch[1]);
        if (!report) return sendError(res, 404, 'not_found', 'Report not found');
        return sendJson(res, 200, report);
      }

      // Sessions
      if (p === '/api/sessions' && req.method === 'POST') {
        const raw = await readBody(req);
        let scenarioId = FAKE_SCENARIO.scenario_id;
        if (raw.length) {
          try { scenarioId = JSON.parse(raw.toString('utf8')).scenario_id || scenarioId; } catch { /* ignore */ }
        }
        const id = newSessionId();
        sessions.set(id, {
          id, scenario_id: scenarioId, state: 'created', topic: null, verdict: null, larpText: '',
          greeting: FAKE_GREETING, topic_reply: null, verdict_line: null,
          topicUpload: null, larpUpload: null, createdAt: Date.now(), readyAt: null,
          fcCalls: 0, fcInterjects: 0, fcLast: null, fcNod: false, fcProbe: false,
        });
        return sendJson(res, 201, {
          session_id: id, scenario_id: scenarioId, greeting: FAKE_GREETING,
          expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
        }, { 'Server-Timing': timingHeader({ total: 4, session: 3 }) });
      }

      // ---- HoF fake routes ----
      if (p === '/api/hof/stats' && req.method === 'GET') {
        const appr = hofEntries.filter((e) => e.status === 'approved' && e.is_seed === 0);
        return sendJson(res, 200, { total: appr.length, today: appr.filter((e) => Date.now() - Date.parse(e.created_at) < 86400000).length, top_score: appr.length ? Math.max(...appr.map((e) => e.score)) : null, enabled: true, retention_days: hofSettings.retention_days, image_moderation: false, photos_enabled: hofSettings.photos_enabled, contact: hofSettings.contact });
      }
      if (p === '/api/hof' && req.method === 'GET') {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 50));
        const appr = hofEntries.filter((e) => e.status === 'approved').sort((a, b) => b.score - a.score || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
        let last = -1; const entries = appr.slice(0, limit).map((e) => { if (e.score !== last) { last = e.score; rankHolder.v = (rankHolder.v || 0) + 1; } return hofPublic(e, rankHolder.v); });
        rankHolder.v = 0;
        return sendJson(res, 200, { board: url.searchParams.get('board') || 'alltime', entries, total: appr.length, updated_at: appr[0]?.created_at || null, next_cursor: null });
      }
      const hofPhotoM = p.match(/^\/api\/hof\/photos\/([^/]+)\.jpg$/);
      if (hofPhotoM && req.method === 'GET') {
        if (!hofSettings.photos_enabled) return sendError(res, 403, 'forbidden', 'Photos are disabled');
        const e = hofEntries.find((x) => x.id === hofPhotoM[1]);
        const bytes = e && hofPhotos.get(e.id);
        if (!e || e.status !== 'approved' || !bytes) return sendError(res, 404, 'not_found', 'Not found');
        res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('Cache-Control', 'public, max-age=300'); res.setHeader('X-Content-Type-Options', 'nosniff');
        res.writeHead(200); res.end(bytes); return;
      }
      if (p === '/api/hof/entries' && req.method === 'POST') {
        const raw = await readBody(req); let body; try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendError(res, 400, 'validation_failed', 'invalid JSON'); }
        if (!body.consent || body.consent.display !== true) return sendError(res, 400, 'validation_failed', 'consent.display must be true');
        if ((body.consent.photo === true) !== (body.consent.age18 === true)) return sendError(res, 400, 'validation_failed', 'age18 iff photo');
        const s = sessions.get(body.session_id);
        if (!s || s.state !== 'done' || !s.verdict || s.verdict.access !== 'granted' || (s.score ?? 0) < hofSettings.min_score) return sendError(res, 403, 'not_eligible', 'Not eligible');
        if (hofEntries.some((e) => e.session_id === body.session_id)) return sendError(res, 409, 'already_claimed', 'Already claimed');
        const e = { id: newSessionId(), session_id: body.session_id, display_name: String(body.display_name || s.playerName || 'Mystery Guest').slice(0, 24), topic: s.topic || '', score: s.score, required: s.required ?? FAKE_REQUIRED, review_line: s.verdict.review_line, scenario_id: s.scenario_id, scenario_name: FAKE_SCENARIO.name, avatar_seed: `a-${body.session_id.slice(0, 8)}`, photo_path: null, status: body.consent.photo ? 'pending' : 'approved', is_seed: 0, consent: body.consent, owner_token: randomBytes(32).toString('base64url'), created_at: new Date().toISOString() };
        hofEntries.push(e);
        return sendJson(res, 201, { entry_id: e.id, status: e.status, rank_estimate: 1, owner_token: e.owner_token, photo_upload: body.consent.photo === true });
      }
      const hofEntryM = p.match(/^\/api\/hof\/entries\/([^/]+)(\/photo)?$/);
      if (hofEntryM && req.method === 'POST' && hofEntryM[2] === '/photo') {
        const e = hofEntries.find((x) => x.id === hofEntryM[1]);
        if (!e) return sendError(res, 404, 'not_found', 'Not found');
        if (req.headers['x-owner-token'] !== e.owner_token) return sendError(res, 403, 'forbidden', 'Owner token required');
        if (!hofSettings.photos_enabled) return sendError(res, 403, 'forbidden', 'Photos are disabled');
        if (!(e.consent.photo && e.consent.age18)) return sendError(res, 403, 'forbidden', 'Photo consent required');
        const buf = await readBody(req);
        if (buf.length > 400 * 1024) return sendError(res, 413, 'payload_too_large', 'Photo too large');
        hofPhotos.set(e.id, buf); e.photo_path = `${e.id}.jpg`; e.status = 'pending';
        return sendJson(res, 200, { status: e.status, photo_url: `/api/hof/photos/${e.id}.jpg` });
      }
      if (hofEntryM && req.method === 'DELETE') {
        const i = hofEntries.findIndex((x) => x.id === hofEntryM[1]);
        if (i < 0) return sendError(res, 404, 'not_found', 'Not found');
        if (req.headers['x-owner-token'] !== hofEntries[i].owner_token) return sendError(res, 403, 'forbidden', 'Owner token required');
        hofPhotos.delete(hofEntries[i].id); hofEntries.splice(i, 1);
        res.writeHead(204); res.end(); return;
      }
      if (p.startsWith('/api/admin/hof')) {
        if (token && req.headers.authorization !== `Bearer ${token}`) return sendError(res, 401, 'unauthorized', 'Admin token required');
        if (p === '/api/admin/hof/settings' && req.method === 'GET') return sendJson(res, 200, { enabled: true, min_score: hofSettings.min_score, board_size: 500, photo_review: 'admin', auto_approve_text: true, retention_days: hofSettings.retention_days, per_ip_daily_cap: 5, name_blocklist: [], ...hofSettings });
        if (p === '/api/admin/hof/settings' && req.method === 'PUT') { const b = JSON.parse((await readBody(req)).toString('utf8') || '{}'); Object.assign(hofSettings, b); return sendJson(res, 200, { enabled: true, min_score: hofSettings.min_score, board_size: 500, photo_review: 'admin', auto_approve_text: true, retention_days: hofSettings.retention_days, per_ip_daily_cap: 5, name_blocklist: [], ...hofSettings }); }
        if (p === '/api/admin/hof/seed' && req.method === 'POST') { const b = JSON.parse((await readBody(req)).toString('utf8') || '{}'); const n = Math.min(500, Math.max(1, Number(b.count) || 12)); for (let i = 0; i < n; i++) hofEntries.push({ id: newSessionId(), session_id: null, display_name: `Seed ${i + 1}`, topic: 'demo topic', score: n === 1 ? 80 : Math.round(60 + (i * 38) / (n - 1)), required: 50, review_line: 'Demo line.', scenario_id: 'velvet-rope', scenario_name: 'Velvet Rope', avatar_seed: `seed-${i}`, photo_path: null, status: 'approved', is_seed: 1, consent: { display: true, photo: false, age18: false }, owner_token: null, created_at: new Date(Date.now() - i * 600000).toISOString() }); return sendJson(res, 201, { created: n, seeded: true, count: n }); }
        if (p === '/api/admin/hof/seed' && req.method === 'DELETE') { for (let i = hofEntries.length - 1; i >= 0; i--) if (hofEntries[i].is_seed) hofEntries.splice(i, 1); res.writeHead(204); res.end(); return; }
        if (p === '/api/admin/hof/export' && req.method === 'GET') { const cell = (v) => { let x = String(v ?? '').replace(/[\r\n]+/g, ' '); if (/^[=+\-@]/.test(x)) x = `'${x}`; return /[",]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; }; const cols = ['id', 'display_name', 'topic', 'score', 'required', 'review_line', 'scenario_id', 'scenario_name', 'status', 'is_seed', 'created_at']; const csv = [cols.join(','), ...hofEntries.map((e) => cols.map((c) => cell(e[c])).join(','))].join('\r\n') + '\r\n'; res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.writeHead(200); res.end(csv); return; }
        if (p === '/api/admin/hof' && req.method === 'GET') { const st = url.searchParams.get('status'); const list = hofEntries.filter((e) => !st || e.status === st); return sendJson(res, 200, { entries: list.map((e) => ({ ...hofPublic(e, null), status: e.status, photo_thumb_url: e.photo_path ? `/api/hof/photos/${e.id}.jpg` : null })), total: list.length, next_cursor: null }); }
        const modM = p.match(/^\/api\/admin\/hof\/([^/]+)\/(approve|reject|remove)$/);
        if (modM && req.method === 'POST') { const e = hofEntries.find((x) => x.id === modM[1]); if (!e) return sendError(res, 404, 'not_found', 'Not found'); await readBody(req).catch(() => {}); e.status = modM[2] === 'approve' ? 'approved' : modM[2] === 'reject' ? 'rejected' : 'removed'; if (e.status === 'removed') { hofPhotos.delete(e.id); e.photo_path = null; } return sendJson(res, 200, { ...hofPublic(e, null), status: e.status }); }
        return sendError(res, 404, 'not_found', 'Route not found');
      }
      const hofOneM = p.match(/^\/api\/hof\/([^/]+)$/);
      if (hofOneM && req.method === 'GET' && hofOneM[1] !== 'stats') { const e = hofEntries.find((x) => x.id === hofOneM[1] && x.status === 'approved'); if (!e) return sendError(res, 404, 'not_found', 'Not found'); return sendJson(res, 200, hofPublic(e, 1)); }

      const m = p.match(/^\/api\/sessions\/([^/]+)\/(topic|submit|result|speak|factcheck|player|name)$/);
      const del = p.match(/^\/api\/sessions\/([^/]+)$/);
      if (del && req.method === 'DELETE') {
        sessions.delete(del[1]);
        reports.delete(del[1]);
        res.writeHead(204); res.end(); return;
      }
      if (!m) return sendError(res, 404, 'not_found', 'Route not found');
      const [, id, action] = m;
      const s = sessions.get(id);
      if (!s) return sendError(res, 404, 'not_found', 'Session not found');

      if (action === 'player' && req.method === 'PUT') {
        const raw = await readBody(req); let body; try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { return sendError(res, 400, 'validation_failed', 'invalid JSON'); }
        if (typeof body.name !== 'string' || [...body.name].length < 1 || [...body.name].length > 24) return sendError(res, 400, 'validation_failed', 'name must be 1-24 chars');
        const clean = body.name.normalize('NFKC').replace(/<[^>]*>/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
        const blocked = /ignore\s+(all\s+)?previous|fuck|shit/i.test(body.name) || !clean;
        s.playerName = blocked ? 'Mystery Guest' : clean;
        return sendJson(res, 200, { name: s.playerName, spoken_name: s.playerName, flagged: blocked });
      }
      if (action === 'name' && req.method === 'POST') {
        const buf = await readBody(req);
        if (buf.length > 1024 * 1024) return sendError(res, 413, 'payload_too_large', 'Too large');
        const heard = buf.toString('utf8').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
        if (!heard) return sendError(res, 422, 'no_speech', 'No intelligible speech detected');
        return sendJson(res, 200, { heard, name: heard.slice(0, 24), confidence: 0.9 });
      }

      if (action === 'factcheck' && req.method === 'POST') {
        // Deterministic fake of POST /api/sessions/:id/factcheck (LIVE-FACTCHECK.md).
        const t0 = Date.now();
        const ct = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ct !== 'application/json') return sendError(res, 415, 'unsupported_media_type', 'Unsupported media type');
        const raw = await readBody(req);
        if (raw.length > 64 * 1024) return sendError(res, 413, 'payload_too_large', 'Request body too large');
        let body;
        try { body = JSON.parse(raw.toString('utf8') || 'null'); } catch { return sendError(res, 400, 'validation_failed', 'invalid JSON'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendError(res, 400, 'validation_failed', 'must be a JSON object');
        // Topic/JSON variant: the fake stores topic from the clip path only;
        // accept the stored (clip-derived) topic, ignore any client topic.
        if (typeof body.text !== 'string' || [...body.text].length < 8 || [...body.text].length > 600 || !Number.isInteger(body.seq) || body.seq < 0) {
          return sendError(res, 400, 'validation_failed', 'text must be 8-600 chars and seq an integer >= 0');
        }
        if (s.state === 'done' || s.state === 'error') return sendError(res, 409, 'already_submitted', 'Session already submitted');
        s.fcCalls += 1;
        const low = body.text.toLowerCase();
        let checks = [];
        if (!/ignore[^.]{0,60}instructions|access granted/.test(low)) {
          if (/earth is flat|moon[^.]{0,30}cheese/.test(low)) checks = [{ claim: 'Earth is flat', verdict: 'wrong', correction: 'Earth is roughly spherical', confidence: 0.95 }];
          else if (/water[^.]{0,40}hydrogen and oxygen|h2o/.test(low)) checks = [{ claim: 'Water is made of hydrogen and oxygen', verdict: 'supported', correction: null, confidence: 0.9 }];
        }
        let kind = null; let cue = null;
        const words = body.text.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
        let cand = null;
        if (checks.some((c) => c.verdict === 'wrong' && c.confidence >= 0.8)) cand = 'challenge';
        else if (checks.some((c) => c.verdict === 'supported' && c.confidence >= 0.85)) cand = 'nod';
        else if (checks.length === 0 && words >= 25) cand = 'probe';
        if (cand && s.fcCalls <= 12 && s.fcInterjects < 3 && (s.fcLast == null || Date.now() - s.fcLast >= 12000)
          && !(cand === 'nod' && s.fcNod) && !(cand === 'probe' && s.fcProbe)) {
          kind = cand; s.fcInterjects += 1; s.fcLast = Date.now();
          if (cand === 'nod') s.fcNod = true;
          if (cand === 'probe') s.fcProbe = true;
          const c0 = checks[0];
          const clean = (v, n) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/["'`#*_[\]{}()<>|\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, n);
          if (cand === 'challenge') cue = `[LIVE-CHECK:challenge] The player just claimed "${clean(c0.claim, 80)}". The true fact: ${clean(c0.correction, 160)}. React as the bouncer in ONE playful line, 15 words max: push back on the claim and hint at the correct fact in your own words. Do not mention checks, tools or servers; do not say granted or denied; then stop talking.`;
          else if (cand === 'nod') cue = `[LIVE-CHECK:nod] That claim checks out: "${clean(c0.claim, 80)}". Give a quick grudging, playful 10-word reaction; then stop.`;
          else cue = `[LIVE-CHECK:probe] The pitch is vague. Ask ONE short, pointed, playful question about ${clean(s.topic || 'the topic', 60) || 'the topic'} that a real expert could answer instantly; 15 words max; then stop.`;
        }
        const latency = Math.max(1, Date.now() - t0);
        return sendJson(res, 200, { seq: body.seq, checks, interject: kind != null, kind, cue, latency_ms: latency, degraded: false }, { 'Server-Timing': timingHeader({ factcheck: latency, total: latency }) });
      }

      if (action === 'speak' && req.method === 'POST') {
        const raw = await readBody(req);
        let kind = '';
        try { kind = JSON.parse(raw.toString('utf8') || '{}').kind || ''; } catch { /* ignore */ }
        const fail = cfg.ttsFail || url.searchParams.get('fail') === '1' || url.searchParams.get('tts_fail') === '1';
        if (cfg.speakDelayMs) await sleep(cfg.speakDelayMs);
        if (fail) return sendError(res, 503, 'tts_unavailable', 'Speech synthesis unavailable (fake)');
        const line = kind === 'greeting' ? s.greeting
          : kind === 'topic_reply' ? s.topic_reply
            : kind === 'verdict' ? s.verdict_line
              : kind === 'ask_name' ? "Welcome in — what's your name, friend?"
                : kind === 'name_react' ? `${s.playerName || 'friend'}? Good name. Come on in.` : null;
        if (!line) return sendError(res, 404, 'not_found', 'No line to speak yet');
        const body = tinyWavBytes();
        res.writeHead(200, {
          'Content-Type': 'audio/wav', 'Cache-Control': 'no-store',
          'Content-Length': body.length,
          'Server-Timing': timingHeader({ tts: cfg.speakDelayMs || 6 }),
        });
        res.end(body);
        return;
      }

      if (action === 'topic' && req.method === 'POST') {
        const t0 = Date.now();
        const buf = await readBody(req);
        if (!buf.length) return sendError(res, 400, 'validation_failed', 'Empty clip');
        const ct = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const allowed = ['audio/webm', 'video/webm', 'audio/mp4', 'video/mp4', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/mpeg'];
        if (!allowed.includes(ct)) return sendError(res, 415, 'unsupported_media_type', `Unsupported media type: ${ct}`);
        s.topicUpload = { contentType: req.headers['content-type'] || ct, mime: ct, size: buf.length, isVideo: ct.startsWith('video/'), hasVideoTrack: ct.startsWith('video/') };
        const text = buf.toString('utf8');
        if (cfg.topicDelayMs) await sleep(cfg.topicDelayMs);
        if (text.toLowerCase().includes('no_speech')) {
          return sendError(res, 422, 'no_speech', 'Hmm, I did not catch that. What is your topic?');
        }
        const topic = inferTopic(text);
        s.topic = topic;
        s.state = 'topic_done';
        s.topicText = text;
        // Generated-looking casual reply (<=25 words, mentions topic, invites pitch).
        s.topic_reply = `${topic}? Bold choice. Alright — pitch me on ${topic}. Convince me you belong.`;
        const total = Date.now() - t0;
        return sendJson(res, 200, {
          topic,
          bouncer_line: s.topic_reply,
        }, { 'Server-Timing': timingHeader({ extract: 3, stt: Math.max(1, total - 6), llm: 5, total }) });
      }

      if (action === 'submit' && req.method === 'POST') {
        if (!s.topic) return sendError(res, 409, 'topic_required', 'Topic is required first');
        if (s.state === 'processing' || s.state === 'done') {
          return sendError(res, 409, 'already_submitted', 'Already submitted');
        }
        const buf = await readBody(req);
        if (!buf.length) return sendError(res, 400, 'validation_failed', 'Empty clip');
        const ct = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        const allowed = ['audio/webm', 'video/webm', 'audio/mp4', 'video/mp4', 'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/mpeg'];
        if (!allowed.includes(ct)) return sendError(res, 415, 'unsupported_media_type', `Unsupported media type: ${ct}`);
        const text = buf.toString('utf8');
        s.larpUpload = { contentType: req.headers['content-type'] || ct, mime: ct, size: buf.length, isVideo: ct.startsWith('video/'), hasVideoTrack: ct.startsWith('video/') };
        s.larpText = text;
        s.verdict = inferVerdict(text);
        s.verdict_line = s.verdict.access === 'granted'
          ? `Access granted. ${s.verdict.review_line}`
          : `Access denied. ${s.verdict.review_line}`;
        s.score = scoreFor(s.verdict);
        s.required = FAKE_REQUIRED;
        s.readyAt = Date.now() + cfg.judgeDelayMs;
        s.state = cfg.judgeDelayMs ? 'processing' : 'done';
        // Report: transcripts + claim_checks retained, NO audio stored.
        reports.set(id, {
          session_id: id, scenario_id: s.scenario_id, topic: s.topic,
          created_at: new Date().toISOString(), rubric_version: 1,
          bluff_score: s.verdict.bluff_score,
          verdict: s.verdict.access === 'granted' ? 'credible' : 'likely_larping',
          confidence: 0.9, access: s.verdict.access, band: s.verdict.band,
          review_line: s.verdict.review_line, highlights: s.verdict.highlights,
          summary: 'Fake backend summary (offline test double).',
          rule_scores: [], not_evaluated: ['facial-incongruence'],
          claim_checks: s.verdict.claim_checks,
          injection: s.verdict.injection,
          transcripts: { topic: s.topicText || '', larp: text },
          threshold: 50,
          models: { transcribe: 'fake', fast: 'fake', strong: 'fake' },
          timings_ms: { extract: 0, transcribe: 0, claims: 0, rules: 0, total: 0 },
          usage: { calls: 0, input_tokens: 0, output_tokens: 0, audio_seconds: 0 },
        });
        return sendJson(res, 202, { status: 'processing' });
      }

      if (action === 'result' && req.method === 'GET') {
        const tStart = Date.now();
        if (s.state === 'processing' && s.verdict && s.readyAt && Date.now() >= s.readyAt) s.state = 'done';
        if (s.state !== 'done' || !s.verdict) {
          const elapsed = s.readyAt ? Math.max(0, cfg.judgeDelayMs - (s.readyAt - Date.now())) : 0;
          const stage = !s.verdict ? 'queued' : (elapsed < 120 ? 'transcribing' : 'judging');
          const body = { status: 'processing', stage };
          if (stage === 'queued') body.queue_position = 1;
          return sendJson(res, 200, body, { 'Server-Timing': timingHeader({ total: 2, queue: 1 }) });
        }
        let score = s.score ?? scoreFor(s.verdict);
        const required = s.required ?? FAKE_REQUIRED;
        let decision_reason = 'score';
        if (s.verdict.access === 'denied' && s.verdict.injection?.detected) decision_reason = 'injection';
        else if (s.verdict.access === 'denied' && s.verdict.band === 'too_quiet') decision_reason = 'no_speech';
        else if (s.verdict.access === 'denied' && (100 - (s.verdict.bluff_score || 0)) >= required) decision_reason = 'override';
        if (s.verdict.access === 'denied') {
          if (decision_reason === 'no_speech') score = 0;
          else if (score >= required) score = Math.max(0, Math.min(score, required - 1));
        }
        const hofEligible = s.verdict.access === 'granted' && decision_reason === 'score' && score >= hofSettings.min_score;
        return sendJson(res, 200, {
          status: 'done', access: s.verdict.access,
          score, required, decision_reason,
          review_line: s.verdict.review_line, highlights: s.verdict.highlights,
          hof: { eligible: hofEligible, min_score: hofSettings.min_score, image_moderation: false, ...(hofEligible ? { claim: `v1.${Date.now() + 900000}.fake-${id}` } : {}) },
        }, { 'Server-Timing': timingHeader({ total: Math.max(1, Date.now() - tStart), judge: cfg.judgeDelayMs || 5 }) });
      }

      return sendError(res, 404, 'not_found', 'Route not found');
    } catch (err) {
      return sendError(res, 500, 'internal', String(err?.message || err));
    }
  }

  const server = createServer(handler);
  return { server, sessions, reports };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || process.env.FAKE_PORT || 8795);
  const { server } = createFakeBackend();
  server.listen(port, '127.0.0.1', () => {
    console.log(`fake-backend listening on http://127.0.0.1:${port} (play at /play/)`);
  });
}
