// Door-check player name routes (PRD §3/§6), invoked from server/game/routes.js
// by a small flag-gated delegation hook so the game handler diff stays tiny.
// PUT /api/sessions/:id/player  {name} -> {name, spoken_name, flagged}
// POST /api/sessions/:id/name   raw audio -> {heard, name, confidence}
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ApiError, sendJson, validationFailed } from '../rules/http.js';
import { ALLOWED_MIME, removeFileLocal, withTimeout, wordCount } from '../game/pipeline.js';
import { deleteHofPlayer, ensureHofDb, getHofPlayer, getHofSettings, upsertHofPlayer } from './db.js';
import { sanitizePlayerName } from './name.js';

const bad = (d) => validationFailed(d);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export { deleteHofPlayer };

async function readJsonBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw new ApiError(413, 'payload_too_large', 'Request body too large'); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) throw bad([{ field: '(body)', message: 'JSON object body required' }]);
  let p; try { p = JSON.parse(raw); } catch { throw bad([{ field: '(body)', message: 'invalid JSON' }]); }
  if (!isObj(p)) throw bad([{ field: '(body)', message: 'must be a JSON object' }]);
  return p;
}

function blocklistFor(db) {
  try { return getHofSettings(db).name_blocklist || []; } catch { return []; }
}

export async function handleHofPlayerRoute(ctx) {
  const { req, res, db, ai, sessionId, kind, method } = ctx;
  const requireSession = ctx.requireSession;
  const row = requireSession(sessionId);
  ensureHofDb(db);

  if (kind === 'player' && method === 'PUT') {
    const body = await readJsonBody(req);
    for (const k of Object.keys(body)) if (k !== 'name') throw bad([{ field: k, message: 'unknown field' }]);
    if (typeof body.name !== 'string') throw bad([{ field: 'name', message: 'must be a string 1-24 characters' }]);
    const len = [...body.name].length;
    if (len < 1 || len > 24) throw bad([{ field: 'name', message: 'must be 1-24 characters' }]);
    if (!body.name.trim()) throw bad([{ field: 'name', message: 'must be 1-24 characters' }]);
    const clean = sanitizePlayerName(body.name, { blocklist: blocklistFor(db) });
    upsertHofPlayer(db, sessionId, clean);
    return sendJson(res, 200, { name: clean.name, spoken_name: clean.spoken_name, flagged: clean.flagged });
  }

  if (kind === 'name' && method === 'POST') {
    if (ctx.checkExpensive) {
      const erl = await ctx.checkExpensive(req);
      if (!erl.ok) { res.setHeader('Retry-After', String(erl.retryAfter)); throw new ApiError(429, 'rate_limited', 'Too many requests'); }
    }
    if (!['created', 'topic_done'].includes(row.status)) {
      try { for await (const _c of req) { /* bounded drain */ if (_c.length > 1024 * 1024) break; } } catch {}
      throw new ApiError(409, 'already_submitted', 'Session already submitted');
    }
    const resolver = ctx.resolver;
    const saveBody = await resolver.resolve('saveBody');
    let saved;
    try {
      saved = await saveBody(req, { dir: ctx.mediaRoot, maxBytes: 1024 * 1024, allowedTypes: ALLOWED_MIME });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (e?.status && e?.code) throw new ApiError(e.status, e.code, 'Invalid audio clip');
      throw bad([{ field: '(body)', message: 'invalid audio clip' }]);
    }
    const filePath = saved.filePath || saved.path;
    let extractedPath = null;
    try {
      if (!ai && !ctx.deps?.transcribeClip && !ctx.deps?.transcribeTexts) {
        // Still attempt transcription via resolver (fakes inject deps); real AI absence -> 503 below.
      }
      const extractAudio = await resolver.resolve('extractAudio');
      const transcribeClip = await resolver.resolve('transcribeClip');
      await mkdir(ctx.mediaRoot, { recursive: true, mode: 0o700 });
      extractedPath = join(ctx.mediaRoot, `${randomBytes(8).toString('hex')}.ogg`);
      const ex = await withTimeout(extractAudio(filePath, extractedPath), ctx.stepTimeoutMs || 45000, 'extractAudio');
      const audioPath = ex?.path || extractedPath;
      if (audioPath !== extractedPath) extractedPath = audioPath;
      const dur = Number(ex?.duration_s ?? saved.duration_s ?? NaN);
      if (Number.isFinite(dur) && dur > 8) throw bad([{ field: '(body)', message: 'audio must be at most 8 seconds' }]);
      const tr = await withTimeout(transcribeClip({ ai, filePath: audioPath }), ctx.stepTimeoutMs || 45000, 'transcribeClip');
      const transcript = String(tr?.text ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
      if (wordCount(transcript) < 1) throw new ApiError(422, 'no_speech', 'No intelligible speech detected');
      const heard = [...transcript].slice(0, 80).join('').trim();
      const clean = sanitizePlayerName(heard, { blocklist: blocklistFor(db) });
      let confidence = Number(tr?.confidence);
      if (!Number.isFinite(confidence)) {
        const w = wordCount(heard);
        confidence = w === 1 ? 0.85 : w <= 3 ? 0.7 : 0.5;
      }
      confidence = Math.min(1, Math.max(0, confidence));
      return sendJson(res, 200, { heard, name: clean.name, confidence });
    } catch (e) {
      if (ctx.toApiError) { const ae = ctx.toApiError(e); if (ae) throw ae; }
      throw e;
    } finally {
      const removeFile = await resolver.resolve('removeFile').catch(() => removeFileLocal);
      if (filePath) try { await removeFile(filePath); } catch {}
      if (extractedPath && extractedPath !== filePath) try { await removeFile(extractedPath); } catch {}
    }
  }
  return false;
}

// ---- speak lines ask_name / name_react (PRD §8) ----
// hof-voice owns server/voice/name-lines.js; import dynamically with a
// built-in fallback so this never blocks. Never throws, <= 18 words.
let _nameLines = undefined; // undefined=untried, null=unavailable
const _lineCache = new Map();

function cleanLine(s, fallback) {
  let out = String(s || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  const words = out.split(' ').filter(Boolean);
  if (words.length > 18) out = words.slice(0, 18).join(' ');
  if (!out || !/[\p{L}\p{N}]/u.test(out)) return fallback;
  return out.slice(0, 240);
}

export async function hofSpeakLine({ db, kind, scenario, sessionRow, ai, models } = {}) {
  const player = sessionRow?.id ? getHofPlayer(db, sessionRow.id) : null;
  const spokenName = player?.spoken_name || player?.name || '';
  const fallbackAsk = "Welcome in — what's your name, friend?";
  const fallbackReact = spokenName && spokenName !== 'Mystery Guest'
    ? `${spokenName}? Good name. The rope likes it already.`
    : 'A mystery name — very mysterious. Welcome in.';
  const fallback = kind === 'ask_name' ? fallbackAsk : fallbackReact;
  const cacheKey = `${sessionRow?.id || ''}|${kind}|${spokenName}`;
  if (_lineCache.has(cacheKey)) return _lineCache.get(cacheKey);
  if (_nameLines === undefined) {
    try { _nameLines = await import('../voice/name-lines.js'); }
    catch { _nameLines = null; }
  }
  let line = null;
  try {
    if (_nameLines) {
      if (kind === 'ask_name' && typeof _nameLines.askNameLine === 'function') {
        line = await _nameLines.askNameLine({ ai, models, scenario, session: sessionRow });
      } else if (kind === 'name_react' && typeof _nameLines.nameReactLine === 'function') {
        line = await _nameLines.nameReactLine({ ai, models, scenario, session: sessionRow, spokenName: spokenName || 'friend' });
      }
    }
  } catch { line = null; }
  const out = cleanLine(line, fallback);
  if (_lineCache.size >= 1000) _lineCache.clear();
  _lineCache.set(cacheKey, out);
  return out;
}
export function _resetHofLineCacheForTests() { _lineCache.clear(); _nameLines = undefined; }
