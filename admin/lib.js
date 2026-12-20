// Pure helpers (no DOM, no fetch) so they can be imported by Node tests too.
// Validation mirrors contracts/api.md "Validation".

export const LIMITS = Object.freeze({
  name: { min: 2, max: 60 },
  description: { max: 240 },
  prompt: { min: 10, max: 1000 },
  weight: { min: 1, max: 100 },
});
export const CATEGORIES = Object.freeze(['content', 'delivery', 'video']);
export const SIGNALS = Object.freeze(['transcript', 'audio', 'video']);
export const RULE_FIELDS = Object.freeze([
  'name', 'description', 'category', 'signal', 'weight', 'enabled', 'prompt',
]);

/** Best-effort mirror of the server's "id = slug of name" (contract does not spell out the algorithm). */
export function slugify(name) {
  return String(name)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

/** Validate a single field. Returns an error message string or null. */
export function validateField(field, value) {
  switch (field) {
    case 'name': {
      if (typeof value !== 'string') return 'must be text';
      const n = value.trim().length;
      if (n < LIMITS.name.min || n > LIMITS.name.max) {
        return `must be ${LIMITS.name.min}-${LIMITS.name.max} characters`;
      }
      return null;
    }
    case 'description':
      if (typeof value !== 'string') return 'must be text';
      return value.length > LIMITS.description.max
        ? `must be at most ${LIMITS.description.max} characters` : null;
    case 'prompt': {
      if (typeof value !== 'string') return 'must be text';
      const n = value.length;
      if (n < LIMITS.prompt.min || n > LIMITS.prompt.max) {
        return `must be ${LIMITS.prompt.min}-${LIMITS.prompt.max} characters`;
      }
      return null;
    }
    case 'category':
      return CATEGORIES.includes(value) ? null : `must be one of ${CATEGORIES.join(', ')}`;
    case 'signal':
      return SIGNALS.includes(value) ? null : `must be one of ${SIGNALS.join(', ')}`;
    case 'weight':
      return Number.isInteger(value) && value >= LIMITS.weight.min && value <= LIMITS.weight.max
        ? null : `must be a whole number ${LIMITS.weight.min}-${LIMITS.weight.max}`;
    case 'enabled':
      return typeof value === 'boolean' ? null : 'must be true or false';
    default:
      return 'unknown field';
  }
}

/**
 * Validate an object of rule fields.
 * partial=false: all required fields (name, category, signal, weight, prompt) must be present.
 * Returns [{field, message}] (empty when valid), same shape as server `details`.
 */
export function validateRule(input, { partial = false } = {}) {
  const errors = [];
  const required = ['name', 'category', 'signal', 'weight', 'prompt'];
  for (const key of Object.keys(input)) {
    if (!RULE_FIELDS.includes(key)) errors.push({ field: key, message: 'unknown field' });
  }
  if (partial && Object.keys(input).length === 0) {
    errors.push({ field: '', message: 'no fields to update' });
  }
  for (const field of RULE_FIELDS) {
    if (!(field in input)) {
      if (!partial && required.includes(field)) errors.push({ field, message: 'is required' });
      continue;
    }
    const msg = validateField(field, input[field]);
    if (msg) errors.push({ field, message: msg });
  }
  return errors;
}

/** Fields of `next` that differ from `orig` (name compared trimmed). Used so PUT sends only changes. */
export function diffRule(orig, next) {
  const out = {};
  for (const field of RULE_FIELDS) {
    if (!(field in next)) continue;
    let a = orig[field];
    let b = next[field];
    if (field === 'name') { a = String(a).trim(); b = String(b).trim(); }
    if (a !== b) out[field] = b;
  }
  return out;
}

/** Turn server `details[]` into {field: message} (first message per field wins). */
export function detailsToMap(details) {
  const map = {};
  if (!Array.isArray(details)) return map;
  for (const d of details) {
    if (!d || typeof d !== 'object') continue;
    const key = typeof d.field === 'string' ? d.field : '';
    if (!(key in map)) map[key] = String(d.message ?? 'invalid');
  }
  return map;
}

/**
 * Weight share of each enabled rule, as the server defines it:
 * weight / sum(enabled weights) * 100, one decimal. Disabled rules get null.
 */
export function computeShares(rules) {
  const enabled = rules.filter((r) => r.enabled);
  const totalWeight = enabled.reduce((s, r) => s + r.weight, 0);
  const shares = new Map();
  for (const r of rules) {
    shares.set(r.id, r.enabled && totalWeight > 0 ? Math.round((r.weight / totalWeight) * 1000) / 10 : null);
  }
  return { totalWeight, enabledCount: enabled.length, shares };
}

export function formatShare(n) {
  return n == null ? 'off' : `${n.toFixed(1)}%`;
}
