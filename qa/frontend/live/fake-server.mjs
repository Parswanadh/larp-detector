// Offline fake-AI backend for live fact-check verification (no OpenAI calls).
// Boots the real createServer with createFakeDeps (fake AI incl. deterministic
// factcheck + fake realtime mint) and hosts the built fork SPA same-origin.
// Run: FRONTEND_DIR_DIST=<fork>/client/dist PORT=8827 node qa/frontend/live/fake-server.mjs
import { createServer } from '../../../server/index.js';
import { createFakeDeps } from '../../../server/game/fakes.js';

const port = Number(process.env.PORT || 8827);
const fake = createFakeDeps();
const app = await createServer({
  adminToken: process.env.ADMIN_TOKEN || 'offline-test-token-1234',
  dbPath: ':memory:',
  port,
  mediaDir: process.env.MEDIA_TMP || '/tmp/opencode/live-client/offline-media',
  ai: fake.ai,
  deps: fake.deps,
  frontendDir: process.env.FRONTEND_DIR_DIST || null,
  frontendConnectSrcExtra: 'https://api.openai.com wss://api.openai.com',
});
console.log(`fake-server on ${app.url}`);
