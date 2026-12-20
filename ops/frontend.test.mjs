// ops/frontend.sh: syntax, help/arg errors, status on a fixture dist.
// The full Vite build is exercised by qa/frontend/host/real-verify.mjs
// (real machine, one build at a time), not here — tests stay offline/fast.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'ops', 'frontend.sh');

function run(args, opts = {}) {
  return spawnSync('bash', [SCRIPT, ...args], { encoding: 'utf8', timeout: 30000, ...opts });
}

describe('ops/frontend.sh', () => {
  test('is valid bash and has no eval', () => {
    const syntax = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
    const src = spawnSync('grep', ['-nE', '(^|[;|&[:space:]])eval([[:space:]]|$)', SCRIPT], { encoding: 'utf8' });
    assert.notEqual(src.status, 0, 'frontend.sh must not use eval');
  });

  test('help exits 0 and documents same-origin build', () => {
    const r = run(['--help']);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /VITE_GAME_API_URL=\//);
    assert.match(r.stdout, /--ref/);
  });

  test('unknown command / argument exits 2', () => {
    assert.equal(run([]).status, 2);
    assert.equal(run(['nope']).status, 2);
    assert.equal(run(['build', '--nope']).status, 2);
    assert.equal(run(['status', '--dir']).status, 2);
  });

  test('build refuses a src without client/shared package.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'larp-fe-src-'));
    try {
      const r = run(['build', '--src', dir]);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /client\/package\.json/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('status reports a fixture dist (dir, size, assets)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'larp-fe-dist-'));
    try {
      mkdirSync(join(dir, 'assets'), { recursive: true });
      writeFileSync(join(dir, 'index.html'), '<!doctype html><title>fixture</title>');
      writeFileSync(join(dir, 'assets', 'index-abc.js'), `console.log(1);${'x'.repeat(2048)}`);
      const r = run(['status', '--dir', dir]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, new RegExp(`FRONTEND_DIR=${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.match(r.stdout, /exists=yes/);
      assert.match(r.stdout, /build_time=\S/);
      assert.match(r.stdout, /bundle_size_bytes=[1-9][0-9]*/);
      assert.match(r.stdout, /asset_files=1/);
      // Through a `current`-style symlink (sibling link -> dir) the size
      // must be the bundle's, not the link's.
      const link = `${dir}-current`;
      symlinkSync(dir, link);
      try {
        const viaLink = run(['status', '--dir', link]);
        assert.equal(viaLink.status, 0, viaLink.stderr);
        assert.match(viaLink.stdout, /bundle_size_bytes=[1-9][0-9]{2,}/);
      } finally {
        rmSync(link, { force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('status on a missing dir reports exists=no without failing', () => {
    const r = run(['status', '--dir', join(tmpdir(), 'larp-fe-missing-xyz')]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /exists=no/);
  });
});
