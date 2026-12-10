// Thin clients for the three LinkUp APIs. The browser never talks to a database directly.
const cfg = window.LINKUP_CONFIG;
const KEY = 'linkup.session';

export const session = {
  get() { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } },
  set(s) { localStorage.setItem(KEY, JSON.stringify(s)); },
  clear() { localStorage.removeItem(KEY); },
};

export class ApiError extends Error {
  constructor(service, status, code, message, details) {
    super(message);
    Object.assign(this, { service, status, code, details });
    this.network = code === 'NETWORK';
  }
}

let onUnauthorized = () => {};
export const setUnauthorizedHandler = (fn) => { onUnauthorized = fn; };

async function request(service, base, path, { method = 'GET', body, auth = true } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const token = session.get()?.token;
  if (auth && token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(service, 0, 'NETWORK', `${service} is unreachable. Is it running?`);
  }
  const json = await res.json().catch(() => null);
  if (!json) throw new ApiError(service, res.status, 'BAD_RESPONSE', `${service} returned an unreadable response`);
  if (!json.ok) {
    const e = json.error || {};
    if (res.status === 401 && auth && token) onUnauthorized(e.message);
    throw new ApiError(service, res.status, e.code, e.message || 'Request failed', e.details);
  }
  return json; // { ok, data, meta? }
}

const svc = (service, base) => ({
  get: (p) => request(service, base, p),
  post: (p, body = {}) => request(service, base, p, { method: 'POST', body }),
  put: (p, body = {}) => request(service, base, p, { method: 'PUT', body }),
  patch: (p, body = {}) => request(service, base, p, { method: 'PATCH', body }),
  del: (p) => request(service, base, p, { method: 'DELETE' }),
  publicPost: (p, body) => request(service, base, p, { method: 'POST', body, auth: false }),
  health: () => request(service, base, '/api/health', { auth: false }),
});

export const mysqlApi = svc('MySQL API', cfg.mysqlApi);
export const sqliteApi = svc('SQLite API', cfg.sqliteApi);
export const mongoApi = svc('MongoDB API', cfg.mongoApi);
