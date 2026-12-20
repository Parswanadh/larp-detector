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

  res.writeHead(200, {
    'Content-Type': TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  const stream = createReadStream(target);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
  return true;
}
