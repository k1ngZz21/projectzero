// API 2 (SQLite) tests. Uses a temporary database file; the MongoDB API is replaced by a fake fetch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve, req, tokenFor } from './helpers.js';
import { createApp } from '../api-sqlite/app.js';
import { openDatabase } from '../api-sqlite/db.js';

const dir = mkdtempSync(path.join(tmpdir(), 'linkup-sqlite-'));
const file = path.join(dir, 'test.db');
const T = tokenFor(7, 'Seven');
let db, srv;
let fakeMongo = async () => { throw new Error('not set'); };
const sent = [];

async function start() {
  db = openDatabase(file);
  srv = await serve(createApp(db, { fetchImpl: (...a) => fakeMongo(...a), mongoApiUrl: 'http://mongo.fake' }));
}
async function stop() { await srv.close(); db.close(); }
before(start);
after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });

test('requests without a token are rejected', async () => {
  const r = await req(srv.url, '/api/drafts');
  assert.equal(r.status, 401);
});

test('draft save, read, update and delete', async () => {
  let r = await req(srv.url, '/api/drafts/3', { method: 'PUT', token: T, body: { body: 'Hello draft', contextCard: { category: 'reminder', priority: 'high' } } });
  assert.equal(r.status, 200);
  r = await req(srv.url, '/api/drafts/3', { method: 'PUT', token: T, body: { body: 'Hello draft v2' } });
  assert.equal(r.body.data.body, 'Hello draft v2');
  assert.equal((await req(srv.url, '/api/drafts', { token: T })).body.data.length, 1, 'one draft per conversation');
  assert.equal((await req(srv.url, '/api/drafts/4', { method: 'PUT', token: T, body: { body: '   ' } })).status, 422);
  assert.equal((await req(srv.url, '/api/drafts/4', { method: 'PUT', token: T, body: { body: 'x', contextCard: { category: 'nope' } } })).status, 422);
  assert.equal((await req(srv.url, '/api/drafts/4', { method: 'PUT', token: T, body: { body: 'keep me' } })).status, 200);
  assert.equal((await req(srv.url, '/api/drafts/3', { method: 'DELETE', token: T })).body.data.deleted, 1);
});

test('drafts survive an application restart (data lives in the file)', async () => {
  await stop();
  await start();
  const r = await req(srv.url, '/api/drafts/4', { token: T });
  assert.equal(r.body.data.body, 'keep me');
});

test('queueing a message COMMITs queue row + pending_count together', async () => {
  const r = await req(srv.url, '/api/queue', { method: 'POST', token: T, body: { conversationId: 4, body: 'offline hello' } });
  assert.equal(r.status, 201);
  assert.equal(r.body.meta.transaction.outcome, 'COMMIT');
  assert.equal(r.body.meta.sync.pendingCount, 1);
  assert.equal(r.body.meta.sync.consistent, true);
  assert.equal((await req(srv.url, '/api/drafts/4', { token: T })).body.data, null, 'draft is consumed by the queue');
});

test('failed transaction ROLLs BACK: no queue row and no pending_count change', async () => {
  const r = await req(srv.url, '/api/demo/transaction', { method: 'POST', token: T, body: { mode: 'rollback', conversationId: 4 } });
  assert.equal(r.body.data.outcome, 'ROLLBACK');
  assert.match(r.body.data.error, /CHECK constraint failed/);
  assert.deepEqual(r.body.data.before, r.body.data.after);
  assert.equal(r.body.data.verified, true);
  const c = await req(srv.url, '/api/demo/transaction', { method: 'POST', token: T, body: { mode: 'commit', conversationId: 4 } });
  assert.equal(c.body.data.outcome, 'COMMIT');
  assert.equal(c.body.data.after.queueRows, c.body.data.before.queueRows + 1);
});

test('sync failure keeps messages queued and records the error', async () => {
  fakeMongo = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); };
  const r = await req(srv.url, '/api/sync', { method: 'POST', token: T });
  assert.equal(r.body.data.synced, 0);
  assert.equal(r.body.meta.sync.lastResult, 'failed');
  assert.equal(r.body.meta.sync.pendingCount, 2);
  const q = (await req(srv.url, '/api/queue?status=failed', { token: T })).body.data;
  assert.equal(q.length, 2);
  assert.match(q[0].lastError, /unreachable/);
});

test('sync success marks items synced, sends idempotency keys, and keeps pending_count consistent', async () => {
  fakeMongo = async (url, init) => {
    const b = JSON.parse(init.body);
    sent.push(b.clientMsgId);
    return new Response(JSON.stringify({ ok: true, data: { id: `remote-${b.clientMsgId.slice(0, 6)}` } }), { status: 201 });
  };
  const r = await req(srv.url, '/api/sync', { method: 'POST', token: T });
  assert.equal(r.body.data.synced, 2);
  assert.equal(r.body.meta.sync.pendingCount, 0);
  assert.equal(r.body.meta.sync.consistent, true);
  assert.ok(sent.every((id) => /^[0-9a-f-]{36}$/.test(id)));
  assert.equal((await req(srv.url, '/api/sync', { method: 'POST', token: T })).body.data.attempted, 0, 'nothing is sent twice');
});

test('saved messages and conversation cache', async () => {
  assert.equal((await req(srv.url, '/api/saved', { method: 'POST', token: T, body: { messageId: 'abc', conversationId: 4, message: { body: 'keep' } } })).status, 201);
  assert.equal((await req(srv.url, '/api/saved', { token: T })).body.data[0].message.body, 'keep');
  const c = await req(srv.url, '/api/cache/conversations', { method: 'PUT', token: T, body: { conversations: [{ id: 4, title: 'Team' }] } });
  assert.equal(c.body.meta.transaction.outcome, 'COMMIT');
  assert.equal((await req(srv.url, '/api/cache/conversations', { token: T })).body.data[0].title, 'Team');
  assert.equal((await req(srv.url, '/api/cache/conversations', { method: 'PUT', token: T, body: { conversations: 'nope' } })).status, 422);
});

test('users only see their own local data', async () => {
  const other = tokenFor(8);
  assert.equal((await req(srv.url, '/api/drafts', { token: other })).body.data.length, 0);
  assert.equal((await req(srv.url, '/api/saved', { token: other })).body.data.length, 0);
});

test('database connection failure returns 503 DB_UNAVAILABLE', async () => {
  db.close();
  const r = await req(srv.url, '/api/drafts', { token: T });
  assert.equal(r.status, 503);
  assert.equal(r.body.error.code, 'DB_UNAVAILABLE');
  db = openDatabase(file); // reopen so after() can close cleanly
  await srv.close();
  srv = await serve(createApp(db, { fetchImpl: fakeMongo }));
});
