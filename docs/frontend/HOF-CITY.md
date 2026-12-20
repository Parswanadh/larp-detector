# Hall of Fame City (hof-city) — paused mid-verification

Status: PAUSED by integrator priority change (core game gets machine time).
Fork commits are LOCAL ONLY in `/home/parshu/projects/frontend-wt/hof-city`
(branch `larp-hof-city`); never pushed. Our-repo PR carries QA harness + docs.

## What was built (fork, branch larp-hof-city)
- `client/src/city/logic.ts` — pure logic: rank→district, LRU(64), camera stops,
  search/filter, avatar-seed determinism, cursor merge (strip-types compatible).
- `client/src/city/textures.ts` — procedural avatars, billboard/poster/building/
  blimp canvas textures (no real-person photos anywhere).
- `client/src/city/HofCity3D.tsx` — R3F avenue: Skyline Tower (1–3, crowns,
  spotlights), Downtown facades (4–25), Midtown walls/posters (26–100), Alley
  graffiti wall (newest 20), Outer Blocks windows, blimp cycling #1, rain,
  instanced traffic (26), steam, fog, wet road + glow pools, DEMO ribbons.
  Instancing for buildings/cars/windows; dpr [1,1.5]; no shadows; frameloop
  paused when tab hidden or detail open; textures disposed on unmount/eviction.
- `client/src/pages/HallOfFame/HallOfFamePage.tsx` + `hof.css` — route
  `/hall-of-fame` (alias `/hall`), lazy chunk; board switcher, name search
  fly-to, Find-me (`?entry=` / `larp.hof.owner.*`), 30 s polling with Alley
  pulse toast, focus-trapped detail card (ScoreRing reuse, Esc, Beat-this-score
  → `/?topic=` banner on landing, share link), sound off-by-default hum toggle,
  lite mode (WebGL probe / context-lost / settled slow-probe / `?lite=1`;
  CSS-parallax skyline + card grids, transforms via CSS vars, no inline styles),
  accessible List view (300/300 rows in QA), loading/empty/error states.
- Hook-up only: `App.tsx` lazy route + `?topic=` banner; one Hall-of-Fame link
  in `Landing.tsx`.

## Fork commits (local, branch larp-hof-city, base c75c9c3)
e79627e feat · 9a6e230 fix typing · 466d7a2 fix strip-types LRU ·
989c22f fix framing/boards · eb52728 fix plaza/probe/mobile (latest)

## Verified (real, before pause — on commit 989c22f build)
Playwright swiftshader (`qa/hof-city/run.mjs`, fake backend :8833, 300 seeded
entries incl. hostile names): screenshots READ at 1280/768/380 for first view,
each district, search, list, detail, lite, empty, error.
- fps median (swiftshader rAF) 59.9, p95 16.8 ms — RELATIVE budget only.
- renderer.info: 235 calls, 3416 tris, 97 textures; heap flat over 5 navigations.
- Bundle: HallOfFame chunk 31.4 kB / 11.0 kB gz (Three in shared main chunk).
- Unit tests: `node --experimental-strip-types --test qa/hof-city/logic.test.mjs` → 7/7.
- CSP violations 0; hostile `<img onerror>` name rendered as text.
- QA run: PASS except console 404s from game APIs on the fake (fake lacked
  /api/health; added after — NOT re-verified).

## NOT verified (gaps — read this before merging the fork branch)
- Latest fork commit eb52728 + its dist (/tmp/opencode/hof-city/dist) were built
  but NOT browser-verified (paused before rerun). Plaza/slow-probe/mobile fixes
  above are unproven visually; rerun `qa/hof-city/run.mjs` first.
- Real-GPU / real-phone performance NOT verified (swiftshader only).
- WebGL-off Chromium context not yet run (spec item; lite tested via ?lite=1).
- Click-on-billboard in 3D not exercised by QA (detail opened via list/search);
  Beat-this-score navigation not click-tested end-to-end.
- Polling new-entry pulse, Find-me fly, sound toggle: implemented, not exercised.
- Photos in 3D billboards: fake PNG encoder fixed mid-run; texture path unverified.

## How to run QA
```
# build fork from a copy outside home (see docs/FRONTEND-HOSTING.md gotcha):
git -C /home/parshu/projects/frontend-wt/hof-city archive HEAD | tar -x -C /tmp/opencode/hof-city/src
cp -al /home/parshu/projects/frontend-wt/hof-city/node_modules /tmp/opencode/hof-city/src/node_modules
flock -w 900 /tmp/opencode/heavy.lock env NODE_OPTIONS=--max-old-space-size=1536 \
  bash ops/frontend.sh build --src /tmp/opencode/hof-city/src --out /tmp/opencode/hof-city/dist
node qa/hof-city/fake-hof.mjs 8833 /tmp/opencode/hof-city/dist &
flock -w 900 /tmp/opencode/heavy.lock node qa/hof-city/run.mjs http://localhost:8833 /tmp/opencode/hof-city/shots /tmp/opencode/hof-city/dist
node --experimental-strip-types --test qa/hof-city/logic.test.mjs
```
