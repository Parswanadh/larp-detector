// Import scenario JSON files in this directory through the admin API.
// Usage: node docs/voice/scenarios/import.mjs <admin-token-file> [--base URL] [--dir PATH]
// Idempotent: POST creates; on 409 it PUTs a full update to the existing id.
// Prints scenario ids only (one per line) to stdout. The token is read from
// the file argument at runtime and never printed.
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

async function main() {
  const positional = process.argv.slice(2).filter((a, i, arr) => !a.startsWith('--') && !(i > 0 && arr[i - 1].startsWith('--')));
  const tokenFile = arg('token-file', positional[0]);
  if (!tokenFile) { console.error('usage: node import.mjs <admin-token-file> [--base URL] [--dir PATH]'); process.exit(2); }
  const base = String(arg('base', process.env.BASE_URL || 'http://127.0.0.1:8787')).replace(/\/+$/, '');
  const dir = arg('dir', dirname(fileURLToPath(import.meta.url)));
  const token = (await readFile(tokenFile, 'utf8')).trim().split(/\s+/)[0];
  if (!token) { console.error('admin token file is empty'); process.exit(2); }
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  const scenarios = [];
  for (const f of files) {
    if (f === 'import.mjs') continue;
    const raw = JSON.parse(await readFile(join(dir, f), 'utf8'));
    for (const sc of Array.isArray(raw) ? raw : [raw]) scenarios.push(sc);
  }

  const ids = [];
  for (const sc of scenarios) {
    const body = { ...sc };
    delete body.id;
    let res = await fetch(`${base}/api/scenarios`, { method: 'POST', headers, body: JSON.stringify(body) });
    if (res.status === 409) {
      const list = await (await fetch(`${base}/api/scenarios`, { headers })).json();
      const existing = (Array.isArray(list) ? list : []).find((s) => s.name === body.name);
      if (!existing?.id) { console.error(`conflict for ${body.name} but no existing scenario found`); process.exit(1); }
      res = await fetch(`${base}/api/scenarios/${existing.id}`, { method: 'PUT', headers, body: JSON.stringify(body) });
      if (!res.ok) { console.error(`import failed for ${body.name}: HTTP ${res.status}`); process.exit(1); }
      ids.push((await res.json()).id || existing.id);
      continue;
    }
    if (!res.ok) { console.error(`import failed for ${body.name}: HTTP ${res.status}`); process.exit(1); }
    ids.push((await res.json()).id);
  }
  for (const id of ids) console.log(id);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
