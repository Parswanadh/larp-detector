// qa/post-merge/probes.mjs — stage/poll-bucket/expensive-bucket probes.
// Env: BASE_URL (default http://127.0.0.1:8787), E2E_CACHE_DIR (default /tmp/opencode/e2e-cache)
// Uses distinct spoofed CF-Connecting-IPs (trusted only from loopback peers).
// Deletes every session it creates. Prints JSON-lines + a human summary.
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const base = (process.env.BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const cache = process.env.E2E_CACHE_DIR || '/tmp/opencode/e2e-cache';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hdr = (ip) => ({ 'CF-Connecting-IP': ip });

async function curlPoll(url, ip) {
  const { stdout } = await exec('curl', ['-s', '-H', `CF-Connecting-IP: ${ip}`, url]);
  return JSON.parse(stdout);
}

// 1. Stage capture: one real session, submit expert clip, poll /result with curl.
async function stageProbe() {
  const ip = '198.51.99.1';
  const sc = await (await fetch(`${base}/api/scenarios/random`, { headers: hdr(ip) })).json();
  const sess = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...hdr(ip) }, body: JSON.stringify({ scenario_id: sc.scenario_id }) })).json();
  const sid = sess.session_id;
  console.log(`STAGE session=${sid}`);
  try {
    const topicBody = await readFile(`${cache}/topic.webm`);
    let r = await fetch(`${base}/api/sessions/${sid}/topic`, { method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus', ...hdr(ip) }, body: topicBody });
    console.log(`STAGE topic_status=${r.status}`);
    const expertBody = await readFile(`${cache}/expert.webm`);
    r = await fetch(`${base}/api/sessions/${sid}/submit`, { method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus', ...hdr(ip) }, body: expertBody });
    console.log(`STAGE submit_status=${r.status}`);
    const t0 = Date.now(); let sawStage = false; const seq = [];
    for (;;) {
      const j = await curlPoll(`${base}/api/sessions/${sid}/result`, ip);
      const row = { status: j.status, stage: j.stage ?? null, queue_position: j.queue_position ?? null };
      if (j.stage) sawStage = true;
      seq.push(row);
      console.log(`STAGE poll t=${Date.now() - t0}ms ${JSON.stringify(row)}${j.access ? ` access=${j.access}` : ''}`);
      if (j.status === 'done' || j.status === 'error') break;
      if (Date.now() - t0 > 150000) { console.log('STAGE timeout'); break; }
      await sleep(400);
    }
    console.log(`STAGE_RESULT saw_stage=${sawStage} polls=${seq.length} unique_stages=${[...new Set(seq.map((s) => s.stage))].join(',')}`);
  } finally {
    await fetch(`${base}/api/sessions/${sid}`, { method: 'DELETE', headers: hdr(ip) }).catch(() => {});
    console.log('STAGE session deleted');
  }
}

// 2. Poll bucket: one IP polling /result at 5 req/s for 20 s must NOT get 429.
async function pollBucketProbe() {
  const ip = '198.51.99.2';
  const sess = await (await fetch(`${base}/api/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...hdr(ip) }, body: '{}' })).json();
  const sid = sess.session_id;
  const counts = {}; const t0 = Date.now(); let n = 0;
  try {
    for (let i = 0; i < 100; i++) {
      const r = await fetch(`${base}/api/sessions/${sid}/result`, { headers: hdr(ip) });
      counts[r.status] = (counts[r.status] || 0) + 1; n++;
      await r.text().catch(() => {});
      const wait = (i + 1) * 200 - (Date.now() - t0);
      if (wait > 0) await sleep(wait);
    }
    console.log(`POLL_BUCKET ip=${ip} requests=${n} elapsed_ms=${Date.now() - t0} statuses=${JSON.stringify(counts)} got429=${counts[429] || 0}`);
  } finally {
    await fetch(`${base}/api/sessions/${sid}`, { method: 'DELETE', headers: hdr(ip) }).catch(() => {});
  }
}

// 3. Expensive bucket: 30 rapid POSTs (topic) from one IP must hit 429.
async function abuseProbe() {
  const ip = '198.51.99.3';
  const counts = {}; let first429At = null;
  for (let i = 1; i <= 30; i++) {
    const r = await fetch(`${base}/api/sessions/AAAAAAAAAAAAAAAAAAAAAA/topic`, { method: 'POST', headers: { 'Content-Type': 'audio/webm', ...hdr(ip) }, body: 'x' });
    counts[r.status] = (counts[r.status] || 0) + 1;
    if (r.status === 429 && first429At === null) first429At = i;
    await r.text().catch(() => {});
  }
  console.log(`EXPENSIVE_BUCKET ip=${ip} requests=30 statuses=${JSON.stringify(counts)} first429_at=${first429At}`);
}

await stageProbe();
await pollBucketProbe();
await abuseProbe();
console.log('PROBES DONE');
