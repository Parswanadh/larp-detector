# status/hof-city

## Goal
Hall of Fame explorable night city (PRD §5/§6/§10, AC5) in fork worktree
`frontend-wt/hof-city` (branch `larp-hof-city`, local only) + QA harness/docs here.

## Done
- Fork: logic.ts, textures.ts, HofCity3D.tsx, HallOfFamePage.tsx+hof.css;
  App.tsx lazy route `/hall-of-fame`+`/hall`, `?topic=` banner; Landing link.
  5 local commits: e79627e, 9a6e230, 466d7a2, 989c22f, eb52728 (base c75c9c3).
- Our repo: qa/hof-city/{fake-hof.mjs (300 seeded, PNG encoder, hostile names),
  run.mjs, thresholds.json, logic.ts mirror, logic.test.mjs}, docs/frontend/HOF-CITY.md.
- Dist built at /tmp/opencode/hof-city/dist from eb52728 (bundle: HoF chunk 31.4kB/11.0kB gz).

## Verified (real — commit 989c22f build, before pause)
- Playwright swiftshader screenshots READ (1280/768/380: first view, districts,
  search, list 300 rows, detail+ScoreRing+Beat button, lite, empty, error).
- fps median 59.9 swiftshader (relative only), p95 16.8ms; renderer.info
  235 calls/3416 tris/97 textures; heap flat after 5 navs; CSP 0.
- Unit tests 7/7 (`node --experimental-strip-types --test qa/hof-city/logic.test.mjs`).
- QA: PASS except fake-missing-/api/health 404 console errors (fixed in fake, unverified).

## NOT verified / gaps (paused by integrator — machine time to core game)
- eb52728 build NOT browser-verified (plaza skyline, settled slow-probe, mobile
  nav row, table wrap, avatar hair fixes unproven). Rerun run.mjs before merge.
- Real-GPU/phone perf NOT verified. WebGL-off context run pending.
- 3D billboard click, Beat navigation E2E, polling pulse, Find-me, sound: unexercised.

## Numbers
Swiftshader fps median 59.9 (software renderer, relative budget; synthetically
capped rAF — treat as smoke signal, not AC5 proof). HoF chunk 11.0 kB gz.
First board: limit 100 then cursor-merged to 300 in QA.

## Requests
- Integrator: when machine time frees, rerun qa/hof-city/run.mjs on eb52728,
  read shots, then merge fork branch larp-hof-city via usual integration.
- hof-server: confirm real API base/paths match PRD §6 fakes.

## Next
Resume: rerun QA → fix visual findings → WebGL-off run → final dist → hand to integrator.
