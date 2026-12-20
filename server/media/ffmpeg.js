// ffmpeg extraction: video+audio / audio-only input -> mono 16 kHz audio.
// Uses execFile only (never a shell). See contracts/internal.md ("Media").
import { execFile } from 'node:child_process';
import { chmod, mkdir, stat, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const STATUS_BY_CODE = {
  no_audio: 422,
  bad_media: 422,
  too_long: 413,
  ffmpeg_missing: 500,
};

export class MediaError extends Error {
  /**
   * @param {'no_audio'|'bad_media'|'too_long'|'ffmpeg_missing'} code
   * @param {string} message
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options) {
    super(message);
    this.name = 'MediaError';
    this.code = code;
    this.status = STATUS_BY_CODE[code] ?? 500;
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

function isMissingBinary(err) {
  return err?.code === 'ENOENT' || /ENOENT/.test(String(err?.message ?? ''));
}

/** Parse `ffmpeg -encoders` output lines: second field is the encoder name. */
function parseEncoders(stdout) {
  const names = new Set();
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    // e.g. " A..... libopus libopus Opus (codec opus)"
    if (fields.length >= 2 && /^[VAS.][.EDLXBSdisF]+$/.test(fields[0])) names.add(fields[1]);
  }
  return names;
}

const encoderCache = new Map();

async function availableEncoders(ffmpegPath) {
  if (encoderCache.has(ffmpegPath)) return encoderCache.get(ffmpegPath);
  const promise = (async () => {
    try {
      const { stdout } = await execFileAsync(ffmpegPath, ['-hide_banner', '-encoders'], {
        timeout: 10_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      return parseEncoders(stdout);
    } catch (err) {
      if (isMissingBinary(err)) {
        throw new MediaError('ffmpeg_missing', `required binary not found: ${ffmpegPath}`, { cause: err });
      }
      // ffmpeg exists but -encoders failed: treat as no encoders known.
      const out = err?.stdout ? parseEncoders(err.stdout) : new Set();
      return out;
    }
  })();
  encoderCache.set(ffmpegPath, promise);
  // Do not cache a rejection forever (e.g. binary installed later) — but a
  // missing binary is a configuration error; keep it simple and drop it.
  promise.catch(() => encoderCache.delete(ffmpegPath));
  return promise;
}

async function chooseCodec(ffmpegPath, outPath) {
  const encoders = await availableEncoders(ffmpegPath);
  const lower = String(outPath).toLowerCase();
  if (lower.endsWith('.mp3')) {
    if (encoders.has('libmp3lame')) return 'libmp3lame';
    throw new MediaError('ffmpeg_missing', 'libmp3lame encoder not available in ffmpeg');
  }
  if (encoders.has('libopus')) return 'libopus';
  if (encoders.has('opus')) return 'opus';
  if (encoders.has('libmp3lame')) return 'libmp3lame';
  throw new MediaError('ffmpeg_missing', 'no suitable audio encoder (libopus/libmp3lame) in ffmpeg');
}

async function probeMedia(filePath, ffprobePath) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(
      ffprobePath,
      [
        '-v', 'error',
        // Only local files: hostile playlists (HLS/.sdp/concat) in an uploaded
        // "media" file must not make ffprobe fetch http://, concat:, file:, ...
        '-protocol_whitelist', 'file',
        '-show_entries', 'stream=codec_type,codec_name',
        '-show_entries', 'format=duration,size,format_name',
        '-of', 'json',
        filePath,
      ],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
    ));
  } catch (err) {
    if (isMissingBinary(err)) {
      throw new MediaError('ffmpeg_missing', `required binary not found: ${ffprobePath}`, { cause: err });
    }
    return null; // unreadable / unparseable input
  }
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function parseDurationSeconds(value) {
  if (value == null || value === 'N/A') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Last `time=HH:MM:SS.xx` (or time=N/A) from ffmpeg progress output. */
function parseLastTime(stderr) {
  if (!stderr) return null;
  const matches = String(stderr).matchAll(/time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g);
  let last = null;
  for (const m of matches) {
    last = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  return last != null && Number.isFinite(last) ? last : null;
}

async function removeQuietly(path) {
  try { await rm(path, { force: true }); } catch { /* best effort */ }
}

/**
 * Extract mono 16 kHz audio from a media file, dropping any video.
 *
 * @param {string} inPath
 * @param {string} outPath  e.g. ".../clip.audio.ogg" (or .mp3 -> libmp3lame)
 * @param {{maxSeconds?: number, ffmpeg?: string, ffprobe?: string,
 *          ffmpegPath?: string, ffprobePath?: string, timeoutMs?: number}} [options]
 * @returns {Promise<{path:string, duration_s:number, bytes:number, truncated?:boolean}>}
 *   duration_s is probed from the OUTPUT file (browser MediaRecorder webm
 *   inputs often have no trustworthy duration header, or none at all).
 *   If the input duration is unknown and the output hits the -t cap, the
 *   result is `{..., truncated:true}`. If the input duration is known and
 *   clearly exceeds maxSeconds, MediaError 'too_long' is thrown instead.
 */
export async function extractAudio(inPath, outPath, options = {}) {
  const {
    maxSeconds = 240,
    timeoutMs = 30_000,
  } = options ?? {};
  const ffmpegPath = options?.ffmpegPath ?? options?.ffmpeg ?? 'ffmpeg';
  const ffprobePath = options?.ffprobePath ?? options?.ffprobe ?? 'ffprobe';
  const cap = Number.isFinite(maxSeconds) && maxSeconds > 0 ? maxSeconds : 240;

  if (!inPath || !outPath) {
    throw new MediaError('bad_media', 'input and output paths are required');
  }

  // Unreadable input -> bad_media (ENOENT from stat is the common case).
  try {
    await stat(inPath);
  } catch (err) {
    throw new MediaError('bad_media', `cannot read input media: ${err?.message ?? err}`, { cause: err });
  }

  // --- Probe input: classify no_audio / bad_media / too_long up front. ---
  // Encoder availability is independent of the probe: run concurrently.
  const [probe, codec] = await Promise.all([
    probeMedia(inPath, ffprobePath),
    chooseCodec(ffmpegPath, outPath),
  ]);
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  if (!probe || (streams.length === 0 && !probe?.format)) {
    throw new MediaError('bad_media', 'input is not readable media');
  }
  if (!streams.some((s) => s?.codec_type === 'audio')) {
    // A parseable container with streams but no audio -> no_audio.
    // A container-less/garbage file already returned bad_media above;
    // streams.length===0 with a format object is also not usable audio.
    if (streams.length === 0) throw new MediaError('bad_media', 'input is not readable media');
    throw new MediaError('no_audio', 'input contains no audio stream');
  }

  const inputDuration = parseDurationSeconds(probe?.format?.duration);
  // Small tolerance: e.g. a 1s webm commonly reports 1.008s.
  const EPS = 0.1;
  if (inputDuration != null && inputDuration > cap + EPS) {
    throw new MediaError('too_long', `media duration ${inputDuration.toFixed(2)}s exceeds limit ${cap}s`);
  }

  try {
    await mkdir(dirname(outPath), { recursive: true });
  } catch { /* ffmpeg will surface a clearer error if the dir is unusable */ }

  // Explicit container format when the extension wouldn't imply it:
  // libmp3lame always needs mp3; opus needs ogg unless caller asked .webm.
  const formatArgs = codec === 'libmp3lame'
    ? ['-f', 'mp3']
    : (String(outPath).toLowerCase().endsWith('.webm') ? [] : ['-f', 'ogg']);

  const args = [
    '-nostdin', '-y',
    '-hide_banner',
    // Only ever read our own local temp files (see probeMedia): blocks
    // playlist/protocol tricks (http:, concat:, sdp:, ...) in hostile uploads.
    '-protocol_whitelist', 'file',
    '-i', inPath,
    '-vn',
    '-ac', '1',
    '-ar', '16000',
    '-t', String(cap),
    '-c:a', codec,
    '-b:a', '32k',
    ...formatArgs,
    outPath,
  ];

  let stderr = '';
  try {
    ({ stderr } = await execFileAsync(ffmpegPath, args, {
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    }));
  } catch (err) {
    await removeQuietly(outPath);
    if (isMissingBinary(err)) {
      throw new MediaError('ffmpeg_missing', `required binary not found: ${ffmpegPath}`, { cause: err });
    }
    const errText = String(err?.stderr ?? '') + String(err?.message ?? '');
    if (errText.includes('does not contain any audio stream') || /no audio stream/i.test(errText)) {
      throw new MediaError('no_audio', 'input contains no audio stream', { cause: err });
    }
    if (err?.killed || err?.signal === 'SIGKILL') {
      throw new MediaError('bad_media', `ffmpeg timed out after ${timeoutMs}ms`, { cause: err });
    }
    throw new MediaError('bad_media', `ffmpeg failed to extract audio: ${String(err?.stderr ?? err?.message ?? err).trim().split(/\r?\n/).pop() ?? 'unknown error'}`, { cause: err });
  }

  // --- Duration from the OUTPUT (never trust the input header). ---
  // ffmpeg's own stderr reports the encoded duration; only fall back to an
  // extra ffprobe of the output when stderr has no usable time= (saves a
  // full probe pass on the common path).
  let duration_s = parseLastTime(stderr);
  if (duration_s == null) {
    const outProbe = await probeMedia(outPath, ffprobePath);
    if (outProbe) duration_s = parseDurationSeconds(outProbe?.format?.duration);
  }

  let bytes;
  try {
    bytes = (await stat(outPath)).size;
  } catch (err) {
    throw new MediaError('bad_media', 'ffmpeg produced no output file', { cause: err });
  }
  if (duration_s == null || !Number.isFinite(duration_s)) {
    await removeQuietly(outPath);
    throw new MediaError('bad_media', 'could not determine duration of extracted audio');
  }
  // Output-size cap (defence in depth): at most `cap` seconds of 32 kbps
  // mono audio is ~1 MB; anything far larger is hostile/broken — drop it.
  const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
  if (bytes > MAX_OUTPUT_BYTES) {
    await removeQuietly(outPath);
    throw new MediaError('bad_media', 'extracted audio exceeds size limit');
  }

  // Extracted audio is a recording too: keep it private (0600).
  try { await chmod(outPath, 0o600); } catch { /* best effort */ }

  const hitCap = duration_s >= cap - 0.15;
  const truncated = (inputDuration != null && inputDuration > cap) || (inputDuration == null && hitCap);
  const result = { path: outPath, duration_s, bytes };
  if (truncated) result.truncated = true;
  return result;
}
