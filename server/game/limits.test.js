import test from 'node:test';
import assert from 'node:assert/strict';
import { clientIp } from './limits.js';

test('clientIp: trusts CF-Connecting-IP only from loopback peers', () => {
  const mk = (peer, headers) => ({ socket: { remoteAddress: peer }, headers });
  assert.equal(clientIp(mk('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7');
  assert.equal(clientIp(mk('::ffff:127.0.0.1', { 'x-forwarded-for': '198.51.100.9, 10.0.0.1' })), '198.51.100.9');
  assert.equal(clientIp(mk('127.0.0.1', {})), '127.0.0.1');
  // remote peers cannot spoof their bucket
  assert.equal(clientIp(mk('192.0.2.50', { 'cf-connecting-ip': '203.0.113.7' })), '192.0.2.50');
  assert.equal(clientIp(mk('127.0.0.1', { 'cf-connecting-ip': 'x'.repeat(100) })), '127.0.0.1');
});
