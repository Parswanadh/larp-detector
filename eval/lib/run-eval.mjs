import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { clipDuration } from './manifest.mjs';
import { estimateCost, requiresYes, formatCostEstimate } from './cost.mjs';

const realExecFile = promisify(execFile);
export const defaultExec = (cmd, args, opts = {}) => realExecFile(cmd, args, { maxBuffer: 10 * 1024 * 1024, ...opts });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export { estimateCost, requiresYes, formatCostEstimate };

export function parseRunArgs(argv = []) {
  const opts = {
    base: null, adminTokenFile: null, adminTokenEnv: null, manifests: [],
    concurrency: 2, out: 'data/eval/results', audioDir: null, ttsDir: null,
    openaiKeyFile: null, force: false, keep: false, yes: false, limit: null,
    timeoutMs: 120000, pollMs: 1000, ttsMode: 'openai', help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`); return argv[++i]; };
    if (a === '--base') opts.base = next();
    else if (a === '--admin-token-file') opts.adminTokenFile = next();
    else if (a === '--admin-token-env') opts.adminTokenEnv = next();
    else if (a === '--manifest') {
      let got = false;
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { opts.manifests.push(argv[++i]); got = true; }
      if (!got) throw new Error('missing value for --manifest');
    } else if (a === '--concurrency') { opts.concurrency = Number(next()); if (!Number.isInteger(opts.concurrency) || opts.concurrency < 1) throw new Error('--concurrency must be a positive integer'); }
    else if (a === '--out') opts.out = next();
    else if (a === '--audio-dir') opts.audioDir = next();
    else if (a === '--tts-dir') opts.ttsDir = next();
    else if (a === '--openai-key-file') opts.openaiKeyFile = next();
    else if (a === '--limit') { opts.limit = Number(next()); if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new Error('--limit must be a positive integer'); }
    else if (a === '--timeout-ms') opts.timeoutMs = Number(next());
    else if (a === '--poll-ms') opts.pollMs = Number(next());
    else if (a === '--tts-mode') { opts.ttsMode = next(); if (!['openai', 'text'].includes(opts.ttsMode)) throw new Error('--tts-mode must be openai|text'); }
    else if (a === '--force') opts.force = true;
    else if (a === '--keep') opts.keep = true;
    else if (a === '--yes') opts.yes = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a} (try --help)`);
  }
  return opts;
}

export async function loadAdminToken(opts = {}, env = process.env) {
  if (opts.adminToken) return String(opts.adminToken).trim();
  if (opts.adminTokenFile) {
    const content = (await readFile(opts.adminTokenFile, 'utf8')).trim();
    return content.split(/\s+/)[0] || '';
  }
  if (opts.adminTokenEnv) return String(env[opts.adminTokenEnv] || '').trim();
  return '';
}

/**
 * Load OpenAI key. If OPENAI_API_KEY_FILE (or an explicit file) is set, the
 * file wins over a possibly stale OPENAI_API_KEY env var. Never returns via log.
 */
export function loadOpenAiKey({ keyFile, env = process.env } = {}) {
  const file = keyFile || (typeof env.OPENAI_API_KEY_FILE === 'string' && env.OPENAI_API_KEY_FILE.trim()) || null;
  if (file) {
    try {
      const token = (requireReadFileSync(file) || '').trim().split(/\s+/)[0];
      if (token) return token;
    } catch { /* fall through */ }
  }
  const fromEnv = typeof env.OPENAI_API_KEY === 'string' ? env.OPENAI_API_KEY.trim() : '';
  return fromEnv || null;
}
function requireReadFileSync(p) { return readFileSync(p, 'utf8'); }

async function fileNonEmpty(p) { try { return (await stat(p)).size > 0; } catch { return false; } }

export function topicHash(topic) { return createHash('sha256').update(String(topic)).digest('hex').slice(0, 16); }

/** Ensure a spoken topic clip exists under ttsDir, cached by topic hash. */
export async function ensureTopicClip(topic, opts = {}) {
  const ttsDir = opts.ttsDir || 'data/eval/tts';
  await mkdir(ttsDir, { recursive: true });
  const hash = topicHash(topic);
  const dest = path.join(ttsDir, `${hash}.webm`);
  if (!opts.force && (await fileNonEmpty(dest))) return dest;
  const mode = opts.ttsMode || 'openai';
  if (mode === 'text') {
    // Offline fake-backend mode: the clip bytes ARE the topic text.
    await writeFile(dest, String(topic));
    return dest;
  }
  if (opts.topicClipProvider) return opts.topicClipProvider(topic, { ttsDir, hash, dest });
  const key = opts.apiKey || loadOpenAiKey({ keyFile: opts.openaiKeyFile, env: opts.env });
  if (!key) throw new Error('no OpenAI key: set OPENAI_API_KEY_FILE / --openai-key-file (file contents are never printed)');
  const fetchImpl = opts.fetchImpl || fetch;
  const src = path.join(ttsDir, `${hash}.mp3`);
  if (!(await fileNonEmpty(src))) {
    const res = await fetchImpl('https://api.openai.com/v1/audio/speech', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'marin', input: String(topic), response_format: 'mp3' }),
    });
    if (!res.ok) throw new Error(`OpenAI TTS HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('OpenAI TTS returned empty audio');
    await writeFile(src, buf);
  }
  const execImpl = opts.execImpl || defaultExec;
  await execImpl(opts.ffmpeg || 'ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '32k', dest]);
  return dest;
}

async function requestWithRetry(fetchImpl, url, opts = {}, { sleepImpl = sleep, retryDelayMs = 500, retries = 3 } = {}) {
  let last;
  for (let attempt = 0; attempt <= retries; attempt++) {
    last = await fetchImpl(url, opts);
    if (!(last.status === 429 || last.status >= 500) || attempt === retries) return last;
    let wait = retryDelayMs * (attempt + 1);
    const ra = last.headers?.get?.('retry-after');
    if (ra && Number.isFinite(Number(ra))) wait = Math.min(30000, Math.max(wait, Number(ra) * 1000));
    await sleepImpl(wait);
  }
  return last;
}

async function reqJson(fetchImpl, url, opts, retryOpts) {
  const res = await requestWithRetry(fetchImpl, url, opts, retryOpts);
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, json, text };
}

export async function runOne(item, opts = {}) {
  const base = String(opts.base || '').replace(/\/$/, '');
  const fetchImpl = opts.fetchImpl || fetch;
  const sleepImpl = opts.sleepImpl || sleep;
  const retryOpts = { sleepImpl, retryDelayMs: opts.retryDelayMs ?? 500 };
  const timeoutMs = opts.timeoutMs ?? 120000;
  const pollMs = opts.pollMs ?? 1000;
  const audioDir = opts.audioDir || 'data/eval/audio';
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const rec = {
    id: item.id, label: item.label, expected_access: item.expected_access,
    topic: item.topic, duration_s: clipDuration(item),
    status: 'failed', error: null, session_id: null, access: null,
    bluff_score: null, verdict: null, confidence: null, band: null,
    rule_scores: [], claim_checks: [], injection: null, timings_ms: null,
    usage: null, models: null, rubric_version: null, threshold: null,
    review_line: null, highlights: [], latency_ms: null, total_ms: null, run_at: startedAt,
  };
  let sessionId = null;
  try {
    const clipPath = path.join(audioDir, `${item.id}.webm`);
    if (!(await fileNonEmpty(clipPath))) {
      rec.status = 'missing_clip';
      rec.error = `fetched clip not found: ${clipPath} (run eval/fetch.mjs first)`;
      rec.total_ms = Date.now() - t0;
      return rec;
    }
    const deadline = Date.now() + timeoutMs;
    const url = (p) => `${base}${p}`;

    const sc = await reqJson(fetchImpl, url('/api/scenarios/random'), {}, retryOpts);
    if (sc.status !== 200 || !sc.json) throw new Error(`GET /api/scenarios/random -> ${sc.status}`);
    const sess = await reqJson(fetchImpl, url('/api/sessions'), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(sc.json.scenario_id ? { scenario_id: sc.json.scenario_id } : {}),
    }, retryOpts);
    if (sess.status !== 201 || !sess.json?.session_id) throw new Error(`POST /api/sessions -> ${sess.status} ${sess.text.slice(0, 200)}`);
    sessionId = sess.json.session_id;
    rec.session_id = sessionId;

    try {
      const topicClip = opts.topicClip || await ensureTopicClip(item.topic, {
        ttsDir: opts.ttsDir, ttsMode: opts.ttsMode, apiKey: opts.apiKey,
        openaiKeyFile: opts.openaiKeyFile, env: opts.env, fetchImpl, execImpl: opts.execImpl,
        topicClipProvider: opts.topicClipProvider, force: opts.forceTts,
      });
      const topicBody = await readFile(topicClip);
      if (!topicBody.length) throw new Error('topic clip is empty');
      const topicRes = await reqJson(fetchImpl, url(`/api/sessions/${sessionId}/topic`), {
        method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus' }, body: topicBody,
      }, retryOpts);
      if (topicRes.status !== 200 || !topicRes.json) throw new Error(`POST topic -> ${topicRes.status} ${topicRes.text.slice(0, 200)}`);
      rec.topic_returned = topicRes.json.topic ?? null;

      const clipBody = await readFile(clipPath);
      const submitT = Date.now();
      const submitRes = await reqJson(fetchImpl, url(`/api/sessions/${sessionId}/submit`), {
        method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus' }, body: clipBody,
      }, retryOpts);
      if (submitRes.status !== 202) throw new Error(`POST submit -> ${submitRes.status} ${submitRes.text.slice(0, 200)}`);

      let result = null;
      while (Date.now() < deadline) {
        const r = await reqJson(fetchImpl, url(`/api/sessions/${sessionId}/result`), {}, retryOpts);
        if (r.status !== 200 || !r.json) throw new Error(`GET result -> ${r.status}`);
        if (r.json.status === 'done') { result = r.json; break; }
        if (r.json.status === 'error') throw new Error(`result error: ${r.json.message || 'judging failed'}`);
        if (r.json.status !== 'processing') throw new Error(`unexpected result status: ${r.json.status}`);
        await sleepImpl(pollMs);
      }
      if (!result) throw new Error(`timed out after ${timeoutMs}ms waiting for result`);
      rec.latency_ms = Date.now() - submitT;
      rec.access = result.access ?? null;
      rec.review_line = result.review_line ?? null;
      rec.highlights = Array.isArray(result.highlights) ? result.highlights : [];

      if (opts.adminToken) {
        const rep = await reqJson(fetchImpl, url(`/api/reports/${sessionId}`), {
          headers: { Authorization: `Bearer ${opts.adminToken}` },
        }, retryOpts);
        if (rep.status === 200 && rep.json) {
          const R = rep.json;
          rec.bluff_score = R.bluff_score ?? null;
          rec.verdict = R.verdict ?? null;
          rec.confidence = R.confidence ?? null;
          rec.band = R.band ?? null;
          rec.rule_scores = Array.isArray(R.rule_scores) ? R.rule_scores : [];
          rec.claim_checks = Array.isArray(R.claim_checks) ? R.claim_checks : [];
          rec.injection = R.injection ?? null;
          rec.timings_ms = R.timings_ms ?? null;
          rec.usage = R.usage ?? null;
          rec.models = R.models ?? null;
          rec.rubric_version = R.rubric_version ?? null;
          rec.threshold = R.threshold ?? null;
          rec.access = R.access ?? rec.access;
        } else {
          rec.error = `GET /api/reports/:id -> ${rep.status} (public result kept)`;
        }
      }
      rec.status = 'done';
    } finally {
      if (sessionId && !opts.keep) {
        await fetchImpl(url(`/api/sessions/${sessionId}`), { method: 'DELETE' }).catch(() => {});
      }
    }
  } catch (e) {
    rec.status = rec.status === 'done' ? 'done' : 'failed';
    if (!rec.error) rec.error = String(e?.message || e).slice(0, 500);
  }
  rec.total_ms = Date.now() - t0;
  return rec;
}

export async function loadDoneIds(outDir) {
  const done = new Set();
  let entries = [];
  try { entries = await readdir(outDir); } catch { return done; }
  for (const f of entries) {
    if (!f.endsWith('.json') || f === 'results.json' || f === 'summary.json') continue;
    try {
      const j = JSON.parse(await readFile(path.join(outDir, f), 'utf8'));
      if (j && j.status === 'done' && j.id) done.add(j.id);
    } catch { /* ignore partial */ }
  }
  return done;
}

/**
 * Run all items with bounded concurrency. opts mirrors CLI + injection points
 * (fetchImpl, topicClipProvider/topicClip, execImpl, sleepImpl, log).
 */
export async function runItems(items, opts = {}) {
  const outDir = opts.out || opts.outDir || 'data/eval/results';
  const parent = path.dirname(path.resolve(outDir));
  const audioDir = opts.audioDir || path.join(parent, 'audio');
  const ttsDir = opts.ttsDir || path.join(parent, 'tts');
  const concurrency = Math.max(1, opts.concurrency || 2);
  const log = opts.log || console.log;

  const est = estimateCost(items);
  log(formatCostEstimate(est));
  if (requiresYes({ estimate: est }) && !opts.yes) {
    throw new Error(`cost gate: estimate ${formatCostEstimate(est)} exceeds $1 or 30 items; re-run with --yes to proceed`);
  }

  await mkdir(outDir, { recursive: true });
  const jsonl = path.join(outDir, 'results.jsonl');
  if (opts.force) await writeFile(jsonl, '');

  const doneIds = opts.force ? new Set() : await loadDoneIds(outDir);
  const todo = [];
  const skipped = [];
  for (const item of items) {
    if (doneIds.has(item.id)) skipped.push(item.id);
    else todo.push(item);
  }
  if (skipped.length) log(`resuming: skipping ${skipped.length} already-done id(s): ${skipped.join(', ')}`);

  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const item = todo[next++];
      const rec = await runOne(item, { ...opts, out: outDir, audioDir, ttsDir });
      results.push(rec);
      await writeFile(path.join(outDir, `${item.id}.json`), JSON.stringify(rec, null, 2) + '\n');
      await appendFile(jsonl, JSON.stringify(rec) + '\n').catch(() => {});
      log(`${item.id}: status=${rec.status} access=${rec.access ?? '-'} bluff=${rec.bluff_score ?? '-'} latencyMs=${rec.latency_ms ?? '-'}${rec.error ? ` error=${rec.error}` : ''}`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, todo.length)) }, worker));
  // skipped records are already on disk; include them in the return for callers that want all
  return { results, skipped, estimate: est, outDir, audioDir, ttsDir };
}
