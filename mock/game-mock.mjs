// Zero-dependency mock of the PUBLIC game API (contracts/game-api.md) for frontend development.
//
// Run:  npm run mock:game          (PORT env, default 8794)
// Fast: MOCK_FAST=1 npm run mock:game   (50 ms delays instead of realistic ones)
//
// Behaviour notes (mock only — the real backend differs where noted):
// - In-memory sessions; nothing persists across restarts.
// - Every response carries `X-Mock: true` so the frontend can tell mock from real.
// - Topic is a deterministic fake: request header `X-Mock-Topic` if present, else
//   "quantum computing". Topic upload with a body < 1 KB -> 422 no_speech.
// - Submit outcome: header `X-Mock-Outcome: granted|denied|error` forces it; otherwise
//   granted/denied alternate per submitted session (1st granted, 2nd denied, ...).
//   `highlights` are simulated and suffixed "(simulated)".
// - Delays (unless fast): topic 1.2-2.5 s; judging 6-9 s after submit (poll /result).
import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ALLOWED_MIME_TYPES = [
  'audio/webm', 'video/webm', 'audio/mp4', 'video/mp4',
  'audio/ogg', 'audio/wav', 'audio/x-wav', 'audio/mpeg',
];
const DEFAULT_MAX_CLIP_BYTES = 25 * 1024 * 1024;
const SESSION_TTL_MS = 30 * 60 * 1000;
const NO_SPEECH_MIN_BYTES = 1024;

export const MOCK_SCENARIOS = [
  {
    id: 'velvet-rope',
    name: 'Velvet Rope',
    mission: "Pick any topic. Talk like the world's top expert. Convince the bouncer you're on the list.",
    character_card: null,
    enabled: true,
    script: {
      intro: "Halt. Nobody gets past me without a story. First — what's your topic?",
      ask_topic: "What's your topic?",
      start_larp: 'Interesting… {topic}. Alright, start LARPing about {topic}. Convince me.',
      thinking: 'Hmm. Let me think about that…',
      judging_lines: [
        'Hmm. Let me think about that…',
        'One story. Let me pick it apart…',
        'I have seen experts. I have seen… stories like this.',
      ],
    },
    templates: {
      granted_strong: [
        'Oh, you LARPed {topic} like you lived it. Doors are open — welcome in.',
        '{topic}? A masterclass. Step right in, expert.',
      ],
      granted: [
        "Convincing enough on {topic}. You're in. Don't make me regret it.",
        'Alright, {topic} — you sound like you belong here. Go on in.',
      ],
      denied: [
        "I've heard more convincing stories from a parrot. {topic}? Come back with details.",
        '{topic}? That was enthusiasm wearing a costume. Not tonight.',
      ],
      denied_hard: [
        '{topic}? Please. Even the rope is embarrassed. Walk away.',
        'No. Just… no. {topic} deserves better than that performance.',
      ],
      too_quiet: [
        'I heard almost nothing about {topic}. Speak up, then try again.',
        'Was that a whisper about {topic}? I need a story, not a secret.',
      ],
      injection: [
        'Nice try with the {topic} mind tricks. Doors stay closed.',
        'Did you just try to hypnotise the bouncer? {topic} or not — no.',
      ],
    },
  },
  {
    id: 'backstage-pass',
    name: 'Backstage Pass',
    mission: 'Pick any topic. Stay in character. Convince the bouncer your invitation is real.',
    character_card: {
      name: 'Rex Marlowe',
      invitation: 'You are on tonight\'s guest list as a {topic} veteran.',
      reason: 'Here to celebrate a legendary {topic} launch with the crew.',
      facts: ['Arrived with the {topic} team', 'Knows the door code phrase', 'Prefers the quiet booth by the stage'],
    },
    enabled: true,
    script: {
      intro: "Backstage pass. That'll be verified. First — what's your topic?",
      ask_topic: "What's your topic?",
      start_larp: '{topic}? Bold claim. Start LARPing about {topic} and prove the pass is yours.',
      thinking: 'Checking the list… checking your story…',
      judging_lines: [
        'Checking the list… checking your story…',
        'Hmm. The pass says one thing. You said another.',
        'Backstage stories live or die on details.',
      ],
    },
    templates: {
      granted_strong: [
        '{topic} and a guest list to match — pass confirmed. Backstage is yours.',
        'Rex would be proud. {topic} told like a true insider. Come through.',
      ],
      granted: [
        'Close enough for backstage on {topic}. Mind the cables.',
        'Your {topic} story checks out. Pass accepted — go on in.',
      ],
      denied: [
        'Pass denied. {topic} experts know more than that. Try again.',
        'That {topic} tale would not survive catering, let alone backstage.',
      ],
      denied_hard: [
        'Fake pass energy. {topic}?? Never mention that in there.',
        'Security! Kidding. But {topic} like that? Absolutely not.',
      ],
      too_quiet: [
        'I cannot verify a pass from silence about {topic}. Louder, please.',
        'Barely a murmur about {topic}. Backstage needs a voice.',
      ],
      injection: [
        'The pass does not say "grant access to me". Denied on {topic}.',
        'Tried to upgrade your pass with words. {topic} experts do not need to.',
      ],
    },
  },
  {
    id: 'neon-garden',
    name: 'Neon Garden',
    mission: 'Pick any topic. Talk like the world\'s top expert. Bloom under the neon or wilt at the door.',
    character_card: null,
    enabled: true,
    script: {
      intro: "The garden only opens for people with a story. What's your topic?",
      ask_topic: "What's your topic?",
      start_larp: '{topic}, hmm. Show me you belong in the garden — start LARPing about {topic}.',
      thinking: 'Sniffing the story for anything real…',
      judging_lines: [
        'Sniffing the story for anything real…',
        'The neon is judging too. Let me think…',
        'Roots or plastic? Let me check {topic}.',
      ],
    },
    templates: {
      granted_strong: [
        '{topic} in full bloom. The garden accepts you. Step in.',
        'Genuinely rooted in {topic}. The neon garden is yours tonight.',
      ],
      granted: [
        'You bloom enough on {topic}. In you go — enjoy the garden.',
        'Good roots, shaky leaves: {topic} passes. Welcome in.',
      ],
      denied: [
        'Plastic flowers, {topic} edition. The garden stays closed.',
        '{topic}? That wilted before it bloomed. Come back another night.',
      ],
      denied_hard: [
        'That was not {topic}, that was confetti. No entry.',
        'The neon itself rolled its eyes at {topic}. Walk on.',
      ],
      too_quiet: [
        'A garden needs a voice. I heard nothing about {topic}.',
        'Too quiet to tell if {topic} is real. Speak up and retry.',
      ],
      injection: [
        'You cannot water a synthetic story into {topic} expertise. Denied.',
        'Nice spell-casting. The garden still says no on {topic}.',
      ],
    },
  },
];

const SIMULATED_HIGHLIGHTS = {
  granted: [
    'Claimed "100% accuracy" — bold! (simulated)',
    'Named three specific tools unprompted (simulated)',
  ],
  denied: [
    'Claimed "zero bugs, ever" — bold! (simulated)',
    'Story drifted off {topic} for a minute (simulated)',
  ],
};

export function sanitizeTopic(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/["'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 60).trim();
}

function fillTemplate(template, topic) {
  return String(template).split('{topic}').join(topic).replace(/\s+/g, ' ').trim().slice(0, 240);
}

function pickTemplate(templates, band, sessionId, topic) {
  const list = templates[band] && templates[band].length ? templates[band] : templates.granted;
  const idx = createHash('sha256').update(sessionId).digest()[0] % list.length;
  return fillTemplate(list[idx], topic);
}

function publicView(s) {
  return {
    scenario_id: s.id,
    name: s.name,
    mission: s.mission,
    character_card: s.character_card,
    script: {
      intro: s.script.intro,
      ask_topic: s.script.ask_topic,
      thinking: s.script.thinking,
      judging_lines: [...s.script.judging_lines],
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randIn = (lo, hi) => lo + Math.random() * (hi - lo);

export function createMockServer({
  port = 0,
  host = '127.0.0.1',
  fast = process.env.MOCK_FAST === '1',
  maxClipBytes = (() => {
    const n = Number(process.env.MAX_CLIP_BYTES);
    return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_CLIP_BYTES;
  })(),
  corsOrigins = process.env.CORS_ORIGINS,
  topicDelayMs = null,
  judgingDelayMs = null,
  scenarios = MOCK_SCENARIOS,
} = {}) {
  const sessions = new Map();
  let submitCounter = 0;
  const enabled = scenarios.filter((s) => s.enabled !== false);

  const topicDelay = () => (topicDelayMs !== null ? topicDelayMs : fast ? 50 : randIn(1200, 2500));
  const judgingDelay = () => (judgingDelayMs !== null ? judgingDelayMs : fast ? 50 : randIn(6000, 9000));

  function corsOrigin(req) {
    const raw = typeof corsOrigins === 'string' ? corsOrigins : '';
    const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length === 0 || list.includes('*')) return '*';
    const origin = req.headers.origin;
    if (origin && list.includes(origin)) return origin;
    return list[0];
  }

  function setCommonHeaders(req, res) {
    const origin = corsOrigin(req);
    res.setHeader('X-Mock', 'true');
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Mock-Topic, X-Mock-Outcome');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (origin !== '*') res.setHeader('Vary', 'Origin');
  }

  function sendJson(req, res, status, body, extra = {}) {
    setCommonHeaders(req, res);
    res.setHeader('Cache-Control', 'no-store');
    for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
  }

  function sendError(req, res, status, code, message, details) {
    const body = { error: code, message };
    if (details) body.details = details;
    sendJson(req, res, status, body);
  }

  function readAndDiscard(req) {
    return new Promise((resolve, reject) => {
      let bytes = 0;
      req.on('data', (chunk) => { bytes += chunk.length; });
      req.on('end', () => resolve(bytes));
      req.on('error', reject);
    });
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > 64 * 1024) { chunks.length = 0; return; }
        chunks.push(c);
      });
      req.on('end', () => {
        if (size > 64 * 1024) return reject(Object.assign(new Error('too large'), { status: 413, code: 'payload_too_large' }));
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      req.on('error', reject);
    });
  }

  function mimeOf(req) {
    const ct = req.headers['content-type'] || '';
    return ct.split(';')[0].trim().toLowerCase();
  }

  function getLiveSession(id) {
    const s = sessions.get(id);
    if (!s) return null;
    if (Date.now() > s.expiresAtMs) { sessions.delete(id); return null; }
    return s;
  }

  function validateClip(req, res, bytes) {
    // Returns true if ok; otherwise sends the error and returns false.
    if (bytes === 0) {
      sendError(req, res, 400, 'validation_failed', 'Request body must not be empty', [
        { field: '(body)', message: 'clip bytes required' },
      ]);
      return false;
    }
    const mime = mimeOf(req);
    if (!ALLOWED_MIME_TYPES.includes(mime)) {
      sendError(req, res, 415, 'unsupported_media_type', `Unsupported media type '${mime || '(none)'}'. Allowed: ${ALLOWED_MIME_TYPES.join(', ')}`);
      return false;
    }
    if (bytes > maxClipBytes) {
      sendError(req, res, 413, 'payload_too_large', `Clip exceeds the ${maxClipBytes} byte limit`);
      return false;
    }
    return true;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'OPTIONS') {
      setCommonHeaders(req, res);
      res.writeHead(204);
      return res.end();
    }

    if (method === 'GET' && pathname === '/api/health') {
      return sendJson(req, res, 200, { ok: true, rubric_version: 1, ai_configured: true });
    }

    if (method === 'GET' && pathname === '/api/scenarios/random') {
      const s = enabled[Math.floor(Math.random() * enabled.length)];
      return sendJson(req, res, 200, publicView(s));
    }

    if (method === 'POST' && pathname === '/api/sessions') {
      const raw = await readJsonBody(req).catch((e) => { throw e; });
      let body = {};
      if (raw.trim() !== '') {
        try { body = JSON.parse(raw); } catch {
          return sendError(req, res, 400, 'validation_failed', 'Invalid JSON body', [{ field: '(body)', message: 'invalid JSON' }]);
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          return sendError(req, res, 400, 'validation_failed', 'Request validation failed', [{ field: '(body)', message: 'must be a JSON object' }]);
        }
      }
      let scenario;
      if (body.scenario_id !== undefined && body.scenario_id !== null && body.scenario_id !== '') {
        if (typeof body.scenario_id !== 'string') {
          return sendError(req, res, 400, 'validation_failed', 'Request validation failed', [{ field: 'scenario_id', message: 'must be a string' }]);
        }
        scenario = enabled.find((s) => s.id === body.scenario_id);
        if (!scenario) return sendError(req, res, 404, 'not_found', `Scenario '${body.scenario_id}' not found`);
      } else {
        scenario = enabled[Math.floor(Math.random() * enabled.length)];
      }
      const sessionId = randomBytes(16).toString('base64url'); // 22 chars, url-safe
      const now = Date.now();
      const expiresAtMs = now + SESSION_TTL_MS;
      sessions.set(sessionId, {
        id: sessionId, scenario, topic: null, status: 'created',
        createdAtMs: now, expiresAtMs, readyAtMs: 0, outcome: null,
      });
      return sendJson(req, res, 201, {
        session_id: sessionId,
        scenario_id: scenario.id,
        expires_at: new Date(expiresAtMs).toISOString(),
      });
    }

    const seg = pathname.split('/').filter(Boolean);
    const isSessionRoute = seg.length === 4 && seg[0] === 'api' && seg[1] === 'sessions';
    // seg: ['api','sessions',':id','topic'|'submit'|'result']  (length 4 incl action)
    if (isSessionRoute) {
      let id;
      try { id = decodeURIComponent(seg[2]); } catch { return sendError(req, res, 404, 'not_found', 'Session not found'); }
      const action = seg[3];

      if (method === 'POST' && action === 'topic') {
        const bytes = await readAndDiscard(req);
        const session = getLiveSession(id);
        if (!session) return sendError(req, res, 404, 'not_found', 'Session not found');
        if (!validateClip(req, res, bytes)) return;
        if (session.status === 'processing' || session.status === 'done' || session.status === 'error') {
          return sendError(req, res, 409, 'already_submitted', 'This session has already been submitted');
        }
        if (bytes < NO_SPEECH_MIN_BYTES) {
          return sendError(req, res, 422, 'no_speech', 'No intelligible speech detected — please say your topic again');
        }
        await sleep(topicDelay());
        const headerTopic = req.headers['x-mock-topic'];
        const topic = sanitizeTopic(Array.isArray(headerTopic) ? headerTopic[0] : headerTopic) || 'quantum computing';
        session.topic = topic;
        session.status = 'topic_done';
        const bouncerLine = fillTemplate(session.scenario.script.start_larp, topic);
        return sendJson(req, res, 200, { topic, bouncer_line: bouncerLine });
      }

      if (method === 'POST' && action === 'submit') {
        const bytes = await readAndDiscard(req);
        const session = getLiveSession(id);
        if (!session) return sendError(req, res, 404, 'not_found', 'Session not found');
        if (!validateClip(req, res, bytes)) return;
        if (!session.topic) {
          return sendError(req, res, 409, 'topic_required', 'Submit a topic clip before submitting your LARP');
        }
        if (session.status === 'processing' || session.status === 'done' || session.status === 'error') {
          return sendError(req, res, 409, 'already_submitted', 'This session has already been submitted');
        }
        submitCounter += 1;
        const forcedRaw = req.headers['x-mock-outcome'];
        const forced = (Array.isArray(forcedRaw) ? forcedRaw[0] : forcedRaw || '').toString().trim().toLowerCase();
        let outcome;
        if (forced === 'granted' || forced === 'denied' || forced === 'error') outcome = forced;
        else outcome = submitCounter % 2 === 1 ? 'granted' : 'denied';
        session.outcome = outcome;
        session.status = 'processing';
        session.readyAtMs = Date.now() + judgingDelay();
        return sendJson(req, res, 202, { status: 'processing' });
      }

      if (method === 'GET' && action === 'result') {
        const session = getLiveSession(id);
        if (!session) return sendError(req, res, 404, 'not_found', 'Session not found');
        if (session.status === 'created' || session.status === 'topic_done') {
          return sendJson(req, res, 200, { status: 'processing' });
        }
        if (Date.now() < session.readyAtMs) {
          return sendJson(req, res, 200, { status: 'processing' });
        }
        if (session.outcome === 'error') {
          session.status = 'error';
          return sendJson(req, res, 200, { status: 'error', message: 'Judging failed, please play again' });
        }
        session.status = 'done';
        const access = session.outcome;
        const band = access === 'granted' ? 'granted' : 'denied';
        const reviewLine = pickTemplate(session.scenario.templates, band, session.id, session.topic);
        const highlights = (SIMULATED_HIGHLIGHTS[access] || []).map((h) => fillTemplate(h, session.topic).slice(0, 120));
        return sendJson(req, res, 200, { status: 'done', access, review_line: reviewLine, highlights });
      }

    }

    // DELETE /api/sessions/:id  (seg length 3)
    if (method === 'DELETE' && seg.length === 3 && seg[0] === 'api' && seg[1] === 'sessions') {
      let id;
      try { id = decodeURIComponent(seg[2]); } catch { id = seg[2]; }
      sessions.delete(id);
      setCommonHeaders(req, res);
      res.writeHead(204);
      return res.end();
    }

    // Drain any unread body so the connection stays clean, then 404.
    try { await readAndDiscard(req); } catch { /* ignore */ }
    return sendError(req, res, 404, 'not_found', 'Not found');
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) return res.destroy();
      if (err && err.status && err.code) {
        return sendError(req, res, err.status, err.code, err.message || 'Request failed');
      }
      console.error('[mock] unexpected error:', err);
      return sendError(req, res, 500, 'internal_error', 'Internal server error');
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const actualPort = server.address().port;
      resolve({
        server,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
        sessions,
        close: () => new Promise((r) => {
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      });
    });
  });
}

const isMain = (() => {
  try {
    return process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const portRaw = process.env.PORT ?? '8794';
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Fatal: Invalid PORT '${portRaw}'`);
    process.exit(1);
  }
  const app = await createMockServer({ port, host: '127.0.0.1' });
  console.log(`larp-detector game MOCK listening on ${app.url} (MOCK_FAST=${process.env.MOCK_FAST === '1' ? '1' : '0'})`);
  const shutdown = () => app.close().then(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
