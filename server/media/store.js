// Raw-body clip storage: stream an IncomingMessage to a random 0600 file.
// See contracts/internal.md ("Media") and contracts/game-api.md (clip upload).
import { createWriteStream } from 'node:fs';
import { chmod, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const DEFAULT_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB, game-api.md default

export const DEFAULT_ALLOWED_TYPES = [
  'audio/webm',
  'video/webm',
  'audio/mp4',
  'video/mp4',
  'audio/ogg',
  'audio/wav',
  'audio/x-wav',
  'audio/mpeg',
];

const EXT_BY_TYPE = new Map([
  ['audio/webm', '.webm'],
  ['video/webm', '.webm'],
  ['audio/mp4', '.mp4'],
  ['video/mp4', '.mp4'],
  ['audio/ogg', '.ogg'],
  ['application/ogg', '.ogg'],
  ['audio/opus', '.ogg'],
  ['audio/wav', '.wav'],
  ['audio/x-wav', '.wav'],
  ['audio/wave', '.wav'],
  ['audio/x-pn-wav', '.wav'],
  ['audio/mpeg', '.mp3'],
  ['audio/mp3', '.mp3'],
  ['audio/x-mp3', '.mp3'],
  ['audio/m4a', '.m4a'],
  ['audio/x-m4a', '.m4a'],
]);

function extForType(baseType) {
  const known = EXT_BY_TYPE.get(baseType);
  if (known) return known;
  // Fallback: sanitised subtype, e.g. audio/x-custom -> .x-custom is ugly;
  // strip a leading "x-" . Anything non [a-z0-9] -> dropped.
  const subtype = baseType.split('/')[1] ?? '';
  const cleaned = subtype.replace(/^x-/, '').replace(/[^a-z0-9]+/g, '');
  return cleaned ? `.${cleaned}` : '';
}

/** Plain Error carrying .status and .code (contract: throws {status, code}). */
function httpError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function getHeader(req, name) {
  const headers = req?.headers;
  if (!headers) return undefined;
  if (typeof headers.get === 'function') {
    try { return headers.get(name) ?? undefined; } catch { return undefined; }
  }
  const v = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/** Strip parameters such as ";codecs=opus" and normalise case/space. */
export function baseContentType(raw) {
  if (raw == null) return '';
  return String(Array.isArray(raw) ? raw[0] : raw).split(';')[0].trim().toLowerCase();
}

/**
 * Abort the request stream. For a real HTTP socket we defer the destroy
 * briefly (unref'd) so the caller can still write the 413/415 response —
 * destroying an IncomingMessage kills the underlying socket. Mock /
 * in-memory streams (no socket) are destroyed immediately.
 */
function abortRequest(req) {
  try {
    if (req?.socket) {
      const timer = setTimeout(() => { try { req.destroy?.(); } catch { /* ignore */ } }, 100);
      timer.unref?.();
    } else if (typeof req?.destroy === 'function') {
      req.destroy();
    } else if (typeof req?.pause === 'function') {
      req.pause();
    }
  } catch { /* best effort */ }
}

async function removeQuietly(path) {
  try { await rm(path, { force: true }); } catch { /* ignore */ }
}

function waitForStreamClose(stream) {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise((resolve) => {
    stream.once('close', resolve);
    stream.once('error', resolve);
    // Safety: never hang cleanup on a stream that already finished oddly.
    const t = setTimeout(resolve, 1000);
    t.unref?.();
    stream.once('close', () => clearTimeout(t));
  });
}

/**
 * Stream a raw request body to a random-named file in `dir` (mode 0600).
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {{dir:string, maxBytes?:number, allowedTypes?:string[]}} options
 * @returns {Promise<{filePath:string, bytes:number, contentType:string, ext:string}>}
 * Throws plain Errors with .status/.code:
 *   413 payload_too_large       (Content-Length up front, or running counter;
 *                                partial file deleted, request aborted)
 *   415 unsupported_media_type  (base type not in allowedTypes)
 *   400 validation_failed       (empty / zero-byte body)
 */
export async function saveBody(req, options = {}) {
  const {
    dir,
    maxBytes = DEFAULT_MAX_BYTES,
    allowedTypes = DEFAULT_ALLOWED_TYPES,
  } = options ?? {};

  if (!dir) {
    throw httpError(400, 'validation_failed', 'saveBody requires a target directory');
  }
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_BYTES;
  const allowed = new Set([...allowedTypes].map(baseContentType).filter(Boolean));

  // --- Content-Type validation (base type, strip ;codecs=...) ---
  const contentType = baseContentType(getHeader(req, 'content-type'));
  if (!contentType || !allowed.has(contentType)) {
    abortRequest(req);
    throw httpError(415, 'unsupported_media_type', `unsupported content type: ${contentType || '(missing)'}`);
  }

  // --- Content-Length up front ---
  const rawLength = getHeader(req, 'content-length');
  const contentLength = rawLength != null && rawLength !== '' ? Number(rawLength) : NaN;
  if (Number.isFinite(contentLength)) {
    if (contentLength > limit) {
      abortRequest(req);
      throw httpError(413, 'payload_too_large', `clip exceeds ${limit} bytes`);
    }
    if (contentLength === 0) {
      abortRequest(req);
      throw httpError(400, 'validation_failed', 'empty clip body');
    }
  }

  await mkdir(dir, { recursive: true, mode: 0o700 });

  const ext = extForType(contentType);
  const filePath = join(dir, `${randomUUID()}${ext}`);
  const ws = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });

  let wsError = null;
  ws.on('error', (err) => { wsError = err; });

  let bytes = 0;
  let tooLarge = false;

  const cleanupPartial = async () => {
    try { ws.destroy(); } catch { /* ignore */ }
    await waitForStreamClose(ws);
    await removeQuietly(filePath);
  };

  try {
    for await (const chunk of req) {
      if (wsError) throw wsError;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > limit) {
        tooLarge = true;
        break; // handled below, outside the iterator, so we don't leak its error
      }
      if (!ws.write(buf)) {
        await new Promise((resolve, reject) => {
          ws.once('drain', resolve);
          ws.once('error', (err) => reject(err));
        });
      }
    }
  } catch (err) {
    await cleanupPartial();
    if (wsError && !tooLarge) {
      const e = httpError(500, 'internal_error', `failed to store clip: ${wsError.message}`);
      e.cause = wsError;
      throw e;
    }
    // Preserve an already-shaped error; otherwise wrap unexpected stream errors.
    if (err && typeof err.status === 'number' && typeof err.code === 'string') throw err;
    const e = httpError(500, 'internal_error', `failed to store clip: ${err?.message ?? err}`);
    e.cause = err;
    throw e;
  }

  if (tooLarge) {
    await cleanupPartial();
    abortRequest(req);
    throw httpError(413, 'payload_too_large', `clip exceeds ${limit} bytes`);
  }
  if (wsError) {
    await cleanupPartial();
    const e = httpError(500, 'internal_error', `failed to store clip: ${wsError.message}`);
    e.cause = wsError;
    throw e;
  }

  // Finish the write and surface late errors.
  await new Promise((resolve, reject) => {
    ws.once('error', (err) => reject(err));
    ws.once('finish', resolve);
    ws.end();
  }).catch(async (err) => {
    await cleanupPartial();
    const e = httpError(500, 'internal_error', `failed to store clip: ${err?.message ?? err}`);
    e.cause = err;
    throw e;
  });

  if (bytes === 0) {
    await removeQuietly(filePath);
    throw httpError(400, 'validation_failed', 'empty clip body');
  }

  // Enforce 0600 regardless of umask.
  try { await chmod(filePath, 0o600); } catch { /* best effort */ }

  return { filePath, bytes, contentType, ext };
}

/** Delete a file; never throws when it is missing (or on any fs error). */
export async function removeFile(path) {
  if (!path) return;
  try {
    await rm(path, { force: true });
  } catch { /* never throw: cleanup helper */ }
}

/**
 * Delete files in `dir` older than maxAgeMs. Ignores directories and
 * per-file errors. Returns the number of files deleted.
 *
 * @param {string} dir
 * @param {number} maxAgeMs
 * @returns {Promise<number>}
 */
export async function sweepDir(dir, maxAgeMs) {
  if (!dir || !Number.isFinite(maxAgeMs)) return 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const cutoff = Date.now() - maxAgeMs;
  let count = 0;
  for (const entry of entries) {
    try {
      if (!entry.isFile()) continue; // ignore dirs (and other non-files)
      const full = join(dir, entry.name);
      const info = await stat(full);
      if (!info.isFile()) continue;
      if (info.mtimeMs < cutoff) {
        await rm(full, { force: true });
        count += 1;
      }
    } catch { /* ignore per-file errors */ }
  }
  return count;
}
