// Preflight checks for running the real backend locally / behind a tunnel.
// Usage: node --env-file-if-exists=.env ops/check-env.mjs [--allow-missing-openai] [--json]
// Exit code is non-zero when any check FAILs. WARNs do not fail.
// Secrets are never printed: the OpenAI key is reported only as
// "present/absent, N chars, starts-with-sk-: yes/no".
// Pid files (written by ops/start.sh, removed by ops/stop.sh):
// data/logs/larp.pid = bash supervisor pid; data/logs/node.pid = current
// node server child pid (rewritten on every restart). Absent before first
// start is normal, hence that check below only WARNs.
import { spawnSync } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import { accessSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';

export const EXAMPLE_ADMIN_TOKEN = 'change-me-long-random-string';
export const MIN_ADMIN_TOKEN_LENGTH = 16;
export const DEFAULT_OPENAI_KEY_FILE = 'secrets/openai_api_key';

const pass = (name, detail) => ({ name, status: 'pass', detail });
const warn = (name, detail) => ({ name, status: 'warn', detail });
const fail = (name, detail) => ({ name, status: 'fail', detail });

/** Describe a secret WITHOUT revealing any of its contents. */
export function describeSecret(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return { present: false, length: 0, startsWithSk: false };
  }
  return { present: true, length: value.length, startsWithSk: value.startsWith('sk-') };
}

/** Parse a `.env`-style text into an object (simple KEY=value lines, optional quotes). */
export function parseEnvText(text) {
  const out = {};
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** True when a .gitignore text covers the named pattern (exact line or `pattern*`). */
export function gitignoreCovers(text, pattern) {
  if (typeof text !== 'string') return false;
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .some((l) => l === pattern || l === `${pattern}*` || l === pattern.replace(/\/$/, ''));
}

export function parseNodeMajor(version) {
  const m = /^v?(\d+)/.exec(String(version ?? ''));
  return m ? Number(m[1]) : NaN;
}

// ---- Real (default) dependency implementations --------------------------

function realDeps() {
  return {
    nodeVersion: process.version,
    commandOutput(name, args) {
      const r = spawnSync(name, args, { encoding: 'utf8' });
      if (r.error) return null;
      return `${r.stdout ?? ''}${r.stderr ?? ''}`;
    },
    fileExists: (p) => existsSync(p),
    readText: (p) => {
      try { return readFileSync(p, 'utf8'); } catch { return null; }
    },
    statMode: (p) => {
      try { return statSync(p).mode; } catch { return null; }
    },
    isWritableDir: (p) => {
      try { mkdirSync(p, { recursive: true }); accessSync(p, fsConstants.W_OK); return true; }
      catch { return false; }
    },
    async isPortFree(port) {
      return new Promise((resolvePromise) => {
        const srv = createServer();
        srv.once('error', () => resolvePromise(false));
        srv.listen(port, '127.0.0.1', () => srv.close(() => resolvePromise(true)));
      });
    },
  };
}

/**
 * Run all preflight checks.
 * @param {object} [opts]
 * @param {Record<string,string>} [opts.env] merged env (process.env wins over .env file)
 * @param {object} [opts.deps] injected fakes for tests (see realDeps for the shape)
 * @param {boolean} [opts.allowMissingOpenAI] downgrade a missing OpenAI key to WARN (mock runs)
 * @returns {Promise<{checks: Array<{name:string,status:string,detail:string}>, ok:boolean}>}
 */
export async function runChecks({ env = {}, deps = realDeps(), allowMissingOpenAI = false } = {}) {
  const checks = [];
  const d = { ...realDeps(), ...deps };
  const get = (k) => (typeof env[k] === 'string' && env[k].length > 0 ? env[k] : undefined);

  // Node >= 24 (package.json engines)
  const major = parseNodeMajor(d.nodeVersion);
  checks.push(Number.isInteger(major) && major >= 24
    ? pass('node-version', `Node ${d.nodeVersion} (>= 24)`)
    : fail('node-version', `Node ${d.nodeVersion ?? 'unknown'} — need >= 24`));

  // ffmpeg / ffprobe / libopus
  const ffmpegVer = d.commandOutput('ffmpeg', ['-version']);
  checks.push(ffmpegVer
    ? pass('ffmpeg', ffmpegVer.split('\n')[0].trim())
    : fail('ffmpeg', 'ffmpeg not found on PATH (needed to extract audio)'));
  const ffprobeVer = d.commandOutput('ffprobe', ['-version']);
  checks.push(ffprobeVer
    ? pass('ffprobe', ffprobeVer.split('\n')[0].trim())
    : fail('ffprobe', 'ffprobe not found on PATH'));
  if (ffmpegVer) {
    const encoders = d.commandOutput('ffmpeg', ['-hide_banner', '-encoders']) ?? '';
    checks.push(/\blibopus\b/.test(encoders)
      ? pass('ffmpeg-libopus', 'libopus encoder present (webm/opus clips)')
      : fail('ffmpeg-libopus', 'ffmpeg has no libopus encoder — reinstall ffmpeg with libopus'));
  }

  // cloudflared: only needed for tunnelling, WARN when absent.
  const cloudflaredVer = d.commandOutput('cloudflared', ['--version']);
  checks.push(cloudflaredVer
    ? pass('cloudflared', cloudflaredVer.trim().split('\n')[0].trim())
    : warn('cloudflared', 'cloudflared not found — local server still runs; install it to expose a tunnel (ops/tunnel-quick.sh)'));

  // PORT
  const portRaw = get('PORT') ?? '8787';
  const port = Number(portRaw);
  const portValid = Number.isInteger(port) && port >= 1 && port <= 65535;
  checks.push(portValid
    ? pass('port-valid', `PORT=${port}`)
    : fail('port-valid', `PORT='${portRaw}' is not an integer in 1..65535`));

  // ADMIN_TOKEN
  const adminToken = get('ADMIN_TOKEN');
  if (!adminToken) {
    checks.push(fail('admin-token', 'ADMIN_TOKEN is not set (in env or .env) — refusing to run admin routes unprotected'));
  } else if (adminToken === EXAMPLE_ADMIN_TOKEN) {
    checks.push(fail('admin-token', 'ADMIN_TOKEN equals the public example value in .env.example — generate a new random token (>= 16 chars)'));
  } else if (adminToken.length < MIN_ADMIN_TOKEN_LENGTH) {
    checks.push(fail('admin-token', `ADMIN_TOKEN is ${adminToken.length} chars — need >= ${MIN_ADMIN_TOKEN_LENGTH}`));
  } else {
    checks.push(pass('admin-token', `ADMIN_TOKEN set (${adminToken.length} chars)`));
  }

  // OpenAI key: env wins, else file at OPENAI_API_KEY_FILE. NEVER print the key.
  const keyFile = get('OPENAI_API_KEY_FILE') ?? DEFAULT_OPENAI_KEY_FILE;
  let keyInfo = describeSecret(get('OPENAI_API_KEY'));
  let keySource = 'env OPENAI_API_KEY';
  if (!keyInfo.present) {
    const fromFile = d.readText(keyFile);
    keyInfo = describeSecret(fromFile ? fromFile.trim() : undefined);
    keySource = `file ${keyFile}`;
  }
  if (keyInfo.present) {
    checks.push(pass('openai-key', `present via ${keySource} (${keyInfo.length} chars, starts-with-sk-: ${keyInfo.startsWithSk ? 'yes' : 'no'})`));
    if (!keyInfo.startsWithSk) checks.push(warn('openai-key-format', 'key does not start with "sk-" — double-check it is an OpenAI API key (value not shown)'));
  } else if (allowMissingOpenAI) {
    checks.push(warn('openai-key', `not set (env OPENAI_API_KEY empty and no key file at ${keyFile}) — allowed for mock runs; judging calls will fail`));
  } else {
    checks.push(fail('openai-key', `not set (env OPENAI_API_KEY empty and no readable key file at ${keyFile}) — set the env var or create that file (mode 600); use --allow-missing-openai for mock-only runs`));
  }

  // secrets/ permissions
  const secretsMode = d.statMode('secrets');
  if (secretsMode === null) {
    checks.push(warn('secrets-dir', 'secrets/ does not exist yet — create it (chmod 700) before putting keys in it'));
  } else if ((secretsMode & 0o077) !== 0) {
    checks.push(fail('secrets-dir', 'secrets/ is group/other accessible — chmod 700 secrets'));
  } else {
    checks.push(pass('secrets-dir', 'secrets/ exists and is owner-only (mode 700 or stricter)'));
  }
  const keyFileMode = d.statMode(keyFile);
  if (keyFileMode !== null && (keyFileMode & 0o077) !== 0) {
    checks.push(fail('openai-key-file-perms', `${keyFile} is group/other accessible — chmod 600 ${keyFile}`));
  }

  // DB / data dirs writable
  const dbPath = get('DB_PATH') ?? 'data/larp.sqlite';
  const dirs = dbPath === ':memory:' ? ['data'] : [...new Set([dirname(resolve(dbPath)), resolve('data')])];
  for (const dir of [...new Set(dirs)]) {
    checks.push(d.isWritableDir(dir)
      ? pass(`writable:${dir}`, `${dir} is writable`)
      : fail(`writable:${dir}`, `${dir} is not writable — fix permissions or DB_PATH`));
  }

  // Pid files: larp.pid = supervisor (bash), node.pid = node child.
  const hasSupPid = d.fileExists('data/logs/larp.pid');
  const hasNodePid = d.fileExists('data/logs/node.pid');
  checks.push(hasSupPid && hasNodePid
    ? pass('pid-files', 'data/logs/larp.pid (supervisor pid) and data/logs/node.pid (node child pid) present')
    : warn('pid-files', `pid files: larp.pid(supervisor)=${hasSupPid ? 'present' : 'absent'}, node.pid(node child)=${hasNodePid ? 'present' : 'absent'} — absent before ops/start.sh is normal; monitoring should use node.pid for the server process`));

  // Port free (only when valid)
  if (portValid) {
    checks.push(await d.isPortFree(port)
      ? pass('port-free', `127.0.0.1:${port} is free`)
      : fail('port-free', `127.0.0.1:${port} is already in use — stop the other process or change PORT`));
  }

  // CORS: server defaults to "*" when unset (contract) — warn the operator.
  if (!get('CORS_ORIGINS')) {
    checks.push(warn('cors-origins', 'CORS_ORIGINS unset — server will answer Access-Control-Allow-Origin: * (fine for local mock; set CORS_ORIGINS=https://<frontend-origin> before sharing a tunnel URL)'));
  } else {
    checks.push(pass('cors-origins', 'CORS_ORIGINS is set'));
  }

  // .gitignore covers secrets
  const gi = d.readText('.gitignore');
  checks.push(gi === null
    ? fail('gitignore', '.gitignore not found — cannot verify secrets/ and .env are ignored')
    : gitignoreCovers(gi, 'secrets/')
      ? pass('gitignore-secrets', '.gitignore covers secrets/')
      : fail('gitignore-secrets', '.gitignore does NOT cover secrets/ — add `secrets/` before committing'));
  if (gi !== null) {
    checks.push(gitignoreCovers(gi, '.env')
      ? pass('gitignore-env', '.gitignore covers .env')
      : fail('gitignore-env', '.gitignore does NOT cover .env — add `.env` before committing'));
  }

  return { checks, ok: !checks.some((c) => c.status === 'fail') };
}

export function formatChecks({ checks, ok }) {
  const icon = { pass: '✓', warn: '!', fail: '✗' };
  const lines = checks.map((c) => `  ${icon[c.status] ?? '?'} [${c.status.toUpperCase()}] ${c.name}: ${c.detail}`);
  lines.push(ok ? 'RESULT: OK — safe to start.' : 'RESULT: NOT OK — fix the ✗ items above (see ops/README.md).');
  return lines.join('\n');
}

export function parseCheckArgs(argv) {
  return {
    allowMissingOpenAI: argv.includes('--allow-missing-openai') || argv.includes('--mock'),
    json: argv.includes('--json'),
  };
}

// ---- CLI ------------------------------------------------------------------

const isMain = (() => {
  try { return process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
})();

if (isMain) {
  // Merge .env under process.env WITHOUT printing values.
  const dotenv = parseEnvText((() => { try { return readFileSync('.env', 'utf8'); } catch { return ''; } })());
  const env = { ...dotenv, ...process.env };
  const opts = parseCheckArgs(process.argv.slice(2));
  const result = await runChecks({ env, allowMissingOpenAI: opts.allowMissingOpenAI });
  if (opts.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`larp-detector preflight (ops/check-env.mjs)\n${formatChecks(result)}`);
  process.exit(result.ok ? 0 : 1);
}
