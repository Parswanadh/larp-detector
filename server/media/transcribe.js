// Transcription via the injected AI client (contracts/internal.md "Media").
// The ai object is dependency-injected: production passes the real client
// from server/lib/ai.js, tests pass a fake with a `transcribe` method.

export const DEFAULT_TRANSCRIBE_PROMPT =
  'Transcribe the audio verbatim, exactly as spoken. Keep filler words ' +
  'such as um, uh, and like, and keep repetitions, hesitations and false ' +
  'starts exactly as heard. Do not clean up, summarise, correct or ' +
  'paraphrase the speech; output only the transcript.';

/**
 * @param {{ai:{transcribe:(o:{filePath:string, prompt?:string}) => Promise<{text:string, latency_ms?:number}>},
 *          filePath:string, prompt?:string}} args
 * @returns {Promise<{text:string, word_count:number, latency_ms:number}>}
 */
export async function transcribeClip({ ai, filePath, prompt } = {}) {
  if (!ai || typeof ai.transcribe !== 'function') {
    throw new TypeError('transcribeClip requires an ai object with a transcribe() method');
  }
  if (!filePath || typeof filePath !== 'string') {
    throw new TypeError('transcribeClip requires a filePath string');
  }

  const effectivePrompt =
    typeof prompt === 'string' && prompt.trim() ? prompt : DEFAULT_TRANSCRIBE_PROMPT;

  const started = Date.now();
  const result = await ai.transcribe({ filePath, prompt: effectivePrompt });
  const elapsed = Date.now() - started;

  const rawText = typeof result === 'string' ? result : (result?.text ?? '');
  const text = String(rawText ?? '').trim();
  const word_count = text ? text.split(/\s+/).filter(Boolean).length : 0;
  const latencyMs =
    result && Number.isFinite(result.latency_ms) ? result.latency_ms : elapsed;

  return { text, word_count, latency_ms: latencyMs };
}
