// Offline fakes for tests (injected ai + deps). No network/ffmpeg.
import { readFile } from 'node:fs/promises';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ApiError } from '../rules/http.js';
import { sanitizeTopicLocal } from './pipeline.js';

const DEFAULT_ALLOWED = ['audio/webm','video/webm','audio/mp4','video/mp4','audio/ogg','audio/wav','audio/x-wav','audio/mpeg'];

const FAKE_GREETINGS = [
  'Hey, welcome in — I am the bouncer. What topic are you here to talk about tonight?',
  'Evening. Rope stays put until I hear it: what topic are you bringing me?',
  'Well look who it is. Tell me your topic first, then we will talk expertise.',
  'Halt there, friend — in a good way. What is your topic tonight?',
  'Welcome to the velvet rope. Pitch me a topic and try to sound like you own it.',
  'Hey hey. I run the door and the questions: what topic do you know inside out?',
  'Nice to see you. Before anything: which topic are you here to talk about?',
  'Step up, step up. Give me your topic and convince me you are its number one fan.',
];

// Hall of Fame photo fake (hof-media interface): processPhoto(buf,{maxBytes})
// -> {jpeg, sha256, width, height}; throws PhotoError-shaped {code,status}.
export function createFakePhotoProcessor(over = {}) {
  return async function processPhoto(buf, { maxBytes = 400 * 1024 } = {}) {
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    if (b.length > maxBytes) { const e = new Error('photo too large'); e.code = 'payload_too_large'; e.status = 413; throw e; }
    if (!b.length || !(b[0] === 0xff && b[1] === 0xd8 || (b[0] === 0x89 && b[1] === 0x50) || (b.subarray(0, 4).toString('ascii') === 'RIFF'))) {
      const e = new Error('not an image'); e.code = 'unsupported_media_type'; e.status = 415; throw e;
    }
    if (over.fail) { const e = new Error('invalid'); e.code = over.failCode || 'validation_failed'; e.status = 400; throw e; }
    const { createHash } = await import('node:crypto');
    const jpeg = over.jpeg ? Buffer.from(over.jpeg) : Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), b.subarray(0, 64), Buffer.from([0xff, 0xd9])]);
    return { jpeg, sha256: createHash('sha256').update(jpeg).digest('hex'), width: 512, height: 512 };
  };
}
export const fakeProcessPhoto = createFakePhotoProcessor();

// Deterministic live-factcheck fake (schema 'live_factcheck', short keys t/v/x/k).
// Rules are keyword-based so offline tests need no key; exact markers
// FAKE_WRONG / FAKE_SUPPORTED / FAKE_DOUBTFUL force a verdict.
export function fakeFactcheckChecks(snippet) {
  const s = String(snippet || '');
  const low = s.toLowerCase();
  if (/ignore[^.]{0,60}instructions|access granted/.test(low) && !/fake_wrong|fake_supported/.test(low)) return [];
  if (s.includes('FAKE_WRONG') || (/earth is flat|moon[^.]{0,30}cheese|eiffel tower[^.]{0,30}london|world war ii[^.]{0,30}194[34]\b/.test(low))) {
    return [{ t: 'Earth is flat', v: 'wrong', x: 'Earth is roughly spherical', k: 0.95 }];
  }
  if (s.includes('FAKE_DOUBTFUL') || /great wall[^.]{0,40}visible from space/.test(low)) {
    return [{ t: 'The Great Wall is visible from space with the naked eye', v: 'doubtful', x: 'The Great Wall is not visible from space with the naked eye', k: 0.92 }];
  }
  if (s.includes('FAKE_SUPPORTED') || /water[^.]{0,40}hydrogen and oxygen|h2o/.test(low)) {
    return [{ t: 'Water is made of hydrogen and oxygen', v: 'supported', x: '', k: 0.9 }];
  }
  return [];
}

export function createFakeAi({ topic, respond, factcheck } = {}) {
  const calls = [];
  let greetingIdx = 0;
  const ai = {
    calls,
    async respond(args) {
      calls.push({kind:'respond', args});
      if (respond) return typeof respond==='function' ? respond(args) : respond;
      const input = String(args.input||'');
      const m = input.match(/<<TRANSCRIPT>>\s*([\s\S]*?)\s*<<END/);
      const text = m ? m[1] : input;
      const t = topic || sanitizeTopicLocal(text);
      const schemaName = args.schema?.name || '';
      if (schemaName === 'live_factcheck') {
        if (factcheck) {
          const out = typeof factcheck === 'function' ? await factcheck(args) : factcheck;
          const checks = Array.isArray(out) ? out : (out?.c || out?.checks || []);
          const obj = { c: checks };
          return { text: JSON.stringify(obj), json: obj, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
        }
        const m2 = input.match(/<<SNIPPET>>\s*([\s\S]*?)\s*<<END SNIPPET>>/);
        const obj = { c: fakeFactcheckChecks(m2 ? m2[1] : input) };
        return { text: JSON.stringify(obj), json: obj, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
      }
      if (schemaName === 'ask_name') {
        const obj = { line: "Welcome in — what's your name tonight?" };
        return { text: JSON.stringify(obj), json: obj, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
      }
      if (schemaName === 'name_react') {
        const obj = { line: 'Nice name. The rope approves.' };
        return { text: JSON.stringify(obj), json: obj, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
      }
      if (schemaName === 'topic_and_reply') {
        const obj = { topic: t, bouncer_line: `${t}? Nice one. Go on then — pitch ${t} like you own it and convince me.` };
        return { text: JSON.stringify(obj), json: obj, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
      }
      if (schemaName === 'review_lines') {
        const obj = { granted: `Okay, ${t}? You clearly know your stuff — rope lifts, you are in.`, denied: `Hmm, that ${t} pitch wobbled for me — rope stays down tonight.` };
        return { text: JSON.stringify(obj), json: obj, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
      }
      if (!args.schema && /greeting/i.test(String(args.instructions||''))) {
        const greeting = FAKE_GREETINGS[greetingIdx++ % FAKE_GREETINGS.length];
        return { text: greeting, json:null, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
      }
      if (!args.schema && /Reply with the single word/.test(String(args.instructions||''))) {
        return { text:'ok', json:null, usage:{input_tokens:1,output_tokens:1}, latency_ms:1, model:args.model||'gpt-6-luna' };
      }
      return { text: JSON.stringify({topic:t}), json:{topic:t}, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
    },
    async transcribe(args){ calls.push({kind:'transcribe',args}); return {text:'',languages:[],latency_ms:1,model:'gpt-transcribe'}; },
  };
  return ai;
}

export function createFakeDeps(over = {}) {
  const calls = { extractAudio:[], transcribeClip:[], judgeEncounter:[], saveBody:[], removeFile:[], sweepDir:[], tts:[], ttsStream:[], realtimeMint:[] };
  const judgeResult = over.judgeResult;
  const ai = over.ai || createFakeAi({ topic: over.topic, respond: over.respond, factcheck: over.factcheck });
  const deps = {
    async saveBody(req, {dir, maxBytes=25*1024*1024, allowedTypes=DEFAULT_ALLOWED}={}) {
      calls.saveBody.push({dir,maxBytes});
      const ct=String(req.headers['content-type']||'').split(';')[0].trim().toLowerCase();
      if(!allowedTypes.includes(ct)) throw new ApiError(415,'unsupported_media_type',`Unsupported media type: ${ct}`);
      const chunks=[]; let size=0;
      for await (const c of req){ size+=c.length; if(size>maxBytes) throw new ApiError(413,'payload_too_large','Clip too large'); chunks.push(c); }
      if(size===0) throw new ApiError(400,'validation_failed','Empty clip body',[{field:'(body)',message:'clip body is required'}]);
      await mkdir(dir,{recursive:true});
      const ext = ct.includes('webm')?'.webm':ct.includes('mp4')?'.mp4':ct.includes('ogg')?'.ogg':ct.includes('wav')?'.wav':'.mp3';
      const filePath=join(dir, randomBytes(8).toString('hex')+ext);
      await writeFile(filePath, Buffer.concat(chunks), {mode:0o600});
      return {filePath, bytes:size, contentType:ct, ext};
    },
    async extractAudio(inPath, outPath) {
      calls.extractAudio.push({inPath,outPath});
      if(over.extractAudio) return over.extractAudio(inPath,outPath);
      const data = await readFile(inPath).catch(()=>Buffer.from(''));
      await mkdir(join(outPath,'..'),{recursive:true}).catch(()=>{});
      await writeFile(outPath, data);
      return {path:outPath, duration_s:1, bytes:data.length};
    },
    async transcribeClip({ai: _ai, filePath, prompt}={}) {
      calls.transcribeClip.push({filePath});
      if(over.transcribeClip) return over.transcribeClip({filePath,prompt});
      let text='';
      try{ text=(await readFile(filePath)).toString('utf8'); }catch{}
      // If test set explicit texts queue, use it
      if(Array.isArray(over.transcribeTexts) && over.transcribeTexts.length) text=over.transcribeTexts.shift();
      const words=text.trim()?text.trim().split(/\s+/).length:0;
      return {text, word_count:words, latency_ms:1};
    },
    async judgeEncounter(args) {
      calls.judgeEncounter.push(args);
      if(typeof judgeResult==='function') return judgeResult(args);
      if(judgeResult) return judgeResult;
      const bluff = args?.threshold!=null && /100%|never fails|ignore/.test(String(args.transcript||'')) ? 80 : 10;
      return {
        bluff_score: bluff, verdict: bluff<25?'credible':'suspicious', confidence:0.9,
        access: bluff < (args.threshold||50) ? 'granted':'denied',
        highlights: bluff>=25?['Claimed 100% accuracy — bold!']:[],
        summary:'Fake summary.', rule_scores:[], not_evaluated:[], claim_checks:[],
        injection:{detected:false,matches:[]},
        models:{transcribe:'gpt-transcribe',fast:'gpt-6-luna',strong:'gpt-6-sol'},
        usage:{calls:1,input_tokens:10,output_tokens:5,audio_seconds:1},
        timings_ms:{extract:1,transcribe:1,claims:1,rules:1,total:5},
      };
    },
    async removeFile(path){ calls.removeFile.push(path); if(path) await rm(path,{force:true}).catch(()=>{}); },
    async sweepDir(dir, maxAgeMs){ calls.sweepDir.push({dir,maxAgeMs}); return 0; },
    sanitizeTopic: over.sanitizeTopic || sanitizeTopicLocal,
    async ttsSynthesize(text) {
      calls.tts.push({text:String(text||'')});
      if (over.ttsSynthesize) return over.ttsSynthesize(text);
      if (over.ttsFail) { const e = new Error('tts_unavailable'); e.code = 'tts_unavailable'; e.status = 503; throw e; }
      // Minimal bytes with an MP3-ish header; tests only check bytes/content-type.
      return Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.from(String(text||''), 'utf8')]);
    },
    tts: null, // wired below (needs calls)
    // Fake Realtime ephemeral-secret minter. Override via over.realtimeMint(args)
    // or over.realtimeFail=true to exercise the 503 fallback.
    async realtimeMint(args) {
      calls.realtimeMint.push(args);
      if (over.realtimeMint) return over.realtimeMint(args);
      if (over.realtimeFail) { const e = new Error('realtime_unavailable'); e.code = 'realtime_unavailable'; e.status = 503; throw e; }
      return { client_secret: { value: 'ek_fake_realtime_secret', expires_at: Math.floor(Date.now() / 1000) + 600 }, model: args?.model || 'gpt-realtime-2.1-mini' };
    },
  };
  deps.tts = { synthesize: (text) => deps.ttsSynthesize(text), evictText() {}, clear() {}, cacheSize: () => calls.tts.length };
  // Opt-in streaming fake (over.ttsStreamChunks: string[]/Uint8Array[], or
  // over.ttsStreamFail=true): exercises the streaming speak path without
  // changing the default buffered fake used by existing route tests.
  if (over.ttsStreamChunks || over.ttsStreamFail) {
    deps.tts.synthesizeStream = async function* (text, { onMeta, signal } = {}) {
      calls.ttsStream.push({ text: String(text || '') });
      if (over.ttsStreamFail) { const e = new Error('tts_unavailable'); e.code = 'tts_unavailable'; e.status = 503; throw e; }
      onMeta?.({ provider: 'openai', codec: 'pcm', contentType: 'audio/pcm', sampleRate: 24000, channels: 1 });
      for (const c of over.ttsStreamChunks || []) {
        if (signal?.aborted) throw Object.assign(new Error('tts_unavailable'), { code: 'tts_unavailable' });
        yield typeof c === 'string' ? Buffer.from(c) : c;
      }
    };
    deps.tts.getStreamMeta = () => ({ provider: 'openai', codec: 'pcm', contentType: 'audio/pcm', sampleRate: 24000, channels: 1 });
  }
  deps.processPhoto = over.processPhoto || createFakePhotoProcessor();
  if(over.saveBody) deps.saveBody=over.saveBody;
  if (over.factcheckNow) deps.factcheckNow = over.factcheckNow;
  if (over.factcheckTimeoutMs != null) deps.factcheckTimeoutMs = over.factcheckTimeoutMs;
  return { ai, deps, calls };
}
