// Cost-abuse surfaces: admin brute-force (no lockout?), CF-Connecting-IP bucket rotation from a
// loopback peer (the tunnel shape), and CORS-anywhere session creation from a foreign origin.
import { api, check, newSession, raw, summary, TOKEN } from './_lib.mjs';

// 1) Admin auth failures: 60 wrong tokens, expect lockout/429 if defended.
let statuses = new Set();
let unexpected = 0;
for (let i = 0; i < 60; i++) {
  const r = await api('GET', '/api/settings', { token: `wrong-token-${i}` });
  statuses.add(r.status);
  if (r.status !== 401) unexpected++;
}
check('[VULN?] admin brute force: 60 wrong tokens, never 429/locked out', statuses.size === 1 && statuses.has(401) && unexpected === 0,
  `statuses=${[...statuses].join(',')} (expected: 401s then 429 if throttled)`);
const rOk = await api('GET', '/api/settings', { token: TOKEN });
check('control: correct admin token still works after failures', rOk.status === 200, `status=${rOk.status}`);
const rRules = await api('GET', '/api/rules', { token: 'wrong-token-rules' });
check('rules API wrong token -> 401 (no oracle leak)', rRules.status === 401 && !/rules|rubric/i.test(rRules.text), `status=${rRules.status}`);

// 2) Per-IP expensive bucket (20/min default) vs rotated CF-Connecting-IP from loopback peer.
let okNoCf = 0, limited = false;
for (let i = 0; i < 25; i++) {
  const s = await newSession(null).catch(() => null);
  if (!s) break;
  const rr = await api('POST', `/api/sessions/${s.session_id}/realtime`, {});
  if (rr.status === 200) okNoCf++;
  if (rr.status === 429) limited = true;
}
check('no CF header: expensive bucket eventually 429s mints', limited || okNoCf >= 20, `ok=${okNoCf} limited=${limited} (note: prior PoCs may have consumed bucket)`);
let okRotated = 0;
for (let i = 0; i < 25; i++) {
  const cf = `203.0.113.${100 + i}`;
  const s = await newSession(cf).catch(() => null);
  if (!s) break;
  const rr = await api('POST', `/api/sessions/${s.session_id}/realtime`, { cfIp: cf });
  if (rr.status === 200) okRotated++;
}
check('[VULN-if-loopback-reachable] rotated CF-Connecting-IP gives fresh bucket each time (>20 mints/min)', okRotated <= 20,
  `okRotated=${okRotated}/25 (trusted because peer is loopback = tunnel; CF edge overwrites this header in prod, but any local/direct origin access bypasses)`);

// 3) CORS: foreign origin can drive public flows (cost burn from victim browsers).
let pre = await raw('OPTIONS', '/api/sessions', { headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
check('[VULN?] CORS preflight from evil origin gets ACAO *', pre.headers['access-control-allow-origin'] === '*', `acao=${pre.headers['access-control-allow-origin']} acah=${pre.headers['access-control-allow-headers']}`);
let simple = await fetch(new URL('/api/sessions', process.argv[2] || 'http://127.0.0.1:8821').href, {
  method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' }, body: '{}',
});
check('[VULN?] simple-request (text/plain, no preflight) foreign-origin session create succeeds', simple.status === 201, `status=${simple.status}`);
summary('costs');
