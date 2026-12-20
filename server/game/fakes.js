// Offline fakes for tests (injected ai + deps). No network/ffmpeg.
import { readFile } from 'node:fs/promises';
import { writeFile, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ApiError } from '../rules/http.js';
import { sanitizeTopicLocal } from './pipeline.js';

const DEFAULT_ALLOWED = ['audio/webm','video/webm','audio/mp4','video/mp4','audio/ogg','audio/wav','audio/x-wav','audio/mpeg'];

export function createFakeAi({ topic, respond } = {}) {
  const calls = [];
  const ai = {
    calls,
    async respond(args) {
      calls.push({kind:'respond', args});
      if (respond) return typeof respond==='function' ? respond(args) : respond;
      const input = String(args.input||'');
      const m = input.match(/<<TRANSCRIPT>>\s*([\s\S]*?)\s*<<END/);
      const text = m ? m[1] : input;
      const t = topic || sanitizeTopicLocal(text);
      return { text: JSON.stringify({topic:t}), json:{topic:t}, usage:{input_tokens:10,output_tokens:5}, latency_ms:1, model:args.model||'gpt-6-luna' };
    },
    async transcribe(args){ calls.push({kind:'transcribe',args}); return {text:'',languages:[],latency_ms:1,model:'gpt-transcribe'}; },
  };
  return ai;
}

export function createFakeDeps(over = {}) {
  const calls = { extractAudio:[], transcribeClip:[], judgeEncounter:[], saveBody:[], removeFile:[], sweepDir:[] };
  const judgeResult = over.judgeResult;
  const ai = over.ai || createFakeAi({ topic: over.topic, respond: over.respond });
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
  };
  if(over.saveBody) deps.saveBody=over.saveBody;
  return { ai, deps, calls };
}
