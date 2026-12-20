import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const raw = readFileSync(join(here, 'scenarios.seed.json'), 'utf8');

let scenarios;
test('JSON parses as an array of 6 scenarios', () => {
  scenarios = JSON.parse(raw);
  assert.ok(Array.isArray(scenarios), 'top level must be an array');
  assert.equal(scenarios.length, 6);
});

const BANDS = ['granted_strong', 'granted', 'denied', 'denied_hard', 'too_quiet', 'injection'];
const TOPIC_BANDS = ['granted_strong', 'granted', 'denied', 'denied_hard'];
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const TOPIC_60 = 'x'.repeat(60);

function substitute(str) {
  return str.split('{topic}').join(TOPIC_60);
}

function allStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) allStrings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) allStrings(v, out);
  return out;
}

test('ids are unique slugs', () => {
  assert.ok(scenarios, 'parsed scenarios available');
  const ids = scenarios.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, 'ids must be unique');
  for (const id of ids) assert.match(id, SLUG_RE, `id ${id} must be a slug`);
});

test('exactly one character_card, shaped correctly; the rest null', () => {
  assert.ok(scenarios);
  const withCard = scenarios.filter((s) => s.character_card !== null);
  assert.equal(withCard.length, 1, 'exactly 1 scenario must have a character_card');
  assert.equal(scenarios.filter((s) => s.character_card === null).length, 5);
  for (const s of withCard) {
    const card = s.character_card;
    for (const key of ['name', 'invitation', 'reason']) {
      assert.equal(typeof card[key], 'string', `${s.id} character_card.${key} must be a string`);
      assert.ok(card[key].trim().length > 0, `${s.id} character_card.${key} must be non-empty`);
    }
    assert.ok(Array.isArray(card.facts), `${s.id} character_card.facts must be an array`);
    assert.ok(card.facts.length >= 1, `${s.id} character_card.facts must not be empty`);
    for (const fact of card.facts) {
      assert.equal(typeof fact, 'string');
      assert.ok(fact.trim().length > 0, `${s.id} character_card fact must be non-empty`);
      assert.ok(fact.length <= 240, `${s.id} character_card fact too long`);
    }
  }
});

test('every scenario has core fields, script shape, and enabled true', () => {
  assert.ok(scenarios);
  for (const s of scenarios) {
    assert.equal(typeof s.name, 'string');
    assert.ok(s.name.trim().length > 0, `${s.id} name non-empty`);
    assert.equal(typeof s.mission, 'string');
    assert.ok(s.mission.trim().length > 0, `${s.id} mission non-empty`);
    assert.equal(s.enabled, true, `${s.id} enabled must be true`);
    assert.ok(s.script && typeof s.script === 'object', `${s.id} script present`);
    for (const key of ['intro', 'ask_topic', 'start_larp', 'thinking']) {
      assert.equal(typeof s.script[key], 'string', `${s.id} script.${key} must be a string`);
      assert.ok(s.script[key].trim().length > 0, `${s.id} script.${key} non-empty`);
    }
    assert.ok(s.script.intro.endsWith('?'), `${s.id} intro should end asking for the topic`);
    assert.ok(
      s.script.start_larp.includes('{topic}'),
      `${s.id} script.start_larp must contain {topic}`,
    );
    assert.ok(
      substitute(s.script.start_larp).length <= 240,
      `${s.id} start_larp too long after 60-char topic substitution`,
    );
    assert.ok(Array.isArray(s.script.judging_lines), `${s.id} judging_lines must be an array`);
    assert.ok(
      s.script.judging_lines.length >= 3 && s.script.judging_lines.length <= 5,
      `${s.id} judging_lines must have 3-5 entries`,
    );
    for (const line of s.script.judging_lines) {
      assert.equal(typeof line, 'string');
      assert.ok(line.trim().length > 0, `${s.id} judging_line non-empty`);
    }
  }
});

test('all template bands present with 3-5 non-empty strings, topic and length rules', () => {
  assert.ok(scenarios);
  for (const s of scenarios) {
    assert.ok(s.templates && typeof s.templates === 'object', `${s.id} templates present`);
    for (const band of BANDS) {
      const lines = s.templates[band];
      assert.ok(Array.isArray(lines), `${s.id} templates.${band} must be an array`);
      assert.ok(
        lines.length >= 3 && lines.length <= 5,
        `${s.id} templates.${band} must have 3-5 strings`,
      );
      for (const line of lines) {
        assert.equal(typeof line, 'string', `${s.id} templates.${band} entry must be a string`);
        assert.ok(line.trim().length > 0, `${s.id} templates.${band} entry non-empty`);
        assert.ok(line.length <= 200, `${s.id} templates.${band} entry over 200 chars: ${line}`);
        assert.ok(
          substitute(line).length <= 240,
          `${s.id} templates.${band} entry over 240 chars after topic substitution: ${line}`,
        );
      }
      if (TOPIC_BANDS.includes(band)) {
        const withTopic = lines.filter((l) => l.includes('{topic}')).length;
        assert.ok(
          withTopic >= Math.ceil(lines.length / 2),
          `${s.id} templates.${band}: at least half the strings must contain {topic} (got ${withTopic}/${lines.length})`,
        );
      }
    }
  }
});

test('no angle brackets anywhere in the seed data', () => {
  assert.ok(scenarios);
  for (const str of allStrings(scenarios)) {
    assert.ok(!str.includes('<'), `seed string contains <: ${str}`);
    assert.ok(!str.includes('>'), `seed string contains >: ${str}`);
  }
});
