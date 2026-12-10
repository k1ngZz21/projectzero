// API 3 - MongoDB: messages, history, reactions, attachments metadata, search, context cards.
import express from 'express';
import { ObjectId } from 'mongodb';
import { optional } from '../shared/env.js';
import { ApiError, send, cors, requireAuth, asyncRoute, finalHandlers, validate } from '../shared/http.js';
import { normalizeContextCard } from '../shared/context-card.js';
import { runTransaction } from './db.js';

export const EMOJIS = ['👍', '❤️', '😂', '🎉', '😮', '🙏', '✅'];
const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const PRIORITY_RANK = { urgent: 0, high: 1, normal: 2, low: 3 };

function mapMongoError(err) {
  if (['MongoServerSelectionError', 'MongoNetworkError', 'MongoNotConnectedError', 'MongoTopologyClosedError'].includes(err.name)) {
    return new ApiError(503, 'DB_UNAVAILABLE', 'MongoDB database is unavailable');
  }
  if (err.code === 11000) return new ApiError(409, 'DUPLICATE', 'Duplicate record');
  if (err.code === 121) return new ApiError(422, 'SCHEMA_VALIDATION', 'Document failed MongoDB schema validation');
  return null;
}

const oid = (s) => {
  if (!ObjectId.isValid(s) || String(new ObjectId(s)) !== String(s)) throw new ApiError(400, 'BAD_ID', 'Invalid message id');
  return new ObjectId(s);
};

function normalizeAttachments(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > 5) throw new ApiError(422, 'VALIDATION_FAILED', 'attachments must be a list of at most 5 items');
  return list.map((a, i) => {
    const kind = a?.kind === 'link' ? 'link' : 'file';
    const name = String(a?.name || '').trim().slice(0, 200);
    if (!name) throw new ApiError(422, 'VALIDATION_FAILED', `attachments[${i}].name is required`);
    if (kind === 'link') {
      let url;
      try { url = new URL(String(a.url)); } catch { /* handled below */ }
      if (!url || !['http:', 'https:'].includes(url.protocol)) throw new ApiError(422, 'VALIDATION_FAILED', `attachments[${i}].url must be an http(s) link`);
      return { kind, name, url: url.href.slice(0, 2000), mimeType: null, sizeBytes: null };
    }
    const size = Number(a?.sizeBytes);
    if (!Number.isInteger(size) || size < 0 || size > 1e10) throw new ApiError(422, 'VALIDATION_FAILED', `attachments[${i}].sizeBytes must be a whole number`);
    return { kind, name, mimeType: String(a?.mimeType || 'application/octet-stream').slice(0, 100), sizeBytes: size, url: null };
  });
}

/**
 * @param {{ client: import('mongodb').MongoClient, db: import('mongodb').Db }} mongo
 * @param {{ membership?: Function, listConversationIds?: Function }} opts  injectable for tests
 */
export function createApp({ client, db }, opts = {}) {
  const app = express();
  const messages = db.collection('messages');
  const reactions = db.collection('reactions');
  const events = db.collection('message_events');
  const stats = db.collection('conversation_stats');
  const mysqlApi = optional('MYSQL_API_URL', 'http://localhost:5101');
  app.disable('x-powered-by');
  app.use(cors);
  app.use(express.json({ limit: '64kb' }));

  // ---- Authorization comes from the MySQL API (it owns conversations). We never read MySQL directly. ----
  const memberCache = new Map();
  async function callMysqlApi(path, token) {
    let r;
    try {
      r = await fetch(`${mysqlApi}${path}`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(4000) });
    } catch {
      throw new ApiError(503, 'MEMBERSHIP_UNAVAILABLE', 'Cannot verify conversation membership: MySQL API is unreachable');
    }
    const json = await r.json().catch(() => ({}));
    if (r.status === 401) throw new ApiError(401, 'INVALID_TOKEN', json.error?.message || 'Session ended');
    if (!r.ok) throw new ApiError(503, 'MEMBERSHIP_UNAVAILABLE', `MySQL API error: ${json.error?.message || r.status}`);
    return json.data;
  }
  const membership = opts.membership || (async (req, cid) => {
    const key = `${req.user.id}:${cid}`;
    const hit = memberCache.get(key);
    if (hit && hit.until > Date.now()) return hit.value;
    const data = await callMysqlApi(`/api/conversations/${cid}/membership`, req.token);
    if (data.isMember) memberCache.set(key, { value: true, until: Date.now() + 20_000 });
    return data.isMember;
  });
  const listConversationIds = opts.listConversationIds || (async (req) => {
    const list = await callMysqlApi('/api/conversations?archived=true', req.token);
    return list.map((c) => c.id);
  });
  async function requireMember(req, cid) {
    if (!(await membership(req, cid))) throw new ApiError(403, 'NOT_A_MEMBER', 'You are not a participant of this conversation');
  }

  async function withMyReactions(list, userId) {
    if (!list.length) return [];
    const mine = await reactions.find({ messageId: { $in: list.map((m) => m._id) }, userId }).project({ messageId: 1, emoji: 1 }).toArray();
    const byMsg = new Map();
    for (const r of mine) byMsg.set(String(r.messageId), [...(byMsg.get(String(r.messageId)) || []), r.emoji]);
    return list.map((m) => toOut(m, byMsg.get(String(m._id)) || []));
  }

  function toOut(m, myReactions = []) {
    return {
      id: String(m._id), conversationId: m.conversationId, senderId: m.senderId, senderName: m.senderName,
      body: m.deleted ? '' : m.body, deleted: m.deleted, deletedAt: m.deletedAt ?? null,
      contextCard: m.deleted ? null : m.contextCard ?? null,
      attachments: m.deleted ? [] : m.attachments ?? [],
      status: m.status, deliveredTo: m.deliveredTo ?? [], readBy: m.readBy ?? [],
      edited: !!m.edited, editedAt: m.editedAt ?? null, editCount: m.editHistory?.length ?? 0,
      reactionCounts: Object.fromEntries(Object.entries(m.reactionCounts || {}).filter(([, n]) => n > 0)),
      myReactions, clientMsgId: m.clientMsgId ?? null, createdAt: m.createdAt,
    };
  }

  /**
   * TRANSACTION: insert the message, its 'created' event, (optional) initial reactions,
   * and update conversation_stats. All-or-nothing.
   */
  async function insertMessage(user, cid, { body, contextCard, attachments, clientMsgId, initialReactions = [] }, operation = 'send_message') {
    return runTransaction(client, db, operation, user.id, async (session, log) => {
      const now = new Date();
      const doc = {
        conversationId: cid, senderId: user.id, senderName: user.displayName || user.username, body,
        clientMsgId: clientMsgId || null, contextCard: contextCard || null, attachments: attachments || [],
        status: 'sent', deliveredTo: [], readBy: [], edited: false, editHistory: [], deleted: false,
        reactionCounts: {}, createdAt: now, updatedAt: now,
      };
      const { insertedId } = await messages.insertOne(doc, { session });
      doc._id = insertedId;
      log(`messages.insertOne -> _id ${insertedId}`);
      await events.insertOne({ messageId: insertedId, conversationId: cid, type: 'created', actorId: user.id, at: now }, { session });
      log('message_events.insertOne {type: "created"}');
      for (const emoji of initialReactions) {
        await reactions.insertOne({ messageId: insertedId, conversationId: cid, userId: user.id, emoji, createdAt: now }, { session });
        await messages.updateOne({ _id: insertedId }, { $inc: { [`reactionCounts.${emoji}`]: 1 } }, { session });
        doc.reactionCounts[emoji] = (doc.reactionCounts[emoji] || 0) + 1;
        log(`reactions.insertOne {emoji: ${emoji}} (unique index: messageId+userId+emoji)`);
      }
      await stats.updateOne(
        { conversationId: cid },
        {
          $inc: { messageCount: 1 },
          $set: { lastMessageAt: now, lastMessagePreview: body.slice(0, 80), lastSenderName: doc.senderName, lastContextCategory: contextCard?.category ?? null },
          $setOnInsert: { conversationId: cid },
        },
        { upsert: true, session });
      log('conversation_stats.updateOne {$inc: messageCount} (upsert)');
      return doc;
    });
  }

  // ---------------- Health ----------------
  app.get('/api/health', asyncRoute(async (_req, res) => {
    const started = Date.now();
    const hello = await db.admin().command({ hello: 1 });
    const info = await db.admin().command({ buildInfo: 1 });
    send(res, 200, {
      service: 'LinkUp API 3 (MongoDB)', database: 'MongoDB', version: info.version, dbName: db.databaseName,
      replicaSet: hello.setName ?? null, transactionsSupported: !!hello.setName, latencyMs: Date.now() - started,
    });
  }));

  app.use('/api', requireAuth);

  // ---------------- Messages ----------------
  app.get('/api/conversations/:cid/messages', asyncRoute(async (req, res) => {
    const { cid } = validate(req.params, { cid: { type: 'int', required: true } });
    const v = validate(req.query, { limit: { type: 'int', max: 100, default: 40 }, before: { type: 'date' } });
    await requireMember(req, cid);
    const filter = { conversationId: cid, ...(v.before ? { createdAt: { $lt: v.before } } : {}) };
    const page = await messages.find(filter).sort({ createdAt: -1 }).limit(v.limit + 1).toArray();
    const hasMore = page.length > v.limit;
    const list = page.slice(0, v.limit).reverse();
    // Delivery receipts: anything from someone else that this user has now fetched is "delivered".
    const undelivered = list.filter((m) => m.senderId !== req.user.id && !(m.deliveredTo || []).includes(req.user.id)).map((m) => m._id);
    if (undelivered.length) {
      await messages.updateMany({ _id: { $in: undelivered } }, { $addToSet: { deliveredTo: req.user.id } });
      await messages.updateMany({ _id: { $in: undelivered }, status: 'sent' }, { $set: { status: 'delivered' } });
      for (const m of list) if (undelivered.some((id) => id.equals(m._id))) {
        m.deliveredTo = [...(m.deliveredTo || []), req.user.id];
        if (m.status === 'sent') m.status = 'delivered';
      }
    }
    send(res, 200, await withMyReactions(list, req.user.id), { hasMore, nextBefore: hasMore ? list[0]?.createdAt : null });
  }));

  app.post('/api/conversations/:cid/messages', asyncRoute(async (req, res) => {
    const { cid } = validate(req.params, { cid: { type: 'int', required: true } });
    const v = validate(req.body, {
      body: { type: 'string', required: true, max: 4000 },
      clientMsgId: { type: 'string', max: 64, pattern: /^[A-Za-z0-9-]+$/ },
    });
    const contextCard = normalizeContextCard(req.body.contextCard);
    const attachments = normalizeAttachments(req.body.attachments);
    await requireMember(req, cid);
    // Idempotency: a retried sync with the same clientMsgId returns the original message.
    if (v.clientMsgId) {
      const existing = await messages.findOne({ clientMsgId: v.clientMsgId });
      if (existing) {
        if (existing.senderId !== req.user.id) throw new ApiError(409, 'DUPLICATE', 'clientMsgId already used');
        return send(res, 200, toOut(existing), { duplicate: true });
      }
    }
    try {
      const tx = await insertMessage(req.user, cid, { body: v.body, contextCard, attachments, clientMsgId: v.clientMsgId });
      send(res, 201, toOut(tx.result), { transaction: { outcome: tx.outcome, steps: tx.steps } });
    } catch (err) {
      if (err.code === 11000 && v.clientMsgId) {
        const existing = await messages.findOne({ clientMsgId: v.clientMsgId });
        if (existing) return send(res, 200, toOut(existing), { duplicate: true });
      }
      throw err;
    }
  }));

  async function loadOwnMessage(req) {
    const _id = oid(req.params.id);
    const m = await messages.findOne({ _id });
    if (!m) throw new ApiError(404, 'NOT_FOUND', 'Message not found');
    await requireMember(req, m.conversationId);
    return m;
  }

  app.patch('/api/messages/:id', asyncRoute(async (req, res) => {
    const v = validate(req.body, { body: { type: 'string', required: true, max: 4000 } });
    const m = await loadOwnMessage(req);
    if (m.senderId !== req.user.id) throw new ApiError(403, 'FORBIDDEN', 'You can only edit your own messages');
    if (m.deleted) throw new ApiError(409, 'DELETED', 'Deleted messages cannot be edited');
    if (Date.now() - m.createdAt.getTime() > EDIT_WINDOW_MS) throw new ApiError(403, 'EDIT_WINDOW_CLOSED', 'Messages can only be edited within 24 hours');
    if (m.body === v.body) return send(res, 200, toOut(m));
    const tx = await runTransaction(client, db, 'edit_message', req.user.id, async (session, log) => {
      const now = new Date();
      await messages.updateOne({ _id: m._id },
        { $set: { body: v.body, edited: true, editedAt: now, updatedAt: now }, $push: { editHistory: { body: m.body, at: now } } }, { session });
      log('messages.updateOne {$set body, $push editHistory}');
      await events.insertOne({ messageId: m._id, conversationId: m.conversationId, type: 'edited', actorId: req.user.id, at: now }, { session });
      log('message_events.insertOne {type: "edited"}');
    });
    const updated = await messages.findOne({ _id: m._id });
    send(res, 200, (await withMyReactions([updated], req.user.id))[0], { transaction: { outcome: tx.outcome, steps: tx.steps } });
  }));

  app.get('/api/messages/:id/history', asyncRoute(async (req, res) => {
    const m = await loadOwnMessage(req);
    send(res, 200, { current: m.deleted ? '' : m.body, edits: m.deleted ? [] : m.editHistory || [], events: await events.find({ messageId: m._id }).sort({ at: 1 }).toArray() });
  }));

  app.delete('/api/messages/:id', asyncRoute(async (req, res) => {
    const m = await loadOwnMessage(req);
    if (m.senderId !== req.user.id) throw new ApiError(403, 'FORBIDDEN', 'You can only delete your own messages');
    if (m.deleted) return send(res, 200, toOut(m));
    const tx = await runTransaction(client, db, 'delete_message', req.user.id, async (session, log) => {
      const now = new Date();
      // Soft delete: the document stays (so history/receipts stay consistent) but its content is wiped.
      await messages.updateOne({ _id: m._id },
        { $set: { deleted: true, deletedAt: now, body: '', contextCard: null, attachments: [], editHistory: [], reactionCounts: {}, updatedAt: now } }, { session });
      log('messages.updateOne {deleted: true, content wiped}');
      const r = await reactions.deleteMany({ messageId: m._id }, { session });
      log(`reactions.deleteMany -> ${r.deletedCount} removed`);
      await events.insertOne({ messageId: m._id, conversationId: m.conversationId, type: 'deleted', actorId: req.user.id, at: now }, { session });
      log('message_events.insertOne {type: "deleted"}');
    });
    send(res, 200, toOut(await messages.findOne({ _id: m._id })), { transaction: { outcome: tx.outcome, steps: tx.steps } });
  }));

  // ---------------- Reactions ----------------
  app.post('/api/messages/:id/reactions', asyncRoute(async (req, res) => {
    const { emoji } = validate(req.body, { emoji: { type: 'string', required: true, enum: EMOJIS } });
    const m = await loadOwnMessage(req);
    if (m.deleted) throw new ApiError(409, 'DELETED', 'Cannot react to a deleted message');
    try {
      await runTransaction(client, db, 'add_reaction', req.user.id, async (session, log) => {
        await reactions.insertOne({ messageId: m._id, conversationId: m.conversationId, userId: req.user.id, emoji, createdAt: new Date() }, { session });
        log(`reactions.insertOne ${emoji}`);
        await messages.updateOne({ _id: m._id }, { $inc: { [`reactionCounts.${emoji}`]: 1 } }, { session });
        log(`messages.updateOne {$inc reactionCounts.${emoji}}`);
      });
    } catch (err) {
      if (err.code === 11000) throw new ApiError(409, 'DUPLICATE', 'You already reacted with that emoji');
      throw err;
    }
    send(res, 201, (await withMyReactions([await messages.findOne({ _id: m._id })], req.user.id))[0]);
  }));

  app.delete('/api/messages/:id/reactions/:emoji', asyncRoute(async (req, res) => {
    const { emoji } = validate(req.params, { emoji: { type: 'string', required: true, enum: EMOJIS } });
    const m = await loadOwnMessage(req);
    await runTransaction(client, db, 'remove_reaction', req.user.id, async (session, log) => {
      const r = await reactions.deleteOne({ messageId: m._id, userId: req.user.id, emoji }, { session });
      if (!r.deletedCount) throw new ApiError(404, 'NOT_FOUND', 'You have not reacted with that emoji');
      log(`reactions.deleteOne ${emoji}`);
      await messages.updateOne({ _id: m._id }, { $inc: { [`reactionCounts.${emoji}`]: -1 } }, { session });
      log(`messages.updateOne {$inc reactionCounts.${emoji}: -1}`);
    });
    send(res, 200, (await withMyReactions([await messages.findOne({ _id: m._id })], req.user.id))[0]);
  }));

  app.get('/api/messages/:id/reactions', asyncRoute(async (req, res) => {
    const m = await loadOwnMessage(req);
    send(res, 200, await reactions.find({ messageId: m._id }).project({ _id: 0, userId: 1, emoji: 1, createdAt: 1 }).toArray());
  }));

  // ---------------- Read receipts ----------------
  app.post('/api/conversations/:cid/read', asyncRoute(async (req, res) => {
    const { cid } = validate(req.params, { cid: { type: 'int', required: true } });
    await requireMember(req, cid);
    const filter = { conversationId: cid, senderId: { $ne: req.user.id }, readBy: { $ne: req.user.id } };
    const r = await messages.updateMany(filter, { $addToSet: { readBy: req.user.id, deliveredTo: req.user.id }, $set: { status: 'read' } });
    send(res, 200, { marked: r.modifiedCount });
  }));

  // ---------------- Context cards (original feature) ----------------
  app.get('/api/conversations/:cid/context-cards', asyncRoute(async (req, res) => {
    const { cid } = validate(req.params, { cid: { type: 'int', required: true } });
    const v = validate(req.query, { category: { type: 'string', enum: ['question', 'announcement', 'reminder', 'important'] } });
    const includeExpired = req.query.includeExpired === 'true';
    await requireMember(req, cid);
    const now = new Date();
    const filter = {
      conversationId: cid, deleted: false, contextCard: { $type: 'object' },
      ...(v.category ? { 'contextCard.category': v.category } : {}),
      ...(includeExpired ? {} : { $or: [{ 'contextCard.expiresAt': null }, { 'contextCard.expiresAt': { $gt: now } }] }),
    };
    const list = await messages.find(filter).sort({ createdAt: -1 }).limit(100).toArray();
    list.sort((a, b) => PRIORITY_RANK[a.contextCard.priority] - PRIORITY_RANK[b.contextCard.priority] || b.createdAt - a.createdAt);
    const out = await withMyReactions(list, req.user.id);
    const counts = { question: 0, announcement: 0, reminder: 0, important: 0 };
    for (const m of out) counts[m.contextCard.category] += 1;
    send(res, 200, out.map((m) => ({ ...m, expired: !!(m.contextCard.expiresAt && new Date(m.contextCard.expiresAt) < now) })), { counts });
  }));

  // ---------------- Search ----------------
  app.get('/api/search', asyncRoute(async (req, res) => {
    const v = validate(req.query, {
      q: { type: 'string', required: true, min: 2, max: 100 },
      conversationId: { type: 'int' },
      category: { type: 'string', enum: ['question', 'announcement', 'reminder', 'important'] },
    });
    let ids;
    if (v.conversationId) { await requireMember(req, v.conversationId); ids = [v.conversationId]; }
    else ids = await listConversationIds(req);
    if (!ids.length) return send(res, 200, [], { total: 0 });
    const base = { conversationId: { $in: ids }, deleted: false, ...(v.category ? { 'contextCard.category': v.category } : {}) };
    let list = await messages.find({ ...base, $text: { $search: v.q } }, { projection: { score: { $meta: 'textScore' } } })
      .sort({ score: { $meta: 'textScore' }, createdAt: -1 }).limit(50).toArray();
    if (!list.length) {
      // Fallback for partial words ("meet" -> "meeting"), which $text does not match.
      const rx = new RegExp(v.q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      list = await messages.find({ ...base, $or: [{ body: rx }, { 'contextCard.description': rx }] }).sort({ createdAt: -1 }).limit(50).toArray();
    }
    send(res, 200, await withMyReactions(list, req.user.id), { total: list.length });
  }));

  // ---------------- Conversation summaries (last message + unread) ----------------
  app.get('/api/summaries', asyncRoute(async (req, res) => {
    const mine = new Set(await listConversationIds(req));
    const ids = String(req.query.ids || '').split(',').map(Number).filter((n) => Number.isInteger(n) && mine.has(n));
    if (!ids.length) return send(res, 200, {});
    const [st, unread, cards] = await Promise.all([
      stats.find({ conversationId: { $in: ids } }).toArray(),
      messages.aggregate([
        { $match: { conversationId: { $in: ids }, senderId: { $ne: req.user.id }, readBy: { $ne: req.user.id }, deleted: false } },
        { $group: { _id: '$conversationId', n: { $sum: 1 } } },
      ]).toArray(),
      messages.aggregate([
        { $match: { conversationId: { $in: ids }, deleted: false, contextCard: { $type: 'object' }, $or: [{ 'contextCard.expiresAt': null }, { 'contextCard.expiresAt': { $gt: new Date() } }] } },
        { $group: { _id: '$conversationId', n: { $sum: 1 } } },
      ]).toArray(),
    ]);
    const out = {};
    for (const id of ids) out[id] = { messageCount: 0, unread: 0, activeCards: 0, lastMessageAt: null, lastMessagePreview: null, lastSenderName: null };
    for (const s of st) Object.assign(out[s.conversationId], { messageCount: s.messageCount, lastMessageAt: s.lastMessageAt, lastMessagePreview: s.lastMessagePreview, lastSenderName: s.lastSenderName });
    for (const u of unread) out[u._id].unread = u.n;
    for (const c of cards) out[c._id].activeCards = c.n;
    send(res, 200, out);
  }));

  // ---------------- Transaction demonstration ----------------
  const counts = async () => ({
    messages: await messages.countDocuments(),
    reactions: await reactions.countDocuments(),
    events: await events.countDocuments(),
  });
  app.get('/api/demo/stats', asyncRoute(async (_req, res) => send(res, 200, await counts())));
  app.get('/api/demo/log', asyncRoute(async (_req, res) => {
    const rows = await db.collection('tx_log').find().sort({ at: -1 }).limit(30).toArray();
    send(res, 200, rows.map(({ _id, ...r }) => ({ id: String(_id), ...r })));
  }));

  /**
   * COMMIT: message + 'created' event + one initial reaction + stats, committed together.
   * ABORT: same, but the initial reactions list contains the same emoji twice; the second
   * insert violates the unique index {messageId, userId, emoji} -> abortTransaction()
   * discards the message, event and first reaction that were already written.
   */
  app.post('/api/demo/transaction', asyncRoute(async (req, res) => {
    const v = validate(req.body, {
      mode: { type: 'string', required: true, enum: ['commit', 'abort'] },
      conversationId: { type: 'int', required: true },
    });
    await requireMember(req, v.conversationId);
    const before = await counts();
    const initialReactions = v.mode === 'abort' ? ['👍', '👍'] : ['👍'];
    let tx;
    try {
      tx = await insertMessage(req.user, v.conversationId, {
        body: `TX demo (${v.mode}) at ${new Date().toISOString().slice(11, 19)}`,
        contextCard: { category: 'announcement', priority: 'low', description: 'Transaction demonstration', expiresAt: new Date(Date.now() + 3600_000) },
        initialReactions,
      }, `demo_${v.mode}`);
    } catch (err) {
      tx = { outcome: 'ABORT', steps: err.txSteps || [], error: err.message };
    }
    const after = await counts();
    send(res, 200, {
      database: 'MongoDB', mode: v.mode, outcome: tx.outcome, steps: tx.steps, error: tx.error ?? null, before, after,
      verified: tx.outcome === 'COMMIT'
        ? after.messages === before.messages + 1 && after.reactions === before.reactions + 1 && after.events === before.events + 1
        : after.messages === before.messages && after.reactions === before.reactions && after.events === before.events,
      explanation: tx.outcome === 'COMMIT'
        ? 'The message, its "created" event, one reaction and the conversation statistics were committed in one MongoDB session.'
        : 'The message, its event and the first reaction were written inside the session, then the duplicate reaction violated unique index one_reaction_per_user_emoji (E11000). abortTransaction() discarded every write, so no counts changed.',
    });
  }));

  finalHandlers(app, 'api-mongo', mapMongoError);
  return app;
}
