import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCopies, flatten, loadCopies, placeholders } from './check-copy.mjs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));

test('all shipped locales have identical keys, <=240 chars, same placeholders', () => {
  const copies = loadCopies(dir);
  assert.ok(copies.has('en') && copies.has('hi') && copies.has('te'), 'en/hi/te present');
  assert.deepEqual(checkCopies(copies), []);
  for (const [, json] of copies) assert.equal(flatten(json).size, flatten(copies.get('en')).size);
});

test('checker fails on missing, extra, overlong keys', () => {
  const en = { a: { b: 'hi {name}' } };
  assert.match(checkCopies(new Map([['en', en], ['hi', { a: {} }]])).join('\n'), /missing key a\.b/);
  assert.match(checkCopies(new Map([['en', en], ['hi', { a: { b: 'x', c: 'y' } }]])).join('\n'), /extra key a\.c/);
  const long = 'x'.repeat(241);
  assert.match(checkCopies(new Map([['en', { a: long }]])).join('\n'), /> 240/);
  assert.match(checkCopies(new Map([['en', en], ['hi', { a: { b: 'no placeholder' } }]])).join('\n'), /placeholders/);
  assert.equal(placeholders('Hi {name}, #{rank}'), 'name,rank');
});
