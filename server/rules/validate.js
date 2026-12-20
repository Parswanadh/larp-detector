// Strict request validation for rule create/update. Messages are human-readable.

export const CATEGORIES = ['content', 'delivery', 'video'];
export const SIGNALS = ['transcript', 'audio', 'video'];
export const FIELDS = ['name', 'description', 'category', 'signal', 'weight', 'enabled', 'prompt'];
const REQUIRED_ON_CREATE = ['name', 'category', 'signal', 'weight', 'prompt'];

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** slug(name): lowercase, non-alphanumerics -> '-', collapse/trim dashes, max 64. */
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

function checkField(field, value, errors, out) {
  switch (field) {
    case 'name': {
      if (typeof value !== 'string') return errors.push({ field, message: 'must be a string' });
      const v = value.trim();
      if (v.length < 2 || v.length > 60) return errors.push({ field, message: 'must be 2-60 characters' });
      out.name = v;
      return;
    }
    case 'description': {
      if (typeof value !== 'string') return errors.push({ field, message: 'must be a string' });
      const v = value.trim();
      if (v.length > 240) return errors.push({ field, message: 'must be at most 240 characters' });
      out.description = v;
      return;
    }
    case 'prompt': {
      if (typeof value !== 'string') return errors.push({ field, message: 'must be a string' });
      const v = value.trim();
      if (v.length < 10 || v.length > 1000) return errors.push({ field, message: 'must be 10-1000 characters' });
      out.prompt = v;
      return;
    }
    case 'category':
      if (!CATEGORIES.includes(value)) return errors.push({ field, message: `must be one of ${CATEGORIES.join('|')}` });
      out.category = value;
      return;
    case 'signal':
      if (!SIGNALS.includes(value)) return errors.push({ field, message: `must be one of ${SIGNALS.join('|')}` });
      out.signal = value;
      return;
    case 'weight':
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 100) {
        return errors.push({ field, message: 'must be an integer 1-100' });
      }
      out.weight = value;
      return;
    case 'enabled':
      if (typeof value !== 'boolean') return errors.push({ field, message: 'must be a boolean' });
      out.enabled = value;
      return;
  }
}

function validate(body, { requireAll }) {
  const errors = [];
  const out = {};
  if (!isPlainObject(body)) {
    return { errors: [{ field: '(body)', message: 'must be a JSON object' }] };
  }
  for (const key of Object.keys(body)) {
    if (!FIELDS.includes(key)) errors.push({ field: key, message: 'unknown field' });
  }
  if (requireAll) {
    for (const f of REQUIRED_ON_CREATE) {
      if (!(f in body) || body[f] === undefined) errors.push({ field: f, message: 'is required' });
    }
  } else if (!Object.keys(body).some((k) => FIELDS.includes(k)) && errors.length === 0) {
    errors.push({ field: '(body)', message: 'at least one field is required' });
  }
  for (const f of FIELDS) {
    if (f in body && body[f] !== undefined) checkField(f, body[f], errors, out);
  }
  return { errors, value: out };
}

export const validateCreate = (body) => {
  const r = validate(body, { requireAll: true });
  if (r.errors.length === 0) {
    r.value.description ??= '';
    r.value.enabled ??= true;
  }
  return r;
};

export const validateUpdate = (body) => validate(body, { requireAll: false });
