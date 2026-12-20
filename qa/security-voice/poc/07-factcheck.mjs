// POST /api/sessions/:id/factcheck — present only in feat/live-server. On main it must 404.
// If present: shape checks, stored-topic-not-client-topic, degraded behaviour is unit-covered on the branch.
import { api, check, newSession, summary } from './_lib.mjs';
const IP = '203.0.113.13';
const s = await newSession(IP);
let r = await api('POST', `/api/sessions/${s.session_id}/factcheck`, { body: { text: 'The earth is flat and the moon is cheese', seq: 0 }, cfIp: IP });
if (r.status === 404) {
  console.log('SKIP endpoint absent in this build (main) — branch unit results in 05-cue-sanitize.mjs via SV_FACTCHECK_PATH');
  check('factcheck absent on main -> 404 (no half-shipped surface)', r.status === 404, `status=${r.status}`);
  summary('factcheck'); process.exit(0);
}
check('factcheck responds 200 shape', r.status === 200 && 'cue' in (r.json || {}) && 'degraded' in (r.json || {}), `status=${r.status} body=${r.text.slice(0, 200)}`);
r = await api('POST', `/api/sessions/${s.session_id}/factcheck`, { body: { text: 'short', seq: 0 }, cfIp: IP });
check('factcheck text <8 chars -> 400', r.status === 400, `status=${r.status}`);
r = await api('POST', `/api/sessions/${s.session_id}/factcheck`, { body: { text: 'x'.repeat(601), seq: 0 }, cfIp: IP });
check('factcheck text >600 chars -> 400', r.status === 400, `status=${r.status}`);
r = await api('POST', `/api/sessions/${s.session_id}/factcheck`, { body: { text: 'valid length text here', seq: -1 }, cfIp: IP });
check('factcheck bad seq -> 400', r.status === 400, `status=${r.status}`);
r = await api('POST', `/api/sessions/no-such-session-000/factcheck`, { body: { text: 'valid length text here', seq: 0 }, cfIp: IP });
check('factcheck unknown session -> 404', r.status === 404, `status=${r.status}`);
summary('factcheck');
