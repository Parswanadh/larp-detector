// Static file server for the admin UI (admin/ directory, no auth, path-traversal safe).
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { REPO_ROOT } from './db.js';

export const DEFAULT_ADMIN_DIR = resolve(REPO_ROOT, 'admin');
export const DEFAULT_PLAY_DIR = resolve(REPO_ROOT, 'web', 'play');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/truetype',
  '.otf': 'font/opentype',
  '.wasm': 'application/wasm',
  '.avif': 'image/avif',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.hdr': 'image/vnd.radiance',
  '.ktx2': 'image/ktx2',
  '.webmanifest': 'application/manifest+json',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.bin': 'application/octet-stream',
  '.xml': 'application/xml; charset=utf-8',
};

function plain(res, status, text, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', ...headers });
  res.end(text);
}

/**
 * Serve `pathname` (already stripped of the query string, starting with /admin) from adminDir.
 * Returns true if the request was handled.
 */
export function serveAdmin(req, res, pathname, adminDir = DEFAULT_ADMIN_DIR) {
  return serveStaticPrefix(req, res, pathname, '/admin', adminDir);
}
export function servePlay(req, res, pathname, playDir = DEFAULT_PLAY_DIR) {
  return serveStaticPrefix(req, res, pathname, '/play', playDir);
}
function serveStaticPrefix(req, res, pathname, prefix, dir) {
  if (pathname === prefix) {
    res.writeHead(301, { Location: prefix + '/' });
    res.end();
    return true;
  }
  if (!pathname.startsWith(prefix + '/')) return false;
  const adminDir = dir;

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    plain(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    return true;
  }

  let rel;
  try {
    rel = decodeURIComponent(pathname.slice(prefix.length + 1));
  } catch {
    plain(res, 400, 'Bad Request');
    return true;
  }
  if (rel.includes('\0') || rel.includes('\\')) {
    plain(res, 400, 'Bad Request');
    return true;
  }
  // Never serve dotfiles (.env, .git/...) even if one lands in a web root.
  if (rel.split('/').some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..')) {
    plain(res, 404, 'Not Found');
    return true;
  }

  let rootReal;
  try {
    rootReal = realpathSync(adminDir);
  } catch {
    plain(res, 404, 'Not Found'); // admin/ not built yet
    return true;
  }

  let target = resolve(rootReal, rel === '' ? 'index.html' : rel);
  try {
    if (statSync(target).isDirectory()) target = join(target, 'index.html');
    target = realpathSync(target); // resolves symlinks so they cannot escape the root
  } catch {
    plain(res, 404, 'Not Found');
    return true;
  }
  if (target !== rootReal && !target.startsWith(rootReal + sep)) {
    plain(res, 404, 'Not Found');
    return true;
  }

  let st;
  try {
    st = statSync(target);
  } catch {
    plain(res, 404, 'Not Found');
    return true;
  }
  if (!st.isFile()) {
    plain(res, 404, 'Not Found');
    return true;
  }

  const ext = extname(target).toLowerCase();
  // SV-09: sourcemaps disclose source — never serve .map unless explicitly enabled.
  if (ext === '.map' && process.env.SERVE_SOURCEMAPS !== '1') {
    plain(res, 404, 'Not Found');
    return true;
  }
  const hdrs = {
    'Content-Type': TYPES[ext] ?? 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
  };
  if (ext === '.html') {
    // Admin/play UIs use external scripts only (verified) — lock them down.
    hdrs['Content-Security-Policy'] =
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'" +
      // /play plays server TTS via Blob URLs in <audio>: media-src must allow
      // blob: (falls back to default-src 'self' otherwise and browsers block it).
      // /admin stays without media-src/blob — it plays no audio.
      (prefix === '/play' ? "; media-src 'self' blob:" : "");
    if (prefix === '/play') {
      // Hands-free play needs getUserMedia on the play document only.
      hdrs['Permissions-Policy'] = 'camera=(self), microphone=(self)';
    }
  }
  res.writeHead(200, hdrs);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  const stream = createReadStream(target);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
  return true;
}

// ---------- Built SPA hosting (FRONTEND_DIR) ----------
//
// Serves an arbitrary Vite-style build (client/dist) at `/` from the same
// origin as /api, so one tunnel serves app + API with no CORS. Enabled only
// when a frontend dir is configured (env FRONTEND_DIR / opts.frontendDir);
// unset ⇒ serveFrontend is never called and behaviour is unchanged.
//
// CSP is tuned to the real @the-tavern/client build (inspected 2026-12-20):
// Google Fonts CSS + font files are the only external origins; Three.js/r3f
// renders from JS/canvas (no external models/HDRs in the shipped scene);
// audio is Web Audio + blob: playback; recording is getUserMedia. No
// 'unsafe-inline'/'unsafe-eval': the production build has no inline
// scripts/styles and React style props go through CSSOM, verified live
// (zero CSP violations in qa/frontend/host/real-verify.mjs). Extra
// connect origins (e.g. https://api.openai.com wss://api.openai.com for the
// realtime voice path, which is not wired into App.tsx today) can be added
// with FRONTEND_CONNECT_SRC_EXTRA without a code change.

// SV-09: only bare https://host[:port] / wss://host[:port] origins survive.
// This rejects '*', 'data:', 'blob:', http:/ws: (incl. wildcards), any '*'
// host wildcard, paths/queries, quotes/semicolons and other header/CSP
// injection — invalid entries are logged and ignored.
const CONNECT_ORIGIN_RE = /^(?:https|wss):\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?$/i;

/** Sanitize a space-separated connect-src extension; drop anything unsafe (logged). */
export function sanitizeConnectSrcExtra(extra) {
  if (!extra || typeof extra !== 'string') return '';
  const kept = [];
  for (const tok of extra.split(/\s+/).filter(Boolean)) {
    if (CONNECT_ORIGIN_RE.test(tok)) kept.push(tok);
    else console.warn(`[static] ignoring invalid FRONTEND_CONNECT_SRC_EXTRA entry: ${JSON.stringify(tok.slice(0, 80))}`);
  }
  return kept.join(' ');
}

export function frontendCsp(connectSrcExtra = '') {
  const extra = sanitizeConnectSrcExtra(connectSrcExtra);
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob:",
    "media-src 'self' blob: data:",
    `connect-src 'self'${extra ? ' ' + extra : ''}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
}

function etagFor(st, suffix = '') {
  return `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}${suffix}"`;
}

function ifNoneMatch(req, etag) {
  const header = req.headers && req.headers['if-none-match'];
  if (!header) return false;
  return header.split(',').some((part) => {
    const tok = part.trim().replace(/^W\//, '');
    return tok === '*' || tok === etag;
  });
}

function insideRoot(rootReal, target) {
  return target === rootReal || target.startsWith(rootReal + sep);
}

/**
 * Serve the built SPA from `frontendDir` for any GET/HEAD path that is not
 * /api, /admin or /play. Unknown extensionless paths fall back to index.html;
 * missing files with an extension 404. Returns true if handled.
 * opts: { connectSrcExtra?: string }
 */
export function serveFrontend(req, res, pathname, frontendDir, opts = {}) {
  if (!frontendDir) return false;
  if (
    pathname === '/api' || pathname.startsWith('/api/') ||
    pathname === '/admin' || pathname.startsWith('/admin/') ||
    pathname === '/play' || pathname.startsWith('/play/')
  ) return false;

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    plain(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    return true;
  }

  // The router's URL parser already collapsed ".." segments (e.g.
  // /../../etc/passwd arrives here as /etc/passwd). Inspect the RAW request
  // path so a traversal attempt can never masquerade as an SPA route.
  {
    const rawPath = String(req.url || '').split('?')[0].split('#')[0];
    for (const rawSeg of rawPath.split('/')) {
      if (!rawSeg) continue;
      let seg = rawSeg;
      try { seg = decodeURIComponent(rawSeg); } catch { plain(res, 400, 'Bad Request'); return true; }
      if (seg === '..' || seg.includes('\0') || seg.includes('\\')) {
        plain(res, 404, 'Not Found');
        return true;
      }
    }
  }

  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    plain(res, 400, 'Bad Request');
    return true;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) {
    plain(res, 400, 'Bad Request');
    return true;
  }
  // Never serve dotfiles (.env, .git/...) even if one lands in the web root.
  if (decoded.split('/').some((seg) => seg.startsWith('.') && seg !== '.' && seg !== '..')) {
    plain(res, 404, 'Not Found');
    return true;
  }

  let rootReal;
  try {
    rootReal = realpathSync(frontendDir);
  } catch {
    plain(res, 404, 'Not Found'); // FRONTEND_DIR set but build output missing
    return true;
  }

  const rel = decoded.startsWith('/') ? decoded.slice(1) : decoded;
  let target = resolve(rootReal, rel === '' ? 'index.html' : rel);
  if (!insideRoot(rootReal, target)) {
    plain(res, 404, 'Not Found');
    return true;
  }

  let st = null;
  try {
    st = statSync(target);
    if (st.isDirectory()) {
      target = join(target, 'index.html');
      if (!insideRoot(rootReal, target)) throw new Error('escape');
      st = statSync(target);
    }
  } catch {
    st = null;
  }

  let realTarget = null;
  if (st && st.isFile()) {
    try {
      realTarget = realpathSync(target); // resolves symlinks so they cannot escape the root
    } catch {
      realTarget = null;
    }
    if (!realTarget || !insideRoot(rootReal, realTarget)) {
      plain(res, 404, 'Not Found');
      return true;
    }
  } else {
    // Missing file: a real missing asset (has an extension) is a 404;
    // an unknown extensionless route is a client-side SPA route.
    if (extname(decoded)) {
      plain(res, 404, 'Not Found');
      return true;
    }
    try {
      realTarget = realpathSync(join(rootReal, 'index.html'));
      if (!insideRoot(rootReal, realTarget)) throw new Error('escape');
      st = statSync(realTarget);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      plain(res, 404, 'Not Found');
      return true;
    }
  }

  return sendFrontendFile(req, res, rootReal, realTarget, st, opts);
}

function sendFrontendFile(req, res, rootReal, target, st, opts) {
  const ext = extname(target).toLowerCase();
  // SV-09: sourcemaps disclose source — never serve .map unless explicitly enabled.
  if (ext === '.map' && opts?.serveSourcemaps !== true && process.env.SERVE_SOURCEMAPS !== '1') {
    plain(res, 404, 'Not Found');
    return true;
  }
  const relToRoot = target.slice(rootReal.length + 1).split(sep).join('/');
  const isIndex = ext === '.html' && target.endsWith('index.html');
  const isHashedAsset = relToRoot.startsWith('assets/');
  const cacheControl = isIndex
    ? 'no-cache, no-transform' // no-transform: stops Cloudflare auto-injecting its analytics beacon (blocked by our CSP)
    : isHashedAsset
      ? 'public, max-age=31536000, immutable'
      : 'public, max-age=3600';

  // Precompressed variants (<file>.br / <file>.gz) when present and accepted.
  let file = target;
  let fileStat = st;
  let encoding = null;
  const accept = String((req.headers && req.headers['accept-encoding']) || '');
  const candidates = [];
  if (/(^|[\s,])br([\s,;]|$)/.test(accept)) candidates.push(['.br', 'br']);
  if (/(^|[\s,])gzip([\s,;]|$)/.test(accept)) candidates.push(['.gz', 'gzip']);
  for (const [suffix, enc] of candidates) {
    try {
      const variant = realpathSync(target + suffix);
      if (!insideRoot(rootReal, variant)) continue;
      const vst = statSync(variant);
      if (!vst.isFile()) continue;
      file = variant;
      fileStat = vst;
      encoding = enc;
      break;
    } catch { /* try next / fall through to identity */ }
  }

  const etag = etagFor(st, encoding ? `-${encoding}` : '');
  const hdrs = {
    'Content-Type': TYPES[ext] ?? 'application/octet-stream',
    'Content-Length': fileStat.size,
    'Cache-Control': cacheControl,
    ETag: etag,
    'Last-Modified': st.mtime.toUTCString(),
    Vary: 'Accept-Encoding',
  };
  if (encoding) hdrs['Content-Encoding'] = encoding;
  if (ext === '.html') {
    hdrs['Content-Security-Policy'] = frontendCsp(opts.connectSrcExtra || '');
    hdrs['Permissions-Policy'] = 'camera=(self), microphone=(self), geolocation=()';
    hdrs['X-Content-Type-Options'] = 'nosniff';
    hdrs['Referrer-Policy'] = 'no-referrer';
  }

  if (ifNoneMatch(req, etag)) {
    const notModified = { ETag: etag, 'Cache-Control': cacheControl, Vary: 'Accept-Encoding' };
    if (ext === '.html') {
      notModified['Content-Security-Policy'] = hdrs['Content-Security-Policy'];
      notModified['Permissions-Policy'] = hdrs['Permissions-Policy'];
      notModified['X-Content-Type-Options'] = 'nosniff';
      notModified['Referrer-Policy'] = 'no-referrer';
    }
    res.writeHead(304, notModified);
    res.end();
    return true;
  }

  res.writeHead(200, hdrs);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  const stream = createReadStream(file);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
  return true;
}
