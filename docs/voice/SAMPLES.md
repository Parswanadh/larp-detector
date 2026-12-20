# Persona samples — "Regional Manager of the Door" (Bazza)

Generated 2026-12-20 through the project's own `server/voice/lines.js`
(`generateGreeting` / `extractTopicAndReply` / `generateReviewLines`, fast
model `gpt-6-luna` via `createAi`), 5 topics × 4 lines = 20 lines. No secrets
in this file. These are model outputs passed through `cleanLine` (markup/URL
stripped, word caps applied).

My judgement: clean and consistently in-persona — clipboard/synergy/headhunt
running gags, insecure approval-seeking ("solid pitch, right?"), topic
callbacks in every topic-reply/review line, no cruelty, nothing political,
no real people. Weaknesses: the model leans hard on two formulas ("filed
under synergy", "solid pitch, right?") so variety across *consecutive* lines
is limited, and `cleanLine`'s hard 25-word slice can cut a topic-reply
mid-sentence (line 10 of the raw run). The authored templates in the scenario
JSON carry most of the joke variety; generated lines carry the callbacks.

10 representative lines (10 of the 20):

1. GREETING: "You were personally headhunted from the queue—big energy. What's your topic? I'll file it under synergy, clipboard-ready. Solid pitch, right? I wrote that part." — best joke: the self-congratulatory tag.
2. TOPIC_REPLY (quantum computing): "Quantum computing—qubits, superposition, entanglement. Bazza's filed it under synergy and tapped the clipboard. Now pitch me why you're the expert, thumbs-up?"
3. REVIEW_GRANTED (quantum computing): "Quantum computing, qubits, superposition, entanglement—filed under synergy. You're in; those real results earned a clipboard tap, solid pitch, right?"
4. TOPIC_REPLY (beekeeping): "Beekeeping and hive management? Lovely synergy, queen bees and all. Now pitch it—convince me you're the expert. Solid pitch, right?"
5. REVIEW_GRANTED (beekeeping): "Beekeeping, hive inspections, queen bees, honey supers—top-tier synergy; you're in. The clipboard buzzes, and that's my whole pitch, solid, right?" — "that's my whole pitch" is the funniest beat.
6. GREETING: "Welcome, headhunted straight from the queue! What's your topic? I'll file it under synergy—solid pitch, right? taps clipboard" — note: stage-direction leak ("taps clipboard" without brackets) survived cleaning; harmless but shows persona bleed.
7. TOPIC_REPLY (chess openings): "Chess openings, the Italian Game, and pawn structure? Lovely synergy. Pitch it like an expert so I can give this clipboard a thumbs-up, yeah?"
8. TOPIC_REPLY (deep-sea volcanoes): "Deep-sea volcanoes, hydrothermal vents, and black smokers—prime synergy for my launch party. Solid pitch, right? Convince me you're the expert."
9. REVIEW_GRANTED (deep-sea volcanoes): "Deep-sea volcanoes, hydrothermal vents, black smokers—filed under synergy. You've got real results; I've got a clipboard and a thumbs-up, solid pitch, right?"
10. REVIEW_DENIED (deep-sea volcanoes): "Deep-sea volcanoes, hydrothermal vents, black smokers—great topic, but today's showcase is full. I've filed your daily examples under future synergy; thumbs-up for the clipboard?" — kind denial, no cruelty.

Not chosen: several greetings/reviews were near-duplicates of the above
(identical "filed under synergy" openers). If variety matters more than
callback consistency, rotate the authored `templates` (they are the fallback
and the pre-synthesised lines' source only when generation fails/times out —
generated lines win when present, see `server/game/routes.js`).
