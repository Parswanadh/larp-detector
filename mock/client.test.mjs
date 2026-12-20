// Validates docs/examples/gameClient.js against the mock server (fake Blobs, no browser).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createMockServer } from './game-mock.mjs';
import { createGameClient, GameApiError } from '../docs/examples/gameClient.js';

let app;
let game;
before(async () => {
  app = await createMockServer({ fast: true });
  game = createGameClient({ baseUrl: app.url });
});
after(async () => { await app.close(); });

const clip = (n = 2048) => new Blob([new Uint8Array(n)], { type: 'video/webm' });

test('client happy path: scenario -> session -> topic -> submit -> pollResult done', async () => {
  const scenario = await game.getScenario();
  assert.ok(scenario.scenario_id && scenario.script.intro);

  const session = await game.createSession(scenario.scenario_id);
  assert.ok(session.session_id.length >= 22);

  const topic = await game.uploadTopic(session.session_id, clip());
  assert.equal(topic.topic, 'quantum computing');
  assert.match(topic.bouncer_line, /quantum computing/);

  const submitted = await game.submitLarp(session.session_id, clip());
  assert.equal(submitted.status, 'processing');

  let polls = 0;
  const result = await game.pollResult(session.session_id, {
    initialDelayMs: 10,
    maxDelayMs: 20,
    onPoll: () => { polls += 1; },
  });
  assert.equal(result.status, 'done');
  assert.ok(['granted', 'denied'].includes(result.access));
  assert.equal(typeof result.review_line, 'string');
  assert.ok(polls >= 1);

  await game.discard(session.session_id);
  await assert.rejects(
    game.pollResult(session.session_id, { initialDelayMs: 1, timeoutMs: 2000 }),
    (err) => err instanceof GameApiError && err.status === 404,
  );
});

test('client surfaces API errors as GameApiError (topic_required, no_speech)', async () => {
  const { session_id } = await game.createSession();
  await assert.rejects(
    game.submitLarp(session_id, clip()),
    (err) => err instanceof GameApiError && err.status === 409 && err.code === 'topic_required',
  );
  await assert.rejects(
    game.uploadTopic(session_id, clip(100)),
    (err) => err instanceof GameApiError && err.status === 422 && err.code === 'no_speech',
  );
});

test('client forced mock outcome + poll timeout/abort behaviour', async () => {
  const { session_id } = await game.createSession();
  await game.uploadTopic(session_id, clip());
  await game.submitLarp(session_id, clip(), { headers: { 'X-Mock-Outcome': 'denied' } });
  const result = await game.pollResult(session_id, { initialDelayMs: 5, maxDelayMs: 10 });
  assert.equal(result.access, 'denied');

  const second = await game.createSession();
  await game.uploadTopic(second.session_id, clip());
  await game.submitLarp(second.session_id, clip(), { headers: { 'X-Mock-Outcome': 'error' } });
  await assert.rejects(
    game.pollResult(second.session_id, { initialDelayMs: 5, maxDelayMs: 10 }),
    (err) => err instanceof GameApiError && err.code === 'judging_failed',
  );
});

test('pollResult times out (poll_timeout) and honours AbortSignal', async () => {
  const slow = await createMockServer({ fast: true, judgingDelayMs: 60_000 });
  try {
    const slowGame = createGameClient({ baseUrl: slow.url });
    const { session_id } = await slowGame.createSession();
    await slowGame.uploadTopic(session_id, clip());
    await slowGame.submitLarp(session_id, clip());
    // Generous budget (was 120ms, which load-starved fetches could overshoot
    // before the first poll even returned); the judging delay is 60s, so a
    // poll_timeout here still proves the timeout mechanism fires.
    await assert.rejects(
      slowGame.pollResult(session_id, { timeoutMs: 2000, initialDelayMs: 10, maxDelayMs: 20 }),
      (err) => err instanceof GameApiError && err.code === 'poll_timeout',
    );

    // Abort deterministically on the first poll (event), not after a 30ms
    // wall-clock race that CPU load can reorder.
    const controller = new AbortController();
    let polls = 0;
    const pending = slowGame.pollResult(session_id, {
      timeoutMs: 30_000,
      initialDelayMs: 10,
      signal: controller.signal,
      onPoll: () => { polls += 1; if (polls === 1) controller.abort(new Error('user cancelled')); },
    });
    await assert.rejects(pending, (err) => err?.message === 'user cancelled' || err?.name === 'AbortError');
  } finally {
    await slow.close();
  }
});
