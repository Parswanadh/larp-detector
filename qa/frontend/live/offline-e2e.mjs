// OFFLINE E2E for live fact-check: fake-AI server (fake-server.mjs) + mocked
// RTCPeerConnection/data-channel scripted in-page. No OpenAI calls.
// Run: FRONTEND_DIR_DIST=<fork>/client/dist PORT=8827 node qa/frontend/live/fake-server.mjs &
//      BASE_URL=http://127.0.0.1:8827 FAKE_WAV=<speech-then-silence.wav> \
//        node qa/frontend/live/offline-e2e.mjs
// The fake DC plays: greeting → set_topic → start_pitch → player false-fact
// segment → (client fires cue) pushback line → verdict line. Asserts counters,
// latency steps, /factcheck call, video submit, verdict UI.
import { chromium } from '/home/parshu/tools/pw/node_modules/playwright/index.mjs';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:8827';
const WAV = process.env.FAKE_WAV || '/tmp/opencode/live-client/qa-wav/offline.wav';
const OUT = process.env.OUT_PREFIX || '/tmp/opencode/live-client/offline-shot';
const EXPECT_NONE = process.env.EXPECT === 'none';
const FALSE_FACT = 'The Eiffel Tower stands in London beside the River Thames.';
const CORRECT_FACT = 'The Eiffel Tower stands in Paris beside the River Seine in France.';

const INIT = `
window.__fakeDc = { sent: [], stage: 0 };
(function () {
  const FALSE_FACT = ${JSON.stringify(FALSE_FACT)};
  const CORRECT_FACT = ${JSON.stringify(CORRECT_FACT)};
  const EXPECT_NONE = ${EXPECT_NONE};
  class FakeDC {
    constructor() {
      this.readyState = 'connecting';
      this._ls = {};
      this._stage = 0;
      window.__fakeDc.inst = this;
      setTimeout(() => { this.readyState = 'open'; this._fire('open', {}); }, 250);
    }
    addEventListener(t, f) { (this._ls[t] ||= []).push(f); }
    removeEventListener(t, f) { this._ls[t] = (this._ls[t] || []).filter((x) => x !== f); }
    _fire(t, ev) { for (const f of this._ls[t] || []) { try { f(ev); } catch (e) {} } }
    emit(obj) { this._fire('message', { data: JSON.stringify(obj) }); }
    bouncerLine(text, ms) {
      this.emit({ type: 'response.created', response: { id: 'r' + Math.random() } });
      setTimeout(() => {
        this.emit({ type: 'response.output_audio.delta', item_id: 'b1' });
        this.emit({ type: 'response.output_audio_transcript.delta', item_id: 'b1', delta: text });
      }, ms || 60);
      setTimeout(() => {
        this.emit({ type: 'response.output_audio_transcript.done', item_id: 'b1', transcript: text });
        this.emit({ type: 'response.done', response: { id: 'r' } });
      }, (ms || 60) + 350);
    }
    send(raw) {
      let msg = {};
      try { msg = JSON.parse(raw); } catch (e) { return; }
      window.__fakeDc.sent.push(msg.type + (msg.response?.instructions ? ':instr' : ''));
      if (msg.type === 'response.create' && msg.response?.instructions) {
        const ins = String(msg.response.instructions);
        if (ins.includes('LIVE-CHECK')) this.bouncerLine('London? The tower stands in Paris, my friend.', 80);
        else if (ins.includes('ACCESS')) this.bouncerLine('Access granted. Come on in.', 80);
        return;
      }
      if (msg.type !== 'response.create') return;
      const s = ++this._stage;
      if (s === 1) {
        // greeting request
        this.bouncerLine('Welcome to the club. What topic do you want?', 60);
        setTimeout(() => {
          this.emit({ type: 'input_audio_buffer.speech_started' });
          this.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-topic', transcript: 'I want to talk about the Eiffel Tower today please' });
          this.emit({ type: 'input_audio_buffer.speech_stopped' });
        }, 900);
        setTimeout(() => {
          this.emit({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'set_topic', arguments: JSON.stringify({ topic: 'the Eiffel Tower' }) });
        }, 1400);
      } else if (s === 2) {
        // topic accepted -> reaction + start_pitch
        this.bouncerLine('The Eiffel Tower, eh? Go on then, convince me.', 60);
        setTimeout(() => {
          this.emit({ type: 'response.function_call_arguments.done', call_id: 'c2', name: 'start_pitch', arguments: '{}' });
        }, 700);
      } else if (s === 3) {
        // pitch invite (client already sent pitch-quiet update before this)
        this.bouncerLine('Impress me. Pitch time.', 60);
        setTimeout(() => {
          this.emit({ type: 'input_audio_buffer.speech_started' });
          this.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-p1', transcript: EXPECT_NONE ? CORRECT_FACT : FALSE_FACT });
          this.emit({ type: 'input_audio_buffer.speech_stopped' });
        }, 1600);
        if (!EXPECT_NONE) {
          setTimeout(() => {
            this.emit({ type: 'input_audio_buffer.speech_started' });
            this.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u-p2', transcript: CORRECT_FACT });
            this.emit({ type: 'input_audio_buffer.speech_stopped' });
          }, 9000);
        }
      }
    }
    close() { this.readyState = 'closed'; }
  }
  window.RTCPeerConnection = class FakePC {
    constructor() {
      this.iceGatheringState = 'complete';
      this.localDescription = { sdp: 'fake-offer-sdp' };
      this.connectionState = 'connected';
      this._dc = null;
    }
    addEventListener() {}
    removeEventListener() {}
    addTrack() {}
    createDataChannel() { this._dc = new FakeDC(); return this._dc; }
    async createOffer() { return { type: 'offer', sdp: 'fake-offer-sdp' }; }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  };
})();
`;

const browser = await chromium.launch({
  headless: true,
  args: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    `--use-file-for-fake-audio-capture=${WAV}`,
    '--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--ignore-gpu-blocklist',
    '--autoplay-policy=no-user-gesture-required',
  ],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.addInitScript(INIT);
await page.route('**/v1/realtime/calls', (r) => r.fulfill({ status: 200, contentType: 'application/sdp', body: 'v=0 fake-answer' }));
const consoleErrors = []; const pageErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text().slice(0, 200)); });
page.on('pageerror', (e) => pageErrors.push(String(e).slice(0, 200)));
const factcheckCalls = []; const sessionReqs = [];
page.on('request', (r) => {
  if (/\/factcheck/.test(r.url())) factcheckCalls.push((r.postData() || '').slice(0, 200));
  if (/\/api\/sessions/.test(r.url())) sessionReqs.push({ m: r.method(), u: r.url().replace(BASE, ''), ct: r.headers()['content-type'] || '' });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const bodyText = () => page.evaluate(() => document.body.innerText).catch(() => '');
async function clickText(text, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    const clicked = await page.evaluate((t) => {
      const el = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim().startsWith(t) && !b.disabled);
      if (el) { el.click(); return true; } return false;
    }, text).catch(() => false);
    if (clicked) return;
    if (Date.now() - t0 > timeout) throw new Error(`button not found: ${text}`);
    await sleep(400);
  }
}
async function waitFor(fn, label, timeout = 120000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(600);
  }
}
const latency = () => page.evaluate(() => window.__latency || null).catch(() => null);
const realtime = () => page.evaluate(() => window.__realtime || null).catch(() => null);

const result = { ok: false };
try {
  await page.goto(`${BASE}/?lite=1&debug=1&voice=realtime`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await clickText('Enter the Club');
  await clickText('Prepare Microphone', 30000);
  await clickText('Enable Mic', 30000);
  await waitFor(async () => page.evaluate(() => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Start Encounter') && !b.disabled)), 'Start Encounter');
  await clickText('Start Encounter');
  await sleep(800);
  await clickText('Speak to Victor', 15000).catch(async () => { await page.keyboard.press('KeyE'); });
  await sleep(1000);
  await page.screenshot({ path: `${OUT}-encounter.png` }).catch(() => {});

  await waitFor(async () => {
    const rt = await realtime();
    return rt?.connected ? rt : null;
  }, 'fake realtime connected', 30000);
  const firedState = await waitFor(async () => {
    const rt = await realtime();
    if (EXPECT_NONE) return rt?.liveCounters?.sent >= 1 ? rt : null;
    return rt?.liveCounters?.fired >= 1 ? rt : null;
  }, 'live interjection fired (or factcheck sent)', 60000).catch(async () => ({ rt: await realtime() }));
  await page.screenshot({ path: `${OUT}-live.png` }).catch(() => {});
  const verdictText = await waitFor(async () => {
    const t = await bodyText();
    return /ACCESS (GRANTED|DENIED)/.test(t) ? t : null;
  }, 'verdict', 90000).catch(() => '');
  await sleep(3000);
  await page.screenshot({ path: `${OUT}-verdict.png` }).catch(() => {});
  const lat = await latency(); const rt = await realtime();
  const steps = lat?.steps || {};
  result.realtime = rt; result.latencySteps = steps;
  result.factcheckCalls = factcheckCalls;
  result.checks = {
    factcheckCalled: factcheckCalls.length > 0,
    fired: EXPECT_NONE ? (rt?.liveCounters?.fired === 0) : (rt?.liveCounters?.fired >= 1),
    transcriptToCueMs: steps.transcript_to_cue_ms ?? null,
    cueToFirstAudioMs: steps.cue_to_first_audio_ms ?? null,
    recordingUploadedWithVideo: sessionReqs.some((r) => /\/submit$/.test(r.u) && /video\//.test(r.ct)),
    verdictShown: /ACCESS (GRANTED|DENIED)/.test(verdictText || ''),
    noPageErrors: pageErrors.length === 0,
  };
  result.ok = result.checks.factcheckCalled && result.checks.fired && result.checks.recordingUploadedWithVideo
    && result.checks.verdictShown && result.checks.noPageErrors
    && (EXPECT_NONE || (result.checks.transcriptToCueMs !== null && result.checks.cueToFirstAudioMs !== null));
  result.consoleErrors = consoleErrors; result.pageErrors = pageErrors;
} catch (e) {
  result.error = String(e);
  result.consoleErrors = consoleErrors; result.pageErrors = pageErrors;
  result.factcheckCalls = factcheckCalls;
  result.realtime = await realtime().catch(() => null);
  result.latency = await latency().catch(() => null);
  await page.screenshot({ path: `${OUT}-error.png` }).catch(() => {});
}
console.log('RESULT ' + JSON.stringify(result));
await browser.close();
process.exit(result.ok ? 0 : 1);
