// API 3 (MongoDB) tests. Uses the `<MONGO_DB>_test` database (replica set required for transactions).
// Conversation membership normally comes from the MySQL API; here it is stubbed so API 3 is tested alone.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { serve, req, tokenFor } from './helpers.js';
import { createApp } from '../api-mongo/app.js';
import { connectMongo, ensureSchema } from '../api-mongo/db.js';

const A = tokenFor(1, 'Ana');
const B = tokenFor(2, 'Bo');
const C = tokenFor(3, 'Cy'); // not a member of conversation 1
const members = { 1: [1, 2] };
let mongo, srv, msg;

before(async () => {
  mongo = await connectMongo(process.env.MONGO_URI, `${process.env.MONGO_DB}_test`);
  await ensureSchema(mongo.db);
  for (const c of ['messages', 'reactions', 'message_events', 'conversation_stats', 'tx_log']) await mongo.db.collection(c).deleteMany({});
  srv = await serve(createApp(mongo, {
    membership: async (r, cid) => (members[cid] || []).includes(r.user.id),
    listConversationIds: async (r) => Object.keys(members).map(Number).filter((cid) => members[cid].includes(r.user.id)),
  }));
});
after(async () => { await srv.close(); await mongo.client.close(); });

const count = (c) => mongo.db.collection(c).countDocuments();

test('send message with context card COMMITs message + event + stats', async () => {
  const r = await req(srv.url, '/api/conversations/1/messages', { method: 'POST', token: A, body: {
    body: 'Project meeting is moved to Friday',
    contextCard: { category: 'reminder', priority: 'high', description: 'Friday 9am', expiresAt: new Date(Date.now() + 86400000).toISOString() },
    attachments: [{ kind: 'file', name: 'agenda.pdf', mimeType: 'application/pdf', sizeBytes: 1200 }],
  } });
  assert.equal(r.status, 201);
  assert.equal(r.body.meta.transaction.outcome, 'COMMIT');
  assert.equal(r.body.data.contextCard.category, 'reminder');
  assert.equal(r.body.data.status, 'sent');
  msg = r.body.data;
  assert.equal(await count('messages'), 1);
  assert.equal(await count('message_events'), 1);
  assert.equal((await mongo.db.collection('conversation_stats').findOne({ conversationId: 1 })).messageCount, 1);
});

test('invalid input: empty body, bad card, bad attachment -> 422', async () => {
  for (const body of [{ body: '' }, { body: 'x', contextCard: { category: 'gossip' } }, { body: 'x', attachments: [{ kind: 'link', name: 'l', url: 'javascript:alert(1)' }] }]) {
    const r = await req(srv.url, '/api/conversations/1/messages', { method: 'POST', token: A, body });
    assert.equal(r.status, 422, JSON.stringify(body));
  }
});

test('non-members cannot read or write', async () => {
  assert.equal((await req(srv.url, '/api/conversations/1/messages', { token: C })).status, 403);
  assert.equal((await req(srv.url, '/api/conversations/1/messages', { method: 'POST', token: C, body: { body: 'hi' } })).status, 403);
});

test('history retrieval marks delivered; read endpoint marks read', async () => {
  const r = await req(srv.url, '/api/conversations/1/messages', { token: B });
  assert.equal(r.body.data.length, 1);
  assert.equal(r.body.data[0].status, 'delivered');
  await req(srv.url, '/api/conversations/1/read', { method: 'POST', token: B });
  const a = await req(srv.url, '/api/conversations/1/messages', { token: A });
  assert.equal(a.body.data[0].status, 'read');
});

test('edit: only the sender may edit; history is kept', async () => {
  assert.equal((await req(srv.url, `/api/messages/${msg.id}`, { method: 'PATCH', token: B, body: { body: 'hacked' } })).status, 403);
  const r = await req(srv.url, `/api/messages/${msg.id}`, { method: 'PATCH', token: A, body: { body: 'Project meeting moved to Friday 9am' } });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.edited, true);
  const h = await req(srv.url, `/api/messages/${msg.id}/history`, { token: B });
  assert.equal(h.body.data.edits[0].body, 'Project meeting is moved to Friday');
  assert.deepEqual(h.body.data.events.map((e) => e.type), ['created', 'edited']);
});

test('reactions: add, duplicate 409, remove', async () => {
  let r = await req(srv.url, `/api/messages/${msg.id}/reactions`, { method: 'POST', token: B, body: { emoji: '👍' } });
  assert.equal(r.status, 201);
  assert.equal(r.body.data.reactionCounts['👍'], 1);
  assert.equal((await req(srv.url, `/api/messages/${msg.id}/reactions`, { method: 'POST', token: B, body: { emoji: '👍' } })).status, 409);
  assert.equal((await req(srv.url, `/api/messages/${msg.id}/reactions`, { method: 'POST', token: B, body: { emoji: '💩' } })).status, 422);
  r = await req(srv.url, `/api/messages/${msg.id}/reactions/${encodeURIComponent('👍')}`, { method: 'DELETE', token: B });
  assert.deepEqual(r.body.data.reactionCounts, {});
});

test('search (text index + partial-word fallback) and context board', async () => {
  await req(srv.url, '/api/conversations/1/messages', { method: 'POST', token: B, body: { body: 'Who brings the projector?', contextCard: { category: 'question', priority: 'urgent' } } });
  assert.equal((await req(srv.url, '/api/search?q=meeting', { token: B })).body.data.length, 1);
  assert.equal((await req(srv.url, '/api/search?q=projec', { token: B })).body.data.length, 2, 'regex fallback for partial words');
  assert.equal((await req(srv.url, '/api/search?q=meeting', { token: C })).body.data.length, 0, 'only searches your conversations');
  const board = await req(srv.url, '/api/conversations/1/context-cards', { token: A });
  assert.equal(board.body.data[0].contextCard.priority, 'urgent', 'most urgent first');
  assert.deepEqual(board.body.meta.counts, { question: 1, announcement: 0, reminder: 1, important: 0 });
  assert.equal((await req(srv.url, '/api/conversations/1/context-cards?category=reminder', { token: A })).body.data.length, 1);
});

test('clientMsgId makes sending idempotent (safe retries from the offline queue)', async () => {
  const before = await count('messages');
  const body = { body: 'from queue', clientMsgId: '6b1d2c1e-aaaa-bbbb-cccc-000000000001' };
  const first = await req(srv.url, '/api/conversations/1/messages', { method: 'POST', token: A, body });
  const second = await req(srv.url, '/api/conversations/1/messages', { method: 'POST', token: A, body });
  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.meta.duplicate, true);
  assert.equal(second.body.data.id, first.body.data.id);
  assert.equal(await count('messages'), before + 1);
});

test('delete: soft delete wipes content and reactions in one transaction', async () => {
  await req(srv.url, `/api/messages/${msg.id}/reactions`, { method: 'POST', token: B, body: { emoji: '🎉' } });
  assert.equal((await req(srv.url, `/api/messages/${msg.id}`, { method: 'DELETE', token: B })).status, 403);
  const r = await req(srv.url, `/api/messages/${msg.id}`, { method: 'DELETE', token: A });
  assert.equal(r.body.data.deleted, true);
  assert.equal(r.body.data.body, '');
  assert.equal(await mongo.db.collection('reactions').countDocuments({ messageId: new (await import('mongodb')).ObjectId(msg.id) }), 0);
});

test('transaction demo: COMMIT adds 1 message/event/reaction; ABORT leaves no partial documents', async () => {
  const c = await req(srv.url, '/api/demo/transaction', { method: 'POST', token: A, body: { mode: 'commit', conversationId: 1 } });
  assert.equal(c.body.data.outcome, 'COMMIT');
  assert.equal(c.body.data.verified, true);
  const a = await req(srv.url, '/api/demo/transaction', { method: 'POST', token: A, body: { mode: 'abort', conversationId: 1 } });
  assert.equal(a.body.data.outcome, 'ABORT');
  assert.match(a.body.data.error, /E11000/);
  assert.deepEqual(a.body.data.before, a.body.data.after);
  const log = await mongo.db.collection('tx_log').find().sort({ at: -1 }).limit(1).toArray();
  assert.equal(log[0].outcome, 'ABORT');
});

test('database connection failure returns 503 DB_UNAVAILABLE', async () => {
  const client = new MongoClient('mongodb://127.0.0.1:1/?directConnection=true', { serverSelectionTimeoutMS: 500 });
  const bad = await serve(createApp({ client, db: client.db('x') }, { membership: async () => true }));
  try {
    const r = await req(bad.url, '/api/health');
    assert.equal(r.status, 503);
    assert.equal(r.body.error.code, 'DB_UNAVAILABLE');
  } finally { await bad.close(); await client.close(); }
});
