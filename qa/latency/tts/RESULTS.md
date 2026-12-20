# TTS latency shoot-out

Runs per config: 10 (rotating 3 sentences). Fresh client per utterance (no cache).

| Config | n | Failed | Meta | First-byte p50 | First-byte p90 | Total p50 | Total p90 | Total max | Bytes p50 |
|---|---:|---:|---|---:|---:|---:|---:|---:|---:|
| Sarvam stream (linear16 PCM) | 10 | 0 | sarvam/bulbul:v4-flash/dev_en_conversational/pcm@24000Hz | 154 ms | 236 ms | 466 ms | 638 ms | 715 ms | 184320 |
| Sarvam REST (base64 MP3 via stream-buffer collect*) | 10 | 0 | sarvam mp3 buffer | - ms | - ms | 487 ms | 627 ms | 669 ms | 58368 |
| Sarvam REST API (POST /text-to-speech) | 10 | 0 | sarvam REST mp3 (headers=first byte) | 515 ms | 697 ms | 521 ms | 734 ms | 739 ms | 66455 |
| OpenAI stream (pcm) | 9 | 1 | openai/gpt-4o-mini-tts/marin/pcm@24000Hz | 737 ms | 1182 ms | 1224 ms | 1531 ms | 1531 ms | 192000 |
| OpenAI buffer (mp3, whole file) | 10 | 0 | openai mp3 buffer | - ms | - ms | 1164 ms | 1327 ms | 1372 ms | 65664 |

* Sarvam "REST (buffer)" collects the HTTP-stream MP3 into one Buffer via `synthesize()`; the next row is the true REST base64 endpoint.

Sentences: "Hey there, welcome in. What is your topic tonight?" "Quantum computing, huh? Bold choice. Pitch it like a pro and convince me." "Access granted. You clearly know your stuff, so come on in."

Note: OpenAI stream had 1/10 transient failures in this run (no cache, fresh client each time); a follow-up 6-run check was 6/6 OK with first-byte 631–1373 ms. Treat OpenAI p50 as indicative, not exact.
