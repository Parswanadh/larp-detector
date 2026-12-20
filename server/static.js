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
