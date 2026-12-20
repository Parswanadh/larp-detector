// Offline tests for ops/install-autostart.sh (dry-run renderer only;
// --apply/--uninstall are never exercised here — they touch the user system).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const installer = join(root, 'ops', 'install-autostart.sh');
const UNITS = ['larp-server.service', 'larp-tunnel.service', 'larp-healthcheck.service', 'larp-healthcheck.timer'];

function renderDryRun() {
  const dir = mkdtempSync(join(tmpdir(), 'larp-autostart-render-'));
  const out = execFileSync('bash', [installer, '--dry-run', '--target-dir', dir], { encoding: 'utf8' });
  return { dir, out };
}

test('dry-run renders all four units with absolute repo paths and no inlined secrets', () => {
  const { dir, out } = renderDryRun();
  for (const unit of UNITS) assert.ok(existsSync(join(dir, unit)), `${unit} rendered`);
  assert.match(out, /mode: dry-run/);
  assert.match(out, /nothing has been changed/);
  assert.match(out, /loginctl enable-linger/);

  const server = readFileSync(join(dir, 'larp-server.service'), 'utf8');
  assert.ok(server.includes(`WorkingDirectory=${root}`), 'server WorkingDirectory is the absolute checkout');
  assert.ok(server.includes(`EnvironmentFile=-${root}/.env`), 'server references .env via EnvironmentFile');
  assert.ok(server.includes(`ExecStart=${root}/ops/start.sh`), 'server ExecStart is absolute ops/start.sh');
  assert.match(server, /After=network-online\.target/);
  assert.match(server, /Restart=on-failure/);
  assert.match(server, /NoNewPrivileges=true/);
  assert.match(server, /PrivateTmp=true/);
  assert.match(server, /ProtectSystem=strict/);
  assert.ok(server.includes(`ReadWritePaths=${root}/data`), 'server writable data path');
  assert.match(server, /MemoryMax=/);

  const tunnel = readFileSync(join(dir, 'larp-tunnel.service'), 'utf8');
  assert.ok(tunnel.includes(`${root}/ops/tunnel-named-run.sh foreground`), 'tunnel runs the isolated foreground runner');
  assert.doesNotMatch(tunnel, /cloudflared tunnel --config/, 'tunnel unit must not bypass the runner isolation');
  assert.doesNotMatch(tunnel, /~\.cloudflared/, 'tunnel unit must not reference the user cloudflared config dir');

  const health = readFileSync(join(dir, 'larp-healthcheck.service'), 'utf8');
  assert.ok(health.includes(`${root}/ops/healthcheck.sh`), 'healthcheck ExecStart absolute');
  assert.match(health, /HEALTH_FAIL_THRESHOLD=3/);

  const timer = readFileSync(join(dir, 'larp-healthcheck.timer'), 'utf8');
  assert.match(timer, /OnUnitActiveSec=60s/);
  assert.match(timer, /Unit=larp-healthcheck\.service/);

  for (const unit of UNITS) {
    const text = readFileSync(join(dir, unit), 'utf8');
    assert.doesNotMatch(text, /@REPO_ROOT@/, `${unit}: placeholder replaced`);
    assert.doesNotMatch(text, /sk-[A-Za-z0-9]/, `${unit}: no API key inlined`);
    assert.doesNotMatch(text, /ADMIN_TOKEN=\S+/, `${unit}: no admin token inlined`);
    assert.doesNotMatch(text, /OPENAI_API_KEY=\S+/, `${unit}: no OpenAI key inlined`);
  }
});

test('bare invocation defaults to dry-run', () => {
  const out = execFileSync('bash', [installer], { encoding: 'utf8' });
  assert.match(out, /mode: dry-run/);
  assert.match(out, /nothing has been changed/);
});
