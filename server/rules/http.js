// Small HTTP helpers shared by the API handler.

export const MAX_BODY_BYTES = 64 * 1024;
const HARD_DRAIN_LIMIT = 1024 * 1024;

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const unauthorized = () => new ApiError(401, 'unauthorized', 'Missing or invalid bearer token');
export const notFound = (message = 'Not found') => new ApiError(404, 'not_found', message);
export const validationFailed = (details, message = 'Request validation failed') =>
  new ApiError(400, 'validation_failed', message, details);

export function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

export function sendError(res, err) {
  if (err instanceof ApiError) {
    const body = { error: err.code, message: err.message };
    if (err.details) body.details = err.details;
    if (err.code === 'unauthorized') {
      return sendJson(res, err.status, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    }
    return sendJson(res, err.status, body);
  }
  return sendJson(res, 500, { error: 'internal_error', message: 'Internal server error' });
}

/**
 * Read the full request body (<= MAX_BODY_BYTES). Oversized bodies are discarded
 * (bounded) and reported as 413 once the client finished sending, so clients get a clean response.
 */
export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > HARD_DRAIN_LIMIT) {
        req.destroy();
        return reject(new ApiError(413, 'payload_too_large', 'Request body too large'));
      }
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        return reject(
          new ApiError(413, 'payload_too_large', `Request body exceeds ${MAX_BODY_BYTES} bytes`),
        );
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

/** Parse a JSON object body. Anything else -> 400 validation_failed. */
export async function readJsonObject(req) {
  const raw = await readBody(req);
  if (raw.trim() === '') {
    throw validationFailed([{ field: '(body)', message: 'JSON object body required' }]);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw validationFailed([{ field: '(body)', message: 'invalid JSON' }], 'Invalid JSON body');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw validationFailed([{ field: '(body)', message: 'must be a JSON object' }]);
  }
  return parsed;
}

/** Consume and ignore any body (for routes that take none). */
export async function discardBody(req) {
  try {
    await readBody(req);
  } catch {
    /* ignored: body is irrelevant for these routes */
  }
}
