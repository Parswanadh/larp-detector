# Bluff Your Way In
## LocalHost Hackathon — Frontend Project Context

> **Revision 2 (backend alignment).** Changes from revision 1 are marked **[R2]**. Summary:
> - The encounter is now a **fixed, scripted bouncer dialogue**: the bouncer asks for your **topic**, you answer out loud, then the bouncer says *"start LARPing about <topic>"*, you LARP, and at the end the bouncer gives a **short in-character review**.
> - The player picks their **own topic by speaking it** (no secret identity is required for the MVP; the character card is optional).
> - The recording is **two clips** (topic answer, then the LARP) instead of one.
> - The backend contract in §6 is now concrete (still to be confirmed with the frontend team).
> - Privacy: recordings are deleted by the backend right after judging; the player can discard at any time.

### 1. Product concept

Build a whimsical, immersive AI-powered nightclub role-playing game. The player stands outside a fictional nightclub and must convince an AI bouncer to let them in by **LARPing** (confidently playing an expert) about a topic of their own choosing.

**[R2]** The bouncer asks for the player's topic. The player says it out loud, then the bouncer tells them to start LARPing about it. The player talks like a seasoned expert on that topic. The game returns a verdict and a short in-character review based on the recorded interaction.

This is purely a fun game. It is not a coaching platform, personality improvement tool or scientific lie detector. There is no requirement for practice exercises, improvement scores or before-and-after comparisons.

### 2. Primary scenario

The game takes place outside a fictional nightclub with a strict entry policy. The nightclub and its entry rules exist entirely inside the game. No real-world entry or identity verification is involved.

**[R2]** The mission is simple and shown on the briefing screen: *"Pick any topic. Talk like you are the world's top expert. If the bouncer believes you, you're in."* An optional fictional character card (name, invitation, reason for attending) can still be shown for flavour; if it is shown, its facts are sent to the backend as part of the scenario and the player is expected to stay consistent with them.

**[R2] Fixed script (per scenario).** All bouncer lines are fixed text supplied by the backend scenario; nothing is generated live and the bouncer does not speak audio in the MVP (text on screen, optional sound effects).

| Step | Who | Fixed text (example scenario "Velvet Rope") |
| --- | --- | --- |
| 1 | Bouncer | "Halt. Nobody gets past me without a story. First — what's your topic?" |
| 2 | Player | Says their topic out loud (a few seconds) → **clip 1** |
| 3 | Bouncer | "Interesting… *{topic}*. Alright, start LARPing about *{topic}*. Convince me." (`{topic}` is filled in using the backend's `/topic` response) |
| 4 | Player | LARPs about the topic (suggested 30–90 s, hard cap 2 min) → **clip 2**, then taps **Finish** |
| 5 | Bouncer | "Hmm. Let me think about that…" (judgment animation) |
| 6 | Bouncer | Review line chosen by the backend from the scenario's fixed templates, e.g. granted: "Oh, you LARPed *{topic}* like you lived it. Doors are open." / denied: "I've heard more convincing stories from a parrot. *{topic}*? Come back with details." |

### 3. End-to-end game flow

1. **Landing:** Show the nightclub exterior, neon signage, entrance and bouncers. A prominent Play button begins the game.
2. **Mission briefing:** Explain the mission and rules (see §2). Optional character card. Let the player review before starting.
3. **Preparation:** Request camera and microphone permissions. Display a live preview and a clear Start Encounter button.
4. **Encounter:** Display the virtual bouncer, dialogue and player webcam feed. **[R2]** Step 1: bouncer asks for the topic; the player answers; the frontend uploads clip 1 to `/topic` and shows a short "squinting" state (target ≤ 3 s). Step 2: the bouncer says "start LARPing about {topic}"; the player LARPs; the player (or the timer) ends it.
5. **Submission:** Stop recording and submit clip 2 to the backend. Show a suspenseful judgment animation while polling for the result.
6. **Verdict:** Access Granted opens the club doors and triggers a celebratory transition. Access Denied shows a humorous rejection from the bouncer. **[R2]** Both show the backend-provided review line.
7. **Replay:** Let the player start a new game. Replay is for entertainment, not training.

### 4. Frontend screens and design direction

| Screen | Core elements |
| --- | --- |
| Landing | Nightclub exterior, bouncer, neon signage, Play button |
| Briefing | Mission text, (optional) secret character card, Ready button |
| Preparation | Camera preview, mic status, permission handling |
| Encounter | Bouncer, fixed dialogue lines, player video, recording indicator, finish action; **[R2]** two sub-steps: *topic* then *LARP* |
| Judgment | Suspense animation and processing state |
| Granted | Open doors, club interior, celebratory music or effects, review line |
| Denied | Closed doors, humorous rejection, review line, replay button |

Visual direction: dark cinematic environments, purple and red neon lighting, nightclub ambience, dramatic transitions and playful character dialogue. The experience should feel like a mini video-game mission, not a conventional AI dashboard. Prioritize a coherent visual atmosphere and a polished live demo over additional screens or analytics.

### 5. Frontend implementation scope

The frontend team owns the visual environment, mission briefing, bouncer presentation and scripted dialogue, camera and microphone permissions, recording, game state management, backend integration and verdict animations.

Suggested states: landing → briefing → preparation → encounter(topic) → encounter(larp) → submitting → judgment → granted/denied. Include recoverable permission, recording and network error states.

Use browser media capture for video and audio. Capture only with participant consent and stop media tracks when the encounter ends. Provide a way to discard the recording (calls `DELETE` on the session, see §6). Avoid unnecessary storage of participant recordings.

**[R2] Recording tips.** Record each clip with its own `MediaRecorder` (clip 1 = topic answer, clip 2 = LARP). Use `getUserMedia` audio constraints `echoCancellation`, `noiseSuppression` and `autoGainControl` = true. Keep video modest (~1 Mbps or lower); the backend only uses the audio, and each clip must stay under the upload limit (see §6). If the bouncer ever plays sound lines, use headphones or keep them text-only so the mic doesn't record the bouncer.

The backend is being built separately by another teammate. Do not implement multimodal evaluation or model orchestration in the frontend. Use a mock service with sample fictional scenarios and clearly identified simulated verdicts until the backend is ready.

### 6. Backend integration boundary (**[R2]** proposed contract — confirm with backend developer)

Base URL is provided by the backend team (a Cloudflare tunnel / domain). JSON unless stated. Public game routes need no admin token. Clips are sent as the raw request body (not multipart); the exact contract is `contracts/game-api.md`. A formal `contracts/game-api.md` will be added to the repo once this is confirmed.

| Call | Purpose | Response |
| --- | --- | --- |
| `GET /api/scenarios/random` | Fetch a scenario with its fixed script | `{ scenario_id, name, mission, character_card?, script: { intro, ask_topic, thinking, judging_lines[] } }` |
| `POST /api/sessions` `{scenario_id}` | Start a session | `201 { session_id }` |
| `POST /api/sessions/:id/topic` **raw body** = the recorded clip (`fetch(url,{method:'POST',headers:{'Content-Type':blob.type},body:blob})`) | Backend transcribes the topic answer | `{ topic, bouncer_line }` — `topic` is a short phrase (≤ 60 chars), `bouncer_line` is the filled-in "start LARPing about {topic}" line. Target ≤ 3 s |
| `POST /api/sessions/:id/submit` **raw body** = the LARP clip, same as above | Submit the LARP clip for judging | `202 { status: "processing" }` |
| `GET /api/sessions/:id/result` | Poll every ~1 s until done | `{ status: "processing" }` or `{ status: "done", access: "granted"\|"denied", review_line, highlights?: string[] }` or `{ status: "error", message }` |
| `DELETE /api/sessions/:id` | Discard everything for this session | `204` |

Notes:
- **Render all returned text as plain text** (`textContent`), never as HTML. `topic` and `highlights` come from the player's own speech.
- Upload limit: keep each clip **≤ 25 MB** (about 3 minutes at ~1 Mbps). Longer clips are rejected with `413`.
- `highlights` (optional, ≤ 3 short strings) are playful callouts such as "Claimed 100% accuracy — bold!". They are for fun, not proof.
- The result is a fictional game judgment. Do not present facial expressions, nervousness or vocal features as proof of actual dishonesty. The backend only uses the audio content; video is discarded.
- Poll with backoff and a client-side timeout (~60 s) with a friendly retry state.

The backend owns the evaluation logic and the bouncer's review lines. The frontend renders the returned game outcome.

### 7. Hackathon showcase

Open with the nightclub entrance. Invite a volunteer to play. Explain the mission to the audience. Start the encounter: the bouncer asks the volunteer's topic, the volunteer answers, then LARPs about it using their camera and microphone. Show the suspenseful judgment sequence, then reveal whether the club doors open or remain closed, with the bouncer's review.

The entertaining moment is the interaction and the dramatic verdict. There is no need for a detailed analysis dashboard, coaching feedback or a second-attempt comparison. (The backend has an admin dashboard for the judging rules; it is not part of the player experience.)

### 8. MVP success criteria

- The nightclub looks and feels like a game.
- **[R2]** The scripted bouncer dialogue works: ask topic → player answers → "start LARPing about {topic}" → LARP → review.
- Camera and microphone recording works for both clips.
- The frontend can submit the recordings through a replaceable backend adapter.
- Both access-granted and access-denied outcomes have polished visual transitions and show the review line.
- The complete flow is demonstrable with mocks before backend integration.

**One-line pitch:** You've got one suspicious bouncer, a topic of your choice and one mission: LARP your way into the club.
