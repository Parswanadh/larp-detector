// Rules API + static admin server. Zero dependencies (node:http, node:sqlite).
import http from 'node:http';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertValidAdminToken } from './auth.js';
import { DEFAULT_DB_PATH, openDatabase } from './db.js';
import { createApiHandler } from './rules/routes.js';
import { notFound, sendError, sendJson } from './rules/http.js';
import { DEFAULT_ADMIN_DIR, serveAdmin } from './static.js';

const HOST = '127.0.0.1';

/**
 * Build and start the server.
 * @param {{adminToken: string, dbPath?: string, port?: number, adminDir?: string}} opts
 * @returns {Promise<{server: http.Server, db: import('node:sqlite').DatabaseSync, port: number, url: string, close: () => Promise<void>}>}
 */
export async function createServer({ adminToken, dbPath = DEFAULT_DB_PATH, port = 8787, adminDir = DEFAULT_ADMIN_DIR } = {}) {
  assertValidAdminToken(adminToken);
  const db = openDatabase(dbPath);
  const api = createApiHandler({ db, adminToken });

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      let pathname;
      try {
        pathname = new URL(req.url, 'http://localhost').pathname;
      } catch {
        throw notFound();
      }
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'no-store');
        return await api.handle(req, res, pathname);
      }
      if (serveAdmin(req, res, pathname, adminDir)) return;
      res.setHeader('Cache-Control', 'no-store');
      throw notFound();
    } catch (err) {
      if (!(err && err.code && err.status)) console.error('[server] unexpected error:', err);
      if (res.headersSent) return res.destroy();
      sendError(res, err);
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, resolve);
  });
  const actualPort = server.address().port;

  return {
    server,
    db,
    port: actualPort,
    url: `http://${HOST}:${actualPort}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => {
          try {
            db.close();
          } catch {
            /* already closed */
          }
          resolve();
        });
      }),
  };
}

const isMain = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  try {
    const port = Number(process.env.PORT ?? 8787);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error(`Invalid PORT '${process.env.PORT}'`);
    }
    const app = await createServer({
      adminToken: process.env.ADMIN_TOKEN,
      dbPath: process.env.DB_PATH || DEFAULT_DB_PATH,
      port,
    });
    console.log(`larp-detector rules API listening on ${app.url} (admin UI: ${app.url}/admin/)`);
    const shutdown = () => app.close().then(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  }
}
