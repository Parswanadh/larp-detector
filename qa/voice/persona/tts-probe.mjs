// TTS expressiveness probe: same 6 playful lines x 3 delivery presets per
// provider (OpenAI gpt-4o-mini-tts instructions; Sarvam pace/pitch/speaker).
// Writes audio under /tmp/opencode/persona-playful/tts/ and prints a JSON
// summary (ffprobe-validated). Keys via project config only, never printed.
// NOTE: the author cannot hear audio — this measures validity/parameters
// only, never perceived quality. See docs/voice/PLAYFUL.md.
//
// Usage:
//   env -u OPENAI_API_KEY OPENAI_API_KEY_FILE=... SARVAM_API_KEY_FILE=... \
//     node qa/voice/persona/tts-probe.mjs [--out /tmp/opencode/persona-playful/tts]
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createTts, TTS_INSTRUCTIONS } from '../../../server/voice/tts.js';
import { TTS_DELIVERY } from '../../../server/voice/persona.js';

const args = process.argv.slice(2);
const outDir = (() => { const i = args.indexOf('--out'); return i >= 0 && args[i + 1] ? args[i + 1] : '/tmp/opencode/persona-playful/tts'; })();
mkdirSync(outDir, { recursive: true });

const LINES = [
  "Ohh, the LARPER has arrived! What's your topic?",
  "Oh wow, beekeeping today? Go on then — convince me you know your bees.",
  "Ugh, fine — I hate that that worked. You're in, expert.",
  "Nice try, tiny bow. That pitch needed facts, not dreams. Rematch?",
  "Wait wait wait — you actually knew that cold? Colour me fed.",
  "Mm, bold topic choice. I'm suspicious… but go on, impress me.",
];

const OPENAI_PRESETS = [
  { name: 'current', instructions: TTS_INSTRUCTIONS },
  { name: 'playful', instructions: TTS_DELIVERY.openai.instructions },
  { name: 'playful-brisk', instructions: 'Bouncy, teasing doorman, quick reactions, an audible grin. Vary pace a lot, land jokes with a tiny pause before the punchline, never flat, never announcer-like.' },
];
const SARVAM_PRESETS = [
  { name: 'current', sarvamPace: 1.0, sarvamPitch: 0.0, sarvamSpeaker: 'dev_en_conversational', sarvamModel: 'bulbul:v4-flash' },
  { name: 'recommended', sarvamPace: TTS_DELIVERY.sarvam.pace, sarvamPitch: TTS_DELIVERY.sarvam.pitch, sarvamSpeaker: 'dev_en_conversational', sarvamModel: 'bulbul:v4-flash' },
  { name: 'brisk-shubh-v3', sarvamPace: 1.2, sarvamPitch: 0.1, sarvamSpeaker: 'shubh', sarvamModel: 'bulbul:v3' },
];

function ffprobe(file) {
  try {
    const out = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration,size', '-of', 'json', file], { encoding: 'utf8' });
    const j = JSON.parse(out);
    return { valid: true, durationSec: j.format?.duration ? +Number(j.format.duration).toFixed(2) : null, bytes: j.format?.size ? Number(j.format.size) : null };
  } catch { return { valid: false }; }
}

const results = [];
for (const preset of OPENAI_PRESETS) {
  const tts = createTts({ provider: 'openai', instructions: preset.instructions });
  for (let i = 0; i < LINES.length; i++) {
    const file = join(outDir, `openai-${preset.name}-${i + 1}.mp3`);
    try {
      const buf = await tts.synthesize(LINES[i]);
      writeFileSync(file, buf);
      const probe = ffprobe(file);
      results.push({ provider: 'openai', preset: preset.name, line: i + 1, instructions: preset.instructions, ...probe, file });
    } catch { results.push({ provider: 'openai', preset: preset.name, line: i + 1, instructions: preset.instructions, valid: false, error: 'tts_unavailable', file }); }
  }
}
for (const preset of SARVAM_PRESETS) {
  const tts = createTts({ provider: 'sarvam', sarvamPace: preset.sarvamPace, sarvamPitch: preset.sarvamPitch, sarvamModel: preset.sarvamModel, sarvamSpeaker: preset.sarvamSpeaker, sarvamCodec: 'mp3' });
  for (let i = 0; i < LINES.length; i++) {
    const file = join(outDir, `sarvam-${preset.name}-${i + 1}.mp3`);
    try {
      const buf = await tts.synthesize(LINES[i]);
      writeFileSync(file, buf);
      const probe = ffprobe(file);
      results.push({ provider: 'sarvam', preset: preset.name, line: i + 1, pace: preset.sarvamPace, pitch: preset.sarvamPitch, speaker: preset.sarvamSpeaker, model: preset.sarvamModel, ...probe, file });
    } catch { results.push({ provider: 'sarvam', preset: preset.name, line: i + 1, pace: preset.sarvamPace, pitch: preset.sarvamPitch, speaker: preset.sarvamSpeaker, model: preset.sarvamModel, valid: false, error: 'tts_unavailable', file }); }
  }
}
const summary = {};
for (const r of results) {
  const k = `${r.provider}:${r.preset}`;
  summary[k] ??= { total: 0, valid: 0, durations: [] };
  summary[k].total++;
  if (r.valid) { summary[k].valid++; if (r.durationSec) summary[k].durations.push(r.durationSec); }
}
for (const k of Object.keys(summary)) {
  const d = summary[k].durations;
  summary[k].meanDurationSec = d.length ? +(d.reduce((a, b) => a + b, 0) / d.length).toFixed(2) : null;
  delete summary[k].durations;
}
console.log(JSON.stringify({ outDir, lines: LINES, summary, results }, null, 2));
