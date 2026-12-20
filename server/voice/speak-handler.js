// Streaming speak handler: forwards provider audio chunks to the client as
// they arrive (chunked, unbuffered, no compression) instead of buffering the
// whole file. The caller (routes.js) owns session/line lookup — this module
// only ever speaks `text` it is handed, which must be a server-held line.
// See docs/voice/WIRING.md for the 5-line routes.js patch.
import { record } from './metrics.js';

const SAFE_TOKEN = /^[a-z0-9:_-]{1,64}$/i;
const safe = (v, dflt) => (typeof v === 'string' && SAFE_TOKEN.test(v) ? v : dflt);

/**
 * Stream `text` via `tts.synthesizeStream` to `res`.
 * Resolves true if a response was handled (audio streamed OR a 503 JSON was
 * sent before any byte). Never throws for TTS failures; throws only on
 * programmer errors (missing tts/res).
 */
const KINDS = new Set(['greeting', 'topic_reply', 'verdict']);
export async function streamSpeak(req, res, tts, text, { onFirstByte, kind } = {}) {
  const kindLabel = KINDS.has(kind) ? kind : null;
  if (!tts || typeof tts.synthesizeStream !== 'function') throw new TypeError('streamSpeak requires tts.synthesizeStream');
  if (!res || typeof res.write !== 'function') throw new TypeError('streamSpeak requires res');
  const started = Date.now();
  const controller = new AbortController();
  const onClose = () => { try { controller.abort(); } catch { /* ignore */ } };
  if (req) {
    req.on?.('close', onClose);
    req.on?.('aborted', onClose);
  }
  res.on?.('close', onClose);

  let meta = null;
  let headersSent = false;
  let firstByteMs = null;
  const gen = tts.synthesizeStream(String(text || ''), {
    signal: controller.signal,
    onMeta: (m) => { meta = m; },
  });

  const sendUnavailable = () => {
    if (res.headersSent || res.writableEnded) return;
    const body = JSON.stringify({ error: 'tts_unavailable', message: 'Speech unavailable — use the text line' });
    try {
      res.writeHead(503, {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        'Content-Length': String(Buffer.byteLength(body)),
      });
      res.end(body);
    } catch { /* client gone */ }
  };

  // Re-chunking buffer: first chunk passes through immediately; later bytes
  // coalesce to ~4-8 KB writes (avoid a flood of tiny TCP frames through the
  // tunnel, without adding first-byte delay).
  let pending = [];
  let pendingLen = 0;
  let flushedAny = false;

  function writeOut(buf) {
    if (!headersSent) {
      headersSent = true;
      firstByteMs = Date.now() - started;
      const m = meta || (typeof tts.getStreamMeta === 'function' ? tts.getStreamMeta() : {});
      const provider = safe(m.provider, 'openai') === 'sarvam' ? 'sarvam' : 'openai';
      const contentType = safe(m.contentType, 'audio/pcm');
      const headers = {
        'Content-Type': contentType.startsWith('audio/') ? contentType : 'audio/pcm',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'Content-Encoding': 'identity',
        'X-TTS-Provider': provider,
        'X-Audio-Codec': safe(m.codec, 'pcm'),
        'Server-Timing': `tts-ttfb;dur=${Math.max(0, Math.round(firstByteMs))}`,
        'Access-Control-Expose-Headers': 'Server-Timing, X-TTS-Provider, X-Audio-Codec, X-Audio-Sample-Rate',
      };
      if (Number.isFinite(Number(m.sampleRate)) && Number(m.sampleRate) > 0) {
        headers['X-Audio-Sample-Rate'] = String(Math.round(Number(m.sampleRate)));
      }
      if (Number.isFinite(Number(m.channels)) && Number(m.channels) > 0) {
        headers['X-Audio-Channels'] = String(Math.round(Number(m.channels)));
      }
      res.writeHead(200, headers);
      record('tts_first_byte_ms', firstByteMs);
      if (kindLabel) record(`tts_ttfb_${kindLabel}_ms`, firstByteMs);
      onFirstByte?.(firstByteMs, m);
    }
    flushedAny = true;
    return new Promise((resolve) => {
      let ok = true;
      try { ok = res.write(buf); } catch { resolve(false); return; }
      if (ok) { resolve(true); return; }
      const done = () => resolve(true);
      res.once?.('drain', done);
      // If the client vanished, 'close' aborts the generator; don't hang.
      setTimeout(done, 5000).unref?.();
    });
  }

  async function flushPending(force = false) {
    while (pendingLen > 0 && (force || pendingLen >= 4096)) {
      const all = pending.length === 1 ? pending[0] : Buffer.concat(pending);
      pending = []; pendingLen = 0;
      // Slice oversized writes into <=8 KB frames (order preserved).
      for (let off = 0; off < all.length; off += 8192) {
        const piece = all.subarray(off, Math.min(all.length, off + 8192));
        const ok = await writeOut(piece);
        if (!ok) return false;
        if (controller.signal.aborted) return false;
      }
    }
    return true;
  }

  try {
    for (;;) {
      const step = await gen.next();
      if (step.done) break;
      const chunk = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value || []);
      if (!chunk.length) continue;
      if (!flushedAny && pendingLen === 0) {
        // First chunk: forward immediately (lowest first-audio latency).
        const ok = await flushPendingChunk(chunk);
        if (!ok) break;
        continue;
      }
      pending.push(Buffer.from(chunk)); pendingLen += chunk.length;
      const ok = await flushPending(false);
      if (!ok) break;
      if (controller.signal.aborted) break;
    }
    if (!controller.signal.aborted) {
      await flushPending(true);
    }
    if (!flushedAny) { sendUnavailable(); return true; }
    record('tts_total_ms', Date.now() - started);
    if (kindLabel) record(`tts_total_${kindLabel}_ms`, Date.now() - started);
    try { res.end(); } catch { /* ignore */ }
    return true;
  } catch {
    try { await gen.return?.(); } catch { /* ignore */ }
    if (!flushedAny) { sendUnavailable(); return true; }
    // Mid-stream failure: headers already sent; end the body so the client
    // can fall back (partial playback) instead of hanging.
    try { res.end(); } catch { /* ignore */ }
    return true;
  } finally {
    if (req) { req.off?.('close', onClose); req.off?.('aborted', onClose); }
    res.off?.('close', onClose);
  }

  async function flushPendingChunk(chunk) {
    const ok = await writeOut(Buffer.from(chunk));
    return ok;
  }
}

/** Convenience factory for routes that prefer a (req,res,text) handler. */
export function createSpeakHandler({ tts, getText } = {}) {
  return async (req, res, params = {}) => {
    const text = typeof getText === 'function' ? await getText(params) : params.text;
    if (!text) return false;
    return streamSpeak(req, res, tts, text);
  };
}
