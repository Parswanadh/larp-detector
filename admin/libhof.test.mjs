// DOM-free checks of the Hall of Fame helpers in lib.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  composeHofReason, formatAge, hofCounters, hofPhotoUrl, isCleanTextEntry,
  normalizeHofList, parseBlocklistText, recommendedMinScore, safeHofPhotoUrl, validateHofSettings,
} from './lib.js';

const okSettings = { enabled: true, min_score: 70, board_size: 500, photo_review: 'admin', auto_approve_text: true, retention_days: 180, per_ip_daily_cap: 5, name_blocklist: ['spam'], photos_enabled: true, persist_owner_token: true, contact: 'privacy@venue.example' };

test('validateHofSettings: valid passes, each bad field reported', () => {
  assert.deepEqual(validateHofSettings(okSettings), []);
  const bad = { ...okSettings, enabled: 'yes', min_score: 999, board_size: 0, photo_review: 'robot', auto_approve_text: 1, retention_days: -1, per_ip_daily_cap: 100000, name_blocklist: 'nope', photos_enabled: 'no', persist_owner_token: 0, contact: 'x'.repeat(121) };
  const fields = validateHofSettings(bad).map((e) => e.field);
  for (const f of ['enabled', 'min_score', 'board_size', 'photo_review', 'auto_approve_text', 'retention_days', 'per_ip_daily_cap', 'name_blocklist', 'photos_enabled', 'persist_owner_token', 'contact']) assert.ok(fields.includes(f), f);
  assert.deepEqual(validateHofSettings({ ...okSettings, contact: null }), []);
  assert.ok(validateHofSettings({ ...okSettings, name_blocklist: ['x'.repeat(65)] }).some((e) => e.field === 'name_blocklist'));
});

test('recommendedMinScore follows PRD max(required+15, 65)', () => {
  assert.equal(recommendedMinScore(50), 65);
  assert.equal(recommendedMinScore(60), 75);
  assert.equal(recommendedMinScore(null), 65);
});

test('composeHofReason joins preset+text and caps at 200', () => {
  assert.deepEqual(composeHofReason('Other', 'rude'), { reason: 'Other: rude' });
  assert.deepEqual(composeHofReason('', '  '), { reason: '' });
  assert.ok(composeHofReason('Other', 'x'.repeat(210)).error);
});

test('safeHofPhotoUrl only allows same-origin /api/ paths', () => {
  assert.equal(safeHofPhotoUrl('/api/hof/photos/abc.jpg'), '/api/hof/photos/abc.jpg');
  assert.equal(safeHofPhotoUrl('https://evil.example/x.jpg'), null);
  assert.equal(safeHofPhotoUrl('//evil.example/x.jpg'), null);
  assert.equal(safeHofPhotoUrl('data:image/png;base64,AAAA'), null);
  assert.equal(hofPhotoUrl({ thumb_url: '/api/admin/hof/photos/1.jpg' }), '/api/admin/hof/photos/1.jpg');
  assert.equal(hofPhotoUrl({ photo_url: 'https://evil.example/x.jpg' }), null);
});

test('isCleanTextEntry: text-only + no markup/links/impersonation words', () => {
  assert.equal(isCleanTextEntry({ display_name: 'Priya', topic: 'cheese', review_line: 'great' }), true);
  assert.equal(isCleanTextEntry({ display_name: '<img src=x>', topic: 'cheese' }), false);
  assert.equal(isCleanTextEntry({ display_name: 'Priya', photo_url: '/api/hof/photos/1.jpg' }), false);
  assert.equal(isCleanTextEntry({ display_name: 'Site Admin', topic: 'cheese' }), false);
});

test('formatAge / parseBlocklistText / normalizeHofList / hofCounters', () => {
  const now = Date.parse('2026-12-20T12:00:00Z');
  assert.equal(formatAge('2026-12-20T11:58:00Z', now), '2m ago');
  assert.equal(formatAge('2026-12-19T12:00:00Z', now), '1d ago');
  assert.equal(formatAge('junk', now), '–');
  assert.deepEqual(parseBlocklistText('Spam\nspam, bad;good\n'), ['Spam', 'bad', 'good']);
  assert.deepEqual(normalizeHofList({ entries: [1, 2], next_cursor: 'c9', total: 9 }), { entries: [1, 2], nextCursor: 'c9', total: 9 });
  assert.deepEqual(normalizeHofList([3]), { entries: [3], nextCursor: null, total: 1 });
  const c = hofCounters({ hof_pending: 4, hof_oldest_pending_age_ms: 5 * 60 * 1000 }, []);
  assert.equal(c.pending, 4); assert.ok(c.oldestPendingAge.endsWith('ago'));
  assert.equal(hofCounters({}, []).pending, null);
});
