// Shared helpers for sec-voice PoCs. Base URL = argv[2] || BASE_URL || http://127.0.0.1:8821
import http from 'node:http';

export const BASE = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:8821';
export const TOKEN = process.env.SV_ADMIN_TOKEN || 'poc-admin-token-8821';
let failures = 0, total = 0;
export function check(name, ok, evidence = '') {
  total++;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${evidence ? ' :: ' + String(evidence).slice(0, 300) : ''}`);
}
export function summary(label) {
  console.log(`--- ${label}: ${total - failures}/${total} PASS (${failures} FAIL)`);
  if (failures) process.exitCode = 1;
}
// Raw-path request (no URL normalisation: fetch would collapse .. / encode for us).
export function raw(method, path, { headers = {}, body = null, base = BASE } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request({ host: u.hostname, port: u.port, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}
export async function api(method, path, { body, token = null, headers = {}, cfIp = null } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (cfIp) h['CF-Connecting-IP'] = cfIp;
  let payload;
  if (body !== undefined) { payload = JSON.stringify(body); h['Content-Type'] = 'application/json'; }
  const res = await fetch(BASE + path, { method, headers: h, body: payload });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}
export async function newSession(cfIp) {
  const r = await api('POST', '/api/sessions', { body: {}, cfIp });
  if (r.status !== 201) throw new Error(`session create ${r.status} ${r.text}`);
  return r.json;
}
