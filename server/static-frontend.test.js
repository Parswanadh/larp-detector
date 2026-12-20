// Built-SPA hosting (FRONTEND_DIR): SPA fallback, MIME, caching, traversal,
// HEAD/ETag, precompressed variants, feature-off, /api + /admin + /play intact.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from './index.js';
import { frontendCsp, sanitizeConnectSrcExtra } from './static.js';

const TOKEN = 'test-token-1234';
const INDEX = '<!doctype html><title>SPA-FIXTURE</title><div id="root"></div>';

async function start(opts = {}) {
  const app = await createServer({ adminToken: TOKEN, dbPath: ':memory:', port: 0, frontendDir: null, ...opts });
  return app;
}

/** Raw request that does NOT normalise the path (fetch would resolve ../). */
function rawReq(app, path, { method = 'GET', headers = {} } = {}) {
  return new Promise((resolveP, reject) => {
    const req = http.request({ host: '127.0.0.1', port: app.port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolveP({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('frontend CSP helper', () => {
  test('defaults are strict and self-only for scripts', () => {
    const csp = frontendCsp();
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.match(csp, /connect-src 'self'(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /media-src 'self' blob:/);
  });
  test('sanitizer keeps origins, drops header-unsafe tokens', () => {
    assert.equal(
      sanitizeConnectSrcExtra('https://api.openai.com  wss://api.openai.com'),
      'https://api.openai.com wss://api.openai.com',
    );
    // The token carrying ';' is dropped whole, as are bare words and quoted keywords.
    assert.equal(sanitizeConnectSrcExtra("https://x.example; DROP 'self'"), '');
    assert.equal(sanitizeConnectSrcExtra("https://x.example 'self'"), 'https://x.example');
    assert.equal(sanitizeConnectSrcExtra(''), '');
    assert.equal(sanitizeConnectSrcExtra(undefined), '');
  });
});

describe('built SPA hosting (FRONTEND_DIR)', () => {
  let app;
  let dir;
  let gzBody;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'larp-frontend-'));
    const dist = join(dir, 'dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    mkdirSync(join(dist, '.git'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), INDEX);
    writeFileSync(join(dist, 'assets', 'index-AbC12345.js'), 'console.log("app")');
    writeFileSync(join(dist, 'assets', 'index-XyZ98765.css'), 'body{color:red}');
    writeFileSync(join(dist, 'assets', 'mod.mjs'), 'export default 1');
    writeFileSync(join(dist, 'assets', 'scene.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    writeFileSync(join(dist, 'assets', 'font.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32]));
    writeFileSync(join(dist, 'assets', 'world.glb'), Buffer.from([0x67, 0x6c, 0x54, 0x46]));
    writeFileSync(join(dist, 'assets', 'world.gltf'), '{}');
    writeFileSync(join(dist, 'assets', 'env.hdr'), 'hdr');
    writeFileSync(join(dist, 'assets', 'tex.ktx2'), Buffer.from([0xab, 0x4b, 0x54, 0x58]));
    writeFileSync(join(dist, 'assets', 'data.json'), '{"ok":true}');
    writeFileSync(join(dist, 'assets', 'pic.avif'), Buffer.from([0, 0]));
    writeFileSync(join(dist, 'assets', 'pic.webp'), Buffer.from([0, 0]));
    writeFileSync(join(dist, 'assets', 'logo.svg'), '<svg/>');
    writeFileSync(join(dist, 'assets', 'snd.mp3'), Buffer.from([0xff, 0xfb]));
    writeFileSync(join(dist, 'assets', 'snd.ogg'), Buffer.from([0x4f, 0x67, 0x67, 0x53]));
    writeFileSync(join(dist, 'manifest.webmanifest'), '{}');
    gzBody = gzipSync(Buffer.from('console.log("app")'));
    writeFileSync(join(dist, 'assets', 'index-AbC12345.js.gz'), gzBody);
    writeFileSync(join(dir, 'secret.txt'), 'TOP-SECRET');
    writeFileSync(join(dist, '.env'), 'SECRET_ENV');
    writeFileSync(join(dist, '.git', 'config'), 'SECRET_GIT');
    try { symlinkSync(join(dir, 'secret.txt'), join(dist, 'assets', 'link.txt')); } catch { /* ignore */ }
    app = await start({ frontendDir: dist });
  });

  after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('GET / serves index.html with SPA security headers and no-cache', async () => {
    const r = await fetch(`${app.url}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /^text\/html/);
    assert.match(await r.text(), /SPA-FIXTURE/);
    assert.equal(r.headers.get('cache-control'), 'no-cache, no-transform');
    assert.ok(r.headers.get('etag'), 'ETag present');
    const csp = r.headers.get('content-security-policy');
    assert.ok(csp, 'CSP present');
    assert.match(csp, /script-src 'self'/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.match(csp, /style-src 'self' https:\/\/fonts\.googleapis\.com/);
    assert.match(csp, /font-src 'self' https:\/\/fonts\.gstatic\.com/);
    assert.match(csp, /connect-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(r.headers.get('permissions-policy'), 'camera=(self), microphone=(self), geolocation=()');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  });

  test('SPA fallback: unknown extensionless paths serve index.html', async () => {
    for (const p of ['/some/deep/route', '/encounter', '/a/b/c?x=1']) {
      const r = await fetch(app.url + p);
      assert.equal(r.status, 200, p);
      assert.match(await r.text(), /SPA-FIXTURE/, p);
    }
  });

  test('real missing assets (with extension) 404, not the SPA shell', async () => {
    for (const p of ['/assets/nope.js', '/missing.png', '/favicon.ico', '/assets/nope.css']) {
      const r = await fetch(app.url + p);
      assert.equal(r.status, 404, p);
      assert.doesNotMatch(await r.text(), /SPA-FIXTURE/, p);
    }
  });

  test('MIME types for build outputs', async () => {
    const cases = [
      ['/assets/index-AbC12345.js', /^text\/javascript/],
      ['/assets/mod.mjs', /^text\/javascript/],
      ['/assets/index-XyZ98765.css', /^text\/css/],
      ['/assets/scene.wasm', /^application\/wasm/],
      ['/assets/font.woff2', /^font\/woff2/],
      ['/assets/world.glb', /^model\/gltf-binary/],
      ['/assets/world.gltf', /^model\/gltf\+json/],
      ['/assets/env.hdr', /^image\/vnd\.radiance/],
      ['/assets/tex.ktx2', /^image\/ktx2/],
      ['/assets/data.json', /^application\/json/],
      ['/manifest.webmanifest', /^application\/manifest\+json/],
      ['/assets/pic.avif', /^image\/avif/],
      ['/assets/pic.webp', /^image\/webp/],
      ['/assets/logo.svg', /^image\/svg\+xml/],
      ['/assets/snd.mp3', /^audio\/mpeg/],
      ['/assets/snd.ogg', /^audio\/ogg/],
    ];
    for (const [p, re] of cases) {
      const r = await fetch(app.url + p);
      assert.equal(r.status, 200, p);
      assert.match(r.headers.get('content-type'), re, p);
      await r.arrayBuffer();
    }
  });

  test('hashed /assets/* are immutable; index is no-cache', async () => {
    const js = await fetch(`${app.url}/assets/index-AbC12345.js`);
    assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    await js.text();
    const idx = await fetch(`${app.url}/index.html`);
    assert.equal(idx.headers.get('cache-control'), 'no-cache, no-transform');
    await idx.text();
  });

  test('ETag / If-None-Match yields 304 (also weak prefix)', async () => {
    const first = await fetch(`${app.url}/assets/index-AbC12345.js`);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    await first.text();
    const second = await fetch(`${app.url}/assets/index-AbC12345.js`, { headers: { 'If-None-Match': etag } });
    assert.equal(second.status, 304);
    assert.equal(second.headers.get('etag'), etag);
    assert.equal(await second.text(), '');
    const weak = await fetch(`${app.url}/assets/index-AbC12345.js`, { headers: { 'If-None-Match': `W/${etag}` } });
    assert.equal(weak.status, 304);
    await weak.text();
  });

  test('HEAD works for index, assets and fallback routes; POST is 405', async () => {
    for (const p of ['/', '/assets/index-AbC12345.js', '/some/route']) {
      const r = await rawReq(app, p, { method: 'HEAD' });
      assert.equal(r.status, 200, p);
      assert.equal(r.body.length, 0, p);
      assert.ok(Number(r.headers['content-length']) > 0, p);
    }
    const post = await fetch(`${app.url}/`, { method: 'POST', body: 'x' });
    assert.equal(post.status, 405);
    await post.text();
  });

  test('precompressed .gz variant served when accepted', async () => {
    const r = await rawReq(app, '/assets/index-AbC12345.js', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.deepEqual(r.body, gzBody);
    const plainRes = await rawReq(app, '/assets/index-AbC12345.js', { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(plainRes.headers['content-encoding'], undefined);
    assert.equal(plainRes.body.toString(), 'console.log("app")');
  });

  test('path traversal, encoded traversal, backslash, NUL and symlink escapes leak nothing', async () => {
    const paths = [
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/%2e%2e%2fsecret.txt',
      '/..%2fsecret.txt',
      '/%252e%252e/secret.txt',
      '/assets/../../secret.txt',
      '/assets/%2e%2e/%2e%2e/secret.txt',
      '/..%5csecret.txt',
      '/%00',
      '/index.html%00.png',
      '/assets/link.txt', // symlink escaping the root
      '/../../etc/passwd',
    ];
    for (const p of paths) {
      const r = await rawReq(app, p);
      assert.ok(r.status === 404 || r.status === 400, `${p} -> ${r.status}`);
      assert.doesNotMatch(r.body.toString(), /TOP-SECRET|root:/, p);
    }
  });

  test('dotfiles are never served', async () => {
    for (const p of ['/.env', '/.git/config', '/assets/.hidden.js']) {
      const r = await fetch(app.url + p);
      assert.equal(r.status, 404, p);
      assert.doesNotMatch(await r.text(), /SECRET/, p);
    }
  });

  test('/api, /admin and /play keep working exactly as before', async () => {
    const health = await fetch(`${app.url}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
    const api404 = await fetch(`${app.url}/api/definitely-not-a-route`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(api404.status, 404);
    assert.doesNotMatch(await api404.text(), /SPA-FIXTURE/);
    const admin = await fetch(`${app.url}/admin/`);
    assert.equal(admin.status, 200);
    assert.match(admin.headers.get('content-type'), /^text\/html/);
    assert.doesNotMatch(await admin.text(), /SPA-FIXTURE/);
    const adminRedirect = await fetch(`${app.url}/admin`, { redirect: 'manual' });
    assert.ok([301, 302, 307, 308].includes(adminRedirect.status));
    assert.equal(adminRedirect.headers.get('location'), '/admin/');
    const play = await fetch(`${app.url}/play/`);
    assert.equal(play.status, 200);
    await play.text();
  });

  test('FRONTEND_CONNECT_SRC_EXTRA extends connect-src only', async () => {
    const extra = await start({ frontendDir: join(dir, 'dist'), frontendConnectSrcExtra: 'https://api.openai.com wss://api.openai.com' });
    try {
      const r = await fetch(`${extra.url}/`);
      const csp = r.headers.get('content-security-policy');
      assert.match(csp, /connect-src 'self' https:\/\/api\.openai\.com wss:\/\/api\.openai\.com/);
      assert.match(csp, /script-src 'self'/);
      await r.text();
    } finally {
      await extra.close();
    }
  });
});

describe('feature off (no FRONTEND_DIR)', () => {
  test('root and SPA routes 404 exactly as before', async () => {
    const saved = process.env.FRONTEND_DIR;
    delete process.env.FRONTEND_DIR;
    let off;
    try {
      off = await start(); // frontendDir: null by default in start()
    } finally {
      if (saved !== undefined) process.env.FRONTEND_DIR = saved;
    }
    try {
      for (const p of ['/', '/some/route', '/assets/index.js']) {
        const r = await fetch(off.url + p);
        assert.equal(r.status, 404, p);
        await r.text();
      }
      const health = await fetch(`${off.url}/api/health`);
      assert.equal(health.status, 200);
      await health.json();
    } finally {
      await off.close();
    }
  });

  test('FRONTEND_DIR pointing at a missing dir 404s (does not crash)', async () => {
    const missing = await start({ frontendDir: join(tmpdir(), 'larp-frontend-does-not-exist-xyz') });
    try {
      const r = await fetch(`${missing.url}/`);
      assert.equal(r.status, 404);
      await r.text();
    } finally {
      await missing.close();
    }
  });
});
