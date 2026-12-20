// Minimal browser test harness for the game flow (contracts/game-api.md).
// Flow: scenario -> permissions -> clip 1 (topic) -> bouncer_line ->
// clip 2 (LARP, Finish button, 2-min cap) -> submit -> poll result ->
// access + review_line + highlights. Discard = DELETE session.
// All server-returned text is rendered as plain text only (never as HTML).
// Optional API base override: ?api=https://example.com (default: relative "").

const $ = (id) => document.getElementById(id);
const els = {
  scenarioName: $('scenarioName'), mission: $('mission'), scriptIntro: $('scriptIntro'),
  askTopic: $('askTopic'), bouncerLine: $('bouncerLine'), topicReturned: $('topicReturned'),
  status: $('status'), judging: $('judging'), access: $('access'), reviewLine: $('reviewLine'),
  highlights: $('highlights'), preview: $('preview'), timer: $('timer'),
  btnStart: $('btnStart'), btnTopic: $('btnTopic'), btnLarp: $('btnLarp'),
  btnFinish: $('btnFinish'), btnDiscard: $('btnDiscard'),
  voiceOn: $('voiceOn'), cam: document.querySelector('.cam'),
};

// ---- Bouncer voice: the browser's built-in speech synthesis (no backend, no cost).
function speak(text) {
  if (!text || !els.voiceOn.checked || !('speechSynthesis' in window)) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(String(text));
      const voices = window.speechSynthesis.getVoices();
      const v = voices.find((x) => /^en[-_](GB|US)/i.test(x.lang) && /male|daniel|google uk english male|alex/i.test(x.name))
        || voices.find((x) => /^en/i.test(x.lang));
      if (v) u.voice = v;
      u.rate = 0.95; u.pitch = 0.75;
      u.onend = () => resolve();
      u.onerror = () => resolve();
      window.speechSynthesis.speak(u);
      setTimeout(resolve, 20000); // never block the game on speech
    } catch { resolve(); }
  });
}
function stopSpeaking() { try { window.speechSynthesis?.cancel(); } catch { /* ignore */ } }
els.voiceOn.addEventListener('change', () => { if (!els.voiceOn.checked) stopSpeaking(); });

const apiBase = (new URLSearchParams(location.search).get('api') || '').replace(/\/$/, '');
let scenario = null;
let sessionId = null;
let currentStream = null;
let recorder = null;
let recordingKind = null; // 'topic' | 'larp'
let recordTimer = null;
let recordStartedAt = 0;

function setStatus(msg) { els.status.textContent = msg || ''; }
function setButtons({ start = false, topic = false, larp = false, finish = false, discard = false } = {}) {
  els.btnStart.disabled = !start;
  els.btnTopic.disabled = !topic;
  els.btnLarp.disabled = !larp;
  els.btnFinish.disabled = !finish;
  els.btnDiscard.disabled = !discard;
}

async function fetchJson(path, opts) {
  const res = await fetch(`${apiBase}${path}`, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty/non-json */ }
  return { status: res.status, json, text };
}

function fmtTime(ms) {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function stopTracks() {
  if (currentStream) {
    for (const track of currentStream.getTracks()) track.stop();
    currentStream = null;
  }
  els.preview.srcObject = null;
  els.cam.classList.remove('live', 'rec');
}

async function acquireStream() {
  if (currentStream && currentStream.getTracks().some((t) => t.readyState === 'live')) return currentStream;
  stopTracks();
  const stream = await navigator.mediaDevices.getUserMedia({
    video: true,
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  currentStream = stream;
  els.preview.srcObject = stream;
  els.cam.classList.add('live');
  return stream;
}

function pickMimeType() {
  const candidates = ['video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4'];
  for (const c of candidates) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c)) return c;
  }
  return '';
}

/** Record one clip. Resolves with a Blob when recording stops. Clicking
 *  Finish (or hitting maxMs) stops it. Media tracks are stopped after each clip. */
function recordClip(kind, maxMs) {
  return acquireStream().then((stream) => new Promise((resolve, reject) => {
    const mime = pickMimeType();
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    recorder = rec;
    recordingKind = kind;
    recordStartedAt = Date.now();
    const chunks = [];
    rec.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onerror = () => { els.cam.classList.remove('rec'); reject(new Error('Recording failed')); };
    rec.onstop = () => {
      clearInterval(recordTimer);
      els.timer.textContent = '';
      const type = rec.mimeType || mime || 'video/webm';
      const blob = new Blob(chunks, { type });
      els.cam.classList.remove('rec'); // camera stays on until the encounter ends
      recorder = null;
      recordingKind = null;
      resolve(blob);
    };
    stopSpeaking(); // don't let the bouncer voice leak into the mic
    els.cam.classList.add('rec');
    rec.start(250);
    setStatus(kind === 'topic' ? 'Recording topic… click Finish when done.' : 'Recording your LARP… click Finish when done.');
    setButtons({ finish: true, discard: !!sessionId });
    recordTimer = setInterval(() => {
      const elapsed = Date.now() - recordStartedAt;
      els.timer.textContent = maxMs ? `${fmtTime(elapsed)} / ${fmtTime(maxMs)}` : fmtTime(elapsed);
      if (maxMs && elapsed >= maxMs) stopRecording();
    }, 250);
  }));
}

function stopRecording() {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}

async function uploadRaw(path, blob) {
  const res = await fetch(`${apiBase}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': blob.type || 'video/webm' },
    body: blob,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, json, text };
}

async function loadScenario() {
  setStatus('Loading scenario…');
  const r = await fetchJson('/api/scenarios/random');
  if (r.status !== 200 || !r.json) throw new Error(`Scenario request failed (${r.status})`);
  scenario = r.json;
  els.scenarioName.textContent = scenario.name || scenario.scenario_id || '';
  els.mission.textContent = scenario.mission || '';
  els.scriptIntro.textContent = scenario.script?.intro || '';
  els.askTopic.textContent = scenario.script?.ask_topic || '';
  setStatus('');
  setButtons({ start: true });
}

async function startEncounter() {
  try {
    setStatus('Requesting camera and microphone…');
    await acquireStream(); // permission request + live preview (stays on during the encounter)
    setStatus('Creating session…');
    const r = await fetchJson('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario_id: scenario?.scenario_id }),
    });
    if (r.status !== 201 || !r.json?.session_id) throw new Error(`Session creation failed (${r.status})`);
    sessionId = r.json.session_id;
    els.access.textContent = '';
    els.reviewLine.textContent = '';
    els.highlights.replaceChildren();
    els.bouncerLine.textContent = '';
    els.topicReturned.textContent = '';
    els.judging.textContent = '';
    setStatus('Ready. Click "Record topic answer", say your topic, then click Finish.');
    setButtons({ topic: true, discard: true });
    speak([scenario?.script?.intro, scenario?.script?.ask_topic].filter(Boolean).join(' '));
  } catch (err) {
    setStatus(`Could not start: ${err.message}`);
    stopTracks();
    setButtons({ start: true });
  }
}

async function recordTopic() {
  try {
    const blob = await recordClip('topic', 30000);
    setStatus('Uploading topic clip…');
    setButtons({ discard: !!sessionId });
    const r = await uploadRaw(`/api/sessions/${sessionId}/topic`, blob);
    if (r.status === 422 && r.json?.error === 'no_speech') {
      setStatus('No speech detected — please try the topic again.');
      setButtons({ topic: true, discard: true });
      return;
    }
    if (r.status !== 200 || !r.json) {
      setStatus(`Topic upload failed (${r.status}): ${r.json?.message || r.text.slice(0, 120)}`);
      setButtons({ topic: true, discard: true });
      return;
    }
    els.topicReturned.textContent = `Topic: ${r.json.topic}`;
    els.bouncerLine.textContent = r.json.bouncer_line;
    setStatus('Now click "Record LARP", bluff your way in, then click Finish.');
    setButtons({ larp: true, discard: true });
    speak(r.json.bouncer_line);
  } catch (err) {
    setStatus(`Topic recording failed: ${err.message}`);
    setButtons({ topic: true, discard: true });
  }
}

async function pollResult() {
  const deadline = Date.now() + 90000;
  let attempt = 0;
  while (Date.now() < deadline) {
    const r = await fetchJson(`/api/sessions/${sessionId}/result`);
    if (r.status === 200 && r.json?.status === 'done') return r.json;
    if (r.status === 200 && r.json?.status === 'error') {
      throw new Error(r.json.message || 'Judging failed, please play again');
    }
    attempt += 1;
    const lines = scenario?.script?.judging_lines;
    els.judging.textContent = Array.isArray(lines) && lines.length
      ? `${lines[attempt % lines.length]}`
      : 'Judging…';
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error('Judging timed out. Please try again.');
}

async function recordLarpAndSubmit() {
  try {
    const blob = await recordClip('larp', 120000); // 2-minute cap
    setStatus('Submitting LARP clip…');
    setButtons({ discard: true });
    const r = await uploadRaw(`/api/sessions/${sessionId}/submit`, blob);
    if (r.status !== 202 && r.status !== 200) {
      setStatus(`Submit failed (${r.status}): ${r.json?.message || r.text.slice(0, 120)}`);
      setButtons({ larp: true, discard: true });
      return;
    }
    els.judging.textContent = scenario?.script?.thinking || 'Hmm. Let me think about that…';
    setStatus('Judging…');
    setButtons({ discard: true });
    const result = await pollResult();
    els.judging.textContent = '';
    els.access.textContent = result.access === 'granted' ? 'ACCESS GRANTED' : 'ACCESS DENIED';
    els.access.dataset.access = result.access || '';
    els.reviewLine.textContent = result.review_line || '';
    els.highlights.replaceChildren();
    for (const h of (result.highlights || [])) {
      const li = document.createElement('li');
      li.textContent = h; // plain text only
      els.highlights.appendChild(li);
    }
    setStatus('Done. You can discard this session or start again.');
    stopTracks();
    setButtons({ start: true, discard: true });
    speak(`${els.access.textContent}. ${result.review_line || ''}`);
  } catch (err) {
    setStatus(`Failed: ${err.message}`);
    setButtons({ larp: true, discard: true });
  }
}

async function discard() {
  stopSpeaking();
  stopRecording();
  stopTracks();
  if (sessionId) {
    try { await fetch(`${apiBase}/api/sessions/${sessionId}`, { method: 'DELETE' }); } catch { /* best effort */ }
  }
  sessionId = null;
  els.bouncerLine.textContent = '';
  els.topicReturned.textContent = '';
  els.access.textContent = '';
  els.reviewLine.textContent = '';
  els.judging.textContent = '';
  els.highlights.replaceChildren();
  els.timer.textContent = '';
  setStatus('Session discarded.');
  setButtons({ start: true });
}

els.btnStart.addEventListener('click', startEncounter);
els.btnTopic.addEventListener('click', recordTopic);
els.btnLarp.addEventListener('click', recordLarpAndSubmit);
els.btnFinish.addEventListener('click', stopRecording);
els.btnDiscard.addEventListener('click', discard);

loadScenario().catch((err) => {
  setStatus(`Could not load scenario: ${err.message}`);
});
