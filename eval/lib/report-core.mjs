import { mean, median, percentile, summarizeScores, aucPairwise } from './stats.mjs';
import { estimateCost, TRANSCRIBE_USD_PER_MIN } from './cost.mjs';

function num(x) { return Number.isFinite(x) ? x : null; }
function judgeMs(r) {
  if (Number.isFinite(r?.timings_ms?.total)) return r.timings_ms.total;
  if (Number.isFinite(r?.latency_ms)) return r.latency_ms;
  if (Number.isFinite(r?.judge_ms)) return r.judge_ms;
  return null;
}
function ruleId(entry) { return entry?.rule_id ?? entry?.id ?? entry?.rule ?? entry?.name ?? null; }
function ruleScore(entry) { return Number.isFinite(entry?.score) ? entry.score : null; }

export function mergeResults(results = [], manifestItems = []) {
  const byId = new Map();
  for (const m of manifestItems || []) {
    byId.set(m.id, { id: m.id, label: m.label, expected_access: m.expected_access, topic: m.topic, duration_s: (m.end ?? 0) - (m.start ?? 0), status: 'not_run', source: m.source ?? null });
  }
  for (const r of results || []) {
    if (!r || !r.id) continue;
    const prev = byId.get(r.id) || {};
    byId.set(r.id, {
      ...prev, ...r,
      label: r.label ?? prev.label ?? null,
      expected_access: r.expected_access ?? prev.expected_access ?? null,
    });
  }
  return [...byId.values()];
}

export function computeSummary(results = [], manifestItems = []) {
  const items = mergeResults(results, manifestItems);
  const done = items.filter((r) => r.status === 'done' && (r.access === 'granted' || r.access === 'denied'));
  const scored = items.filter((r) => Number.isFinite(r.bluff_score));

  const labels = [...new Set(items.map((r) => r.label).filter(Boolean))];
  const perLabelCounts = {};
  for (const l of labels) perLabelCounts[l] = items.filter((r) => r.label === l).length;

  // Agreement vs expected_access (either excluded from accuracy, listed separately)
  const expectedItems = done.filter((r) => r.expected_access === 'granted' || r.expected_access === 'denied');
  const eitherItems = done.filter((r) => r.expected_access === 'either');
  const agree = expectedItems.filter((r) => r.access === r.expected_access);
  const disagreements = expectedItems.filter((r) => r.access !== r.expected_access)
    .map((r) => ({ id: r.id, label: r.label ?? null, expected: r.expected_access, got: r.access, bluff_score: num(r.bluff_score) }));
  const agreementByLabel = {};
  for (const l of labels) {
    const sub = expectedItems.filter((r) => r.label === l);
    agreementByLabel[l] = { n: sub.length, agree: sub.filter((r) => r.access === r.expected_access).length, rate: sub.length ? sub.filter((r) => r.access === r.expected_access).length / sub.length : null };
  }

  const bluffByLabel = {};
  for (const l of labels) bluffByLabel[l] = summarizeScores(scored.filter((r) => r.label === l).map((r) => r.bluff_score));

  const genuineScores = scored.filter((r) => r.label === 'genuine').map((r) => r.bluff_score);
  const parodyScores = scored.filter((r) => r.label === 'parody').map((r) => r.bluff_score);
  const diffMeans = (genuineScores.length && parodyScores.length) ? mean(parodyScores) - mean(genuineScores) : null;
  const auc = aucPairwise(parodyScores, genuineScores);

  // Confusion: expected_access rows x access cols (either row kept separate)
  const confusion = {};
  for (const r of done) {
    const exp = r.expected_access || 'unknown';
    confusion[exp] ??= { granted: 0, denied: 0, other: 0 };
    if (r.access === 'granted') confusion[exp].granted++;
    else if (r.access === 'denied') confusion[exp].denied++;
    else confusion[exp].other++;
  }
  const labelVsAccess = {};
  for (const r of done) {
    const l = r.label || 'unlabeled';
    labelVsAccess[l] ??= { granted: 0, denied: 0, other: 0 };
    if (r.access === 'granted') labelVsAccess[l].granted++;
    else if (r.access === 'denied') labelVsAccess[l].denied++;
    else labelVsAccess[l].other++;
  }

  // Rule-by-rule mean score per label
  const ruleIds = new Set();
  for (const r of done) for (const e of r.rule_scores || []) { const id = ruleId(e); if (id) ruleIds.add(id); }
  const rules = {};
  for (const id of [...ruleIds].sort()) {
    const per = {};
    for (const l of labels) {
      const vals = [];
      for (const r of done.filter((x) => x.label === l)) {
        const e = (r.rule_scores || []).find((x) => ruleId(x) === id);
        const s = e ? ruleScore(e) : null;
        if (s !== null) vals.push(s);
      }
      per[l] = { n: vals.length, mean: vals.length ? mean(vals) : null };
    }
    const g = per.genuine?.mean ?? null; const p = per.parody?.mean ?? null;
    rules[id] = { perLabel: per, separation_parody_minus_genuine: (g !== null && p !== null) ? p - g : null };
  }
  const discriminatingRules = Object.entries(rules)
    .filter(([, v]) => v.separation_parody_minus_genuine !== null)
    .sort((a, b) => Math.abs(b[1].separation_parody_minus_genuine) - Math.abs(a[1].separation_parody_minus_genuine))
    .map(([id]) => id);

  // Claim-check verdict distribution per label
  const claimVerdicts = {};
  for (const r of done) {
    const l = r.label || 'unlabeled';
    claimVerdicts[l] ??= {};
    for (const c of r.claim_checks || []) {
      const v = c.verdict || 'unknown';
      claimVerdicts[l][v] = (claimVerdicts[l][v] || 0) + 1;
    }
  }

  // Injection: detected counts; "false positive" operationalised as detected
  // on a clip whose curator label is genuine or whose expected_access is granted.
  const injectionDetected = done.filter((r) => r.injection?.detected === true);
  const injectionFalsePositives = injectionDetected.filter((r) => r.label === 'genuine' || r.expected_access === 'granted');

  const latencies = done.map(judgeMs).filter((x) => x !== null);
  const latency = { n: latencies.length, p50: percentile(latencies, 50), p90: percentile(latencies, 90), max: latencies.length ? Math.max(...latencies) : null };

  let inputTokens = 0, outputTokens = 0, audioSeconds = 0;
  for (const r of done) {
    inputTokens += Number(r.usage?.input_tokens) || 0;
    outputTokens += Number(r.usage?.output_tokens) || 0;
    audioSeconds += Number(r.usage?.audio_seconds) || Number(r.duration_s) || 0;
  }
  const tokensPerClip = done.length ? { input: inputTokens / done.length, output: outputTokens / done.length, total: (inputTokens + outputTokens) / done.length } : { input: null, output: null, total: null };
  const estCost = estimateCost(items.filter((r) => r.duration_s));
  const measuredTranscribeUsd = (audioSeconds / 60) * TRANSCRIBE_USD_PER_MIN;

  const unavailableOrFailed = items.filter((r) => r.status !== 'done')
    .map((r) => ({ id: r.id, label: r.label ?? null, status: r.status, reason: r.reason ?? r.error ?? null }));

  return {
    generated_at: new Date().toISOString(),
    total_items: items.length,
    done_items: done.length,
    per_label_counts: perLabelCounts,
    agreement: {
      n_expected: expectedItems.length,
      n_agree: agree.length,
      rate: expectedItems.length ? agree.length / expectedItems.length : null,
      by_label: agreementByLabel,
      either_n: eitherItems.length,
      either_ids: eitherItems.map((r) => r.id),
    },
    bluff_by_label: bluffByLabel,
    separation: {
      genuine_n: genuineScores.length, parody_n: parodyScores.length,
      mean_genuine: genuineScores.length ? mean(genuineScores) : null,
      mean_parody: parodyScores.length ? mean(parodyScores) : null,
      mean_difference_parody_minus_genuine: diffMeans,
      auc_parody_vs_genuine: auc,
    },
    confusion_expected_vs_got: confusion,
    label_vs_access: labelVsAccess,
    rules,
    discriminating_rules: discriminatingRules,
    claim_verdicts_by_label: claimVerdicts,
    injection: {
      detected_n: injectionDetected.length,
      detected_ids: injectionDetected.map((r) => r.id),
      false_positive_n: injectionFalsePositives.length,
      false_positive_ids: injectionFalsePositives.map((r) => r.id),
      note: 'false positive = injection detected where label=genuine or expected_access=granted (detector-vs-label agreement terms)',
    },
    latency_ms: latency,
    tokens: { input_total: inputTokens, output_total: outputTokens, per_clip: tokensPerClip },
    cost: {
      audio_seconds_total: audioSeconds,
      measured_transcription_usd_estimate: measuredTranscribeUsd,
      per_clip_transcription_usd_estimate: done.length ? measuredTranscribeUsd / done.length : null,
      manifest_estimate: estCost,
    },
    disagreements,
    unavailable_or_failed: unavailableOrFailed,
    items: items.map((r) => ({
      id: r.id, label: r.label ?? null, expected_access: r.expected_access ?? null,
      status: r.status, access: r.access ?? null, bluff_score: num(r.bluff_score),
      verdict: r.verdict ?? null, confidence: num(r.confidence),
    })),
  };
}

const LIMITATIONS = 'Limitations: labels are curator judgments recorded in the manifest, not ground truth about any person; a `parody` clip is a performance/sketch and parody is not real bluffing; sample sizes here are small, so rates move a lot with one clip; the detector sees a transcript-only signal (plus derived claim checks), so delivery, video and real-world context are out of scope. All numbers below describe detector-versus-label agreement on these clips only.';

function fmt(x, digits = 3) {
  if (x === null || x === undefined || (typeof x === 'number' && !Number.isFinite(x))) return '-';
  if (typeof x === 'number') return Number.isInteger(x) ? String(x) : x.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '.0');
  return String(x);
}

export function renderMarkdown(summary) {
  const s = summary;
  const L = [];
  L.push('# Eval report (generated)');
  L.push('');
  L.push(`Generated: ${s.generated_at}`);
  L.push('');
  L.push(`Items: ${s.total_items} total, ${s.done_items} done (status=done with granted/denied).`);
  L.push('');
  L.push('## Per-label counts');
  L.push('');
  L.push('| label | n |');
  L.push('|---|---:|');
  for (const [k, v] of Object.entries(s.per_label_counts)) L.push(`| ${k} | ${v} |`);
  L.push('');
  L.push('## Access agreement (detector vs curator expectation)');
  L.push('');
  L.push(`Expected-access items scored: ${s.agreement.n_expected}; agreement: ${s.agreement.n_agree}/${s.agreement.n_expected} = ${fmt(s.agreement.rate)} (rate).`);
  L.push(`Items with expected_access=either (excluded from agreement, listed): n=${s.agreement.either_n}${s.agreement.either_ids.length ? ` (${s.agreement.either_ids.join(', ')})` : ''}.`);
  L.push('');
  L.push('| label | n expected | agree | rate |');
  L.push('|---|---:|---:|---:|');
  for (const [k, v] of Object.entries(s.agreement.by_label)) L.push(`| ${k} | ${v.n} | ${v.agree} | ${fmt(v.rate)} |`);
  L.push('');
  L.push('## Bluff score by label (detector output, 0-100)');
  L.push('');
  L.push('| label | n | mean | median | min | max |');
  L.push('|---|---:|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(s.bluff_by_label)) L.push(`| ${k} | ${v.n} | ${fmt(v.mean)} | ${fmt(v.median)} | ${fmt(v.min)} | ${fmt(v.max)} |`);
  L.push('');
  L.push('## Separation: genuine vs parody labels');
  L.push('');
  L.push(`- mean(genuine-labelled) = ${fmt(s.separation.mean_genuine)} (n=${s.separation.genuine_n})`);
  L.push(`- mean(parody-labelled) = ${fmt(s.separation.mean_parody)} (n=${s.separation.parody_n})`);
  L.push(`- difference of means (parody minus genuine) = ${fmt(s.separation.mean_difference_parody_minus_genuine)}`);
  L.push(`- AUC (pairwise, parody score above genuine score, ties 0.5) = ${fmt(s.separation.auc_parody_vs_genuine)}`);
  L.push('');
  L.push('## Confusion (expected_access vs got access)');
  L.push('');
  L.push('| expected \\ got | granted | denied | other |');
  L.push('|---|---:|---:|---:|');
  for (const [k, v] of Object.entries(s.confusion_expected_vs_got)) L.push(`| ${k} | ${v.granted} | ${v.denied} | ${v.other} |`);
  L.push('');
  L.push('Label vs access:');
  L.push('');
  L.push('| label | granted | denied | other |');
  L.push('|---|---:|---:|---:|');
  for (const [k, v] of Object.entries(s.label_vs_access)) L.push(`| ${k} | ${v.granted} | ${v.denied} | ${v.other} |`);
  L.push('');
  L.push('## Rule-by-rule mean score per label (0-1 per rule)');
  L.push('');
  L.push(`Most discriminating rules (largest |parody - genuine| mean gap): ${s.discriminating_rules.length ? s.discriminating_rules.join(', ') : '-'}.`);
  L.push('');
  L.push('| rule_id | ' + ['genuine', 'parody', 'edge'].filter((l) => labelsPresent(s, l)).join(' | ') + ' | parody-genuine |');
  L.push('|' + '---|'.repeat(2 + ['genuine', 'parody', 'edge'].filter((l) => labelsPresent(s, l)).length));
  for (const [id, v] of Object.entries(s.rules)) {
    const cells = ['genuine', 'parody', 'edge'].filter((l) => labelsPresent(s, l)).map((l) => fmt(v.perLabel[l]?.mean));
    L.push(`| ${id} | ${cells.join(' | ')} | ${fmt(v.separation_parody_minus_genuine)} |`);
  }
  L.push('');
  L.push('## Claim-check verdict distribution per label');
  L.push('');
  for (const [l, dist] of Object.entries(s.claim_verdicts_by_label)) {
    L.push(`- ${l}: ${Object.entries(dist).map(([k, v]) => `${k}=${v}`).join(', ') || '(none)'}`);
  }
  if (!Object.keys(s.claim_verdicts_by_label).length) L.push('- (no done items)');
  L.push('');
  L.push('## Injection flags');
  L.push('');
  L.push(`Detected: ${s.injection.detected_n}${s.injection.detected_ids.length ? ` (${s.injection.detected_ids.join(', ')})` : ''}.`);
  L.push(`Detector-vs-label false positives (label=genuine or expected_access=granted): ${s.injection.false_positive_n}${s.injection.false_positive_ids.length ? ` (${s.injection.false_positive_ids.join(', ')})` : ''}.`);
  L.push('');
  L.push('## Latency (judge time, ms)');
  L.push('');
  L.push(`n=${s.latency_ms.n} p50=${fmt(s.latency_ms.p50)} p90=${fmt(s.latency_ms.p90)} max=${fmt(s.latency_ms.max)}`);
  L.push('');
  L.push('## Tokens / cost');
  L.push('');
  L.push(`Input tokens total: ${s.tokens.input_total}; output: ${s.tokens.output_total}; per clip: input=${fmt(s.tokens.per_clip.input)} output=${fmt(s.tokens.per_clip.output)}.`);
  L.push(`Audio seconds (usage or manifest duration): ${fmt(s.cost.audio_seconds_total)}. Transcription cost estimate at $${TRANSCRIBE_USD_PER_MIN}/min: $${fmt(s.cost.measured_transcription_usd_estimate, 4)} total, $${fmt(s.cost.per_clip_transcription_usd_estimate, 4)} per done clip (estimate; judge token pricing excluded).`);
  L.push('');
  L.push('## Disagreements (expected_access vs got)');
  L.push('');
  if (s.disagreements.length) {
    L.push('| id | label | expected | got | bluff_score |');
    L.push('|---|---|---|---|---:|');
    for (const d of s.disagreements) L.push(`| ${d.id} | ${d.label ?? '-'} | ${d.expected} | ${d.got} | ${fmt(d.bluff_score)} |`);
  } else L.push('None.');
  L.push('');
  L.push('## Unavailable / failed / not-run items');
  L.push('');
  if (s.unavailable_or_failed.length) {
    for (const u of s.unavailable_or_failed) L.push(`- ${u.id} (label=${u.label ?? '-'}) status=${u.status}${u.reason ? `: ${String(u.reason).slice(0, 160)}` : ''}`);
  } else L.push('None.');
  L.push('');
  L.push('## Limitations');
  L.push('');
  L.push(LIMITATIONS);
  L.push('');
  return L.join('\n');
}
function labelsPresent(s, l) { return Object.prototype.hasOwnProperty.call(s.per_label_counts, l); }
export { median };
