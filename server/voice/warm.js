// Fire-and-forget warm-up for the fast model (keeps TLS/model warm, kills cold spikes).
// Never throws, never logs secrets. Skips injected fakes (they record calls).
export function isFakeAi(ai) { return Boolean(ai && Array.isArray(ai.calls)); }

export async function warmOnce({ ai, models, timeoutMs = 8000 } = {}) {
  if (!ai?.respond || isFakeAi(ai)) return false;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs); timer.unref?.();
    try {
      await ai.respond({
        model: models?.fast || process.env.MODEL_FAST || 'gpt-6-luna',
        instructions: 'Reply with the single word: ok',
        input: 'warm',
        reasoning_effort: 'none',
        max_output_tokens: 1,
        signal: controller.signal,
      });
    } finally { clearTimeout(timer); }
    return true;
  } catch { return false; }
}

export function startWarmTimer({ ai, models, intervalMs, onWarm } = {}) {
  const ms = intervalMs !== undefined ? Number(intervalMs)
    : (process.env.WARM_INTERVAL_MS !== undefined && process.env.WARM_INTERVAL_MS !== '' ? Number(process.env.WARM_INTERVAL_MS) : 45000);
  if (!Number.isFinite(ms) || ms <= 0 || !ai?.respond || isFakeAi(ai)) return { stop() {}, intervalMs: ms };
  const timer = setInterval(() => { warmOnce({ ai, models }).then((ok) => onWarm?.(ok)).catch(() => {}); }, Math.floor(ms));
  timer.unref?.();
  return { stop() { clearInterval(timer); }, intervalMs: ms, timer };
}
