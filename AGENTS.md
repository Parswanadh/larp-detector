# AGENTS.md — rules for every agent working in this repo

Read `PRD.md` and `contracts/` first. This file is the single source of truth for how agents collaborate.

## 1. No-collision rules
1. **One owner per path.** Only edit files you own (table below). Need a change elsewhere? Write it under "Requests" in your status file; do not edit.
2. **`contracts/`, `PRD.md`, `AGENTS.md`, `package.json` belong to the integrator.** Read-only for everyone else.
3. **One branch per agent, in its own git worktree**: `git worktree add ../larp-wt/<agent> -b feat/<agent> main`. Never work in the main checkout. Never push to `main`. Never force-push. Never merge; the integrator merges PRs.
4. **Commit small, commit only your own paths**: `git add -- <your paths> && git commit -m "..." -- <your paths>`.
5. **Secrets**: never commit `.env`, tokens or keys; never print them in logs/status files. Tests must not need a real OpenAI key.
6. **Commit identity** is already set to the GitHub no-reply address. Do not change git config or add personal details to any file.
7. **Resource limits**: run at most one dev server and one test run at a time; use ports from your assignment; kill what you start.

## 2. Ownership
| Path | Owner |
|---|---|
| `server/index.js`, `server/db.js`, `server/auth.js`, `server/static.js`, `server/rules/**`, `test/rules-api.test.js` | `rules-api` agent |
| `admin/**` | `admin-ui` agent |
| `server/live/**`, `server/scoring/**`, `web/**` (participant recorder), `server/notes/**` | reserved for later phases (see PRD §11) |
| `status/<agent>.md` | that agent only |

## 3. Status notes (context engineering)
- Each agent keeps `status/<agent>.md` with sections: **Goal · Done · In progress · Decisions (and why) · Requests to others · Next**. Update it after each meaningful step and **always as the last action** of its run.
- Compaction: when an agent's context approaches **~400k tokens**, it must first write/refresh its status file (and, for runtime agents, a `pre_compaction` row in `agent_notes`), then compact. After compaction it re-reads its status file, `PRD.md` and `contracts/` before continuing.
- Final report to the integrator = the status file path + the PR URL + the exact test command and its result.

## 4. Definition of done (per agent)
Code in your paths only · tests pass (`npm test`) · no secrets · status file updated · branch pushed · PR opened against `main` with a description of what changed and how it was verified.
