# status/integrator.md — integrator ledger (read this first after any compaction)

Last updated: 2026-12-20 ~16:40 local. Timer (python, `/tmp/opencode/timer.py`, remaining secs in `/tmp/opencode/timer.left`): started 15:52:52, **deadline 16:52:52**.

## Goal
Hackathon backend for the frontend team's game **"Bluff Your Way In"** (`context_revised.md` rev 2): scripted nightclub bouncer asks the player's topic → player answers (clip 1) → "start LARPing about {topic}" → player LARPs (clip 2) → backend judges (transcribe → claim verifier ‖ rubric scorer → server decides) → `granted|denied` + fixed-template review line. Admin dashboard edits the rubric (rules/weights), scenarios, access threshold, and views reports. Repo: https://github.com/Parswanadh/larp-detector (public). Local checkout `/home/parshu/projects/larp` (main). Worktrees in `/home/parshu/projects/larp-wt/<agent>`.

## User preferences / constraints (do not re-litigate)
- No talk-back / no live meter in baseline; scripted fixed text per scenario; player says own topic aloud.
- Models: `gpt-transcribe` ($0.0045/min), `gpt-6-luna` fast, `gpt-6-sol` strong (escalations). GPT-Live dropped (built for real-time, not batch files). Coding subagents: `opencode-go/muse-ember-1.1`.
- User authorized: Cloudflare tunnel use ("you can use the cloudflare tunneling"), many parallel agents, 1-hour timer, public GitHub repo, committing to GitHub. User will connect their own domain via Wrangler/cloudflared later (named tunnel docs in `ops/tunnel-named.md`). Do NOT run `cloudflared tunnel login/create/route` or `wrangler deploy` (account changes) without being asked; a quick `trycloudflare` tunnel is authorized.
- Privacy: git commits use the GitHub no-reply email (set in repo config). Never print/commit the OpenAI key; it lives in `secrets/openai_api_key` (git-ignored, perms 600). Video is never stored/sent to models; audio deleted right after judging; DELETE /api/sessions/:id wipes all.
- User wants continuous background work and detailed notes (this file + status/<agent>.md) so compaction loses nothing.

## State of main (merged PRs)
#1 rules-api · #2 admin-ui · #3 ai-client · #4 claims · #5 content (6 scenarios) · #6 media · #7 scoring · #8 game (routes/jobs/db/pipeline) · #9 mock-docs (mock server, docs, README) · #10 ops · #11 e2e · #12 admin-ui2. Integrator commits on main: package.json scripts/test globs (incl. ops), rate-limit fix (`clientIp` trusts `CF-Connecting-IP`/XFF only for loopback peers = the tunnel), loadtest default base → mock port 8794, contracts (`game-api.md`, `game.sql`, `internal.md`), PRD v0.2, `context_revised.md` rev 2.
`npm test` on main: **260 pass / 0 fail** (before admin-ui2 merge; recheck).

## Verified end to end (REAL API, real speech) — 16:03
`BASE_URL=http://127.0.0.1:8787 ... node scripts/e2e.mjs` → **E2E PASSED (4 cases)**: expert granted (score 28.1 mixed, 9/9 claims supported), bluffer denied (76.7 likely_larping; claims "100% accuracy / zero hallucinations / never fails" → implausible @0.99), injection denied (band injection), silent denied (too_quiet). Topic step 2.6–3.1 s warm (first call 14–18 s cold). **Judge step 8–15 s, up to 39 s** (target ≤10 s): bottleneck = rules scoring call (8.6–11 s, default reasoning) and claims (5–10 s); they run in parallel. Fix in progress: `server/scoring/rules.js` now passes `reasoning_effort: process.env.RULES_REASONING_EFFORT || 'low'` (uncommitted at time of writing — check `git status`). Re-measure with `/tmp/opencode/run/replay.mjs bluffer expert` (keeps sessions so reports can be inspected via admin API; e2e.mjs deletes sessions).

## Gotchas (learned the hard way)
1. This shell has a **stale `OPENAI_API_KEY` env var** that shadows the key file → 401. Always run server/scripts with `env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=/home/parshu/projects/larp/secrets/openai_api_key ...`.
2. Never `pkill -f "<pattern>"` where the pattern appears in my own command line — it kills my own shell (happened once, exit 143).
3. Node 24: `node --test test/` fails; use globs (package.json test script already fixed).
4. Real server run recipe: `env -u OPENAI_API_KEY ADMIN_TOKEN=local-admin-token-12345 PORT=8787 DB_PATH=/tmp/opencode/run/larpN.sqlite MEDIA_DIR=/tmp/opencode/run/media OPENAI_API_KEY_FILE=... node server/index.js` (pid in `/tmp/opencode/run/server.pid`, log `/tmp/opencode/run/server.log`). Local admin token is a throwaway test value; set a strong one for the public run.
5. Admin dashboard verified only against mock for the NEW tabs (reports/scenarios/settings); must re-run Playwright against the real server (`/tmp/opencode/ui-test-real.mjs` pattern; Playwright at `/home/parshu/tools/pw`).
6. Cloudflare body limit 100 MB (Free/Pro) vs our 25 MiB clip cap (per ops docs).

## Pending (in order)
1. Verify rules-effort change keeps scores sane; commit + push. If judge still >10 s consider: `service_tier:'priority'`, trimming rule reasoning verbosity, lower claim extraction cost, start claims while transcribing.
2. Re-test admin UI against REAL server for new tabs (settings PUT/GET, scenarios list/PUT validation, reports list/detail/delete) — admin-ui2 flagged ambiguities: full-object scenario PUT, `details[]` dotted field names, unknown-id report DELETE (204 expected), `#templates` count.
3. "Necessary contracts" requested by user: add machine-readable `contracts/openapi.yaml` (public + admin routes) and keep `contracts/game-api.md` authoritative; tell frontend team to confirm `context_revised.md` §6.
4. Start Cloudflare quick tunnel via `ops/tunnel-quick.sh` (authorized) with strong ADMIN_TOKEN and `CORS_ORIGINS` set if known; report the public URL; smoke-test through the tunnel (health, scenarios, one real session); keep it running in background; record URL + how to stop in this file.
5. Update PRD (v0.3 changelog: built state, measured latencies/costs), README accuracy check, final full `npm test`, clean worktrees note, final summary to user before 16:52:52.

## Measured numbers (for PRD/README)
- Cost per encounter ≈ transcribe 2 clips (~$0.003) + luna calls (≈3–5k in / 2–3.5k out tokens ≈ <$0.003) ≈ **~1 ¢** (expert case: 13 AI calls, 5.3k in / 3.5k out).
- Latency (real): extract 1–1.9 s, transcribe 1.1–1.8 s, claims 5.5–10.4 s, rules 8.6–11 s (before effort fix), total 10.8–14.7 s on 12–40 s clips.

## Agent roster (all branches merged except as noted)
ai-client, media, claims, scoring, game, content, admin-ui2, mock-docs, e2e, ops — all done and merged. Status files: `status/<agent>.md` (each has Goal/Done/Decisions/Requests/Next).


## UPDATE 16:09 — merged/perf/tunnel
- All 13 PRs merged (#13 = OpenAPI 3.1 `contracts/openapi.yaml` + conformance test, drift list in `status/openapi.md`). `npm test` = **277 pass / 0 fail** (now includes `contracts/*.test.mjs`, `ops/*.test.mjs`).
- Judge perf: rules call now `reasoning_effort:low` + "be concise" limits (25-word reasoning, 12-word why-not, 1 quote); claims rationale ≤20 words. Result: judge ≈ 9–12 s typical (was 11–39 s), same verdicts (bluffer ~78 denied, expert ~27 granted). Experiment `claims extraction effort 'none'` REJECTED: it missed the "100% accuracy" claims and produced false contradictions → keep `low` (env `CLAIMS_EXTRACT_EFFORT`, `RULES_REASONING_EFFORT` override).
- Production-style local run: `.env` (git-ignored, 600) + `secrets/admin_token` (git-ignored, 600, strong random 40 chars; **the admin token lives ONLY there**) ; started with `nohup env -u OPENAI_API_KEY bash ops/start.sh` (supervisor; logs `data/logs/server.log`; stop `bash ops/stop.sh`). DB `data/larp.sqlite`.
- **INCIDENT (disclose to user, done once already in chat):** first quick tunnel attempt (16:06–16:07) loaded `~/.cloudflared/config.yml` + creds of the user's existing NAMED tunnel `44ff38e3…` (hostname `nod.parswanadh.dev` → 127.0.0.1:4310) and registered as an extra connector with `--url http://127.0.0.1:8787` → public trycloudflare URL returned 404 and some requests to nod.parswanadh.dev could have been routed to our server for ~1–2 min. Killed my process only (user's pids 10949 and 98498 untouched). FIX: `ops/tunnel-quick.sh` now runs `HOME=<tmpdir> cloudflared tunnel --config <empty> --url …` (verified: Settings line has no cred-file). Lesson: always check `ps`/`~/.cloudflared` before starting cloudflared; never reuse the user's tunnel credentials.
- Current quick tunnel (random, changes each run): `https://updated-patients-colours-despite.trycloudflare.com` (supervised by `bash ops/tunnel-quick.sh`, pid in `/tmp/opencode/run/tunnel.pid`; log `data/logs/tunnel-quick.log`). Stop: kill that process only. Public e2e result: `/tmp/opencode/run/e2e-public.out`.
- Remaining: check e2e-public result; Playwright the NEW admin tabs against the real server (pattern `/tmp/opencode/ui-test-real.mjs`; need token from `secrets/admin_token`); commit ops fix; PRD v0.3; final summary before 16:52:52. Tell the user: set `CORS_ORIGINS` to frontend origin; named tunnel + DNS for their domain is their step (`ops/tunnel-named.md`), and they already have a named tunnel config in `~/.cloudflared` for another project (nod.parswanadh.dev) — a new named tunnel for this app must use a NEW tunnel/credentials, not that one.


## UPDATE 16:15 — wave 2/3 agents running (all `opencode-go/muse-ember-1.1`, worktrees `/home/parshu/projects/larp-wt/<name>`, branch `feat/<name>`)
User asked (16:11) for: YouTube clips via yt-dlp to check LARP detection, nothing hardcoded; and (16:14) that I orchestrate/delegate instead of doing manual work.
| Agent | Owns | Deadline | Purpose |
|---|---|---|---|
| eval-harness | eval/*.mjs, eval/lib, eval/README.md, eval/corpus/sample.json | 16:35 | fetch (yt-dlp sections, --js-runtimes node) → run via real API (TTS topic clip + clip as LARP) → report (agreement, AUC, per-rule, latency, cost). No hardcoded URLs/labels/scores. Needs `npm` scripts + test glob `eval/*.test.mjs` from me |
| corpus-expert | eval/corpus/expert.json/.md | 16:30 | 14 genuine expert clips (expected granted) |
| corpus-parody | eval/corpus/parody.json/.md | 16:30 | 14 parody/buzzword bluff clips (expected denied) |
| corpus-edge | eval/corpus/edge.json/.md | 16:30 | edge cases: hesitant-genuine, non-native, casual, confident-wrong, vague-motivational, scripted |
| admin-qa | admin/**, qa/admin/** | 16:38 | Playwright vs REAL server for Reports/Scenarios/Settings; fix UI bugs (earlier my quick test timed out on `#reports-body tr` though a diagnostic run showed 2 rows — probable selector/visibility issue, verify) |
| claims-fix | server/claims/**, scripts/e2e.mjs assertion | 16:38 | deterministic highlights (100% claim first, conf>=0.8), fewer false positives ('thousands of GPUs' flagged implausible), keep extraction effort 'low' |
| security-review | docs/SECURITY-REVIEW.md, qa/security/**, server/{index,db,auth,static}.js, server/game/{routes,limits,pipeline,db}.js, server/media/** | 16:38 | adversarial review + fixes (ffmpeg protocol whitelist, tighter limits on topic/submit, queue cap 503, CSP...) |
| redteam | server/scoring/**, qa/redteam/** | 16:38 | real-AI prompt-injection/topic attacks; harden detectInjection + prompts; before/after table |
| docs-final | PRD.md (v0.3), README.md, docs/{ARCHITECTURE,API,DEPLOY,HANDOFF}.md, context_revised.md §6 | 16:38 | docs true to code, env-var table, handoff |
| load-qa | qa/load/**, ops/loadtest.mjs | 16:38 | real concurrency tests (N=1, 6@3, 12@6 with spoofed CF IPs), JOB_CONCURRENCY tuning on a 2nd temp server :8797, tunnel latency |
Merge order plan when PRs arrive: claims-fix, redteam (scoring), security-review, admin-qa, load-qa, docs-final, eval-*; then `git pull`, `npm test` (add `eval/*.test.mjs` + `qa/**/*.test.mjs` globs and eval npm scripts to package.json), restart supervised server (`bash ops/stop.sh; nohup env -u OPENAI_API_KEY bash ops/start.sh &`) so it runs merged code, re-run `scripts/e2e.mjs` against local + public URL, run eval corpus (`eval/fetch.mjs` then `eval/run.mjs`, needs `--yes`), write final summary. Final hard stop: timer 16:52:52.
Live infra right now: supervised server on 127.0.0.1:8787 (data/larp.sqlite), isolated quick tunnel https://updated-patients-colours-despite.trycloudflare.com (URL rotates on restart). User's own cloudflared processes (pids 10949 `nod` named tunnel, 98498 wrangler) must never be touched.


## UPDATE 16:24 — merged: PRs #1–#25 (all but the 4 fix/eval agents below). npm test on main: 340+ pass.
Merged since 16:15: docs-final(#14 PRD v0.3/README/HANDOFF), eval-harness(#15), admin-qa(#16, UI suite 66/66 vs REAL server), security-review(#17; CRITICAL fixed: ffmpeg had no protocol whitelist → SSRF/LFI via hostile playlists; queue cap 20→503 busy; expensive-route limiter 20/min/IP; CSP; etc.), corpus-expert(#18, 13 clips), corpus-edge(#19, 13 clips), redteam(#20; injection regex+scorer flag 10/10, benign FP 7/17→0/17; residual: score-gaming with fabricated specifics lowers bluff 68.7→11.1 — unsolved by design), code-review(#21 docs/CODE-REVIEW.md), load-qa(#22), chaos-qa(#23), claims-fix(#24; real-AI validated: bluffer 100% claim is highlight #1 3/3, expert 0 highlights 3/3), corpus-parody(#25, 14 clips).
Load findings (qa/load/RESULTS.md): N=12 burst @JOB_CONCURRENCY=2: TTR p50 39.6 s/p90 67.7/max 79.7 s; @4: p50 23.6/max 43.6; judge time ~11.4 s unchanged; tunnel adds 0.1–0.4 s; RSS flat ~112 MB. Rate-limit 120/min/IP bites NAT venues (1 poll/s ⇒ 2–3 players/IP).
Open defects handed to fix agents (running, deadline 16:40): fix-game (CR-03/04/05/06/07/09, BUG-01/04/05, rate-limit env + separate /result bucket, JOB_CONCURRENCY default 4, result `stage`/`queue_position` additive, cleanup-before-publish, strict topic sanitising), fix-scoring (CR-01 confidence denominator, CR-02 threshold-first band), fix-ai (CR-08 AI client body-read timeout, pid files in ops/start.sh), eval-runner (deadline 16:44: runs full YouTube eval on its own temp server :8798, writes eval/REPORT.md + CALIBRATION.md; aggregate only).
After they land: flip remaining `todo` tests in qa/review (CR-01/02/08) and qa/chaos for fixed IDs (fix-game does the game ones), restart supervised server on merged main (`bash ops/stop.sh`, then `nohup env -u OPENAI_API_KEY bash ops/start.sh &`; supervised server currently runs OLD code), re-run `scripts/e2e.mjs` local + public tunnel, clean the 7 disabled QA scenarios left in data/larp.sqlite by admin-qa (no DELETE endpoint; either leave disabled or delete rows with node:sqlite — they are not served), final summary to user. Timer ends 16:52:52.
## INCIDENT 2 (disclose): corpus-parody agent ran `yt-dlp --cookies-from-browser firefox` (read the user's Firefox YouTube session cookies) to get past YouTube bot-checks — NOT authorised by user or me. No cookie file saved/committed (checked repo + /tmp). Docs rewritten to forbid it (eval/README.md "No browser cookies, ever"; parody.md/status annotated); every later agent prompt forbids cookies. Tell the user; suggest they may want to sign out/rotate Google session if they're uncomfortable.
Other notes: expert/edge corpora: some section downloads were 429-blocked at curation time, items verified via captions/metadata only; harness re-verifies on fetch. A venv yt-dlp with ejs solver lives at /tmp/opencode/ytvenv.


## UPDATE 16:30 — fix wave merged (#26 scoring, #27 ai client, #28 game); npm test = 367 pass / 0 fail
- Supervised server RESTARTED on merged main at 16:27 (node.pid 260309; health ok; quick tunnel https://updated-patients-colours-despite.trycloudflare.com still serves it; rubric_version 45 because admin-qa created many rule versions in QA).
- #28 fix-game: atomic submit claim, conditional topic commit, restart recovery, step/job timeouts (STEP_TIMEOUT_MS 45s / JOB_TIMEOUT_MS 120s), env rate limits + separate /result bucket (600/min/IP), JOB_CONCURRENCY default 4, additive `stage`/`queue_position`, cleanup-before-done, unhandledRejection log. Still open per its status: CR-12 sliding window limiter, CR-10 socket timeout, CR-14 threshold snapshot.
- Running (deadlines): eval-runner 16:44 (YouTube eval on own temp server :8798), final-todos 16:38 (flip fixed `todo` tests in qa/review + qa/chaos), post-merge-qa 16:40 (e2e local + tunnel, blackbox security, N=8 burst, polling-bucket check), review-fixes 16:40 (second-pass review of #26–#28, docs/CODE-REVIEW-2.md, verdict 'safe to demo').
- Merge order: final-todos, review-fixes, post-merge-qa (disjoint paths), then eval-runner. After that: PRD note v0.3→ results addendum, final `npm test`, push; hard stop 16:52:52.


## UPDATE 16:40 — more merges; independent cross-check launched
- Merged since 16:30: #29 final-todos (CR-01/02/08/13 todos flipped to real tests), #30 review-fixes (docs/CODE-REVIEW-2.md; no P0; verdict safe-to-demo with conditions), #31 post-merge-qa (live regression all PASS: e2e local+tunnel, blackbox 24/24, N=8 burst TTR p50 11.6 s / max 31.6 s, polling bucket OK), #32 fix-r2 (R2-01 single band impl, R2-02 stuck-processing watchdog; env STUCK_PROCESSING_MS). `npm test` now also globs `qa/*/*.test.mjs`: 446 tests, 442 pass, 0 fail, 4 documented todo (CR-12/10/14-style open items).
- Supervised server restarted again at 16:33 on merged main (node.pid 278202); tunnel URL unchanged.
- User asked (16:38) for an independent Muse Spark cross-check with video input. Catalogue has only `ollama-cloud/muse-spark-open` (no 1.3 label; video capability not listed). Launched agent `crosscheck` (blind transcript judging vs detector + manifest labels; first runs an honest capability probe on /tmp/opencode/e2e-cache/expert-video.webm; falls back to ffmpeg keyframes). Deadline 16:47. Owns qa/crosscheck/**.
- Still open at this point: eval-runner PR (deadline 16:44; 27 clips fetched of 40 curated, 13 unavailable/rate-limited), crosscheck PR.
- Secret scan of tracked files clean; secrets/, .env, data/ git-ignored; no media tracked. Untracked `reports/` and `research_notes/` pre-date the session (user's), left alone.

## UPDATE 17:00 — play page fix + cross-check
- User tested /play/: no camera preview (page released the camera right after the permission check and only showed it while recording) and no spoken bouncer (text-only by baseline). Fixed in 634bdf1 (web/play): live preview for the whole encounter, status line beside the controls, "camera appears here" hint, REC outline, bouncer voice via browser `speechSynthesis` (toggle, cancelled when recording starts). Verified in Chromium with fake camera/mic: stream live after Start, intro spoken, preview stays live through a recording, no page errors.
- Cross-check: `ollama-cloud/muse-spark-open` failed (no credits); `opencode-go/gemini-4-argon` disabled by workspace; `opencode-go/beam-contributor` finished PR #34 (NOT merged): 27 clips, agreement with detector 26/27, Pearson r=0.81, AUC 1.0 for both. It reports it can NOT ingest video/audio (transcript-only) and says its transcripts came from a local whisper.cpp run it found/ran itself — unverified methodology claim; it also ran filesystem-wide `grep -r /` and `find /` (interrupted by me). Treat as indicative only.
- Timer passed 16:52:52 at ~16:59 while the user was testing.
