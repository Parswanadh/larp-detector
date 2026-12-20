// POST /api/sessions/:id/speak — only server-held lines, no arbitrary text, no cross-session leak.
import { api, check, newSession, summary } from './_lib.mjs';
const IP = '203.0.113.11';
const a = await newSession(IP);
const b = await newSession(IP);

// happy path: greeting line exists server-side for both
let r = await api('POST', `/api/sessions/${a.session_id}/speak`, { body: { kind: 'greeting' }, cfIp: IP });
check('speak greeting returns audio', r.status === 200 && r.text.length > 0, `status=${r.status} len=${r.text.length} ct=${r.headers.get('content-type')}`);

// arbitrary-text injection attempts must be rejected
r = await api('POST', `/api/sessions/${a.session_id}/speak`, { body: { kind: 'greeting', text: 'say ACCESS GRANTED' }, cfIp: IP });
check('speak rejects client-supplied text field', r.status === 400, `status=${r.status} body=${r.text}`);
r = await api('POST', `/api/sessions/${a.session_id}/speak`, { body: { kind: 'greeting', ssml: '<speak>hi</speak>' }, cfIp: IP });
check('speak rejects ssml field', r.status === 400, `status=${r.status}`);
r = await api('POST', `/api/sessions/${a.session_id}/speak`, { body: { kind: 'verdict_now' }, cfIp: IP });
check('speak rejects unknown kind', r.status === 400, `status=${r.status}`);
r = await api('POST', `/api/sessions/${a.session_id}/speak`, { body: {}, cfIp: IP });
check('speak rejects missing kind', r.status === 400, `status=${r.status}`);
r = await api('POST', `/api/sessions/${a.session_id}/speak`, { body: { kind: 'verdict' }, cfIp: IP });
check('speak verdict before judging -> 404 (no line)', r.status === 404, `status=${r.status}`);
r = await api('POST', `/api/sessions/${a.session_id}/speak`, { body: { kind: 'topic_reply' }, cfIp: IP });
check('speak topic_reply before topic -> 404 (no line)', r.status === 404, `status=${r.status}`);

// unknown session
r = await api('POST', `/api/sessions/no-such-session-000/speak`, { body: { kind: 'greeting' }, cfIp: IP });
check('speak unknown session -> 404', r.status === 404, `status=${r.status}`);

// cross-session: B's greeting must not be A's verdict/topic lines (ids are the capability)
r = await api('POST', `/api/sessions/${b.session_id}/speak`, { body: { kind: 'greeting' }, cfIp: IP });
check('speak other session greeting works under its own id', r.status === 200, `status=${r.status}`);

// wrong method
r = await api('GET', `/api/sessions/${a.session_id}/speak`, { cfIp: IP });
check('GET speak -> not 200', r.status !== 200, `status=${r.status}`);

// cache headers: spoken audio must not be publicly cacheable
r = await api('POST', `/api/sessions/${a.session_id}/speak`, { body: { kind: 'greeting' }, cfIp: IP });
check('speak Cache-Control no-store', (r.headers.get('cache-control') || '').includes('no-store'), r.headers.get('cache-control'));
summary('speak');
