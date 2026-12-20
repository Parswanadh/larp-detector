# hof-media — Hall of Fame photo pipeline

## Goal
`server/hof/photo.js`: hostile uploaded bytes → safe 512×512 JPEG
(magic-byte sniff, polyglot/bomb/animated guards, ffprobe-before-decode,
hardened ffmpeg re-encode with EXIF strip) per PRD-HALL-OF-FAME §6/§9/§14 AC4,
plus offline tests, fuzz harness, benchmark, docs.

## Done
- `server/hof/photo.js` — `processPhoto` / `PhotoError` (codes
  `too_large|empty|bad_type|bad_dimensions|decode_failed|animated|timeout|busy`),
  `sniffImageType`, `MAX_BYTES=400*1024` (overridable), `photoLimiterStats`.
  Pipeline: size cap → sniff (JPEG/PNG/WebP) → polyglot scan (reject) →
  animated pre-scan (APNG acTL / WebP ANIM/VP8X) → IHDR/SOF dimension
  pre-check → limiter (2 running + 8 queued else `busy`) → 0700 temp dir /
  0600 files (finally-cleanup) → ffprobe `-protocol_whitelist file`
  (3 s) validates 1 main stream (attached_pic thumbnails excluded),
  codec ∈ {mjpeg,png,webp}, 64–4096 px, ≤16 MP, ≤1 frame → ffmpeg (5 s)
  `-err_detect explode -fflags +bitexact -protocol_whitelist file -nostdin
  -threads 1 -map 0:v:0`, centre-crop+scale 512 lanczos, q≈80 mjpeg,
  `-map_metadata -1 -flags:v +bitexact` (EXIF/GPS stripped, default
  autorotate honoured first) → sha256 of output. execFile argv only.
- `server/hof/photo.test.js` — 16 tests, offline lavfi/PPM fixtures.
- `qa/hof/media/fuzz.mjs` (args-only seeded fuzzer) + `qa/hof/media/bench.mjs`
  (runtime-generated ~300 KB fixture; no binary images committed).
- `docs/HOF-PHOTO.md` — API, pipeline, error codes, guarantees, limits,
  benchmark, rejection matrix.

## In progress
- Nothing. PR: https://github.com/Parswanadh/larp-detector/pull/62 (feat/hof-media → main, not merged).

## Numbers (real)
- Tests: `env -u OPENAI_API_KEY node --test server/hof/photo.test.js`
  → **16 pass / 0 fail** (~6.5 s). Full `npm test`: see PR (≥646 expected).
- Bench (`qa/hof/media/bench.mjs --n=30`, 328,504-byte 1280×960 JPEG):
  **p50 177.3 ms, p90 213.7 ms** (PRD target ≤800 ms), min 154.5 / mean 186.5 /
  max 265.8; output 51,225 bytes; parent RSS +5.4 MB over run; ffmpeg child
  peak RSS **54.4 MB** (`/usr/bin/time -v`, single representative encode).
- Fuzz (`qa/hof/media/fuzz.mjs`, 300 iters seed 1234): **PASS** —
  ok 64, bad_type 82, decode_failed 149, bad_dimensions 5; max call 251 ms;
  no crash/hang/leaked temp dirs; limiter drained.
- Rejection matrix: svg/html/pdf/zip/gif/bmp/heic/tiff/random → bad_type;
  6 polyglot variants → bad_type; anim WebP/APNG → animated, GIF → bad_type;
  63×63 / 5000-wide / 60000×60000-bomb → bad_dimensions; truncated → decode_failed;
  1 MB → too_large; 0 B → empty; hung ffmpeg/probe → timeout + cleanup;
  11 parallel → 10 ok + 1 busy.

## Decisions (and why)
- **Polyglots: reject, don't strip.** Re-encode would neutralise trailing
  data, but a second container is hostile intent; markers are long enough
  that false positives over ≤400 KB are negligible.
- **Animated/bomb checks before ffprobe, on raw bytes.** ffprobe reports
  animated WebP as 0×0 and a 60000×60000 IHDR as 0×0 on ffmpeg 6.1, so
  acTL/ANIM pre-scan + IHDR/SOF pre-check are what classify them
  `animated`/`bad_dimensions` without decoding.
- **`-err_detect explode`** on encode: truncated JPEGs otherwise decode
  with exit 0 and a partial picture; explode makes them `decode_failed`.
- **Autorotate via ffmpeg default** (no explicit `-autorotate` flag:
  ffmpeg 6.1 misparses it in the probe position; default is on and the
  pixel test pins it). `-map 0:v:0` + attached_pic exclusion keeps real
  camera JPEGs with EXIF thumbnails working.
- **`busy` is an extra code** beyond the PRD list (spec'd by the task for
  the limiter); `PhotoError.status` maps busy→503, timeout→504, etc.
- **16 MP = 4096×4096 px exactly** so the pixel cap and side caps agree.
- Output sanity cap 1 MiB (reject as decode_failed): q80 512² is
  typically 20–80 KB (measured 51 KB; pathological noise ~170 KB).

## Requests to others
- `hof-server`: import `{ processPhoto, PhotoError }` from `./photo.js`;
  you own writing `jpeg` to `data/hof/photos/<sha256>.jpg`, serving
  approved-only with nosniff, and the ≤3-uploads-per-entry / rate caps.
  `busy` (503) / `timeout` (504) map naturally from `PhotoError.status`.
  No filename is accepted by design — pass raw body bytes only.
- `integrator`: none blocking. Note ffmpeg 6.1 quirks above if the CI
  ffmpeg ever changes (autorotate default, `-err_detect explode`).

## Next
- Optional: surface `photoLimiterStats()` in the hof health counters;
  re-run `bench.mjs` on the venue machine before launch.
