// Tiny standalone stub for POST /api/sessions/:id/factcheck (CONTRACT v1).
// Used only when the real live-server endpoint has not landed: run on its own
// port for curl-level contract checks, or use STUB_FACTCHECK=1 in e2e.mjs
// (Playwright route interception, same response shape).
// Run: node qa/frontend/live/stub-factcheck.mjs [port=8827]
import { createServer } from 'node:http';

const port = Number(process.argv[2] || 8827);
const server = createServer(async (req, res) => {
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (req.method !== 'POST' || !/\/api\/sessions\/[^/]+\/factcheck$/.test(req.url || '')) return json(404, { error: 'not_found' });
  let raw = '';
  for await (const c of req) raw += c;
  let body = {};
  try { body = JSON.parse(raw || '{}'); } catch { return json(400, { error: 'validation_failed' }); }
  const text = String(body.text || '');
  if (text.length < 8 || text.length > 600 || !Number.isInteger(body.seq)) return json(400, { error: 'validation_failed' });
  const wrong = /1850|brother/i.test(text);
  return json(200, wrong
    ? { seq: body.seq, checks: [{ claim: text.slice(0, 80), verdict: 'wrong', correction: 'The Eiffel Tower opened in 1889.', confidence: 0.95 }], interject: true, kind: 'challenge', cue: '[LIVE-CHECK:challenge] The player just claimed the tower finished in 1850. The true fact: it opened in 1889. React as the bouncer in ONE playful line, 15 words max, push back and hint at 1889; then stop.', latency_ms: 250, degraded: false }
    : { seq: body.seq, checks: [], interject: false, kind: null, cue: null, latency_ms: 180, degraded: false });
});
server.listen(port, '127.0.0.1', () => console.log(`stub-factcheck on ${port}`));
