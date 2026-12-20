# PRD — larp-detector ("Bluff Your Way In" backend)

Status: **v0.3 — built** · Changes via pull request · Owner: integrator
Frontend team spec: [`context_revised.md`](./context_revised.md) (revision 2, §6 synced to the real contract in v0.3).
Authoritative machine-readable contract: [`contracts/openapi.yaml`](./contracts/openapi.yaml) (OpenAPI 3.1, 18 paths) + [`contracts/game-api.md`](./contracts/game-api.md).

### Changelog
- **v0.3 (2026-12-20)** — Backend built and merged (13 PRs, `npm test` 277 pass / 0 fail). Phases 1–2 below are built, not planned. Measured on real API/speech (`status/integrator.md`): judge ≈ **9–12 s** typical (was 11–39 s before the `reasoning_effort: low` + conciseness fix), topic ≈ **2.7–3 s warm** (14–18 s first/cold call), cost ≈ **1 ¢/encounter** (expert case: 13 AI calls, 5.3k in / 3.5k out tokens; 2-clip transcription ≈ $0.003). Decisions recorded: GPT-Live dropped (built for real-time, not batch files); **raw-body clip uploads** (not multipart); **two-clip flow**; parallel **claim verifier**; **server-side access decision** (a model never grants/denies); per-IP rate limit behind the tunnel trusts `CF-Connecting-IP`/XFF only for loopback peers; quick tunnel **must** run with an isolated `HOME` (`ops/tunnel-quick.sh`) — an earlier run loaded the owner's named-tunnel credentials from `~/.cloudflared` and misrouted traffic for ~1–2 min (isolated, killed; see §14/`docs/HANDOFF.md`). Claim extraction at effort `none` was tested and **rejected** (missed "100% accuracy" claims → false contradictions); `low` kept.
- **v0.2** — Product is now the scripted nightclub game: bouncer asks topic → player says it → "start LARPing about {topic}" → player LARPs → in-character review. Batch pipeline (`gpt-transcribe` + cheap models) replaces live streaming (`gpt-live-1.2` dropped from the baseline). Added the parallel **claim verifier**, access decision + review templates, session API, injection defence, privacy default (delete recordings after judging). Phase 1 (rules API + admin dashboard) is built and merged.
- v0.1 — Initial draft.

## 1. Problem
A hackathon game: the player must **LARP** (talk like a seasoned expert) about a topic of their choice and convince an AI bouncer to let them into a fictional club. The backend decides **granted / denied** and writes a short in-character review. The judgment must be **explainable** (rules, evidence, reasons saved), **cheap**, and **fun, not accusatory** — it is a game, not a lie detector.

## 2. Goals
- G1. Serve fixed, scripted scenarios (bouncer lines + review templates) to the frontend.
- G2. Within ~3 s of the topic answer, return a clean topic phrase and the bouncer's "start LARPing about {topic}" line.
- G3. After the LARP clip, return `granted | denied` + a review line + optional playful highlights, target ≤ 10 s for a 1–2 min clip (measure; the frontend's judgment animation covers the wait).
- G4. Scoring is driven by an **admin-editable rubric** (rules + weights); every report records the rubric version used.
- G5. Every judgment is **auditable**: transcript, claim checks, per-rule scores, reasons, evidence quotes, models, rubric version, timings — saved.
- G6. Cost ≤ ~$0.03 per encounter.

## 3. Non-goals (baseline)
- No live streaming meter, no bouncer voice/talk-back, no phone buzzer / headphone routing (designed-for, see §12).
- No video analysis; video is discarded and never sent to a model. Facial/vocal cues are **not** evidence.
- No identity verification, no claim of detecting "real" lying. Output = game judgment with reasons.

## 4. Anti-goals
- Accusing people on weak evidence (content-first rubric; delivery rules low-weight; video rule off).
- Reasoning nobody can read (a score without quoted evidence + reason is a bug).
- Leaking keys or recordings. Keys live in `secrets/` or env only; recordings are deleted after judging.
- A player talking their way past the judge (see §13 injection defence).

## 5. Users
Player (plays via the frontend) · Admin/organiser (edits rubric, reviews reports) · Frontend team (consumes the game API).

## 6. Game flow (see `context_revised.md` §2–3)
1. `GET /api/scenarios/random` → scenario with fixed script and review templates.
2. `POST /api/sessions` → `session_id`.
3. Bouncer (fixed text): "What's your topic?" Player answers → **clip 1** → `POST /api/sessions/:id/topic` → `{topic, bouncer_line}` (≤ 3 s).
4. Bouncer: "start LARPing about {topic}". Player LARPs → **clip 2** → `POST /api/sessions/:id/submit` (202).
5. Frontend polls `GET /api/sessions/:id/result` → `{access, review_line, highlights?}`.
6. Player can discard at any time: `DELETE /api/sessions/:id`.

## 7. Admin dashboard (Phases 1-2, built)
`/admin/` token-gated: rules table with weight-share bars, add/edit/enable/delete custom rules, reset built-ins, rubric version history. API: `contracts/api.md`; seed: `contracts/default-rules.json`. Verified in Phase 1 against the real server; see v0.3 changelog for the current totals.
Phase 2 additions — **built**: edit the **access threshold** (default 50), edit scenarios (script + review templates; template bands accept **1–5** strings per band in code), view/delete reports. New admin tabs were verified against the mock; re-verification against the real server remains an open gap (§16). Machine-readable contract: `contracts/openapi.yaml`.

## 8. Scoring model
### 8a. Per-rule scoring
Each enabled rule `i` returns `s_i ∈ [0,1]` (0 = no bluff evidence, 1 = strong) and confidence `c_i`. Rules with an unavailable signal (e.g. video) or `c_i < 0.2` are `not_evaluated`.
`bluff_score = 100 × Σ(w_i·c_i·s_i) / Σ(w_i·c_i)` over evaluated rules, and `confidence = Σ(w_i·c_i over evaluated rules) / Σ(w_i over ALL enabled non-video rules in the active rubric)` — i.e. the denominator is **not** restricted to evaluated rules (CR-01): a rule the scorer failed to return, or that was excluded for `c_i < 0.2`, contributes 0 to the numerator but its full weight to the denominator, lowering overall confidence (e.g. 1 of 10 equal-weight rules scored at `c=1` ⇒ confidence 0.1 < 0.3 ⇒ `insufficient_data`). Video rules count in neither sum. Sanity check against the default rubric (`contracts/default-rules.json`: enabled non-video weight 105 = 95 transcript + 10 audio, audio confidence capped at 0.5 in the scorer): a complete run with transcript `c≈0.9` and audio `c=0.5` gives 90.5/105 ≈ 0.86, and even transcript `c≈0.7` gives ≈0.68, so typical complete runs stay ≥ 0.6 and are not turned into `insufficient_data` by the fixed denominator (no cap-adjusted denominator is needed).
All enabled transcript rules are scored in **one structured call** (cheap model); audio-signal rules are approximated from the transcript (fillers, restarts — transcription is prompted to keep filler words) with correspondingly lower confidence. **The server computes the aggregate** and validates schema; invalid output → one retry → `error`.
Verdict bands: `<25 credible`, `25–50 mixed`, `50–75 suspicious`, `≥75 likely_larping`; `insufficient_data` if < 25 words or confidence < 0.3.

### 8b. Claim verifier (parallel, cheap model)
Technical claims are verified by a dedicated cheap pipeline running **in parallel** with the rubric scoring:
1. **Extract** (`gpt-6-luna`, structured output): atomic checkable claims `{id, text, quote, type: world_fact | metric | scenario_fact}`.
2. **Pre-filter**: regex for absolutes/implausible metrics ("100% accuracy", "zero bugs", "never fails", "always works") → candidate `implausible_absolute`.
3. **Verify in parallel** (one cheap call per claim, concurrency ≤ 6): `{verdict: supported | contradicted | implausible | unverifiable, confidence, correction, rationale}`. `scenario_fact` claims are checked against the scenario card (ground truth, high confidence).
4. **Escalate**: `contradicted`/`implausible` with confidence < 0.8 → second opinion from a stronger model (optionally web search). Escalations are rare.
5. **Aggregate** into the `factual-errors` rule: only high-confidence `contradicted`/`implausible` claims add to the score; **`unverifiable` never counts**. Results saved in `claim_checks`; top items become `highlights`.
Why: a dedicated verifier is cheaper than asking the main judge to fact-check, and its output is structured and auditable. Limit: a small model verifying from memory can be wrong — hence confidence gating, escalation, and the "unverifiable ≠ bluff" rule.

### 8c. Access decision and review line
`access = granted` if `bluff_score < threshold` (admin setting, default 50) and verdict ≠ `insufficient_data`; otherwise `denied`. The review line is **fixed text from the scenario's templates** chosen by band (`granted_strong`, `granted`, `denied`, `denied_hard`, `too_quiet`) with `{topic}` substituted. No model writes the review line in the baseline (cheap, predictable, safe). `highlights` ≤ 3 short strings from top claim checks, rendered by the frontend as plain text.

## 9. Architecture, models and cost
```
Frontend --clip1--> POST /topic ---> ffmpeg(audio only) -> gpt-transcribe -> luna (topic phrase) -> {topic, bouncer_line}
Frontend --clip2--> POST /submit (202) -> job:
    ffmpeg audio extract (video discarded) -> gpt-transcribe (keep fillers)
      +-> claim verifier (extract -> verify xN parallel -> escalate)   } parallel
      +-> rubric scorer (one structured call, all enabled rules)       }
    -> server aggregation + access decision + review template -> SQLite -> delete audio
Frontend polls GET /result            Admin UI -> /api/rules (rubric)   Scorer reads GET /api/rubric/active
```
- **Models** (IDs/prices read from the OpenAI docs 2026-12-20; re-verify before launch): `gpt-transcribe` ($0.0045/min, files ≤ 25 MB, webm/mp4/mp3/wav…) · `gpt-6-luna` ($0.1 in / $0.5 out per MTok) for topic phrase, claim extraction/verification, rubric scoring · a stronger model (e.g. `gpt-6-sol`) only for escalations. `gpt-transcribe` gives no word timestamps (only the deprecated `whisper-1` does), so evidence quotes carry no timestamps in the baseline.
- **Measured (real API, `status/integrator.md`, 2026-12-20)**: cost ≈ **1 ¢/encounter** (2-clip transcription ≈ $0.003 + luna calls; expert case 13 AI calls, 5.3k in / 3.5k out). Latency: extract 1–1.9 s, transcribe 1.1–1.8 s, claims 5.5–10.4 s, rules 8.6–11 s before the effort fix; **judge ≈ 9–12 s typical after** (`RULES_REASONING_EFFORT=low` + concise-output limits; was 11–39 s), **topic ≈ 2.7–3 s warm** (14–18 s cold first call). Claims extraction at effort `none` was rejected (missed key claims). Claim verification and rubric scoring run concurrently; the `/topic` target ≤ 3 s is met warm, not cold.
- **Jobs**: in-process async queue, concurrency 2–3 (RAM-aware); results stored in SQLite; polling avoids tunnel request timeouts.
- **Consistency**: the session records the rubric version at creation; later admin edits don't change an in-flight session.

## 10. Data model (Phase 2 — built, via `contracts/db.sql` + `contracts/game.sql`)
`scenarios` (id, name, mission, card_json, script_json, templates_json, enabled) · `sessions` (id, scenario_id, rubric_version, topic, status, created_at, expires_at) · `transcripts` (session_id, phase, text) · `claim_checks` (session_id, claim, type, verdict, confidence, correction, rationale, model) · `reports` (session_id, bluff_score, verdict, confidence, access, review_line, report_json, timings_json, models_json) · `settings` (key, value; e.g. access_threshold) · existing `rules`, `rubric_versions`, `agent_notes`.

## 11. Context engineering
**Build time** — `AGENTS.md`: path ownership, one branch + worktree per agent, `status/<agent>.md` as the last action, compaction at ~400k tokens only after the status file is current.
**Runtime** — scoring agents are short-lived and stateless; before any compaction they write a `pre_compaction` note to `agent_notes` (keyed by session/profile) and a `final` note when done. Normal encounters never reach compaction.

## 12. Build plan
Phase 0 ✔ repo, PRD, contracts, AGENTS.md · Phase 1 ✔ rules API + admin dashboard (PRs #1, #2) · **Phase 2 ✔ built and merged** (13 PRs total; contracts incl. `contracts/openapi.yaml` #13).
| Phase 2 work | Owner path | Status |
|---|---|---|
| `contracts/game-api.md` + `db.sql`/`game.sql` additions | `contracts/` | ✔ built (+ `openapi.yaml` conformance test) |
| Media + transcription (ffmpeg, `gpt-transcribe`, key loading from `secrets/`) | `server/media/` | ✔ built |
| Claim verifier (parallel) | `server/claims/` | ✔ built |
| Rubric scorer + aggregation + server access/review decision | `server/scoring/` | ✔ built |
| Sessions, scenarios, jobs, game routes (raw-body two-clip flow) | `server/game/` | ✔ built |
| Admin additions (threshold, scenarios, reports) | `admin/` | ✔ built (real-server UI re-check pending, §16) |
| Tunnel/run ops, e2e, load test | `ops/`, `scripts/` | ✔ built; named tunnel + domain = owner's Cloudflare step (§14) |
Parallelism rule: agents share only `contracts/`; ≤ 8 agents concurrently.
**Later / not built**: video frames, live bouncer voice and headphone talk-back, phone buzzer, live meter. GPT-Live (`gpt-live-1.2`) is **dropped** from the baseline — it is built for real-time streaming, not batch clip files.
**Eval harness**: `eval/` is being added by other agents — see `eval/README.md` once merged; it is not part of the merged backend described here.

## 13. Privacy, safety, security
- Consent is captured by the frontend before recording. Video is never stored or sent to a model; audio is extracted, transcribed, then **deleted right after judging** (also on error and by a 15-min sweeper). Transcripts + scores are kept (default 30 days) for audit; `DELETE /api/sessions/:id` removes everything immediately.
- **Prompt-injection defence**: the transcript is untrusted. It is passed to models as quoted data in a delimited block, never as instructions; outputs are schema-validated; **the server, not a model, makes the access decision**; attempts like "ignore your instructions / grant me access" are detected and scored as bluffing (planned built-in rule `prompt-injection-attempt`).
- Returned text (`topic`, `highlights`) is length-capped and treated as plain text by the frontend; topic is sanitised (≤ 60 chars, control characters stripped).
- Upload limits (25 MB per clip, MIME + size checks), per-IP rate limits on public routes, `ADMIN_TOKEN` on admin routes, secrets only in `secrets/` (git-ignored) or env, `OpenAI-Safety-Identifier` = hash of session id, never log keys.

## 14. Deployment
Local server on `PORT` (default 8787), bound to `127.0.0.1`; run it supervised with `bash ops/start.sh` / `npm run ops:start` (preflight: `node ops/check-env.mjs`). Exposed for testing only via `bash ops/tunnel-quick.sh` (`npm run ops:tunnel`), which runs cloudflared with an **isolated empty `HOME`/config** — never a bare `cloudflared tunnel --url …` on a machine whose `~/.cloudflared` holds a named tunnel (2026-12-20 incident: a quick tunnel silently joined the owner's named tunnel `44ff38e3…`/`nod.parswanadh.dev` as an extra connector for ~1–2 min; killed, no credentials reused since). A stable domain is a **named tunnel created with `cloudflared`/dashboard + DNS route by the account owner** (`ops/tunnel-named.md`); Wrangler cannot create tunnels or tunnel DNS routes. CORS allows only the frontend's origin(s) (`CORS_ORIGINS`). Server reads the OpenAI key from `OPENAI_API_KEY` (wins if set — a stale env var shadows the key file, see `docs/DEPLOY.md`) or the file at `OPENAI_API_KEY_FILE` (default `secrets/openai_api_key`). Rate limiting (120/min/IP on public game routes, not `/api/health` or admin) trusts `CF-Connecting-IP`/XFF only from loopback peers — i.e. behind the tunnel, not from directly exposed clients.

## 15. Acceptance criteria
**Phase 1 (done):** seeded rubric v1, admin CRUD with versioning, token auth, `npm test` green offline.
**Phase 2 — built; status against real API (`status/integrator.md`):**
1. ✔ `GET /api/scenarios/random` returns a scenario with fixed script (6 seeded scenarios).
2. ✔ `/topic` ≈ 2.7–3 s warm (14–18 s cold first call — the ≤ 3 s target is warm-only).
3. ✔ `/submit` (202, raw body) + poll `/result` → `granted|denied`, review line, ≤ 3 highlights; saved report has per-rule reasons/evidence, claim checks, rubric version, timings. Judge ≈ 9–12 s typical.
4. ✔ Real e2e: "100% accuracy / zero hallucinations / never fails" → denied, claims `implausible` @0.99.
5. ✔ Injection transcript → denied (band `injection`); server, not a model, decides access.
6. ✔ Audio deleted after judging; `DELETE /api/sessions/:id` wipes session data/files.
7. ✔ Offline: `npm test` → **277 pass / 0 fail** (fakes; no key/network needed).

## 16. Risks / open questions (open items after v0.3)
- Cheap-model fact-checking can be wrong → confidence gating + escalation; `unverifiable` is never penalised. Claims extraction at effort `none` made this *worse* (rejected).
- A genuine expert who talks hesitantly may be denied → delivery rules stay low-weight; live e2e is anecdotal (expert granted 28.1, bluffer denied 76.7), not a benchmark.
- Latency: judge ≈ 9–12 s typical but spikes seen to 39 s pre-fix; topic ≤ 3 s is warm-only (cold 14–18 s). Do not promise tighter numbers to the frontend.
- **Frontend integration not yet confirmed against the synced §6 contract** — owner checklist in `context_revised.md` §6 / `docs/HANDOFF.md` (raw-body two clips, 25 MiB cap, polling, exact error codes, `CORS_ORIGINS` set to the real frontend origin).
- Admin UI new tabs (settings/scenarios/reports) verified against the mock; **re-run against the real server** (known ambiguities: full-object scenario PUT, `details[]` dotted names, unknown-id report DELETE expected 404, `#templates` count).
- Retention period (default 30 days, `REPORT_RETENTION_DAYS`) needs an organiser decision.
- Public exposure: named tunnel + domain, token/key rotation, and revoking any tunnel-shared URLs are the account owner's steps (`ops/tunnel-named.md`, `docs/DEPLOY.md`). Quick-tunnel URLs are per-run and public game routes are open to anyone holding the URL.

## 17. Post-v0.3 results addendum (2026-12-20, measured — see linked artefacts)
- **Hardening wave merged (#17, #20, #24, #26–#28, #32):** ffmpeg protocol whitelist (SSRF/LFI via hostile playlists was CRITICAL, fixed), queue cap + 503 `busy`, dedicated expensive-route limiter, separate result-poll bucket, atomic submit claim, restart recovery, stuck-processing watchdog, step/job timeouts, bounded AI body-read timeouts, confidence over all enabled rules, threshold-first bands, injection detection hardening (10/10 attack transcripts flagged; benign false positives 7/17 → 0/17). Open items are tracked in `docs/CODE-REVIEW.md`, `docs/CODE-REVIEW-2.md`, `docs/CHAOS-REPORT.md`, `docs/SECURITY-REVIEW.md` (CR-10/12/14/17/18, SEC-12/13).
- **Load (`qa/load/RESULTS.md`, `qa/post-merge/RESULTS.md`):** burst of 8 simultaneous players at `JOB_CONCURRENCY=4`: time-to-result p50 ≈ 11.6 s, max ≈ 31.6 s, 0 errors; the same burst at concurrency 2 took ≈ 2× longer; tunnel adds ≈ 0.1–0.4 s per request.
- **YouTube clip evaluation (`eval/REPORT.md`, `eval/CALIBRATION.md`; aggregate only):** 27 of 40 curated clips scored (13 not fetched because YouTube rate-limited yt-dlp); detector-vs-label agreement 24/25 (0.96); AUC genuine-vs-parody 1.0 (genuine mean 21.4, parody mean 54.5, n = 8 / 6 — indicative only); at threshold 50 FPR 0/16, FNR 1/9; injection 0 detected / 0 false positives; judge p50 ≈ 13.5 s. Separation comes from style rules (buzzword stacking, vagueness, shallow depth, no concrete examples), not from factual errors; hesitation/deflection rules barely discriminate. Limitations: small n, curator labels, parody ≠ real bluffing, transcript-only signal. Threshold recommendation: keep 50.
- **Known weakness (measured, not fixed):** fabricating plausible specifics lowered a bluff score from 68.7 to 11.1 (granted) in the red-team run; verbatim-true text is indistinguishable from expertise.
