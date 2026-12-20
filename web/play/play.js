// Hands-free conversational play page (contracts/voice-api.md + game-api.md).
// Pure state/VAD/polling logic lives in flow.js; this file owns DOM, media
// devices, Web Audio, MediaRecorder and network. All server text is rendered
// with textContent only. Access/score are displayed from the server response
// and are NEVER computed here (access is not derived client-side).
import {
  STATE_LABELS, createFlow, createVad, VAD_PRESETS, rmsOfBytes,
  pollDelayMs, parseRetryAfter, parseServerTiming,
  pickFiller, fillerLines, clampScore, scoreRingDash,
} from './flow.js';

const $ = (id) => document.getElementById(id);
const els = {
  scenarioName: $('scenarioName'), mission: $('mission'), stateLabel: $('stateLabel'),
  caption: $('bouncerCaption'), statusLine: $('statusLine'), status: $('status'),
  orb: $('orb'), countRing: $('countRing'), countFg: $('countFg'),
  preview: $('preview'), camBox: $('camBox'), camHint: $('camHint'), camState: $('camState'),
  recBadge: $('recBadge'), timer: $('timer'), micMeterFill: $('micMeterFill'), micMeter: $('micMeter'),
  btnStart: $('btnStart'), btnDone: $('btnDone'), btnTalk: $('btnTalk'), btnRetry: $('btnRetry'),
  btnCancel: $('btnCancel'), btnTopic: $('btnTopic'), btnLarp: $('btnLarp'), btnFinish: $('btnFinish'),
  btnDiscard: $('btnDiscard'), voiceOn: $('voiceOn'),
  resultPanel: $('resultPanel'), scoreFg: $('scoreFg'), scoreValue: $('scoreValue'),
  requiredValue: $('requiredValue'), requiredMarker: $('requiredMarker'),
  accessLabel: $('accessLabel'), reviewLine: $('reviewLine'), highlights: $('highlights'),
  btnPlayAgain: $('btnPlayAgain'), btnDiscardData: $('btnDiscardData'),
  manualMode: $('manualMode'), latencyPanel: $('latencyPanel'), latencyList: $('latencyList'),
  bouncerAudio: $('bouncerAudio'),
};

const params = new URLSearchParams(location.search);
const apiBase = (params.get('api') || '').replace(/\/$/, '');
const FAST = params.get('fast') === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

// ---------- latency instrumentation (exported for tests) ----------
const latency = { marks: {}, steps: {}, ttsMs: {}, ttsFirstAudioMs: {}, serverTiming: {}, polls: 0 };
window.__latency = latency;
function mark(name) { latency.marks[name] = now(); }
function step(name, fromMark) {
  if (latency.marks[fromMark]) latency.steps[name] = Math.round(now() - latency.marks[fromMark]);
  renderLatency();
}
function recordServerTiming(endpoint, header) {
  const parsed = parseServerTiming(header);
  latency.serverTiming[endpoint] = parsed;
  renderLatency();
}
function renderLatency() {
  if (!els.latencyList) return;
  const rows = [];
  for (const [k, v] of Object.entries(latency.steps)) rows.push(`${k}: ${v} ms`);
  for (const [k, v] of Object.entries(latency.ttsMs)) rows.push(`TTS fetch (${k}): ${v} ms`);
  for (const [k, v] of Object.entries(latency.ttsFirstAudioMs || {})) rows.push(`TTS first audio (${k}): ${v} ms`);
  for (const [ep, t] of Object.entries(latency.serverTiming)) {
    for (const [k, v] of Object.entries(t)) rows.push(`Server-Timing ${ep}.${k}: ${v} ms`);
  }
  rows.push(`result polls: ${latency.polls}`);
  els.latencyList.replaceChildren();
  for (const r of rows) { const li = document.createElement('li'); li.textContent = r; els.latencyList.appendChild(li); }
}
if (params.get('debug') === '1') els.latencyPanel.hidden = false;

// ---------- conversation state ----------
let flow = createFlow('idle');
let runId = 0; // bumped on cancel/discard/leave so stale async loops stop
let scenario = null;
let sessionId = null;
let stream = null;
let audioCtx = null, micAnalyser = null, bouncerAnalyser = null, bouncerSource = null, micSource = null;
let recorder = null, recordingKind = null, recordingStartedAt = 0, stopReason = null;
let pendingRetry = null, tapFallback = false, tapResolve = null;
let manualTopic = false, spaceHeldRecording = false;
let currentBlobUrl = null;
// Progressive streaming player (stream-player.js), lazy-loaded so older
// static hosts without the new file degrade to the blob-URL path below.
let streamPlayer = null;
let streamPlayerPromise = null;
let currentSpeakAbort = null;
async function getStreamPlayer() {
  if (streamPlayer) return streamPlayer;
  if (!streamPlayerPromise) {
    streamPlayerPromise = import('./stream-player.js')
      .then((m) => { streamPlayer = m.createStreamPlayer({ audioElement: els.bouncerAudio }); return streamPlayer; })
      .catch(() => null);
  }
  return streamPlayerPromise;
}

const alive = (run) => run === runId;
function setFlowState(state) { flow = createFlow(state); refreshUI(); }
function dispatch(ev) { flow.dispatch(ev); refreshUI(); return flow.state; }
window.__stateName = () => flow.state;

function setCaption(text) { els.caption.textContent = text || ''; }
function setStatusLine(text) { els.statusLine.textContent = text || ''; els.status.textContent = text || ''; }

function refreshUI() {
  const s = flow.state;
  els.stateLabel.textContent = (STATE_LABELS[s] || s) + (s === 'judging' && els.statusLine.textContent ? '' : '');
  const orbClass = s === 'greeting' || s === 'bouncer_reply' || s === 'verdict' ? 'speaking'
    : s === 'listen_topic' || s === 'listen_larp' ? 'listening'
      : s === 'judging' || s === 'topic_upload' || s === 'submitting' || s === 'starting' ? 'thinking' : 'idle';
  els.orb.className = `orb ${orbClass}`;
  els.btnStart.hidden = s !== 'idle';
  els.btnDone.hidden = s !== 'listen_larp';
  els.btnTalk.hidden = !(s === 'listen_topic' && tapFallback);
  els.btnRetry.hidden = s !== 'error';
  els.btnCancel.hidden = !(sessionId && ['starting', 'greeting', 'listen_topic', 'topic_upload', 'bouncer_reply', 'listen_larp', 'submitting', 'judging', 'verdict'].includes(s));
  els.btnTopic.disabled = s !== 'listen_topic';
  const rec = !!recorder;
  els.btnLarp.disabled = !(rec && recordingKind === 'larp');
  els.btnFinish.disabled = !rec;
  els.btnDiscard.disabled = !sessionId;
  els.countRing.hidden = !(rec && recordingKind === 'larp');
  window.__stateName = () => flow.state;
}

function showError(message, retryFn) {
  pendingRetry = retryFn || null;
  if (flow.state !== 'error') dispatch('ERROR');
  if (flow.state !== 'error') setFlowState('error');
  setCaption(message);
  setStatusLine(message);
  refreshUI();
}

// ---------- fetch helpers ----------
async function fetchJson(path, opts = {}, timingEndpoint) {
  const t0 = now();
  const res = await fetch(`${apiBase}${path}`, opts);
  if (timingEndpoint) recordServerTiming(timingEndpoint, res.headers.get('Server-Timing'));
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty */ }
  return { status: res.status, json, text, headers: res.headers, ms: Math.round(now() - t0) };
}
function uploadRaw(path, blob) {
  return fetch(`${apiBase}${path}`, {
    method: 'POST', headers: { 'Content-Type': blob.type || 'video/webm' }, body: blob,
  });
}
async function deleteSession(id, keepalive = false) {
  if (!id) return;
  try { await fetch(`${apiBase}/api/sessions/${id}`, { method: 'DELETE', keepalive }); } catch { /* best effort */ }
}

// ---------- audio graph (bouncer analyser + mic analyser) ----------
function ensureAudioContext() {
  if (!audioCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    audioCtx = new AC();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
function ensureBouncerGraph() {
  const ctx = ensureAudioContext();
  if (!ctx || bouncerSource) return;
  try {
    bouncerSource = ctx.createMediaElementSource(els.bouncerAudio);
    bouncerAnalyser = ctx.createAnalyser();
    bouncerAnalyser.fftSize = 512;
    bouncerSource.connect(bouncerAnalyser);
    bouncerAnalyser.connect(ctx.destination);
  } catch { bouncerSource = null; bouncerAnalyser = null; }
}
function setupMicGraph(s) {
  const ctx = ensureAudioContext();
  if (!ctx || !s?.getAudioTracks?.().length) return false;
  try {
    micSource?.disconnect();
    micSource = ctx.createMediaStreamSource(s);
    micAnalyser = ctx.createAnalyser();
    micAnalyser.fftSize = 512;
    micSource.connect(micAnalyser); // analyser only; mic is never played back
    return true;
  } catch { micAnalyser = null; return false; }
}
function analyserRms(analyser) {
  if (!analyser) return 0;
  const buf = new Uint8Array(analyser.fftSize);
  analyser.getByteTimeDomainData(buf);
  return rmsOfBytes(buf);
}
// Orb + meter animation loop (levels only; no recording decisions here).
(function levelLoop() {
  requestAnimationFrame(levelLoop);
  const speaking = ['greeting', 'bouncer_reply', 'verdict'].includes(flow.state);
  const streamLevel = streamPlayer?.analyser ? analyserRms(streamPlayer.analyser) : 0;
  const level = speaking ? Math.max(analyserRms(bouncerAnalyser), streamLevel) : (recorder ? analyserRms(micAnalyser) : 0);
  els.orb.style.setProperty('--level', Math.min(1, level * 2.2).toFixed(3));
  const pct = Math.round(Math.min(1, analyserRms(micAnalyser) * 3) * 100);
  if (els.micMeterFill) els.micMeterFill.style.width = `${pct}%`;
  if (els.micMeter) els.micMeter.setAttribute('aria-valuenow', String(pct));
})();

// ---------- bouncer speech: server TTS -> browser voice -> captions ----------
function stopSpeaking() {
  try { currentSpeakAbort?.abort(); } catch { /* ignore */ }
  try { streamPlayer?.stop(); } catch { /* ignore */ }
  try { els.bouncerAudio.pause(); } catch { /* ignore */ }
  try { window.speechSynthesis?.cancel(); } catch { /* ignore */ }
}
function browserSpeak(text, capMs) {
  return new Promise((resolve) => {
    if (!text || !('speechSynthesis' in window)) { resolve(false); return; }
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    try {
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(String(text));
      const voices = window.speechSynthesis.getVoices();
      const v = voices.find((x) => /^en[-_](GB|US)/i.test(x.lang) && /male|daniel|alex/i.test(x.name))
        || voices.find((x) => /^en/i.test(x.lang));
      if (v) u.voice = v;
      u.rate = 0.98; u.pitch = 0.8;
      u.onend = () => finish(true);
      u.onerror = () => finish(false);
      window.speechSynthesis.speak(u);
      const cap = capMs ?? Math.min(9000, Math.max(2500, 1200 + String(text).length * 70));
      setTimeout(() => finish(true), cap); // never block the conversation on speech
    } catch { finish(false); }
  });
}
function waitAudioEnd() {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; cleanup(); resolve(); } };
    const cleanup = () => {
      els.bouncerAudio.removeEventListener('ended', finish);
      els.bouncerAudio.removeEventListener('error', finish);
      clearTimeout(timer);
    };
    const timer = setTimeout(finish, 25000);
    els.bouncerAudio.addEventListener('ended', finish);
    els.bouncerAudio.addEventListener('error', finish);
  });
}
/** Speak `text` (already shown as caption by caller or here). kind is a server
 *  line kind ('greeting'|'topic_reply'|'verdict') or null for client-known
 *  text (nudge/filler), which uses browser voice only. Never rejects. */
async function speakLine(text, kind) {
  if (!text) return;
  setCaption(text);
  if (!els.voiceOn.checked) return;
  stopSpeaking();
  let audioStarted = false;
  const onAudioStart = () => {
    if (audioStarted) return; audioStarted = true;
    if (kind === 'greeting') step('startToFirstBouncerAudioMs', 'startClick');
    if (kind === 'topic_reply') step('topicClipEndToReplyAudioStartMs', 'topicClipEnd');
    if (kind === 'verdict') step('larpEndToVerdictAudioMs', 'larpClipEnd');
  };
  if (kind && sessionId) {
    // Preferred: continuous streaming playback (first chunk plays as soon as
    // it arrives). Falls back to the blob-URL path below, then browser voice.
    try {
      const player = await getStreamPlayer();
      if (player) {
        const t0s = now();
        const sctrl = new AbortController();
        currentSpeakAbort = sctrl;
        const stimer = setTimeout(() => sctrl.abort(), 30000);
        try {
          const r = await player.playSpeak(`${apiBase}/api/sessions/${sessionId}/speak`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ kind }),
          }, {
            signal: sctrl.signal,
            onFirstAudio: ({ at }) => {
              latency.ttsFirstAudioMs[kind] = Math.round(at - t0s);
              latency.tts_first_audio_ms = latency.ttsFirstAudioMs[kind];
              onAudioStart();
              renderLatency();
            },
          });
          clearTimeout(stimer);
          latency.ttsMs[kind] = Math.round(now() - t0s);
          if (r?.played) { renderLatency(); return; }
        } catch {
          clearTimeout(stimer);
          // fall through to blob path
        } finally { if (currentSpeakAbort === sctrl) currentSpeakAbort = null; }
      }
    } catch { /* fall through to blob path */ }
    const ctrl = new AbortController();
    const t0 = now();
    const timer = setTimeout(() => ctrl.abort(), 3000); // cap waiting for TTS ~3s
    try {
      const res = await fetch(`${apiBase}/api/sessions/${sessionId}/speak`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }), signal: ctrl.signal,
      });
      clearTimeout(timer);
      latency.ttsMs[kind] = Math.round(now() - t0);
      recordServerTiming(`speak:${kind}`, res.headers.get('Server-Timing'));
      if (!res.ok) throw new Error(`speak ${res.status}`);
      const ct = res.headers.get('Content-Type') || '';
      if (!/^audio\//.test(ct)) throw new Error('speak non-audio');
      const blob = await res.blob();
      if (currentBlobUrl) URL.revokeObjectURL(currentBlobUrl);
      currentBlobUrl = URL.createObjectURL(blob);
      els.bouncerAudio.src = currentBlobUrl;
      ensureBouncerGraph();
      onAudioStart();
      await els.bouncerAudio.play(); // may throw if autoplay blocked -> fallback below
      await waitAudioEnd();
      renderLatency();
      return;
    } catch {
      clearTimeout(timer);
      renderLatency();
      // fall through to browser voice with the SAME text
    }
  }
  onAudioStart();
  await browserSpeak(text);
}

// ---------- media acquisition ----------
function stopTracks() {
  if (stream) { for (const t of stream.getTracks()) { try { t.stop(); } catch { /* ignore */ } } stream = null; }
  try { micSource?.disconnect(); } catch { /* ignore */ }
  micSource = null; micAnalyser = null;
  els.preview.srcObject = null;
  els.camBox.classList.remove('live', 'rec');
  els.recBadge.hidden = true;
  els.camState.textContent = 'Camera off';
  els.camHint.textContent = 'Your camera appears here once you start.';
}
async function acquireMedia() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera/microphone are not available in this browser.');
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 } }, audio,
    });
  } catch (videoErr) {
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio });
      s._audioOnlyFallback = true;
      return s;
    } catch { throw videoErr; }
  }
}
function attachPreview(s) {
  stream = s;
  const hasVideo = s.getVideoTracks().length > 0;
  if (hasVideo) {
    els.preview.srcObject = s;
    els.camBox.classList.add('live');
    els.camState.textContent = 'Camera on';
  } else {
    els.camState.textContent = 'Audio only';
    els.camHint.textContent = 'No camera — audio-only mode still works.';
  }
}

// ---------- recording (VAD-driven or manual) ----------
function pickRecorderMime(kind) {
  if (typeof MediaRecorder === 'undefined') return null;
  const candidates = kind === 'topic'
    ? ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
    : ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm', 'video/mp4'];
  for (const c of candidates) { try { if (MediaRecorder.isTypeSupported(c)) return c; } catch { /* ignore */ } }
  return '';
}
function fmtTime(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
/** Record until VAD ends it (or manual stop). Resolves {blob, reason}. */
function recordClip(kind, { manualOnly = false } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof MediaRecorder === 'undefined') { reject(new Error('Recording is not supported in this browser.')); return; }
    if (!stream) { reject(new Error('No camera/microphone stream.')); return; }
    let recStream = stream;
    if (kind === 'topic') {
      const tracks = stream.getAudioTracks();
      if (!tracks.length) { reject(new Error('No microphone track available.')); return; }
      recStream = new MediaStream(tracks); // audio-only topic clip: tiny + fast
    }
    const mime = pickRecorderMime(kind);
    const opts = {};
    if (mime) opts.mimeType = mime;
    if (kind === 'larp') { opts.videoBitsPerSecond = 250000; opts.audioBitsPerSecond = 32000; }
    else { opts.audioBitsPerSecond = 32000; }
    let rec;
    try { rec = new MediaRecorder(recStream, opts); } catch (e) { reject(e); return; }
    recorder = rec; recordingKind = kind; stopReason = null;
    recordingStartedAt = now();
    const preset = kind === 'topic' ? (FAST ? VAD_PRESETS.fastTopic : VAD_PRESETS.topic)
      : (FAST ? VAD_PRESETS.fastLarp : VAD_PRESETS.larp);
    const vad = manualOnly || !micAnalyser ? null : createVad({ ...preset });
    const chunks = [];
    let finished = false;
    const finish = (reason) => {
      if (finished) return; finished = true; stopReason = reason;
      clearInterval(timerId);
      els.camBox.classList.remove('rec'); els.recBadge.hidden = true; els.timer.textContent = '';
      if (rec.state !== 'inactive') { try { rec.stop(); } catch { /* onstop still fires below if stopped */ } }
    };
    rec.ondataavailable = (e) => { if (e.data?.size) chunks.push(e.data); };
    rec.onerror = () => { if (!finished) { finished = true; clearInterval(timerId); recorder = null; reject(new Error('Recording failed.')); } };
    rec.onstop = () => {
      const type = rec.mimeType || mime || (kind === 'topic' ? 'audio/webm' : 'video/webm');
      recorder = null; recordingKind = null;
      els.timer.textContent = '';
      refreshUI();
      resolve({ blob: new Blob(chunks, { type }), reason: stopReason || 'manual' });
    };
    stopActiveRecording = (reason = 'manual') => finish(reason);
    stopSpeaking(); // never record over the bouncer
    els.camBox.classList.add('rec');
    els.recBadge.hidden = !stream.getVideoTracks().length && kind !== 'topic' ? true : false;
    if (kind === 'topic') els.recBadge.hidden = stream.getVideoTracks().length === 0;
    try { rec.start(250); } catch (e) { reject(e); return; }
    refreshUI();
    const timerId = setInterval(() => {
      const elapsed = now() - recordingStartedAt;
      els.timer.textContent = `${fmtTime(elapsed)} / ${fmtTime(preset.maxMs)}`;
      if (kind === 'larp') {
        const frac = Math.max(0, 1 - elapsed / preset.maxMs);
        els.countFg.style.strokeDashoffset = String(119.4 * (1 - frac));
      }
      if (document.hidden) return; // paused while tab hidden (see visibility handler)
      if (!vad) { if (elapsed >= preset.maxMs) finish('max'); return; }
      const snap = vad.push(analyserRms(micAnalyser), now());
      if (snap.phase === 'no_speech') finish('no_speech');
      else if (snap.phase === 'ended') finish('silence');
      else if (snap.phase === 'max') finish('max');
    }, 100);
  });
}
let stopActiveRecording = null;
function waitTapToTalk() {
  return new Promise((resolve) => { tapResolve = resolve; refreshUI(); });
}
function resolveTap() {
  const r = tapResolve; tapResolve = null; tapFallback = false;
  if (r) r();
  refreshUI();
}

// ---------- encounter orchestration ----------
async function loadScenario() {
  try {
    const r = await fetchJson('/api/scenarios/random', {}, 'scenario');
    if (r.status === 200 && r.json) {
      scenario = r.json;
      els.scenarioName.textContent = scenario.name || scenario.scenario_id || '';
      els.mission.textContent = scenario.mission || '';
    }
  } catch { /* header keeps defaults; start can still proceed */ }
}

async function startEncounter() {
  if (!['idle', 'done', 'error'].includes(flow.state)) return;
  const run = ++runId;
  stopSpeaking();
  ensureAudioContext(); // inside the click gesture
  dispatch('START');
  setFlowState('starting');
  mark('startClick');
  latency.ttsMs = {}; latency.ttsFirstAudioMs = {}; latency.steps = {}; latency.polls = 0;
  manualTopic = false; tapFallback = false; pendingRetry = null;
  els.resultPanel.hidden = true;
  setStatusLine('Getting things ready…' );
  const gumPromise = acquireMedia();
  const sessPromise = (async () => {
    if (!scenario) await loadScenario();
    return fetchJson('/api/sessions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scenario_id: scenario?.scenario_id }),
    }, 'session');
  })();
  const [gum, sess] = await Promise.allSettled([gumPromise, sessPromise]);
  if (!alive(run)) return;
  if (sess.status !== 'fulfilled' || sess.value.status !== 201 || !sess.value.json?.session_id) {
    stopTracks();
    showError('Could not start the encounter. Check your connection and try again.', () => { setFlowState('idle'); startEncounter(); });
    return;
  }
  sessionId = sess.value.json.session_id;
  window.__sessionId = sessionId;
  if (gum.status === 'fulfilled') {
    attachPreview(gum.value);
    if (!setupMicGraph(gum.value)) manualTopic = true;
    if (gum.value._audioOnlyFallback) setStatusLine('No camera — audio-only mode.');
  } else {
    // Permission denied / no camera AND no mic: cannot play hands-free.
    showError('I need microphone access to talk. Allow the mic (camera optional) and try again.', () => { setFlowState('idle'); });
    return;
  }
  const greeting = sess.value.json.greeting
    || [scenario?.script?.intro, scenario?.script?.ask_topic].filter(Boolean).join(' ')
    || 'Hey. What\u2019s your topic?';
  dispatch('SESSION_READY');
  setStatusLine('');
  await speakLine(greeting, 'greeting');
  if (!alive(run)) return;
  dispatch('SPEECH_DONE'); // -> listen_topic
  await topicPhase(run);
}

async function topicPhase(run) {
  let noSpeechCount = 0;
  while (alive(run) && flow.state === 'listen_topic') {
    tapFallback = false;
    let rec;
    try { rec = await recordClip('topic', { manualOnly: manualTopic }); }
    catch (e) { showError(e.message, () => setFlowState('idle')); return; }
    if (!alive(run)) return;
    if (rec.reason === 'manual_switch') { manualTopic = true; continue; }
    if (rec.reason === 'no_speech') {
      noSpeechCount += 1;
      const nudge = scenario?.script?.ask_topic || scenario?.script?.intro || 'What\u2019s your topic?';
      if (noSpeechCount > 2) {
        tapFallback = true;
        setCaption('I didn\u2019t catch that — tap to talk when you\u2019re ready.');
        refreshUI();
        await waitTapToTalk();
        if (!alive(run)) return;
        manualTopic = true;
        continue;
      }
      await speakLine(nudge, null); // bouncer-side nudge from scenario text
      if (!alive(run)) return;
      continue;
    }
    if (!rec.blob?.size) { showError('That recording came out empty — try again.', () => setFlowState('idle')); return; }
    dispatch('CLIP_READY'); // -> topic_upload
    mark('topicClipEnd');
    const outcome = await uploadTopic(rec.blob, run);
    if (!alive(run) || outcome === 'done' || outcome === 'fatal') return;
    // outcome 'retry-topic' (422): state already returned to listen_topic
  }
}

async function uploadTopic(blob, run) {
  let res;
  try {
    const t0 = now();
    const r = await uploadRaw(`/api/sessions/${sessionId}/topic`, blob);
    recordServerTiming('topic', r.headers.get('Server-Timing'));
    latency.steps.topicUploadMs = Math.round(now() - t0);
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
    res = { status: r.status, json };
  } catch {
    showError('Network problem sending your topic. Retry?', () => { setFlowState('topic_upload'); uploadTopic(blob, run).then(() => {}); });
    return 'fatal';
  }
  if (res.status === 422 && res.json?.error === 'no_speech') {
    const msg = res.json.message || scenario?.script?.ask_topic || 'Say your topic again?';
    dispatch('NO_SPEECH'); // -> greeting (bouncer asks again)
    await speakLine(msg, null);
    if (alive(run)) dispatch('SPEECH_DONE'); // -> listen_topic
    return 'retry-topic';
  }
  if (res.status === 404) {
    showError('This session expired. Start again?', () => { setFlowState('idle'); });
    return 'fatal';
  }
  if (res.status === 429 || res.status === 503) {
    showError('The bouncer is busy just now — retry in a moment?', () => { setFlowState('topic_upload'); uploadTopic(blob, run).then(() => {}); });
    return 'fatal';
  }
  if (res.status !== 200 || !res.json) {
    showError(`Topic upload failed (${res.status}). Retry?`, () => { setFlowState('topic_upload'); uploadTopic(blob, run).then(() => {}); });
    return 'fatal';
  }
  const line = res.json.bouncer_line || '';
  dispatch('TOPIC_OK'); // -> bouncer_reply
  await speakLine(line, 'topic_reply');
  if (!alive(run)) return 'fatal';
  dispatch('SPEECH_DONE'); // -> listen_larp
  await larpPhase(run);
  return 'done';
}

async function larpPhase(run) {
  setCaption(scenario?.script?.thinking || 'Go on — pitch me.');
  let rec;
  try { rec = await recordClip('larp'); }
  catch (e) { showError(e.message, () => setFlowState('idle')); return; }
  if (!alive(run)) return;
  if (!rec.blob?.size) { showError('That recording came out empty — try again.', () => setFlowState('idle')); return; }
  dispatch('CLIP_READY'); // -> submitting
  mark('larpClipEnd');
  await uploadLarp(rec.blob, run);
}

async function uploadLarp(blob, run) {
  let res;
  try {
    const r = await uploadRaw(`/api/sessions/${sessionId}/submit`, blob);
    const text = await r.text();
    let json = null; try { json = JSON.parse(text); } catch { /* ignore */ }
    res = { status: r.status, json };
  } catch {
    showError('Network problem sending your pitch. Retry?', () => { setFlowState('submitting'); uploadLarp(blob, run); });
    return;
  }
  if (res.status === 404) { showError('This session expired. Start again?', () => setFlowState('idle')); return; }
  if (res.status === 429 || res.status === 503) {
    showError('The bouncer is busy just now — retry in a moment?', () => { setFlowState('submitting'); uploadLarp(blob, run); });
    return;
  }
  if (res.status !== 202 && res.status !== 200) {
    showError(`Could not send your pitch (${res.status}). Retry?`, () => { setFlowState('submitting'); uploadLarp(blob, run); });
    return;
  }
  dispatch('SUBMITTED'); // -> judging
  await judge(run);
}

async function judge(run) {
  const lines = fillerLines(scenario);
  let fillerIdx = 0;
  let lastFillerAt = 0;
  const useFiller = (force = false) => {
    if (!lines.length) return;
    if (!force && now() - lastFillerAt < 2200) return;
    lastFillerAt = now();
    const line = pickFiller(lines, fillerIdx++);
    setCaption(line);
    if (els.voiceOn.checked) browserSpeak(line, 2500).catch(() => {}); // fire-and-forget, non-blocking
  };
  useFiller(true);
  let attempt = 0;
  let delay = pollDelayMs(0); // first poll after 500 ms
  const deadline = Date.now() + 120000;
  while (alive(run) && Date.now() < deadline) {
    await sleep(delay);
    if (!alive(run)) return;
    latency.polls += 1;
    let r;
    try { r = await fetchJson(`/api/sessions/${sessionId}/result`, {}, 'result'); }
    catch { setStatusLine('Still judging — connection hiccup, retrying…'); delay = pollDelayMs(attempt++); useFiller(); continue; }
    if (r.status === 404) { showError('This session expired. Start again?', () => setFlowState('idle')); return; }
    if (r.status === 429) {
      delay = pollDelayMs(attempt++, parseRetryAfter(r.headers.get('Retry-After')));
      setStatusLine('Bouncer is busy — checking again shortly…');
      useFiller();
      continue;
    }
    if (r.status !== 200 || !r.json) {
      delay = pollDelayMs(attempt++);
      setStatusLine('Still judging…');
      useFiller();
      continue;
    }
    if (r.json.status === 'done') {
      stopSpeaking();
      setStatusLine('');
      step('larpEndToVerdictTextMs', 'larpClipEnd');
      dispatch('RESULT_READY'); // -> verdict
      renderResult(r.json);
      const spoken = `${r.json.access === 'granted' ? 'Access granted.' : 'Access denied.'} ${r.json.review_line || ''}`.trim();
      await speakLine(spoken, 'verdict'); // falls back to browser voice internally
      if (!alive(run)) return;
      dispatch('SPEECH_DONE'); // -> done (result stays on screen)
      setStatusLine('');
      return;
    }
    if (r.json.status === 'error') {
      showError(r.json.message || 'Judging failed, please play again.', () => setFlowState('idle'));
      return;
    }
    // processing: stage / queue_position drive the status line
    const stage = r.json.stage || 'judging';
    setStatusLine(stage === 'queued'
      ? `Queued${r.json.queue_position ? ` (#${r.json.queue_position})` : ''} — judging almost…`
      : stage === 'transcribing' ? 'Listening back to your pitch…' : 'Judging your pitch…');
    useFiller();
    delay = pollDelayMs(attempt++);
  }
  if (alive(run)) showError('Judging timed out. Please try again.', () => setFlowState('idle'));
}

function renderResult(result) {
  // Score/required/access come ONLY from the server response.
  const score = clampScore(result.score);
  const required = clampScore(result.required);
  const granted = result.access === 'granted';
  els.resultPanel.hidden = false;
  els.scoreValue.textContent = result.score === undefined || result.score === null ? '–' : String(score);
  els.requiredValue.textContent = result.required === undefined || result.required === null ? '' : `needs ${required} to get in`;
  const fg = els.scoreFg;
  fg.classList.remove('granted', 'denied');
  if (granted || !granted) fg.classList.add(granted ? 'granted' : 'denied');
  const { circumference, dashOffset } = scoreRingDash(score, 58);
  fg.style.strokeDasharray = String(circumference);
  fg.style.strokeDashoffset = String(circumference);
  // required marker: rotate a tick to the required position on the ring
  els.requiredMarker.setAttribute('transform', `rotate(${required * 3.6} 70 70)`);
  requestAnimationFrame(() => { fg.style.strokeDashoffset = String(dashOffset); });
  els.accessLabel.textContent = granted ? 'ACCESS GRANTED' : 'ACCESS DENIED';
  els.accessLabel.className = `access-label ${granted ? 'granted' : 'denied'}`;
  els.accessLabel.dataset.access = result.access || '';
  els.reviewLine.textContent = result.review_line || '';
  els.highlights.replaceChildren();
  for (const h of (Array.isArray(result.highlights) ? result.highlights : [])) {
    const li = document.createElement('li');
    li.textContent = h; // plain text only
    els.highlights.appendChild(li);
  }
  els.resultPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// ---------- reset / discard / cancel ----------
async function discardEncounter({ deleteRemote = true, focusStart = true } = {}) {
  runId += 1;
  const id = sessionId;
  stopSpeaking();
  stopActiveRecording?.('cancelled');
  stopTracks();
  recorder = null; recordingKind = null; tapResolve = null; tapFallback = false;
  if (deleteRemote) await deleteSession(id);
  sessionId = null; window.__sessionId = null;
  els.resultPanel.hidden = true;
  setCaption(''); setStatusLine(''); els.timer.textContent = '';
  setFlowState('idle');
  if (focusStart) els.btnStart.focus?.();
}

els.btnStart.addEventListener('click', () => { startEncounter(); });
els.btnDone.addEventListener('click', () => stopActiveRecording?.('manual'));
els.btnLarp.addEventListener('click', () => stopActiveRecording?.('manual'));
els.btnFinish.addEventListener('click', () => stopActiveRecording?.('manual'));
els.btnTalk.addEventListener('click', () => resolveTap());
els.btnTopic.addEventListener('click', () => {
  manualTopic = true;
  if (recorder && recordingKind === 'topic') stopActiveRecording?.('manual_switch');
  else if (tapFallback) resolveTap();
});
els.btnRetry.addEventListener('click', () => {
  const fn = pendingRetry; pendingRetry = null;
  if (fn) { fn(); } else setFlowState('idle');
});
els.btnCancel.addEventListener('click', () => { discardEncounter(); });
els.btnDiscard.addEventListener('click', () => { discardEncounter(); });
els.btnDiscardData.addEventListener('click', () => { discardEncounter(); });
els.btnPlayAgain.addEventListener('click', async () => {
  const old = sessionId;
  runId += 1; stopSpeaking(); stopTracks();
  await deleteSession(old);
  sessionId = null; els.resultPanel.hidden = true; setCaption(''); setStatusLine('');
  setFlowState('idle');
  startEncounter();
});
els.voiceOn.addEventListener('change', () => { if (!els.voiceOn.checked) stopSpeaking(); });

// Keyboard: Space = push-to-talk / finish fallback, Esc = cancel, L = latency.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (!['idle', 'done'].includes(flow.state)) discardEncounter();
    return;
  }
  if (e.key === 'l' || e.key === 'L') {
    if (!/INPUT|TEXTAREA/.test(document.activeElement?.tagName || '')) {
      els.latencyPanel.hidden = !els.latencyPanel.hidden;
      if (!els.latencyPanel.hidden) els.latencyPanel.open = true;
    }
    return;
  }
  if (e.code !== 'Space') return;
  const tag = document.activeElement?.tagName || '';
  if (tag === 'BUTTON' || tag === 'INPUT') return; // native button activation wins
  e.preventDefault();
  if (flow.state === 'listen_larp' && recorder) stopActiveRecording?.('manual');
  else if (flow.state === 'listen_topic') {
    if (tapFallback) { spaceHeldRecording = true; resolveTap(); }
    else if (manualTopic && !recorder) { /* manualOnly loop starts its own recording */ }
  }
});
document.addEventListener('keyup', (e) => {
  if (e.code !== 'Space') return;
  if (spaceHeldRecording && recorder && recordingKind === 'topic' && manualTopic) stopActiveRecording?.('manual');
  spaceHeldRecording = false;
});

// Tab hidden: pause listening/recording; resume on return.
document.addEventListener('visibilitychange', () => {
  if (!recorder) return;
  try {
    if (document.hidden && recorder.state === 'recording' && recorder.pause) recorder.pause();
    else if (!document.hidden && recorder.state === 'paused' && recorder.resume) recorder.resume();
  } catch { /* ignore */ }
});

// Leave: stop tracks and delete the session (keepalive fetch survives unload).
window.addEventListener('pagehide', () => {
  runId += 1;
  stopSpeaking();
  try { stopActiveRecording?.('cancelled'); } catch { /* ignore */ }
  if (sessionId) {
    try { fetch(`${apiBase}/api/sessions/${sessionId}`, { method: 'DELETE', keepalive: true }).catch(() => {}); } catch { /* ignore */ }
  }
  stopTracks();
});

loadScenario().then(() => refreshUI()).catch(() => refreshUI());
refreshUI();
renderLatency();
