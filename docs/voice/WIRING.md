# WIRING — integrator patches (files owned by other agents)

> **APPLIED 2026-12-20 by `voice-wire`** (branch `feat/voice-wire`): §1 streaming `speak` via
> `streamSpeak` + stream-cache warming at all pre-synthesis sites, §2 rolling latency metrics
> (extended: `GET /api/admin/latency` → `{window, steps:{<step>:{n,p50,p90,max}}}` with
> session/topic/judge/time-to-result steps recorded in `routes.js`; legacy `snapshot()` shape
> kept in `metrics.js`), §3 fake-backend stream-player static + expose headers, §4 env documented
> in `docs/DEPLOY.md` (`TTS_PROVIDER` unset ⇒ `auto` only when a Sarvam key is configured).
> Kept below verbatim for provenance.

`server/game/routes.js` is owned by `rt-server` in this wave. The streaming
speak path needs only the small patch below. `server/voice/speak-handler.js`
is complete and tested; nothing in it imports game code.

## 1. routes.js — streaming speak (replace the buffered block)

Add one import near the existing voice imports:

```js
import { streamSpeak } from '../voice/speak-handler.js';
```

Replace the whole `if(rest.length===3 && rest[2]==='speak' ...)` block's
audio-serving tail (from `let audio;` through `res.writeHead(200); res.end(buf); return true;`) with:

```js
        const tts = resolveTts();
        if (tts && typeof tts.synthesizeStream === 'function') {
          await streamSpeak(req, res, tts, text);
          return true;
        }
        let audio;
        try { audio = await synthesizeSpeech(text); }
        catch { throw new ApiError(503,'tts_unavailable','Speech unavailable — use the text line'); }
        if (!audio || !audio.length) throw new ApiError(503,'tts_unavailable','Speech unavailable — use the text line');
        const buf = Buffer.isBuffer(audio)?audio:Buffer.from(audio);
        res.setHeader('Cache-Control','no-store');
        res.setHeader('Content-Type','audio/mpeg');
        res.setHeader('Content-Length', String(buf.length));
        res.writeHead(200); res.end(buf); return true;
```

Notes:
- The guard keeps injected test fakes that only implement `synthesize` on the
  legacy buffered path (existing route tests stay green untouched).
- `streamSpeak` speaks only the server-held `text` already resolved above —
  the "clients never choose arbitrary text" rule is unchanged.
- It sends 503 `tts_unavailable` JSON itself if synthesis fails before the
  first byte, sets `Server-Timing: tts-ttfb`, `X-TTS-Provider`,
  `X-Audio-Codec`, `X-Audio-Sample-Rate`, `X-Accel-Buffering: no`,
  `Cache-Control: no-store`, no `Content-Length` (chunked), and aborts the
  upstream provider fetch when the client disconnects.

Optional but recommended — warm the *stream* cache instead of the MP3 buffer
cache at the three fire-and-forget pre-synthesis call sites (session create,
topic, verdict). Replace each `synthesizeSpeech(x).catch(() => {});` with:

```js
{ const _t = resolveTts(); if (_t?.synthesizeStream) { (async () => { for await (const _c of _t.synthesizeStream(x)) { /* drain to cache */ } })().catch(() => {}); } else synthesizeSpeech(x).catch(() => {}); }
```

(substitute the local variable name for `x` at each site). Without this the
first `speak` still streams live from the provider — warming is only an
extra first-hit optimisation.

## 2. routes.js — rolling latency metrics endpoint (optional)

```js
import { snapshot } from '../voice/metrics.js';
```

Before the admin-routes block (`if(['settings','scenarios','reports'].includes(rest[0])){...}`):

```js
    if(rest[0]==='admin' && rest[1]==='latency' && rest.length===2 && method==='GET'){
      setCors(req,res,false);
      if(!isAuthorized(req,adminToken)){ await discardBody(req).catch(()=>{}); throw unauthorized(); }
      return sendJson(res,200,snapshot());
    }
```

`snapshot()` returns `{ "<step>": {count,p50,p90,max,last} }` for
`tts_first_byte_ms` / `tts_total_ms` recorded by `speak-handler.js`.
Also add `latency` handling if the OPTIONS/admin allow-list needs it — the GET
above sits outside that block, so no other change is required for the endpoint
itself (CORS preflight for `/api/admin/latency` is not wired; admin UI is
same-origin).

## 3. scripts/fake-backend.mjs — serve the stream player (e2e owner)

One line in `STATIC`:

```js
  '/play/stream-player.js': ['stream-player.js', 'text/javascript; charset=utf-8'],
```

and extend the expose header:

```js
    res.setHeader('Access-Control-Expose-Headers', 'Server-Timing, Retry-After, X-TTS-Provider, X-Audio-Codec, X-Audio-Sample-Rate');
```

Without the STATIC line the play page still works (the dynamic import in
`play.js` catches the 404 and uses the blob path); with it, offline Playwright
runs exercise the real streaming player against the fake's WAV speak.

## 4. Environment (server process)

See `docs/voice/README.md` for the full table. Minimum to enable Sarvam
streaming in production: `TTS_PROVIDER=auto` (or `sarvam`) plus
`SARVAM_API_KEY_FILE=/path/to/key` (git-ignored file; never commit it) and
the existing OpenAI key file for fallback/lines.
