// Rules API + game API + static admin/play server. Zero deps.
import http from 'node:http';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertValidAdminToken, isStrictSecurity } from './auth.js';
import { DEFAULT_DB_PATH, openDatabase } from './db.js';
import { createApiHandler } from './rules/routes.js';
import { notFound, sendError, sendJson } from './rules/http.js';
import { DEFAULT_ADMIN_DIR, DEFAULT_PLAY_DIR, serveAdmin, serveFrontend, servePlay } from './static.js';
import { initGameDb } from './game/db.js';
import { createGameHandler } from './game/routes.js';
import { createHofHandler } from './hof/routes.js';

const HOST = '127.0.0.1';

// CR-10: per-route request budgets. The old single 30s server.requestTimeout
// cut synchronous /topic (ffmpeg+transcribe+model in-request, cold >30s)
// while the handler kept committing. Now: upload/topic routes get an
// upload budget, streaming speak gets a stream budget (reset on every
// response write, so a progressing stream is never cut), everything else
// keeps the tight default. headersTimeout (slowloris) stays at 15s and
// keepAliveTimeout stays low regardless.
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;
export const DEFAULT_STREAM_TIMEOUT_MS = 180_000;
export function routeTimeoutMs(pathname, opts = {}) {
  const p = String(pathname || '');
  if (/(?:^|\/)speak$/.test(p)) return opts.streamTimeoutMs ?? DEFAULT_STREAM_TIMEOUT_MS;
  if (/\/(?:topic|submit)$/.test(p)) return opts.uploadRequestTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  return opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
}

// SEC-12 (additive hardening): sentinel passed to the game handler when
// CORS_ORIGINS is unset in strict mode. Non-strict behaviour is unchanged
// (routes default '*', contract-pinned). routes.js should treat this value
// as "same-origin only" (omit ACAO for foreign Origins) — see status Request.
export const SAME_ORIGIN_ONLY_CORS = '__same_origin_only__';
export function resolveCorsOrigins(opts = {}) {
  const env = opts.env ?? process.env;
  const strict = typeof opts.strictSecurity === 'boolean' ? opts.strictSecurity : isStrictSecurity(env);
  if (opts.corsOrigins !== undefined) return { corsOrigins: opts.corsOrigins, strict, strictFallback: false };
  if (env.CORS_ORIGINS) return { corsOrigins: env.CORS_ORIGINS, strict, strictFallback: false };
  if (strict) {
    (opts.warn ?? console.warn)('[security] WARNING: CORS_ORIGINS is unset with STRICT_SECURITY=1/NODE_ENV=production — defaulting to same-origin-only instead of * (SEC-12). Set CORS_ORIGINS to your frontend origin(s).');
    return { corsOrigins: SAME_ORIGIN_ONLY_CORS, strict, strictFallback: true };
  }
  return { corsOrigins: undefined, strict, strictFallback: false };
}

/**
 * @param {{adminToken:string, dbPath?:string, port?:number, adminDir?:string, playDir?:string, ai?:object|null, mediaDir?:string, deps?:object, maxClipBytes?:number, jobConcurrency?:number, corsOrigins?:string, rateLimit?:object, sweepIntervalMs?:number, sessionTtlMs?:number, reportRetentionDays?:number, seedPath?:string}} opts
 */
export async function createServer(opts = {}) {
  const { adminToken, dbPath = DEFAULT_DB_PATH, port = 8787, adminDir = DEFAULT_ADMIN_DIR, playDir = DEFAULT_PLAY_DIR, ai = null, mediaDir, deps } = opts;
  // Built-SPA hosting: FRONTEND_DIR env (absolute path to a Vite dist/) or
  // opts.frontendDir; unset/empty ⇒ feature off, behaviour unchanged.
  const frontendDir = 'frontendDir' in opts ? (opts.frontendDir || null) : (process.env.FRONTEND_DIR || null);
  const frontendConnectSrcExtra = opts.frontendConnectSrcExtra ?? process.env.FRONTEND_CONNECT_SRC_EXTRA ?? '';
  assertValidAdminToken(adminToken);
  const cors = resolveCorsOrigins({ corsOrigins: opts.corsOrigins, strictSecurity: opts.strictSecurity });
  const db = openDatabase(dbPath);
  try { initGameDb(db, { seedPath: opts.seedPath }); } catch (e) { try{db.close();}catch{} throw e; }
  const api = createApiHandler({ db, adminToken });
  const game = createGameHandler({ db, adminToken, ai, deps, mediaDir, rulesService: api.service,
    maxClipBytes: opts.maxClipBytes, jobConcurrency: opts.jobConcurrency, corsOrigins: cors.corsOrigins,
    rateLimit: opts.rateLimit, expensiveRateLimit: opts.expensiveRateLimit, expensiveLimit: opts.expensiveLimit,
    resultRateLimit: opts.resultRateLimit, pollRateLimit: opts.pollRateLimit,
    stepTimeoutMs: opts.stepTimeoutMs, jobTimeoutMs: opts.jobTimeoutMs,
    jobQueueMax: opts.jobQueueMax, sweepIntervalMs: opts.sweepIntervalMs, sessionTtlMs: opts.sessionTtlMs,
    reportRetentionDays: opts.reportRetentionDays, models: opts.models,
    tts: opts.tts, ttsSynthesize: opts.ttsSynthesize, ttsApiKey: opts.ttsApiKey, warmIntervalMs: opts.warmIntervalMs,
    greetingPool: opts.greetingPool, greetingPoolSize: opts.greetingPoolSize,
    greetingPoolConcurrency: opts.greetingPoolConcurrency, greetingPoolTimeoutMs: opts.greetingPoolTimeoutMs,
    greetingPoolBackoffBaseMs: opts.greetingPoolBackoffBaseMs, greetingPoolBackoffMaxMs: opts.greetingPoolBackoffMaxMs,
    greetingPromptVersion: opts.greetingPromptVersion, hofEnabled: opts.hofEnabled, hofSecret: opts.hofSecret, hofSecretDir: opts.hofSecretDir, hofDataDir: opts.hofDataDir, hofImageModeration: opts.hofImageModeration, hof: opts.hof });
  const hof = createHofHandler({ db, adminToken, corsOrigins: cors.corsOrigins,
    enabled: opts.hofEnabled ?? opts.hof?.enabled,
    secret: opts.hofSecret ?? opts.hof?.secret, secretDir: opts.hofSecretDir ?? opts.hof?.secretDir,
    dataDir: opts.hofDataDir ?? opts.hof?.dataDir, photosDir: opts.hofPhotosDir ?? opts.hof?.photosDir,
    processPhoto: opts.hofProcessPhoto ?? opts.hof?.processPhoto ?? deps?.processPhoto,
    now: opts.hofNow ?? opts.hof?.now, authFailureLimiter: opts.hofAuthFailureLimiter,
    imageModeration: opts.hofImageModeration ?? opts.hof?.imageModeration });

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    let _routeTimer = null;
    try {
      let urlObj;
      try { urlObj = new URL(req.url, 'http://localhost'); } catch { throw notFound(); }
      const pathname = urlObj.pathname;
      { // CR-10 per-route budget (reset on each response write so streaming speak progresses)
        const _budget = routeTimeoutMs(pathname, opts);
        if (Number.isFinite(_budget) && _budget > 0) {
          const _arm = () => { if (_routeTimer) clearTimeout(_routeTimer); _routeTimer = setTimeout(() => { try { req.socket?.destroy(); } catch {} }, _budget); _routeTimer.unref?.(); };
          _arm();
          const _origWrite = res.write.bind(res);
          res.write = (...args) => { _arm(); return _origWrite(...args); };
        }
      }
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        res.setHeader('Cache-Control', 'no-store');
        const handled = await game.handle(req, res, pathname, urlObj);
        if (handled || res.writableEnded || res.headersSent) return;
        const hofHandled = await hof.handle(req, res, pathname, urlObj);
        if (hofHandled || res.writableEnded || res.headersSent) return;
        return await api.handle(req, res, pathname);
      }
      if (serveAdmin(req, res, pathname, adminDir)) return;
      if (servePlay(req, res, pathname, playDir)) return;
      if (frontendDir && serveFrontend(req, res, pathname, frontendDir, { connectSrcExtra: frontendConnectSrcExtra })) return;
      res.setHeader('Cache-Control', 'no-store');
      throw notFound();
    } catch (err) {
      if (!(err && err.code && err.status)) console.error('[server] unexpected error:', err);
      if (res.headersSent) return res.destroy();
      // preserve Retry-After / CORS already set via setHeader (sendError writeHead merges prior headers)
      sendError(res, err);
    } finally {
      if (_routeTimer) clearTimeout(_routeTimer);
    }
  });
  // CR-10: global requestTimeout is only the backstop (max route budget);
  // the per-route timer above enforces the tighter budgets. headersTimeout
  // (slowloris) and keepAliveTimeout stay low.
  const _backstop = Math.max(routeTimeoutMs('/api/sessions/x/speak', opts), routeTimeoutMs('/api/sessions/x/topic', opts), routeTimeoutMs('/api/health', opts));
  server.requestTimeout = _backstop;
  server.headersTimeout = Math.min(15_000, _backstop);
  // Behind cloudflared (idle origin connections are reused for up to ~90 s) a 5 s keep-alive
  // makes the proxy reuse a socket Node is just closing → intermittent 502 (seen in the live e2e run).
  server.keepAliveTimeout = Number(process.env.KEEPALIVE_TIMEOUT_MS) > 0 ? Number(process.env.KEEPALIVE_TIMEOUT_MS) : 75_000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, resolve);
  });
  const actualPort = server.address().port;
  let closed=false;
  return {
    server, db, port: actualPort, url: `http://${HOST}:${actualPort}`, game, hof, greetingPool: game.greetingPool,
    sweepNow: () => game.sweepNow(),
    close: async () => {
      if (closed) return; closed=true;
      try { await game.close(); } catch {}
      try { await hof.close(); } catch {}
      await new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => { try{db.close();}catch{} resolve(); });
      });
    },
  };
}

const isMain = (() => {
  try { return process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();

if (isMain) {
  // Never crash on a stray rejection; log name/code only (never messages/secrets).
  process.on('unhandledRejection', (err) => {
    try { console.error(`[server] unhandled rejection (${err?.name || 'Error'}${err?.code ? ':' + err.code : ''})`); } catch {}
  });
  try {
    const port = Number(process.env.PORT ?? 8787);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid PORT '${process.env.PORT}'`);
    let ai = null;
    try {
      const cfg = await import('./lib/config.js');
      const keyMod = cfg.loadApiKey ? cfg.loadApiKey({ cwd: process.cwd() }) : (process.env.OPENAI_API_KEY || null);
      if (keyMod) {
        const lib = await import('./lib/ai.js');
        if (lib.createAi) ai = lib.createAi({ apiKey: keyMod });
      }
    } catch { ai = null; }
    const app = await createServer({
      adminToken: process.env.ADMIN_TOKEN,
      dbPath: process.env.DB_PATH || DEFAULT_DB_PATH,
      port, ai,
      mediaDir: process.env.MEDIA_DIR || undefined,
      frontendDir: process.env.FRONTEND_DIR || undefined,
      frontendConnectSrcExtra: process.env.FRONTEND_CONNECT_SRC_EXTRA || undefined,
    });
    console.log(`larp-detector API listening on ${app.url} (admin: ${app.url}/admin/ play: ${app.url}/play/ frontend: ${process.env.FRONTEND_DIR ? '/' : 'off'})`);
    const shutdown = () => app.close().then(() => process.exit(0));
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } catch (err) {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  }
}
