// DOM-free checks of admin/lib.js. Run: node --test admin/
import test from 'node:test';
import assert from 'node:assert/strict';
import { computeShares, detailsToMap, diffRule, formatShare, slugify, validateField, validateRule } from './lib.js';

const good = { name: 'Name dropping', category: 'content', signal: 'transcript', weight: 10, prompt: '0 = none, 1 = constant name dropping.' };

test('validateRule accepts a valid new rule and mirrors contract limits', () => {
  assert.deepEqual(validateRule(good), []);
  const bad = validateRule({ name: 'a', description: 'x'.repeat(241), category: 'x', signal: 'y', weight: 0, prompt: 'short', enabled: 'yes', extra: 1 });
  assert.deepEqual(bad.map((e) => e.field).sort(), ['category', 'description', 'enabled', 'extra', 'name', 'prompt', 'signal', 'weight']);
});

test('required fields enforced for create, not for partial update', () => {
  assert.deepEqual(validateRule({}).map((e) => e.field).sort(), ['category', 'name', 'prompt', 'signal', 'weight']);
  assert.deepEqual(validateRule({ weight: 5 }, { partial: true }), []);
  assert.equal(validateRule({}, { partial: true }).length, 1); // empty body -> 400
});

test('boundaries', () => {
  assert.equal(validateField('name', ' a '), 'must be 2-60 characters'); // trimmed
  assert.equal(validateField('name', 'ab'), null);
  assert.equal(validateField('name', 'x'.repeat(61)) !== null, true);
  assert.equal(validateField('weight', 1), null);
  assert.equal(validateField('weight', 100), null);
  assert.notEqual(validateField('weight', 101), null);
  assert.notEqual(validateField('weight', 1.5), null);
  assert.notEqual(validateField('weight', NaN), null);
  assert.equal(validateField('prompt', 'x'.repeat(10)), null);
  assert.notEqual(validateField('prompt', 'x'.repeat(9)), null);
  assert.equal(validateField('prompt', 'x'.repeat(1000)), null);
  assert.notEqual(validateField('prompt', 'x'.repeat(1001)), null);
  assert.equal(validateField('description', 'x'.repeat(240)), null);
});

test('slugify', () => {
  assert.equal(slugify('  Deep Dive!! '), 'deep-dive');
  assert.equal(slugify('Café  Ünï'), 'cafe-uni');
  assert.equal(slugify('!!!'), '');
  assert.ok(slugify('a'.repeat(100)).length <= 64);
});

test('diffRule only reports changed fields (name compared trimmed)', () => {
  const orig = { ...good, id: 'name-dropping', description: '', enabled: true, builtin: false };
  assert.deepEqual(diffRule(orig, { ...good, description: '', enabled: true, name: ' Name dropping ' }), {});
  assert.deepEqual(diffRule(orig, { ...good, description: '', enabled: false, weight: 11 }), { weight: 11, enabled: false });
});

test('computeShares matches server definition (1 decimal, enabled only)', () => {
  const rules = [
    { id: 'a', weight: 15, enabled: true },
    { id: 'b', weight: 12, enabled: true },
    { id: 'c', weight: 3, enabled: false },
  ];
  const { totalWeight, enabledCount, shares } = computeShares(rules);
  assert.equal(totalWeight, 27);
  assert.equal(enabledCount, 2);
  assert.equal(shares.get('a'), 55.6);
  assert.equal(shares.get('b'), 44.4);
  assert.equal(shares.get('c'), null);
  assert.equal(formatShare(55.6), '55.6%');
  assert.equal(formatShare(100), '100.0%');
  assert.equal(formatShare(null), 'off');
  const none = computeShares([{ id: 'a', weight: 5, enabled: false }]);
  assert.equal(none.totalWeight, 0);
  assert.equal(none.shares.get('a'), null);
});

test('detailsToMap', () => {
  assert.deepEqual(detailsToMap([{ field: 'weight', message: 'must be 1-100' }, { field: 'weight', message: 'x' }, { message: 'general' }]),
    { weight: 'must be 1-100', '': 'general' });
  assert.deepEqual(detailsToMap(undefined), {});
});
