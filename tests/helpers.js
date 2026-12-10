// Test helpers: run an Express app on a random port and call it with fetch.
import '../shared/env.js';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';

export async function serve(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${server.address().port}`;
      resolve({ url, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) });
    });
  });
}

export async function req(base, path, { method = 'GET', body, token } = {}) {
  const r = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

/** Signs a token the same way API 1 does (for testing APIs 2 and 3 in isolation). */
export const tokenFor = (id, name = `User ${id}`) =>
  jwt.sign({ sub: String(id), username: `user${id}`, name, jti: randomUUID() }, process.env.JWT_SECRET, { expiresIn: '1h' });
