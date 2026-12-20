// The briefing once showed the character's internal LLM style rules to players
// ("VOICE: earnest…", "CALLBACK RULE: …") because they were stored in character_card.facts.
// Style rules now live in the admin-only `persona_rules`; public endpoints must never return them.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../index.js';
import { createFakeDeps } from './fakes.js';
import { publicScenario, publicCard } from './db.js';
import { personaStyle } from '../voice/lines.js';

const CARD = { name: 'Ivy', invitation: 'A colour-coded invitation.', reason: 'Because.', facts: ['Day 3 on the job'], persona_rules: ['VOICE: earnest and flustered.', 'CALLBACK RULE: repeat the topic words.'] };
const SCRIPT = { intro: 'hi', ask_topic: 'topic?', start_larp: 'go on, {topic}', thinking: '...', judging_lines: ['a', 'b'] };
const TEMPLATES = { granted_strong: ['a {topic}'], granted: ['b'], denied: ['c'], denied_hard: ['d'], too_quiet: ['q'], injection: ['e'] };

describe('persona_rules never reach players', () => {
  test('publicCard / publicScenario strip persona_rules; facts stay', () => {
    assert.deepEqual(Object.keys(publicCard(CARD)).sort(), ['facts', 'invitation', 'name', 'reason']);
    const p = publicScenario({ id: 'x', name: 'X', mission: 'm', character_card: CARD, script: SCRIPT });
    assert.equal(JSON.stringify(p).includes('persona_rules'), false);
    assert.equal(JSON.stringify(p).includes('CALLBACK RULE'), false);
    assert.deepEqual(p.character_card.facts, ['Day 3 on the job']);
    assert.equal(publicCard(null), null);
  });

  test('personaStyle feeds persona_rules to the model, facts as flavour', () => {
    const s = personaStyle({ name: 'X', character_card: CARD, script: SCRIPT });
    assert.ok(s.includes('Style rules: VOICE: earnest and flustered.'));
    assert.ok(s.includes('Facts (style only): Day 3 on the job'));
  });

  test('HTTP: admin accepts persona_rules (validated), public random/list never returns them', async () => {
    const mediaDir = mkdtempSync(join(tmpdir(), 'larp-pl-media-')); const dbDir = mkdtempSync(join(tmpdir(), 'larp-pl-db-'));
    const fake = createFakeDeps({});
    const app = await createServer({ adminToken: 'test-token-1234-abcdefghijklmnop', dbPath: join(dbDir, 't.db'), port: 0, mediaDir, ai: fake.ai, deps: fake.deps, expensiveLimit: 1000, greetingPoolSize: 0 });
    const H = { Authorization: 'Bearer test-token-1234-abcdefghijklmnop', 'Content-Type': 'application/json' };
    try {
      const bad = await fetch(`${app.url}/api/scenarios`, { method: 'POST', headers: H, body: JSON.stringify({ name: 'Leak Bad', mission: 'm', character_card: { ...CARD, persona_rules: [123] }, script: SCRIPT, templates: TEMPLATES }) });
      assert.equal(bad.status, 400);
      const ok = await fetch(`${app.url}/api/scenarios`, { method: 'POST', headers: H, body: JSON.stringify({ name: 'Leak Test', mission: 'm', character_card: CARD, script: SCRIPT, templates: TEMPLATES, enabled: true }) });
      assert.ok(ok.status === 200 || ok.status === 201, await ok.text());
      const adminGet = await (await fetch(`${app.url}/api/scenarios/leak-test`, { headers: H })).text();
      assert.ok(adminGet.includes('persona_rules'), 'admin sees persona_rules');
      // disable every other scenario so random must return ours, then check ALL public views
      const all = await (await fetch(`${app.url}/api/scenarios`, { headers: H })).json();
      for (const s of (Array.isArray(all) ? all : all.scenarios)) if ((s.id || s.scenario_id) !== 'leak-test') await fetch(`${app.url}/api/scenarios/${s.id || s.scenario_id}`, { method: 'PUT', headers: H, body: JSON.stringify({ enabled: false }) });
      for (let i = 0; i < 3; i++) {
        const pub = await (await fetch(`${app.url}/api/scenarios/random`)).text();
        assert.ok(pub.includes('Leak Test'));
        assert.equal(pub.includes('persona_rules'), false, pub);
        assert.equal(pub.includes('CALLBACK RULE'), false, pub);
      }
      const sess = await (await fetch(`${app.url}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).text();
      assert.equal(sess.includes('persona_rules'), false);
    } finally { await app.close(); rmSync(mediaDir, { recursive: true, force: true }); rmSync(dbDir, { recursive: true, force: true }); }
  });
});
