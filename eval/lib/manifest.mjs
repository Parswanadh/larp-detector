import { readFile } from 'node:fs/promises';

export const LABELS = ['genuine', 'parody', 'edge'];
export const EXPECTED_ACCESS = ['granted', 'denied', 'either'];
export const MAX_CLIP_SECONDS = 150;
export const MAX_TOPIC_CHARS = 60;
const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

export function validateYoutubeUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return 'url is required';
  let u;
  try { u = new URL(value); } catch { return `url is not a valid URL: ${value}`; }
  if (!['http:', 'https:'].includes(u.protocol)) return `url must be http(s): ${value}`;
  if (!YT_HOSTS.has(u.hostname.toLowerCase())) return `url host must be youtube.com or youtu.be: ${value}`;
  return null;
}

export function validateManifestItem(item, idx = 0) {
  const errors = [];
  const at = `item[${idx}]${item && typeof item.id === 'string' ? ` (${item.id})` : ''}`;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return [`${at}: must be an object`];
  if (typeof item.id !== 'string' || !ID_RE.test(item.id)) errors.push(`${at}: id must be a slug ([a-z0-9][a-z0-9_-]*)`);
  const urlErr = validateYoutubeUrl(item.url);
  if (urlErr) errors.push(`${at}: ${urlErr}`);
  if (!Number.isFinite(item.start) || item.start < 0) errors.push(`${at}: start must be a number >= 0`);
  if (!Number.isFinite(item.end)) errors.push(`${at}: end must be a number`);
  if (Number.isFinite(item.start) && Number.isFinite(item.end)) {
    if (item.end <= item.start) errors.push(`${at}: end must be > start`);
    else if (item.end - item.start > MAX_CLIP_SECONDS) errors.push(`${at}: clip length (end-start) must be <= ${MAX_CLIP_SECONDS}s, got ${item.end - item.start}`);
  }
  if (typeof item.topic !== 'string' || !item.topic.trim()) errors.push(`${at}: topic is required`);
  else if (item.topic.trim().length > MAX_TOPIC_CHARS) errors.push(`${at}: topic must be <= ${MAX_TOPIC_CHARS} chars`);
  if (!LABELS.includes(item.label)) errors.push(`${at}: label must be one of ${LABELS.join('|')}`);
  if (!EXPECTED_ACCESS.includes(item.expected_access)) errors.push(`${at}: expected_access must be one of ${EXPECTED_ACCESS.join('|')}`);
  if (item.notes !== undefined && typeof item.notes !== 'string') errors.push(`${at}: notes must be a string`);
  if (item.source !== undefined) {
    if (!item.source || typeof item.source !== 'object' || Array.isArray(item.source)) errors.push(`${at}: source must be an object`);
    else {
      for (const k of ['title', 'channel', 'license']) if (item.source[k] !== undefined && item.source[k] !== null && typeof item.source[k] !== 'string') errors.push(`${at}: source.${k} must be a string`);
      if (item.source.duration_s !== undefined && item.source.duration_s !== null && !Number.isFinite(item.source.duration_s)) errors.push(`${at}: source.duration_s must be a number`);
    }
  }
  return errors;
}

export function validateManifest(data, { sourceName = 'manifest' } = {}) {
  if (!Array.isArray(data)) throw new Error(`${sourceName}: manifest must be a JSON array`);
  const errors = [];
  data.forEach((item, i) => errors.push(...validateManifestItem(item, i).map((e) => `${sourceName}: ${e}`)));
  const seen = new Set();
  for (const item of data) {
    if (item && typeof item.id === 'string') {
      if (seen.has(item.id)) errors.push(`${sourceName}: duplicate id "${item.id}"`);
      seen.add(item.id);
    }
  }
  if (errors.length) throw new Error(`Invalid manifest ${sourceName}:\n` + errors.map((e) => ` - ${e}`).join('\n'));
  return data;
}

export async function loadManifests(files, { dedupeAcrossFiles = true } = {}) {
  const all = [];
  const seen = new Map();
  for (const file of files || []) {
    const raw = await readFile(file, 'utf8');
    let data;
    try { data = JSON.parse(raw); } catch (e) { throw new Error(`${file}: invalid JSON: ${e.message}`); }
    validateManifest(data, { sourceName: file });
    for (const item of data) {
      if (seen.has(item.id)) {
        if (dedupeAcrossFiles) throw new Error(`duplicate manifest id "${item.id}" in ${file} (already in ${seen.get(item.id)})`);
        continue;
      }
      seen.set(item.id, file);
      all.push(item);
    }
  }
  return all;
}

export function clipDuration(item) {
  return Math.max(0, (Number(item?.end) || 0) - (Number(item?.start) || 0));
}
