// Replay of the EXTERNAL frontend client's exact request sequence against a
// REAL larp-detector backend. Request shapes copied from the frontend repo
// (SriramDarla/localhost client/src/api/*.ts) at review time:
//  - createSession: POST {scenario_id} Content-Type: application/json
//  - uploadTopic/submitLarp: POST raw Blob, Content-Type: blob.type||'audio/webm'
//  - pollResult: GET result, 600ms -> x1.6 -> cap 3000ms, 90s deadline
//  - discardSession: DELETE (204 idempotent, also keepalive on pagehide)
// Usage: FE_REVIEW_BASE=http://127.0.0.1:8807 node qa/frontend/review/replay.mjs
// Report-only: prints what the real server returns vs what the UI reads.
import { readFile } from 'node:fs/promises';
const BASE = (process.env.FE_REVIEW_BASE || 'http://127.0.0.1:8807').replace(/\/+$/,'');
const CACHE = process.env.FE_REVIEW_CACHE || '/tmp/opencode/e2e-cache';
const log = (...a) => console.log(...a);
async function req(method, path, opts = {}) {
  const t0 = Date.now();
  const res = await fetch(BASE + path, { method, headers: opts.headers, body: opts.body, signal: AbortSignal.timeout(opts.timeoutMs || 30000) });
  const ms = Date.now() - t0;
  const ct = res.headers.get('content-type') || '';
  let json = null, bytes = 0, text = '';
  if (ct.includes('application/json')) { json = await res.json().catch(() => null); }
  else { const buf = Buffer.from(await res.arrayBuffer()); bytes = buf.length; text = buf.subarray(0, 120).toString('latin1'); if (ct.includes('text') || buf.length < 2000) json = null; }
  return { status: res.status, ms, ct, json, bytes, text,
    serverTiming: res.headers.get('server-timing'), retryAfter: res.headers.get('retry-after'),
    xMock: res.headers.get('x-mock'), cors: res.headers.get('access-control-allow-origin'),
    cacheControl: res.headers.get('cache-control') };
}
const show = (label, r, extra='') => log(`${label} -> HTTP ${r.status} ${r.ms}ms ct=${r.ct} server-timing=${r.serverTiming||'-'} cors=${r.cors||'-'} cache=${r.cacheControl||'-'} ${extra} body=${r.json?JSON.stringify(r.json).slice(0,600):`(${r.bytes}B ${JSON.stringify(r.text)})`}`);
const clip = async (name) => Buffer.from(await readFile(`${CACHE}/${name}`));
let failures = 0; const expect = (cond, label) => { log(`  ${cond?'OK  ':'DIFF'} ${label}`); if (!cond) failures++; };

const health = await req('GET','/api/health'); show('1 GET /api/health', health);
expect(health.json?.ok===true, 'health.ok true (UI reads ok, ai_configured)');
const scen = await req('GET','/api/scenarios/random'); show('2 GET /api/scenarios/random', scen);
const sid0 = scen.json?.scenario_id;
expect(!!scen.json?.script?.intro && Array.isArray(scen.json?.script?.judging_lines), 'scenario script.intro/thinking/judging_lines present (UI reads)');
log(`  scenario_id=${sid0} character_card=${scen.json?.character_card===null?'null':'object'} script keys=${Object.keys(scen.json?.script||{}).join(',')}`);

const created = await req('POST','/api/sessions',{headers:{'Content-Type':'application/json'},body:JSON.stringify({scenario_id:sid0})});
show('3 POST /api/sessions {scenario_id}', created, 'UI reads session_id/scenario_id/expires_at');
expect(created.status===201 && !!created.json?.session_id, '201 + session_id');
log(`  greeting present=${typeof created.json?.greeting==='string'} len=${created.json?.greeting?.length||0} (UI type has NO greeting; unused)`);
const id = created.json.session_id;

const spkG = await req('POST',`/api/sessions/${id}/speak`,{headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'greeting'})});
show('4 POST speak {kind:greeting} (UI never calls)', spkG);
expect(spkG.status===200 && spkG.ct.startsWith('audio/') && spkG.bytes>1000, 'speak greeting 200 audio/mpeg bytes');

const topicBuf = await clip('topic.webm');
const topic = await req('POST',`/api/sessions/${id}/topic`,{headers:{'Content-Type':'audio/webm;codecs=opus'},body:topicBuf,timeoutMs:60000});
show('5 POST topic raw topic.webm audio/webm;codecs=opus', topic, 'UI reads topic+bouncer_line');
expect(topic.status===200 && !!topic.json?.topic && !!topic.json?.bouncer_line, 'topic 200 {topic,bouncer_line}');
log(`  topic=${JSON.stringify(topic.json?.topic)} bouncer_line=${JSON.stringify(topic.json?.bouncer_line)}`);

const spkT = await req('POST',`/api/sessions/${id}/speak`,{headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'topic_reply'})});
show('6 POST speak {kind:topic_reply} (UI never calls)', spkT);

// error probe: fresh session, submit before topic -> 409 topic_required (UI maps explicitly)
const c2 = await req('POST','/api/sessions',{headers:{'Content-Type':'application/json'},body:JSON.stringify({})});
show('7a POST /api/sessions {} (random)', c2);
const badSubmit = await req('POST',`/api/sessions/${c2.json.session_id}/submit`,{headers:{'Content-Type':'audio/webm'},body:await clip('expert.webm')});
show('7b POST submit before topic', badSubmit);
expect(badSubmit.status===409 && badSubmit.json?.error==='topic_required', '409 topic_required envelope {error,message}');
await req('DELETE',`/api/sessions/${c2.json.session_id}`);

const expert = await clip('expert.webm');
const sub = await req('POST',`/api/sessions/${id}/submit`,{headers:{'Content-Type':'audio/webm'},body:expert,timeoutMs:60000});
show('8 POST submit raw expert.webm audio/webm', sub, 'UI expects 202 {status:processing}');
expect(sub.status===202 && sub.json?.status==='processing', '202 processing');

// exact client poll cadence: 600ms, x1.6, cap 3000ms, 90s deadline (sessions.ts pollResult)
let delay=600, deadline=Date.now()+90000, n=0, done=null;
while (Date.now()<deadline) {
  const r = await req('GET',`/api/sessions/${id}/result`);
  n++; show(`9.${n} GET result`, r);
  if (r.json?.status==='done') { done=r; break; }
  if (r.json?.status==='error') { log('  RESULT=error (judging failed)'); done=r; break; }
  if (r.status!==200) { log('  poll HTTP error'); break; }
  await new Promise(s=>setTimeout(s,delay)); delay=Math.min(Math.round(delay*1.6),3000);
}
if (done?.json?.status==='done') {
  log(`  DONE access=${done.json.access} score=${done.json.score} required=${done.json.required} review_line=${JSON.stringify(done.json.review_line)} highlights=${JSON.stringify(done.json.highlights)}`);
  log(`  score/required: UI type ResultDone has NEITHER (ignored today)`);
  const spkV = await req('POST',`/api/sessions/${id}/speak`,{headers:{'Content-Type':'application/json'},body:JSON.stringify({kind:'verdict'})});
  show('10 POST speak {kind:verdict}', spkV);
  const again = await req('POST',`/api/sessions/${id}/submit`,{headers:{'Content-Type':'audio/webm'},body:expert});
  show('11 POST submit again after done', again); expect(again.status===409, '409 on re-submit (already_submitted)');
} else { log('  NO done result within client 90s poll budget'); failures++; }

// cheap error probes (rejected before any AI call)
const nf = await req('POST','/api/sessions/nope-session-id-000000/topic',{headers:{'Content-Type':'audio/webm'},body:topicBuf});
show('12 POST topic unknown session', nf); expect(nf.status===404 && nf.json?.error==='not_found','404 not_found');
const mt = await req('POST',`/api/sessions/${id}/topic`,{headers:{'Content-Type':'text/plain'},body:Buffer.from('hello')});
show('13 POST topic Content-Type text/plain', mt); log(`  (status ${mt.status}: 415 unsupported_media_type expected if session still accepts topic; 409 if terminal)`);
const empty = await req('POST',`/api/sessions/${id}/topic`,{headers:{'Content-Type':'audio/webm'},body:Buffer.alloc(0)});
show('14 POST topic empty body', empty); log(`  (status ${empty.status}: 400 validation_failed expected if session still accepts topic; 409 if terminal)`);

const del = await req('DELETE',`/api/sessions/${id}`); show('15 DELETE session', del);
expect(del.status===204,'DELETE 204');
const del2 = await req('DELETE',`/api/sessions/${id}`); show('16 DELETE again (idempotent)', del2);
expect(del2.status===204,'DELETE again 204');
const after = await req('GET',`/api/sessions/${id}/result`); show('17 GET result after delete', after);
expect(after.status===404,'404 after delete');
log(`SUMMARY failures=${failures} polls=${n}`);
process.exit(failures ? 1 : 0);
