# status/media.md

## Goal
Implement `server/media/**` exactly as in `contracts/internal.md` (Media section): `ffmpeg.js` (`extractAudio`, `MediaError`), `transcribe.js` (`transcribeClip` via injected `ai.transcribe`), `store.js` (`saveBody`, `removeFile`, `sweepDir`), with offline `*.test.js` next to them. Zero npm deps, Node 24 ESM, `execFile` only (never a shell).

## Done
- `server/media/ffmpeg.js` — `extractAudio(inPath, outPath, {maxSeconds=240}) -> {path, duration_s, bytes}` (+ `truncated:true` only when truncated): probes input with ffprobe (no streams/garbage/missing file -> `bad_media`; streams but no audio -> `no_audio`; known duration > cap+0.1s -> `too_long`), verifies encoders via `ffmpeg -encoders` (libopus preferred, native opus, then libmp3lame; `.mp3` output -> libmp3lame; missing binary/encoder -> `ffmpeg_missing`), runs `ffmpeg -nostdin -y -hide_banner -i in -vn -ac 1 -ar 16000 -t <cap> -c:a <codec> -b:a 32k [-f ogg|mp3] out` with a 30s timeout (SIGKILL), deletes partial output on failure, chmods output 0600. `duration_s` is probed from the OUTPUT file (fallback: last `time=` in ffmpeg stderr) — input duration headers are never trusted (piped/MediaRecorder webm has none).
- `server/media/store.js` — `saveBody(req, {dir, maxBytes=25MiB, allowedTypes=<game-api list>}) -> {filePath, bytes, contentType, ext}`: base content type (strip `;codecs=...`, lowercased) validated against `allowedTypes` (415), `Content-Length` checked up front (413 / 400 for 0), then streamed to `<dir>/<crypto.randomUUID()><ext>` mode 0600 with a running byte counter (413 + partial deleted + request aborted); empty body -> 400. Plain `Error`s carry `.status`/`.code` (`payload_too_large`, `unsupported_media_type`, `validation_failed`). Ext map: webm->`.webm`, mp4->`.mp4`, ogg->`.ogg`, wav/x-wav->`.wav`, mpeg/mp3->`.mp3`, fallback = sanitised subtype. `removeFile` never throws; `sweepDir(dir, maxAgeMs)` deletes old top-level files only (ignores dirs/errors, returns count).
- `server/media/transcribe.js` — `transcribeClip({ai, filePath, prompt}) -> {text, word_count, latency_ms}`: calls injected `ai.transcribe({filePath, prompt})`; default prompt asks for a verbatim transcript keeping filler words (um, uh, like), repetitions, hesitations and false starts. Text trimmed; `latency_ms` from the ai result when present, else measured.
- Tests (26, all offline): `ffmpeg.test.js` generates its own media with `ffmpeg -f lavfi` (1s wav, audio-only webm, piped webm with NO duration header, video+audio webm via testsrc+libvpx-vp9, video-only webm, garbage bytes, missing file, 3s-vs-1s too_long, truncated+marked, mp3 output, missing binary); `store.test.js` uses a real `node:http` server on a random port (200 success + 0600 + `;codecs=` stripping, 415, 413 via Content-Length, 413 via chunked running counter, 400 empty ×2) plus `removeFile`/`sweepDir`; `transcribe.test.js` uses an inline fake ai (no import from `server/lib`).

## Test command and result
```
node --test "server/media/*.test.js"
ℹ tests 26 · suites 4 · pass 26 · fail 0
```
(Only media tests run per assignment; full `npm test` belongs to the integrator's end-to-end pass.)

## In progress
Nothing.

## Decisions (and why)
- **Duration from output, not input**: MediaRecorder webm often has no duration header (ffprobe reports no format duration — reproduced in tests with a piped webm). Input duration is used only to reject `too_long` when it is *known* and clearly exceeds the cap (> cap+0.1s; 0.1s tolerance because a 1s webm reports 1.008s). Unknown input duration -> ffmpeg `-t` truncates and the result is marked `truncated:true` (extra field only in that case, so the normal `{path,duration_s,bytes}` shape is unchanged).
- **Abort on 413/415**: for a real HTTP socket the request destroy is deferred ~100ms (unref'd) so the caller's 413/415 response can still be written — destroying an `IncomingMessage` kills the socket and the client would never see the status. In-memory/mock streams (no socket) are destroyed immediately. Partial files are always deleted synchronously either way.
- **Encoder choice**: `libopus` verified present in this environment's ffmpeg 6.1 (`-encoders` parsed once and cached per binary path); `.mp3` outputs and libopus-less builds fall back to `libmp3lame`; an explicit `-f ogg|mp3` is passed unless the caller asked for `.webm`. Extra options `ffmpegPath`/`ffprobePath`/`timeoutMs` are accepted (defaults `ffmpeg`/`ffprobe`/30000) so tests can simulate a missing binary.
- **`MediaError`** carries `.code` plus a sensible `.status` (no_audio/bad_media 422, too_long 413, ffmpeg_missing 500) — the contract only fixes `.code`.
- `saveBody` defaults `maxBytes`/`allowedTypes` to the game-api values (25 MiB; the 8 allowed clip mimes) when the caller omits them; `sweepDir` is non-recursive (temp media dir is flat; directories are ignored per contract).

## Requests to others
- **game**: wire defaults as `extractAudio(clipPath, \`<clip>.audio.ogg\`)` with a `.ogg` (or `.mp3`) output path; check `result.truncated` if you want to reject/flag capped clips; treat `MediaError.code` (`no_audio`/`bad_media`/`too_long`/`ffmpeg_missing`) as the user-facing classification. `saveBody` errors already carry `.status`/`.code` matching `contracts/game-api.md`.
- **ai-client**: `transcribeClip` expects `ai.transcribe({filePath, prompt}) -> {text, latency_ms?, ...}` per `contracts/internal.md`; it does not import `server/lib/**`.

## Next
- Integrator: merge PR, run full `npm test` end-to-end.
