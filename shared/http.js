// Generic HTTP helpers shared by the three APIs. Nothing here touches a database.
import jwt from 'jsonwebtoken';
import { required, optional } from './env.js';

/** Error type that carries an HTTP status and a stable machine-readable code. */
export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Consistent success envelope: { ok: true, data, meta? } */
export function send(res, status, data, meta) {
  const body = { ok: true, data };
  if (meta) body.meta = meta;
  res.status(status).json(body);
}

/** CORS for the web UI origin only. */
export function cors(req, res, next) {
  const allowed = optional('CORS_ORIGIN', 'http://localhost:5100').split(',');
  const origin = req.headers.origin;
  if (origin && allowed.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}

/** Verifies the bearer token issued by the MySQL API. Sets req.user = { id, username, displayName }. */
export function requireAuth(req, _res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return next(new ApiError(401, 'AUTH_REQUIRED', 'Sign in required'));
  try {
    const payload = jwt.verify(token, required('JWT_SECRET'));
    req.user = { id: Number(payload.sub), username: payload.username, displayName: payload.name, jti: payload.jti };
    req.token = token;
    next();
  } catch {
    next(new ApiError(401, 'INVALID_TOKEN', 'Session expired or invalid. Please sign in again.'));
  }
}

export const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** 404 + error handler producing { ok:false, error:{ code, message, details? } }. */
export function finalHandlers(app, serviceName, mapError = () => null) {
  app.use((req, _res, next) => next(new ApiError(404, 'NOT_FOUND', `No route ${req.method} ${req.path}`)));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    let e = err instanceof ApiError ? err : mapError(err);
    if (!e && err.type === 'entity.parse.failed') e = new ApiError(400, 'BAD_JSON', 'Request body is not valid JSON');
    if (!e && err.type === 'entity.too.large') e = new ApiError(413, 'TOO_LARGE', 'Request body too large');
    if (!e) {
      console.error(`[${serviceName}] ${req.method} ${req.path}`, err);
      e = new ApiError(500, 'INTERNAL', 'Unexpected server error');
    }
    const body = { ok: false, error: { code: e.code, message: e.message } };
    if (e.details) body.error.details = e.details;
    res.status(e.status).json(body);
  });
}

// ---------- Validation helpers ----------
export function validate(input, rules) {
  const errors = {};
  const out = {};
  for (const [field, rule] of Object.entries(rules)) {
    let v = input?.[field];
    if (typeof v === 'string' && rule.trim !== false) v = v.trim();
    if (v === undefined || v === null || v === '') {
      if (rule.required) errors[field] = 'is required';
      else if (rule.default !== undefined) out[field] = rule.default;
      continue;
    }
    switch (rule.type) {
      case 'string':
        if (typeof v !== 'string') { errors[field] = 'must be text'; continue; }
        if (rule.min && v.length < rule.min) { errors[field] = `must be at least ${rule.min} characters`; continue; }
        if (rule.max && v.length > rule.max) { errors[field] = `must be at most ${rule.max} characters`; continue; }
        if (rule.pattern && !rule.pattern.test(v)) { errors[field] = rule.patternMessage || 'has an invalid format'; continue; }
        if (rule.enum && !rule.enum.includes(v)) { errors[field] = `must be one of: ${rule.enum.join(', ')}`; continue; }
        break;
      case 'int':
        v = Number(v);
        if (!Number.isInteger(v) || v < (rule.min ?? 1)) { errors[field] = 'must be a positive whole number'; continue; }
        if (rule.max && v > rule.max) { errors[field] = `must be at most ${rule.max}`; continue; }
        break;
      case 'bool':
        if (typeof v !== 'boolean') { errors[field] = 'must be true or false'; continue; }
        break;
      case 'intArray':
        if (!Array.isArray(v) || v.some((x) => !Number.isInteger(Number(x)) || Number(x) < 1)) { errors[field] = 'must be a list of user ids'; continue; }
        v = [...new Set(v.map(Number))];
        if (rule.min && v.length < rule.min) { errors[field] = `needs at least ${rule.min} item(s)`; continue; }
        if (rule.max && v.length > rule.max) { errors[field] = `allows at most ${rule.max} items`; continue; }
        break;
      case 'date': {
        const d = new Date(v);
        if (Number.isNaN(d.getTime())) { errors[field] = 'must be a valid date'; continue; }
        v = d;
        break;
      }
      case 'any':
        break;
      default:
        throw new Error(`Unknown rule type ${rule.type}`);
    }
    out[field] = v;
  }
  if (Object.keys(errors).length) throw new ApiError(422, 'VALIDATION_FAILED', 'Some fields are invalid', errors);
  return out;
}
