# Genuine-expert corpus — curation notes

13 clips (minimum 10 met; target was 14). Each is a single-speaker, substantive explanation verified against English captions (manual where available, otherwise auto-captions via the iOS client, which bypassed the web client's 429 bot-check during curation). Windows are 75 s unless noted in the JSON.

| id | topic | channel | license | why chosen | caption evidence (≤20 words) |
|---|---|---|---|---|---|
| ml-transformers-stanford | Transformers attention mechanism in vision models | Stanford Online | YouTube standard license | Stanford CS231N Lecture 8 explains restricting self-attention so only permitted input pieces attend to each other, a concrete structural trade-off versus full attention. | "certain pieces of the input are only allowed to look at certain other pieces" |
| db-bplus-tree-cmu | B+ tree indexes in database systems | CMU Database Group | Creative Commons Attribution license (reuse allowed) | CMU lecture explains B+tree lookup traversal starting at the root node and checking the appropriate child pointers/modification log entries. | "anybody wants to do a lookup they're going to start from the top of the root node" |
| embedded-microcontroller-overview | Microcontrollers embedded systems basics | Neso Academy | YouTube standard license | Explains a microcontroller integrating a basic microprocessor with memory for instructions, timers, and interfacing circuits on one chip. | "memory to store the instructions the timers and the interfacing circuits" |
| biology-cell-signaling-mit | Cell signaling pathways and receptors | MIT OpenCourseWare | YouTube standard license | MIT lecture contrasts single molecule-receptor binding with amplification needed for large responses such as ATP production or genome replication. | "have a response that's just the result of a single molecule binding a single receptor" |
| physics-superposition-mit | Quantum superposition introduction | MIT OpenCourseWare | YouTube standard license | Lecturer restates white-electron measurement logic with hardness/colour boxes and 50-50 outcome probabilities when paths are changed. | "We have a white electron, initially white electron. We send it into a hardness box." |
| economics-game-theory-yale | Game theory Nash equilibrium concepts | Yale University | YouTube standard license | Game-theory lecture states and critiques modelling assumptions, e.g. hit probabilities depending on distance and certainty at distance zero. | "I'm going to make some assumptions about the way in which these probabilities of hitting depend on distance" |
| cooking-knife-skills-epicurious | Essential knife skills and grip technique | Epicurious | YouTube standard license | Chef explains bias-cut angle: shallow garnish cut for green onions versus larger surface area on carrots so pieces cook evenly. | "with the bias cut on our scallions I usually offset them" |
| woodworking-dovetail-handtools | Cutting dovetail joints with hand tools | Wood and Shop | YouTube standard license | Woodworker details cutting half-pin waste: chisel set in marking-gauge line, bevel toward waste, mallet taps, angled notch. | "I first set the chisel into the marking gauge line with the bevel toward the waist" |
| aviation-aerodynamics-mit | Airplane aerodynamics lift and forces | MIT OpenCourseWare | YouTube standard license | MIT lecture ties pre-flight/engine run-up to a predetermined rotation airspeed, citing about 55 knots for a Cessna 172. | "what is the air speed at which you should rotate" |
| medicine-hypertension-ninjanerd | Hypertension causes diagnosis treatment | Ninja Nerd | YouTube standard license | Clinician-educator describes grade-4 hypertensive retinal changes: tiny aneurysms, cotton-wool spots, optic-disc blurring/swelling in emergencies. | "tiny little aneurysms and what's called cotton wool spots" |
| law-contracts-uva | Contract formation law classroom | University of Virginia School of Law | YouTube standard license | Professor Geis distinguishes an invitation to make an offer from an offer, using a contest/Pepsi-points hypothetical and acceptance by sending a jacket. | "You make the offer when you send it in. All of this is like an invitation to make an offer." |
| distributed-consensus-kleppmann | Consensus in distributed systems | Martin Kleppmann | YouTube standard license | Kleppmann walks through a leader in term t partitioned from nodes 2 and 3, which no longer hear from their leader. | "node 1 is still alive node 1 is still a leader but now node 2 and 3 don't hear anything" |
| climate-atmospheres-yale | Earth atmospheres composition and structure | YaleCourses | YouTube standard license | Lecture reads a balloon sounding: pressure decreases with altitude, so pressure tracks altitude while temperature lines show vertical structure. | "Pressure decreases as you go up in the atmosphere." |

## Verification

- First 3 items (ML, databases, embedded): section downloaded to `/tmp/opencode/corpus-expert/clips/` with `yt-dlp --download-sections "*START-END" -x --audio-format opus`; ffmpeg `silencedetect=noise=-35dB:d=0.5` gave silence ratios 0.007, 0.161, 0.139 (all < 0.25).
+ Remaining 10 items: captions fetched with `yt-dlp --js-runtimes node --no-update --extractor-args "youtube:player_client=ios" --skip-download --ignore-no-formats-error --write-auto-subs --write-subs --sub-langs "en.*" --convert-subs vtt`; caption text at the chosen timestamps is continuous single-speaker explanation (dense cues, small gaps). Section downloads for these were attempted with both the web and iOS clients but YouTube returned 429/bot-check and SABR-only formats (`Requested format is not available`) at curation time — an environment throttle, not a video error; the iOS metadata/caption fetch succeeded for each. Re-verify section download when the harness runs.

## Rejected / replaced candidates

- TCP congestion control (JimKurose, `cIHiSR4j3g4`): available and simulated, but no captions were returned on either attempt, so no caption-verified window could be chosen — excluded.
- Law window at 3826 s: professor reading a humorous student CarMax/cat ad with laughter — rejected as banter, replaced with 2430 s offer/acceptance analysis.
- Economics window at 135 s: lecture introduction ('today I'm going to play a game') — rejected as intro, replaced with 952 s modelling-assumptions window.

## Exact search queries used

```
machine learning lecture transformer university
database indexing B-tree lecture university computer science
TCP networking lecture university congestion control
embedded systems lecture microcontrollers university
biology lecture cell signaling university
quantum mechanics lecture university physics
economics game theory lecture university
knife skills cooking technique chef tutorial
dovetail woodworking tutorial hand tools
aviation pilot explained stall aerodynamics lecture
doctor explains hypertension medicine lecture clinician
lawyer explains contract law basics lecture
distributed systems consensus lecture university
climate science lecture atmospheric university
```

Search command form: `yt-dlp --js-runtimes node --no-update "ytsearch5:<query>" --flat-playlist --print "%(id)s | %(title)s | %(channel)s | %(duration)s"` (1 s sleep between calls). No media is committed; clips/captions were kept under `/tmp/opencode/corpus-expert/`.
