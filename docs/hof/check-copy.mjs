#!/usr/bin/env node
// Validate docs/hof/copy.*.json: identical flattened keys across locales,
// every string non-empty and <= 240 chars, {placeholders} identical per key.
// Usage: node docs/hof/check-copy.mjs [dir]   (default: this file's directory)
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MAX_LEN = 240;

export function flatten(obj, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(obj ?? {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out.set(key, v);
  }
  return out;
}

export function placeholders(str) {
  return [...String(str).matchAll(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g)].map((m) => m[1]).sort().join(',');
}

export function checkCopies(copies) {
  // copies: Map<locale, parsedJson> ; returns array of error strings
  const errors = [];
  const flat = new Map();
  for (const [locale, json] of copies) flat.set(locale, flatten(json));
  const base = flat.get('en');
  if (!base) return ['missing base locale "en"'];
  for (const [locale, m] of flat) {
    for (const [key, val] of m) {
      if (typeof val !== 'string') { errors.push(`${locale}:${key} is not a string`); continue; }
      if (val.length === 0) errors.push(`${locale}:${key} is empty`);
      if (val.length > MAX_LEN) errors.push(`${locale}:${key} is ${val.length} chars (> ${MAX_LEN})`);
      if (locale !== 'en' && base.has(key)) {
        const a = placeholders(base.get(key)), b = placeholders(val);
        if (a !== b) errors.push(`${locale}:${key} placeholders {${b}} != en {${a}}`);
      }
    }
    if (locale === 'en') continue;
    for (const key of base.keys()) if (!m.has(key)) errors.push(`${locale}: missing key ${key}`);
    for (const key of m.keys()) if (!base.has(key)) errors.push(`${locale}: extra key ${key}`);
  }
  return errors;
}

export function loadCopies(dir) {
  const copies = new Map();
  for (const f of readdirSync(dir).filter((f) => /^copy\..+\.json$/.test(f)).sort()) {
    const locale = f.slice('copy.'.length, -'.json'.length);
    copies.set(locale, JSON.parse(readFileSync(join(dir, f), 'utf8')));
  }
  return copies;
}

function main() {
  const dir = process.argv[2] || dirname(fileURLToPath(import.meta.url));
  const copies = loadCopies(dir);
  const errors = checkCopies(copies);
  if (errors.length) {
    console.error(`copy check FAILED (${errors.length}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  const n = flatten(copies.get('en')).size;
  console.log(`copy check OK: ${[...copies.keys()].join(', ')} — ${n} keys each, all strings <= ${MAX_LEN} chars`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
