import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateManifestItem, validateYoutubeUrl } from './manifest.mjs';

const realExecFile = promisify(execFile);
export const defaultExec = (cmd, args, opts = {}) => realExecFile(cmd, args, { maxBuffer: 10 * 1024 * 1024, ...opts });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseFetchArgs(argv = []) {
  const opts = { manifests: [], out: 'data/eval', ytDlp: 'yt-dlp', limit: null, force: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`); return argv[++i]; };
    if (a === '--manifest') {
      // one or more files until next flag
      let got = false;
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { opts.manifests.push(argv[++i]); got = true; }
      if (!got) throw new Error('missing value for --manifest');
    } else if (a === '--out') opts.out = next();
    else if (a === '--yt-dlp') opts.ytDlp = next();
    else if (a === '--limit') { opts.limit = Number(next()); if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new Error('--limit must be a positive integer'); }
    else if (a === '--force') opts.force = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument: ${a} (try --help)`);
  }
  return opts;
}

export function sectionRange(item) { return `*${item.start}-${item.end}`; }

export function buildYtDlpDownloadArgs(item, outTemplate) {
  return [
    '--js-runtimes', 'node',
    '--download-sections', sectionRange(item),
    '-x', '--audio-format', 'opus',
    '-f', 'bestaudio',
    '--no-playlist', '--no-update',
    '-o', outTemplate,
    item.url,
  ];
}

export function buildYtDlpMetaArgs(item) {
  return ['--js-runtimes', 'node', '--no-playlist', '--no-update', '--dump-json', '--no-download', item.url];
}

export function buildFfmpegArgs(src, dest) {
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '32k', dest];
}

const UNAVAILABLE_PATTERNS = [
  [/video unavailable|not available|has been removed|private video/i, 'unavailable/private'],
  [/sign in to confirm your age|age.?restricted|age-gated/i, 'age-gated'],
  [/not available in your country|geo|blocked/i, 'geo-blocked'],
  [/too many requests|rate.?limit|429/i, 'rate-limited'],
  [/this video is unavailable/i, 'unavailable'],
  [/copyright/i, 'copyright-blocked'],
];

export function classifyYtDlpError(text) {
  const t = String(text || '');
  for (const [re, reason] of UNAVAILABLE_PATTERNS) if (re.test(t)) return { status: 'unavailable', reason };
  return { status: 'failed', reason: 'yt-dlp failed' };
}

async function fileNonEmpty(p) { try { return (await stat(p)).size > 0; } catch { return false; } }

async function execCapture(execImpl, cmd, args) {
  try {
    const r = await execImpl(cmd, args);
    return { ok: true, stdout: r?.stdout ?? '', stderr: r?.stderr ?? '' };
  } catch (e) {
    return { ok: false, stdout: e.stdout ?? '', stderr: `${e.stderr ?? ''}${e.message ? `\n${e.message}` : ''}`, error: e };
  }
}

async function fetchMeta(item, { ytDlp, execImpl }) {
  const r = await execCapture(execImpl, ytDlp, buildYtDlpMetaArgs(item));
  if (!r.ok) return null;
  try {
    const d = JSON.parse(String(r.stdout).trim());
    return {
      title: d.title ?? item.source?.title ?? null,
      channel: d.channel ?? d.uploader ?? item.source?.channel ?? null,
      license: d.license ?? item.source?.license ?? null,
      duration_s: d.duration ?? item.source?.duration_s ?? null,
      availability: d.availability ?? null,
    };
  } catch { return null; }
}

async function findDownloaded(audioDir, id) {
  const entries = await readdir(audioDir).catch(() => []);
  const matches = entries.filter((f) => f.startsWith(`${id}.`) && !f.endsWith('.norm.webm') && f !== `${id}.webm.tmp`);
  // Prefer a non-webm source if present (ffmpeg would overwrite its own input otherwise handled via norm tmp anyway)
  return matches.map((f) => path.join(audioDir, f));
}

/**
 * Fetch one manifest item. Never throws for download problems; returns a record
 * and always writes meta/<id>.json (unless opts.writeMeta === false).
 * opts: {outDir, ytDlp, execImpl, ffmpeg (bin name), force, sleepImpl, delayMs}
 */
export async function fetchOne(item, opts = {}) {
  const outDir = opts.outDir || 'data/eval';
  const audioDir = path.join(outDir, 'audio');
  const metaDir = path.join(outDir, 'meta');
  const dest = path.join(audioDir, `${item.id}.webm`);
  const metaPath = path.join(metaDir, `${item.id}.json`);
  const execImpl = opts.execImpl || defaultExec;
  const ffmpegBin = opts.ffmpeg || 'ffmpeg';
  const ytDlp = opts.ytDlp || 'yt-dlp';
  await mkdir(audioDir, { recursive: true });
  await mkdir(metaDir, { recursive: true });

  const base = { id: item.id, url: item.url, start: item.start, end: item.end, topic: item.topic, label: item.label, expected_access: item.expected_access };

  const urlErr = validateYoutubeUrl(item.url);
  const itemErrs = validateManifestItem(item);
  if (itemErrs.length) {
    const rec = { ...base, status: 'unavailable', reason: 'invalid manifest item', detail: itemErrs.join('; '), audio: null, meta: null, cached: false };
    await writeFile(metaPath, JSON.stringify({ ...rec, manifest_source: item.source ?? null }, null, 2) + '\n').catch(() => {});
    return rec;
  }
  if (urlErr) {
    const rec = { ...base, status: 'unavailable', reason: 'invalid url', detail: urlErr, audio: null, meta: null, cached: false };
    await writeFile(metaPath, JSON.stringify(rec, null, 2) + '\n').catch(() => {});
    return rec;
  }

  if (!opts.force && (await fileNonEmpty(dest))) {
    let meta = null;
    try { meta = JSON.parse(await readFile(metaPath, 'utf8')); } catch { meta = null; }
    if (meta && meta.status && meta.status !== 'ok') meta = null; // stale unavailable record from a failed attempt
    if (!meta) {
      const fetched = await fetchMeta(item, { ytDlp, execImpl }).catch(() => null);
      meta = fetched || { title: item.source?.title ?? null, channel: item.source?.channel ?? null, license: item.source?.license ?? null, duration_s: item.source?.duration_s ?? null, availability: null };
      await writeFile(metaPath, JSON.stringify({ id: item.id, source: meta, manifest_source: item.source ?? null }, null, 2) + '\n').catch(() => {});
    }
    return { ...base, status: 'ok', reason: null, audio: dest, meta: metaPath, cached: true, source: meta?.source ?? meta };
  }

  const outTemplate = path.join(audioDir, `${item.id}.%(ext)s`);
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await (opts.sleepImpl || sleep)(opts.retryDelayMs ?? 1000);
    // Clean partials from a previous failed attempt (only this id's files)
    const dl = await execCapture(execImpl, ytDlp, buildYtDlpDownloadArgs(item, outTemplate));
    if (dl.ok) {
      const candidates = await findDownloaded(audioDir, item.id);
      const src = candidates.find((c) => path.resolve(c) !== path.resolve(dest)) || candidates[0] || dest;
      if (!(await fileNonEmpty(src))) {
        last = { status: 'failed', reason: 'download produced no file', stderr: dl.stderr };
        continue;
      }
      const normTmp = path.join(audioDir, `${item.id}.norm.webm`);
      const ff = await execCapture(execImpl, ffmpegBin, buildFfmpegArgs(src, normTmp));
      if (!ff.ok || !(await fileNonEmpty(normTmp))) {
        last = { status: 'failed', reason: 'ffmpeg normalisation failed', stderr: ff.stderr };
        continue;
      }
      await rename(normTmp, dest);
      if (path.resolve(src) !== path.resolve(dest) && existsSync(src)) await unlink(src).catch(() => {});
      const fetchedMeta = await fetchMeta(item, { ytDlp, execImpl }).catch(() => null);
      const source = fetchedMeta || { title: item.source?.title ?? null, channel: item.source?.channel ?? null, license: item.source?.license ?? null, duration_s: item.source?.duration_s ?? null, availability: null };
      const rec = { ...base, status: 'ok', reason: null, audio: dest, meta: metaPath, cached: false, source };
      await writeFile(metaPath, JSON.stringify({ id: item.id, source, manifest_source: item.source ?? null, clip: { start: item.start, end: item.end, duration_s: item.end - item.start } }, null, 2) + '\n');
      return rec;
    }
    last = { ...classifyYtDlpError(`${dl.stderr}\n${dl.stdout}`), stderr: dl.stderr };
  }

  const rec = {
    ...base, status: last?.status || 'failed', reason: last?.reason || 'yt-dlp failed',
    detail: String(last?.stderr || '').slice(-2000), audio: null, meta: metaPath, cached: false,
    source: item.source ?? null,
  };
  await writeFile(metaPath, JSON.stringify({ id: item.id, status: rec.status, reason: rec.reason, detail: rec.detail, manifest_source: item.source ?? null }, null, 2) + '\n').catch(() => {});
  return rec;
}

export async function fetchManifest(items, opts = {}) {
  const list = opts.limit ? items.slice(0, opts.limit) : items;
  const records = [];
  const sleepImpl = opts.sleepImpl || sleep;
  for (let i = 0; i < list.length; i++) {
    records.push(await fetchOne(list[i], opts));
    if (i < list.length - 1) await sleepImpl(opts.delayMs ?? 1000);
  }
  return records;
}
