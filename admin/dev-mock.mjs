// Zero-dependency in-memory mock of contracts/api.md, plus static serving of admin/ at /admin/.
// Usage: node admin/dev-mock.mjs   (PORT=8790, ADMIN_TOKEN=devtoken by default; state is lost on restart)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, timingSafeEqual } from 'node:crypto';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '127.0.0.1';
const TOKEN = process.env.ADMIN_TOKEN || 'devtoken';
const defaults = JSON.parse(await readFile(join(here, '..', 'contracts', 'default-rules.json'), 'utf8'));

/* ---------- in-memory "DB" ---------- */
const now = () => new Date().toISOString();
const clone = (x) => JSON.parse(JSON.stringify(x));
const FIELDS = ['name', 'description', 'category', 'signal', 'weight', 'enabled', 'prompt'];
const DEFAULTS = new Map(defaults.rules.map((r) => [r.id, r]));

let rules = defaults.rules.map((r) => ({ ...clone(r), created_at: now(), updated_at: now() }));
const versions = [];
function bump(change) {
  versions.push({ version: versions.length + 1, created_at: now(), change, rules: clone(rules) });
}
bump('seed');

/* ---------- helpers ---------- */
const slugify = (name) => String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '');

function validate(body, { partial }) {
  const details = [];
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return [{ field: '', message: 'body must be a JSON object' }];
  }
  for (const k of Object.keys(body)) if (!FIELDS.includes(k)) details.push({ field: k, message: 'unknown field' });
  if (partial && Object.keys(body).length === 0) details.push({ field: '', message: 'body must not be empty' });
  const has = (k) => Object.hasOwn(body, k);
  const need = ['name', 'category', 'signal', 'weight', 'prompt'];
  if (!partial) for (const k of need) if (!has(k)) details.push({ field: k, message: 'is required' });
  if (has('name')) {
    const n = typeof body.name === 'string' ? body.name.trim().length : -1;
    if (n < 2 || n > 60) details.push({ field: 'name', message: 'must be 2-60 characters' });
  }
  if (has('description') && (typeof body.description !== 'string' || body.description.length > 240)) {
    details.push({ field: 'description', message: 'must be a string of at most 240 characters' });
  }
  if (has('prompt') && (typeof body.prompt !== 'string' || body.prompt.length < 10 || body.prompt.length > 1000)) {
    details.push({ field: 'prompt', message: 'must be 10-1000 characters' });
  }
  if (has('category') && !['content', 'delivery', 'video'].includes(body.category)) {
    details.push({ field: 'category', message: 'must be one of content, delivery, video' });
  }
  if (has('signal') && !['transcript', 'audio', 'video'].includes(body.signal)) {
    details.push({ field: 'signal', message: 'must be one of transcript, audio, video' });
  }
  if (has('weight') && !(Number.isInteger(body.weight) && body.weight >= 1 && body.weight <= 100)) {
    details.push({ field: 'weight', message: 'must be 1-100' });
  }
  if (has('enabled') && typeof body.enabled !== 'boolean') {
    details.push({ field: 'enabled', message: 'must be a boolean' });
  }
  return details;
}

const digest = (s) => createHash('sha256').update(String(s)).digest();
const tokenOk = (header) => {
  const m = /^Bearer (.*)$/.exec(header || '');
  return !!m && timingSafeEqual(digest(m[1]), digest(TOKEN));
};

const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};
function send(res, status, body, extra = {}) {
  if (body === undefined) { res.writeHead(status, { ...SEC_HEADERS, ...extra }); res.end(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...SEC_HEADERS, ...extra });
  res.end(JSON.stringify(body));
}
const fail = (res, status, error, message, details) =>
  send(res, status, details ? { error, message, details } : { error, message });

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw Object.assign(new Error('body too large'), { code: 'too_large' });
    chunks.push(c);
  }
  if (size === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const byId = (id) => rules.find((r) => r.id === id);

/* ---------- API ---------- */
async function handleApi(req, res, path) {
  const method = req.method;
  if (method === 'GET' && path === '/api/health') {
    return send(res, 200, { ok: true, rubric_version: versions.length });
  }
  if (!tokenOk(req.headers.authorization)) return send(res, 401, { error: 'unauthorized' });

  let body;
  if (method === 'POST' || method === 'PUT') {
    try { body = await readJson(req); } catch (e) {
      return fail(res, 400, 'validation_failed',
        e.code === 'too_large' ? 'request body too large' : 'body is not valid JSON',
        [{ field: '', message: e.code === 'too_large' ? 'too large' : 'invalid JSON' }]);
    }
  }

  if (path === '/api/rules' && method === 'GET') {
    return send(res, 200, { version: versions.length, rules });
  }
  if (path === '/api/rules' && method === 'POST') {
    if (body === undefined) body = null;
    const details = validate(body, { partial: false });
    if (details.length) return fail(res, 400, 'validation_failed', 'validation failed', details);
    const id = slugify(body.name);
    if (!id) {
      return fail(res, 400, 'validation_failed', 'validation failed',
        [{ field: 'name', message: 'must contain letters or numbers' }]);
    }
    if (byId(id)) return fail(res, 409, 'conflict', `a rule with id "${id}" already exists`);
    const t = now();
    const rule = {
      id, name: body.name.trim(), description: body.description ?? '', category: body.category,
      signal: body.signal, weight: body.weight, enabled: body.enabled ?? true, builtin: false,
      prompt: body.prompt, created_at: t, updated_at: t,
    };
    rules.push(rule);
    bump(`add rule ${id}`);
    return send(res, 201, rule);
  }

  let m = /^\/api\/rules\/([^/]+)$/.exec(path);
  if (m) {
    const id = decodeURIComponent(m[1]);
    const rule = byId(id);
    if (method === 'PUT') {
      if (!rule) return fail(res, 404, 'not_found', `rule "${id}" not found`);
      if (body === undefined) body = {};
      const details = validate(body, { partial: true });
      if (details.length) return fail(res, 400, 'validation_failed', 'validation failed', details);
      const next = { ...body };
      if ('name' in next) next.name = next.name.trim();
      const changed = Object.keys(next).filter((k) => next[k] !== rule[k]);
      if (changed.length === 0) return send(res, 200, rule); // no-op: no new version
      Object.assign(rule, next, { updated_at: now() });
      bump(`update rule ${id}: ${changed.join(', ')}`);
      return send(res, 200, rule);
    }
    if (method === 'DELETE') {
      if (!rule) return fail(res, 404, 'not_found', `rule "${id}" not found`);
      if (rule.builtin) {
        return fail(res, 409, 'builtin_cannot_be_deleted', 'built-in rules cannot be deleted; disable them instead');
      }
      rules = rules.filter((r) => r !== rule);
      bump(`delete rule ${id}`);
      return send(res, 204);
    }
  }

  m = /^\/api\/rules\/([^/]+)\/reset$/.exec(path);
  if (m && method === 'POST') {
    const id = decodeURIComponent(m[1]);
    const rule = byId(id);
    if (!rule) return fail(res, 404, 'not_found', `rule "${id}" not found`);
    if (!rule.builtin) return fail(res, 409, 'not_builtin', 'only built-in rules can be reset');
    const def = DEFAULTS.get(id);
    for (const k of FIELDS) rule[k] = def[k];
    rule.updated_at = now();
    bump(`reset rule ${id}`);
    return send(res, 200, rule);
  }

  if (path === '/api/rubric/active' && method === 'GET') {
    const enabled = rules.filter((r) => r.enabled);
    const total = enabled.reduce((s, r) => s + r.weight, 0);
    return send(res, 200, {
      version: versions.length,
      total_weight: total,
      rules: enabled.map((r) => ({ ...r, weight_share: Math.round((r.weight / total) * 1000) / 10 })),
    });
  }
  if (path === '/api/rubric/versions' && method === 'GET') {
    return send(res, 200, [...versions].reverse().map(({ version, created_at, change }) => ({ version, created_at, change })));
  }
  m = /^\/api\/rubric\/versions\/([^/]+)$/.exec(path);
  if (m && method === 'GET') {
    const v = /^\d+$/.test(m[1]) ? Number(m[1]) : NaN;
    const snap = versions[v - 1];
    if (!snap) return fail(res, 404, 'not_found', `version "${m[1]}" not found`);
    return send(res, 200, snap);
  }
  return fail(res, 404, 'not_found', 'no such route');
}

/* ---------- static: admin/ at /admin/ ---------- */
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; "
  + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function serveStatic(res, path) {
  let rel = path.slice('/admin/'.length) || 'index.html';
  if (rel.endsWith('/')) rel += 'index.html';
  let decoded;
  try { decoded = decodeURIComponent(rel); } catch { return fail(res, 400, 'validation_failed', 'bad path'); }
  const file = resolve(here, normalize(decoded));
  const type = TYPES[extname(file)];
  if (!file.startsWith(here + sep) || !type) return fail(res, 404, 'not_found', 'not found');
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': type, 'Content-Security-Policy': CSP, ...SEC_HEADERS });
    res.end(data);
  } catch {
    fail(res, 404, 'not_found', 'not found');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/' || pathname === '/admin') {
      return send(res, 302, undefined, { Location: '/admin/' });
    }
    if (pathname.startsWith('/admin/')) return await serveStatic(res, pathname);
    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname.replace(/\/+$/, '') || '/');
    return fail(res, 404, 'not_found', 'not found');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) fail(res, 500, 'internal', 'internal error');
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  console.log(`dev-mock listening on http://${HOST}:${PORT}/admin/  (token from ADMIN_TOKEN, default "devtoken"; in-memory state)`);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
