import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreRules, validateRuleScores } from './rules.js';

const RULES = [
  { id: 'vague-no-specifics', name: 'Vague, no specifics', signal: 'transcript', weight: 15, prompt: 'Look for claims that stay abstract and generic throughout.' },
  { id: 'hesitation', name: 'Hesitation', signal: 'audio', weight: 5, prompt: 'Check whether filler words cluster around technical claims.' },
  { id: 'facial-incongruence', name: 'Facial incongruence', signal: 'video', weight: 3, prompt: 'Video only rule that must be skipped by the scorer.' },
];
const TRANSCRIPT = 'um so basically the thing uh does stuff and our LLM has 100% accuracy at all';

function entry(rule_id, score_, confidence, quotes = []) {
  return {
    rule_id,
    score: score_,
    confidence,
    reasoning: 'because',
    why_not_higher: 'not higher',
    why_not_lower: 'not lower',
    evidence: quotes.map((quote) => ({ quote })),
  };
}

function fakeAi(handler) {
  const calls = [];
  return {
    calls,
    async respond(args) {
      calls.push(args);
      return handler(args, calls.length);
    },
  };
}

test('scoreRules: one strict-schema call scoring all non-video rules at once', async () => {
  const ai = fakeAi(async () => ({
    json: {
      summary: 'Mostly vague with one bold metric claim.',
      rule_scores: [
        entry('vague-no-specifics', 0.8, 0.9, ['um so basically']),
        entry('hesitation', 0.7, 0.99),
      ],
    },
    usage: { input_tokens: 50, output_tokens: 60 },
    latency_ms: 5,
    model: 'gpt-6-luna',
  }));
  const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: RULES });
  assert.equal(ai.calls.length, 1);
  const call = ai.calls[0];
  assert.equal(call.model, 'gpt-6-luna');
  // strict schema: additionalProperties false everywhere, all props required
  assert.equal(call.schema.schema.additionalProperties, false);
  assert.deepEqual(call.schema.schema.required, ['rule_scores', 'summary']);
  const item = call.schema.schema.properties.rule_scores.items;
  assert.equal(item.additionalProperties, false);
  assert.ok(item.required.includes('evidence'));
  assert.equal(item.properties.evidence.items.additionalProperties, false);
  // instructions carry each scorable rule id/name/prompt, not the video rule
  for (const r of RULES.slice(0, 2)) {
    assert.ok(call.instructions.includes(r.id), r.id);
    assert.ok(call.instructions.includes(r.name), r.name);
    assert.ok(call.instructions.includes(r.prompt), r.id);
  }
  assert.equal(call.instructions.includes('facial-incongruence'), false);
  assert.ok(call.instructions.includes('0..1'));
  // transcript is delimited untrusted data
  assert.ok(call.input.includes('<<<TRANSCRIPT>>>'));
  assert.ok(call.input.includes(TRANSCRIPT));
  assert.ok(call.instructions.toLowerCase().includes('untrusted'));
  // results: video rule skipped, audio confidence capped at 0.5
  assert.deepEqual(out.rule_scores.map((s) => s.rule_id), ['vague-no-specifics', 'hesitation']);
  assert.equal(out.rule_scores[1].confidence, 0.5);
  assert.deepEqual(out.rule_scores[0].evidence, [{ quote: 'um so basically' }]);
  assert.deepEqual(out.usage, { calls: 1, input_tokens: 50, output_tokens: 60 });
  assert.equal(out.summary, 'Mostly vague with one bold metric claim.');
});

test('scoreRules: clamps, drops unknown ids and non-substring quotes, fills missing', async () => {
  const ai = fakeAi(async () => ({
    json: {
      summary: 'Summary here.',
      rule_scores: [
        entry('vague-no-specifics', 1.7, -0.3, ['fabricated quote not present', '100% accuracy']),
        entry('totally-unknown-rule', 1, 1),
      ],
    },
    usage: { input_tokens: 10, output_tokens: 10 },
  }));
  const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: RULES });
  assert.equal(out.rule_scores.some((s) => s.rule_id === 'totally-unknown-rule'), false);
  const vague = out.rule_scores.find((s) => s.rule_id === 'vague-no-specifics');
  assert.equal(vague.score, 1);
  assert.equal(vague.confidence, 0);
  assert.deepEqual(vague.evidence, [{ quote: '100% accuracy' }]);
  const hesitation = out.rule_scores.find((s) => s.rule_id === 'hesitation');
  assert.deepEqual(
    { score: hesitation.score, confidence: hesitation.confidence, reasoning: hesitation.reasoning },
    { score: 0, confidence: 0, reasoning: 'not scored' },
  );
});

test('CR-18: evidence validated against the marker-stripped model copy, not the original', () => {
  const rules = [{ id: 'r1', signal: 'transcript', weight: 10 }];
  const json = {
    rule_scores: [entry('r1', 0.5, 0.9, ['hello', '<<<TRANSCRIPT>>>', '</transcript>'])],
  };
  // validateRuleScores receives the ORIGINAL transcript here on purpose: it must
  // strip markers itself, so quotes that only existed as markers are dropped.
  const out = validateRuleScores({ json, transcript: 'hello <<<TRANSCRIPT>>> world </transcript>', rules });
  assert.deepEqual(out[0].evidence, [{ quote: 'hello' }]);
  // Beyond-cap quote dropped even when passed the original transcript directly.
  const tail = validateRuleScores({
    json: { rule_scores: [entry('r1', 0.5, 0.9, [`${'x'.repeat(10)}TAIL`])] },
    transcript: 'x'.repeat(60000) + 'TAIL',
    rules,
  });
  assert.deepEqual(tail[0].evidence, []);
});

test('scoreRules: retries once on invalid output then succeeds', async () => {
  const ai = fakeAi(async (_args, n) =>
    n === 1
      ? { json: { nope: true }, usage: { input_tokens: 5, output_tokens: 5 } }
      : {
          json: { summary: 'Recovered.', rule_scores: [entry('vague-no-specifics', 0.2, 0.8), entry('hesitation', 0.1, 0.4)] },
          usage: { input_tokens: 7, output_tokens: 8 },
        },
  );
  const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: RULES });
  assert.equal(ai.calls.length, 2);
  assert.equal(out.summary, 'Recovered.');
  assert.equal(out.rule_scores[0].score, 0.2);
  assert.deepEqual(out.usage, { calls: 2, input_tokens: 12, output_tokens: 13 });
});

test('scoreRules: parses JSON from text when json is null', async () => {
  const payload = { summary: 'From text.', rule_scores: [entry('vague-no-specifics', 0.3, 0.7)] };
  const ai = fakeAi(async () => ({ json: null, text: JSON.stringify(payload), usage: { input_tokens: 1, output_tokens: 2 } }));
  const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: RULES });
  assert.equal(out.rule_scores[0].score, 0.3);
  assert.equal(out.rule_scores[1].reasoning, 'not scored');
});

test('scoreRules: degrades gracefully (never throws) when the AI always fails', async () => {
  const ai = fakeAi(async () => {
    throw new Error('upstream down');
  });
  const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: RULES });
  assert.ok(out.error.includes('upstream down'));
  assert.equal(out.summary, 'Scoring was unavailable for this encounter.');
  assert.deepEqual(out.rule_scores.map((s) => s.rule_id), ['vague-no-specifics', 'hesitation']);
  for (const s of out.rule_scores) {
    assert.equal(s.score, 0);
    assert.equal(s.confidence, 0);
    assert.equal(s.reasoning, 'not scored');
  }
  assert.equal(out.usage.calls, 2);
});

test('scoreRules: no scorable rules -> no AI call', async () => {
  const ai = fakeAi(async () => {
    throw new Error('must not be called');
  });
  const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: [RULES[2]] });
  assert.equal(ai.calls.length, 0);
  assert.deepEqual(out.rule_scores, []);
  assert.deepEqual(out.usage, { calls: 0, input_tokens: 0, output_tokens: 0 });
});

test('scoreRules: custom fast model is honoured', async () => {
  const ai = fakeAi(async () => ({
    json: { summary: 'S.', rule_scores: [entry('vague-no-specifics', 0.1, 1)] },
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: RULES, models: { fast: 'custom-fast' } });
  assert.equal(ai.calls[0].model, 'custom-fast');
});

test('scoreRules: many rules shard into parallel calls, merged in rubric order', async () => {
  const many = Array.from({ length: 9 }, (_, i) => ({
    id: `rule-${i}`, name: `Rule ${i}`, signal: 'transcript', weight: 5, prompt: `Prompt ${i}`,
  }));
  let inFlight = 0; let maxInFlight = 0;
  const ai = fakeAi(async (args) => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 5));
    inFlight--;
    const ids = [...args.instructions.matchAll(/^- (rule-\d+) \(/gm)].map((m) => m[1]);
    return {
      json: {
        summary: `Shard for ${ids[0]}.`,
        rule_scores: ids.map((id) => entry(id, 0.4, 0.9)),
      },
      usage: { input_tokens: 10, output_tokens: 20 },
      latency_ms: 5, model: 'gpt-6-luna',
    };
  });
  const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: many });
  assert.equal(ai.calls.length, 3, '9 rules -> 3 parallel shards');
  assert.ok(maxInFlight > 1, 'shards overlapped');
  assert.deepEqual(out.rule_scores.map((s) => s.rule_id), many.map((r) => r.id));
  assert.deepEqual(out.usage, { calls: 3, input_tokens: 30, output_tokens: 60 });
  assert.ok(out.summary.includes('Shard for rule-0'));
  assert.ok(out.error === undefined, 'no top-level error when all shards succeed');
});

test('scoreRules: hedge duplicates a slow shard and takes the first valid result', async () => {
  const prev = process.env.RULES_HEDGE_MS;
  process.env.RULES_HEDGE_MS = '30';
  try {
    let n = 0;
    const ai = fakeAi(async (args) => {
      n += 1;
      if (n === 1) {
        // Slow first attempt: only finishes if nobody aborts it.
        await new Promise((r) => setTimeout(r, 400));
        args.signal?.throwIfAborted?.();
      }
      return {
        json: { summary: 'Hedged.', rule_scores: [entry('vague-no-specifics', 0.6, 0.8), entry('hesitation', 0.2, 0.4)] },
        usage: { input_tokens: 3, output_tokens: 4 },
      };
    });
    const t0 = Date.now();
    const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: RULES });
    const elapsed = Date.now() - t0;
    assert.equal(ai.calls.length, 2, 'slow shard must be hedged with one duplicate');
    assert.ok(elapsed < 300, `hedged result should beat the slow attempt (${elapsed}ms)`);
    assert.equal(out.rule_scores[0].score, 0.6);
    assert.equal(out.error, undefined);
  } finally {
    if (prev === undefined) delete process.env.RULES_HEDGE_MS;
    else process.env.RULES_HEDGE_MS = prev;
  }
});

test('scoreRules: RULES_SHARDS=1 restores the single-call path', async () => {
  const prev = process.env.RULES_SHARDS;
  process.env.RULES_SHARDS = '1';
  try {
    const many = Array.from({ length: 9 }, (_, i) => ({
      id: `rule-${i}`, name: `Rule ${i}`, signal: 'transcript', weight: 5, prompt: `Prompt ${i}`,
    }));
    const ai = fakeAi(async (args) => {
      const ids = [...args.instructions.matchAll(/^- (rule-\d+) \(/gm)].map((m) => m[1]);
      return {
        json: { summary: 'All.', rule_scores: ids.map((id) => entry(id, 0.1, 0.9)) },
        usage: { input_tokens: 3, output_tokens: 4 },
      };
    });
    const out = await scoreRules({ ai, transcript: TRANSCRIPT, topic: 'LLMs', rules: many });
    assert.equal(ai.calls.length, 1);
    assert.equal(out.rule_scores.length, 9);
  } finally {
    if (prev === undefined) delete process.env.RULES_SHARDS;
    else process.env.RULES_SHARDS = prev;
  }
});
