import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../index.js';
import { createFakeDeps } from './fakes.js';

const TOKEN = 'test-token-1234';
const validScenario = (over={}) => ({
  name: 'Neon Door', mission: 'Bluff about any topic.',
  character_card: null, enabled: true,
  script: { intro:'Stop.', ask_topic:'Topic?', start_larp:'Go on about {topic}.', thinking:'Hmm…', judging_lines:['line one','line two'] },
  templates: {
    granted_strong:['in {topic} strong'], granted:['in {topic}'], denied:['out {topic}'],
    denied_hard:['hard out {topic}'], too_quiet:['quiet {topic}'], injection:['no injection {topic}'],
  },
  ...over,
});

async function startGame(opts={}) {
  const mediaDir = mkdtempSync(join(tmpdir(),'larp-media-'));
  const fake = createFakeDeps(opts.fakeOver||{});
  const app = await createServer({
    adminToken: TOKEN, dbPath: ':memory:', port: 0, mediaDir,
    ai: opts.useAi===false ? null : fake.ai, deps: fake.deps,
    ...(opts.server||{}),
  });
  const call = async (method, path, o={}) => {
    const h = {...(o.headers||{})};
    const token = o.token===undefined?TOKEN:o.token;
    if (token) h.Authorization=`Bearer ${token}`;
    let body;
    if (o.raw!==undefined) body=o.raw;
    else if (o.body!==undefined) { body=JSON.stringify(o.body); h['Content-Type']='application/json'; }
    else if (o.clip!==undefined) { body=o.clip; h['Content-Type']=o.contentType||'audio/webm'; }
    const res = await fetch(app.url+path,{method,headers:h,body});
    const text=await res.text(); let json; try{json=text?JSON.parse(text):undefined;}catch{}
    return {status:res.status,headers:res.headers,text,json};
  };
  const clip = (method,path,text,extra={}) => call(method,path,{clip:text,token:null,...extra});
  return {app,call,clip,fake,mediaDir,
    async close(){ await app.close(); rmSync(mediaDir,{recursive:true,force:true}); }};
}
async function makeSession(s, scenarioId) {
  const r=await s.call('POST','/api/sessions',{token:null, body: scenarioId?{scenario_id:scenarioId}:{}});
  assert.equal(r.status,201, r.text);
  return r.json;
}
async function doTopic(s,id,text='quantum computing') {
  const r=await s.clip('POST',`/api/sessions/${id}/topic`,text);
  assert.equal(r.status,200,r.text); return r.json;
}
async function pollResult(s,id) {
  for(let i=0;i<100;i++){
    const r=await s.clip('GET',`/api/sessions/${id}/result`,'');
    // clip sends body on GET would fail; use raw fetch below instead in callers — see poll()
    return r;
  }
}
async function poll(s,id){
  // Event-based wait with a generous deadline (was a fixed 200x10ms=2s budget,
  // which CPU load could exceed): resolve as soon as the job is terminal.
  const t0=Date.now();
  for(;;){
    const res=await fetch(`${s.app.url}/api/sessions/${id}/result`);
    const json=await res.json();
    if(json.status==='done'||json.status==='error') return {status:res.status,json};
    if(Date.now()-t0>15000) throw new Error('poll timeout after 15000ms, last='+JSON.stringify(json));
    await new Promise(r=>setTimeout(r,10));
  }
}
// File deletion happens in the job's finally, which can lag the poll-visible
// terminal status. Wait for the condition (generous deadline) instead of
// asserting immediately after poll() returns.
async function waitFilesEmpty(mediaDir){
  const t0=Date.now();
  for(;;){
    const files=readdirSync(mediaDir);
    if(files.length===0) return;
    if(Date.now()-t0>15000) throw new Error(`media files not cleaned after 15000ms: ${JSON.stringify(files)}`);
    await new Promise(r=>setTimeout(r,10));
  }
}
function rawGet(app,path){
  return new Promise((resolveP,reject)=>{
    const req=http.request({host:'127.0.0.1',port:app.port,path,method:'GET'},res=>{
      const c=[]; res.on('data',x=>c.push(x)); res.on('end',()=>resolveP({status:res.statusCode,headers:res.headers,text:Buffer.concat(c).toString()}));
    }); req.on('error',reject); req.end();
  });
}

describe('public game flow',()=>{
  let s;
  before(async()=>{ s=await startGame(); });
  after(async()=>{ await s.close(); });

  test('health reports ai_configured with fake ai', async()=>{
    const r=await s.call('GET','/api/health',{token:null});
    assert.equal(r.status,200); assert.equal(r.json.ai_configured,true); assert.equal(r.json.ok,true);
  });
  test('random scenario is public view only', async()=>{
    const r=await s.call('GET','/api/scenarios/random',{token:null});
    assert.equal(r.status,200);
    assert.ok(r.json.scenario_id); assert.ok(r.json.script.intro);
    assert.equal('start_larp' in r.json.script,false);
    assert.equal('templates' in r.json,false);
    assert.equal('enabled' in r.json,false);
  });
  test('create session random + explicit, unknown scenario 404', async()=>{
    const a=await makeSession(s); assert.ok(a.session_id.length>=22); assert.match(a.session_id,/^[A-Za-z0-9_-]+$/); assert.ok(a.expires_at);
    const b=await makeSession(s,'velvet-rope'); assert.equal(b.scenario_id,'velvet-rope');
    const bad=await s.call('POST','/api/sessions',{token:null,body:{scenario_id:'nope'}});
    assert.equal(bad.status,404);
  });
  test('topic -> submit -> done granted, report persisted, files deleted', async()=>{
    const ses=await makeSession(s);
    const t=await doTopic(s,ses.session_id,'quantum computing');
    assert.equal(t.topic,'quantum computing');
    assert.match(t.bouncer_line,/quantum computing/);
    const sub=await s.clip('POST',`/api/sessions/${ses.session_id}/submit`,'I am a world expert in quantum computing with ten years of deep experience');
    assert.equal(sub.status,202); assert.equal(sub.json.status,'processing');
    const done=await poll(s,ses.session_id);
    assert.equal(done.json.status,'done'); assert.equal(done.json.access,'granted');
    assert.ok(done.json.review_line); assert.ok(Array.isArray(done.json.highlights));
    // report persisted
    const detail=await s.call('GET',`/api/reports/${ses.session_id}`);
    assert.equal(detail.status,200);
    assert.equal(detail.json.transcripts.topic,'quantum computing');
    assert.match(detail.json.transcripts.larp,/world expert/);
    assert.equal(detail.json.rubric_version,1);
    assert.ok(detail.json.timings_ms);
    assert.equal(s.fake.calls.judgeEncounter.length>=1,true);
    assert.ok(s.fake.calls.judgeEncounter[0].rubric.rules.length>=1);
    // no audio files left (deletion can lag the terminal poll under load)
    await waitFilesEmpty(s.mediaDir);
    assert.deepEqual(readdirSync(s.mediaDir),[]);
    s._doneSession=ses.session_id;
  });
  test('second submit -> 409 already_submitted', async()=>{
    const r=await s.clip('POST',`/api/sessions/${s._doneSession}/submit`,'again expert words here');
    assert.equal(r.status,409); assert.equal(r.json.error,'already_submitted');
  });
  test('submit before topic -> 409 topic_required', async()=>{
    const ses=await makeSession(s);
    const r=await s.clip('POST',`/api/sessions/${ses.session_id}/submit`,'some words here now');
    assert.equal(r.status,409); assert.equal(r.json.error,'topic_required');
  });
  test('topic can be overwritten while topic_done', async()=>{
    const ses=await makeSession(s);
    await doTopic(s,ses.session_id,'black holes');
    const t2=await doTopic(s,ses.session_id,'volcanoes');
    assert.equal(t2.topic,'volcanoes');
  });
  test('unknown session 404s', async()=>{
    const r=await fetch(`${s.app.url}/api/sessions/unknown-id-123456/result`);
    assert.equal(r.status,404); assert.equal((await r.json()).error,'not_found');
    const t=await s.clip('POST','/api/sessions/unknown-id-123456/topic','quantum computing');
    assert.equal(t.status,404);
  });
  test('415 bad mime, 400 empty, 422 no speech', async()=>{
    const ses=await makeSession(s);
    const bad=await s.clip('POST',`/api/sessions/${ses.session_id}/topic`,'hello',{contentType:'text/plain'});
    assert.equal(bad.status,415); assert.equal(bad.json.error,'unsupported_media_type');
    const empty=await s.clip('POST',`/api/sessions/${ses.session_id}/topic`,'');
    assert.equal(empty.status,400);
    const quiet=await s.clip('POST',`/api/sessions/${ses.session_id}/topic`,'   ');
    assert.equal(quiet.status,422); assert.equal(quiet.json.error,'no_speech');
  });
  test('mime with codecs parameter accepted', async()=>{
    const ses=await makeSession(s);
    const r=await s.clip('POST',`/api/sessions/${ses.session_id}/topic`,'jazz history',{contentType:'audio/webm;codecs=opus'});
    assert.equal(r.status,200);
  });
  test('DELETE removes files and rows, idempotent', async()=>{
    const ses=await makeSession(s);
    await doTopic(s,ses.session_id,'gardening');
    const del=await s.call('DELETE',`/api/sessions/${ses.session_id}`,{token:null});
    assert.equal(del.status,204);
    const again=await s.call('DELETE',`/api/sessions/${ses.session_id}`,{token:null});
    assert.equal(again.status,204);
    const res=await fetch(`${s.app.url}/api/sessions/${ses.session_id}/result`);
    assert.equal(res.status,404);
    const row=s.app.db.prepare('SELECT * FROM sessions WHERE id=?').get(ses.session_id);
    assert.equal(row,undefined);
  });
  test('DELETE done session removes report', async()=>{
    const id=s._doneSession;
    const del=await s.call('DELETE',`/api/sessions/${id}`,{token:null});
    assert.equal(del.status,204);
    const rep=await s.call('GET',`/api/reports/${id}`);
    assert.equal(rep.status,404);
  });
});

describe('validation / limits / CORS',()=>{
  test('413 payload too large', async()=>{
    const s=await startGame({server:{maxClipBytes:10}});
    try{
      const ses=await makeSession(s);
      const r=await s.clip('POST',`/api/sessions/${ses.session_id}/topic`,'this is definitely longer than ten bytes');
      assert.equal(r.status,413); assert.equal(r.json.error,'payload_too_large');
    } finally { await s.close(); }
  });
  test('rate limit 429 with Retry-After', async()=>{
    const s=await startGame({server:{rateLimit:{limit:3,windowMs:60000}}});
    try{
      for(let i=0;i<3;i++){ const r=await s.call('GET','/api/scenarios/random',{token:null}); assert.equal(r.status,200); }
      const r=await s.call('GET','/api/scenarios/random',{token:null});
      assert.equal(r.status,429); assert.equal(r.json.error,'rate_limited'); assert.ok(Number(r.headers.get('retry-after'))>=1);
    } finally { await s.close(); }
  });
  test('CORS preflight and origin handling', async()=>{
    const s=await startGame({server:{corsOrigins:'https://play.example,https://x.example'}});
    try{
      const pre=await fetch(`${s.app.url}/api/sessions/abc/topic`,{method:'OPTIONS',headers:{Origin:'https://play.example','Access-Control-Request-Method':'POST'}});
      assert.equal(pre.status,204);
      assert.equal(pre.headers.get('access-control-allow-origin'),'https://play.example');
      assert.match(pre.headers.get('access-control-allow-methods'),/POST/);
      const r=await fetch(`${s.app.url}/api/scenarios/random`,{headers:{Origin:'https://play.example'}});
      assert.equal(r.headers.get('access-control-allow-origin'),'https://play.example');
    } finally { await s.close(); }
  });
  test('CORS * when unset', async()=>{
    const s=await startGame();
    try{
      const r=await fetch(`${s.app.url}/api/scenarios/random`,{headers:{Origin:'https://any.example'}});
      assert.equal(r.headers.get('access-control-allow-origin'),'*');
    } finally { await s.close(); }
  });
  test('ai unavailable -> health false and topic 503', async()=>{
    const s=await startGame({useAi:false});
    try{
      const h=await s.call('GET','/api/health',{token:null});
      assert.equal(h.json.ai_configured,false);
      const ses=await makeSession(s);
      const r=await s.clip('POST',`/api/sessions/${ses.session_id}/topic`,'quantum computing');
      assert.equal(r.status,503); assert.equal(r.json.error,'ai_unavailable');
      await waitFilesEmpty(s.mediaDir);
      assert.deepEqual(readdirSync(s.mediaDir),[]);
    } finally { await s.close(); }
  });
});

describe('admin settings + scenarios + reports',()=>{
  let s;
  before(async()=>{ s=await startGame(); });
  after(async()=>{ await s.close(); });

  test('settings auth + get/put + validation', async()=>{
    assert.equal((await s.call('GET','/api/settings',{token:null})).status,401);
    assert.equal((await s.call('GET','/api/settings',{token:'wrong-token-xyz'})).status,401);
    const g=await s.call('GET','/api/settings'); assert.deepEqual(g.json,{access_threshold:50});
    const p=await s.call('PUT','/api/settings',{body:{access_threshold:33}}); assert.equal(p.status,200); assert.deepEqual(p.json,{access_threshold:33});
    for(const body of [{access_threshold:0},{access_threshold:100},{access_threshold:1.5},{access_threshold:'x'},{},{access_threshold:50,extra:1}]){
      const r=await s.call('PUT','/api/settings',{body}); assert.equal(r.status,400,JSON.stringify(body));
    }
    // restore
    await s.call('PUT','/api/settings',{body:{access_threshold:50}});
  });
  test('scenarios CRUD + validation', async()=>{
    const noauth=await s.call('POST','/api/scenarios',{token:null,body:validScenario()}); assert.equal(noauth.status,401);
    const created=await s.call('POST','/api/scenarios',{body:validScenario()});
    assert.equal(created.status,201,created.text); assert.equal(created.json.id,'neon-door');
    const dup=await s.call('POST','/api/scenarios',{body:validScenario()}); assert.equal(dup.status,409);
    const list=await s.call('GET','/api/scenarios'); assert.ok(list.json.some(x=>x.id==='neon-door'));
    // validation: missing band
    const bad1=validScenario({name:'Bad One'}); delete bad1.templates.granted;
    assert.equal((await s.call('POST','/api/scenarios',{body:bad1})).status,400);
    // band with 6 strings
    const bad2=validScenario({name:'Bad Two'}); bad2.templates.denied=['a','b','c','d','e','f'];
    assert.equal((await s.call('POST','/api/scenarios',{body:bad2})).status,400);
    // start_larp without {topic}
    const bad3=validScenario({name:'Bad Three'}); bad3.script.start_larp='Go.';
    const r3=await s.call('POST','/api/scenarios',{body:bad3}); assert.equal(r3.status,400);
    assert.ok(r3.json.details.some(d=>d.field==='script.start_larp'));
    // unknown field
    const bad4=validScenario({name:'Bad Four', colour:'red'});
    assert.equal((await s.call('POST','/api/scenarios',{body:bad4})).status,400);
    // PUT partial
    const upd=await s.call('PUT','/api/scenarios/neon-door',{body:{enabled:false,mission:'New mission'}});
    assert.equal(upd.status,200); assert.equal(upd.json.enabled,false); assert.equal(upd.json.mission,'New mission');
    assert.equal((await s.call('PUT','/api/scenarios/ghost',{body:{enabled:true}})).status,404);
    assert.equal((await s.call('PUT','/api/scenarios/neon-door',{body:{}})).status,400);
    const badPut=await s.call('PUT','/api/scenarios/neon-door',{body:{templates:{granted:['only']}}});
    assert.equal(badPut.status,400);
    // re-enable for cleanliness (not required)
    await s.call('PUT','/api/scenarios/neon-door',{body:{enabled:true}});
  });
  test('reports list/detail/delete', async()=>{
    const ses=await makeSession(s,'velvet-rope');
    await doTopic(s,ses.session_id,'astronomy');
    const sub=await s.clip('POST',`/api/sessions/${ses.session_id}/submit`,'astronomy is my lifelong expert subject with telescopes');
    assert.equal(sub.status,202);
    await poll(s,ses.session_id);
    const list=await s.call('GET','/api/reports?limit=50');
    assert.equal(list.status,200); assert.ok(list.json.some(r=>r.session_id===ses.session_id));
    const row=list.json.find(r=>r.session_id===ses.session_id);
    for(const k of ['created_at','topic','scenario_id','access','bluff_score','verdict','confidence','rubric_version']) assert.ok(k in row,k);
    const badLimit=await s.call('GET','/api/reports?limit=999'); assert.equal(badLimit.status,400);
    const detail=await s.call('GET',`/api/reports/${ses.session_id}`); assert.equal(detail.status,200);
    assert.equal(detail.json.topic,'astronomy');
    const del=await s.call('DELETE',`/api/reports/${ses.session_id}`); assert.equal(del.status,204);
    assert.equal((await s.call('GET',`/api/reports/${ses.session_id}`)).status,404);
  });
});

describe('pipeline errors + sweeper + play static',()=>{
  test('judge failure -> result error generic, files cleaned', async()=>{
    const s=await startGame({fakeOver:{judgeResult: async()=>{ throw new Error('boom secret path /tmp/x'); }}});
    try{
      const ses=await makeSession(s); await doTopic(s,ses.session_id,'chess');
      await s.clip('POST',`/api/sessions/${ses.session_id}/submit`,'chess expert deep strategy talk here');
      const done=await poll(s,ses.session_id);
      assert.equal(done.json.status,'error'); assert.equal(done.json.message,'Judging failed, please play again');
      assert.doesNotMatch(JSON.stringify(done.json),/boom|secret|\/tmp/);
      await waitFilesEmpty(s.mediaDir);
      assert.deepEqual(readdirSync(s.mediaDir),[]);
    } finally { await s.close(); }
  });
  test('denied judge with template line + highlights capped', async()=>{
    const s=await startGame({fakeOver:{judgeResult:{
      bluff_score:80, verdict:'likely_larping', confidence:0.8, access:'denied',
      highlights:['x'.repeat(200),'  a  b  ','c','d'],
      summary:'s', rule_scores:[], not_evaluated:[], claim_checks:[{id:'c1',claim:'100% accuracy',quote:'100%',type:'metric',verdict:'implausible',confidence:0.9,correction:'',rationale:'r',model:'m',escalated:false}],
      injection:{detected:false,matches:[]},
    }}});
    try{
      const ses=await makeSession(s); await doTopic(s,ses.session_id,'robots');
      await s.clip('POST',`/api/sessions/${ses.session_id}/submit`,'robots expert words words words');
      const done=await poll(s,ses.session_id);
      assert.equal(done.json.access,'denied'); assert.ok(done.json.highlights.length<=3);
      assert.ok(done.json.highlights.every(h=>h.length<=120));
      assert.match(done.json.review_line,/robots/);
      const detail=await s.call('GET',`/api/reports/${ses.session_id}`);
      assert.equal(detail.json.band,'denied_hard');
      assert.equal(detail.json.claim_checks.length,1);
    } finally { await s.close(); }
  });
  test('expired session -> 410, sweeper deletes it', async()=>{
    const s=await startGame({server:{sessionTtlMs:60}});
    try{
      const ses=await makeSession(s);
      await new Promise(r=>setTimeout(r,80));
      const r=await fetch(`${s.app.url}/api/sessions/${ses.session_id}/result`);
      assert.equal(r.status,410); assert.equal((await r.json()).error,'gone');
      // sweeper on a fresh expired session
      const s2ses=await makeSession(s);
      await new Promise(r=>setTimeout(r,80));
      await s.app.sweepNow();
      const row=s.app.db.prepare('SELECT * FROM sessions WHERE id=?').get(s2ses.session_id);
      assert.equal(row,undefined);
    } finally { await s.close(); }
  });
  test('/play/ serves static, traversal blocked', async()=>{
    const dir=mkdtempSync(join(tmpdir(),'larp-play-'));
    mkdirSync(join(dir,'sub'),{recursive:true});
    writeFileSync(join(dir,'index.html'),'<!doctype html><title>play</title>');
    writeFileSync(join(dir,'sub','a.js'),'console.log(1)');
    writeFileSync(join(dir,'../secret.txt'.replace('../','')),'x');
    const s=await startGame({server:{playDir:dir}});
    try{
      const idx=await fetch(`${s.app.url}/play/`); assert.equal(idx.status,200); assert.match(await idx.text(),/play/);
      // Blob-URL TTS audio must be allowed on /play only; admin stays strict.
      assert.match(idx.headers.get('content-security-policy')||'',/media-src 'self' blob:/);
      assert.match(idx.headers.get('content-security-policy')||'',/script-src 'self'/);
      assert.doesNotMatch(idx.headers.get('content-security-policy')||'',/unsafe-inline/);
      assert.equal(idx.headers.get('permissions-policy'),'camera=(self), microphone=(self)');
      const adm=await fetch(`${s.app.url}/admin/`); const admCsp=adm.headers.get('content-security-policy')||'';
      if (adm.status===200) { assert.doesNotMatch(admCsp,/blob:/); assert.notEqual(adm.headers.get('permissions-policy'),'camera=(self), microphone=(self)'); }
      const redir=await fetch(`${s.app.url}/play`,{redirect:'manual'}); assert.equal(redir.status,301);
      for(const p of ['/play/../secret.txt','/play/%2e%2e/secret.txt']){
        const r=await rawGet(s.app,p); assert.ok([404,400].includes(r.status),p);
      }
    } finally { await s.close(); rmSync(dir,{recursive:true,force:true}); }
  });
});
