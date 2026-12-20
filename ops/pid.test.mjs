// Offline integration test: ops/start.sh writes larp.pid (supervisor) and
// node.pid (current node child); ops/stop.sh stops exactly those pids.
// Uses a throwaway copy of the repo layout with a stub server/index.js —
// no real server, no secrets, SKIP_CHECK=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  return null;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('start.sh writes distinct supervisor + node pids; stop.sh kills only those', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'larp-pid-test-'));
  let sup;
  try {
    await mkdir(join(dir, 'ops'), { recursive: true });
    await mkdir(join(dir, 'server'), { recursive: true });
    await mkdir(join(dir, 'data/logs'), { recursive: true });
    for (const f of ['start.sh', 'stop.sh']) {
      const src = await readFile(join(repoRoot, 'ops', f), 'utf8');
      await writeFile(join(dir, 'ops', f), src, { mode: 0o755 });
    }
    await writeFile(join(dir, 'server/index.js'), 'setInterval(() => {}, 1000);\n');
    // start.sh/stop.sh must never pattern-kill
    const stopSrc = await readFile(join(dir, 'ops/stop.sh'), 'utf8');
    assert.ok(!/^\s*pkill\b/m.test(stopSrc), 'stop.sh must not use pkill as a command');

    sup = spawn('bash', ['ops/start.sh'], {
      cwd: dir, env: { ...process.env, SKIP_CHECK: '1', PORT: '0' }, stdio: 'ignore',
    });
    const larpPid = await waitFor(async () => {
      const p = join(dir, 'data/logs/larp.pid');
      return existsSync(p) ? Number((await readFile(p, 'utf8')).trim()) : null;
    });
    const nodePid = await waitFor(async () => {
      const p = join(dir, 'data/logs/node.pid');
      return existsSync(p) ? Number((await readFile(p, 'utf8')).trim()) : null;
    });
    assert.ok(larpPid, 'larp.pid written');
    assert.ok(nodePid, 'node.pid written');
    assert.equal(larpPid, sup.pid, 'larp.pid holds the supervisor pid');
    assert.notEqual(nodePid, larpPid, 'node.pid must differ from supervisor pid');
    assert.ok(alive(nodePid), 'node.pid is a live process');

    const r = spawnSync('bash', ['ops/stop.sh'], { cwd: dir, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(await waitFor(async () => !alive(nodePid)), 'node child stopped');
    assert.ok(await waitFor(async () => !alive(larpPid)), 'supervisor stopped');
    assert.equal(existsSync(join(dir, 'data/logs/larp.pid')), false);
    assert.equal(existsSync(join(dir, 'data/logs/node.pid')), false);
    sup = null;
  } finally {
    if (sup && alive(sup.pid)) { try { process.kill(sup.pid, 'SIGKILL'); } catch {} }
    await rm(dir, { recursive: true, force: true });
  }
});
