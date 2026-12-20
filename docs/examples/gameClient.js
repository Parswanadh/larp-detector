// Example game client for the public game API (contracts/game-api.md).
// Browser-module style, fetch-based, zero dependencies. Also importable in Node >= 24
// (used by mock/client.test.mjs against the mock server).
//
// Usage:
//   import { createGameClient } from './gameClient.js';
//   const game = createGameClient({ baseUrl: import.meta.env.VITE_GAME_API_URL || 'http://localhost:8794' });
//   const scenario = await game.getScenario();
//   const { session_id } = await game.createSession(scenario.scenario_id);
//   const { topic, bouncer_line } = await game.uploadTopic(session_id, topicBlob);
//   await game.submitLarp(session_id, larpBlob);
//   const result = await game.pollResult(session_id, { onPoll: (s) => showJudging(s) });
//   // result: { status: 'done', access: 'granted'|'denied', review_line, highlights }
//   await game.discard(session_id); // privacy: call on replay / abandon

export class GameApiError extends Error {
  /**
   * @param {number} status HTTP status (0 for client-side timeout/abort/judging failure)
   * @param {string} code machine code from the API error shape, or a local code
   * @param {string} message human-readable message
   * @param {unknown} [details] validation details, if any
   */
  constructor(status, code, message, details) {
    super(message);
    this.name = 'GameApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('Aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * @param {{ baseUrl: string, fetchImpl?: typeof fetch }} opts
 *   baseUrl: mock (http://localhost:8794) or real backend (http://localhost:8787 / tunnel URL).
 *   No trailing slash needed; one is stripped if present.
 */
export function createGameClient({ baseUrl, fetchImpl = fetch } = {}) {
  if (!baseUrl) throw new Error('createGameClient: baseUrl is required');
  const base = String(baseUrl).replace(/\/+$/, '');

  async function request(path, { method = 'GET', headers, body, signal } = {}) {
    let res;
    try {
      res = await fetchImpl(`${base}${path}`, { method, headers, body, signal });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      throw new GameApiError(0, 'network_error', `Network request failed: ${err?.message || err}`);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let data = null;
    if (text) {
      try { data = JSON.parse(text); } catch { data = null; }
    }
    if (!res.ok) {
      const code = data?.error || 'http_error';
      const message = data?.message || `Request failed (${res.status})`;
      throw new GameApiError(res.status, code, message, data?.details);
    }
    return data;
  }

  function clipHeaders(blob, extra) {
    return {
      'Content-Type': blob?.type || 'video/webm',
      ...(extra || {}),
    };
  }

  return {
    /** GET /api/scenarios/random -> public scenario view. */
    async getScenario({ signal } = {}) {
      return request('/api/scenarios/random', { signal });
    },

    /** POST /api/sessions -> { session_id, scenario_id, expires_at }. Omit scenarioId for random. */
    async createSession(scenarioId, { signal } = {}) {
      const body = scenarioId ? { scenario_id: scenarioId } : {};
      return request('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
    },

    /**
     * POST /api/sessions/:id/topic with the raw clip bytes (NOT multipart).
     * @param {string} sessionId
     * @param {Blob} blob recorded clip; blob.type is sent as Content-Type
     * @param {{ signal?: AbortSignal, headers?: Record<string,string> }} [opts]
     *   opts.headers can carry mock-only headers, e.g. { 'X-Mock-Topic': 'underwater basket weaving' }
     */
    async uploadTopic(sessionId, blob, opts = {}) {
      return request(`/api/sessions/${encodeURIComponent(sessionId)}/topic`, {
        method: 'POST',
        headers: clipHeaders(blob, opts.headers),
        body: blob,
        signal: opts.signal,
      });
    },

    /**
     * POST /api/sessions/:id/submit with the raw LARP clip -> { status: 'processing' }.
     * opts.headers can carry mock-only { 'X-Mock-Outcome': 'granted'|'denied'|'error' }.
     */
    async submitLarp(sessionId, blob, opts = {}) {
      return request(`/api/sessions/${encodeURIComponent(sessionId)}/submit`, {
        method: 'POST',
        headers: clipHeaders(blob, opts.headers),
        body: blob,
        signal: opts.signal,
      });
    },

    /**
     * Poll GET /api/sessions/:id/result with exponential backoff until done.
     * Resolves with the done result; throws GameApiError on judging error / HTTP errors,
     * an AbortError if the caller's signal aborts, and GameApiError code 'poll_timeout'
     * after timeoutMs (default 60 s).
     *
     * @param {string} sessionId
     * @param {{ timeoutMs?: number, initialDelayMs?: number, maxDelayMs?: number,
     *           signal?: AbortSignal, onPoll?: (result: object) => void }} [opts]
     */
    async pollResult(sessionId, opts = {}) {
      const {
        timeoutMs = 60000,
        initialDelayMs = 500,
        maxDelayMs = 3000,
        signal,
        onPoll,
      } = opts;
      const controller = new AbortController();
      const deadline = Date.now() + timeoutMs;
      const timer = setTimeout(() => controller.abort(new GameApiError(0, 'poll_timeout', `Timed out after ${timeoutMs} ms waiting for the result`)), timeoutMs);
      const onExternalAbort = () => controller.abort(signal.reason);
      if (signal) {
        if (signal.aborted) controller.abort(signal.reason);
        else signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      let delay = initialDelayMs;
      try {
        for (;;) {
          if (controller.signal.aborted) throw controller.signal.reason;
          const result = await request(`/api/sessions/${encodeURIComponent(sessionId)}/result`, { signal: controller.signal });
          onPoll?.(result);
          if (result?.status === 'done') return result;
          if (result?.status === 'error') {
            throw new GameApiError(200, 'judging_failed', result.message || 'Judging failed, please play again');
          }
          if (Date.now() + delay > deadline) {
            throw new GameApiError(0, 'poll_timeout', `Timed out after ${timeoutMs} ms waiting for the result`);
          }
          await sleep(delay, controller.signal);
          delay = Math.min(delay * 2, maxDelayMs);
        }
      } catch (err) {
        // Normalise our own timeout even if fetch surfaces it as AbortError.
        if (err instanceof GameApiError && err.code === 'poll_timeout') throw err;
        if (controller.signal.aborted && controller.signal.reason instanceof GameApiError) throw controller.signal.reason;
        throw err;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener?.('abort', onExternalAbort);
      }
    },

    /** DELETE /api/sessions/:id -> always 204 (idempotent). Discards everything for the session. */
    async discard(sessionId, { signal } = {}) {
      return request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE', signal });
    },
  };
}
