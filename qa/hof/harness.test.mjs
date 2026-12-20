// qa/hof/harness.test.mjs — offline unit tests for fixtures/visual/perf/section/seed helpers.
// Deterministic: injectable fetch/clocks, no sleeps, no network beyond loopback fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeValidPng, makeTinyJpeg, makeTinyWebp, makeExifJpeg, makeOversizePng, makePolyglot, makeBombPngHeader, makeProceduralAvatar, sniffImage, encodePng } from './fixtures.mjs';
import { createFakeHofServer, stripImageMetadata } from './fake-api.mjs';
import { pngVariance } from '../report/build.mjs';
import { phashFromPng, isNonBlank, renderScreenshotIndex } from './visual.mjs';
import { summarize, compareLatency, evaluatePerf, runPerfProbe } from './perf.mjs';
import { collectHofChecks, findPiiLeaks, summarizeBoard } from '../report/hof-section.mjs';
import { parseArgs } from '../../scripts/hof-seed.mjs';

test('fixtures: valid PNG/JPEG/WebP sniff, determinism, avatar differs by seed', () => {
  assert.equal(sniffImage(makeValidPng()), 'image/png');
  assert.equal(sniffImage(makeTinyJpeg()), 'image/jpeg');
  assert.equal(sniffImage(makeTinyWebp()), 'image/webp');
  assert.equal(sniffImage(Buffer.from('hello world!')), null);
  const a = makeProceduralAvatar('Priya'), b = makeProceduralAvatar('Priya'), c = makeProceduralAvatar('Marco');
  assert.ok(a.equals(b)); assert.ok(!a.equals(c));
  assert.ok(pngVariance(makeValidPng(16, 16)).variance >= 0);
});

test('fixtures: hostile set (EXIF, oversize, polyglot, bomb header)', () => {
  const exif = makeExifJpeg();
  assert.ok(exif.includes(Buffer.from('Exif')));
  assert.ok(exif.includes(Buffer.from('GPS-MARKER')));
  const stripped = stripImageMetadata(exif, 'image/jpeg');
  assert.ok(!stripped.includes(Buffer.from('Exif')));
  assert.ok(!stripped.includes(Buffer.from('GPS-MARKER')));
  assert.ok(makeOversizePng().length > 400 * 1024);
  assert.ok(makePolyglot().includes(Buffer.from('<script')));
  const bomb = makeBombPngHeader();
  assert.equal(bomb.readUInt32BE(16), 10000);
  const solid = encodePng(16, 16, () => [10, 10, 10]);
  const varied = encodePng(64, 64, (x, y) => [(x * 4) & 255, (y * 4) & 255, 90]);
  assert.ok(pngVariance(solid).variance < 1, 'solid ~0');
  assert.ok(pngVariance(varied).variance > 25, 'varied high');
});

test('visual: phash stable, hamming, non-blank gate, index HTML escapes', () => {
  const varied = encodePng(64, 64, (x, y) => [(x * 4) & 255, (y * 4) & 255, 90]);
  const h1 = phashFromPng(varied), h2 = phashFromPng(varied);
  assert.equal(h1, h2); assert.equal(h1.length, 32);
  const solid = encodePng(16, 16, () => [5, 5, 5]);
  assert.equal(isNonBlank(varied).ok, true);
  assert.equal(isNonBlank(solid).ok, false);
  const html = renderScreenshotIndex([{ file: 'x.png', label: '<script>alert(1)</script>', variance: '1', phash: h1, ok: true }]);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.match(html, /nonBlank=yes/);
});

test('perf pure helpers: summarize percentiles, ±5% compare, budget eval', () => {
  assert.deepEqual(summarize([10, 20, 30, 40]), { n: 4, p50: 20, p90: 40, max: 40 });
  assert.deepEqual(summarize([]), { n: 0, p50: null, p90: null, max: null });
  assert.equal(compareLatency({ p50: 100 }, { p50: 104 }).status, 'PASS');
  assert.equal(compareLatency({ p50: 100 }, { p50: 110 }).status, 'FAIL');
  assert.equal(compareLatency(null, { p50: 1 }).status, 'SKIP');
  const rows = evaluatePerf({ hof_list_ms: { n: 5, p50: 10, p90: 20 }, hof_photo_ms: { n: 0, p50: null, p90: null } });
  assert.equal(rows.find((r) => r.step === 'hof_list_ms').status, 'PASS');
  assert.equal(rows.find((r) => r.step === 'hof_photo_ms').status, 'SKIP');
});

test('perf probe against fake (500-seed endpoint, small runs)', async () => {
  const fake = createFakeHofServer({ enabled: true, settings: { per_ip_daily_cap: 100000 } });
  const base = 'http://127.0.0.1:' + await fake.listen(0);
  try {
    const res = await runPerfProbe({ base, adminToken: 'hof-test-admin-token', count: 500, runs: 15, concurrency: 3 });
    assert.equal(res.stats.hof_list_ms.n, 15);
    assert.ok(res.stats.hof_list_ms.p50 < 5000, 'list p50 sane: ' + JSON.stringify(res.stats.hof_list_ms));
    assert.equal(res.seeded, 500);
    assert.equal(res.stats.hof_entry_create_ms.n, 15, JSON.stringify(res.notes));
  } finally { await fake.close(); }
});

test('hof-section: findPiiLeaks + summarizeBoard pure', () => {
  assert.deepEqual(findPiiLeaks({ a: { ip_hash: 'x' }, entries: [{ owner_token: 'y' }] }).length, 2);
  assert.deepEqual(findPiiLeaks({ entries: [{ id: 'hof_1', rank: 1 }] }), []);
  const s = summarizeBoard([{ score: 90, rank: 1 }, { score: 90, rank: 1 }, { score: 80, rank: 2 }]);
  assert.equal(s.scoresDesc, true); assert.equal(s.ranksOk, true); assert.equal(s.top_score, 90);
  const bad = summarizeBoard([{ score: 80, rank: 1 }, { score: 90, rank: 2 }]);
  assert.equal(bad.scoresDesc, false);
});

test('hof-section collect: flag-off 404 -> honest PASS-flag + SKIPs, stub fetch', async () => {
  const fetchImpl = async () => ({ status: 404, headers: new Headers(), text: async () => '{"error":"not_found"}' });
  const checks = await collectHofChecks({ base: 'http://x.test', fetchImpl });
  assert.equal(checks[0].status, 'PASS'); assert.match(checks[0].actual, /404/);
  assert.ok(checks.some((c) => c.id === 'hof.list' && c.status === 'SKIP' && c.provenance === 'not run'));
  assert.ok(checks.every((c) => c.section === 'HALL OF FAME'));
});

test('hof-section collect: enabled fake payloads via stub fetch -> PASS list/privacy, SKIP photo w/o token', async () => {
  const payloads = {
    '/api/hof/stats': { status: 200, json: { total: 2, today: 2, top_score: 90, enabled: true } },
    '/api/hof?board=alltime&limit=100': { status: 200, json: { board: 'alltime', entries: [{ id: 'hof_a', rank: 1, score: 90, display_name: 'Priya', photo_url: null }, { id: 'hof_b', rank: 2, score: 80, display_name: 'Marco', photo_url: null }], total: 2, next_cursor: null } },
  };
  const fetchImpl = async (url) => {
    const key = Object.keys(payloads).find((k) => url.endsWith(k));
    const p = payloads[key];
    return { status: p.status, headers: new Headers({ 'cache-control': 'public, max-age=10' }), text: async () => JSON.stringify(p.json) };
  };
  const checks = await collectHofChecks({ base: 'http://x.test', fetchImpl });
  const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
  assert.equal(byId['hof.flag'].status, 'PASS');
  assert.equal(byId['hof.list'].status, 'PASS', JSON.stringify(byId['hof.list']));
  assert.equal(byId['hof.privacy'].status, 'PASS');
  assert.equal(byId['hof.photo-guards'].status, 'SKIP');
  assert.equal(byId['hof.city-render'].provenance, 'not run');
});

test('seed parseArgs: defaults, purge, clamps', () => {
  const a = parseArgs(['--base', 'http://h:1/', '--count', '7', '--purge']);
  assert.equal(a.base, 'http://h:1'); assert.equal(a.count, 7); assert.equal(a.purge, true);
  assert.equal(parseArgs(['--count', '99999']).count, 12);
  assert.equal(parseArgs([]).photo, true);
});
