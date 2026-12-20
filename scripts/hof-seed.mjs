// scripts/hof-seed.mjs — seed/purge Hall of Fame demo entries (synthetic only).
// Usage: node scripts/hof-seed.mjs --base http://127.0.0.1:8835 --count 12 [--purge]
//          [--admin-token-file /path/token] [--no-photo]
// Prefers POST /api/admin/hof/seed; falls back to player endpoints with fixture
// sessions (fake-only hook /__hof_test__/sessions when present) + procedural
// avatar PNG uploads. Token is read from file, never printed. Deterministic.
import { readFile } from 'node:fs/promises';
import { makeProceduralAvatar } from '../qa/hof/fixtures.mjs';

export function parseArgs(argv = process.argv.slice(2)) {
  const a = { base: process.env.HOF_BASE_URL || 'http://127.0.0.1:8835', count: 12, purge: false, photo: true, adminTokenFile: null, adminToken: process.env.HOF_ADMIN_TOKEN || null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--base') a.base = argv[++i];
    else if (k === '--count') a.count = Number(argv[++i]);
    else if (k === '--purge') a.purge = true;
    else if (k === '--no-photo') a.photo = false;
    else if (k === '--admin-token-file') a.adminTokenFile = argv[++i];
    else if (k.startsWith('--base=')) a.base = k.slice(7);
    else if (k.startsWith('--count=')) a.count = Number(k.slice(8));
  }
  a.base = String(a.base).replace(/\/$/, '');
  if (!Number.isInteger(a.count) || a.count < 1 || a.count > 500) a.count = 12;
  return a;
}
async function j(method, base, path, { body, headers = {}, raw } = {}) {
  const res = await fetch(base + path, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text };
}
export async function seedViaAdmin(base, token, count) {
  return j('POST', base, '/api/admin/hof/seed', { body: { count }, headers: { Authorization: 'Bearer ' + token } });
}
export async function purgeViaAdmin(base, token) {
  return j('DELETE', base, '/api/admin/hof/seed', { headers: { Authorization: 'Bearer ' + token } });
}
/** Player-endpoint fallback. Returns {created, failed, ids} — honest counts. */
export async function seedViaPlayer(base, count, { photo = true, fetchImpl = null } = {}) {
  const req = fetchImpl || (async (method, path, opts) => j(method, base, path, opts));
  let created = 0, failed = 0; const ids = [];
  const names = ['Priya', 'Marco', 'Aisha', 'Kenji', 'Lena', 'Omar', 'Sofia', 'Diego', 'Yuki', 'Fatima', 'Ivan', 'Mei'];
  for (let i = 0; i < count; i++) {
    const score = Math.max(66, 99 - i);
    const sess = await req('POST', '/__hof_test__/sessions', { body: { access: 'granted', score, required: 50, decision_reason: 'score' } });
    if (sess.status !== 200 && sess.status !== 201) {
      // No fixture hook: a fresh real session is not eligible without a judged
      // granted result, so we cannot honestly seed via player endpoints.
      failed++; continue;
    }
    const name = names[i % names.length];
    await req('PUT', '/api/sessions/' + sess.json.session_id + '/player', { body: { name } }).catch(() => {});
    const entry = await req('POST', '/api/hof/entries', { body: { session_id: sess.json.session_id, claim: sess.json.claim, display_name: name + ' (demo)', consent: { display: true, photo, age18: photo } } });
    if (entry.status !== 201) { failed++; continue; }
    created++; ids.push(entry.json.entry_id);
    if (photo) {
      const png = makeProceduralAvatar('hof-seed-' + i + '-' + name);
      await req('POST', '/api/hof/entries/' + entry.json.entry_id + '/photo', { raw: png, headers: { 'Content-Type': 'image/png', 'X-Owner-Token': entry.json.owner_token } }).catch(() => {});
    }
  }
  return { created, failed, ids };
}
async function main() {
  const a = parseArgs();
  let token = a.adminToken;
  if (!token && a.adminTokenFile) token = (await readFile(a.adminTokenFile, 'utf8')).trim();
  if (a.purge) {
    if (!token) { console.error('error: --purge needs --admin-token-file (or HOF_ADMIN_TOKEN)'); process.exit(2); }
    const r = await purgeViaAdmin(a.base, token);
    console.log(`purge seed: HTTP ${r.status} ${r.text.slice(0, 200)}`);
    if (r.status >= 400) process.exit(1);
    return;
  }
  if (token) {
    const r = await seedViaAdmin(a.base, token, a.count);
    if (r.status === 200 || r.status === 201) { console.log(`seeded ${r.json?.seeded ?? a.count} demo entries via admin endpoint (HTTP ${r.status})`); return; }
    console.log(`admin seed endpoint HTTP ${r.status} — falling back to player endpoints`);
  }
  const res = await seedViaPlayer(a.base, a.count, { photo: a.photo });
  console.log(`seed via player endpoints: created=${res.created} failed=${res.failed} (procedural avatars, synthetic only)`);
  if (res.created === 0) { console.error('error: no entries created (server may have HOF_ENABLED=0, no fixture hook, or no admin seed endpoint)'); process.exit(1); }
}
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error('hof-seed failed:', e.message); process.exit(1); });
}
