// API 2 - SQLite: local drafts, offline message queue, sync status, cached data.
import express from 'express';
import { randomUUID } from 'node:crypto';
import { optional } from '../shared/env.js';
import { ApiError, send, cors, requireAuth, asyncRoute, finalHandlers, validate } from '../shared/http.js';
import { normalizeContextCard } from '../shared/context-card.js';
import { runTransaction } from './db.js';

const MAX_ATTEMPTS = 5;
const STARTED_AT = new Date().toISOString();

function mapSqliteError(err) {
  if (err.code === 'ERR_SQLITE_ERROR') {
    if (/CHECK constraint failed/i.test(err.message)) return new ApiError(422, 'CONSTRAINT_FAILED', err.message);
    if (/UNIQUE constraint failed/i.test(err.message)) return new ApiError(409, 'DUPLICATE', err.message);
    if (/database is locked|unable to open|disk I\/O/i.test(err.message)) return new ApiError(503, 'DB_UNAVAILABLE', 'SQLite database is unavailable');
  }
  if (/database is not open/i.test(err.message)) return new ApiError(503, 'DB_UNAVAILABLE', 'SQLite database is closed');
  return null;
}

const parseJson = (s) => (s ? JSON.parse(s) : null);
const draftOut = (d) => d && ({ id: d.id, conversationId: d.conversation_id, body: d.body, contextCard: parseJson(d.context_card), createdAt: d.created_at, updatedAt: d.updated_at });
const queueOut = (q) => q && ({
  id: q.id, clientMsgId: q.client_msg_id, conversationId: q.conversation_id, body: q.body, contextCard: parseJson(q.context_card),
  status: q.status, attempts: q.attempts, lastError: q.last_error, remoteMessageId: q.remote_message_id, createdAt: q.created_at, syncedAt: q.synced_at,
});

/** @param {import('node:sqlite').DatabaseSync} db  @param {{ fetchImpl?: typeof fetch, mongoApiUrl?: string }} opts */
export function createApp(db, opts = {}) {
  const app = express();
  const fetchImpl = opts.fetchImpl || fetch;
  const mongoApiUrl = opts.mongoApiUrl || optional('MONGO_API_URL', 'http://localhost:5103');
  app.disable('x-powered-by');
  app.use(cors);
  app.use(express.json({ limit: '256kb' }));

  const q = (sql) => db.prepare(sql);

  function syncState(userId) {
    const s = q('SELECT * FROM sync_state WHERE user_id = ?').get(userId);
    const actual = q("SELECT COUNT(*) AS n FROM offline_queue WHERE user_id = ? AND status <> 'synced'").get(userId).n;
    const byStatus = Object.fromEntries(q('SELECT status, COUNT(*) AS n FROM offline_queue WHERE user_id = ? GROUP BY status').all(userId).map((r) => [r.status, r.n]));
    return {
      pendingCount: s?.pending_count ?? 0, actualUnsynced: actual, consistent: (s?.pending_count ?? 0) === actual,
      lastSyncAt: s?.last_sync_at ?? null, lastResult: s?.last_result ?? 'never', lastMessage: s?.last_message ?? null, byStatus,
    };
  }

  /**
   * TRANSACTION: put a message in the offline queue AND bump sync_state.pending_count.
   * If the second statement fails, the queue insert is rolled back too.
   * `syncResult` lets the demo write an invalid state value that the CHECK constraint rejects.
   */
  function enqueue(userId, { conversationId, body, contextCard }, operation = 'queue_offline_message', syncResult = null) {
    return runTransaction(db, operation, userId, (log) => {
      const clientMsgId = randomUUID();
      const ins = q('INSERT INTO offline_queue (client_msg_id, user_id, conversation_id, body, context_card) VALUES (?,?,?,?,?)')
        .run(clientMsgId, userId, conversationId, body, contextCard ? JSON.stringify(contextCard) : null);
      log(`INSERT INTO offline_queue -> id ${ins.lastInsertRowid} (client_msg_id ${clientMsgId.slice(0, 8)}...)`);
      q(`INSERT INTO sync_state (user_id, pending_count) VALUES (?, 0) ON CONFLICT(user_id) DO NOTHING`).run(userId);
      q(`UPDATE sync_state SET pending_count = pending_count + 1${syncResult ? ', last_result = ?' : ''} WHERE user_id = ?`)
        .run(...(syncResult ? [syncResult, userId] : [userId]));
      log(`UPDATE sync_state SET pending_count = pending_count + 1${syncResult ? `, last_result = '${syncResult}'` : ''}`);
      return q('SELECT * FROM offline_queue WHERE id = ?').get(ins.lastInsertRowid);
    });
  }

  // ---------------- Health ----------------
  app.get('/api/health', (_req, res) => {
    const v = q('SELECT sqlite_version() AS v').get().v;
    const created = q("SELECT value FROM device_meta WHERE key = 'created_at'").get()?.value;
    send(res, 200, { service: 'LinkUp API 2 (SQLite)', database: 'SQLite', version: v, file: db.filePath, databaseCreatedAt: created, processStartedAt: STARTED_AT });
  });

  app.use('/api', requireAuth);

  // ---------------- Drafts ----------------
  app.get('/api/drafts', (req, res) => {
    send(res, 200, q('SELECT * FROM drafts WHERE user_id = ? ORDER BY updated_at DESC').all(req.user.id).map(draftOut));
  });

  app.get('/api/drafts/:conversationId', (req, res) => {
    const { conversationId } = validate(req.params, { conversationId: { type: 'int', required: true } });
    send(res, 200, draftOut(q('SELECT * FROM drafts WHERE user_id = ? AND conversation_id = ?').get(req.user.id, conversationId)) ?? null);
  });

  app.put('/api/drafts/:conversationId', (req, res) => {
    const { conversationId } = validate(req.params, { conversationId: { type: 'int', required: true } });
    const v = validate(req.body, { body: { type: 'string', required: true, max: 4000, trim: false } });
    if (!v.body.trim()) throw new ApiError(422, 'VALIDATION_FAILED', 'Draft text is empty', { body: 'is required' });
    const card = normalizeContextCard(req.body.contextCard);
    q(`INSERT INTO drafts (user_id, conversation_id, body, context_card) VALUES (?,?,?,?)
       ON CONFLICT(user_id, conversation_id) DO UPDATE SET body = excluded.body, context_card = excluded.context_card,
         updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`)
      .run(req.user.id, conversationId, v.body, card ? JSON.stringify(card) : null);
    send(res, 200, draftOut(q('SELECT * FROM drafts WHERE user_id = ? AND conversation_id = ?').get(req.user.id, conversationId)));
  });

  app.delete('/api/drafts/:conversationId', (req, res) => {
    const { conversationId } = validate(req.params, { conversationId: { type: 'int', required: true } });
    const r = q('DELETE FROM drafts WHERE user_id = ? AND conversation_id = ?').run(req.user.id, conversationId);
    send(res, 200, { deleted: r.changes });
  });

  // ---------------- Offline queue ----------------
  app.get('/api/queue', (req, res) => {
    const status = req.query.status ? validate(req.query, { status: { type: 'string', enum: ['pending', 'syncing', 'synced', 'failed'] } }).status : null;
    const rows = status
      ? q('SELECT * FROM offline_queue WHERE user_id = ? AND status = ? ORDER BY id DESC LIMIT 200').all(req.user.id, status)
      : q('SELECT * FROM offline_queue WHERE user_id = ? ORDER BY id DESC LIMIT 200').all(req.user.id);
    send(res, 200, rows.map(queueOut), { sync: syncState(req.user.id) });
  });

  app.post('/api/queue', (req, res) => {
    const v = validate(req.body, {
      conversationId: { type: 'int', required: true },
      body: { type: 'string', required: true, max: 4000 },
    });
    const contextCard = normalizeContextCard(req.body.contextCard);
    const tx = enqueue(req.user.id, { ...v, contextCard });
    // The draft (if any) has now become a queued message.
    q('DELETE FROM drafts WHERE user_id = ? AND conversation_id = ?').run(req.user.id, v.conversationId);
    send(res, 201, queueOut(tx.result), { transaction: { outcome: tx.outcome, steps: tx.steps }, sync: syncState(req.user.id) });
  });

  app.post('/api/queue/:id/retry', (req, res) => {
    const { id } = validate(req.params, { id: { type: 'int', required: true } });
    const r = q("UPDATE offline_queue SET status = 'pending', attempts = 0, last_error = NULL WHERE id = ? AND user_id = ? AND status = 'failed'").run(id, req.user.id);
    if (!r.changes) throw new ApiError(404, 'NOT_FOUND', 'No failed queue item with that id');
    send(res, 200, queueOut(q('SELECT * FROM offline_queue WHERE id = ?').get(id)));
  });

  app.delete('/api/queue/:id', (req, res) => {
    const { id } = validate(req.params, { id: { type: 'int', required: true } });
    const item = q('SELECT * FROM offline_queue WHERE id = ? AND user_id = ?').get(id, req.user.id);
    if (!item) throw new ApiError(404, 'NOT_FOUND', 'Queue item not found');
    if (item.status === 'syncing') throw new ApiError(409, 'BUSY', 'Item is being synchronized right now');
    const tx = runTransaction(db, 'discard_queue_item', req.user.id, (log) => {
      q('DELETE FROM offline_queue WHERE id = ?').run(id);
      log(`DELETE FROM offline_queue id ${id}`);
      if (item.status !== 'synced') {
        q('UPDATE sync_state SET pending_count = pending_count - 1 WHERE user_id = ?').run(req.user.id);
        log('UPDATE sync_state SET pending_count = pending_count - 1');
      }
    });
    send(res, 200, { deleted: true }, { transaction: { outcome: tx.outcome, steps: tx.steps }, sync: syncState(req.user.id) });
  });

  // ---------------- Synchronization (SQLite -> MongoDB API) ----------------
  app.get('/api/sync/status', (req, res) => send(res, 200, syncState(req.user.id)));

  /**
   * Sends every pending/failed (< MAX_ATTEMPTS) queue item to the MongoDB API.
   * Each item carries client_msg_id as an idempotency key, so a retry after a timeout
   * can never create a duplicate message. Each local status change is its own transaction.
   */
  app.post('/api/sync', asyncRoute(async (req, res) => {
    const userId = req.user.id;
    // Items left in 'syncing' by a crash are safe to resend (idempotent).
    q("UPDATE offline_queue SET status = 'pending' WHERE user_id = ? AND status = 'syncing'").run(userId);
    const items = q("SELECT * FROM offline_queue WHERE user_id = ? AND status IN ('pending','failed') AND attempts < ? ORDER BY id").all(userId, MAX_ATTEMPTS);
    const results = [];
    for (const item of items) {
      q("UPDATE offline_queue SET status = 'syncing' WHERE id = ?").run(item.id);
      let remote;
      let error;
      try {
        const r = await fetchImpl(`${mongoApiUrl}/api/conversations/${item.conversation_id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${req.token}` },
          body: JSON.stringify({ body: item.body, contextCard: parseJson(item.context_card), clientMsgId: item.client_msg_id }),
          signal: AbortSignal.timeout(6000),
        });
        const json = await r.json().catch(() => ({}));
        if (r.ok && json.ok) remote = json.data;
        else error = json.error?.message || `MongoDB API answered HTTP ${r.status}`;
      } catch (e) {
        error = `MongoDB API unreachable (${e.name === 'TimeoutError' ? 'timeout' : e.cause?.code || e.message})`;
      }
      if (remote) {
        runTransaction(db, 'mark_synced', userId, (log) => {
          q("UPDATE offline_queue SET status = 'synced', remote_message_id = ?, synced_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_error = NULL, attempts = attempts + 1 WHERE id = ?")
            .run(String(remote.id), item.id);
          log(`UPDATE offline_queue id ${item.id} -> synced`);
          q('UPDATE sync_state SET pending_count = pending_count - 1 WHERE user_id = ?').run(userId);
          log('UPDATE sync_state pending_count - 1');
        });
        results.push({ id: item.id, status: 'synced', remoteMessageId: String(remote.id) });
      } else {
        q("UPDATE offline_queue SET status = 'failed', attempts = attempts + 1, last_error = ? WHERE id = ?").run(error.slice(0, 300), item.id);
        results.push({ id: item.id, status: 'failed', error });
      }
    }
    const ok = results.filter((r) => r.status === 'synced').length;
    const lastResult = results.length === 0 || ok === results.length ? 'ok' : ok === 0 ? 'failed' : 'partial';
    const message = results.length === 0 ? 'Nothing to sync' : `${ok} of ${results.length} message(s) delivered`;
    q('INSERT INTO sync_state (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING').run(userId);
    q("UPDATE sync_state SET last_sync_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), last_result = ?, last_message = ? WHERE user_id = ?").run(lastResult, message, userId);
    send(res, 200, { attempted: results.length, synced: ok, results, message }, { sync: syncState(userId) });
  }));

  // ---------------- Cached conversations ----------------
  app.get('/api/cache/conversations', (req, res) => {
    const rows = q('SELECT payload, cached_at FROM cached_conversations WHERE user_id = ? ORDER BY conversation_id').all(req.user.id);
    send(res, 200, rows.map((r) => ({ ...JSON.parse(r.payload), cachedAt: r.cached_at })));
  });

  app.put('/api/cache/conversations', (req, res) => {
    const list = req.body?.conversations;
    if (!Array.isArray(list) || list.length > 500 || list.some((c) => !Number.isInteger(c?.id) || c.id < 1)) {
      throw new ApiError(422, 'VALIDATION_FAILED', 'conversations must be a list of conversation objects with an id');
    }
    const tx = runTransaction(db, 'refresh_conversation_cache', req.user.id, (log) => {
      const del = q('DELETE FROM cached_conversations WHERE user_id = ?').run(req.user.id);
      log(`DELETE ${del.changes} old cached conversation(s)`);
      const ins = q('INSERT INTO cached_conversations (user_id, conversation_id, payload) VALUES (?,?,?)');
      for (const c of list) ins.run(req.user.id, c.id, JSON.stringify(c));
      log(`INSERT ${list.length} cached conversation(s)`);
    });
    send(res, 200, { cached: list.length }, { transaction: { outcome: tx.outcome, steps: tx.steps } });
  });

  // ---------------- Locally saved messages ----------------
  app.get('/api/saved', (req, res) => {
    const rows = q('SELECT * FROM saved_messages WHERE user_id = ? ORDER BY saved_at DESC').all(req.user.id);
    send(res, 200, rows.map((r) => ({ messageId: r.message_id, conversationId: r.conversation_id, message: JSON.parse(r.payload), note: r.note, savedAt: r.saved_at })));
  });

  app.post('/api/saved', (req, res) => {
    const v = validate(req.body, {
      messageId: { type: 'string', required: true, max: 64 },
      conversationId: { type: 'int', required: true },
      note: { type: 'string', max: 200 },
      message: { type: 'any', required: true },
    });
    if (typeof v.message !== 'object') throw new ApiError(422, 'VALIDATION_FAILED', 'message must be an object');
    const payload = JSON.stringify(v.message);
    if (payload.length > 20000) throw new ApiError(413, 'TOO_LARGE', 'Message too large to save');
    q(`INSERT INTO saved_messages (user_id, message_id, conversation_id, payload, note) VALUES (?,?,?,?,?)
       ON CONFLICT(user_id, message_id) DO UPDATE SET payload = excluded.payload, note = excluded.note`)
      .run(req.user.id, v.messageId, v.conversationId, payload, v.note ?? null);
    send(res, 201, { saved: true, messageId: v.messageId });
  });

  app.delete('/api/saved/:messageId', (req, res) => {
    const r = q('DELETE FROM saved_messages WHERE user_id = ? AND message_id = ?').run(req.user.id, String(req.params.messageId));
    if (!r.changes) throw new ApiError(404, 'NOT_FOUND', 'Saved message not found');
    send(res, 200, { deleted: true });
  });

  // ---------------- Transaction demonstration ----------------
  const counts = (userId) => ({
    queueRows: q('SELECT COUNT(*) AS n FROM offline_queue WHERE user_id = ?').get(userId).n,
    pendingCount: q('SELECT pending_count AS n FROM sync_state WHERE user_id = ?').get(userId)?.n ?? 0,
  });

  app.get('/api/demo/stats', (req, res) => send(res, 200, counts(req.user.id)));
  app.get('/api/demo/log', (_req, res) => send(res, 200, q('SELECT id, operation, outcome, user_id AS userId, detail, created_at AS at FROM tx_log ORDER BY id DESC LIMIT 30').all()));

  /**
   * COMMIT: queue a message + increment pending_count.
   * ROLLBACK: same, but the sync_state update writes last_result = 'corrupted', which the
   * CHECK constraint rejects -> the queue INSERT that already ran is undone.
   */
  app.post('/api/demo/transaction', (req, res) => {
    const { mode, conversationId } = validate(req.body, {
      mode: { type: 'string', required: true, enum: ['commit', 'rollback'] },
      conversationId: { type: 'int', default: 1 },
    });
    const before = counts(req.user.id);
    let tx;
    try {
      tx = enqueue(req.user.id, { conversationId, body: `TX demo (${mode}) queued at ${new Date().toISOString()}`, contextCard: null },
        `demo_${mode}`, mode === 'rollback' ? 'corrupted' : null);
    } catch (err) {
      tx = { outcome: 'ROLLBACK', steps: err.txSteps || [], error: err.message };
    }
    const after = counts(req.user.id);
    send(res, 200, {
      database: 'SQLite', mode, outcome: tx.outcome, steps: tx.steps, error: tx.error ?? null, before, after,
      verified: tx.outcome === 'COMMIT'
        ? after.queueRows === before.queueRows + 1 && after.pendingCount === before.pendingCount + 1
        : after.queueRows === before.queueRows && after.pendingCount === before.pendingCount,
      explanation: tx.outcome === 'COMMIT'
        ? 'The queue row and the pending_count increment were committed together.'
        : "The queue row was inserted, then the sync_state update set last_result = 'corrupted', which violates its CHECK constraint. ROLLBACK removed the queue row as well, so both counts are unchanged.",
    });
  });

  finalHandlers(app, 'api-sqlite', mapSqliteError);
  return app;
}
