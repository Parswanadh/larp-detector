// Offline unit tests for web/play/flow.js (pure logic, synthetic samples).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STATES, STATE_LABELS, TRANSITIONS, nextState, canTransition, createFlow,
  rmsOf, rmsOfBytes, createVad, VAD_PRESETS,
  pollDelayMs, parseRetryAfter, parseServerTiming,
  pickFiller, fillerLines, clampScore, scoreRingDash,
} from '../../web/play/flow.js';

test('happy-path state machine walks the whole encounter', () => {
  const f = createFlow();
  assert.equal(f.state, 'idle');
  const walk = [
    ['START', 'starting'], ['SESSION_READY', 'greeting'], ['SPEECH_DONE', 'listen_topic'],
    ['CLIP_READY', 'topic_upload'], ['TOPIC_OK', 'bouncer_reply'], ['SPEECH_DONE', 'listen_larp'],
    ['CLIP_READY', 'submitting'], ['SUBMITTED', 'judging'], ['RESULT_READY', 'verdict'],
    ['SPEECH_DONE', 'done'], ['RESTART', 'idle'],
  ];
  for (const [ev, want] of walk) { f.dispatch(ev); assert.equal(f.state, want, `${ev} -> ${want}`); }
});

test('illegal transitions are no-ops; error branches exist from every active state', () => {
  assert.equal(nextState('idle', 'CLIP_READY'), 'idle');
  assert.equal(nextState('greeting', 'RESULT_READY'), 'greeting');
  assert.equal(canTransition('listen_topic', 'CLIP_READY'), true);
  assert.equal(canTransition('listen_topic', 'RESULT_READY'), false);
  for (const s of ['starting', 'listen_topic', 'topic_upload', 'listen_larp', 'submitting', 'judging']) {
    assert.equal(nextState(s, 'ERROR'), 'error', s);
    assert.equal(nextState(s, 'CANCEL'), 'idle', s);
  }
  assert.equal(nextState('topic_upload', 'NO_SPEECH'), 'greeting');
  assert.equal(nextState('error', 'RETRY'), 'idle');
  for (const s of STATES) assert.ok(typeof STATE_LABELS[s] === 'string' && STATE_LABELS[s], s);
  for (const ev of Object.keys(TRANSITIONS)) assert.ok(TRANSITIONS[ev]);
});

test('rms helpers over synthetic samples', () => {
  assert.equal(rmsOf([]), 0);
  assert.ok(Math.abs(rmsOf([0.5, -0.5, 0.5, -0.5]) - 0.5) < 1e-9);
  assert.equal(rmsOf(new Float32Array([0, 0, 0])), 0);
  assert.equal(rmsOfBytes(new Uint8Array([128, 128, 128])), 0);
  assert.ok(Math.abs(rmsOfBytes(new Uint8Array([255, 0, 255, 0])) - Math.sqrt(((127 / 128) ** 2 + 1) / 2)) < 1e-9);
});

function drive(vad, frames) {
  // frames: [level, durationMs] segments sampled every 100 ms
  let t = 1000; let last = null;
  vad.push(0, t);
  for (const [level, ms] of frames) {
    for (let waited = 0; waited < ms; waited += 100) { t += 100; last = vad.push(level, t); }
  }
  return last;
}

test('VAD topic: speech then 1.2s silence ends the clip', () => {
  const vad = createVad({ ...VAD_PRESETS.topic });
  const end = drive(vad, [[0.2, 1000], [0.005, 1400]]);
  assert.equal(end.phase, 'ended');
  assert.equal(end.reason, 'silence');
  assert.ok(end.speechMs >= 400, `speechMs=${end.speechMs}`);
});

test('VAD: short blip under minSpeech does not end on silence', () => {
  const vad = createVad({ ...VAD_PRESETS.topic });
  const mid = drive(vad, [[0.2, 200], [0.005, 1300]]);
  assert.notEqual(mid.phase, 'ended'); // only ~200ms speech heard
  assert.equal(mid.heardSpeech, true);
});

test('VAD: hysteresis — level between thresholds keeps speaking, floor adapts', () => {
  const vad = createVad({ ...VAD_PRESETS.topic });
  drive(vad, [[0.01, 2000]]);
  assert.ok(vad.floor >= 0.002 && vad.floor < 0.045, `floor=${vad.floor}`);
  const vad2 = createVad({ ...VAD_PRESETS.topic });
  drive(vad2, [[0.25, 800]]);
  const mid = vad2.push(0.035, 1000 + 900); // above end threshold, below start
  assert.equal(mid.phase, 'speaking');
  assert.equal(mid.silentMs, 0);
});

test('VAD: no speech for topic budget -> no_speech; clip caps at max', () => {
  const vad = createVad({ minSpeechMs: 400, silenceEndMs: 1200, noSpeechMs: 800, maxMs: 60000 });
  assert.equal(drive(vad, [[0.002, 900]]).phase, 'no_speech');
  const vad2 = createVad({ minSpeechMs: 400, silenceEndMs: 60000, noSpeechMs: 0, maxMs: 1000, startThreshold: 0.04, endThreshold: 0.02, minLevel: 0.01 });
  assert.equal(drive(vad2, [[0.3, 1100]]).phase, 'max');
});

test('VAD larp preset needs 5s speech before silence can end it', () => {
  const vad = createVad({ ...VAD_PRESETS.larp });
  const early = drive(vad, [[0.2, 2000], [0.005, 2600]]);
  assert.notEqual(early.phase, 'ended');
  const vad2 = createVad({ ...VAD_PRESETS.larp });
  assert.equal(drive(vad2, [[0.2, 5500], [0.005, 2600]]).phase, 'ended');
});

test('poll schedule: 500ms first, 700ms after, Retry-After honoured and capped', () => {
  assert.equal(pollDelayMs(0), 500);
  assert.equal(pollDelayMs(1), 700);
  assert.equal(pollDelayMs(9), 700);
  assert.equal(pollDelayMs(3, 3000), 3000);
  assert.equal(pollDelayMs(3, 60000), 8000);
  assert.equal(pollDelayMs(3, 100), 500);
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter(''), 0);
  assert.equal(parseRetryAfter(null), 0);
});

test('Server-Timing parsing', () => {
  assert.deepEqual(parseServerTiming('extract;dur=3, stt;dur=456.5, llm;dur=5, total;dur=789'),
    { extract: 3, stt: 456.5, llm: 5, total: 789 });
  assert.deepEqual(parseServerTiming(''), {});
  assert.deepEqual(parseServerTiming(null), {});
  assert.deepEqual(parseServerTiming('total;dur=12'), { total: 12 });
});

test('filler rotation comes from scenario content only', () => {
  const sc = { script: { judging_lines: ['Hmm…', 'Interesting…'], thinking: 'Let me think…' } };
  assert.deepEqual(fillerLines(sc), ['Hmm…', 'Interesting…', 'Let me think…']);
  assert.equal(pickFiller(fillerLines(sc), 0), 'Hmm…');
  assert.equal(pickFiller(fillerLines(sc), 4), 'Interesting…');
  assert.equal(pickFiller(fillerLines(sc), -1), 'Let me think…');
  assert.equal(pickFiller([], 2), '');
  assert.equal(pickFiller(null, 0), '');
  assert.deepEqual(fillerLines({}), []);
});

test('score ring is visual-only clamping (never an access decision)', () => {
  assert.equal(clampScore(80), 80);
  assert.equal(clampScore(-5), 0);
  assert.equal(clampScore(140), 100);
  assert.equal(clampScore('42.6'), 43);
  const { circumference, dashOffset } = scoreRingDash(50, 10);
  assert.ok(Math.abs(circumference - 62.83) < 0.01);
  assert.ok(Math.abs(dashOffset - circumference / 2) < 0.01);
  assert.ok(Math.abs(scoreRingDash(100, 10).dashOffset) < 1e-9);
});
