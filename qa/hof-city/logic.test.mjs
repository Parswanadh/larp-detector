import { test } from 'node:test';
import assert from 'node:assert/strict';
import { districtForRank, LruCache, searchEntries, mergeCursorPage, avatarForSeed, stopForEntry, alleyEntries } from './logic.ts';

const mk = (id, rank, name, extra = {}) => ({ id, rank, display_name: name, topic: 't', score: 90, required: 70, review_line: 'r', photo_url: null, avatar_seed: id, scenario: { id: 's', name: 'S' }, is_seed: false, created_at: '2026-01-01T00:00:00Z', ...extra });

test('rank->district mapping', () => {
  assert.equal(districtForRank(1), 'skyline'); assert.equal(districtForRank(3), 'skyline');
  assert.equal(districtForRank(4), 'downtown'); assert.equal(districtForRank(25), 'downtown');
  assert.equal(districtForRank(26), 'midtown'); assert.equal(districtForRank(100), 'midtown');
  assert.equal(districtForRank(101), 'outer'); assert.equal(districtForRank(500), 'outer');
});

test('atlas LRU eviction + recency', () => {
  const c = new LruCache(3);
  c.set('a', 1); c.set('b', 2); c.set('c', 3);
  assert.equal(c.get('a'), 1); // a now newest
  const evicted = c.set('d', 4);
  assert.deepEqual(evicted, ['b']);
  assert.equal(c.size, 3); assert.equal(c.has('b'), false);
});

test('camera stop planner monotonic-ish', () => {
  assert.ok(stopForEntry(mk('a', 1, 'A')) > stopForEntry(mk('b', 10, 'B')));
  assert.ok(stopForEntry(mk('b', 10, 'B')) > stopForEntry(mk('c', 50, 'C')));
  assert.ok(stopForEntry(mk('c', 50, 'C')) > stopForEntry(mk('d', 200, 'D')));
});

test('search starts-with beats contains beats topic', () => {
  const es = [mk('1', 5, 'Xpriya'), mk('2', 9, 'Priya'), mk('3', 2, 'Zed', { topic: 'priya tales' })];
  const r = searchEntries(es, 'priya');
  assert.equal(r[0].id, '2'); assert.equal(r[1].id, '1'); assert.equal(r[2].id, '3');
  assert.deepEqual(searchEntries(es, '  '), []);
});

test('avatar seed determinism', () => {
  assert.deepEqual(avatarForSeed('seed-7'), avatarForSeed('seed-7'));
  assert.notDeepEqual(avatarForSeed('seed-7'), avatarForSeed('another-seed'));
});

test('board cursor merge dedupes + sorts', () => {
  const merged = mergeCursorPage([mk('2', 2, 'B'), mk('1', 1, 'A')], [mk('2', 2, 'B'), mk('3', 3, 'C')]);
  assert.deepEqual(merged.map((e) => e.id), ['1', '2', '3']);
});

test('alley newest 20', () => {
  const es = Array.from({ length: 30 }, (_, i) => mk(String(i), i + 1, 'N' + i, { created_at: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z` }));
  const a = alleyEntries(es, es);
  assert.equal(a.length, 20); assert.equal(a[0].id, '29');
});
