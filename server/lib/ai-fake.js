/**
 * Fake AI client for offline tests.
 * Each handler is a function(call) => result (sync or async) OR a static result.
 * Every invocation is recorded on `fake.calls` as `{kind, args}` (even if it throws).
 * @param {{transcribe?: any, respond?: any}} [handlers]
 */
export function createFakeAi(handlers = {}) {
  const { transcribe, respond } = handlers || {};
  /** @type {{kind:'transcribe'|'respond', args:any}[]} */
  const calls = [];

  function cloneStatic(v) {
    if (v === null || typeof v !== 'object') return v;
    try { return structuredClone(v); } catch { return v; }
  }

  async function run(kind, handler, args) {
    calls.push({ kind, args });
    if (typeof handler === 'function') return await handler(args);
    if (handler !== undefined) return cloneStatic(handler);
    // Sensible defaults when no handler was supplied.
    if (kind === 'transcribe') {
      return { text: '', languages: [], latency_ms: 0, model: 'gpt-transcribe' };
    }
    const hasSchema = Boolean(args && typeof args === 'object' && args.schema);
    return {
      text: hasSchema ? '{}' : '',
      json: hasSchema ? {} : null,
      usage: { input_tokens: 0, output_tokens: 0 },
      latency_ms: 0,
      model: (args && args.model) || 'fake',
    };
  }

  const fake = {
    calls,
    transcribe: (args) => run('transcribe', transcribe, args),
    respond: (args) => run('respond', respond, args),
  };
  return fake;
}
