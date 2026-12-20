import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateManifestItem, validateManifest, loadManifests } from './lib/manifest.mjs';

const good = {
  id: 'clip-one', url: 'https://www.youtube.com/watch?v=abc123XYZ_-',
  start: 10, end: 70, topic: 'some topic', label: 'genuine', expected_access: 'granted',
  notes: 'n', source: { title: 'T', channel: 'C', license: 'CC', duration_s: 300 },
};

test('manifest: valid item passes', () => {
  assert.deepEqual(validateManifestItem(good), []);
  assert.equal(validateManifest([good]).length, 1);
});

test('manifest: rejects bad URL host', () => {
  assert.ok(validateManifestItem({ ...good, url: 'https://vimeo.com/123' }).some((e) => e.includes('youtube')));
  assert.ok(validateManifestItem({ ...good, url: 'not a url' }).length);
  assert.deepEqual(validateManifestItem({ ...good, url: 'https://youtu.be/abc123' }), []);
});

test('manifest: rejects bad range / long clip', () => {
  assert.ok(validateManifestItem({ ...good, start: 70, end: 10 }).some((e) => e.includes('end must be > start')));
  assert.ok(validateManifestItem({ ...good, start: 0, end: 151 }).some((e) => e.includes('<= 150')));
  assert.ok(validateManifestItem({ ...good, start: -1 }).length);
});

test('manifest: rejects bad label / expected_access / topic / id', () => {
  assert.ok(validateManifestItem({ ...good, label: 'liar' }).some((e) => e.includes('label')));
  assert.ok(validateManifestItem({ ...good, expected_access: 'maybe' }).some((e) => e.includes('expected_access')));
  assert.ok(validateManifestItem({ ...good, topic: 'x'.repeat(61) }).some((e) => e.includes('topic')));
  assert.ok(validateManifestItem({ ...good, id: '../evil' }).some((e) => e.includes('id')));
  assert.ok(validateManifestItem({ ...good, id: 'Has Spaces' }).length);
});

test('manifest: duplicates across files rejected by loadManifests', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-manifest-'));
  const a = path.join(dir, 'a.json'); const b = path.join(dir, 'b.json');
  await writeFile(a, JSON.stringify([good]));
  await writeFile(b, JSON.stringify([good]));
  await assert.rejects(() => loadManifests([a, b]), /duplicate manifest id "clip-one"/);
  const loaded = await loadManifests([a]);
  assert.equal(loaded[0].id, 'clip-one');
});
