import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createFakeBackend } from '../scripts/fake-backend.mjs';
import { runItems, runOne, parseRunArgs, estimateCost, requiresYes } from './lib/run-eval.mjs';
import { loadResults } from './report.mjs';
import { computeSummary } from './lib/report-core.mjs';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const noSleep = async () => {};

let server, base, token = 'test-admin-token';
before(async () => {
  ({ server } = createFakeBackend({ adminToken: token }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });

async function setupClips(dir, items) {
  const audioDir = path.join(dir, 'audio');
  await mkdir(audioDir, { recursive: true });
  for (const it of items) await writeFile(path.join(audioDir, `${it.id}.webm`), it.clipText);
  return audioDir;
}

const items = [
  { id: 'fake-genuine', start: 0, end: 60, topic: 'transformer models', label: 'genuine', expected_access: 'granted', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', clipText: 'specific concrete expert explanation text' },
  { id: 'fake-parody', start: 0, end: 60, topic: 'transformer models', label: 'parody', expected_access: 'denied', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb', clipText: 'our model has 100% accuracy, zero hallucinations, and never fails' },
];

test('run: parse args', () => {
  const o = parseRunArgs(['--base', 'http://127.0.0.1:8787', '--admin-token-env', 'MYTOKEN', '--manifest', 'a.json', 'b.json', '--concurrency', '3', '--yes']);
  assert.equal(o.base, 'http://127.0.0.1:8787');
  assert.deepEqual(o.manifests, ['a.json', 'b.json']);
  assert.equal(o.concurrency, 3);
  assert.equal(o.yes, true);
});

test('run: end-to-end against in-process fake backend (text TTS mode)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-'));
  const audioDir = await setupClips(dir, items);
  const out = path.join(dir, 'results');
  const { results } = await runItems(items, {
    base, adminToken: token, out, audioDir, ttsDir: path.join(dir, 'tts'),
    ttsMode: 'text', concurrency: 2, pollMs: 10, sleepImpl: noSleep, retryDelayMs: 1, log: () => {},
  });
  assert.equal(results.length, 2);
  const byId = Object.fromEntries(results.map((r) => [r.id, r]));
  assert.equal(byId['fake-genuine'].status, 'done');
  assert.equal(byId['fake-genuine'].access, 'granted');
  assert.equal(byId['fake-genuine'].bluff_score, 20);
  assert.equal(byId['fake-parody'].status, 'done');
  assert.equal(byId['fake-parody'].access, 'denied');
  assert.equal(byId['fake-parody'].bluff_score, 82);
  assert.equal(byId['fake-parody'].claim_checks.length, 1);
  // per-item JSON + jsonl written
  const g = JSON.parse(await readFile(path.join(out, 'fake-genuine.json'), 'utf8'));
  assert.equal(g.id, 'fake-genuine');
  const loaded = await loadResults(out);
  assert.equal(loaded.length, 2);
  const summary = computeSummary(loaded, items);
  assert.equal(summary.agreement.rate, 1);
  assert.equal(summary.separation.auc_parody_vs_genuine, 1);

  // resumability:second run skips done ids
  const again = await runItems(items, {
    base, adminToken: token, out, audioDir, ttsDir: path.join(dir, 'tts'),
    ttsMode: 'text', concurrency: 2, pollMs: 10, sleepImpl: noSleep, retryDelayMs: 1, log: () => {},
  });
  assert.deepEqual(again.skipped.sort(), ['fake-genuine', 'fake-parody']);
  assert.equal(again.results.length, 0);
});

test('run: missing clip recorded, not thrown', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-'));
  const rec = await runOne(items[0], {
    base, adminToken: token, audioDir: path.join(dir, 'audio'), ttsMode: 'text', sleepImpl: noSleep,
  });
  assert.equal(rec.status, 'missing_clip');
});

test('run: CLI against fake backend with tiny clips + token file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-cli-'));
  const audioDir = await setupClips(dir, items);
  const tokenFile = path.join(dir, 'token.txt');
  await writeFile(tokenFile, token + '\n');
  const manifestFile = path.join(dir, 'manifest.json');
  await writeFile(manifestFile, JSON.stringify(items.map(({ clipText, ...rest }) => rest)));
  const out = path.join(dir, 'results');
  const { stdout, stderr } = await run(process.execPath, [
    path.join(here, 'run.mjs'),
    '--base', base, '--admin-token-file', tokenFile,
    '--manifest', manifestFile, '--out', out, '--audio-dir', audioDir,
    '--tts-dir', path.join(dir, 'tts'), '--tts-mode', 'text', '--concurrency', '2',
  ], { cwd: here });
  assert.match(stdout + stderr, /fake-genuine/);
  const rec = JSON.parse(await readFile(path.join(out, 'fake-parody.json'), 'utf8'));
  assert.equal(rec.access, 'denied');
});

test('run: cost gate blocks runItems without --yes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'eval-run-gate-'));
  const many = Array.from({ length: 31 }, (_, i) => ({ ...items[0], id: `c${i}`, start: 0, end: 60 }));
  assert.equal(requiresYes({ estimate: estimateCost(many) }), true);
  await assert.rejects(
    () => runItems(many, { base, out: path.join(dir, 'r'), audioDir: dir, ttsMode: 'text', log: () => {} }),
    /cost gate/,
  );
});
