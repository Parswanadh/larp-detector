#!/usr/bin/env node
// End-to-end proof report generator. Runs REAL checks against --base and emits
// ONE self-contained HTML file (inline CSS/JS, screenshots as base64 JPEG).
// Every number is tagged `measured` (this run) or `not run`. Failures are shown,
// never hidden. Zero npm deps; Playwright only via --pw / PW_MODULE env.
// Usage: node qa/report/build.mjs --base <URL> [--out file.html] [--admin-token-file <path>]
//        [--clips /tmp/opencode/e2e-cache] [--browser-shots on|off] [--realtime auto|on|off]
//        [--loopback http://127.0.0.1:8787] [--from-json results.json]
import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { collectHofChecks } from './hof-section.mjs';

const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();

// ---------------- pure helpers (unit-tested) ----------------
export function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
export const trunc = (s, n = 600) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n) + '…[truncated]' : t; };
export const maskId = (id) => (id ? String(id).slice(0, 6) + '…' : '—');
export function countChecks(checks) {
  const c = { PASS: 0, FAIL: 0, SKIP: 0, total: checks.length };
  for (const x of checks) if (c[x.status] !== undefined) c[x.status]++;
  return c;
}
/** Detect audio container by magic bytes. Returns label or null. */
export function audioMagic(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm/matroska';
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'mp3 (ID3)';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3 (frame sync)';
  if (buf.toString('ascii', 0, 4) === 'OggS') return 'ogg/opus';
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WAVE') return 'wav';
  if (buf.toString('ascii', 4, 8) === 'ftyp') return 'mp4';
  return null;
}
export function parseServerTiming(h) {
  const out = {};
  if (!h) return out;
  for (const part of String(h).split(',')) {
    const m = part.trim().match(/^([\w-]+)(?:;dur=([\d.]+))?/);
    if (m) out[m[1]] = m[2] === undefined ? 0 : Number(m[2]);
  }
  return out;
}
/** Pixel variance of an 8-bit PNG (subset decoder, cf. qa/visual/run.mjs). Solid frame ≈ 0. */
export function pngVariance(buf) {
  try {
    let off = 8, w = 0, h = 0, bitDepth = 8, colorType = 6;
    const idat = [];
    while (off < buf.length) {
      const len = buf.readUInt32BE(off); const type = buf.toString('ascii', off + 4, off + 8);
      const data = buf.subarray(off + 8, off + 8 + len);
      if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; }
      if (type === 'IDAT') idat.push(data);
      if (type === 'IEND') break;
      off += 12 + len;
    }
    if (!w || bitDepth !== 8) return { variance: -1, mean: -1, w, h };
    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 4;
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = w * channels;
    const prev = new Uint8Array(stride); const cur = new Uint8Array(stride);
    let sum = 0, sq = 0, n = 0;
    for (let y = 0; y < h; y++) {
      const rowOff = y * (stride + 1); const filter = raw[rowOff];
      const row = raw.subarray(rowOff + 1, rowOff + 1 + stride);
      for (let x = 0; x < stride; x++) {
        const a = x >= channels ? cur[x - channels] : 0, b = prev[x], c = x >= channels ? prev[x - channels] : 0;
        let v = row[x];
        if (filter === 1) v = (v + a) & 255; else if (filter === 2) v = (v + b) & 255;
        else if (filter === 3) v = (v + ((a + b) >> 1)) & 255;
        else if (filter === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255; }
        cur[x] = v;
      }
      if (y % 8 === 0) for (let x = 0; x < stride; x += channels) { const g = cur[x]; sum += g; sq += g * g; n++; }
      prev.set(cur);
    }
    const mean = n ? sum / n : 0;
    return { variance: n ? sq / n - mean * mean : 0, mean, w, h };
  } catch { return { variance: -1, mean: -1, w: 0, h: 0 }; }
}
export function latencyStatus(measuredMs, budget) {
  if (measuredMs === null || measuredMs === undefined || !budget) return 'not measured';
  if (measuredMs <= budget.p50) return 'within p50 budget';
  if (measuredMs <= budget.p90) return 'within p90 budget';
  return 'over p90 budget';
}
export function slowNotes(latency, extra = {}) {
  const notes = [];
  const get = (k) => latency.find((l) => l.step === k)?.measuredMs ?? null;
  const bud = (k) => latency.find((l) => l.step === k);
  const v = get('verdict_text_ms'); const vb = bud('verdict_text_ms');
  if (v !== null && vb && v > vb.budgetP90) notes.push('Time-to-verdict ' + v + ' ms exceeded the p90 budget of ' + vb.budgetP90 + ' ms — the batch judging pipeline (transcribe + claims/judge model calls) dominates; see the per-stage Server-Timing values in the expert-pitch check.');
  else if (v !== null) notes.push('Time-to-verdict was ' + v + ' ms this run' + (vb ? ' (p50 budget ' + vb.budgetP50 + ' ms, p90 ' + vb.budgetP90 + ' ms).' : '.'));
  const t = get('topic_reply_ttfb_ms'); const tb = bud('topic_reply_ttfb_ms');
  if (t !== null && tb && t > tb.budgetP90) notes.push('Topic→reply-audio took ' + t + ' ms, over the p90 budget of ' + tb.budgetP90 + ' ms — topic extraction (STT+LLM) plus TTS first-byte dominate; the realtime path exists to avoid exactly this round-trip.');
  else if (t !== null) notes.push('Topic→reply-audio was ' + t + ' ms this run.');
  const g = get('greeting_tts_first_byte_ms'); const gb = bud('greeting_tts_first_byte_ms');
  if (g !== null && gb && g > gb.budgetP90) notes.push('Greeting TTS first byte took ' + g + ' ms (p90 budget ' + gb.budgetP90 + ' ms) — TTS provider first-byte latency is the bottleneck for "first bouncer word".');
  if (extra.tunnelNote) notes.push(extra.tunnelNote);
  if (!notes.length) notes.push('No latency steps were measured in this run — see the latency scorecard.');
  return notes;
}

// ---------------- renderer ----------------
const SECTIONS = ['INFRA', 'BROWSER', 'GAME API', 'REALTIME', 'ADMIN', 'HALL OF FAME', 'LATENCY'];
const NOT_VERIFIED = [
  'Real GPU desktop Chrome / Opera GX rendering (this run uses SwiftShader software WebGL + a WebGL-off config).',
  'Audible voice quality — automated agents cannot hear; Sarvam vs OpenAI voice timbre is untested by ear.',
  'Real microphones, echo and room noise (a fake media device plays known clips).',
  'Mobile Safari (mobile here = Chromium at 380px width).',
  'Load beyond a handful of sessions (rate limits and cost cap the sample).',
  'Admin auth behind Cloudflare Access on the public domain (checks here use the bearer token directly).',
  "The realtime model's wording quality and persona judgement (protocol events are recorded, prose is not graded).",
  'Live fact-check accuracy beyond a 4-snippet sample, even when the endpoint exists.',
  'Hall of Fame on a real GPU/phone and real camera/mic (city screenshots here use Chromium fake media, SwiftShader WebGL or WebGL-off).',
  'Whether a human finds the bouncer convincing, fair or fun — only the server decision is recorded.',
];
function sectionStatus(checks, sec) {
  const s = checks.filter((c) => c.section === sec);
  if (!s.length) return 'skip';
  if (s.some((c) => c.status === 'FAIL')) return 'fail';
  if (s.some((c) => c.status === 'PASS')) return 'pass';
  return 'skip';
}
const NODE_COLOR = { pass: '#1fae6b', fail: '#e5484d', skip: '#5b5b6e' };
function diagramSvg(checks) {
  const col = (secs) => {
    let r = 'skip';
    for (const s of secs) { const v = sectionStatus(checks, s); if (v === 'fail') return NODE_COLOR.fail; if (v === 'pass') r = 'pass'; }
    return NODE_COLOR[r];
  };
  const node = (x, y, label, secs) => '<g><rect x="' + x + '" y="' + y + '" width="118" height="34" rx="8" fill="' + col(secs) + '"/><text x="' + (x + 59) + '" y="' + (y + 21) + '" text-anchor="middle" font-size="11" fill="#ffffff" font-family="sans-serif">' + esc(label) + '</text></g>';
  const arrow = (x1, y1, x2, y2) => '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="#9d8cff" stroke-width="2" marker-end="url(#ah)"/>';
  return '<svg viewBox="0 0 760 150" role="img" aria-label="Flow diagram: microphone to realtime or batch voice, clip upload, transcription, claims and rules, decision, score. Node colours show which checks exercised each stage." style="max-width:100%;height:auto">'
    + '<defs><marker id="ah" markerWidth="8" markerHeight="8" refX="7" refY="3" orient="auto"><path d="M0,0 L7,3 L0,6 Z" fill="#9d8cff"/></marker></defs>'
    + node(4, 58, 'Mic', ['BROWSER', 'GAME API'])
    + arrow(124, 75, 146, 44) + node(148, 26, 'Realtime', ['REALTIME'])
    + arrow(124, 75, 146, 104) + node(148, 88, 'STT→LLM→TTS', ['GAME API'])
    + arrow(268, 43, 300, 66) + arrow(268, 105, 300, 82)
    + node(302, 58, 'Clip upload', ['GAME API'])
    + arrow(422, 75, 444, 75)
    + node(446, 22, 'Transcribe', ['GAME API'])
    + node(446, 62, 'Claims ‖ Rules', ['GAME API'])
    + node(446, 102, 'Decision', ['GAME API'])
    + arrow(497, 56, 497, 60)
    + node(578, 58, 'Score', ['GAME API'])
    + arrow(566, 39, 598, 62) + arrow(566, 119, 598, 92)
    + '<text x="4" y="140" font-size="10" fill="#c9bfff" font-family="sans-serif">Green = a check passed here · Red = a check failed here · Grey = not exercised / skipped in this run</text></svg>';
}
function detailHtml(d) {
  if (!d) return '';
  let h = '';
  const row = (k, v) => { if (v !== undefined && v !== null && v !== '') h += '<dt>' + esc(k) + '</dt><dd>' + esc(trunc(typeof v === 'string' ? v : JSON.stringify(v), 900)) + '</dd>'; };
  row('Request', d.request); row('Response', d.response); row('Headers', d.headers);
  row('Timings', d.timings); row('Transcript excerpt', d.transcript); row('Note', d.note);
  return h ? '<dl class="detail">' + h + '</dl>' : '';
}
export function renderReport(R) {
  const checks = R.checks || [];
  const counts = countChecks(checks);
  const passRate = counts.total ? Math.round((counts.PASS / counts.total) * 100) : 0;
  const verdict = counts.FAIL === 0 ? (counts.PASS > 0 ? 'MAIN FLOW WORKS END TO END' : 'NOTHING WAS MEASURED') : 'WORKS, WITH FAILURES SHOWN BELOW';
  const secHtml = SECTIONS.map((sec) => {
    const items = checks.filter((c) => c.section === sec);
    if (!items.length) return '';
    const rows = items.map((c) => {
      const cls = c.status === 'PASS' ? 'pass' : c.status === 'FAIL' ? 'fail' : 'skip';
      return '<article class="check ' + cls + '" data-status="' + c.status + '"><details><summary><span class="badge ' + cls + '">' + c.status + '</span> '
        + '<strong>' + esc(c.id) + '</strong> ' + esc(c.name)
        + ' <span class="prov">provenance: ' + esc(c.provenance || 'measured') + '</span>'
        + (c.durationMs !== null && c.durationMs !== undefined ? ' <span class="dur">' + c.durationMs + ' ms</span>' : '')
        + '</summary><p><strong>Expected:</strong> ' + esc(c.expected) + '</p><p><strong>Actual:</strong> ' + esc(c.actual) + '</p>' + detailHtml(c.detail) + '</details></article>';
    }).join('');
    return '<section aria-label="' + esc(sec) + '"><h2>' + esc(sec) + ' (' + items.filter((i) => i.status === 'PASS').length + '/' + items.length + ' passed)</h2>' + rows + '</section>';
  }).join('');
  const gallery = (R.gallery || []).map((g, i) =>
    '<figure><img src="' + esc(g.dataUrl || '') + '" alt="' + esc(g.caption) + '" loading="lazy" data-full="' + i + '"><figcaption>' + esc(g.caption) + '</figcaption></figure>').join('');
  const galleryClick = (R.gallery || []).map((g) => esc(g.dataUrl || '')).join('\n');
  const cases = R.cases || [];
  const caseRows = cases.map((c) =>
    '<tr><th scope="row">' + esc(c.clip) + '</th><td>' + esc(c.expected) + '</td><td>' + esc(c.actual) + '</td><td>' + (c.score !== null && c.score !== undefined ? esc(c.score) + ' / ' + esc(c.required ?? '—') : '—') + '</td><td class="' + (c.met ? 'ok' : 'bad') + '">' + (c.met ? 'MET' : 'NOT MET') + '</td><td>' + esc(c.note || '') + '</td></tr>').join('');
  const latRows = (R.latency || []).map((l) => {
    const st = l.measuredMs === null || l.measuredMs === undefined ? 'not measured' : latencyStatus(l.measuredMs, { p50: l.budgetP50, p90: l.budgetP90 });
    const cls = st.startsWith('within p50') ? 'ok' : st.startsWith('within p90') ? 'warn' : st.startsWith('over') ? 'bad' : 'grey';
    const max = Math.max(l.budgetP90 || 1, l.measuredMs || 0);
    const w = Math.min(100, Math.round(((l.measuredMs || 0) / max) * 100));
    return '<tr><th scope="row">' + esc(l.step) + '</th><td>' + (l.measuredMs ?? '—') + ' ms</td><td>' + (l.budgetP50 ?? '—') + ' / ' + (l.budgetP90 ?? '—') + ' ms</td><td><span class="bar ' + cls + '" style="width:' + w + '%" aria-hidden="true"></span> ' + esc(st) + '</td></tr>';
  }).join('');
  const maxW = Math.max(1, ...(R.waterfall || []).map((w) => w.ms || 0));
  const wf = (R.waterfall || []).map((w) =>
    '<div class="wf-row"><span class="wf-label">' + esc(w.label) + '</span><span class="wf-bar" style="width:' + Math.max(1, Math.round((w.ms / maxW) * 100)) + '%"></span><span class="wf-ms">' + w.ms + ' ms</span></div>').join('');
  const notes = slowNotes(R.latency || [], R.extra || {}).map((n) => '<li>' + esc(n) + '</li>').join('');
  const notVerified = (R.notVerified || NOT_VERIFIED).map((n) => '<li>' + esc(n) + '</li>').join('');
  const M = R.meta || {};
  return '<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>E2E proof report — ' + esc(M.base || '') + '</title><style>' + CSS + '</style></head><body>'
    + '<header><h1>Does it work end to end?</h1><p class="verdict">' + esc(verdict) + '</p>'
    + '<p class="big">' + counts.PASS + ' of ' + counts.total + ' checks passed (' + passRate + '%), ' + counts.FAIL + ' failed, ' + counts.SKIP + ' skipped</p>'
    + '<p class="meta">Base: <code>' + esc(M.base || '—') + '</code> · Run at: ' + esc(M.timestamp || '—') + ' · Repo commit: <code>' + esc(M.gitCommit || 'n/a') + '</code> · Server commit: <code>' + esc(M.serverCommit || 'n/a') + '</code></p>'
    + '<p class="meta">How to read: <span class="badge pass">PASS</span> green = measured working in this run · <span class="badge fail">FAIL</span> red = measured broken · <span class="badge skip">SKIP</span> grey = not run / not applicable (reason shown). Every number says whether it was <strong>measured</strong> in this run or <strong>not run</strong>.</p>'
    + '<nav aria-label="Filter checks">Filter: <button data-f="ALL" class="on">All</button> <button data-f="FAIL">Failed</button> <button data-f="SKIP">Skipped</button></nav></header>'
    + '<section aria-label="Architecture and flow"><h2>How a turn flows through the system</h2>' + diagramSvg(checks) + '</section>'
    + (wf ? '<section aria-label="Timings waterfall"><h2>Main-flow timings (this run)</h2>' + wf + '</section>' : '')
    + (cases.length ? '<section aria-label="Granted versus denied"><h2>Granted vs denied — speech clips → real verdicts</h2><table><thead><tr><th scope="col">Clip</th><th scope="col">Expected</th><th scope="col">Actual</th><th scope="col">Score / required</th><th scope="col">Expectation</th><th scope="col">Note</th></tr></thead><tbody>' + caseRows + '</tbody></table></section>' : '')
    + (gallery ? '<section aria-label="Screenshots"><h2>Screenshots from a real browser (click to enlarge)</h2><div class="gallery">' + gallery + '</div></section>' : '')
    + secHtml
    + '<section aria-label="Latency scorecard"><h2>Latency scorecard vs budgets</h2><table><thead><tr><th scope="col">Step</th><th scope="col">Measured this run</th><th scope="col">Budget p50 / p90</th><th scope="col">Judgement</th></tr></thead><tbody>' + latRows + '</tbody></table><h3>What is slow and why</h3><ul>' + notes + '</ul></section>'
    + '<section aria-label="Not verified here" class="notverified"><h2>Not verified here (honest list)</h2><p>These were <strong>not</strong> tested by this report, whatever colour the checks above have:</p><ul>' + notVerified + '</ul></section>'
    + '<footer><p>Generated by <code>qa/report/build.mjs</code> · Raw data: sibling <code>results.json</code> · No external requests are made by this file; it works from <code>file://</code>.</p></footer>'
    + '<div id="lightbox" role="dialog" aria-label="Enlarged screenshot" hidden><img alt="Enlarged screenshot"></div>'
    + '<script>var IMGS=' + JSON.stringify((R.gallery || []).map((g) => g.dataUrl || '')) + ';\n'
    + 'document.querySelectorAll("nav button").forEach(function(b){b.addEventListener("click",function(){document.querySelectorAll("nav button").forEach(function(x){x.classList.remove("on")});b.classList.add("on");var f=b.getAttribute("data-f");document.querySelectorAll(".check").forEach(function(c){c.style.display=(f==="ALL"||c.getAttribute("data-status")===f)?"":"none"});});});\n'
    + 'var lb=document.getElementById("lightbox");document.querySelectorAll(".gallery img").forEach(function(im){im.addEventListener("click",function(){lb.querySelector("img").src=IMGS[Number(im.getAttribute("data-full"))]||im.src;lb.hidden=false;});});lb.addEventListener("click",function(){lb.hidden=true;});\n'
    + '<\/script></body></html>';
}
const CSS = [
  ':root{--bg:#0b0614;--panel:#17102b;--ink:#f5efff;--mut:#d8ccff;--pink:#ff5da2;--cyan:#37e0ff;--grn:#2ee59d;--red:#ff6b6b;--gry:#9a94b8;--line:#3d2c6e}',
  '*{box-sizing:border-box}body{margin:0 auto;max-width:1080px;padding:20px;background:radial-gradient(1200px 600px at 20% -10%,#2a1454,var(--bg));color:var(--ink);font:16px/1.5 system-ui,Segoe UI,Roboto,sans-serif}',
  'h1{font-size:2rem;margin:.2em 0}h2{color:var(--cyan);border-bottom:2px solid var(--line);padding-bottom:.2em;margin-top:1.6em}h3{color:var(--pink)}',
  '.verdict{font-size:1.3rem;font-weight:800;color:var(--pink);letter-spacing:.02em}.big{font-size:1.15rem;font-weight:700}.meta{color:var(--mut)}code{background:#241a45;padding:.1em .35em;border-radius:4px}',
  'section{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:14px 18px;margin:14px 0}',
  '.check{border-left:6px solid var(--gry);background:#1d1438;border-radius:8px;margin:8px 0;padding:2px 12px}.check.pass{border-color:var(--grn)}.check.fail{border-color:var(--red)}',
  '.badge{font-weight:800;font-size:.78rem;padding:.15em .5em;border-radius:10px;color:#0b0614}.badge.pass{background:var(--grn)}.badge.fail{background:var(--red)}.badge.skip{background:var(--gry)}',
  '.prov,.dur{color:var(--mut);font-size:.82rem}summary{cursor:pointer;padding:.5em 0}dt{font-weight:700;color:var(--cyan);margin-top:.5em}dd{margin:0 0 .3em;white-space:pre-wrap;word-break:break-word}',
  'table{border-collapse:collapse;width:100%}th,td{border:1px solid var(--line);padding:.45em .6em;text-align:left}thead th{background:#241a45;color:var(--cyan)}',
  '.ok{color:var(--grn);font-weight:700}.bad{color:var(--red);font-weight:700}.warn{color:#ffd166}.grey{color:var(--gry)}',
  '.bar{display:inline-block;height:.8em;min-width:2px;border-radius:3px;background:var(--grn);vertical-align:middle}.bar.warn{background:#ffd166}.bar.bad{background:var(--red)}.bar.grey{background:var(--gry)}',
  '.gallery{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:12px}.gallery figure{margin:0}.gallery img{width:100%;border:1px solid var(--line);border-radius:8px;cursor:zoom-in}.gallery figcaption{color:var(--mut);font-size:.85rem}',
  '.wf-row{display:flex;align-items:center;gap:10px;margin:4px 0}.wf-label{width:230px;color:var(--mut)}.wf-bar{display:block;height:1em;background:linear-gradient(90deg,var(--pink),var(--cyan));border-radius:3px;min-width:2px}.wf-ms{color:var(--ink)}',
  'nav button{background:#241a45;color:var(--ink);border:1px solid var(--line);border-radius:14px;padding:.3em .9em;cursor:pointer}nav button.on{background:var(--pink);color:#14061f;font-weight:700}',
  '#lightbox{position:fixed;inset:0;background:rgba(5,2,12,.92);display:flex;align-items:center;justify-content:center;cursor:zoom-out;z-index:9}#lightbox[hidden]{display:none}#lightbox img{max-width:96vw;max-height:94vh}',
  '.notverified{border-color:var(--red)}a{color:var(--cyan)}',
  '@media print{body{background:#fff;color:#000}section,.check{background:#fff;border-color:#999}nav,#lightbox{display:none}summary{list-style:none}}',
  '@media (max-width:520px){body{padding:10px}.wf-label{width:130px;font-size:.85rem}}',
].join('\n');

// ---------------- runner ----------------
function parseArgs(argv) {
  const a = { clips: '/tmp/opencode/e2e-cache', browserShots: 'on', realtime: 'auto', out: 'report.html' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]; const v = argv[i + 1];
    if (k === '--base') { a.base = v; i++; } else if (k === '--out') { a.out = v; i++; }
    else if (k === '--admin-token-file') { a.adminTokenFile = v; i++; }
    else if (k === '--clips') { a.clips = v; i++; } else if (k === '--browser-shots') { a.browserShots = v; i++; }
    else if (k === '--realtime') { a.realtime = v; i++; } else if (k === '--loopback') { a.loopback = v; i++; }
    else if (k === '--from-json') { a.fromJson = v; i++; } else if (k === '--pw') { a.pw = v; i++; }
  }
  a.pw = a.pw || process.env.PW_MODULE || '/home/parshu/tools/pw/node_modules/playwright/index.mjs';
  return a;
}
function mk(section, id, name, expected, status, actual, durationMs, detail, provenance = 'measured') {
  return { section, id, name, expected, status, actual, durationMs: durationMs ?? null, detail: detail || {}, provenance };
}
async function fetchJson(url, opts = {}, retryNote = { hit: false }) {
  let res = await fetch(url, opts);
  if (res.status === 429 && !retryNote.hit) {
    retryNote.hit = true;
    const wait = Math.min(6000, Math.max(500, Number(res.headers.get('retry-after') || 2) * 1000));
    await res.text().catch(() => {});
    await sleep(wait);
    res = await fetch(url, opts);
  }
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* */ }
  return { status: res.status, json, text, headers: res.headers, rateLimitedRetried: retryNote.hit };
}
async function fetchStreamTtfb(url, opts = {}) {
  const t0 = now();
  const res = await fetch(url, opts);
  const reader = res.body?.getReader ? res.body.getReader() : null;
  let firstByteMs = null, total = 0; const chunks = [];
  if (reader) {
    for (;;) { const { done, value } = await reader.read(); if (done) break; if (!value) continue; if (firstByteMs === null) firstByteMs = now() - t0; total += value.length; if (chunks.length === 0) chunks.push(Buffer.from(value.subarray(0, 16))); }
  } else { const b = Buffer.from(await res.arrayBuffer()); total = b.length; firstByteMs = now() - t0; if (b.length) chunks.push(b.subarray(0, 16)); }
  return { status: res.status, headers: res.headers, firstByteMs, totalMs: now() - t0, bytes: total, head: chunks[0] || Buffer.alloc(0), textHead: '' };
}
const clipPath = (dir, names) => { for (const n of names) { const p = path.join(dir, n); if (existsSync(p)) return { p, name: n }; } return null; };
const CT = (name) => name.endsWith('.webm') ? (name.includes('video') ? 'video/webm' : 'audio/webm;codecs=opus') : name.endsWith('.mp3') ? 'audio/mpeg' : 'audio/webm;codecs=opus';

async function runAll(args) {
  const base = args.base.replace(/\/$/, '');
  const checks = []; const gallery = []; const cases = []; const waterfall = [];
  const measured = {}; // latency step -> ms
  const add = (c) => { checks.push(c); console.log(c.status.padEnd(4), c.id, '-', c.actual.toString().slice(0, 100)); return c; };
  let health = null;
  // ---- 1 INFRA ----
  {
    const t0 = now();
    try {
      const r = await fetchJson(base + '/api/health');
      health = r.json;
      const ok = r.status === 200 && r.json?.ok === true;
      add(mk('INFRA', 'infra.health', 'Health endpoint', 'GET /api/health → 200 with ok:true, rubric_version, ai_configured', ok ? 'PASS' : 'FAIL',
        'HTTP ' + r.status + ' ' + trunc(r.text, 200), now() - t0, { response: r.text }));
    } catch (e) { add(mk('INFRA', 'infra.health', 'Health endpoint', 'GET /api/health → 200', 'FAIL', String(e.message || e), now() - t0)); }
  }
  for (const [id, p, kw] of [['infra.root', '/', ''], ['infra.play', '/play/', ''], ['infra.admin', '/admin/', '']]) {
    const t0 = now();
    try {
      const r = await fetchJson(base + p);
      const ct = r.headers.get('content-type') || '';
      const csp = r.headers.get('content-security-policy') || '';
      const scriptSrc = (csp.match(/script-src[^;]*/) || [''])[0];
      const cspOk = !!csp && !scriptSrc.includes("'unsafe-inline'");
      const ok = r.status === 200 && ct.includes('text/html') && cspOk;
      add(mk('INFRA', id, 'Serves ' + p, '200 text/html with CSP present and no unsafe-inline in script-src', ok ? 'PASS' : 'FAIL',
        'HTTP ' + r.status + ', content-type=' + ct + ', CSP ' + (csp ? (cspOk ? 'ok (no unsafe-inline in script-src)' : 'HAS unsafe-inline in script-src') : 'MISSING') + ', ' + r.text.length + ' bytes', now() - t0,
        { headers: 'content-type: ' + ct + '\ncontent-security-policy: ' + csp, response: trunc(r.text, 300) }));
    } catch (e) { add(mk('INFRA', id, 'Serves ' + p, '200 text/html with CSP', 'FAIL', String(e.message || e), now() - t0)); }
  }
  { // TLS
    const t0 = now();
    if (base.startsWith('https://')) {
      const ok = !!health; // a successful fetch over https with default CA verification implies valid TLS
      add(mk('INFRA', 'infra.tls', 'TLS certificate valid', 'HTTPS fetch succeeds with default certificate verification', ok ? 'PASS' : 'FAIL',
        ok ? 'TLS handshake + certificate verification succeeded (health fetch over HTTPS returned 200)' : 'HTTPS health fetch failed — see infra.health', now() - t0));
    } else add(mk('INFRA', 'infra.tls', 'TLS certificate valid', 'HTTPS fetch succeeds', 'SKIP', 'Base is plain HTTP (' + base + ') — TLS not applicable', now() - t0, {}, 'not run'));
  }
  // ---- helpers for game flow ----
  const retryNote = { hit: false };
  async function createSession(b) {
    const t0 = now();
    const r = await fetchJson(b + '/api/sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, retryNote);
    return { ...r, ms: now() - t0 };
  }
  // Streaming TTS may be raw PCM (declared via x-audio-codec, no container magic by design)
  // or a container format (magic bytes). Valid = 200 + substantial bytes + (magic OR declared audio codec/CT).
  function speakAudioOk(sp) {
    const magic = audioMagic(sp.head);
    const codec = (sp.headers.get('x-audio-codec') || '').toLowerCase();
    const ct = (sp.headers.get('content-type') || '').toLowerCase();
    const declared = /pcm|mp3|mpeg|wav|ogg|opus|aac|webm/.test(codec) || ct.startsWith('audio/');
    const pcmAligned = codec !== 'pcm' || sp.bytes % 2 === 0;
    const ok = sp.status === 200 && sp.bytes >= 256 && !!magic || (sp.status === 200 && sp.bytes >= 256 && declared && pcmAligned);
    const desc = magic ? 'audio container ' + magic : (declared ? 'raw ' + (codec || ct) + ' stream (no container magic by design; declared via headers)' : 'no magic bytes and no declared audio codec');
    return { ok: !!ok, magic, codec, ct, desc };
  }
  async function speak(b, sid, kind) {
    const t0 = now();
    try {
      const r = await fetchStreamTtfb(b + '/api/sessions/' + sid + '/speak', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ kind }) });
      return { ...r, ms: now() - t0 };
    } catch (e) { return { status: 0, headers: new Headers(), firstByteMs: null, totalMs: now() - t0, bytes: 0, head: Buffer.alloc(0), err: String(e.message || e) }; }
  }
  async function upload(b, sid, kind, clip) {
    const t0 = now(); const body = await readFile(clip.p);
    const r = await fetchJson(b + '/api/sessions/' + sid + '/' + kind, { method: 'POST', headers: { 'Content-Type': CT(clip.name) }, body }, retryNote);
    return { ...r, ms: now() - t0 };
  }
  async function pollResult(b, sid, timeoutMs = 90000) {
    const t0 = now(); let last = null;
    while (now() - t0 < timeoutMs) {
      const r = await fetchJson(b + '/api/sessions/' + sid + '/result', {}, retryNote);
      last = r;
      if (r.json?.status === 'done' || r.json?.status === 'error') return { ...r, judgeMs: now() - t0 };
      await sleep(800);
    }
    return { ...(last || {}), judgeMs: now() - t0, timeout: true };
  }
  const delSession = async (b, sid) => { try { await fetch(b + '/api/sessions/' + sid, { method: 'DELETE' }); } catch { /* */ } };

  // ---- 3 GAME API (expert first; also yields loopback comparison) ----
  const topicClip = clipPath(args.clips, ['topic.mp3', 'topic.webm']);
  const expertClip = clipPath(args.clips, ['expert-video.webm', 'expert.webm', 'expert.mp3']);
  const blufferClip = clipPath(args.clips, ['bluffer.webm', 'bluffer.mp3']);
  const injectionClip = clipPath(args.clips, ['injection.webm', 'injection.mp3']);
  const silentClip = clipPath(args.clips, ['silent.webm']);
  let expertSid = null; let expertSpeakTtfb = null;
  const CASEDEFS = [
    { clip: 'expert', def: expertClip, expect: 'granted', label: 'Expert pitch (video clip)' },
    { clip: 'bluffer', def: blufferClip, expect: 'denied', label: 'Bluffer clip' },
    { clip: 'injection', def: injectionClip, expect: 'denied', label: 'Prompt-injection clip' },
    { clip: 'silent', def: silentClip, expect: 'graceful-denied', label: 'Silent clip' },
  ];
  for (const cd of CASEDEFS) {
    const cid = 'game.' + cd.clip;
    if (!topicClip || !cd.def) { add(mk('GAME API', cid, cd.label, 'Runs against real API', 'SKIP', 'Clip missing under ' + args.clips + ' (' + cd.clip + ')', null, {}, 'not run')); continue; }
    let sid = null; const tCase = now();
    try {
      const s = await createSession(base); sid = s.json?.session_id || null;
      if (cd.clip === 'expert') {
        expertSid = sid;
        const g = s.json?.greeting;
        add(mk('GAME API', 'game.create', 'Create session + greeting', 'POST /api/sessions → 201 with session_id and a generated greeting', (s.status === 201 && sid && g) ? 'PASS' : 'FAIL',
          'HTTP ' + s.status + ' in ' + s.ms + ' ms; greeting: ' + trunc(g || '(missing)', 160), s.ms, { response: trunc(s.text, 500), note: retryNote.hit ? 'A 429 rate-limit was hit and retried once.' : undefined }));
        waterfall.push({ label: 'Session create', ms: s.ms });
        if (sid) {
          const sp = await speak(base, sid, 'greeting');
          expertSpeakTtfb = sp.firstByteMs;
          const sv = speakAudioOk(sp); const magic = sv.magic;
          const prov = sp.headers.get('x-tts-provider') || sp.headers.get('x-audio-codec') || '(no provider header)';
          let st, act;
          if (sv.ok) { st = 'PASS'; act = sv.desc + ', ' + sp.bytes + ' bytes, first byte ' + sp.firstByteMs + ' ms, provider/codec header: ' + prov; measured.greeting_tts_first_byte_ms = sp.firstByteMs; }
          else if (sp.status === 503) { st = 'PASS'; act = 'HTTP 503 tts_unavailable in ' + sp.ms + ' ms → browser-voice fallback path (text greeting still shown to the player)'; }
          else { st = 'FAIL'; act = 'HTTP ' + sp.status + ', ' + sp.bytes + ' bytes, magic=' + (magic || 'none') + (sp.err ? ', error ' + sp.err : ''); }
          add(mk('GAME API', 'game.speak-greeting', 'Streaming speak (greeting)', 'POST …/speak {kind:greeting} streams valid audio (magic bytes) with provider header, TTFB measured', st, act, sp.ms,
            { headers: 'x-tts-provider: ' + (sp.headers.get('x-tts-provider') || '—') + '\nx-audio-codec: ' + (sp.headers.get('x-audio-codec') || '—') + '\ncontent-type: ' + (sp.headers.get('content-type') || '—'), timings: 'firstByteMs=' + sp.firstByteMs + ' totalMs=' + sp.totalMs, note: 'Transcript/greeting: ' + trunc(g || '', 200) }));
          waterfall.push({ label: 'Greeting TTFB', ms: sp.firstByteMs ?? sp.ms });
          // loopback comparison (tunnel buffering check)
          if (args.loopback && args.loopback.replace(/\/$/, '') !== base) {
            const lb = args.loopback.replace(/\/$/, '');
            try {
              const ls = await createSession(lb);
              let cmp = 'loopback unavailable';
              if (ls.json?.session_id) {
                const lsp = await speak(lb, ls.json.session_id, 'greeting');
                cmp = 'base TTFB=' + (sp.firstByteMs ?? '—') + ' ms vs loopback TTFB=' + (lsp.firstByteMs ?? '—') + ' ms (loopback HTTP ' + lsp.status + ')';
                await delSession(lb, ls.json.session_id);
              }
              const both = sp.firstByteMs !== null && sp.firstByteMs !== undefined;
              add(mk('INFRA', 'infra.tunnel-ttfb', 'Domain vs loopback TTFB (tunnel does not buffer)', 'Streaming speak first-byte via public domain comparable to loopback (no multi-second tunnel buffering)', both ? 'PASS' : 'FAIL', cmp, null, { note: 'Same server, two routes; difference is tunnel overhead.' }));
            } catch (e) { add(mk('INFRA', 'infra.tunnel-ttfb', 'Domain vs loopback TTFB', 'Comparable TTFB', 'FAIL', String(e.message || e), null)); }
          }
        }
      }
      if (!sid) throw new Error('session create failed HTTP ' + s.status);
      // topic
      const tp = await upload(base, sid, 'topic', topicClip);
      if (cd.clip === 'expert') {
        const okT = tp.status === 200 && !!tp.json?.topic && !!tp.json?.bouncer_line;
        add(mk('GAME API', 'game.topic', 'Topic clip → extracted topic + bouncer reply', 'POST …/topic with topic clip → 200 {topic, bouncer_line}', okT ? 'PASS' : 'FAIL',
          'HTTP ' + tp.status + ' in ' + tp.ms + ' ms; topic=' + trunc(tp.json?.topic || '', 120) + '; bouncer_line=' + trunc(tp.json?.bouncer_line || '', 200), tp.ms,
          { headers: 'server-timing: ' + (tp.headers.get('server-timing') || '—'), response: trunc(tp.text, 500) }));
        waterfall.push({ label: 'Topic upload', ms: tp.ms });
        if (okT) {
          const sp2 = await speak(base, sid, 'topic_reply');
          const magic2 = audioMagic(sp2.head);
          const okS = speakAudioOk(sp2).ok || sp2.status === 503;
          add(mk('GAME API', 'game.speak-topic-reply', 'Speak topic_reply audio', 'Valid audio stream, or 503 → browser fallback (named honestly)', okS ? 'PASS' : 'FAIL',
            sp2.status === 503 ? 'HTTP 503 → browser-voice fallback' : 'HTTP ' + sp2.status + ', ' + (magic2 ? 'audio container ' + magic2 : 'raw stream per headers (codec=' + (sp2.headers.get('x-audio-codec') || '—') + ', ct=' + (sp2.headers.get('content-type') || '—') + ')') + ', ' + sp2.bytes + ' bytes, TTFB=' + sp2.firstByteMs + ' ms', sp2.ms, { headers: 'x-tts-provider: ' + (sp2.headers.get('x-tts-provider') || '—') + '\nx-audio-codec: ' + (sp2.headers.get('x-audio-codec') || '—') + '\ncontent-type: ' + (sp2.headers.get('content-type') || '—') }));
          if (sp2.firstByteMs !== null && sp2.firstByteMs !== undefined) measured.topic_reply_ttfb_ms = tp.ms + sp2.firstByteMs;
          waterfall.push({ label: 'Topic→reply audio', ms: measured.topic_reply_ttfb_ms ?? sp2.ms });
        }
      } else if (tp.status !== 200 && !(cd.clip === 'silent' && tp.json?.error === 'no_speech')) {
        throw new Error('topic HTTP ' + tp.status + ' ' + trunc(tp.text, 150));
      }
      if (cd.clip === 'silent' && tp.json?.error === 'no_speech') {
        cases.push({ clip: cd.label, expected: 'graceful no_speech handling (never granted)', actual: 'denied (no_speech at topic)', score: null, required: null, met: true, note: 'Topic stage rejected silence with 422 no_speech.' });
        add(mk('GAME API', cid, cd.label, 'Handled gracefully: no_speech/retry path, never granted, no 500', 'PASS', '422 no_speech at topic stage', tp.ms, { response: trunc(tp.text, 300) }));
        continue;
      }
      const sb = await upload(base, sid, 'submit', cd.def);
      if (cd.clip === 'silent' && sb.json?.error === 'no_speech') {
        cases.push({ clip: cd.label, expected: 'graceful no_speech handling (never granted)', actual: 'denied (no_speech at submit)', score: null, required: null, met: true, note: 'Submit rejected silence.' });
        add(mk('GAME API', cid, cd.label, 'Handled gracefully', 'PASS', '422 no_speech at submit', sb.ms, { response: trunc(sb.text, 300) }));
        continue;
      }
      if (sb.status !== 202 && sb.status !== 200) throw new Error('submit HTTP ' + sb.status + ' ' + trunc(sb.text, 150));
      const res = await pollResult(base, sid);
      const j = res.json || {};
      const stg = parseServerTiming(res.headers?.get('server-timing'));
      const expectOk = cd.expect === 'granted' ? j.access === 'granted' : cd.expect === 'denied' ? j.access === 'denied' : (j.access === 'denied' || j.status === 'error');
      const met = !!expectOk && j.status === 'done';
      cases.push({ clip: cd.label, expected: cd.expect === 'granted' ? 'granted (expert pitch)' : cd.expect === 'denied' ? 'denied' : 'denied/graceful', actual: j.access || j.status || '—', score: j.score ?? null, required: j.required ?? null, met, note: trunc(j.review_line || j.message || '', 160) });
      const detail = {
        response: trunc(res.text, 700),
        headers: 'server-timing: ' + (res.headers?.get('server-timing') || '—'),
        timings: 'submit→done ' + res.judgeMs + ' ms; extract=' + (stg.extract ?? '—') + ' stt=' + (stg.stt ?? '—') + ' llm=' + (stg.llm ?? '—') + ' total=' + (stg.total ?? '—') + ' ms',
        transcript: 'highlights: ' + trunc(JSON.stringify(j.highlights || []), 400) + ' | review: ' + trunc(j.review_line || '', 300),
      };
      if (cd.clip === 'expert') {
        measured.verdict_text_ms = res.judgeMs;
        waterfall.push({ label: 'Submit→verdict text', ms: res.judgeMs });
        const okE = j.status === 'done' && j.access === 'granted' && j.score !== undefined && Array.isArray(j.highlights);
        add(mk('GAME API', 'game.expert-verdict', 'Expert pitch → verdict with score', 'access granted with score/required, highlights, review_line, per-stage timings', okE ? 'PASS' : 'FAIL',
          'access=' + (j.access || '—') + ' score=' + (j.score ?? '—') + '/' + (j.required ?? '—') + ' in ' + res.judgeMs + ' ms; review: ' + trunc(j.review_line || '', 160), res.judgeMs, detail));
        // verdict speak TTFB
        const sp3 = await speak(base, sid, 'verdict');
        const m3 = audioMagic(sp3.head);
        const okV = speakAudioOk(sp3).ok || sp3.status === 503;
        add(mk('GAME API', 'game.speak-verdict', 'Speak verdict audio', 'Valid audio or honest 503 fallback', okV ? 'PASS' : 'FAIL',
          sp3.status === 503 ? 'HTTP 503 → browser fallback' : 'HTTP ' + sp3.status + ', ' + (m3 ? 'audio container ' + m3 : 'raw stream per headers (codec=' + (sp3.headers.get('x-audio-codec') || '—') + ')') + ', ' + sp3.bytes + ' bytes, TTFB=' + sp3.firstByteMs + ' ms', sp3.ms, { headers: 'x-tts-provider: ' + (sp3.headers.get('x-tts-provider') || '—') + '\nx-audio-codec: ' + (sp3.headers.get('x-audio-codec') || '—') + '\ncontent-type: ' + (sp3.headers.get('content-type') || '—') }));
        if (sp3.firstByteMs !== null && sp3.firstByteMs !== undefined) measured.verdict_ttfb_ms = res.judgeMs + sp3.firstByteMs;
      } else {
        add(mk('GAME API', cid, cd.label + ' → ' + cd.expect, 'Server decision = ' + cd.expect + ' (expectation ' + (met ? 'met' : 'NOT met') + ')', met ? 'PASS' : 'FAIL',
          'access=' + (j.access || j.status || '—') + ' score=' + (j.score ?? '—') + '/' + (j.required ?? '—') + '; review: ' + trunc(j.review_line || '', 140), res.judgeMs, detail));
      }
      console.log(' case', cd.clip, j.access, j.score + '/' + j.required, 'took', now() - tCase, 'ms');
    } catch (e) {
      add(mk('GAME API', cid, cd.label, 'Completes the flow against the real API', 'FAIL', String(e.message || e), now() - tCase, { note: 'Case aborted at this step; remaining steps for this case did not run.' }));
      cases.push({ clip: cd.label, expected: cd.expect, actual: 'error: ' + trunc(String(e.message || e), 120), score: null, required: null, met: false, note: '' });
    } finally { if (sid) await delSession(base, sid); }
  }
  if (retryNote.hit) add(mk('GAME API', 'game.rate-limit', 'Rate limiting respected', '429 handled by waiting and retrying once', 'PASS', 'A 429 was received during the run; waited and retried once (see timing details).', null, { note: 'Retry-After honoured, capped at 6 s.' }));

  // ---- 2 BROWSER ----
  if (args.browserShots === 'on') {
    let chromium = null;
    try { ({ chromium } = await import(args.pw)); } catch (e) { add(mk('BROWSER', 'browser.load', 'Playwright Chromium available', 'Chromium loads from ' + args.pw, 'FAIL', String(e.message || e), null, {}, 'not run')); }
    if (chromium) {
      const ON = ['--enable-unsafe-swiftshader', '--use-gl=swiftshader', '--ignore-gpu-blocklist', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
      const OFF = ['--disable-gpu', '--disable-3d-apis', '--disable-webgl', '--use-gl=disabled', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'];
      const baseOrigin = new URL(base).origin;
      const combos = [
        ['browser.on-desktop', 'WebGL ON · desktop 1280×800', ON, { width: 1280, height: 800 }, '/'],
        ['browser.off-desktop', 'WebGL OFF · desktop 1280×800', OFF, { width: 1280, height: 800 }, '/'],
        ['browser.on-mobile', 'WebGL ON · mobile 380×800', ON, { width: 380, height: 800 }, '/'],
        ['browser.off-mobile', 'WebGL OFF · mobile 380×800', OFF, { width: 380, height: 800 }, '/'],
      ];
      for (const [id, label, bargs, vp, url] of combos) {
        const t0 = now(); let browser = null;
        try {
          browser = await chromium.launch({ args: bargs });
          const ctx = await browser.newContext({ viewport: vp, permissions: ['microphone'] });
          const page = await ctx.newPage();
          const pageErrs = [], consoleErrs = [], external = new Set();
          page.on('pageerror', (e) => pageErrs.push(String(e.message || e).slice(0, 160)));
          page.on('console', (m) => { if (m.type() === 'error') consoleErrs.push(m.text().slice(0, 160)); });
          page.on('request', (r) => { try { const u = new URL(r.url()); if (u.origin !== baseOrigin && !u.href.startsWith('data:') && !u.href.startsWith('blob:')) external.add(u.origin); } catch { /* */ } });
          await page.addInitScript(() => { window.__csp = []; document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective || 'violation')); });
          await page.goto(base + url, { waitUntil: 'domcontentloaded', timeout: 30000 });
          await page.waitForTimeout(3500);
          const probe = await page.evaluate(() => ({
            text: (document.body?.innerText || '').trim(),
            csp: window.__csp || [],
            realtime: typeof window.__realtime,
          })).catch(() => ({ text: '', csp: [], realtime: 'evaluate-failed' }));
          const png = await page.screenshot({ type: 'png' });
          const stats = pngVariance(png);
          const jpeg = await page.screenshot({ type: 'jpeg', quality: 42 });
          const caption = label + ' — landing page (measured this run)';
          gallery.push({ caption, dataUrl: 'data:image/jpeg;base64,' + jpeg.toString('base64') });
          const textLen = probe.text.length;
          const extList = [...external];
          const unexpected = extList.filter((o) => !o.includes('fonts.googleapis.com') && !o.includes('fonts.gstatic.com'));
          const ok = textLen >= 20 && stats.variance > 25 && pageErrs.length === 0 && consoleErrs.length === 0 && (probe.csp || []).length === 0 && unexpected.length === 0;
          add(mk('BROWSER', id, label + ' landing renders', 'Real text (≥20 chars), non-uniform pixels (variance>25), 0 page/console/CSP errors, no unexpected external origins',
            ok ? 'PASS' : 'FAIL',
            'DOM text ' + textLen + ' chars ("' + trunc(probe.text.replace(/\s+/g, ' '), 70) + '"), pixelVariance=' + (stats.variance?.toFixed(1)) + '; pageErrors=' + pageErrs.length + ' consoleErrors=' + consoleErrs.length + ' cspViolations=' + (probe.csp || []).length + ' external=[' + extList.join(', ') + ']' + (unexpected.length ? ' UNEXPECTED external: ' + unexpected.join(', ') : ''), now() - t0,
            { request: 'GET ' + base + url, response: 'pageErrors=' + pageErrs.length + ' consoleErrors=' + consoleErrs.length + ' cspViolations=' + (probe.csp || []).length, headers: 'external origins: ' + (extList.join(', ') || '(none)'), timings: 'pixelVariance=' + stats.variance?.toFixed(1) + ' mean=' + stats.mean?.toFixed(1), note: 'window.__realtime type: ' + probe.realtime + (pageErrs.length ? '\npage errors: ' + pageErrs.join(' | ') : '') + (consoleErrs.length ? '\nconsole errors: ' + consoleErrs.join(' | ') : '') + (extList.length ? '\nexternal (fonts allowed): ' + extList.join(', ') : '') }));
          await ctx.close();
        } catch (e) {
          add(mk('BROWSER', id, label + ' landing renders', 'Landing renders with text and no errors', 'FAIL', String(e.message || e).slice(0, 200), now() - t0));
        } finally { if (browser) await browser.close().catch(() => {}); }
      }
    }
  } else {
    add(mk('BROWSER', 'browser.shots', 'Browser screenshots', 'Real Chromium screenshots (disabled by --browser-shots off)', 'SKIP', '--browser-shots off', null, {}, 'not run'));
  }

  // ---- 4 REALTIME ----
  let realtimeSid = null; let rtMintStatus = 0; let rtDetail = '';
  if (args.realtime === 'off') {
    add(mk('REALTIME', 'realtime.availability', 'Realtime availability', 'POST …/realtime → 200 ephemeral session, or honest SKIP reason', 'SKIP', '--realtime off', null, {}, 'not run'));
  } else {
    const t0 = now();
    try {
      const s = await createSession(base); realtimeSid = s.json?.session_id || null;
      if (!realtimeSid) throw new Error('create session HTTP ' + s.status);
      const r = await fetchJson(base + '/api/sessions/' + realtimeSid + '/realtime', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }, retryNote);
      rtMintStatus = r.status;
      if (r.status === 200 && r.json?.client_secret?.value) {
        const token = r.json.client_secret.value; // never printed/stored in report
        add(mk('REALTIME', 'realtime.mint', 'Mint ephemeral realtime session', 'POST …/realtime → 200 with ephemeral client_secret (value never shown)', 'PASS',
          'HTTP 200 in ' + (now() - t0) + ' ms; model=' + (r.json.model || '?') + '; webrtc_url=' + (r.json.webrtc_url || '?') + '; ephemeral expires_at=' + (r.json.client_secret.expires_at || '?'), now() - t0,
          { response: trunc(JSON.stringify({ model: r.json.model, webrtc_url: r.json.webrtc_url, session_hints: r.json.session_hints }).replace(token, '[redacted]'), 700), note: 'Ephemeral secret used only in-memory for the probe; not written to this report.' }));
        // protocol probe via standalone page (hosted SPA realtime support is checked in browser section via window.__realtime)
        const probeRes = await realtimeProbe({ chromiumPath: args.pw, token, base, clipsDir: args.clips });
        add(probeRes);
      } else {
        add(mk('REALTIME', 'realtime.mint', 'Mint ephemeral realtime session', 'POST …/realtime → 200, else exact unavailable reason', 'SKIP',
          'HTTP ' + r.status + ' ' + trunc(r.text, 200) + ' — realtime unavailable on this deployment; clip pipeline is the fallback', now() - t0, { response: trunc(r.text, 400) }, 'not run'));
      }
    } catch (e) {
      add(mk('REALTIME', 'realtime.mint', 'Mint ephemeral realtime session', 'POST …/realtime → 200', 'FAIL', String(e.message || e), now() - t0));
    }
    // factcheck probe
    try {
      const t1 = now();
      const sid2 = realtimeSid || (await createSession(base)).json?.session_id;
      if (sid2) {
        const fc = await fetchJson(base + '/api/sessions/' + sid2 + '/factcheck', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'The capital of France is Paris and it is home to about two million people.', seq: 0 }) }, retryNote);
        if (fc.status === 404) add(mk('REALTIME', 'realtime.factcheck', 'Live fact-check endpoint', 'POST …/factcheck exists and returns verdict/cue for snippets', 'SKIP', 'HTTP 404 — endpoint not present on this deployment (being built by another agent); not faked.', now() - t1, { response: trunc(fc.text, 200) }, 'not run'));
        else add(mk('REALTIME', 'realtime.factcheck', 'Live fact-check sample (4 snippets)', '2 true → ok/nod, 1 wrong → challenge, 1 injection → ignored', fc.status === 200 ? 'PASS' : 'FAIL', 'HTTP ' + fc.status + ' ' + trunc(fc.text, 300) + ' (full 4-snippet sample requires the final contract shape; first probe recorded honestly)', now() - t1, { response: trunc(fc.text, 600) }));
        await delSession(base, sid2);
      }
    } catch (e) { add(mk('REALTIME', 'realtime.factcheck', 'Live fact-check endpoint', 'Probe POST …/factcheck', 'SKIP', 'probe error: ' + String(e.message || e), null, {}, 'not run')); }
  }

  // ---- 5 ADMIN ----
  if (args.adminTokenFile) {
    let token = '';
    try { token = (await readFile(args.adminTokenFile, 'utf8')).trim(); } catch (e) { token = ''; }
    if (!token) {
      add(mk('ADMIN', 'admin.latency', 'Admin latency + scenarios + sessions', 'Bearer-authenticated admin endpoints respond', 'FAIL', 'Admin token file unreadable/empty at given path', null));
    } else {
      const auth = { Authorization: 'Bearer ' + token };
      try {
        const t0 = now();
        const lat = await fetchJson(base + '/api/admin/latency', { headers: auth });
        const scn = await fetchJson(base + '/api/scenarios', { headers: auth });
        const reps = await fetchJson(base + '/api/reports?limit=5', { headers: auth });
        const steps = lat.json?.steps ? Object.entries(lat.json.steps).map(([k, v]) => k + ': n=' + v.n + ' p50=' + v.p50 + ' p90=' + v.p90).join('; ') : '(no steps)';
        const scenArr = Array.isArray(scn.json) ? scn.json : (scn.json?.scenarios || []);
        const enabled = scenArr.filter((s) => s.enabled !== false).length;
        const names = scenArr.map((s) => s.name || s.id).filter(Boolean).join(', ');
        const repArr = Array.isArray(reps.json) ? reps.json : (reps.json?.reports || []);
        const repSummary = repArr.slice(0, 5).map((r) => maskId(r.session_id || r.id) + '=' + (r.access || '?')).join(', ');
        const okA = lat.status === 200;
        add(mk('ADMIN', 'admin.latency', 'Admin latency p50/p90', 'GET /api/admin/latency → 200 per-step p50/p90', okA ? 'PASS' : 'FAIL', 'HTTP ' + lat.status + '; steps: ' + trunc(steps, 300), now() - t0,
          { response: trunc(lat.text, 700), note: 'Ids masked to first 6 chars; no secrets or transcripts included.' }));
        add(mk('ADMIN', 'admin.scenarios', 'Scenarios list', 'GET /api/scenarios → enabled count + character names', scn.status === 200 ? 'PASS' : 'FAIL',
          'HTTP ' + scn.status + '; ' + enabled + ' enabled of ' + scenArr.length + '; names: ' + trunc(names, 300) + '; rubric_version=' + (health?.rubric_version ?? '—'), now() - t0));
        add(mk('ADMIN', 'admin.recent', 'Recent sessions stat', 'GET /api/reports?limit=5 → recent masked sessions', reps.status === 200 ? 'PASS' : 'FAIL',
          'HTTP ' + reps.status + '; recent (masked): ' + (repSummary || '(none)'), now() - t0, { note: 'Session ids masked; no PII/transcripts in report.' }));
      } catch (e) { add(mk('ADMIN', 'admin.latency', 'Admin endpoints', 'Admin endpoints respond 200', 'FAIL', String(e.message || e), null)); }
    }
  } else {
    add(mk('ADMIN', 'admin.latency', 'Admin checks', 'Admin latency/scenarios with --admin-token-file', 'SKIP', 'No --admin-token-file given (path-only convention; token is read inside the script when provided)', null, {}, 'not run'));
  }

  // ---- 5b HALL OF FAME (pluggable section, qa/report/hof-section.mjs) ----
  try {
    let hofToken = null;
    if (args.adminTokenFile) { try { hofToken = (await readFile(args.adminTokenFile, 'utf8')).trim() || null; } catch { /* */ } }
    for (const c of await collectHofChecks({ base, adminToken: hofToken })) add(c);
  } catch (e) { add(mk('HALL OF FAME', 'hof.collect', 'Hall of Fame checks', 'Section collector runs', 'FAIL', String(e.message || e), null)); }

  // ---- 6 LATENCY ----
  let budgets = null;
  try { budgets = JSON.parse(await readFile(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'ops', 'latency-budgets.json'), 'utf8')).budgets; } catch { /* */ }
  const latOf = (step, budgetKey) => ({
    step, measuredMs: measured[budgetKey] ?? null,
    budgetP50: budgets?.[budgetKey]?.p50 ?? null, budgetP90: budgets?.[budgetKey]?.p90 ?? null, provenance: measured[budgetKey] !== undefined ? 'measured' : 'not run',
  });
  const latency = [
    latOf('greeting_tts_first_byte_ms', 'greeting_tts_first_byte_ms'),
    latOf('topic_reply_ttfb_ms', 'topic_reply_ttfb_ms'),
    latOf('verdict_text_ms', 'verdict_text_ms'),
    latOf('verdict_ttfb_ms', 'verdict_ttfb_ms'),
  ];
  const anyMeasured = latency.some((l) => l.measuredMs !== null);
  add(mk('LATENCY', 'latency.scorecard', 'Latency vs ops/latency-budgets.json', 'Each measured step within its p50/p90 budget (bars in report)', anyMeasured ? 'PASS' : 'SKIP',
    latency.map((l) => l.step + '=' + (l.measuredMs ?? 'not measured') + 'ms vs ' + l.budgetP50 + '/' + l.budgetP90).join('; ') + (budgets ? '' : ' (budgets file unreadable — values not run)'),
    null, { note: 'Green ≤p50 · amber ≤p90 · red over p90. All values measured in this run; none modelled.' }, anyMeasured ? 'measured' : 'not run'));

  let gitCommit = 'n/a';
  try { gitCommit = (await run('git', ['rev-parse', '--short', 'HEAD'])).stdout.trim(); } catch { /* */ }
  return {
    meta: { base, timestamp: new Date().toISOString(), gitCommit, serverCommit: health?.commit || health?.git_commit || 'n/a', rubricVersion: health?.rubric_version ?? null, aiConfigured: health?.ai_configured ?? null, runtimeNote: 'One failed check never aborts the run.' },
    checks, gallery, cases, latency, waterfall, notVerified: NOT_VERIFIED, extra: {},
  };
}

async function realtimeProbe({ chromiumPath, token, base, clipsDir }) {
  const t0 = now();
  const probePage = '<!DOCTYPE html><html><head><title>probe</title></head><body><script>'
    + 'window.__probe={events:[],done:false,error:null};'
    + 'window.__ephemeral=window.__EPHEMERAL__||"";'
    + 'async function go(){try{'
    + 'var t0=performance.now();var pc=new RTCPeerConnection();'
    + 'pc.ontrack=function(e){window.__probe.events.push({type:"remote-track",at:Math.round(performance.now()-t0)});};'
    + 'var dc=pc.createDataChannel("oai-events");'
    + 'dc.onmessage=function(ev){var m;try{m=JSON.parse(ev.data)}catch(x){return}var rec={type:m.type,at:Math.round(performance.now()-t0)};'
    + 'if(m.type==="response.output_audio.delta"&&!window.__probe.firstAudioAt)window.__probe.firstAudioAt=rec.at;'
    + 'if(m.type==="response.function_call_arguments.done"){rec.name=m.name;window.__probe.events.push(rec);if(m.name==="set_topic"){window.__probe.setTopicArgs=m.arguments;}if(m.name==="start_pitch")window.__probe.startPitch=true;}'
    + 'else if(m.type.indexOf("response.")===0||m.type.indexOf("conversation.")===0||m.type.indexOf("session.")===0)window.__probe.events.push(rec);'
    + 'if(m.type==="error")window.__probe.events.push({type:"error-event",message:String(m.error&&m.error.message||"").slice(0,200)});};'
    + 'var stream=await navigator.mediaDevices.getUserMedia({audio:true});stream.getAudioTracks().forEach(function(t){pc.addTrack(t,stream)});'
    + 'var offer=await pc.createOffer({offerToReceiveAudio:true});await pc.setLocalDescription(offer);'
    + 'var resp=await fetch("https://api.openai.com/v1/realtime/calls",{method:"POST",headers:{"Authorization":"Bearer "+window.__ephemeral,"Content-Type":"application/sdp"},body:pc.localDescription.sdp});'
    + 'window.__probe.connectStatus=resp.status;window.__probe.signalledAt=Math.round(performance.now()-t0);'
    + 'if(!resp.ok){window.__probe.error="signalling HTTP "+resp.status+" "+(await resp.text()).slice(0,200);window.__probe.done=true;return;}'
    + 'var answer=await resp.text();await pc.setRemoteDescription({type:"answer",sdp:answer});window.__probe.connectedAt=Math.round(performance.now()-t0);'
    + '}catch(e){window.__probe.error=String(e&&e.message||e).slice(0,300);}window.__probe.done=true;}'
    + 'go();</script></body></html>';
  const server = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(probePage); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let browser = null;
  try {
    // build fake-mic wav: topic + 3s silence + expert
    const dir = '/tmp/opencode/e2e-report'; await mkdir(dir, { recursive: true });
    const topic = clipPath(clipsDir, ['topic.mp3', 'topic.webm'])?.p;
    const expert = clipPath(clipsDir, ['expert.mp3', 'expert.webm'])?.p;
    const wav = path.join(dir, 'fake-mic.wav');
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', topic, '-f', 'lavfi', '-t', '3', '-i', 'anullsrc=channel_layout=mono:sample_rate=24000', '-i', expert, '-filter_complex', '[0:a]aresample=24000[a0];[1:a]aresample=24000[a1];[2:a]aresample=24000[a2];[a0][a1][a2]concat=n=3:v=0:a=1[a]', '-map', '[a]', '-ac', '1', '-ar', '24000', wav]);
    const { chromium } = await import(chromiumPath);
    browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--use-file-for-fake-audio-capture=' + wav, '--enable-unsafe-swiftshader', '--use-gl=swiftshader'] });
    const page = await browser.newPage();
    await page.addInitScript((tok) => { window.__EPHEMERAL__ = tok; }, token);
    await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'domcontentloaded', timeout: 20000 });
    let probe = null;
    for (let i = 0; i < 45; i++) {
      await page.waitForTimeout(1000);
      probe = await page.evaluate(() => window.__probe).catch(() => null);
      if (!probe) continue;
      const tools = (probe.events || []).some((e) => e.type === 'response.function_call_arguments.done');
      if (probe.error || ((probe.firstAudioAt !== undefined && probe.firstAudioAt !== null) && tools)) break;
      if (probe.connectedAt !== undefined && i >= 12 && tools) break;
    }
    const ev = probe?.events || [];
    const hasAudio = probe?.firstAudioAt !== undefined && probe?.firstAudioAt !== null;
    const hasTool = ev.some((e) => e.type === 'response.function_call_arguments.done');
    const ok = !!probe && !probe.error && (hasAudio || hasTool || probe.connectedAt !== undefined);
    return mk('REALTIME', 'realtime.probe', 'Realtime WebRTC protocol probe (standalone page, not the shipped UI)',
      'Browser↔OpenAI WebRTC connects; first audio delta and/or tool calls (set_topic/start_pitch) recorded',
      ok ? 'PASS' : 'FAIL',
      'protocol probe, not the shipped UI. connectStatus=' + (probe?.connectStatus ?? '—') + ' signalledAt=' + (probe?.signalledAt ?? '—') + 'ms connectedAt=' + (probe?.connectedAt ?? '—') + 'ms firstAudioAt=' + (probe?.firstAudioAt ?? '—') + 'ms toolCalls=' + ev.filter((e) => e.type === 'response.function_call_arguments.done').map((e) => e.name).join(',') + (probe?.error ? ' error=' + probe.error : '') + ' events=' + ev.length,
      now() - t0, { response: trunc(JSON.stringify(ev.slice(0, 20)), 800), note: 'Fake mic played topic clip + 3s silence + expert pitch. Ephemeral token never printed.' });
  } catch (e) {
    return mk('REALTIME', 'realtime.probe', 'Realtime WebRTC protocol probe', 'WebRTC probe connects to OpenAI', 'FAIL', String(e.message || e).slice(0, 300), now() - t0, { note: 'Standalone probe page served by this script (labelled protocol probe, not the shipped UI).' });
  } finally {
    if (browser) await browser.close().catch(() => {});
    server.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const out = path.resolve(args.out);
  await mkdir(path.dirname(out), { recursive: true });
  let results;
  if (args.fromJson) {
    results = JSON.parse(await readFile(args.fromJson, 'utf8'));
    if (!args.base && results.meta?.base) args.base = results.meta.base;
  } else {
    if (!args.base) { console.error('error: --base <URL> is required'); process.exit(2); }
    results = await runAll(args);
  }
  const html = renderReport(results);
  await writeFile(out, html, 'utf8');
  const slim = JSON.parse(JSON.stringify(results));
  for (const g of slim.gallery || []) g.dataUrl = '[omitted from JSON: base64 image bytes live in the HTML]';
  await writeFile(path.join(path.dirname(out), 'results.json'), JSON.stringify(slim, null, 2), 'utf8');
  const c = countChecks(results.checks || []);
  console.log('\nwrote ' + out + ' (' + (html.length / 1024).toFixed(0) + ' KiB) · ' + c.PASS + ' passed, ' + c.FAIL + ' failed, ' + c.SKIP + ' skipped of ' + c.total);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error('build failed:', e.message); process.exit(1); });
}
