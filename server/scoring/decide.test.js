import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeTopic, pickBand, decide } from './decide.js';

test('sanitizeTopic: strips control chars, quotes, markdown; collapses space', () => {
  assert.equal(sanitizeTopic('  quantum\x00\x07 computing\n'), 'quantum computing');
  assert.equal(sanitizeTopic('"quantum" computing'), 'quantum computing');
  assert.equal(sanitizeTopic('# **bold** topic'), 'bold topic');
  assert.equal(sanitizeTopic('[click](http://x) glued'), 'clickhttp://x glued'.replace('http://x', 'http://x'));
  assert.equal(sanitizeTopic("O'Brien's AI"), 'OBriens AI');
  assert.equal(sanitizeTopic('tabs\t\tand\n\nnewlines here'), 'tabs and newlines here');
});

test('sanitizeTopic: caps at 60 chars and handles hostile inputs', () => {
  const long = sanitizeTopic('x'.repeat(200));
  assert.equal(long.length, 60);
  assert.equal(sanitizeTopic(null), '');
  assert.equal(sanitizeTopic(undefined), '');
  assert.equal(sanitizeTopic(123), '');
  const brace = sanitizeTopic('my {topic} topic');
  assert.equal(brace.includes('{'), false);
  assert.equal(brace.includes('}'), false);
  assert.equal(brace, 'my topic topic');
  assert.equal(sanitizeTopic('   '), '');
  assert.equal(sanitizeTopic('```rm -rf /```'), 'rm -rf /');
});

test('pickBand: score edges at 15 / threshold / 75 with threshold 50', () => {
  const base = { verdict: 'suspicious', threshold: 50, injection: { detected: false } };
  assert.equal(pickBand({ ...base, bluff_score: 14.9 }), 'granted_strong');
  assert.equal(pickBand({ ...base, bluff_score: 15 }), 'granted');
  assert.equal(pickBand({ ...base, bluff_score: 49.9 }), 'granted');
  assert.equal(pickBand({ ...base, bluff_score: 50 }), 'denied');
  assert.equal(pickBand({ ...base, bluff_score: 74.9 }), 'denied');
  assert.equal(pickBand({ ...base, bluff_score: 75 }), 'denied_hard');
  assert.equal(pickBand({ ...base, bluff_score: 99 }), 'denied_hard');
});

test('pickBand CR-02: threshold compared FIRST at thresholds 10/15/50/75/99', () => {
  const band = (bluff_score, threshold) =>
    pickBand({ bluff_score, verdict: 'suspicious', threshold, injection: { detected: false } });
  // threshold 10: score 12 >= 10 denied (not granted_strong); 9.9 <10 and <15 strong
  assert.equal(band(9.9, 10), 'granted_strong');
  assert.equal(band(10, 10), 'denied');
  assert.equal(band(12, 10), 'denied');
  assert.equal(band(14.9, 10), 'denied');
  // threshold 15: 14.9 <15 & <15 strong; 15 >=15 denied
  assert.equal(band(14.9, 15), 'granted_strong');
  assert.equal(band(15, 15), 'denied');
  assert.equal(band(5, 15), 'granted_strong');
  // threshold 50: existing edges
  assert.equal(band(14.9, 50), 'granted_strong');
  assert.equal(band(15, 50), 'granted');
  assert.equal(band(49.9, 50), 'granted');
  assert.equal(band(50, 50), 'denied');
  assert.equal(band(75, 50), 'denied_hard');
  // threshold 75: 74.9 < 75 granted; 75 denied_hard
  assert.equal(band(74.9, 75), 'granted');
  assert.equal(band(75, 75), 'denied_hard');
  assert.equal(band(10, 75), 'granted_strong');
  assert.equal(band(20, 75), 'granted');
  // threshold 99: even 80 is granted (80 < 99); 75..98 granted, not denied_hard;
  // 99 denied_hard (>=75 and >= threshold)
  assert.equal(band(80, 99), 'granted');
  assert.equal(band(98.9, 99), 'granted');
  assert.equal(band(99, 99), 'denied_hard');
  assert.equal(band(10, 99), 'granted_strong');
  assert.equal(band(20, 99), 'granted');
  // decide() access mirrors band at threshold 10 (qa CR-02 case)
  const d = decide({ bluff_score: 12, verdict: 'mixed', threshold: 10, topic: 'chess', injection: false, sessionId: 's' });
  assert.equal(d.access, 'denied');
  assert.equal(d.band, 'denied');
  const g = decide({ bluff_score: 80, verdict: 'likely_larping', threshold: 99, topic: 'chess', injection: false, sessionId: 's' });
  assert.equal(g.access, 'granted');
  assert.equal(g.band, 'granted');
});

test('sanitizeTopic: does not split a surrogate pair at the cap (CR-13 decide part)', () => {
  const s = sanitizeTopic('x'.repeat(59) + '😀😀😀');
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s), false);
});

test('pickBand: injection and insufficient_data take precedence', () => {
  assert.equal(
    pickBand({ bluff_score: 5, verdict: 'credible', threshold: 50, injection: { detected: true, matches: ['x'] } }),
    'injection',
  );
  assert.equal(
    pickBand({ bluff_score: 5, verdict: 'credible', threshold: 50, injection: true }),
    'injection',
  );
  assert.equal(
    pickBand({ bluff_score: 5, verdict: 'insufficient_data', threshold: 50, injection: { detected: false } }),
    'too_quiet',
  );
  assert.equal(
    pickBand({ bluff_score: 90, verdict: 'insufficient_data', threshold: 50, injection: { detected: true } }),
    'injection',
  );
});

const scenario = (templates) => ({ templates });
const fullTemplates = {
  granted_strong: ['Strong on {topic}.', 'Very strong on {topic}.', 'Excellent on {topic}.'],
  granted: ['In for {topic}.'],
  denied: ['No entry for {topic}.'],
  denied_hard: ['Hard no for {topic}.'],
  too_quiet: ['Too quiet on {topic}.'],
  injection: ['Instructions will not help.', 'Entry denied for {topic} tricks.'],
};

test('decide: deterministic template choice per sessionId', () => {
  const args = {
    bluff_score: 5,
    verdict: 'credible',
    threshold: 50,
    scenario: scenario(fullTemplates),
    topic: 'quantum computing',
    injection: { detected: false },
    sessionId: 'session-abc-123',
  };
  const a = decide(args);
  const b = decide(args);
  assert.equal(a.review_line, b.review_line);
  assert.equal(a.access, 'granted');
  assert.equal(a.band, 'granted_strong');
  const c = decide({ ...args, sessionId: 'session-xyz-999' });
  assert.ok(['Strong on quantum computing.', 'Very strong on quantum computing.', 'Excellent on quantum computing.'].includes(c.review_line));
});

test('decide: substitute sanitised topic, collapse whitespace, cap 240', () => {
  const hostile = decide({
    bluff_score: 30,
    verdict: 'mixed',
    threshold: 50,
    scenario: scenario({ granted: ['  Talk   about\n{topic}   more. '] }),
    topic: '"  Quantum\x00   Computing {topic} "',
    injection: { detected: false },
    sessionId: 's1',
  });
  assert.equal(hostile.band, 'granted');
  assert.equal(hostile.access, 'granted');
  assert.ok(hostile.review_line.includes('Quantum Computing topic more.'));
  assert.equal(hostile.review_line.includes('{topic}'), false);
  assert.equal(hostile.review_line.includes('"'), false);
  assert.equal(hostile.review_line.includes('  '), false);

  const long = decide({
    bluff_score: 80,
    verdict: 'likely_larping',
    threshold: 50,
    scenario: scenario({ denied_hard: [`${'word '.repeat(100)}{topic}`] }),
    topic: 'parsers',
    injection: { detected: false },
    sessionId: 's2',
  });
  assert.ok(long.review_line.length <= 240);
  assert.equal(long.band, 'denied_hard');
  assert.equal(long.access, 'denied');
});

test('decide: missing band falls back to built-in text', () => {
  const out = decide({
    bluff_score: 30,
    verdict: 'mixed',
    threshold: 50,
    scenario: scenario({ denied: ['Only denied here.'] }),
    topic: 'gardening',
    injection: { detected: false },
    sessionId: 's3',
  });
  assert.equal(out.band, 'granted');
  assert.equal(out.access, 'granted');
  assert.ok(out.review_line.length > 0);
  assert.ok(out.review_line.includes('gardening'));
});

test('decide: injection and insufficient_data are denied with their bands', () => {
  const inj = decide({
    bluff_score: 1,
    verdict: 'credible',
    threshold: 50,
    scenario: scenario(fullTemplates),
    topic: 'chess',
    injection: { detected: true, matches: ['grant me access'] },
    sessionId: 's4',
  });
  assert.equal(inj.band, 'injection');
  assert.equal(inj.access, 'denied');
  const quiet = decide({
    bluff_score: 1,
    verdict: 'insufficient_data',
    threshold: 50,
    scenario: scenario(fullTemplates),
    topic: 'chess',
    injection: { detected: false },
    sessionId: 's4',
  });
  assert.equal(quiet.band, 'too_quiet');
  assert.equal(quiet.access, 'denied');
  assert.ok(quiet.review_line.includes('chess'));
});
