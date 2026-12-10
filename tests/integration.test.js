// End-to-end: the three real APIs talk to each other over HTTP using the test databases.
// MySQL API (membership) <- MongoDB API (messages) <- SQLite API (offline queue sync).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { serve, req } from './helpers.js';
import { createApp as mysqlApp, createPool } from '../api-mysql/app.js';
import { createApp as sqliteApp } from '../api-sqlite/app.js';
import { openDatabase } from '../api-sqlite/db.js';
import { createApp as mongoApp } from '../api-mongo/app.js';
import { connectMongo, ensureSchema } from '../api-mongo/db.js';

const dir = mkdtempSync(path.join(tmpdir(), 'linkup-int-'));
let pool, mongo, sqlite, M, G, S, ana, bo, cid;

before(async () => {
  pool = createPool({ database: `${process.env.MYSQL_DATABASE}_test` });
  for (const t of ['conversation_participants', 'conversations', 'auth_sessions', 'auth_credentials', 'users', 'transaction_log']) await pool.query(`DELETE FROM ${t}`);
  M = await serve(mysqlApp(pool));
  mongo = await connectMongo(process.env.MONGO_URI, `${process.env.MONGO_DB}_test`);
  await ensureSchema(mongo.db);
  for (const c of ['messages', 'reactions', 'message_events', 'conversation_stats', 'tx_log']) await mongo.db.collection(c).deleteMany({});
  process.env.MYSQL_API_URL = M.url;
  G = await serve(mongoApp(mongo));
  sqlite = openDatabase(path.join(dir, 'int.db'));
  S = await serve(sqliteApp(sqlite, { mongoApiUrl: G.url }));
});
after(async () => {
  await Promise.all([M.close(), G.close(), S.close()]);
  await pool.end(); await mongo.client.close(); sqlite.close();
  rmSync(dir, { recursive: true, force: true });
});

test('one login token (issued by the MySQL API) works on all three APIs', async () => {
  ana = (await req(M.url, '/api/auth/register', { method: 'POST', body: { username: 'ana', email: 'ana@t.dev', displayName: 'Ana', password: 'secret123' } })).body.data;
  bo = (await req(M.url, '/api/auth/register', { method: 'POST', body: { username: 'bob', email: 'bob@t.dev', displayName: 'Bob', password: 'secret123' } })).body.data;
  cid = (await req(M.url, '/api/conversations', { method: 'POST', token: ana.token, body: { type: 'direct', participantIds: [bo.user.id] } })).body.data.id;
  assert.equal((await req(G.url, `/api/conversations/${cid}/messages`, { token: ana.token })).status, 200);
  assert.equal((await req(S.url, '/api/drafts', { token: ana.token })).status, 200);
});

test('MongoDB API enforces MySQL membership via the MySQL API', async () => {
  const eve = (await req(M.url, '/api/auth/register', { method: 'POST', body: { username: 'eve', email: 'eve@t.dev', displayName: 'Eve', password: 'secret123' } })).body.data;
  assert.equal((await req(G.url, `/api/conversations/${cid}/messages`, { token: eve.token })).status, 403);
});

test('offline queue (SQLite) syncs to MongoDB; retry never duplicates', async () => {
  await req(S.url, '/api/queue', { method: 'POST', token: ana.token, body: { conversationId: cid, body: 'written offline', contextCard: { category: 'important', priority: 'high' } } });
  const s = await req(S.url, '/api/sync', { method: 'POST', token: ana.token });
  assert.equal(s.body.data.synced, 1);
  const [item] = (await req(S.url, '/api/queue', { token: ana.token })).body.data;
  // Simulate "response lost": mark it pending again and resend with the same client_msg_id.
  sqlite.prepare("UPDATE offline_queue SET status = 'pending' WHERE id = ?").run(item.id);
  sqlite.prepare('UPDATE sync_state SET pending_count = pending_count + 1').run();
  const again = await req(S.url, '/api/sync', { method: 'POST', token: ana.token });
  assert.equal(again.body.data.results[0].remoteMessageId, item.remoteMessageId, 'same MongoDB document returned');
  const msgs = (await req(G.url, `/api/conversations/${cid}/messages`, { token: bo.token })).body.data;
  assert.equal(msgs.length, 1, 'exactly one message in MongoDB');
  assert.equal(msgs[0].contextCard.category, 'important');
  assert.equal(msgs[0].clientMsgId, item.clientMsgId);
});

test('MySQL API down: MongoDB API answers 503 and the SQLite queue keeps the message for later', async () => {
  await M.close();
  const direct = await req(G.url, `/api/conversations/${cid + 1000}/messages`, { method: 'POST', token: ana.token, body: { body: 'x' } });
  assert.equal(direct.status, 503);
  assert.equal(direct.body.error.code, 'MEMBERSHIP_UNAVAILABLE');
  await req(S.url, '/api/queue', { method: 'POST', token: ana.token, body: { conversationId: cid + 1000, body: 'while MySQL is down' } });
  const s = await req(S.url, '/api/sync', { method: 'POST', token: ana.token });
  assert.equal(s.body.data.synced, 0);
  assert.equal(s.body.meta.sync.consistent, true);
  const failed = (await req(S.url, '/api/queue?status=failed', { token: ana.token })).body.data;
  assert.equal(failed.length, 1);
  assert.match(failed[0].lastError, /Cannot verify conversation membership/);
});
