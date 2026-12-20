# PRD — larp-detector

Status: **draft v0.1** · Changes via pull request · Owner: integrator

## 1. Problem
At our event, people are expected to talk about a topic from real experience. Some bluff ("LARP"): they sound
confident but have no real depth. Humans catch this inconsistently. We want an automated, explainable
**bluff meter** that scores how much someone is bluffing and *shows its reasoning*.

## 2. Goals
- G1. A participant opens a link, gets a topic (typed, or random with a "change" button), and records themselves talking.
- G2. While they talk, a **live bluff meter** (0-100) updates every few seconds.
- G3. When they finish, a **reasoned report**: per-rule scores, quoted evidence, why that score and not higher/lower, an overall bluff score and verdict.
- G4. Scoring is driven by an **admin-editable rubric** (rules + weights). Every score records which rubric version produced it.
- G5. Everything end to end is **saved and auditable**: audio, transcript, rule scores, reasons, model, rubric version, timings.
- G6. Cheap enough to run for a whole event (target <= $0.15 per 5-minute recording).

## 3. Non-goals (baseline)
- No talk-back / live agent voice (designed for, not built — see §12).
- No video analysis in the baseline (designed for; `facial-incongruence` rule exists but is off).
- No phone buzzer / headphone routing, no 3D workspace (separate frontend team).
- No identity verification, no proof of "lying" — the output is a **likelihood with reasons**, not a verdict of fact.

## 4. Anti-goals (a failure even if it "works")
- Accusing people on weak evidence. Face/voice cues are weak signals; the rubric is **content-first**, delivery rules carry low weight, video is off by default.
- Hidden reasoning. Any score without quotable evidence and a written reason is a bug.
- Leaking keys/audio. The OpenAI key stays server-side; audio is stored only with consent.

## 5. Users
| User | Needs |
|---|---|
| Participant | A link, a topic, a record button, their result. Knows they are being recorded and scored. |
| Admin / organiser | See and edit the rules and weights; review reports; see which rubric version produced a score. |
| Frontend team (other team) | A stable HTTP/WebSocket API contract (`contracts/`). |

## 6. Participant flow (baseline = audio)
1. Open link → consent screen (recording + AI scoring + retention).
2. Topic: random topic shown, "change topic" button, or type your own.
3. Record audio. Browser streams 250-500 ms audio chunks to the server over one WebSocket.
4. Live meter updates (every ~3-5 s, see §9). Recording stops → "Analysing…" → final report.
5. Report page: bluff meter, verdict band, per-rule breakdown with evidence quotes, summary.

## 7. Admin dashboard (this phase)
Single page at `/admin/` (token-gated API):
- Table of rules: name, category, signal, weight + share-of-total bar, enabled toggle, built-in badge.
- **Add custom rule** (name, description, category, signal, weight, scoring prompt); edit any rule; delete custom rules; disable built-ins; **reset** a built-in to default.
- Live "weight share" preview so admins see what each rule contributes.
- Rubric version history (read-only) with who/what changed.
API: `contracts/api.md`. Seed rules: `contracts/default-rules.json`.

## 8. Scoring model
Each enabled rule `i` returns `score s_i ∈ [0,1]` (0 = no bluff evidence, 1 = strong) and `confidence c_i ∈ [0,1]`.
- Rules whose `signal` is not available (e.g. video rule on an audio-only run) or with `c_i < 0.2` are excluded and listed as `not_evaluated`.
- `bluff_score = 100 × Σ(w_i · c_i · s_i) / Σ(w_i · c_i)`
- `confidence = Σ(w_i · c_i) / Σ(w_i)` over the rules that were evaluated.
- Verdict: `<25 credible`, `25-50 mixed`, `50-75 suspicious`, `>=75 likely_larping`; `insufficient_data` if < 25 spoken words or overall confidence < 0.3.
- Each `RuleScore` must include `reasoning`, `why_not_higher`, `why_not_lower`, and `evidence[]` quotes with timestamps (`contracts/rubric.schema.json`).
- The model proposes per-rule scores; **the server computes the aggregate** (never trust the model's arithmetic) and validates schema; invalid output is retried once, then marked `error`.

## 9. Architecture & latency
```
Browser (recorder) --WS audio chunks--> Server --WS--> OpenAI gpt-live-1.2 (listen-only)
                                           |  <-- transcript deltas
                                           +--> fast scorer (gpt-6-luna) every 3-5 s on rolling window  --> live meter (WS to browser)
                                           +--> on stop: final report (deeper model, full transcript [+ audio]) --> DB + report
                                           +--> SQLite (rules, rubric_versions, sessions, scores, agent_notes)
Admin UI --HTTP--> /api/rules  (rubric)  ;  scorer reads GET /api/rubric/active
```
- **Model**: `gpt-live-1.2` for streaming audio in + live transcripts (one persistent connection per recording; $0.05/min audio, $0.07/min with video). Backends: `gpt-6-luna` for the fast pass ($0.1 in / $0.5 out per MTok), a stronger model (e.g. `gpt-6-sol`; an audio-capable one such as `gpt-6.3-astra` only if delivery rules prove worth the cost) for the final report. *Model IDs/prices were read from the OpenAI docs on 2026-12-20 and must be re-verified before launch.*
- **Latency honesty**: a full reasoned report cannot be produced in 0.5-1 s. The **live meter** is the fast path: one compact structured call (scores only, no long reasons) over the last ~30 s window plus a running summary. Target: meter update ≤ ~1-2 s after the window closes (measure; record `latency_ms` on every update). The reasoned report is the slow path (seconds, after stop).
- **Cost control**: listen-only session (no speech output), small rolling window + running summary instead of resending the whole transcript, prompt caching (rubric + instructions first in the prompt), close the Live session immediately on stop, final report called once.
- **Rubric consistency**: a recording is scored with the rubric version captured at session start, even if an admin edits rules mid-event.

## 10. Context engineering
**Build time (our coding agents)** — `AGENTS.md`: path ownership, one branch+worktree per agent, `status/<agent>.md` written after each step and as the last action, compaction at ~400k tokens only after the status file is current.
**Runtime (deployed scoring agents)** — each scoring agent is short-lived and stateless; before any context compaction (long recordings) it writes a `pre_compaction` note to `agent_notes` keyed by `profile_id`, and a `final` note when done. Compaction is otherwise unnecessary for normal recordings.

## 11. Build plan (90 minutes, ≤ 8 concurrent agents)
Phase 0 (done by integrator): repo, PRD, `contracts/`, `AGENTS.md`.
| Phase | Work | Owner path | Depends on |
|---|---|---|---|
| 1a | Rules API + SQLite + auth + static serving | `server/` (rules-api) | contracts |
| 1b | Admin dashboard UI + dev mock server | `admin/` (admin-ui) | contracts |
| 2a | Participant recorder + topic picker | `web/` | contracts, 2c |
| 2b | Live session bridge (audio in, transcript out) | `server/live/` | rules API |
| 2c | Fast scorer + final report scorer | `server/scoring/` | rules API |
| 2d | Sessions/report storage + notes | `server/notes/`, `server/db` extension | contracts |
| 3 | Cloudflare tunnel + domain, load/latency test | ops | all |
Parallelism rule: agents only share `contracts/`; they never share a file.

## 12. Later (designed-for, not built)
- **Video**: same Live session, +$0.02/min; backend gets up to 8 sampled frames per delegation. Enables `facial-incongruence`.
- **Talk-back**: switch the Live session from listen-only to speaking; the agent calls out bluffs through the participant's headphones; phone buzzer via the frontend team's app.

## 13. Privacy & safety
Consent screen before recording; show the participant their own report; retention default 30 days then delete audio (transcripts/scores configurable); admin-only access to recordings; `OpenAI-Safety-Identifier` set to a hash of `profile_id`; never log keys; public repo contains no secrets.

## 14. Deployment
Local server on `PORT` (default 8787) exposed with Cloudflare Tunnel (`cloudflared tunnel --url http://localhost:8787` for a quick test; a named tunnel + DNS route on the user's domain later via Wrangler/Cloudflare dashboard). `/admin` is protected by `ADMIN_TOKEN`; the participant routes are public.

## 15. Acceptance criteria — Phase 1 (admin dashboard)
1. `npm start` with `ADMIN_TOKEN` set serves `/admin/`; without it the server refuses to start.
2. First run seeds the 11 built-in rules from `contracts/default-rules.json` and creates rubric version 1.
3. Admin can add, edit, enable/disable, re-weight and delete (custom only) rules; built-ins can be reset.
4. Each change creates a rubric version; history is viewable; `GET /api/rubric/active` reflects the change immediately.
5. All validation and error codes match `contracts/api.md`; `npm test` passes without network access.

## 16. Risks / open questions
- Bluff detection from speech is probabilistic; false positives are likely for nervous speakers → delivery rules stay low-weight; report always shows evidence and confidence.
- Latency target for the live meter must be measured on real calls before promising it to the frontend team.
- Confirm which backend models accept audio input before enabling audio-based delivery rules.
- Retention period and consent wording need an organiser decision.
