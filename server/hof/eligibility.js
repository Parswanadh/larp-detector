// Eligibility (PRD §4) + single-use signed claim token.
// Token = v1.<expiryMs>.<base64url HMAC(sessionId.score.expiry)> with a server
// secret from env (HOF_CLAIM_SECRET/HOF_SECRET) or a 0600 file under data/
// generated on first run (HOF_SECRET_DIR/HOF_DATA_DIR override; tests inject).
// The secret is never logged. Injectable clock via opts.now / explicit nowMs.
import { createHmac, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultMinScore } from './db.js';

export const CLAIM_TTL_MS = 15 * 60 * 1000;
export const MAX_SESSION_AGE_MS = 15 * 60 * 1000;

let _cachedSecret = null;
let _cachedKey = null;

export function resolveClaimSecret(opts = {}) {
  if (typeof opts.secret === 'string' && opts.secret) return opts.secret;
  if (typeof opts.secret === 'function') { const v = opts.secret(); if (v) return String(v); }
  const envSecret = opts.env?.HOF_CLAIM_SECRET || opts.env?.HOF_SECRET || process.env.HOF_CLAIM_SECRET || process.env.HOF_SECRET;
  if (envSecret) return String(envSecret);
  const dir = opts.secretDir || opts.env?.HOF_SECRET_DIR || process.env.HOF_SECRET_DIR
    || (opts.dataDir ? join(resolve(opts.dataDir), 'hof') : null)
    || process.env.HOF_DATA_DIR ? join(resolve(process.env.HOF_DATA_DIR || resolve('data')), 'hof')
      : resolve('data/hof');
  const key = String(dir);
  if (_cachedSecret && _cachedKey === key) return _cachedSecret;
  const file = join(dir, 'secret'); // §16.5: data/hof/secret (0600)
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (existsSync(file)) {
      const v = readFileSync(file, 'utf8').trim();
      if (v.length >= 16) { _cachedSecret = v; _cachedKey = key; return v; }
    }
    const fresh = randomBytes(32).toString('hex');
    try { writeFileSync(file, fresh + '\n', { mode: 0o600, flag: 'wx' }); }
    catch { /* lost a race: read winner */ const v = readFileSync(file, 'utf8').trim(); if (v) { _cachedSecret = v; _cachedKey = key; return v; } }
    _cachedSecret = fresh; _cachedKey = key; return fresh;
  } catch {
    // Read-only fs fallback: ephemeral per-process secret (tokens just won't
    // survive a restart — safer than crashing the game).
    if (!_cachedSecret) _cachedSecret = randomBytes(32).toString('hex');
    return _cachedSecret;
  }
}
export function _resetSecretCacheForTests() { _cachedSecret = null; _cachedKey = null; }

const b64url = (buf) => Buffer.from(buf).toString('base64url');
function hmac(secret, payload) {
  return createHmac('sha256', String(secret)).update(payload, 'utf8').digest();
}

/** Mirrors server/game/routes.js decisionForResult (kept local: no import cycle). */
export function computeResultScore({ access, bluffScore, threshold, report } = {}) {
  const bluff = Number.isFinite(Number(bluffScore)) ? Number(bluffScore) : 100;
  const th = Number.isFinite(Number(threshold)) ? Number(threshold) : 50;
  const required = Math.min(100, Math.max(0, 100 - th));
  let score = Math.min(100, Math.max(0, 100 - Math.round(bluff)));
  const rj = report && typeof report === 'object' ? report : {};
  const injection = rj.injection?.detected === true || rj.band === 'injection';
  const noSpeech = rj.band === 'too_quiet' || rj.verdict === 'insufficient_data';
  let decision_reason;
  if (access === 'denied' && injection) decision_reason = 'injection';
  else if (access === 'denied' && noSpeech) decision_reason = 'no_speech';
  else if (access === 'denied' && bluff < th) decision_reason = 'override';
  else decision_reason = 'score';
  if (access === 'denied') {
    if (decision_reason === 'no_speech') score = 0;
    else if (score >= required) score = Math.max(0, Math.min(score, required - 1));
  }
  return { score, required, decision_reason };
}

export function mintClaim({ sessionId, score, secret, nowMs, ttlMs = CLAIM_TTL_MS } = {}) {
  const exp = Math.floor(Number(nowMs ?? Date.now())) + ttlMs;
  const sig = b64url(hmac(secret, `${sessionId}.${score}.${exp}`));
  return `v1.${exp}.${sig}`;
}

export function verifyClaim({ sessionId, score, claim, secret, nowMs } = {}) {
  const now = Number(nowMs ?? Date.now());
  if (typeof claim !== 'string' || !sessionId) return { ok: false, reason: 'malformed' };
  const m = /^v1\.(\d{1,16})\.([A-Za-z0-9_-]+)$/.exec(claim.trim());
  if (!m) return { ok: false, reason: 'malformed' };
  const exp = Number(m[1]);
  if (!Number.isFinite(exp) || exp <= now) return { ok: false, reason: 'expired' };
  const expected = hmac(secret, `${sessionId}.${score}.${exp}`);
  let got;
  try { got = Buffer.from(m[2], 'base64url'); } catch { return { ok: false, reason: 'bad_signature' }; }
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return { ok: false, reason: 'bad_signature' };
  return { ok: true, expires_at: exp };
}

/** Dedupe key: HMAC of the session id (session id itself is never stored on an entry). */
export function claimHashForSession(secret, sessionId) {
  return createHmac('sha256', String(secret)).update(`hof-claim:${sessionId}`, 'utf8').digest('hex');
}
export function sha256Of(x) { return createHash('sha256').update(String(x)).digest('hex'); }

/** §16.5: ip_hash = HMAC(daily_key, ip), daily_key = HMAC(server_secret, utc_date). */
export function dailyIpHash(secret, ip, nowMs = Date.now()) {
  const day = new Date(Number(nowMs)).toISOString().slice(0, 10);
  const dailyKey = createHmac('sha256', String(secret)).update(day, 'utf8').digest();
  return createHmac('sha256', dailyKey).update(String(ip), 'utf8').digest('hex');
}

/**
 * Pure eligibility check.
 * input: {session:{status,created_at,...}, report:{access,bluff_score,threshold,report_json obj or parsed}, settings:{min_score?}, nowMs}
 *   also accepts precomputed {access,score,required,decision_reason,created_at,status}.
 */
export function checkEligibility(input = {}) {
  const nowMs = Number(input.nowMs ?? Date.now());
  const session = input.session || {};
  let access = input.access;
  let score = input.score;
  let required = input.required;
  let decision_reason = input.decision_reason;
  let report = input.report || null;
  if (report && typeof report.report_json === 'string') { try { report = { ...report, _json: JSON.parse(report.report_json) }; } catch {} }
  const rj = report?._json || report?.report || report || {};
  if (access === undefined && report) access = report.access;
  if (score === undefined || required === undefined || decision_reason === undefined) {
    const bluff = report?.bluff_score ?? rj.bluff_score;
    const th = report?.threshold ?? rj.threshold ?? input.threshold ?? 50;
    const c = computeResultScore({ access, bluffScore: bluff, threshold: th, report: rj });
    if (score === undefined) score = c.score;
    if (required === undefined) required = c.required;
    if (decision_reason === undefined) decision_reason = c.decision_reason;
  }
  const req = Number.isFinite(Number(required)) ? Number(required) : 50;
  const min_score = Number.isInteger(input.min_score) ? input.min_score
    : (input.settings?.min_score_explicit && Number.isInteger(input.settings?.min_score) ? input.settings.min_score
      : (input.settings && Number.isInteger(input.settings.min_score) && input.settings.__explicitMin ? input.settings.min_score
        : defaultMinScore(req)));
  // settings.min_score from getHofSettings is already effective (explicit or default); honour it when caller says so.
  const effectiveMin = input.effectiveMinScore ?? (input.settings && Number.isInteger(input.settings.min_score) ? input.settings.min_score : min_score);
  const createdRaw = session.created_at || input.created_at;
  const createdMs = createdRaw ? Date.parse(createdRaw) : NaN;
  const status = session.status || input.status;
  const reasons = [];
  if (status !== 'done') reasons.push('not_done');
  if (access !== 'granted') reasons.push('not_granted');
  if (decision_reason !== 'score') reasons.push('decision_not_score');
  if (rj?.injection?.detected || rj?.band === 'injection') reasons.push('injection');
  if (rj?.band === 'too_quiet' || rj?.verdict === 'insufficient_data') reasons.push('no_speech');
  if (!Number.isFinite(Number(score)) || Number(score) < effectiveMin) reasons.push('below_min_score');
  if (!Number.isFinite(createdMs)) reasons.push('unknown_age');
  else if (nowMs - createdMs > MAX_SESSION_AGE_MS) reasons.push('session_too_old');
  return {
    eligible: reasons.length === 0,
    reasons,
    score: Number(score),
    required: req,
    decision_reason,
    access,
    min_score: effectiveMin,
  };
}
