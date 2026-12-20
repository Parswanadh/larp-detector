// Sarvam Bulbul TTS provider (stock preset voices only — never cloned voices).
// Docs (2026-12-20): POST /text-to-speech (REST, base64) and
// POST /text-to-speech/stream (raw chunked audio). Auth header is
// `api-subscription-key: <key>`. Models: `bulbul:v4-flash` (persona IDs like
// `dev_en_conversational`) and `bulbul:v3` (short names like `shubh`).
// English is `en-IN`. Codecs: mp3, wav, aac, flac, linear16 (PCM), mulaw,
// alaw, opus. Streaming sample rates: 8000/16000/22050/24000.
// This module never logs the key and never echoes upstream error bodies
// (they could carry provider/key-shaped text) — failures collapse to a
// generic tts_unavailable error that server/voice/tts.js re-wraps.
import { readFileSync } from 'node:fs';
import { TTS_DELIVERY } from './persona.js';

export class SarvamTtsError extends Error {
  constructor(message = 'tts_unavailable') {
    super(message);
    this.name = 'SarvamTtsError';
    this.code = 'tts_unavailable';
    this.status = 503;
  }
}

const CODEC_CONTENT_TYPE = {
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  aac: 'audio/aac',
  flac: 'audio/flac',
  linear16: 'audio/pcm',
  pcm: 'audio/pcm',
  mulaw: 'audio/mulaw',
  alaw: 'audio/alaw',
  opus: 'audio/opus',
};
const STREAM_RATES = new Set([8000, 16000, 22050, 24000]);

function envNum(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && process.env[name] !== undefined && String(process.env[name]).trim() !== '' ? v : dflt;
}

/** Load the Sarvam key: explicit option > SARVAM_API_KEY env > key file. */
export function loadSarvamApiKey({ apiKey, env = process.env } = {}) {
  const direct = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (direct) return direct;
  const fromEnv = typeof env?.SARVAM_API_KEY === 'string' ? env.SARVAM_API_KEY.trim() : '';
  if (fromEnv) return fromEnv;
  const file = typeof env?.SARVAM_API_KEY_FILE === 'string' && env.SARVAM_API_KEY_FILE.trim()
    ? env.SARVAM_API_KEY_FILE.trim()
    : '';
  if (!file) return null;
  try {
    const token = readFileSync(file, 'utf8').trim().split(/\s+/)[0];
    return token || null;
  } catch { return null; }
}

export function defaultSarvamSpeaker(model) {
  return String(model || '').includes('v3') ? 'shubh' : 'dev_en_conversational';
}

/**
 * Create the Sarvam provider object consumed by server/voice/tts.js.
 * `openStream`/`openBuffer` resolve to a fetch Response (headers received)
 * or throw SarvamTtsError. The caller owns body reading, timeouts and abort.
 */
export function createSarvamProvider({
  apiKey,
  apiKeyFile,
  env = process.env,
  fetchImpl = fetch,
  baseUrl,
  model,
  speaker,
  languageCode,
  pace,
  pitch,
  codec,
  sampleRate,
  bitrate,
} = {}) {
  const base = String(baseUrl || env.SARVAM_TTS_BASE_URL || 'https://api.sarvam.ai').replace(/\/+$/, '');
  const mdl = String(model || env.SARVAM_TTS_MODEL || TTS_DELIVERY.sarvam.model).trim() || TTS_DELIVERY.sarvam.model;
  const spk = String(speaker || env.SARVAM_TTS_SPEAKER || defaultSarvamSpeaker(mdl)).trim() || defaultSarvamSpeaker(mdl);
  const lang = String(languageCode || env.SARVAM_TTS_LANG || TTS_DELIVERY.sarvam.languageCode).trim() || TTS_DELIVERY.sarvam.languageCode;
  const streamCodecRaw = String(codec || env.SARVAM_TTS_CODEC || 'linear16').trim().toLowerCase();
  const streamCodec = CODEC_CONTENT_TYPE[streamCodecRaw] ? streamCodecRaw : 'linear16';
  let rate = Math.floor(envNum('SARVAM_TTS_SAMPLE_RATE', sampleRate ?? 24000));
  if (!STREAM_RATES.has(rate)) rate = 24000;
  if (streamCodec === 'opus' && rate === 22050) rate = 24000;
  // Defaults from persona.js TTS_DELIVERY (env SARVAM_TTS_PACE/PITCH override);
  // pace/pitch are already part of cacheScope below.
  const paceV = (() => { const v = pace ?? envNum('SARVAM_TTS_PACE', TTS_DELIVERY.sarvam.pace); return Number.isFinite(v) ? Math.min(2.0, Math.max(0.5, v)) : TTS_DELIVERY.sarvam.pace; })();
  const pitchV = (() => { const v = pitch ?? envNum('SARVAM_TTS_PITCH', TTS_DELIVERY.sarvam.pitch); return Number.isFinite(v) ? Math.min(0.5, Math.max(-0.5, v)) : TTS_DELIVERY.sarvam.pitch; })();
  const bit = String(bitrate || env.SARVAM_TTS_BITRATE || '128k').trim() || '128k';
  const keyFile = apiKeyFile || env.SARVAM_API_KEY_FILE || undefined;

  const streamMeta = {
    provider: 'sarvam',
    model: mdl,
    voice: spk,
    codec: streamCodec === 'linear16' ? 'pcm' : streamCodec,
    contentType: CODEC_CONTENT_TYPE[streamCodec],
    sampleRate: streamCodec === 'linear16' ? rate : undefined,
    languageCode: lang,
  };
  const bufferMeta = {
    provider: 'sarvam',
    model: mdl,
    voice: spk,
    codec: 'mp3',
    contentType: 'audio/mpeg',
    sampleRate: undefined,
    languageCode: lang,
  };

  async function resolveKey() {
    return loadSarvamApiKey({ apiKey, env: { ...env, SARVAM_API_KEY_FILE: keyFile || env.SARVAM_API_KEY_FILE } });
  }

  function bodyFor(text, codecName, forStream) {
    const body = {
      text: String(text).slice(0, forStream ? 3500 : 2500),
      language_code: lang,
      model: mdl,
      speaker: spk,
      output_audio_codec: codecName,
      pace: paceV,
      pitch: pitchV,
    };
    if (forStream) { body.speech_sample_rate = rate; body.output_audio_bitrate = bit; }
    return body;
  }

  async function openStream(text, { signal } = {}) {
    const key = await resolveKey();
    if (!key && fetchImpl === fetch) throw new SarvamTtsError();
    let res;
    try {
      res = await fetchImpl(`${base}/text-to-speech/stream`, {
        method: 'POST',
        headers: { 'api-subscription-key': key || '', 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyFor(text, streamCodec, true)),
        signal,
      });
    } catch { throw new SarvamTtsError(); }
    if (!res?.ok) throw new SarvamTtsError();
    return res;
  }

  async function openBuffer(text, { signal } = {}) {
    const key = await resolveKey();
    if (!key && fetchImpl === fetch) throw new SarvamTtsError();
    let res;
    try {
      res = await fetchImpl(`${base}/text-to-speech/stream`, {
        method: 'POST',
        headers: { 'api-subscription-key': key || '', 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyFor(text, 'mp3', true)),
        signal,
      });
    } catch { throw new SarvamTtsError(); }
    if (!res?.ok) throw new SarvamTtsError();
    return res;
  }

  return {
    name: 'sarvam',
    model: mdl,
    voice: spk,
    streamMeta,
    bufferMeta,
    cacheScope: `sarvam|${mdl}|${spk}|${lang}|${paceV}|${pitchV}`,
    openStream,
    openBuffer,
  };
}
