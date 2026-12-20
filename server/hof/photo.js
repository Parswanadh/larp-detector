// Hall of Fame photo intake: hostile image bytes -> safe 512x512 JPEG.
// PRD-HALL-OF-FAME.md §6/§9/§14 AC4. Zero npm deps; ffmpeg/ffprobe via
// execFile argument arrays only (never a shell), `-protocol_whitelist file`
// on every invocation (see docs/SECURITY-REVIEW.md SEC-01: an uploaded
// playlist must never make ffmpeg fetch http://... or read arbitrary paths).
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const MAX_BYTES = 400 * 1024;
export const MAX_DIMENSION = 4096;
export const MIN_DIMENSION = 64;
// 4096*4096 exactly (16 MiP): the dimension cap and the pixel cap agree.
export const MAX_PIXELS = MAX_DIMENSION * MAX_DIMENSION;
export const OUTPUT_WIDTH = 512;
export const OUTPUT_HEIGHT = 512;
export const MAX_CONCURRENT = 2;
export const MAX_QUEUE = 8;

const PROBE_TIMEOUT_MS = 3000;
const ENCODE_TIMEOUT_MS = 5000;
// Defence-in-depth sanity bound on the re-encoded output (a q80 512x512
// JPEG is typically 20-80 KB; pathological noise reaches ~170 KB here).
const MAX_OUTPUT_BYTES = 1024 * 1024;

const STATUS_BY_CODE = {
  too_large: 413,
  empty: 400,
  bad_type: 415,
  bad_dimensions: 422,
  decode_failed: 422,
  animated: 422,
  timeout: 504,
  busy: 503,
};

export class PhotoError extends Error {
  /**
   * @param {'too_large'|'empty'|'bad_type'|'bad_dimensions'|'decode_failed'|'animated'|'timeout'|'busy'} code
   * @param {string} message generic, safe to surface (never contains paths/bytes)
   * @param {{cause?: unknown}} [options]
   */
  constructor(code, message, options) {
    super(message);
    this.name = 'PhotoError';
    this.code = code;
    this.status = STATUS_BY_CODE[code] ?? 500;
    if (options && 'cause' in options) this.cause = options.cause;
  }
}

/** Normalise Buffer/Uint8Array input; anything else is not photo bytes. */
function toBuffer(input) {
  if (input == null) return null;
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return Buffer.from(new Uint8Array(input));
  return null;
}

/**
 * Magic-byte sniff. Returns 'jpeg' | 'png' | 'webp' | null.
 * Content-Type headers and filenames are never trusted (callers have none).
 */
export function sniffImageType(input) {
  const buf = toBuffer(input);
  if (!buf || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return 'png';
  // WebP: 'RIFF' .... 'WEBP'
  if (
    buf.toString('latin1', 0, 4) === 'RIFF' &&
    buf.toString('latin1', 8, 12) === 'WEBP'
  ) return 'webp';
  return null;
}

const PK_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/**
 * Obvious-polyglot scan. Decision: REJECT (code bad_type), do not strip.
 * The re-encode alone would make trailing data harmless, but a second
 * container (script/svg/html markup, PDF, ZIP local header, GIF trailer)
 * inside an "image" is hostile intent, and the markers are long enough
 * that a false positive in legitimately compressed pixel data is
 * negligible (<~1e-4 for the 4-byte markers over 400 KB).
 */
function findPolyglotMarker(buf) {
  const lower = buf.toString('latin1').toLowerCase();
  for (const marker of ['<script', '<svg', '<html']) {
    if (lower.includes(marker)) return marker;
  }
  for (const [name, needle] of [
    ['%PDF', Buffer.from('%PDF', 'latin1')],
    ['GIF8', Buffer.from('GIF8', 'latin1')],
    ['PK\\x03\\x04', PK_ZIP],
  ]) {
    if (buf.indexOf(needle) !== -1) return name;
  }
  return null;
}

/** PNG IHDR dimensions from raw bytes (no decoding). Null if not parseable. */
function pngDimensions(buf) {
  if (buf.length < 29) return null;
  if (buf.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

/** JPEG SOF dimensions from raw bytes (no decoding). Null if none found. */
function jpegDimensions(buf) {
  let off = 2; // past SOI
  while (off + 4 <= buf.length) {
    if (buf[off] !== 0xff) return null;
    let marker = buf[off + 1];
    while (marker === 0xff && off + 2 < buf.length) { off += 1; marker = buf[off + 1]; }
    // Standalone markers (no length field): RSTn, TEM, SOI handled, EOI.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
      if (marker === 0xd9) return null;
      off += 2;
      continue;
    }
    const len = buf.readUInt16BE(off + 2);
    if (len < 2) return null;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (len < 7 || off + 2 + len > buf.length + 2) return null;
      return {
        height: buf.readUInt16BE(off + 5),
        width: buf.readUInt16BE(off + 7),
      };
    }
    if (marker === 0xda) return null; // SOS: header section ended, no SOF seen
    off += 2 + len;
  }
  return null;
}

/**
 * Animated-container pre-scan (pure byte inspection, before any decode):
 * APNG `acTL` chunk; WebP `ANIM`/`ANMF` chunks or the VP8X animation flag.
 * Needed because ffprobe reports animated WebP as width=0 and APNG under
 * its own codec name, neither of which classifies as `animated` alone.
 */
function isAnimatedContainer(buf, kind) {
  if (kind === 'png') {
    let off = 8;
    while (off + 8 <= buf.length) {
      const len = buf.readUInt32BE(off);
      const type = buf.toString('latin1', off + 4, off + 8);
      if (type === 'acTL') return true;
      if (type === 'IEND') return false;
      if (len > buf.length) return false; // truncated/malformed: probe decides
      off += 12 + len;
    }
    return false;
  }
  if (kind === 'webp') {
    let off = 12;
    while (off + 8 <= buf.length) {
      const fourcc = buf.toString('latin1', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (fourcc === 'ANIM' || fourcc === 'ANMF') return true;
      if (fourcc === 'VP8X' && size >= 1 && off + 8 < buf.length) {
        if ((buf[off + 8] & 0x02) !== 0) return true; // animation feature flag
      }
      if (size > buf.length) return false;
      off += 8 + size + (size % 2);
    }
    return false;
  }
  return false;
}

function dimensionsOutOfRange(dims) {
  return (
    dims.width > MAX_DIMENSION || dims.height > MAX_DIMENSION ||
    dims.width < MIN_DIMENSION || dims.height < MIN_DIMENSION ||
    dims.width * dims.height > MAX_PIXELS
  );
}

// --- Concurrency limiter: at most 2 encodes, at most 8 waiting. -----------
let activeEncodes = 0;
const encodeWaiters = [];

function limiterStats() {
  return {
    active: activeEncodes,
    queued: encodeWaiters.length,
    maxConcurrent: MAX_CONCURRENT,
    maxQueue: MAX_QUEUE,
  };
}

/** Introspection for health surfacing/tests; not part of the upload path. */
export function photoLimiterStats() {
  return limiterStats();
}

async function acquireSlot(maxConcurrent, maxQueue) {
  if (activeEncodes < maxConcurrent) {
    activeEncodes += 1;
    return;
  }
  if (encodeWaiters.length >= maxQueue) {
    throw new PhotoError('busy', 'photo processing is busy; retry shortly');
  }
  await new Promise((resolve) => encodeWaiters.push(resolve));
  // Slot handed over by release(): activeEncodes already counts us.
}

function releaseSlot() {
  const next = encodeWaiters.shift();
  if (next) {
    next();
  } else {
    activeEncodes = Math.max(0, activeEncodes - 1);
  }
}

// --- Process execution (timeout + kill), injectable for tests. ------------

function timeoutError(phase, timeoutMs) {
  const err = new PhotoError('timeout', `${phase} timed out after ${timeoutMs}ms`);
  err._hofTimeout = true;
  return err;
}

async function runExec(file, args, { timeoutMs, maxBuffer, execFileFn }) {
  const options = { timeout: timeoutMs, maxBuffer };
  if (execFileFn) {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => execFileFn(file, args, options)),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(timeoutError('process', timeoutMs)), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  return execFileAsync(file, args, {
    ...options,
    killSignal: 'SIGKILL',
    encoding: 'utf8',
  });
}

function isTimeoutErr(err) {
  return (
    err?._hofTimeout === true ||
    err?.code === 'ETIMEDOUT' ||
    err?.killed === true ||
    err?.signal === 'SIGKILL'
  );
}

function isMissingBinary(err) {
  return err?.code === 'ENOENT' || /ENOENT/.test(String(err?.message ?? ''));
}

/**
 * Probe + validate dimensions/codec/frame count BEFORE decoding.
 * Returns the main video stream object from ffprobe JSON.
 */
async function probePhoto(file, { ffprobePath, probeTimeoutMs, execFileFn }) {
  let stdout;
  try {
    ({ stdout } = await runExec(ffprobePath, [
      '-v', 'error',
      // Only local files (SEC-01): hostile playlists must not trigger
      // http:/concat:/sdp: fetches. `-nostdin` is unsupported by
      // ffprobe 6.1, so the whitelist carries the load here.
      '-protocol_whitelist', 'file',
      '-show_entries', 'stream=codec_type,codec_name,width,height,nb_frames,disposition',
      '-show_entries', 'format=format_name',
      '-of', 'json',
      file,
    ], { timeoutMs: probeTimeoutMs, maxBuffer: 4 * 1024 * 1024, execFileFn }));
  } catch (err) {
    if (err instanceof PhotoError) throw err;
    if (isTimeoutErr(err)) throw timeoutError('ffprobe', probeTimeoutMs);
    if (isMissingBinary(err)) {
      throw new PhotoError('decode_failed', 'image probe unavailable', { cause: err });
    }
    throw new PhotoError('decode_failed', 'image could not be probed', { cause: err });
  }

  let probe;
  try {
    probe = JSON.parse(String(stdout ?? ''));
  } catch (err) {
    throw new PhotoError('decode_failed', 'image could not be probed', { cause: err });
  }
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  if (streams.length === 0) {
    throw new PhotoError('decode_failed', 'image could not be probed');
  }
  // EXIF thumbnails arrive as extra attached_pic video streams on camera
  // JPEGs; they are not the picture. Count only main video streams.
  const mainVideos = streams.filter(
    (s) => s?.codec_type === 'video' && s?.disposition?.attached_pic !== 1,
  );
  if (mainVideos.length === 0) {
    throw new PhotoError('bad_type', 'image contains no picture stream');
  }
  if (mainVideos.length > 1) {
    throw new PhotoError('bad_type', 'image contains more than one picture stream');
  }
  const main = mainVideos[0];
  if (main.codec_name === 'apng') {
    throw new PhotoError('animated', 'animated images are not accepted');
  }
  if (!['mjpeg', 'png', 'webp'].includes(main.codec_name)) {
    throw new PhotoError('bad_type', 'unsupported image codec');
  }
  const width = Number(main.width);
  const height = Number(main.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new PhotoError('decode_failed', 'image dimensions could not be determined');
  }
  if (dimensionsOutOfRange({ width, height })) {
    throw new PhotoError('bad_dimensions', 'image dimensions are outside the accepted range');
  }
  const frames = Number(main.nb_frames);
  if (Number.isFinite(frames) && frames > 1) {
    throw new PhotoError('animated', 'animated images are not accepted');
  }
  return main;
}

/**
 * Process one uploaded photo into a safe 512x512 JPEG.
 *
 * Order is deliberate: size cap, magic-byte sniff, polyglot scan, animated
 * and header-dimension pre-checks all run on the raw bytes BEFORE any
 * decoder is invoked, so decompression bombs die as `bad_dimensions`
 * without spending a decode. ffprobe then re-validates codec/dimensions/
 * frame count on the temp file, and only then does ffmpeg decode.
 * EXIF orientation is honoured by ffmpeg's default autorotate (applied
 * to the decoded frame before filters); metadata is then stripped with
 * `-map_metadata -1` + bitexact flags, so the stored JPEG carries no
 * EXIF/GPS/ICC. `-err_detect explode` makes truncated/corrupt inputs
 * fail the encode instead of silently producing a partial picture.
 *
 * @param {Buffer|Uint8Array} input raw uploaded bytes (never a filename)
 * @param {object} [opts]
 * @param {number} [opts.maxBytes=MAX_BYTES] hard input cap, checked first
 * @param {string} [opts.ffmpegPath='ffmpeg']
 * @param {string} [opts.ffprobePath='ffprobe']
 * @param {number} [opts.probeTimeoutMs=3000]
 * @param {number} [opts.encodeTimeoutMs=5000]
 * @param {number} [opts.timeoutMs] overrides both timeouts when set
 * @param {string} [opts.tmpDir=os.tmpdir()] parent for the 0700 temp dir
 * @param {Function} [opts.execFileFn] test injection: (file,args,options)=>Promise<{stdout,stderr}>
 * @param {Function} [opts.spawnFn] alias for execFileFn
 * @param {number} [opts.jpegQuality] mjpeg -q:v value (default 3, ~q80)
 * @param {number} [opts.maxConcurrent=2] limiter override (per call)
 * @param {number} [opts.maxQueue=8] limiter override (per call)
 * @returns {Promise<{jpeg:Buffer, sha256:string, width:512, height:512, bytes:number}>}
 */
export async function processPhoto(input, opts = {}) {
  const options = opts ?? {};
  const maxBytes =
    Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : MAX_BYTES;
  const ffmpegPath = options.ffmpegPath ?? 'ffmpeg';
  const ffprobePath = options.ffprobePath ?? 'ffprobe';
  const probeTimeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : (Number.isFinite(options.probeTimeoutMs) && options.probeTimeoutMs > 0
          ? options.probeTimeoutMs
          : PROBE_TIMEOUT_MS);
  const encodeTimeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : (Number.isFinite(options.encodeTimeoutMs) && options.encodeTimeoutMs > 0
          ? options.encodeTimeoutMs
          : ENCODE_TIMEOUT_MS);
  const execFileFn = options.execFileFn ?? options.spawnFn ?? null;
  const jpegQuality =
    Number.isFinite(options.jpegQuality) && options.jpegQuality >= 1 && options.jpegQuality <= 31
      ? Math.round(options.jpegQuality)
      : 3;
  const maxConcurrent =
    Number.isFinite(options.maxConcurrent) && options.maxConcurrent > 0
      ? Math.floor(options.maxConcurrent)
      : MAX_CONCURRENT;
  const maxQueue =
    Number.isFinite(options.maxQueue) && options.maxQueue >= 0
      ? Math.floor(options.maxQueue)
      : MAX_QUEUE;

  // (1) Size cap BEFORE anything else: no sniffing, no disk, no processes.
  const buf = toBuffer(input);
  if (buf == null) throw new PhotoError('bad_type', 'photo bytes are required');
  if (buf.length === 0) throw new PhotoError('empty', 'photo is empty');
  if (buf.length > maxBytes) {
    throw new PhotoError('too_large', `photo exceeds ${maxBytes} bytes`);
  }

  // (2) Magic-byte sniff: JPEG/PNG/WebP only. SVG/GIF/BMP/TIFF/HEIC/PDF/
  // HTML and anything else die here, whatever the claimed content type.
  const kind = sniffImageType(buf);
  if (!kind) throw new PhotoError('bad_type', 'unsupported image type');

  // (2b) Polyglot scan (see findPolyglotMarker for the reject decision).
  if (findPolyglotMarker(buf)) {
    throw new PhotoError('bad_type', 'unsupported image type');
  }

  // (4a) Animated-container pre-scan, before probe/decode.
  if (isAnimatedContainer(buf, kind)) {
    throw new PhotoError('animated', 'animated images are not accepted');
  }

  // (4b) Header-dimension pre-check (PNG IHDR / JPEG SOF): a bomb header
  // claiming e.g. 60000x60000 dies here without ever reaching a decoder.
  // ffprobe re-validates below; this only rejects egregious headers early.
  const headerDims = kind === 'png' ? pngDimensions(buf) : kind === 'jpeg' ? jpegDimensions(buf) : null;
  if (headerDims && dimensionsOutOfRange(headerDims)) {
    throw new PhotoError('bad_dimensions', 'image dimensions are outside the accepted range');
  }

  // (6) Bounded concurrency: 2 encodes at a time, 8 queued, then `busy`.
  await acquireSlot(maxConcurrent, maxQueue);
  let tempDir = null;
  try {
    // (3) Unguessable temp dir (0700) + files (0600, wx). Names are random
    // UUIDs with an extension from our sniffed kind — never user input.
    const parent = options.tmpDir ?? tmpdir();
    await mkdir(parent, { recursive: true, mode: 0o700 });
    tempDir = await mkdtemp(join(parent, 'hof-photo-'));
    try { await chmod(tempDir, 0o700); } catch { /* mkdtemp is already 0700 */ }
    const inPath = join(tempDir, `${randomUUID()}.${kind === 'jpeg' ? 'jpg' : kind}`);
    const outPath = join(tempDir, `${randomUUID()}.jpg`);
    await writeFile(inPath, buf, { mode: 0o600, flag: 'wx' });

    // (4) ffprobe validation before decoding.
    await probePhoto(inPath, { ffprobePath, probeTimeoutMs, execFileFn });

    // (5) Re-encode: centre-crop to square, scale 512, strip metadata.
    // Default autorotate runs before the filterchain (EXIF orientation
    // honoured, then discarded). `-map 0:v:0` pins the main picture when
    // a camera JPEG also carries an EXIF thumbnail stream.
    const args = [
      '-nostdin', '-y', '-v', 'error',
      '-err_detect', 'explode',
      '-fflags', '+bitexact',
      '-protocol_whitelist', 'file',
      '-i', inPath,
      '-map', '0:v:0',
      '-vf', "crop='min(iw,ih)':'min(iw,ih)',scale=512:512:flags=lanczos,format=yuvj420p",
      '-frames:v', '1',
      '-c:v', 'mjpeg',
      '-q:v', String(jpegQuality),
      '-threads', '1',
      '-map_metadata', '-1',
      '-flags:v', '+bitexact',
      outPath,
    ];
    try {
      await runExec(ffmpegPath, args, {
        timeoutMs: encodeTimeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        execFileFn,
      });
    } catch (err) {
      if (err instanceof PhotoError) throw err;
      if (isTimeoutErr(err)) throw timeoutError('ffmpeg', encodeTimeoutMs);
      if (isMissingBinary(err)) {
        throw new PhotoError('decode_failed', 'image encoder unavailable', { cause: err });
      }
      throw new PhotoError('decode_failed', 'image could not be decoded', { cause: err });
    }

    // Read back + sanity-check the output before handing it to the caller.
    let jpeg;
    try {
      const info = await stat(outPath);
      if (!info.isFile() || info.size === 0) {
        throw new PhotoError('decode_failed', 'image could not be decoded');
      }
      if (info.size > MAX_OUTPUT_BYTES) {
        throw new PhotoError('decode_failed', 're-encoded image is unexpectedly large');
      }
      jpeg = await readFile(outPath);
    } catch (err) {
      if (err instanceof PhotoError) throw err;
      throw new PhotoError('decode_failed', 'image could not be decoded', { cause: err });
    }
    if (sniffImageType(jpeg) !== 'jpeg') {
      throw new PhotoError('decode_failed', 're-encoded image is not a JPEG');
    }
    const outDims = jpegDimensions(jpeg);
    if (!outDims || outDims.width !== OUTPUT_WIDTH || outDims.height !== OUTPUT_HEIGHT) {
      throw new PhotoError('decode_failed', 're-encoded image has unexpected dimensions');
    }

    const sha256 = createHash('sha256').update(jpeg).digest('hex');
    return { jpeg, sha256, width: OUTPUT_WIDTH, height: OUTPUT_HEIGHT, bytes: jpeg.length };
  } finally {
    if (tempDir) {
      try { await rm(tempDir, { recursive: true, force: true }); } catch { /* best effort */ }
    }
    releaseSlot();
  }
}
