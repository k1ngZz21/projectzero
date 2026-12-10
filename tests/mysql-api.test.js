// API 1 (MySQL) tests. Uses the `<MYSQL_DATABASE>_test` database created by `npm run setup:mysql`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { serve, req } from './helpers.js';
import { createApp, createPool } from '../api-mysql/app.js';

const TEST_DB = `${process.env.MYSQL_DATABASE}_test`;
let pool, srv, A, B;

before(async () => {
  pool = createPool({ database: TEST_DB });
  for (const t of ['conversation_participants', 'conversations', 'auth_sessions', 'auth_credentials', 'users', 'transaction_log']) await pool.query(`DELETE FROM ${t}`);
  srv = await serve(createApp(pool));
});
after(async () => { await srv.close(); await pool.end(); });

const count = async (table) => (await pool.query(`SELECT COUNT(*) AS n FROM ${table}`))[0][0].n;

test('register creates user + credentials and returns a token; password is hashed', async () => {
  const r = await req(srv.url, '/api/auth/register', { method: 'POST', body: { username: 'tina', email: 'tina@test.dev', displayName: 'Tina', password: 'secret123' } });
  assert.equal(r.status, 201);
  assert.ok(r.body.data.token);
  A = r.body.data;
  const [[c]] = await pool.query('SELECT password_hash FROM auth_credentials WHERE user_id = ?', [A.user.id]);
  assert.match(c.password_hash, /^\$2[aby]\$11\$/);
  assert.notEqual(c.password_hash, 'secret123');
  B = (await req(srv.url, '/api/auth/register', { method: 'POST', body: { username: 'omar', email: 'omar@test.dev', displayName: 'Omar', password: 'secret123' } })).body.data;
});

test('invalid input is rejected with 422 and field details', async () => {
  const r = await req(srv.url, '/api/auth/register', { method: 'POST', body: { username: 'X!', email: 'nope', password: 'short' } });
  assert.equal(r.status, 422);
  assert.equal(r.body.ok, false);
  assert.equal(r.body.error.code, 'VALIDATION_FAILED');
  assert.ok(r.body.error.details.username && r.body.error.details.email && r.body.error.details.password);
});

test('duplicate username returns 409', async () => {
  const r = await req(srv.url, '/api/auth/register', { method: 'POST', body: { username: 'tina', email: 'other@test.dev', displayName: 'T2', password: 'secret123' } });
  assert.equal(r.status, 409);
});

test('SQL injection attempt in login is treated as plain data', async () => {
  const r = await req(srv.url, '/api/auth/login', { method: 'POST', body: { login: "tina' OR '1'='1", password: "x' OR '1'='1" } });
  assert.equal(r.status, 401);
  const s = await req(srv.url, `/api/users?search=${encodeURIComponent("%' OR 1=1 -- ")}`, { token: A.token });
  assert.equal(s.status, 200);
  assert.equal(s.body.data.length, 0);
});

test('login: wrong password 401, right password 200', async () => {
  assert.equal((await req(srv.url, '/api/auth/login', { method: 'POST', body: { login: 'tina', password: 'wrongpass1' } })).status, 401);
  const ok = await req(srv.url, '/api/auth/login', { method: 'POST', body: { login: 'TINA@test.dev', password: 'secret123' } });
  assert.equal(ok.status, 200);
  A = ok.body.data;
});

test('create conversation COMMITs conversation + participants together', async () => {
  const before = { c: await count('conversations'), p: await count('conversation_participants') };
  const r = await req(srv.url, '/api/conversations', { method: 'POST', token: A.token, body: { type: 'direct', participantIds: [B.user.id] } });
  assert.equal(r.status, 201);
  assert.equal(r.body.meta.transaction.outcome, 'COMMIT');
  assert.equal(r.body.data.participants.length, 2);
  assert.equal(await count('conversations'), before.c + 1);
  assert.equal(await count('conversation_participants'), before.p + 2);
  const again = await req(srv.url, '/api/conversations', { method: 'POST', token: A.token, body: { type: 'direct', participantIds: [B.user.id] } });
  assert.equal(again.status, 200, 'duplicate direct chat returns the existing one');
  assert.equal(again.body.data.id, r.body.data.id);
});

test('unknown participant ROLLs BACK: no partial conversation row remains', async () => {
  const before = { c: await count('conversations'), p: await count('conversation_participants') };
  const r = await req(srv.url, '/api/conversations', { method: 'POST', token: A.token, body: { type: 'group', title: 'Broken', participantIds: [B.user.id, 999999] } });
  assert.equal(r.status, 422);
  assert.equal(r.body.error.code, 'UNKNOWN_PARTICIPANT');
  assert.equal(r.body.error.details.transaction.outcome, 'ROLLBACK');
  assert.equal(await count('conversations'), before.c);
  assert.equal(await count('conversation_participants'), before.p);
  const [[log]] = await pool.query("SELECT outcome FROM transaction_log ORDER BY id DESC LIMIT 1");
  assert.equal(log.outcome, 'ROLLBACK');
});

test('demo endpoint: commit adds rows, rollback leaves counts unchanged', async () => {
  const c = await req(srv.url, '/api/demo/transaction', { method: 'POST', token: A.token, body: { mode: 'commit' } });
  assert.equal(c.body.data.outcome, 'COMMIT');
  assert.equal(c.body.data.verified, true);
  const r = await req(srv.url, '/api/demo/transaction', { method: 'POST', token: A.token, body: { mode: 'rollback' } });
  assert.equal(r.body.data.outcome, 'ROLLBACK');
  assert.equal(r.body.data.verified, true);
  assert.deepEqual(r.body.data.before, r.body.data.after);
});

test('participants: membership check, non-member gets 404, owner can add and remove', async () => {
  const C = (await req(srv.url, '/api/auth/register', { method: 'POST', body: { username: 'cara', email: 'cara@test.dev', displayName: 'Cara', password: 'secret123' } })).body.data;
  const g = (await req(srv.url, '/api/conversations', { method: 'POST', token: A.token, body: { type: 'group', title: 'Team', participantIds: [B.user.id] } })).body.data;
  assert.equal((await req(srv.url, `/api/conversations/${g.id}/membership`, { token: C.token })).body.data.isMember, false);
  assert.equal((await req(srv.url, `/api/conversations/${g.id}`, { token: C.token })).status, 404);
  assert.equal((await req(srv.url, `/api/conversations/${g.id}/participants`, { method: 'POST', token: B.token, body: { userId: C.user.id } })).status, 403, 'members cannot add');
  assert.equal((await req(srv.url, `/api/conversations/${g.id}/participants`, { method: 'POST', token: A.token, body: { userId: C.user.id } })).status, 201);
  assert.equal((await req(srv.url, `/api/conversations/${g.id}/membership`, { token: C.token })).body.data.isMember, true);
  const leave = await req(srv.url, `/api/conversations/${g.id}/participants/${A.user.id}`, { method: 'DELETE', token: A.token });
  assert.equal(leave.status, 200);
  const after = (await req(srv.url, `/api/conversations/${g.id}`, { token: B.token })).body.data;
  assert.equal(after.participants.filter((p) => p.role === 'owner').length, 1, 'ownership was handed over in the same transaction');
});

test('logout revokes the session', async () => {
  assert.equal((await req(srv.url, '/api/auth/logout', { method: 'POST', token: B.token })).status, 200);
  const r = await req(srv.url, '/api/auth/me', { token: B.token });
  assert.equal(r.status, 401);
  assert.equal(r.body.error.code, 'SESSION_REVOKED');
});

test('database connection failure returns 503 DB_UNAVAILABLE as JSON', async () => {
  const badPool = createPool({ port: 1, database: TEST_DB, connectTimeout: 1000 });
  const bad = await serve(createApp(badPool));
  try {
    const r = await req(bad.url, '/api/health');
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { ok: false, error: { code: 'DB_UNAVAILABLE', message: 'MySQL database is unavailable' } });
  } finally { await bad.close(); await badPool.end().catch(() => {}); }
});
