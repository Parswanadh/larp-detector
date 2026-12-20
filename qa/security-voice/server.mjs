// Test harness for qa/security-voice PoCs: real server on :8821 with fake AI/TTS/realtime.
// Usage: env -u OPENAI_API_KEY node qa/security-voice/server.mjs
// DB/media/front-end fixtures live under /tmp/opencode/sec-voice/ (own temp only).
import { createServer } from '../../server/index.js';
import { createFakeDeps } from '../../server/game/fakes.js';

const TOKEN = process.env.SV_ADMIN_TOKEN || 'poc-admin-token-8821';
const port = Number(process.env.SV_PORT || 8821);
const fake = createFakeDeps({});
const app = await createServer({
  adminToken: TOKEN,
  dbPath: '/tmp/opencode/sec-voice/test.db',
  port,
  mediaDir: '/tmp/opencode/sec-voice/media',
  ai: fake.ai,
  deps: fake.deps,
  warmIntervalMs: 0,
  greetingPoolSize: 0,
  frontendDir: '/tmp/opencode/sec-voice/frontend',
  frontendConnectSrcExtra: process.env.SV_CONNECT_EXTRA || '',
  corsOrigins: process.env.SV_CORS_ORIGINS || undefined,
});
console.log(`[sec-voice harness] listening ${app.url} frontend=/`);
process.on('SIGTERM', async () => { await app.close(); process.exit(0); });
process.on('SIGINT', async () => { await app.close(); process.exit(0); });
