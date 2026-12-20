# sec-voice status

## Goal
Security review of the new voice/realtime/hosting surface (speak, realtime minting,
greeting pool, FRONTEND_DIR hosting, CORS/admin-on-public-domain, logs) + the in-flight
`feat/live-server` `/factcheck` endpoint; runnable PoCs in `qa/security-voice/poc/`,
report in `docs/SECURITY-VOICE.md`. No code owned by others was edited.

## Done
- Read prior `docs/SECURITY-REVIEW.md` + all voice/static/auth/limits code; reviewed
  `feat/live-server` (local branch, commit `0f64c61`; not yet on origin) via
  `git diff origin/main...feat/live-server -- server` and unit-tested its
  `factcheck.js` sanitizer from an extracted copy.
- Harness `qa/security-voice/server.mjs` (fake AI/TTS/realtime, own server :8821,
  temp DB/media/frontend with dotfile/symlink/.map fixtures under /tmp/opencode/sec-voice/).
- PoCs executed (env -u OPENAI_API_KEY, $0 spent): 01-speak 11/11 · 02-realtime 14/14
  (incl. 3 `[VULN?]` reproductions) · 03-static 28/29 · 04-costs 6/7 · 05-cue-sanitize
  8/11 on main, 14/23 with branch factcheck · 06-units 10/13 · 07-factcheck 404-on-main PASS.
- Server log after all PoCs: 1 line (banner) — no tokens/secrets/transcripts/session ids logged.
- Report `docs/SECURITY-VOICE.md` with summary table, per-finding patch diffs, verified-vs-reading split.

## Findings count by severity
Critical 0 · High 0 · Medium 4 (SV-01 admin brute-force no throttle · SV-02 CORS-* cost burn ·
SV-03 realtime cue integrity is client-trusted · SV-04 cue sanitizer bypasses) ·
Low 6 (SV-05 factcheck cap doesn't stop model call · SV-06 unverifiable source:realtime ·
SV-07 topic injection spoken · SV-08 loopback CF-header trust · SV-09 .map/connect-src-* ·
SV-10 greeting-pool retry loop) · Info 1 (SV-11 bundle).
Verdict: NOT safe to expose publicly until the must-fix list in the report is done
(CORS_ORIGINS, admin throttle or CF Access, ≥32-char token, SV-04 fix before factcheck merge,
no .map in dist, loopback bind confirmed, SV-03 accepted in UI copy).

## Decisions (and why)
- Tested against fakes only ($0 budget untouched): sanitizer/mint/static/auth behaviour is
  deterministic offline; real-model extraction risk classified by reading (SV-03).
- Factcheck verified at unit level from the extracted branch file because the endpoint does
  not exist on main and the branch is not pushed; poc 07 covers the live endpoint once merged.
- CF-header rotation demonstrated from loopback and rated Low (not Medium) because in prod the
  peer is cloudflared (edge overwrites the header) and the origin binds loopback only.

## Requests to others
- integrator/game: apply SV-01 auth throttle + SV-06 mint-gate + SV-04 sanitizer fix
  (diffs in report); decide CORS default change (SV-02) — contract decision.
- live-server: address SV-04/SV-05 in `feat/live-server` before merge; push the branch so
  poc 07 can run against it; re-run `SV_FACTCHECK_PATH=server/voice/factcheck.js` poc 05 after fix.
- ops: CORS_ORIGINS + Cloudflare Access for admin + ≥32-char token + no-.map dist check (report checklist).
- media/ai-client: no requests (TTS cache/abort behaviour verified OK by reading).

## Next
- Integrator: apply patches, re-run `qa/security-voice/poc/*.mjs` against :8821, then
  `npm test`. Re-review factcheck live once `feat/live-server` is pushed.
