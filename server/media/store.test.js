import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { request } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { removeFile, saveBody, sweepDir, DEFAULT_ALLOWED_TYPES } from './store.js';

const clients = [];

function rawRequest(port, { headers = {}, chunks = [] } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path: '/clip', method: 'POST', headers },
      (res) => {
        const parts = [];
        res.on('data', (c) => parts.push(c));
        res.on('end', () => {
          const text = Buffer.concat(parts).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* keep null */ }
          resolve({ status: res.statusCode, json, text, headers: res.headers });
        });
      },
    );
    req.on('error', (err) => {
      // A 413 response may race the client finishing its upload; only
      // surface the error if we never got a response (handled by caller
      // via the promise race below is overkill — tests use small bodies).
      reject(err);
    });
    for (const c of chunks) req.write(c);
    req.end();
  });
}

describe('saveBody (real node:http server)', () => {
  let dir;
  let server;
  let port;
  let captured; // last { result } or { error }

  async function start(opts = {}) {
    captured = null;
    server = createServer((req, res) => {
      saveBody(req, {
        dir,
        maxBytes: opts.maxBytes ?? 1024 * 1024,
        allowedTypes: opts.allowedTypes ?? DEFAULT_ALLOWED_TYPES,
      }).then((result) => {
        captured = { result };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...result, filePath: undefined, ok: true }));
      }).catch((err) => {
        captured = { error: err };
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(err.status ?? 500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: err.code ?? 'internal_error', message: err.message }));
        }
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
    clients.push(server);
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'media-store-test-'));
  });

  afterEach(async () => {
    if (server) {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    await rm(dir, { recursive: true, force: true });
  });

  test('success: streams body, strips ;codecs=, mode 0600, ext from mime', async () => {
    await start();
    const body = Buffer.from('fake-webm-bytes-12345');
    const res = await fetch(`http://127.0.0.1:${port}/clip`, {
      method: 'POST',
      headers: { 'content-type': 'audio/webm;codecs=opus' },
      body,
    });
    assert.equal(res.status, 200);
    assert.ok(captured?.result, 'handler should have captured result');
    const { filePath, bytes, contentType, ext } = captured.result;
    assert.equal(bytes, body.length);
    assert.equal(contentType, 'audio/webm');
    assert.equal(ext, '.webm');
    assert.ok(filePath.startsWith(dir), filePath);
    const onDisk = await readFile(filePath);
    assert.deepEqual(onDisk, body);
    const info = await stat(filePath);
    assert.equal(info.mode & 0o777, 0o600, `mode ${(info.mode & 0o777).toString(8)}`);
  });

  test('success: video/mp4 maps to .mp4', async () => {
    await start();
    const res = await fetch(`http://127.0.0.1:${port}/clip`, {
      method: 'POST',
      headers: { 'content-type': 'video/mp4' },
      body: Buffer.from('mp4bytes'),
    });
    assert.equal(res.status, 200);
    assert.equal(captured.result.ext, '.mp4');
    assert.equal(captured.result.contentType, 'video/mp4');
  });

  test('415 unsupported_media_type for disallowed mime, no file left', async () => {
    await start();
    const res = await fetch(`http://127.0.0.1:${port}/clip`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello',
    });
    assert.equal(res.status, 415);
    const json = await res.json();
    assert.equal(json.error, 'unsupported_media_type');
    assert.equal(captured.error.status, 415);
    assert.equal(captured.error.code, 'unsupported_media_type');
    assert.deepEqual(await readdir(dir), []);
  });

  test('413 payload_too_large via Content-Length up front, no file left', async () => {
    await start({ maxBytes: 10 });
    const res = await fetch(`http://127.0.0.1:${port}/clip`, {
      method: 'POST',
      headers: { 'content-type': 'audio/webm' },
      body: Buffer.alloc(100, 65),
    });
    assert.equal(res.status, 413);
    const json = await res.json();
    assert.equal(json.error, 'payload_too_large');
    assert.equal(captured.error.status, 413);
    assert.equal(captured.error.code, 'payload_too_large');
    assert.deepEqual(await readdir(dir), []);
  });

  test('413 payload_too_large via running byte counter (chunked, no Content-Length)', async () => {
    await start({ maxBytes: 16 });
    const result = await rawRequest(port, {
      headers: { 'content-type': 'audio/ogg' },
      chunks: [Buffer.alloc(16, 66), Buffer.alloc(16, 67), Buffer.alloc(16, 68)],
    });
    assert.equal(result.status, 413, result.text);
    assert.equal(result.json?.error, 'payload_too_large');
    assert.equal(captured.error.code, 'payload_too_large');
    assert.deepEqual(await readdir(dir), [], 'partial file must be deleted');
  });

  test('400 validation_failed for empty body (Content-Length: 0)', async () => {
    await start();
    const result = await rawRequest(port, {
      headers: { 'content-type': 'audio/webm', 'content-length': '0' },
      chunks: [],
    });
    assert.equal(result.status, 400, result.text);
    assert.equal(result.json?.error, 'validation_failed');
    assert.equal(captured.error.code, 'validation_failed');
    assert.deepEqual(await readdir(dir), []);
  });

  test('400 validation_failed for empty chunked body', async () => {
    await start();
    const result = await rawRequest(port, {
      headers: { 'content-type': 'audio/wav' },
      chunks: [],
    });
    assert.equal(result.status, 400, result.text);
    assert.equal(result.json?.error, 'validation_failed');
    assert.deepEqual(await readdir(dir), []);
  });
});

describe('removeFile / sweepDir', () => {
  let dir;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'media-sweep-test-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('removeFile deletes and never throws on missing', async () => {
    const f = join(dir, 'a.bin');
    await writeFile(f, 'x');
    await removeFile(f);
    await assert.rejects(stat(f), /ENOENT/);
    await removeFile(f); // second time: no throw
    await removeFile(join(dir, 'never-existed.bin'));
    await removeFile(undefined);
  });

  test('sweepDir deletes only old files, ignores dirs, returns count', async () => {
    const oldFile = join(dir, 'old.bin');
    const freshFile = join(dir, 'fresh.bin');
    const subdir = join(dir, 'subdir');
    await writeFile(oldFile, 'old');
    await writeFile(freshFile, 'fresh');
    await mkdir(subdir, { recursive: true });
    const innerOld = join(subdir, 'inner-old.bin');
    await writeFile(innerOld, 'inner');

    const past = new Date(Date.now() - 60 * 60 * 1000);
    await utimes(oldFile, past, past);
    await utimes(innerOld, past, past);
    await utimes(subdir, past, past);

    const count = await sweepDir(dir, 5 * 60 * 1000);
    assert.equal(count, 1);
    await assert.rejects(stat(oldFile), /ENOENT/);
    assert.equal(await readFile(freshFile, 'utf8'), 'fresh');
    // Directory itself (and its contents) untouched: sweep is non-recursive.
    assert.equal(await readFile(innerOld, 'utf8'), 'inner');
  });

  test('sweepDir on missing dir returns 0', async () => {
    assert.equal(await sweepDir(join(dir, 'nope'), 1000), 0);
  });
});
