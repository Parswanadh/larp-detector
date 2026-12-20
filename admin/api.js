// Thin fetch wrapper. All URLs are relative (/api/...), token comes from sessionStorage.
const KEY = 'larp-admin-token';

export const tokenStore = {
  get() { try { return sessionStorage.getItem(KEY) || ''; } catch { return ''; } },
  set(t) { try { sessionStorage.setItem(KEY, t); } catch { /* storage disabled: session-only in memory is not supported */ } },
  clear() { try { sessionStorage.removeItem(KEY); } catch { /* ignore */ } },
};

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details || [];
  }
}

export async function api(method, path, body, tokenOverride) {
  const headers = { Authorization: `Bearer ${tokenOverride ?? tokenStore.get()}` };
  const init = { method, headers };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    throw new ApiError(0, 'network', 'Cannot reach the server. Check your connection and try again.');
  }
  if (res.status === 204) return null;
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok) {
    throw new ApiError(
      res.status,
      (data && data.error) || 'error',
      (data && data.message) || (res.status === 401 ? 'Unauthorized' : `Request failed (${res.status})`),
      data && data.details,
    );
  }
  return data;
}
