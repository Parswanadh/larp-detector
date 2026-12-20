// Public + admin game routes per contracts/game-api.md
import { randomBytes, createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isAuthorized } from '../auth.js';
import { ApiError, discardBody, notFound, sendJson, unauthorized, validationFailed } from '../rules/http.js';
import { slugify } from '../rules/validate.js';
import { transaction, nowIso } from '../db.js';
import { getRealtimeMintCount, getScenario, getSessionLine, getThreshold, getVerdictSnapshot, publicScenario, releaseRealtimeMint, reserveRealtimeMint, rowToScenario, sessionLineTexts, setThreshold, snapshotVerdictInputs, upsertSessionLine } from './db.js';
import { extractTopicAndReply, fallbackGreeting, generateGreeting, generateReviewLines } from '../voice/lines.js';
import { createGreetingPool } from '../voice/greeting-pool.js';
import { WEBRTC_URL, buildVoiceCue, createRealtimeMinter, realtimeEnabled, realtimeModel, realtimeVoice, REALTIME_MAX_MINTS_PER_SESSION, REALTIME_TURN_DETECTION, REALTIME_TOOLS } from '../voice/realtime.js';
import { createTts } from '../voice/tts.js';
import { bufferedSpeak, streamSpeak } from '../voice/speak-handler.js';
import { record as recordLatency, latencySnapshot, recordFactcheck } from '../voice/metrics.js';
import { createFactcheckTracker, runFactcheck, FACTCHECK_DEFAULT_TIMEOUT_MS } from '../voice/factcheck.js';
import { startWarmTimer, warmOnce } from '../voice/warm.js';
import { RateLimiter, clientIp, createAuthFailureLimiter } from './limits.js';
import { sanitizeSpokenTopic, containsForbiddenCueText } from '../voice/cue-sanitize.js';
import { ALLOWED_MIME, GENERIC_ERROR, JobQueue, accessFor, aiUnavailable, createDepResolver,
  extractTopicPhrase, removeFileLocal, renderTemplate, resolveModels, reviewLineFacts, sanitizeTopicLocal, withTimeout, wordCount } from './pipeline.js';
import { pickBand } from '../scoring/decide.js';
import { ensureHofDb as _ensureHofDb, deleteHofPlayer as _delHofPlayer, getHofPlayer as _hofPlayerRow, getHofSettings as _hofSettings, imageModerationEnabled as _hofImgMod, isHofEnabled as _isHofEnabled } from '../hof/db.js';
import { checkEligibility as _hofElig, mintClaim as _hofMint, resolveClaimSecret as _hofSecret } from '../hof/eligibility.js';
import { hofSpeakLine as _hofSpeakLine } from '../hof/player.js';

const BANDS = ['granted_strong','granted','denied','denied_hard','too_quiet','injection'];
const isObj = v => v!==null && typeof v==='object' && !Array.isArray(v);
const bad = (details)=>validationFailed(details);

function decodeSeg(s){ try{return decodeURIComponent(s);}catch{throw notFound();} }

/**
 * Result score mapping (additive): keeps `granted iff score >= required`
 * true AND guarantees `denied => score < required`. Forced denials
 * (injection / no-speech / other override) clamp the REPORTED score only —
 * the stored report/decision is never changed, and nothing about the rubric
 * is exposed beyond the already-public score/required numbers.
 * decision_reason derives from the stored report JSON: injection.detected /
 * band 'injection' => 'injection'; band 'too_quiet' / verdict
 * 'insufficient_data' => 'no_speech' (score 0); denied despite a passing
 * bluff score => 'override'; otherwise 'score'.
 */
export function decisionForResult({ access, bluffScore, threshold, report } = {}) {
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

async function readJsonOptional(req, {required=false}={}) {
  // bounded read (reuse simple)
  const chunks=[]; let size=0;
  for await (const c of req) { size+=c.length; if(size>64*1024) throw new ApiError(413,'payload_too_large','Request body too large'); chunks.push(c); }
  const raw=Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) { if(required) throw bad([{field:'(body)',message:'JSON object body required'}]); return {}; }
  let p; try{p=JSON.parse(raw);}catch{throw bad([{field:'(body)',message:'invalid JSON'}]);}
  if(!isObj(p)) throw bad([{field:'(body)',message:'must be a JSON object'}]);
  return p;
}
async function drainRaw(req){
  // Bounded drain: never consume an unbounded body on early-reject paths.
  try{ let n=0; for await(const c of req){ n+=c.length; if(n>1024*1024){ try{req.destroy();}catch{} break; } } }catch{}
}

function validateScenarioObject(body, {partial=false, existing=null}={}) {
  const errors=[]; const allowed=['name','mission','character_card','enabled','script','templates'];
  if(!isObj(body)) return {errors:[{field:'(body)',message:'must be a JSON object'}], value:{}};
  for(const k of Object.keys(body)) if(!allowed.includes(k)) errors.push({field:k,message:'unknown field'});
  const merged = existing ? {...existing, ...body} : {...body};
  // helpers
  const reqStr=(obj,key,field,max=2000,min=1)=>{
    const v=obj?.[key];
    if(typeof v!=='string'||v.trim().length<min||v.trim().length>max) errors.push({field,message:`must be a string ${min}-${max} characters`});
    else return v.trim();
  };
  const out={};
  if(!partial || 'name' in body) out.name=reqStr(body,'name','name',120,2);
  if(!partial || 'mission' in body) out.mission=reqStr(body,'mission','mission',500,1);
  if('enabled' in body){ if(typeof body.enabled!=='boolean') errors.push({field:'enabled',message:'must be a boolean'}); else out.enabled=body.enabled; }
  else if(!partial) out.enabled=true;
  if('character_card' in body || !partial){
    const cc = body.character_card;
    if(cc===null) out.character_card=null;
    else if(!isObj(cc)) errors.push({field:'character_card',message:'must be an object or null'});
    else {
      for(const k of Object.keys(cc)) if(!['name','invitation','reason','facts','persona_rules'].includes(k)) errors.push({field:`character_card.${k}`,message:'unknown field'});
      const n=reqStr(cc,'name','character_card.name',120,1), inv=reqStr(cc,'invitation','character_card.invitation',500,1), rs=reqStr(cc,'reason','character_card.reason',500,1);
      let facts=[];
      if(!Array.isArray(cc.facts)||cc.facts.length<1||cc.facts.length>10||cc.facts.some(f=>typeof f!=='string'||!f.trim()))
        errors.push({field:'character_card.facts',message:'must be 1-10 non-empty strings'});
      else facts=cc.facts.map(f=>f.trim());
      let personaRules;
      if('persona_rules' in cc){
        if(!Array.isArray(cc.persona_rules)||cc.persona_rules.length>12||cc.persona_rules.some(f=>typeof f!=='string'||!f.trim()||f.length>400))
          errors.push({field:'character_card.persona_rules',message:'must be 0-12 non-empty strings (<=400 chars); admin-only, never shown to players'});
        else personaRules=cc.persona_rules.map(f=>f.trim());
      }
      out.character_card={name:n,invitation:inv,reason:rs,facts,...(personaRules&&personaRules.length?{persona_rules:personaRules}:{})};
    }
  }
  const checkScript=(script, fieldPrefix='script')=>{
    if(!isObj(script)){ errors.push({field:fieldPrefix,message:'must be an object'}); return null; }
    for(const k of Object.keys(script)) if(!['intro','ask_topic','start_larp','thinking','judging_lines'].includes(k)) errors.push({field:`${fieldPrefix}.${k}`,message:'unknown field'});
    const o={};
    o.intro=reqStr(script,'intro','script.intro'); o.ask_topic=reqStr(script,'ask_topic','script.ask_topic');
    o.start_larp=reqStr(script,'start_larp','script.start_larp'); o.thinking=reqStr(script,'thinking','script.thinking');
    if(typeof o.start_larp==='string' && !o.start_larp.includes('{topic}')) errors.push({field:'script.start_larp',message:'must contain {topic}'});
    const jl=script.judging_lines;
    if(!Array.isArray(jl)||jl.length<2||jl.length>5||jl.some(x=>typeof x!=='string'||!x.trim())) errors.push({field:'script.judging_lines',message:'must be 2-5 non-empty strings'});
    else o.judging_lines=jl.map(x=>x.trim());
    return o;
  };
  const checkTemplates=(t)=>{
    if(!isObj(t)){ errors.push({field:'templates',message:'must be an object'}); return null; }
    for(const k of Object.keys(t)) if(!BANDS.includes(k)) errors.push({field:`templates.${k}`,message:'unknown field'});
    const o={};
    for(const b of BANDS){
      const v=t[b];
      if(!Array.isArray(v)||v.length<1||v.length>5||v.some(x=>typeof x!=='string'||!x.trim()))
        errors.push({field:`templates.${b}`,message:'must be present with 1-5 non-empty strings'});
      else o[b]=v.map(x=>x.trim());
    }
    return o;
  };
  if(!partial || 'script' in body) out.script=checkScript(body.script);
  if(!partial || 'templates' in body) out.templates=checkTemplates(body.templates);
  if(partial && existing && errors.length===0){
    // full validation of merged object too
    const mErrors=[];
    // reuse checks by validating merged as full (collect separately if needed)
    const saved=errors.length;
    const s=checkScript(merged.script); const t=checkTemplates(merged.templates);
    if(!s||!t||errors.length>saved){ /* already recorded */ }
    else { out.script=out.script ?? s; out.templates=out.templates ?? t; }
    // name/mission from merged if not overridden already validated above when present; if merged name invalid captured? check:
    if(typeof merged.name!=='string'||merged.name.trim().length<2) errors.push({field:'name',message:'must be 2-120 characters'});
    if(typeof merged.mission!=='string'||!merged.mission.trim()) errors.push({field:'mission',message:'must be a non-empty string'});
  }
  if(partial && !Object.keys(body).some(k=>allowed.includes(k)) && errors.length===0)
    errors.push({field:'(body)',message:'at least one field is required'});
  return {errors, value:out, merged};
}

export function createGameHandler(opts={}) {
  const { db, adminToken, ai=null, deps={}, mediaDir, rulesService=null } = opts;
  const maxClipBytes = opts.maxClipBytes ?? (Number(process.env.MAX_CLIP_BYTES)||25*1024*1024);
  const concurrency = opts.jobConcurrency ?? (Number(process.env.JOB_CONCURRENCY)||4);
  const sessionTtlMs = opts.sessionTtlMs ?? 30*60*1000;
  const stepTimeoutMs = opts.stepTimeoutMs ?? (Number(process.env.STEP_TIMEOUT_MS)||45000);
  const jobTimeoutMs = opts.jobTimeoutMs ?? (Number(process.env.JOB_TIMEOUT_MS)||120000);
  // R2-02 watchdog: a `processing` session with no live queued/running job is
  // stuck once it has been processing for this long (safely above the job
  // deadline plus queue wait: max(3*JOB_TIMEOUT_MS, 5 min) by default).
  const stuckProcessingMs = (() => { const v = opts.stuckProcessingMs ?? Number(process.env.STUCK_PROCESSING_MS); return Number.isFinite(v) && v > 0 ? v : Math.max((Number(jobTimeoutMs) || 120000) * 3, 5 * 60 * 1000); })();
  const retentionDays = opts.reportRetentionDays ?? (Number(process.env.REPORT_RETENTION_DAYS)||30);
  const corsOrigins = opts.corsOrigins ?? process.env.CORS_ORIGINS ?? '';
  const resolver = createDepResolver(deps);
  // --- voice layer (injected in tests via deps/opts; real defaults lazy) ---
  const linesImpl = {
    generateGreeting: deps.generateGreeting || opts.generateGreeting || generateGreeting,
    extractTopicAndReply: deps.extractTopicAndReply || opts.extractTopicAndReply || extractTopicAndReply,
    generateReviewLines: deps.generateReviewLines || opts.generateReviewLines || generateReviewLines,
  };
  let _defaultTts = null;
  const resolveTts = () => {
    if (opts.tts) return opts.tts;
    if (deps.tts) return deps.tts;
    if (typeof deps.ttsSynthesize === 'function') return { synthesize: (t) => deps.ttsSynthesize(t), evictText() {} };
    if (typeof opts.ttsSynthesize === 'function') return { synthesize: (t) => opts.ttsSynthesize(t), evictText() {} };
    if (typeof deps.synthesizeTts === 'function') return { synthesize: (t) => deps.synthesizeTts(t), evictText() {} };
    if (!_defaultTts) _defaultTts = createTts({ apiKey: opts.ttsApiKey || opts.apiKey || undefined });
    return _defaultTts;
  };
  const synthesizeSpeech = async (text) => {
    const tts = resolveTts();
    if (typeof tts === 'function') return tts(text);
    if (typeof tts?.synthesize === 'function') return tts.synthesize(text);
    throw Object.assign(new Error('tts_unavailable'), { code: 'tts_unavailable', status: 503 });
  };
  const evictTtsText = (text) => { try { resolveTts()?.evictText?.(text); } catch {} };
  // Fire-and-forget pre-synthesis: warm the STREAM cache when the provider
  // supports streaming (so the first `speak` is a cache-hit stream), else the
  // legacy buffered cache. Never throws into the request/job path.
  const warmSpeech = (text) => {
    try {
      const tts = resolveTts();
      if (tts && typeof tts.synthesizeStream === 'function') {
        (async () => { for await (const _c of tts.synthesizeStream(text)) { /* drain to cache */ } })().catch(() => {});
      } else {
        synthesizeSpeech(text).catch(() => {});
      }
    } catch {}
  };
  const submitTimes = new Map(); // sessionId -> claim ts (queue + time-to-result metrics; ids never labelled)
  // --- greeting pool (background pre-generation; GREETING_POOL_SIZE=0 ⇒ legacy inline generation) ---
  // onWarm uses the existing TTS synthesize() cache-warming path (no tts*.js edits):
  // pooled lines are pre-synthesised as they are generated, so speak {kind:'greeting'}
  // is a cache hit. All errors are swallowed; the pool never throws to a request.
  const greetingPool = opts.greetingPool || deps.greetingPool || createGreetingPool({
    size: opts.greetingPoolSize ?? deps.greetingPoolSize ?? process.env.GREETING_POOL_SIZE,
    concurrency: opts.greetingPoolConcurrency ?? deps.greetingPoolConcurrency,
    timeoutMs: opts.greetingPoolTimeoutMs ?? opts.greetingTimeoutMs ?? deps.greetingPoolTimeoutMs,
    backoffBaseMs: opts.greetingPoolBackoffBaseMs,
    backoffMaxMs: opts.greetingPoolBackoffMaxMs,
    promptVersion: opts.greetingPromptVersion,
    generateGreeting: linesImpl.generateGreeting,
    ai,
    getModels: () => resolveModels(deps.models || opts.models),
    onWarm: (text) => { warmSpeech(text); },
  });
  const greetingPoolEnabled = greetingPool.enabled !== false && Number(greetingPool.size ?? greetingPool.target ?? 0) > 0;
  const poolTake = (scenario) => {
    try {
      if (typeof greetingPool.takeGreeting === 'function') { const r = greetingPool.takeGreeting(scenario); return typeof r === 'string' ? r : (r?.greeting || null); }
      if (typeof greetingPool.take === 'function') { const r = greetingPool.take(scenario); return typeof r === 'string' ? r : (r?.greeting || null); }
    } catch {}
    return null;
  };
  const poolSyncScenario = (scenario) => {
    try {
      if (!scenario) return;
      if (typeof greetingPool.syncScenario === 'function') greetingPool.syncScenario(scenario);
      else if (typeof greetingPool.invalidate === 'function') greetingPool.invalidate(scenario?.id, scenario);
    } catch {}
  };
  // Warm the pool at startup for all enabled scenarios (background, never blocks listen).
  try {
    if (greetingPoolEnabled && typeof greetingPool.warm === 'function') {
      const rows = db.prepare('SELECT * FROM scenarios WHERE enabled=1').all();
      greetingPool.warm(rows.map(rowToScenario)).catch(() => {});
    }
  } catch {}
  // --- realtime (own paths: deps.realtimeMint|opts.realtime* in tests, env+keyfile in prod) ---
  let _defaultMinter = null;
  const resolveRealtimeMint = async ({ sessionId, scenario, topic }) => {
    const model = opts.realtimeModel || process.env.REALTIME_MODEL || realtimeModel();
    const args = { sessionId, scenario, topic, model, voice: opts.realtimeVoice || realtimeVoice() };
    if (typeof deps.realtimeMint === 'function') return deps.realtimeMint(args);
    if (typeof deps.realtime?.mint === 'function') return deps.realtime.mint(args);
    if (typeof opts.realtimeMint === 'function') return opts.realtimeMint(args);
    if (typeof opts.realtime?.mint === 'function') return opts.realtime.mint(args);
    if (!_defaultMinter) _defaultMinter = createRealtimeMinter({ apiKey: opts.realtimeApiKey || opts.apiKey || undefined, fetchImpl: opts.realtimeFetch || deps.realtimeFetch || fetch, timeoutMs: opts.realtimeTimeoutMs });
    return _defaultMinter.mint(args);
  };
  const realtimeUnavailable = () => new ApiError(503, 'realtime_unavailable', 'Realtime voice unavailable — use the clip voice flow');
  const warmTimer = startWarmTimer({ ai, models: opts.models, intervalMs: opts.warmIntervalMs });
  if (ai?.respond && !Array.isArray(ai.calls)) warmOnce({ ai, models: opts.models }).catch(() => {});
  const serverTiming = (parts) => parts.filter(([k, v]) => v != null && Number.isFinite(Number(v))).map(([k, v]) => `${k};dur=${Math.max(0, Math.round(Number(v)))}`).join(', ');
  const jobStage = new Map(); // sessionId -> 'transcribing'|'judging' (live jobs only)
  const limiter = new RateLimiter(opts.rateLimit || { limit: Number(process.env.RATE_LIMIT_PER_MIN)||120, windowMs: 60_000 });
  limiter.start(opts.rateLimitPruneMs || 60000);
  // Result polling gets its OWN generous bucket (load finding 3: many players
  // behind one venue NAT IP must not be throttled by the general bucket).
  const pollLimiter = new RateLimiter(opts.resultRateLimit || opts.pollRateLimit || { limit: Number(process.env.RESULT_RATE_LIMIT_PER_MIN)||600, windowMs: 60_000 });
  pollLimiter.start(opts.rateLimitPruneMs || 60000);
  // Tighter bucket for the expensive routes (transcription + AI judging):
  // the general 120/min stays for cheap reads (result polling etc.).
  // Default 20/min/IP (tighter than the general 120; set EXPENSIVE_RATE_LIMIT=10 in production).
  const expensiveLimiter = new RateLimiter(opts.expensiveRateLimit || { limit: opts.expensiveLimit ?? (Number(process.env.EXPENSIVE_RATE_LIMIT)||20), windowMs: 60_000 });
  expensiveLimiter.start(opts.rateLimitPruneMs || 60000);
  // Live factcheck has its OWN bucket (like result polling): a pitch burst
  // must not eat the general 120/min bucket, and factcheck bursts must not
  // starve other routes. Default 40/min/IP (FACTCHECK_RATE_LIMIT env).
  const factcheckLimiter = new RateLimiter(opts.factcheckRateLimit || { limit: opts.factcheckLimit ?? (Number(process.env.FACTCHECK_RATE_LIMIT)||40), windowMs: 60_000 });
  factcheckLimiter.start(opts.rateLimitPruneMs || 60000);
  const authFailureLimiter = opts.authFailureLimiter || createAuthFailureLimiter();
  const factcheckTracker = opts.factcheckTracker || deps.factcheckTracker || createFactcheckTracker({
    now: opts.factcheckNow || deps.factcheckNow,
  });
  const factcheckTimeoutMs = () => {
    const v = opts.factcheckTimeoutMs ?? deps.factcheckTimeoutMs ?? Number(process.env.FACTCHECK_TIMEOUT_MS);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : FACTCHECK_DEFAULT_TIMEOUT_MS;
  };
  // Hall of Fame (additive, flag-gated): peek-only when off (no tables touched).
  const _hofOpts = opts.hof || {};
  const hofEnabled = () => (typeof opts.hofEnabled === 'boolean' ? opts.hofEnabled : typeof _hofOpts.enabled === 'boolean' ? _hofOpts.enabled : _isHofEnabled(db));
  const hofNow = () => Number((_hofOpts.now ? _hofOpts.now() : opts.hofNow ? opts.hofNow() : Date.now()));
  const hofSecret = () => _hofSecret({ secret: opts.hofSecret ?? _hofOpts.secret, secretDir: opts.hofSecretDir ?? _hofOpts.secretDir, dataDir: opts.hofDataDir ?? _hofOpts.dataDir });
  const checkExpensive = async (req) => {
    const rl = expensiveLimiter.check(clientIp(req));
    if (!rl.ok) { /* Retry-After preserved by caller via header below */ }
    return rl;
  };
  const aiConfigured = () => ai!=null;
  // SV-01/R3: admin auth-failure throttle (defect-fix helper): lock-check first,
  // record failure (10th locks 5 min -> 429 here), success resets.
  async function adminGate(req,res){
    const ip=clientIp(req);
    const lock=authFailureLimiter.check(ip);
    if(!lock.ok){ res.setHeader('Retry-After',String(lock.retryAfter)); await discardBody(req).catch(()=>{}); throw new ApiError(429,'rate_limited','Too many failed attempts'); }
    if(!isAuthorized(req,adminToken)){
      const frl=authFailureLimiter.recordFailure(ip);
      await discardBody(req).catch(()=>{});
      if(!frl.ok){ res.setHeader('Retry-After',String(frl.retryAfter)); throw new ApiError(429,'rate_limited','Too many failed attempts'); }
      throw unauthorized();
    }
    authFailureLimiter.reset(ip);
  }
  // SV-06: realtime mint freshness for JSON source:'realtime' topics.
  const realtimeMintExpiry=new Map();
  const realtimeTopicTtlMs = opts.realtimeTopicTtlMs ?? 600000;
  function hasRecentRealtimeMint(sessionId){
    const exp=realtimeMintExpiry.get(sessionId);
    if(exp){ if(exp>Date.now()) return true; realtimeMintExpiry.delete(sessionId); }
    try{
      const row=db.prepare('SELECT count,updated_at FROM session_realtime_mints WHERE session_id=?').get(sessionId);
      if(row && row.count>0){ const ts=Date.parse(row.updated_at); if(Number.isFinite(ts) && Date.now()-ts<=realtimeTopicTtlMs) return true; }
    }catch{}
    return false;
  }
  const mediaRoot = mediaDir || process.env.MEDIA_DIR || resolve('data/media');
  // Media/store layers throw plain status+code errors (not ApiError); convert so
  // sendError preserves the contract code (413/415/422) instead of a generic 500,
  // and never leak server paths (stat/ffmpeg messages) to clients.
  const GENERIC_BY_CODE = {
    payload_too_large: 'Clip too large',
    unsupported_media_type: 'Unsupported media type',
    validation_failed: 'Invalid clip',
    no_audio: 'Input contains no audio',
    bad_media: 'Input is not readable media',
    too_long: 'Media too long',
    no_speech: 'No intelligible speech detected',
    timeout: 'Request timed out, please try again',
    busy: 'Server busy, please try again',
    internal_error: 'Internal server error',
  };
  const toApiError = (e) => {
    if (e instanceof ApiError) return e;
    if (e && typeof e.status === 'number' && typeof e.code === 'string') {
      // Whitelisted contract codes keep their status/code but with a generic
      // per-code message (never forward upstream/ffmpeg text: it can carry
      // paths or secrets). Any other shaped error (e.g. an upstream AI
      // AiError) collapses to a generic 503 instead of leaking through.
      const generic = GENERIC_BY_CODE[e.code];
      if (generic) return new ApiError(e.status, e.code, generic, e.code === 'validation_failed' ? e.details : undefined);
      // Server misconfiguration (e.g. ffmpeg_missing): generic 500, no binary/path leak.
      if (e.status >= 500) return new ApiError(500, 'internal_error', 'Internal server error');
      return new ApiError(503, 'ai_unavailable', 'AI service unavailable');
    }
    return null;
  };

  const CORS_SAME_ORIGIN_ONLY = '__same_origin_only__';
  const sameHostOrigin=(req,origin)=>{
    try{
      const oh=new URL(origin).host.toLowerCase();
      if(!oh) return false;
      const xfh=String(req.headers['x-forwarded-host']||'').split(',')[0].trim().toLowerCase();
      const host=String(req.headers.host||'').trim().toLowerCase();
      return oh===xfh || oh===host;
    }catch{ return false; }
  };
  const corsList = (!corsOrigins || corsOrigins===CORS_SAME_ORIGIN_ONLY) ? [] : String(corsOrigins).split(',').map(s=>s.trim()).filter(Boolean);
  const originAllowed=(req)=>{
    const o=req.headers.origin;
    if(!o) return true;
    if(corsOrigins===CORS_SAME_ORIGIN_ONLY) return sameHostOrigin(req,o);
    if(!corsList.length) return true;
    return corsList.includes(o) || sameHostOrigin(req,o);
  };
  const corsOriginFor=(req)=>{
    if(corsOrigins===CORS_SAME_ORIGIN_ONLY){ const o=req.headers.origin; return (o && sameHostOrigin(req,o)) ? o : ''; }
    if(!corsOrigins) return '*';
    if(!corsList.length) return '*';
    const o=req.headers.origin;
    if(o) return originAllowed(req) ? o : '';
    return corsList[0];
  };
  const setCors=(req,res,publicRoute=true)=>{
    const _acao=corsOriginFor(req);
    if(_acao) res.setHeader('Access-Control-Allow-Origin', _acao);
    res.setHeader('Access-Control-Allow-Methods','GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', publicRoute?'Content-Type':'Content-Type, Authorization');
    res.setHeader('Vary','Origin');
  };

  // ---------- db helpers ----------
  const getSessionRow=(id)=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
  async function removeSessionFiles(row){
    if(!row) return;
    const removeFile = await resolver.resolve('removeFile').catch(()=>removeFileLocal);
    for(const p of [row.topic_clip_path,row.larp_clip_path]) if(p) { try{await removeFile(p);}catch{} }
  }
  async function deleteSessionRow(id){
    const row=getSessionRow(id); if(!row) return;
    for (const t of sessionLineTexts(db, id)) evictTtsText(t);
    try { factcheckTracker.forget?.(id); } catch {}
    await removeSessionFiles(row);
    try { _delHofPlayer(db, id); } catch {}
    db.prepare('DELETE FROM sessions WHERE id=?').run(id); // session_lines cascade
  }
  // Restart recovery (CR-03/BUG-04): a job that was in flight when the process
  // died will never finish. Mark every leftover `processing` session terminal
  // `error` at startup and delete its temp files, so polling never spins forever.
  try {
    const stuck = db.prepare("SELECT * FROM sessions WHERE status='processing'").all();
    if (stuck.length) {
      db.prepare("UPDATE sessions SET status='error', error_message=?, larp_clip_path=NULL, updated_at=? WHERE status='processing'").run(GENERIC_ERROR, nowIso());
      console.log(`[game] recovered ${stuck.length} interrupted session(s) on startup`);
      for (const row of stuck) removeSessionFiles(row).catch(() => {});
    }
  } catch {}
  function requireSession(id, {forRequest=true}={}) {
    const row=getSessionRow(id);
    if(!row) throw notFound('Session not found');
    const expired = new Date(row.expires_at).getTime() <= Date.now();
    // CR-07: never expire a `processing` session — its job is live (claimed at
    // submit, expires_at extended then) and must be allowed to publish a verdict.
    const unfinished = !['done','error','processing'].includes(row.status);
    if(forRequest && expired && unfinished){
      removeSessionFiles(row).catch(()=>{}).finally(()=>{ try{db.prepare('DELETE FROM sessions WHERE id=?').run(id);}catch{} });
      throw new ApiError(410,'gone','Session expired');
    }
    return row;
  }
  function randomEnabledScenario(excludeId){
    let row;
    if(excludeId) row=db.prepare('SELECT * FROM scenarios WHERE enabled=1 AND id!=? ORDER BY RANDOM() LIMIT 1').get(excludeId);
    else row=db.prepare('SELECT * FROM scenarios WHERE enabled=1 ORDER BY RANDOM() LIMIT 1').get();
    if(!row) row=db.prepare('SELECT * FROM scenarios WHERE enabled=1 ORDER BY RANDOM() LIMIT 1').get();
    return rowToScenario(row);
  }
  function latestRubricVersion(){ return rulesService ? rulesService.latestVersion() : (db.prepare('SELECT MAX(version) AS v FROM rubric_versions').get()?.v ?? 0); }
  function activeRubricForSession(session){
    if(rulesService && session?.rubric_version){
      try{
        const v=rulesService.getVersion(session.rubric_version);
        const rules=v.rules.filter(r=>r.enabled);
        const total=rules.reduce((s,r)=>s+r.weight,0);
        return {version:v.version,total_weight:total,rules:rules.map(r=>({...r,weight_share: total?Math.round(r.weight/total*1000)/10:0}))};
      }catch{}
    }
    return rulesService ? rulesService.activeRubric() : {version:session?.rubric_version||0,total_weight:0,rules:[]};
  }

  // ---------- pipeline jobs ----------
  async function processTopic(sessionId, saved) {
    // handled synchronously in route; this kept for symmetry
    return saved;
  }
  async function runSubmitJob(sessionId) {
    const row0=getSessionRow(sessionId); if(!row0) return;
    const t0=Date.now(); let timings={extract:0,transcribe:0,claims:0,rules:0,total:0};
    { const _st = submitTimes.get(sessionId); if (_st != null) recordLatency('judge_queue_ms', t0 - _st); }
    let rawPath=row0.larp_clip_path; let extractedPath=null;
    jobStage.set(sessionId,'transcribing');
    const checkJobDeadline = () => { if (jobTimeoutMs && Date.now()-t0 > jobTimeoutMs) { const e=new Error('job timed out'); e.code='timeout'; e.status=504; throw e; } };
    // Initialise before the try so the finally cleanup can never fail on an
    // uninitialised remover if dep resolution itself throws/hangs-free rejects.
    let removeFile = removeFileLocal;
    try {
      removeFile = await resolver.resolve('removeFile').catch(()=>removeFileLocal);
      if(!aiConfigured()) throw aiUnavailable();
      const extractAudio = await resolver.resolve('extractAudio');
      const transcribeClip = await resolver.resolve('transcribeClip');
      const judgeEncounter = await resolver.resolve('judgeEncounter');
      const models = await resolveModels(deps.models || opts.models);
      const row=getSessionRow(sessionId); if(!row) return;
      const snap=getVerdictSnapshot(db,sessionId);
      const scenario=snap?.templates ? {...getScenario(db,row.scenario_id), templates:snap.templates} : getScenario(db,row.scenario_id);
      const threshold=snap?.threshold ?? getThreshold(db);
      await mkdir(mediaRoot,{recursive:true,mode:0o700});
      extractedPath = join(mediaRoot, `${randomBytes(8).toString('hex')}.ogg`);
      let te=Date.now();
      const ex = await withTimeout(extractAudio(rawPath, extractedPath), stepTimeoutMs, 'extractAudio');
      timings.extract=Date.now()-te;
      const audioPath = ex?.path || extractedPath;
      if(audioPath && audioPath!==extractedPath) extractedPath=audioPath;
      checkJobDeadline();
      te=Date.now();
      const tr = await withTimeout(transcribeClip({ai, filePath: audioPath}), stepTimeoutMs, 'transcribeClip');
      timings.transcribe=Date.now()-te;
      const transcript = String(tr?.text ?? '');
      const rubric = activeRubricForSession(row);
      checkJobDeadline();
      jobStage.set(sessionId,'judging');
      // Review lines start NOW, concurrently with judging (zero added latency
      // in the common case; no post-judge facts are knowable yet). The model
      // never decides access: we pick a line only after the server/judge
      // decision below, within the judge-end + <=500ms race (see below).
      let reviewLinesSettled = false;
      const reviewLinesPromise = Promise.resolve()
        .then(() => linesImpl.generateReviewLines({ ai, transcript, topic: row.topic||'', scenario, models }))
        .catch(() => ({ granted: null, denied: null }))
        .then((v) => { reviewLinesSettled = true; return v; });
      reviewLinesPromise.catch(() => {});
      const tj=Date.now();
      const judged = await withTimeout(judgeEncounter({ai, rubric, transcript, topic: row.topic||'', scenario, threshold, sessionId, models}), stepTimeoutMs, 'judgeEncounter');
      const judgeMs=Date.now()-tj;
      timings.claims = judged?.timings_ms?.claims ?? judged?.timings_ms?.verify ?? 0;
      timings.rules = judged?.timings_ms?.rules ?? judgeMs;
      timings.total = Date.now()-t0;
      if(judged?.timings_ms) timings={...timings, ...judged.timings_ms, extract:timings.extract, transcribe:timings.transcribe, total: timings.total};
      recordLatency('judge_transcribe_ms', timings.transcribe);
      recordLatency('judge_judge_ms', judgeMs);
      recordLatency('judge_total_ms', timings.total);
      const bluff = Number(judged?.bluff_score ?? 100);
      const verdict = judged?.verdict || 'suspicious';
      const injection = judged?.injection || {detected:false,matches:[]};
      const band = judged?.band || pickBand({bluff_score:bluff,verdict,threshold,injection});
      const access = judged?.access || accessFor({bluff_score:bluff,verdict,threshold,injection});
      let review_line = judged?.review_line;
      if(!review_line && scenario) review_line=renderTemplate(scenario,band,row.topic||'',sessionId);
      review_line=String(review_line||'').replace(/\s+/g,' ').trim().slice(0,240);
      // Generated line (matching the already-made decision) wins. Post-judge
      // facts (score/required/direction/highlights, reviewLineFacts — PLAYFUL
      // v2) are only knowable NOW, so one facts-conditioned generation races
      // at judge-end + <=500ms; late/empty falls back to the concurrent
      // (pre-judge, no-facts) lines if settled, else the template above.
      if (!['injection','too_quiet'].includes(band)) {
        const cleanPicked = (cand) => {
          const picked = access === 'granted' ? cand?.granted : cand?.denied;
          const cleaned = picked ? String(picked).replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,240) : '';
          return cleaned && /[\p{L}\p{N}]/u.test(cleaned) ? cleaned : '';
        };
        let pickedLine = '';
        try {
          const facts = reviewLineFacts(judged, threshold);
          const tJudgeEnd = Date.now();
          if (facts) {
            const factsPromise = Promise.resolve()
              .then(() => linesImpl.generateReviewLines({ ai, transcript, topic: row.topic||'', scenario, models, facts }))
              .catch(() => ({ granted: null, denied: null }));
            factsPromise.catch(() => {});
            const fcand = await withTimeout(factsPromise, 500, 'reviewLinesFacts').catch(() => null);
            pickedLine = cleanPicked(fcand);
          }
          if (!pickedLine && reviewLinesSettled) pickedLine = cleanPicked(await reviewLinesPromise.catch(() => null));
          if (!pickedLine) {
            const remaining = 500 - (Date.now() - tJudgeEnd);
            if (remaining > 0) pickedLine = cleanPicked(await withTimeout(reviewLinesPromise, remaining, 'reviewLines').catch(() => null));
          }
        } catch { /* template fallback */ }
        if (pickedLine) review_line = pickedLine;
      }
      const highlights=(Array.isArray(judged?.highlights)?judged.highlights:[]).slice(0,3).map(h=>sanitizeTopicLocal(String(h)).slice(0,120)).filter(Boolean);
      // note sanitizeTopicLocal caps 60; highlights need 120 - redo plain:
      const hl=(Array.isArray(judged?.highlights)?judged.highlights:[]).slice(0,3).map(h=>String(h).replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,120)).filter(Boolean);
      const topicTranscriptRow=db.prepare("SELECT text FROM transcripts WHERE session_id=? AND phase='topic'").get(sessionId);
      const report={
        session_id:sessionId, scenario_id:row.scenario_id, topic:row.topic||'',
        created_at: nowIso(), rubric_version: row.rubric_version,
        bluff_score: bluff, verdict, confidence: Number(judged?.confidence ?? 0),
        access, band, review_line, highlights: hl,
        summary: judged?.summary || '',
        rule_scores: judged?.rule_scores || [],
        not_evaluated: judged?.not_evaluated || [],
        claim_checks: judged?.claim_checks || [],
        injection,
        transcripts:{topic: topicTranscriptRow?.text||'', larp: transcript},
        threshold, models: judged?.models || models,
        timings_ms: timings,
        usage: judged?.usage || {calls:0,input_tokens:0,output_tokens:0,audio_seconds:0},
      };
      checkJobDeadline();
      // Cleanup-then-publish (load bug 4): delete the audio files BEFORE the
      // transaction flips status to `done`, so a `done` result never coexists
      // with lingering clip files.
      if(rawPath) try{await removeFile(rawPath);}catch{}
      if(extractedPath && extractedPath!==rawPath) try{await removeFile(extractedPath);}catch{}
      transaction(db,()=>{
        const cur=getSessionRow(sessionId); if(!cur) throw notFound('Session gone');
        db.prepare('DELETE FROM claim_checks WHERE session_id=?').run(sessionId);
        db.prepare("INSERT INTO transcripts(session_id,phase,text) VALUES(?,?,?) ON CONFLICT(session_id,phase) DO UPDATE SET text=excluded.text").run(sessionId,'larp',transcript);
        const insC=db.prepare(`INSERT INTO claim_checks(session_id,claim_id,claim,quote,type,verdict,confidence,correction,rationale,model,escalated) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
        for(const c of report.claim_checks){
          insC.run(sessionId, String(c.id??''), String(c.claim??''), c.quote??null, String(c.type??'world_fact'), String(c.verdict??'unverifiable'), Number(c.confidence??0), c.correction??null, c.rationale??null, c.model??null, c.escalated?1:0);
        }
        db.prepare(`INSERT INTO reports(session_id,scenario_id,topic,created_at,rubric_version,bluff_score,verdict,confidence,access,review_line,report_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(session_id) DO UPDATE SET bluff_score=excluded.bluff_score,verdict=excluded.verdict,confidence=excluded.confidence,access=excluded.access,review_line=excluded.review_line,report_json=excluded.report_json`)
          .run(sessionId, report.scenario_id, report.topic, report.created_at, report.rubric_version, bluff, verdict, report.confidence, access, review_line, JSON.stringify(report));
        upsertSessionLine(db, sessionId, 'verdict', review_line);
        db.prepare("UPDATE sessions SET status='done', error_message=NULL, larp_clip_path=NULL, updated_at=? WHERE id=?").run(nowIso(),sessionId);
      });
      { const _st = submitTimes.get(sessionId); if (_st != null) { recordLatency('time_to_result_ms', Date.now() - _st); submitTimes.delete(sessionId); } }
      warmSpeech(review_line);
    } catch(err) {
      try{ db.prepare("UPDATE sessions SET status='error', error_message=?, larp_clip_path=NULL, updated_at=? WHERE id=?").run(GENERIC_ERROR, nowIso(), sessionId); }catch{}
    } finally {
      submitTimes.delete(sessionId);
      jobStage.delete(sessionId);
      if(rawPath) try{await removeFile(rawPath);}catch{}
      if(extractedPath && extractedPath!==rawPath) try{await removeFile(extractedPath);}catch{}
    }
  }
  const queue = new JobQueue(concurrency, runSubmitJob, { maxPending: opts.jobQueueMax ?? (Number(process.env.JOB_QUEUE_MAX)||20) });

  async function sweepNow() {
    const now=new Date();
    // R2-02 watchdog: `processing` sessions with NO live queued/running job
    // that are past their (claim-extended) expiry OR have been processing
    // longer than stuckProcessingMs (updated_at is set at claim) can never
    // publish — mark them terminal error + delete temp files instead of
    // letting them poll forever. Runs before the expired-error sweep below,
    // so an already-expired stuck row is also reaped in the same sweep.
    // Sessions with a live job (queue.has) are never touched.
    try {
      const stuckCutoff=new Date(now.getTime()-stuckProcessingMs).toISOString();
      const stale=db.prepare("SELECT * FROM sessions WHERE status='processing' AND (expires_at < ? OR updated_at < ?)").all(now.toISOString(), stuckCutoff);
      for(const r of stale){
        if (queue.has(r.id)) continue;
        const upd=db.prepare("UPDATE sessions SET status='error', error_message=?, larp_clip_path=NULL, updated_at=? WHERE id=? AND status='processing'").run(GENERIC_ERROR, nowIso(), r.id);
        if(upd.changes){ jobStage.delete(r.id); await removeSessionFiles(r); }
      }
    } catch {}
    // Expired deletable sessions (CR-07/CR-11): never `processing` or queued/
    // running jobs; `error` sessions past expiry are deleted too (transcripts
    // cascade). Targeted query instead of a full-table scan every minute.
    let rows=[];
    try { rows=db.prepare("SELECT * FROM sessions WHERE expires_at < ? AND status IN ('created','topic_done','error')").all(now.toISOString()); } catch {}
    for(const r of rows){
      if (queue.has(r.id)) continue;
      await deleteSessionRow(r.id);
    }
    // CR-06 orphans: `done` sessions past expiry whose report row is gone.
    try {
      const orphans=db.prepare("SELECT s.id FROM sessions s WHERE s.status='done' AND s.expires_at < ? AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.session_id=s.id)").all(now.toISOString());
      for(const o of orphans) await deleteSessionRow(o.id);
    } catch {}
    // old reports
    const cutoff=new Date(now.getTime()-retentionDays*24*3600*1000).toISOString();
    try{
      const old=db.prepare('SELECT session_id FROM reports WHERE created_at < ?').all(cutoff);
      for(const o of old){ db.prepare('DELETE FROM reports WHERE session_id=?').run(o.session_id); }
      if(old.length) {
        // delete done/error sessions whose report removed and expired
        for(const o of old){ const s=getSessionRow(o.session_id); if(s && ['done','error'].includes(s.status)) db.prepare('DELETE FROM sessions WHERE id=?').run(o.session_id); }
      }
    }catch{}
    // Media files are deleted by jobs in `finally`; the sweeper is only a crash
    // backstop, so use a short age (2h) — not report retention (30d).
    try{ const sweepDir=await resolver.resolve('sweepDir'); await sweepDir(mediaRoot, 2*3600*1000); }catch{}
  }
  const sweepTimer=setInterval(()=>{ sweepNow().catch(()=>{}); }, opts.sweepIntervalMs ?? 60000);
  sweepTimer.unref?.();

  async function close(){
    try { greetingPool.stop?.(); } catch {}
    try { warmTimer.stop(); } catch {}
    clearInterval(sweepTimer); limiter.stop(); expensiveLimiter.stop(); pollLimiter.stop(); factcheckLimiter.stop();
    await queue.close(5000).catch(()=>{});
  }

  // ---------- route handling ----------
  async function handle(req,res,pathname,urlObj) {
    const method=req.method;
    const parts=pathname.split('/').filter(Boolean).map(decodeSeg); // ['api',...]
    const rest=parts.slice(1);
    const isPublicPath = (rest[0]==='scenarios'&&rest[1]==='random') || rest[0]==='sessions' || (rest[0]==='health'&&rest.length===1);
    // SV-02/R4: with CORS_ORIGINS (or same-origin sentinel) set, reject state-changing browser requests from foreign Origins. No Origin (non-browser) passes.
    if(['POST','PUT','DELETE'].includes(method) && (corsList.length || corsOrigins===CORS_SAME_ORIGIN_ONLY) && ['sessions','settings','scenarios','reports','admin'].includes(rest[0]) && req.headers.origin && !originAllowed(req)){
      setCors(req,res,isPublicPath); await drainRaw(req).catch(()=>{}); throw new ApiError(403,'origin_not_allowed','Origin not allowed');
    }
    // OPTIONS preflight for game paths
    if(method==='OPTIONS' && (isPublicPath || ['settings','scenarios','reports','admin'].includes(rest[0]))){
      setCors(req,res,isPublicPath); res.writeHead(204); res.end(); return true;
    }
    // health (no auth, not rate limited)
    if(method==='GET'&&rest.length===1&&rest[0]==='health'){
      setCors(req,res,true);
      return sendJson(res,200,{ok:true,rubric_version:latestRubricVersion(),ai_configured:aiConfigured()});
    }
    // public scenario random
    if(method==='GET'&&rest.length===2&&rest[0]==='scenarios'&&rest[1]==='random'){
      setCors(req,res,true);
      const rl=limiter.check(clientIp(req)); if(!rl.ok){ res.setHeader('Retry-After',String(rl.retryAfter)); throw new ApiError(429,'rate_limited','Too many requests'); }
      const s=randomEnabledScenario();
      if(!s) throw notFound('No enabled scenario');
      return sendJson(res,200,publicScenario(s));
    }
    // public sessions
    if(rest[0]==='sessions'){
      setCors(req,res,true);
      // GET .../result polling uses its own generous bucket (load finding 3);
      // every other sessions route stays on the tight general bucket.
      const isResultPoll = method==='GET' && rest.length===3 && rest[2]==='result';
      const isFactcheckReq = method==='POST' && rest.length===3 && rest[2]==='factcheck';
      // Factcheck is charged ONLY to its own bucket (checked in its route),
      // never to the general bucket — virtual exemption like result polling.
      const rl = isFactcheckReq ? { ok: true } : (isResultPoll ? pollLimiter : limiter).check(clientIp(req)); if(!rl.ok){ res.setHeader('Retry-After',String(rl.retryAfter)); await drainRaw(req).catch(()=>{}); throw new ApiError(429,'rate_limited','Too many requests'); }
      if(rest.length===1 && method==='POST'){
        const _tCreate0=Date.now();
        const body=await readJsonOptional(req);
        for(const k of Object.keys(body)) if(k!=='scenario_id') throw bad([{field:k,message:'unknown field'}]);
        let scenario;
        if(body.scenario_id!==undefined){
          if(typeof body.scenario_id!=='string'||!body.scenario_id) throw bad([{field:'scenario_id',message:'must be a non-empty string'}]);
          scenario=getScenario(db,body.scenario_id);
          if(!scenario||!scenario.enabled) throw notFound('Scenario not found');
        } else {
          scenario=randomEnabledScenario(); if(!scenario) throw notFound('No enabled scenario');
        }
        const id=randomBytes(16).toString('base64url');
        const ts=nowIso(); const exp=new Date(Date.now()+sessionTtlMs).toISOString();
        db.prepare(`INSERT INTO sessions(id,scenario_id,rubric_version,status,created_at,expires_at,updated_at) VALUES(?,?,?,?,?,?,?)`)
          .run(id,scenario.id,latestRubricVersion(),'created',ts,exp,ts);
        // Voice: greeting from the background pool (never generated at request
        // time when the pool is enabled), stored server-side so
        // `speak {kind:'greeting'}` can never be arbitrary text. Empty pool
        // (cold start) ⇒ deterministic template fallback + background refill
        // kicked by the pool. Pool disabled (GREETING_POOL_SIZE=0) ⇒ legacy
        // inline generation with its 2.5s hard budget, unchanged.
        let greeting;
        if (greetingPoolEnabled) {
          greeting = poolTake(scenario) || fallbackGreeting(scenario);
        } else {
          try {
            const models0 = await resolveModels(deps.models || opts.models);
            greeting = await linesImpl.generateGreeting({ ai, scenario, models: models0 });
          } catch { greeting = undefined; }
          if (!greeting) greeting = `${scenario.script?.intro || "Halt. I'm the bouncer."} ${scenario.script?.ask_topic || "What's your topic?"}`.replace(/\s+/g, ' ').trim().slice(0, 240);
          if (ai?.respond && !Array.isArray(ai.calls)) { resolveModels(deps.models || opts.models).then((m) => warmOnce({ ai, models: m })).catch(() => {}); }
        }
        try { upsertSessionLine(db, id, 'greeting', greeting); } catch {}
        // Pre-synthesise greeting audio (fire-and-forget; pooled lines are
        // already cache-warmed by the pool's onWarm hook, so this is a hit).
        warmSpeech(greeting);
        recordLatency('session_create_ms', Date.now() - _tCreate0);
        return sendJson(res, 201, { session_id: id, scenario_id: scenario.id, expires_at: exp, greeting });
      }
      if(rest.length===2 && method==='DELETE'){
        const id=rest[1]; await deleteSessionRow(id); res.writeHead(204); res.end(); return true;
      }
      if(rest.length===3 && rest[2]==='result' && method==='GET'){
        const row=requireSession(rest[1]);
        if(row.status==='done'){
          const rep=db.prepare('SELECT * FROM reports WHERE session_id=?').get(row.id);
          if(rep){ let rj={}; try{rj=JSON.parse(rep.report_json);}catch{}
            res.setHeader('Cache-Control','no-store');
            const bluff=Number(rj.bluff_score ?? rep.bluff_score ?? 100);
            const thUsed=Number(rj.threshold ?? getThreshold(db));
            const { score, required, decision_reason } = decisionForResult({ access: rep.access, bluffScore: bluff, threshold: thUsed, report: rj });
            const tm=rj.timings_ms||{};
            res.setHeader('Server-Timing', serverTiming([['extract',tm.extract||0],['stt',tm.transcribe||0],['llm',Math.max(tm.claims||0,tm.rules||0)],['total',tm.total||0]]));
            const _doneBody={status:'done',access:rep.access,score,required,decision_reason,review_line:rep.review_line,highlights:rj.highlights||[],voice_cue:buildVoiceCue({access:rep.access,score,required,review_line:rep.review_line})};
            if (hofEnabled()) {
              try {
                _ensureHofDb(db);
                const _hs = _hofSettings(db);
                const _he = _hofElig({ session: row, access: rep.access, score, required, decision_reason, report: rj, effectiveMinScore: _hs.min_score, nowMs: hofNow() });
                _doneBody.hof = { eligible: _he.eligible, min_score: _he.min_score, image_moderation: (typeof _hofOpts.imageModeration === 'boolean' ? _hofOpts.imageModeration : (typeof opts.hofImageModeration === 'boolean' ? opts.hofImageModeration : _hofImgMod())) };
                if (_he.eligible) _doneBody.hof.claim = _hofMint({ sessionId: row.id, score, secret: hofSecret(), nowMs: hofNow() });
              } catch {}
            }
            return sendJson(res,200,_doneBody);
          }
          // CR-06: done but its report row is gone — never claim `processing` forever.
          throw notFound('Session not found');
        }
        if(row.status==='error'){ res.setHeader('Server-Timing', serverTiming([['total',0]])); return sendJson(res,200,{status:'error',message:GENERIC_ERROR}); }
        res.setHeader('Server-Timing', serverTiming([['total',0]]));
        const body={status:'processing'};
        if(row.status==='processing'){
          // Additive progress fields (load finding 2): stage always present
          // while processing; queue_position (1-based) only while queued.
          const pos=queue.positionOf(row.id);
          if(pos!=null){ body.stage='queued'; body.queue_position=pos; }
          else if(queue.has(row.id)) body.stage=jobStage.get(row.id)||'transcribing';
          else body.stage='queued';
        }
        return sendJson(res,200,body);
      }
      if(rest.length===3 && rest[2]==='topic' && method==='POST'){
        const erl=await checkExpensive(req);
        if(!erl.ok){ res.setHeader('Retry-After',String(erl.retryAfter)); await drainRaw(req).catch(()=>{}); throw new ApiError(429,'rate_limited','Too many requests'); }
        const sessionId=rest[1];
        const row=requireSession(sessionId);
        if(!['created','topic_done'].includes(row.status)){ await drainRaw(req); throw new ApiError(409,'already_submitted','Session already submitted'); }
        // Realtime JSON topic path (contracts/realtime-api.md): no STT/ffmpeg, instant.
        // Only application/json enters here; every other content-type keeps the audio path unchanged.
        if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() === 'application/json') {
          const t0 = Date.now();
          const body = await readJsonOptional(req, { required: true });
          for (const k of Object.keys(body)) if (!['topic', 'source'].includes(k)) throw bad([{ field: k, message: 'unknown field' }]);
          if (typeof body.topic !== 'string') throw bad([{ field: 'topic', message: 'must be a string' }]);
          if ([...body.topic].length > 200) throw bad([{ field: 'topic', message: 'must be at most 200 characters' }]);
          if (body.source !== undefined && body.source !== 'realtime') throw bad([{ field: 'source', message: "must be 'realtime'" }]);
          if (body.source === 'realtime' && !hasRecentRealtimeMint(sessionId)) throw bad([{ field: 'source', message: 'realtime session not started' }]);
          const topic = sanitizeTopicLocal(body.topic);
          if (!topic) throw bad([{ field: 'topic', message: 'must contain at least one letter or digit' }]);
          const scenario = getScenario(db, row.scenario_id);
          const startLarp = scenario?.script?.start_larp || 'Alright, start LARPing about {topic}. Convince me.';
          const spokenTopic = sanitizeSpokenTopic(topic, { max: 80 });
          const bouncer_line = startLarp.split('{topic}').join(spokenTopic).replace(/\s+/g, ' ').trim().slice(0, 240);
          if (req.aborted || res.writableEnded || req.socket?.destroyed) return true; // CR-10/R2: client gone — do not commit
          transaction(db, () => {
            const upd = db.prepare("UPDATE sessions SET status='topic_done', topic=?, topic_clip_path=NULL, updated_at=? WHERE id=? AND status IN ('created','topic_done')").run(topic, nowIso(), sessionId);
            if (upd.changes === 0) throw new ApiError(409, 'already_submitted', 'Session already submitted');
            db.prepare("INSERT INTO transcripts(session_id,phase,text) VALUES(?,?,?) ON CONFLICT(session_id,phase) DO UPDATE SET text=excluded.text").run(sessionId, 'topic', topic);
            upsertSessionLine(db, sessionId, 'topic_reply', bouncer_line);
          });
          warmSpeech(bouncer_line);
          recordLatency('topic_total_ms', Date.now() - t0);
          res.setHeader('Server-Timing', serverTiming([['extract', 0], ['stt', 0], ['llm', 0], ['total', Date.now() - t0]]));
          return sendJson(res, 200, { topic, bouncer_line });
        }
        if(!aiConfigured()){ /* still validate media first via saveBody below, then 503 */ }
        const saveBody=await resolver.resolve('saveBody');
        let saved;
        try{ saved=await saveBody(req,{dir:mediaRoot,maxBytes:maxClipBytes,allowedTypes:ALLOWED_MIME}); }
        catch(e){ const ae=toApiError(e); if(ae) throw ae; throw bad([{field:'(body)',message:'invalid clip'}]); }
        const filePath=saved.filePath||saved.path;
        let extractedPath=null;
        const tTopic0=Date.now(); let dExtract=0, dStt=0, dLlm=0;
        try{
          if(!aiConfigured()) throw aiUnavailable();
          const extractAudio=await resolver.resolve('extractAudio');
          const transcribeClip=await resolver.resolve('transcribeClip');
          const models=await resolveModels(deps.models||opts.models);
          await mkdir(mediaRoot,{recursive:true,mode:0o700});
          // Fast path: tiny AUDIO-only clips go straight to the transcriber —
          // ffmpeg extract is needless work there. Video clips still go through
          // extractAudio with its protocol-whitelist/size caps unchanged.
          const ct=String(saved.contentType||req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
          // Sniff container magic so the fast path only skips ffmpeg for REAL
          // audio bytes (webm/wav/ogg/mp3/mp4). Non-media bytes fall through to
          // extractAudio, preserving its error contract (and injected test fakes).
          let magicOk=false;
          if (ct.startsWith('audio/') && Number(saved.bytes||0) <= 5*1024*1024 && !deps.forceExtract) {
            try {
              const { readFile } = await import('node:fs/promises');
              const fh = await readFile(filePath); const h = fh.subarray(0, 16);
              magicOk = (h[0]===0x1a&&h[1]===0x45&&h[2]===0xdf&&h[3]===0xa3) // webm/matroska
                || h.subarray(0,4).toString('ascii')==='RIFF' // wav
                || h.subarray(0,4).toString('ascii')==='OggS' // ogg/opus
                || h.subarray(0,3).toString('ascii')==='ID3' || (h[0]===0xff && (h[1]&0xe0)===0xe0) // mp3
                || h.subarray(4,8).toString('ascii')==='ftyp'; // mp4/m4a
            } catch { magicOk=false; }
          }
          const isAudioOnly = magicOk;
          let audioPath=filePath;
          if(isAudioOnly){ dExtract=0; }
          else {
            extractedPath=join(mediaRoot,`${randomBytes(8).toString('hex')}.ogg`);
            const te0=Date.now();
            const ex=await withTimeout(extractAudio(filePath,extractedPath), stepTimeoutMs, 'extractAudio');
            dExtract=Date.now()-te0;
            audioPath=ex?.path||extractedPath; if(audioPath!==extractedPath) extractedPath=audioPath;
          }
          const ts0=Date.now();
          const tr=await withTimeout(transcribeClip({ai,filePath:audioPath}), stepTimeoutMs, 'transcribeClip');
          dStt=Date.now()-ts0;
          const transcript=String(tr?.text??'');
          const effectiveWc = wordCount(transcript);
          if(effectiveWc<1) throw new ApiError(422,'no_speech','No intelligible speech detected');
          let sanitizeTopic=deps.sanitizeTopic;
          if(!sanitizeTopic){ try{sanitizeTopic=await resolver.resolve('sanitizeTopic');}catch{sanitizeTopic=sanitizeTopicLocal;} }
          // ONE model call: topic extraction + bouncer reply together.
          const tl0=Date.now();
          const extracted = await linesImpl.extractTopicAndReply({ ai, transcript, scenario: getScenario(db,row.scenario_id), models, sanitizeTopic }).catch(() => null);
          dLlm=Date.now()-tl0;
          const topic = extracted?.topic || sanitizeTopicLocal(transcript);
          if(!topic) throw new ApiError(422,'no_speech','No intelligible speech detected');
          const scenario=getScenario(db,row.scenario_id);
          const startLarp=scenario?.script?.start_larp||'Alright, start LARPing about {topic}. Convince me.';
          const spokenTopic = sanitizeSpokenTopic(topic, { max: 80 });
          const templateLine=startLarp.split('{topic}').join(spokenTopic).replace(/\s+/g,' ').trim().slice(0,240);
          const bouncer_line = (extracted?.bouncer_line && !containsForbiddenCueText(extracted.bouncer_line)) ? extracted.bouncer_line : templateLine;
          if (req.aborted || res.writableEnded || req.socket?.destroyed) return true; // CR-10/R2: client gone — do not commit
          // CR-04: commit only if the session is still created/topic_done — a
          // topic landing after submit must never rewind processing/done/error.
          transaction(db,()=>{
            const upd=db.prepare("UPDATE sessions SET status='topic_done', topic=?, topic_clip_path=NULL, updated_at=? WHERE id=? AND status IN ('created','topic_done')").run(topic,nowIso(),sessionId);
            if(upd.changes===0) throw new ApiError(409,'already_submitted','Session already submitted');
            db.prepare("INSERT INTO transcripts(session_id,phase,text) VALUES(?,?,?) ON CONFLICT(session_id,phase) DO UPDATE SET text=excluded.text").run(sessionId,'topic',transcript);
            upsertSessionLine(db, sessionId, 'topic_reply', bouncer_line);
          });
          // Pre-synthesise the reply in the background (cache hit on first speak).
          warmSpeech(bouncer_line);
          recordLatency('topic_stt_ms', dStt);
          recordLatency('topic_llm_ms', dLlm);
          recordLatency('topic_extract_ms', dExtract);
          recordLatency('topic_total_ms', Date.now() - tTopic0);
          res.setHeader('Server-Timing', serverTiming([['extract',dExtract],['stt',dStt],['llm',dLlm],['total',Date.now()-tTopic0]]));
          return sendJson(res,200,{topic,bouncer_line});
        } catch(e) {
          throw toApiError(e) || e;
        } finally {
          const removeFile=await resolver.resolve('removeFile').catch(()=>removeFileLocal);
          if(filePath) try{await removeFile(filePath);}catch{}
          if(extractedPath&&extractedPath!==filePath) try{await removeFile(extractedPath);}catch{}
        }
      }
      if(rest.length===3 && rest[2]==='submit' && method==='POST'){
        const erl=await checkExpensive(req);
        if(!erl.ok){ res.setHeader('Retry-After',String(erl.retryAfter)); await drainRaw(req).catch(()=>{}); throw new ApiError(429,'rate_limited','Too many requests'); }
        const sessionId=rest[1];
        const row=requireSession(sessionId);
        if(row.status==='created'||!row.topic){ await drainRaw(req); throw new ApiError(409,'topic_required','Topic is required before submitting'); }
        if(['processing','done','error'].includes(row.status)){ await drainRaw(req); throw new ApiError(409,'already_submitted','Session already submitted'); }
        // BUG-01/CR-05: claim the session ATOMICALLY before any await
        // (saveBody), extending expiry for the live job (CR-07). Exactly one
        // of N parallel submits sees changes===1; the rest get 409.
        const claimExp=new Date(Date.now()+sessionTtlMs).toISOString();
        const claim=db.prepare("UPDATE sessions SET status='processing', expires_at=?, updated_at=? WHERE id=? AND status='topic_done'").run(claimExp,nowIso(),sessionId);
        if(claim.changes===0){ await drainRaw(req).catch(()=>{}); throw new ApiError(409,'already_submitted','Session already submitted'); }
        try{ snapshotVerdictInputs(db, sessionId); }catch{} // CR-14/R1: freeze threshold+templates+rubric_version at submit
        const rollbackClaim=()=>{ try{ db.prepare("UPDATE sessions SET status='topic_done', larp_clip_path=NULL, updated_at=? WHERE id=? AND status='processing'").run(nowIso(),sessionId); }catch{} };
        let saved;
        try{ const saveBody=await resolver.resolve('saveBody'); saved=await saveBody(req,{dir:mediaRoot,maxBytes:maxClipBytes,allowedTypes:ALLOWED_MIME}); }
        catch(e){ rollbackClaim(); const ae=toApiError(e); if(ae) throw ae; throw bad([{field:'(body)',message:'invalid clip'}]); }
        const filePath=saved.filePath||saved.path;
        if(!aiConfigured()){
          const removeFile=await resolver.resolve('removeFile').catch(()=>removeFileLocal);
          if(filePath) try{await removeFile(filePath);}catch{}
          rollbackClaim();
          throw aiUnavailable();
        }
        const pathUpd=db.prepare("UPDATE sessions SET larp_clip_path=?, updated_at=? WHERE id=? AND status='processing'").run(filePath,nowIso(),sessionId);
        if(pathUpd.changes===0){
          const removeFile=await resolver.resolve('removeFile').catch(()=>removeFileLocal);
          if(filePath) try{await removeFile(filePath);}catch{}
          throw new ApiError(409,'already_submitted','Session already submitted');
        }
        let accepted=false;
        submitTimes.set(sessionId, Date.now());
        try{ ({accepted}=queue.tryEnqueue(sessionId)); }catch{ accepted=false; }
        if(!accepted) submitTimes.delete(sessionId);
        if(!accepted){
          // Queue full or closed (CR-09): clean up and restore topic_done so the player can retry.
          const removeFile=await resolver.resolve('removeFile').catch(()=>removeFileLocal);
          if(filePath) try{await removeFile(filePath);}catch{}
          rollbackClaim();
          throw new ApiError(503,'busy','Server busy, please try again');
        }
        return sendJson(res,202,{status:'processing'});
      }
      if(rest.length===3 && rest[2]==='realtime' && method==='POST'){
        const erl=await checkExpensive(req);
        if(!erl.ok){ res.setHeader('Retry-After',String(erl.retryAfter)); await drainRaw(req).catch(()=>{}); throw new ApiError(429,'rate_limited','Too many requests'); }
        const sessionId=rest[1];
        const row=requireSession(sessionId);
        if(!['created','topic_done'].includes(row.status)){ await drainRaw(req).catch(()=>{}); throw new ApiError(409,'already_submitted','Session already submitted'); }
        if(!realtimeEnabled()){ await drainRaw(req).catch(()=>{}); throw realtimeUnavailable(); }
        // Drain any (ignored) body bounded, then mint. Client sends no body.
        await drainRaw(req).catch(()=>{});
        if(getRealtimeMintCount(db, sessionId) >= REALTIME_MAX_MINTS_PER_SESSION){
          res.setHeader('Retry-After','60'); throw new ApiError(429,'rate_limited','Realtime session limit reached for this session');
        }
        const reserved = reserveRealtimeMint(db, sessionId, REALTIME_MAX_MINTS_PER_SESSION);
        if(reserved === null){ res.setHeader('Retry-After','60'); throw new ApiError(429,'rate_limited','Realtime session limit reached for this session'); }
        const scenario=getScenario(db,row.scenario_id);
        let minted;
        try {
          minted = await resolveRealtimeMint({ sessionId, scenario, topic: row.topic || '' });
        } catch { releaseRealtimeMint(db, sessionId); throw realtimeUnavailable(); }
        const value = minted?.client_secret?.value;
        const expires_at = minted?.client_secret?.expires_at;
        if(typeof value !== 'string' || !value.trim() || !Number.isFinite(Number(expires_at))){
          releaseRealtimeMint(db, sessionId); throw realtimeUnavailable();
        }
        realtimeMintExpiry.set(sessionId, Math.min(Number(expires_at)*1000, Date.now()+realtimeTopicTtlMs));
        if(realtimeMintExpiry.size>10000){ const oldest=realtimeMintExpiry.keys().next().value; if(oldest!==undefined) realtimeMintExpiry.delete(oldest); }
        res.setHeader('Cache-Control','no-store');
        return sendJson(res,200,{
          client_secret:{value, expires_at:Number(expires_at)},
          model: minted?.model || realtimeModel(),
          session_hints:{
            turn_detection:{...REALTIME_TURN_DETECTION},
            tools: REALTIME_TOOLS.map(t=>JSON.parse(JSON.stringify(t))),
            voice: realtimeVoice(),
          },
          webrtc_url: WEBRTC_URL,
        });
      }
      if(rest.length===3 && rest[2]==='factcheck' && method==='POST'){
        // Live factcheck (docs/voice/LIVE-FACTCHECK.md): session-bound JSON,
        // own 40/min/IP bucket. Never 5xx on AI trouble (degraded 200),
        // never decides access, never affects the batch score.
        const frl=factcheckLimiter.check(clientIp(req));
        if(!frl.ok){ res.setHeader('Retry-After',String(frl.retryAfter)); await drainRaw(req).catch(()=>{}); throw new ApiError(429,'rate_limited','Too many requests'); }
        const sessionId=rest[1];
        let row;
        try { row=requireSession(sessionId); }
        catch(e){ if(e?.status===410) throw notFound('Session not found'); throw e; }
        if(['done','error'].includes(row.status)){ await drainRaw(req).catch(()=>{}); throw new ApiError(409,'already_submitted','Session already submitted'); }
        const ct=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
        if(ct!=='application/json'){ await drainRaw(req).catch(()=>{}); throw new ApiError(415,'unsupported_media_type',`Unsupported media type: ${ct||'(none)'}`); }
        const body=await readJsonOptional(req,{required:true});
        const errors=[];
        for(const k of Object.keys(body)) if(k!=='text'&&k!=='seq'&&k!=='topic') errors.push({field:k,message:'unknown field'});
        if(typeof body.text!=='string') errors.push({field:'text',message:'must be a string 8-600 characters'});
        else { const n=[...body.text].length; if(n<8||n>600) errors.push({field:'text',message:'must be a string 8-600 characters'}); }
        if(!Number.isInteger(body.seq)||body.seq<0) errors.push({field:'seq',message:'must be an integer >= 0'});
        if(errors.length) throw bad(errors);
        // Stored topic only — any client-sent `topic` field is ignored.
        const storedTopic=row.topic||'';
        const models0=await resolveModels(deps.models||opts.models).catch(()=>null);
        const model=process.env.FACTCHECK_MODEL||models0?.fast||'gpt-6-luna';
        const _t0=Date.now();
        const result=await runFactcheck({ ai, model, topic: storedTopic, text: body.text, timeoutMs: factcheckTimeoutMs(), tracker: factcheckTracker, sessionId });
        const latencyMs=Date.now()-_t0;
        recordFactcheck(latencyMs);
        res.setHeader('Server-Timing', serverTiming([['factcheck',latencyMs],['total',latencyMs]]));
        return sendJson(res,200,{ seq: body.seq, checks: result.checks, interject: result.interject, kind: result.kind, cue: result.cue, latency_ms: latencyMs, degraded: result.degraded });
      }
      if(rest.length===3 && ((rest[2]==='player'&&method==='PUT')||(rest[2]==='name'&&method==='POST'))){
        if(!hofEnabled()) throw notFound();
        const _hp = await import('../hof/player.js').catch(()=>null);
        if(_hp?.handleHofPlayerRoute) return await _hp.handleHofPlayerRoute({req,res,db,ai,deps,opts,resolver,requireSession,checkExpensive:async(r)=>checkExpensive(r),mediaRoot,sessionId:rest[1],kind:rest[2],method,stepTimeoutMs,toApiError});
        throw notFound();
      }
      if(rest.length===3 && rest[2]==='speak' && method==='POST'){
        const erl=await checkExpensive(req);
        if(!erl.ok){ res.setHeader('Retry-After',String(erl.retryAfter)); await drainRaw(req).catch(()=>{}); throw new ApiError(429,'rate_limited','Too many requests'); }
        const sessionId=rest[1];
        const row=requireSession(sessionId);
        const body=await readJsonOptional(req,{required:true});
        for(const k of Object.keys(body)) if(k!=='kind') throw bad([{field:k,message:'unknown field'}]);
        const _hofKind = (body.kind==='ask_name'||body.kind==='name_react') && hofEnabled();
        if(!['greeting','topic_reply','verdict','ask_name','name_react'].includes(body.kind)) throw bad([{field:'kind',message:"must be one of 'greeting','topic_reply','verdict','ask_name','name_react'"}]);
        let text;
        if(_hofKind){ const _sc=getScenario(db,row.scenario_id); const _md=await resolveModels(deps.models||opts.models).catch(()=>null); text=await _hofSpeakLine({db,kind:body.kind,scenario:_sc,sessionRow:row,ai,models:_md}).catch(()=>null); }
        else text=getSessionLine(db, sessionId, body.kind);
        if(!text) throw notFound('No such line for this session');
        const tts = resolveTts();
        if (tts && typeof tts.synthesizeStream === 'function') {
          // Browsers' <audio> cannot play raw PCM (the fork's player fell back to the robotic browser voice).
          // `Accept: audio/wav` (or audio/mpeg) ⇒ ONE complete playable response; default stays the raw PCM stream.
          if (/audio\/(wav|x-wav|wave|mpeg|mp3)/i.test(String(req.headers.accept||''))) { await bufferedSpeak(req, res, tts, text, { kind: body.kind }); return true; }
          await streamSpeak(req, res, tts, text, { kind: body.kind });
          return true;
        }
        let audio; const _tSpeak0=Date.now();
        try { audio=await synthesizeSpeech(text); }
        catch { throw new ApiError(503,'tts_unavailable','Speech unavailable — use the text line'); }
        if(!audio || !audio.length) throw new ApiError(503,'tts_unavailable','Speech unavailable — use the text line');
        const buf=Buffer.isBuffer(audio)?audio:Buffer.from(audio);
        recordLatency(`tts_ttfb_${body.kind}_ms`, Date.now() - _tSpeak0);
        recordLatency('tts_first_byte_ms', Date.now() - _tSpeak0);
        res.setHeader('Cache-Control','no-store');
        res.setHeader('Content-Type','audio/mpeg');
        res.setHeader('Content-Length', String(buf.length));
        res.writeHead(200); res.end(buf); return true;
      }
      throw notFound();
    }
    // admin latency (rolling, bounded; Bearer like other admin routes)
    if(rest[0]==='admin' && rest[1]==='latency' && rest.length===2 && method==='GET'){
      setCors(req,res,false);
      await adminGate(req,res); // SV-01/R3 auth-failure throttle
      return sendJson(res,200,latencySnapshot());
    }
    // admin routes
    if(['settings','scenarios','reports'].includes(rest[0])){
      setCors(req,res,false);
      await adminGate(req,res); // SV-01/R3 auth-failure throttle
      if(rest[0]==='settings'&&rest.length===1){
        if(method==='GET') return sendJson(res,200,{access_threshold:getThreshold(db)});
        if(method==='PUT'){
          const body=await readJsonOptional(req,{required:true});
          const errors=[];
          for(const k of Object.keys(body)) if(k!=='access_threshold') errors.push({field:k,message:'unknown field'});
          if(!('access_threshold' in body)) errors.push({field:'access_threshold',message:'is required'});
          else if(!Number.isInteger(body.access_threshold)||body.access_threshold<1||body.access_threshold>99) errors.push({field:'access_threshold',message:'must be an integer 1-99'});
          if(errors.length) throw bad(errors);
          setThreshold(db,body.access_threshold);
          return sendJson(res,200,{access_threshold:body.access_threshold});
        }
      }
      if(rest[0]==='scenarios'){
        if(rest.length===1&&method==='GET'){
          const rows=db.prepare('SELECT * FROM scenarios ORDER BY created_at ASC, rowid ASC').all();
          return sendJson(res,200,rows.map(rowToScenario));
        }
        if(rest.length===1&&method==='POST'){
          const body=await readJsonOptional(req,{required:true});
          const {errors,value}=validateScenarioObject(body,{partial:false});
          if(errors.length) throw bad(errors);
          const id=slugify(value.name);
          if(!id) throw bad([{field:'name',message:'must contain at least one letter or digit'}]);
          if(getScenario(db,id)) throw new ApiError(409,'conflict',`Scenario '${id}' already exists`);
          const ts=nowIso();
          db.prepare(`INSERT INTO scenarios(id,name,mission,character_json,script_json,templates_json,enabled,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)`)
            .run(id,value.name,value.mission,value.character_card?JSON.stringify(value.character_card):null,JSON.stringify(value.script),JSON.stringify(value.templates),value.enabled?1:0,ts,ts);
          poolSyncScenario(getScenario(db,id)); // warm (or exclude when disabled) in the background
          return sendJson(res,201,getScenario(db,id));
        }
        if(rest.length===2&&method==='PUT'){
          const existing=getScenario(db,rest[1]); if(!existing) throw notFound('Scenario not found');
          const body=await readJsonOptional(req,{required:true});
          const {errors,value}=validateScenarioObject(body,{partial:true,existing});
          if(errors.length) throw bad(errors);
          const next={...existing};
          if('name' in value) next.name=value.name;
          if('mission' in value) next.mission=value.mission;
          if('character_card' in value) next.character_card=value.character_card;
          if('enabled' in value) next.enabled=value.enabled;
          if(value.script) next.script={...existing.script,...value.script};
          if(value.templates) next.templates=value.templates;
          // full validation of next
          const full=validateScenarioObject(next,{partial:false});
          // next has id field -> unknown; remove id check by stripping
          const fullErrors=full.errors.filter(e=>e.field!=='id');
          if(fullErrors.length) throw bad(fullErrors);
          db.prepare(`UPDATE scenarios SET name=?,mission=?,character_json=?,script_json=?,templates_json=?,enabled=?,updated_at=? WHERE id=?`)
            .run(next.name,next.mission,next.character_card?JSON.stringify(next.character_card):null,JSON.stringify(next.script),JSON.stringify(next.templates),next.enabled?1:0,nowIso(),existing.id);
          // Persona-hash invalidation: edited/disabled scenarios drop their
          // pooled greetings and refill in the background; persona-irrelevant
          // edits (templates/mission) keep the pool. (No DELETE scenario route
          // exists; PUT enabled=false is the disable path.)
          poolSyncScenario(getScenario(db,existing.id));
          return sendJson(res,200,getScenario(db,existing.id));
        }
        if(rest.length===2&&method==='GET'){
          const s=getScenario(db,rest[1]); if(!s) throw notFound('Scenario not found'); return sendJson(res,200,s);
        }
      }
      if(rest[0]==='reports'){
        if(rest.length===1&&method==='GET'){
          const url=urlObj||new URL(req.url,'http://localhost');
          let limit=50;
          if(url.searchParams.has('limit')){
            const raw=url.searchParams.get('limit');
            if(!/^\d+$/.test(raw)) throw bad([{field:'limit',message:'must be an integer 1-200'}]);
            limit=Number(raw); if(limit<1||limit>200) throw bad([{field:'limit',message:'must be 1-200'}]);
          }
          let before=null, beforeId=null;
          if(url.searchParams.has('before')){
            // Accept `<ISO>` (legacy) or `<ISO>|<session_id>` composite cursor
            // so rows sharing a created_at are never skipped between pages.
            // Normalise through Date so offsets compare correctly (CR-15).
            const raw=url.searchParams.get('before');
            const bar=raw.indexOf('|');
            const datePart=bar>=0?raw.slice(0,bar):raw;
            if(bar>=0){ beforeId=raw.slice(bar+1); if(!/^[A-Za-z0-9_-]+$/.test(beforeId)) throw bad([{field:'before',message:'must be an ISO date or ISO|session_id cursor'}]); }
            const t=Date.parse(datePart);
            if(Number.isNaN(t)) throw bad([{field:'before',message:'must be an ISO date'}]);
            before=new Date(t).toISOString();
          }
          let rows;
          if(before && beforeId) rows=db.prepare('SELECT session_id,created_at,topic,scenario_id,access,bluff_score,verdict,confidence,rubric_version FROM reports WHERE (created_at < ? OR (created_at = ? AND session_id < ?)) ORDER BY created_at DESC, session_id DESC LIMIT ?').all(before,before,beforeId,limit);
          else if(before) rows=db.prepare('SELECT session_id,created_at,topic,scenario_id,access,bluff_score,verdict,confidence,rubric_version FROM reports WHERE created_at < ? ORDER BY created_at DESC, session_id DESC LIMIT ?').all(before,limit);
          else rows=db.prepare('SELECT session_id,created_at,topic,scenario_id,access,bluff_score,verdict,confidence,rubric_version FROM reports ORDER BY created_at DESC, session_id DESC LIMIT ?').all(limit);
          return sendJson(res,200,rows);
        }
        if(rest.length===2&&method==='GET'){
          const rep=db.prepare('SELECT report_json FROM reports WHERE session_id=?').get(rest[1]);
          if(!rep) throw notFound('Report not found');
          return sendJson(res,200,JSON.parse(rep.report_json));
        }
        if(rest.length===2&&method==='DELETE'){
          const info=db.prepare('DELETE FROM reports WHERE session_id=?').run(rest[1]);
          // node:sqlite returns changes
          if(info?.changes===0) throw notFound('Report not found');
          res.writeHead(204); res.end(); return true;
        }
      }
      await drainRaw(req).catch(()=>{}); throw notFound();
    }
    return false;
  }
  return {handle, close, sweepNow, queue, limiter, expensiveLimiter, pollLimiter, greetingPool, factcheckLimiter, factcheckTracker, authFailureLimiter};
}
export { validateScenarioObject };
