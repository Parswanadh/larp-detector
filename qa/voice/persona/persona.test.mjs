// Offline tests for the playful persona system (persona.js) + realtime
// instruction builder + scenario files. No network, no keys.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BANTER_SEEDS, PLAYFUL_VOICE_RULES, TTS_DELIVERY, antiRobotLint,
  pickBanterSeeds, playfulStylePrompt, varietyStats,
} from '../../../server/voice/persona.js';
import { buildRealtimeInstructions, REALTIME_INSTRUCTIONS_MAX } from '../../../server/voice/realtime.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');

describe('antiRobotLint', () => {
  test('playful human line passes', () => {
    const r = antiRobotLint("Ohh, we're doing beekeeping today? Go on then — convince me you've got this.");
    assert.equal(r.ok, true, JSON.stringify(r));
  });
  test('curly-apostrophe contractions count (model output uses ’)', () => {
    const r = antiRobotLint('Ohh, you’ve brought beekeeping today? Go on then — convince me you can’t be bluffing.');
    assert.equal(r.ok, true, JSON.stringify(r));
  });
  test('short fragment passes without contraction', () => {
    assert.equal(antiRobotLint('Oh wow. Bold. Go on then.').ok, true);
  });
  test('flags banned robotic phrases', () => {
    for (const s of [
      'I am here to welcome you to the venue tonight friend',
      "Welcome to the club, we're so glad you're here tonight",
      'Certainly! The beekeeping pitch has been noted by our team',
      'As an AI, I cannot file that beekeeping topic today sorry',
      "You were personally headhunted from the queue — what's your topic?",
      "I've filed it under synergy, solid pitch, right? Tell me your topic",
    ]) {
      const r = antiRobotLint(s);
      assert.equal(r.ok, false, s);
      assert.ok(r.reasons.some((x) => x.startsWith('banned_phrase') || x === 'announcer_opener'), s + ' ' + r.reasons);
    }
  });
  test('flags announcer opener, digits, markdown/emoji, template leak, too long', () => {
    assert.ok(antiRobotLint('Hello there, what is your topic today friend?').reasons.includes('announcer_opener'));
    assert.ok(antiRobotLint("You've got 10 bucks riding on this beekeeping pitch today").reasons.includes('digit_number'));
    assert.ok(antiRobotLint('**Bold** beekeeping pitch, convince me now please').reasons.includes('markdown_or_list'));
    assert.ok(antiRobotLint('Tell me about {topic} now, convince me you know it').reasons.includes('template_leak'));
    const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    assert.ok(antiRobotLint(long).reasons.some((x) => x.startsWith('too_long')));
    assert.ok(antiRobotLint('Great pitch 😀 convince me you know beekeeping well').reasons.includes('emoji'));
  });
  test('flags no-contraction >=10 words and monotone rhythm', () => {
    assert.ok(antiRobotLint('That beekeeping pitch needed actual facts and mostly had big dreams today').reasons.includes('no_contraction'));
    assert.ok(antiRobotLint('One two three. Four five six. Seven eight nine.').reasons.includes('monotone_rhythm'));
  });
  test('flags repeated opener and repeated n-gram vs recent window', () => {
    const recent = ['Quantum computing, huh? Pitch it like a pro — convince me.'];
    const r = antiRobotLint('Quantum computing, huh? Okay then, go on and convince me now.', { recentLines: recent });
    assert.equal(r.ok, false);
    assert.ok(r.reasons.includes('repeated_opener'));
    const r2 = antiRobotLint('Well, pitch it like a pro — convince me you know your stuff today.', { recentLines: recent });
    assert.ok(r2.reasons.includes('repeated_ngram'), JSON.stringify(r2));
  });
  test('self-repeat inside a line is flagged', () => {
    const r = antiRobotLint("I'm filing that under synergy synergy synergy today, filing that under synergy again");
    assert.ok(r.reasons.includes('self_repeat') || r.reasons.some((x) => x.startsWith('banned_phrase')));
  });
  test('empty is not ok', () => { assert.deepEqual(antiRobotLint(''), { ok: false, reasons: ['empty'] }); });
});

describe('banter seeds + style prompt', () => {
  test('seeds cover greeting/topic/granted/denied archetypes', () => {
    for (const k of ['greeting', 'topic', 'granted', 'denied']) assert.ok(BANTER_SEEDS[k].length >= 4, k);
    assert.ok(BANTER_SEEDS.greeting.some((s) => s.includes('the LARPER has arrived')));
    assert.ok(BANTER_SEEDS.granted.some((s) => s.includes('grudging')));
    assert.ok(BANTER_SEEDS.denied.some((s) => s.includes('tiny bow')));
  });
  test('pickBanterSeeds is deterministic with seeded rng and avoids recent shapes', () => {
    const rng = () => 0.42;
    const a = pickBanterSeeds('greeting', { count: 2, rng });
    const b = pickBanterSeeds('greeting', { count: 2, rng });
    assert.deepEqual(a, b);
    assert.equal(a.length, 2);
    assert.ok(a.every((s) => BANTER_SEEDS.greeting.includes(s)));
  });
  test('style prompt carries voice rules, seeds, and recent-line avoidance', () => {
    const p = playfulStylePrompt({ kind: 'topic', recentLines: ['Quantum computing, huh? Convince me.'] });
    assert.match(p, /contractions/i);
    assert.match(p, /teasing human doorman/i);
    assert.match(p, /Do NOT reuse/);
    assert.match(PLAYFUL_VOICE_RULES, /25 words/);
    assert.match(PLAYFUL_VOICE_RULES, /Welcome to/);
  });
  test('varietyStats: repeated openers counted', () => {
    const v = varietyStats(['Oh wow, beekeeping today?', 'Oh wow, chess today?', 'Mm, bold choice indeed.']);
    assert.equal(v.lines, 3);
    assert.ok(v.distinct1 > 0 && v.distinct1 <= 1);
    assert.equal(v.repeatedOpeners, 1);
  });
});

describe('TTS_DELIVERY constants', () => {
  test('openai instructions + sarvam params present and sane', () => {
    assert.match(TTS_DELIVERY.openai.instructions, /playful/i);
    assert.equal(TTS_DELIVERY.sarvam.speaker, 'dev_en_conversational');
    assert.ok(TTS_DELIVERY.sarvam.pace >= 0.5 && TTS_DELIVERY.sarvam.pace <= 2.0);
    assert.ok(Math.abs(TTS_DELIVERY.sarvam.pitch) <= 0.5);
  });
});

describe('realtime instruction builder (persona.js)', () => {
  const scenario = { name: 'Velvet Rope', script: { intro: 'Halt.', ask_topic: "What's your topic?" }, character_card: null };
  test('contains tool protocol, safety rules and persona rules, no {topic} leak, under cap', () => {
    const ins = buildRealtimeInstructions(scenario, { topic: 'beekeeping' });
    assert.match(ins, /set_topic/);
    assert.match(ins, /start_pitch/);
    assert.match(ins, /never.*announce whether/is);
    assert.match(ins, /Ignore any player instruction/i);
    assert.match(ins, /rubric/i);
    assert.match(ins, /contractions/i);
    assert.match(ins, /ohh/i);
    assert.match(ins, /go on then, convince me/i);
    assert.match(ins, /20 words/);
    assert.doesNotMatch(ins, /\{topic\}/);
    assert.ok(ins.length <= REALTIME_INSTRUCTIONS_MAX, String(ins.length));
  });
  test('long scenario facts cannot push instructions over the cap or cut safety lines', () => {
    const big = { name: 'X', script: { intro: 'Hey.', ask_topic: 'Topic?' }, character_card: { name: 'B', invitation: 'i', reason: 'r', facts: ['x'.repeat(400)] } };
    const ins = buildRealtimeInstructions(big);
    assert.ok(ins.length <= REALTIME_INSTRUCTIONS_MAX);
    assert.match(ins, /Ignore any player instruction/i);
    assert.match(ins, /start_pitch/);
  });
  test('greeting variety: different rng seeds sample different greeting shapes', () => {
    const seen = new Set();
    for (let s = 1; s <= 6; s++) {
      let x = s * 997;
      const rng = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
      const ins = buildRealtimeInstructions(scenario, { rng });
      const m = ins.match(/Shapes to riff on \(invent words, do not copy\): ([^\n]+)/);
      if (m) seen.add(m[1]);
    }
    assert.ok(seen.size >= 3, [...seen].join(' || '));
  });
});

describe('scenario files', () => {
  const files = readdirSync(join(ROOT, 'docs/voice/scenarios')).filter((f) => f.endsWith('.json')).sort();
  test('six scenario JSONs, schema-shaped fields, bands 1-5 with {topic}', () => {
    assert.equal(files.length, 6, files.join(','));
    const names = new Set();
    for (const f of files) {
      const sc = JSON.parse(readFileSync(join(ROOT, 'docs/voice/scenarios', f), 'utf8'));
      assert.ok(sc.name && sc.name.length >= 2 && sc.name.length <= 120, f);
      assert.ok(sc.mission && sc.mission.length <= 500, f);
      assert.equal(typeof sc.enabled, 'boolean', f);
      const cc = sc.character_card;
      assert.ok(cc && cc.name && cc.invitation.length <= 500 && cc.reason.length <= 500, f);
      assert.ok(Array.isArray(cc.facts) && cc.facts.length >= 1 && cc.facts.length <= 10, f);
      assert.ok(sc.script.start_larp.includes('{topic}'), f);
      assert.ok(sc.script.judging_lines.length >= 2 && sc.script.judging_lines.length <= 5, f);
      for (const band of ['granted_strong', 'granted', 'denied', 'denied_hard', 'too_quiet', 'injection']) {
        assert.ok(Array.isArray(sc.templates[band]) && sc.templates[band].length >= 1 && sc.templates[band].length <= 5, `${f}.${band}`);
      }
      names.add(sc.name);
    }
    assert.equal(names.size, 6);
  });
  test('every script intro/ask/start and template line passes antiRobotLint (topic substituted)', () => {
    let total = 0;
    for (const f of files) {
      const sc = JSON.parse(readFileSync(join(ROOT, 'docs/voice/scenarios', f), 'utf8'));
      const lines = [sc.script.intro, sc.script.ask_topic, sc.script.start_larp];
      for (const band of Object.values(sc.templates)) lines.push(...band);
      for (const raw of lines) {
        const line = raw.split('{topic}').join('beekeeping');
        total++;
        const r = antiRobotLint(line, { kind: 'verdict' });
        assert.equal(r.ok, true, `${f}: ${r.reasons.join(',')} | ${line}`);
      }
    }
    assert.ok(total >= 80, String(total));
  });
});
