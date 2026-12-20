# Hall of Fame photo pipeline (`server/hof/photo.js`)

Owner: `hof-media` · Contract: `docs/PRD-HALL-OF-FAME.md` §6 (photo endpoint), §9
(server-side image handling), §14 AC4 · Tests: `server/hof/photo.test.js` ·
Harnesses: `qa/hof/media/fuzz.mjs`, `qa/hof/media/bench.mjs` (both args-only,
offline; fixtures are generated at runtime with ffmpeg `lavfi` — no binary
image is committed to the repo, and no real person's photo appears anywhere).

## API

```js
import { processPhoto, PhotoError, MAX_BYTES, sniffImageType } from './photo.js';

const { jpeg, sha256, width, height, bytes } =
  await processPhoto(buffer, opts?);
// => { jpeg: Buffer (512x512 JPEG), sha256: hex string of the OUTPUT jpeg,
//      width: 512, height: 512, bytes: jpeg.length }
```

- `processPhoto(input, opts?)` — `input` is raw photo bytes
  (`Buffer`/`Uint8Array`/`ArrayBuffer`); there is deliberately **no filename
  parameter**, so no user input can ever reach a filesystem path. The caller
  (`hof-server`) writes `jpeg` itself, e.g. under `data/hof/photos/<sha256>.jpg`,
  and serves it only for approved entries with `nosniff` (§9).
- `class PhotoError extends Error { code, status }` — rejection codes below.
- `sniffImageType(buf) -> 'jpeg' | 'png' | 'webp' | null` — magic bytes only.
- `MAX_BYTES = 400 * 1024` (default input cap; overridable per call).
- `photoLimiterStats() -> {active, queued, maxConcurrent, maxQueue}` —
  introspection for health surfacing/tests.

Options (`opts`, all optional): `maxBytes`, `ffmpegPath`/`ffprobePath`,
`probeTimeoutMs` (3000), `encodeTimeoutMs` (5000), `timeoutMs` (overrides
both), `tmpDir` (parent for the temp dir, default `os.tmpdir()`),
`jpegQuality` (mjpeg `-q:v`, default 3 ≈ q80), `maxConcurrent` (2),
`maxQueue` (8), and `execFileFn`/`spawnFn` (test injection:
`(file, args, options) => Promise<{stdout, stderr}>`).

## Pipeline (order matters)

1. **Size cap before anything** — `0` bytes → `empty`; `> maxBytes`
   (default 400 KB) → `too_large`. No sniffing, disk, or processes yet.
2. **Magic-byte sniff** — JPEG (`FF D8 FF`), PNG signature, or
   `RIFF…WEBP` only. SVG/GIF/BMP/TIFF/HEIC/PDF/HTML and anything else →
   `bad_type`, whatever any claimed `Content-Type` said.
3. **Polyglot scan → reject** — the whole buffer is scanned for
   `<script`, `<svg`, `<html` (case-insensitive), `%PDF`, `GIF8`, and
   `PK\x03\x04`. Any hit → `bad_type`. Decision: *reject, don't strip*.
   Re-encoding alone would neutralise trailing data, but a second
   container inside an "image" is hostile intent; the shortest markers
   (4 bytes) have a negligible false-positive rate in compressed data
   (<~1e-4 over 400 KB), and door-camera photos never contain them.
4. **Animated pre-scan (no decode)** — PNG `acTL` chunk (APNG) and WebP
   `ANIM`/`ANMF` chunks or the VP8X animation flag → `animated`. This runs
   before ffprobe because ffprobe reports animated WebP as `width=0` and
   APNG under its own codec name, neither of which classifies alone.
5. **Header-dimension pre-check (no decode)** — PNG IHDR and JPEG SOF
   dimensions are read from raw bytes; `>4096` either side, `<64` either
   side, or `>16 MP` (`>4096×4096` px) → `bad_dimensions`. A bomb header
   claiming 60000×60000 dies here without reaching a decoder (ffprobe
   alone would report it as 0×0 on this ffmpeg build).
6. **Concurrency gate** — at most 2 encodes in flight, at most 8 queued;
   beyond that the call rejects immediately with `busy` (no disk touched).
7. **Temp file** — per-call dir via `mkdtemp` under `tmpDir` (created
   `0700`, files `0600` with `wx`, random-UUID names, extension from the
   sniffed kind). Removed in `finally` on success, error, and timeout.
8. **ffprobe validation before decoding** — `-protocol_whitelist file`,
   exactly 1 *main* video stream (EXIF `attached_pic` thumbnails on camera
   JPEGs are excluded from the count and never selected), codec ∈
   {mjpeg, png, webp} (`apng` → `animated`), width/height within
   [64, 4096] and ≤16 MP, `nb_frames ≤ 1`. Hard 3 s timeout, `SIGKILL`.
9. **ffmpeg re-encode** — `-err_detect explode` (truncated/corrupt input
   fails instead of silently yielding a partial picture),
   `-protocol_whitelist file`, `-nostdin`, `-fflags +bitexact`,
   `-map 0:v:0`, centre-crop-to-square + `scale=512:512:flags=lanczos` +
   `format=yuvj420p`, `-frames:v 1`, `-c:v mjpeg -q:v 3` (≈q80),
   `-threads 1`, `-map_metadata -1 -flags:v +bitexact`. Hard 5 s timeout,
   `SIGKILL`. EXIF orientation is honoured by ffmpeg's default autorotate
   (applied to the decoded frame before the filter chain), *then*
   discarded with all other metadata — the output carries no EXIF/GPS/ICC.
10. **Output check** — must be a non-empty JPEG whose SOF says 512×512
    (≤1 MiB sanity bound; typical output is 20–80 KB). `sha256` is taken
    over the output bytes. The limiter slot and temp dir are always
    released/cleaned in `finally`.

Every ffmpeg/ffprobe invocation uses `execFile` with an argument array —
never a shell string — mirroring `server/media/ffmpeg.js`. The
`-protocol_whitelist file` hardening is the SEC-01 lesson from
`docs/SECURITY-REVIEW.md`: an uploaded playlist must never make ffmpeg
fetch `http://…` (SSRF) or read arbitrary local paths.

## Error codes

| code | status | meaning |
|---|---|---|
| `too_large` | 413 | input exceeds `maxBytes` (default 400 KB) |
| `empty` | 400 | zero-byte input |
| `bad_type` | 415 | magic bytes not JPEG/PNG/WebP; non-buffer input; polyglot marker; no/multiple picture streams; unsupported codec |
| `bad_dimensions` | 422 | side <64 or >4096, or >16 MP — header check or ffprobe, before decode |
| `decode_failed` | 422 | probe/encode failure, truncated/corrupt image, missing ffmpeg/ffprobe binary, unexpected output |
| `animated` | 422 | APNG/WebP animation or `nb_frames > 1` (GIF is `bad_type` at sniff) |
| `timeout` | 504 | ffprobe (3 s) or ffmpeg (5 s) exceeded its budget and was killed |
| `busy` | 503 | limiter full: 2 running + 8 queued already |

Messages are generic and contain no paths, bytes, or user input; the
original error is attached as `cause` for server-side logging.

## Guarantees

- Output is always a single-frame 512×512 baseline JPEG, q≈80, with
  **no EXIF/GPS/ICC/metadata** (`-map_metadata -1`, bitexact); sha256 of
  the output is returned for content-hash storage names.
- EXIF-rotated photos come out upright (autorotate before stripping;
  pinned by a pixel test: orientation-6 stored left-red/right-blue
  becomes top-red/bottom-blue).
- Re-encode is deterministic for identical input (bitexact + 1 thread):
  same bytes in → same sha256 out (tested).
- No face detection, no ML, no network, no AI service ever sees the photo.
- Temp dirs/files are cleaned on every path (success/error/timeout/busy
  never touches disk); limiter slots drain to zero (tested).

## Limits

| limit | value |
|---|---|
| input bytes | ≤ 400 KB (`MAX_BYTES`, per-call override) |
| input types | JPEG / PNG / still WebP (magic bytes) |
| dimensions | 64–4096 px per side, ≤ 4096×4096 px (16 MP) |
| frames | exactly 1 (animated WebP/APNG/GIF rejected) |
| probe / encode timeout | 3 s / 5 s, `SIGKILL` on expiry |
| concurrency | 2 running + 8 queued, then `busy` |
| output | 512×512 JPEG q≈80; typical 20–80 KB (pathological noise ~170 KB; 1 MiB hard sanity cap) |
| threads / memory | `-threads 1`; encode child peak RSS ≈ 54 MB (below) |

## Benchmark (real, this machine, shared with other agents)

Command: `env -u OPENAI_API_KEY node qa/hof/media/bench.mjs --n=30`
(fixture regenerated each run: `testsrc2` 1280×960 + mild `noise`, q4;
header/trailing bytes checked against the 400 KB cap by construction).

```
fixture: 1280x960 JPEG noise alls=14 bytes=328504 (320.8 KiB)
n=30 sequential processPhoto (probe+encode, 512x512 q80)
p50 ms=177.3
p90 ms=213.7
min ms=154.5 mean ms=186.5 max ms=265.8
output bytes=51225 sha256=aca02973a5855b7f37e00003680db15cca101b3670e434b8862633bc05bebbe7
parent rss before MB=52.5 after MB=57.9 delta MB=5.4
encode child peak rss MB=54.4 (time -v, single representative encode)
```

PRD §10 target for photo upload+re-encode is **≤ 800 ms**: measured
p50 **177 ms** / p90 **214 ms** — ~4× headroom even on a machine shared
by ~9 agents. Percentiles are nearest-rank over n=30 sequential calls
after 3 warmups. Parent RSS grew 5.4 MB over the run (allocator
retention; results were not retained). The encode *child* (ffmpeg,
`-threads 1`) peaked at **54.4 MB** RSS for one representative encode
via `/usr/bin/time -v`; with the limiter at 2 concurrent encodes the
worst-case child footprint is ~110 MB plus the parent process.

## Rejection matrix (tested)

`server/hof/photo.test.js` (16 tests) covers: valid JPEG/PNG/WebP →
512² JPEG without EXIF/GPS bytes (byte scan + ffprobe); EXIF-rotated
upright (pixel assertions); 1 MB → `too_large`; 0 bytes → `empty`;
random bytes, SVG, HTML, PDF, ZIP, GIF, BMP, HEIC, TIFF → `bad_type`;
JPEG/PNG + `<script`/`%PDF`/`PK\x03\x04`/`GIF8`/`<svg`/`<html`
polyglots → `bad_type`; truncated JPEG/PNG → `decode_failed`;
60000×60000 PNG bomb header, 5000-px-wide PNG, 63×63 PNG →
`bad_dimensions`; animated WebP/APNG → `animated`, GIF → `bad_type`;
hung ffmpeg (fake binary, real kill) and hung probe (injected spawn) →
`timeout` with temp cleanup; missing binary → `decode_failed`;
filename-shaped opts ignored (no traversal file); 11 parallel calls →
10 succeed + exactly 1 `busy`, limiter drained; sha256 stability.

Fuzz (`node qa/hof/media/fuzz.mjs`, default 300 iterations, seed 1234):
bit flips, truncations, header splices, marker appends, header-byte
overwrites over generated JPEG/PNG/WebP bases — **PASS**: outcomes
`ok 64, bad_type 82, decode_failed 149, bad_dimensions 5`, max call
251 ms, no crash/hang/leaked temp dir, limiter drained. Re-run anytime
with `--iterations=` / `--seed=`; exit code is non-zero on any failure.
