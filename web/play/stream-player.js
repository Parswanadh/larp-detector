// Progressive streaming player for server TTS (web/play/play.js).
// Strategy by codec (from Content-Type / X-Audio-Codec headers):
//  - PCM (audio/pcm): WebAudio. Chunks are scheduled gap-free with precise
//    start(when) times behind a ~100 ms jitter buffer. Works everywhere.
//  - AAC/MP3: MediaSource Extensions when `MediaSource.isTypeSupported`
//    agrees; otherwise the fully-downloaded blob path (chunks are retained).
// The player surfaces an AnalyserNode for the avatar orb and reports the
// first-audio timestamp via onFirstAudio (before later chunks arrive).
// It never throws to the caller for network/TTS failures before any audio:
// it resolves { played:false, partial:false } so play.js can fall back to
// its blob-URL path and then to browser speechSynthesis.

const PCM_JITTER_MS = 100;
const SAMPLE_RATE_FALLBACK = 24000;

function pcmChunkBytes(sampleRate) {
  // ~100 ms of 16-bit mono PCM, rounded to whole samples.
  return Math.max(2, Math.round((sampleRate * PCM_JITTER_MS) / 1000) * 2);
}

function pcmToAudioBuffer(ctx, bytes, sampleRate) {
  const frames = Math.floor(bytes.length / 2);
  const buf = ctx.createBuffer(1, Math.max(1, frames), sampleRate);
  const out = buf.getChannelData(0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < frames; i++) out[i] = view.getInt16(i * 2, true) / 32768;
  return buf;
}

export function createStreamPlayer({ audioContext = null, audioElement = null } = {}) {
  let ctx = audioContext;
  let analyser = null;
  let sources = [];
  let mseAudio = null;
  let currentAbort = null;

  function ensureCtx() {
    if (ctx) { if (ctx.state === 'suspended') ctx.resume?.().catch(() => {}); return ctx; }
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    return ctx;
  }
  function ensureAnalyser() {
    const c = ensureCtx();
    if (!c) return null;
    if (!analyser) {
      analyser = c.createAnalyser();
      analyser.fftSize = 512;
      analyser.connect(c.destination);
    }
    return analyser;
  }

  function stop() {
    try { currentAbort?.abort(); } catch { /* ignore */ }
    for (const s of sources) { try { s.stop(); } catch { /* ignore */ } try { s.disconnect(); } catch { /* ignore */ } }
    sources = [];
    try { mseAudio?.pause(); } catch { /* ignore */ }
    if (mseAudio && mseAudio !== audioElement) { try { mseAudio.removeAttribute('src'); mseAudio.load(); } catch { /* ignore */ } }
    if (audioElement) { try { audioElement.pause(); } catch { /* ignore */ } }
  }

  async function playPcm(reader, { sampleRate, onFirstAudio, signal }) {
    const c = ensureCtx();
    const an = ensureAnalyser();
    if (!c || !an) throw new Error('WebAudio unavailable');
    const frameBytes = pcmChunkBytes(sampleRate);
    let pending = new Uint8Array(0);
    let nextStart = 0;
    let scheduled = 0;
    let firstAt = null;
    let lastSource = null;
    let resolveEnded;
    const ended = new Promise((r) => { resolveEnded = r; });

    const appendPending = (chunk) => {
      const merged = new Uint8Array(pending.length + chunk.length);
      merged.set(pending); merged.set(chunk, pending.length);
      pending = merged;
    };
    const schedule = (bytes) => {
      const buffer = pcmToAudioBuffer(c, bytes, sampleRate);
      const src = c.createBufferSource();
      src.buffer = buffer;
      src.connect(an);
      const nowT = c.currentTime;
      if (!scheduled || nextStart < nowT + 0.02) nextStart = nowT + PCM_JITTER_MS / 1000;
      src.start(nextStart);
      if (!firstAt) {
        firstAt = performance.now();
        onFirstAudio?.({ at: firstAt, when: nextStart, codec: 'pcm' });
      }
      nextStart += buffer.duration;
      scheduled += bytes.length;
      lastSource = src;
      sources.push(src);
      src.onended = () => { if (src === lastSource) resolveEnded(); };
      return src;
    };

    try {
      for (;;) {
        if (signal?.aborted) break;
        const { done, value } = await reader.read();
        if (done) break;
        if (signal?.aborted) break;
        if (value?.length) appendPending(value instanceof Uint8Array ? value : new Uint8Array(value));
        while (pending.length >= frameBytes) {
          const slice = pending.slice(0, frameBytes);
          pending = pending.slice(frameBytes);
          schedule(slice);
        }
      }
    } catch (e) {
      if (!scheduled) throw e;
      // Mid-stream read failure after audio started: play what we have.
    }
    if (signal?.aborted) {
      for (const s of sources) { try { s.stop(); } catch { /* ignore */ } }
      throw new Error('aborted');
    }
    if (pending.length >= 2) schedule(pending.slice(0, pending.length - (pending.length % 2)));
    pending = new Uint8Array(0);
    if (!scheduled) throw new Error('no audio chunks');
    {
      // Resolve when the last scheduled buffer finishes so callers advance
      // the conversation only after playback actually ends. A safety cap
      // prevents a wedged AudioContext from blocking forever.
      let capTimer;
      await Promise.race([ended, new Promise((r) => { capTimer = setTimeout(r, 30000); capTimer.unref?.(); })]);
      clearTimeout(capTimer);
    }
    return { played: true, partial: false, codec: 'pcm', firstAudioAt: firstAt, bytesScheduled: scheduled };
  }

  function pickMseMime(contentType, codec) {
    const candidates = [];
    if (codec === 'aac' || /audio\/aac|audio\/mp4/.test(contentType)) {
      candidates.push('audio/mp4; codecs="mp4a.40.2"', 'audio/aac', 'audio/mp4');
    } else if (codec === 'mp3' || /audio\/mpeg/.test(contentType)) {
      candidates.push('audio/mpeg', 'audio/mp3');
    }
    if (typeof MediaSource === 'undefined') return null;
    for (const m of candidates) { try { if (MediaSource.isTypeSupported(m)) return m; } catch { /* ignore */ } }
    return null;
  }

  async function playMse(reader, { contentType, codec, onFirstAudio, signal }) {
    const mime = pickMseMime(contentType, codec);
    if (!mime) return null; // caller falls back to blob handling
    const el = audioElement || document.createElement('audio');
    mseAudio = el;
    const mediaSource = new MediaSource();
    const url = URL.createObjectURL(mediaSource);
    el.src = url;
    await new Promise((resolve, reject) => {
      const to = setTimeout(() => reject(new Error('MSE open timeout')), 4000);
      mediaSource.addEventListener('sourceopen', () => { clearTimeout(to); resolve(); }, { once: true });
    });
    const sb = mediaSource.addSourceBuffer(mime);
    sb.mode = 'segments';
    const queue = [];
    let ended = false;
    let firstAt = null;
    const pump = () => {
      if (sb.updating || !queue.length) return;
      const chunk = queue.shift();
      try { sb.appendBuffer(chunk); } catch { /* drop bad chunk */ }
    };
    sb.addEventListener('updateend', pump);
    const audioEnded = new Promise((r) => {
      el.addEventListener('ended', r, { once: true });
      el.addEventListener('error', r, { once: true });
    });
    try { await el.play(); } catch { /* may still start after first append */ }
    for (;;) {
      if (signal?.aborted) break;
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      queue.push(value instanceof Uint8Array ? value : new Uint8Array(value));
      pump();
      if (!firstAt) {
        firstAt = performance.now();
        onFirstAudio?.({ at: firstAt, codec });
        try { await el.play(); } catch { /* ignore */ }
      }
    }
    if (signal?.aborted) { try { mediaSource.removeSourceBuffer(sb); } catch { /* ignore */ } }
    const finishMse = () => {
      try { if (mediaSource.readyState === 'open') mediaSource.endOfStream(); } catch { /* ignore */ }
    };
    // Wait for the queue to drain, then end the stream.
    await new Promise((resolve) => {
      const check = () => {
        if (ended) return resolve();
        if (!sb.updating && !queue.length) { ended = true; finishMse(); resolve(); }
        else setTimeout(check, 25);
      };
      check();
      setTimeout(() => { ended = true; finishMse(); resolve(); }, 5000);
    });
    if (!signal?.aborted && firstAt) { let t; await Promise.race([audioEnded, new Promise((r) => { t = setTimeout(r, 30000); t.unref?.(); })]); clearTimeout(t); }
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    if (!firstAt) return null;
    return { played: true, partial: false, codec, firstAudioAt: firstAt };
  }

  /**
   * Stream-play a POST speak request. `fetchImpl`/`url`/`init` are injectable
   * for tests. Resolves {played, partial, codec, firstAudioAt} — never
   * rejects for pre-audio failures (played:false => caller blob fallback).
   */
  async function playSpeak(url, init = {}, { onFirstAudio, signal, fetchImpl = fetch } = {}) {
    const abort = new AbortController();
    currentAbort = abort;
    const onExternal = () => { try { abort.abort(); } catch { /* ignore */ } };
    if (signal) {
      if (signal.aborted) return { played: false, partial: false, reason: 'aborted' };
      signal.addEventListener?.('abort', onExternal, { once: true });
    }
    let res = null;
    // Chunks retained for MSE-unsupported / failure blob fallback.
    const retained = [];
    let retainedBytes = 0;
    try {
      res = await fetchImpl(url, { ...init, signal: abort.signal });
      if (!res?.ok || !res.body || typeof res.body.getReader !== 'function') {
        return { played: false, partial: false, reason: `http_${res?.status || 0}` };
      }
      const contentType = res.headers?.get?.('Content-Type') || res.headers?.get?.('content-type') || '';
      const codecHeader = (res.headers?.get?.('X-Audio-Codec') || '').toLowerCase();
      const sampleRate = Number(res.headers?.get?.('X-Audio-Sample-Rate')) || SAMPLE_RATE_FALLBACK;
      const isPcm = codecHeader === 'pcm' || codecHeader === 'linear16' || /audio\/pcm/.test(contentType);
      const reader = res.body.getReader();
      // Tee: retain chunks while streaming so a fallback blob is possible.
      const teeReader = {
        read: async () => {
          const out = await reader.read();
          if (!out.done && out.value?.length) { retained.push(new Uint8Array(out.value)); retainedBytes += out.value.length; }
          return out;
        },
        cancel: () => reader.cancel?.(),
      };
      if (isPcm) {
        try {
          return await playPcm(teeReader, { sampleRate: sampleRate || SAMPLE_RATE_FALLBACK, onFirstAudio, signal: abort.signal });
        } catch (e) {
          if (abort.signal.aborted || signal?.aborted) return { played: false, partial: false, reason: 'aborted' };
          return { played: false, partial: false, reason: e?.message || 'pcm_failed' };
        }
      }
      const mseMime = pickMseMime(contentType, codecHeader);
      if (mseMime) {
        try {
          const r = await playMse(teeReader, { contentType, codec: codecHeader || 'aac', onFirstAudio, signal: abort.signal });
          if (r?.played) return r;
        } catch { /* fall through to retained-blob playback below */ }
      }
      // Blob fallback (MSE unsupported or failed): drain remaining stream,
      // assemble what arrived, play via an <audio> element.
      try {
        for (;;) { const { done } = await teeReader.read(); if (done) break; }
      } catch { /* use what we retained */ }
      if (!retainedBytes) return { played: false, partial: false, reason: 'empty' };
      const el = audioElement || document.createElement('audio');
      mseAudio = el;
      const blob = new Blob(retained, { type: contentType.split(';')[0] || 'audio/mpeg' });
      const blobUrl = URL.createObjectURL(blob);
      el.src = blobUrl;
      const at = performance.now();
      onFirstAudio?.({ at, codec: codecHeader || 'blob' });
      try { await el.play(); } catch { /* autoplay blocked -> caller fallback */ throw new Error('blob_play_blocked'); }
      await new Promise((resolve) => {
        el.addEventListener('ended', resolve, { once: true });
        el.addEventListener('error', resolve, { once: true });
        const t = setTimeout(resolve, 30000); t.unref?.();
      });
      try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ }
      return { played: true, partial: false, codec: codecHeader || 'blob', firstAudioAt: at };
    } catch (e) {
      if (abort.signal.aborted || signal?.aborted) return { played: false, partial: false, reason: 'aborted' };
      return { played: false, partial: false, reason: e?.message || 'stream_failed' };
    } finally {
      if (signal) signal.removeEventListener?.('abort', onExternal);
      if (currentAbort === abort) currentAbort = null;
    }
  }

  return {
    playSpeak,
    stop,
    get analyser() { return analyser; },
    get audioContext() { return ctx; },
    // Exposed for tests.
    _pcmChunkBytes: pcmChunkBytes,
  };
}
