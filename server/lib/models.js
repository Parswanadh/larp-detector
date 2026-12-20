// Model IDs (overridable via env at import time).
const env = process.env;

/** @type {{fast:string, strong:string, transcribe:string}} */
export const MODELS = {
  fast: env.MODEL_FAST || 'gpt-6-luna',
  strong: env.MODEL_STRONG || 'gpt-6-sol',
  transcribe: env.MODEL_TRANSCRIBE || 'gpt-transcribe',
};
