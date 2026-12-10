// MongoDB access layer for API 3: connection, collection validators and indexes.
import { MongoClient } from 'mongodb';

export const CATEGORIES = ['question', 'announcement', 'reminder', 'important'];
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'];

const messageValidator = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['conversationId', 'senderId', 'senderName', 'body', 'status', 'deleted', 'createdAt'],
    properties: {
      conversationId: { bsonType: 'int', minimum: 1 },
      senderId: { bsonType: 'int', minimum: 1 },
      senderName: { bsonType: 'string', maxLength: 64 },
      body: { bsonType: 'string', maxLength: 4000 },
      clientMsgId: { bsonType: ['string', 'null'], maxLength: 64 },
      status: { enum: ['sent', 'delivered', 'read'] },
      deleted: { bsonType: 'bool' },
      contextCard: {
        bsonType: ['object', 'null'],
        required: ['category', 'priority'],
        properties: {
          category: { enum: CATEGORIES },
          priority: { enum: PRIORITIES },
          description: { bsonType: ['string', 'null'], maxLength: 140 },
          expiresAt: { bsonType: ['date', 'null'] },
        },
      },
      attachments: {
        bsonType: 'array',
        maxItems: 5,
        items: {
          bsonType: 'object',
          required: ['kind', 'name'],
          properties: {
            kind: { enum: ['file', 'link'] },
            name: { bsonType: 'string', maxLength: 200 },
            mimeType: { bsonType: ['string', 'null'] },
            sizeBytes: { bsonType: ['int', 'long', 'null'], minimum: 0 },
            url: { bsonType: ['string', 'null'], maxLength: 2000 },
          },
        },
      },
      reactionCounts: { bsonType: 'object' },
    },
  },
};

const reactionValidator = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['messageId', 'conversationId', 'userId', 'emoji', 'createdAt'],
    properties: {
      messageId: { bsonType: 'objectId' },
      conversationId: { bsonType: 'int' },
      userId: { bsonType: 'int' },
      emoji: { bsonType: 'string', minLength: 1, maxLength: 16 },
    },
  },
};

const eventValidator = {
  $jsonSchema: {
    bsonType: 'object',
    required: ['messageId', 'conversationId', 'type', 'actorId', 'at'],
    properties: { type: { enum: ['created', 'edited', 'deleted'] } },
  },
};

/** Creates collections (with validators) and indexes. Idempotent. */
export async function ensureSchema(db) {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const defs = {
    messages: messageValidator,
    reactions: reactionValidator,
    message_events: eventValidator,
    conversation_stats: null,
    tx_log: null,
  };
  for (const [name, validator] of Object.entries(defs)) {
    if (!existing.has(name)) {
      await db.createCollection(name, validator ? { validator, validationLevel: 'strict' } : {});
    } else if (validator) {
      await db.command({ collMod: name, validator, validationLevel: 'strict' });
    }
  }
  await db.collection('messages').createIndexes([
    { key: { conversationId: 1, createdAt: -1 }, name: 'conv_time' },
    { key: { clientMsgId: 1 }, name: 'client_msg_id_unique', unique: true, partialFilterExpression: { clientMsgId: { $type: 'string' } } },
    { key: { body: 'text', 'contextCard.description': 'text' }, name: 'message_text', weights: { body: 3, 'contextCard.description': 1 } },
    { key: { conversationId: 1, 'contextCard.category': 1, 'contextCard.expiresAt': 1 }, name: 'context_cards', partialFilterExpression: { 'contextCard.category': { $exists: true } } },
  ]);
  await db.collection('reactions').createIndexes([
    { key: { messageId: 1, userId: 1, emoji: 1 }, name: 'one_reaction_per_user_emoji', unique: true },
  ]);
  await db.collection('message_events').createIndexes([{ key: { messageId: 1, at: 1 }, name: 'message_time' }]);
  await db.collection('conversation_stats').createIndexes([{ key: { conversationId: 1 }, name: 'conversation_unique', unique: true }]);
  await db.collection('tx_log').createIndexes([{ key: { at: -1 }, name: 'at_desc' }]);
}

export async function connectMongo(uri, dbName) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 4000, retryWrites: true });
  await client.connect();
  return { client, db: client.db(dbName) };
}

/**
 * Runs fn(session, log) inside a MongoDB multi-document transaction.
 * Commits on success, aborts on any error. Requires a replica set.
 */
export async function runTransaction(client, db, operation, userId, fn) {
  const steps = [];
  const log = (msg) => steps.push({ at: new Date().toISOString(), msg });
  const session = client.startSession();
  try {
    log('startSession() + startTransaction() [readConcern: snapshot, writeConcern: majority]');
    session.startTransaction({ readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
    let result;
    try {
      result = await fn(session, log);
      await session.commitTransaction();
      log('commitTransaction() - all writes are now visible');
    } catch (err) {
      await session.abortTransaction().catch(() => {});
      log(`ERROR: ${err.message}`);
      log('abortTransaction() - every write in this transaction was discarded');
      await writeTxLog(db, operation, 'ABORT', userId, err.message);
      err.txSteps = steps;
      throw err;
    }
    await writeTxLog(db, operation, 'COMMIT', userId, steps.at(-2)?.msg);
    return { outcome: 'COMMIT', result, steps };
  } finally {
    await session.endSession();
  }
}

async function writeTxLog(db, operation, outcome, userId, detail) {
  await db.collection('tx_log').insertOne({
    operation, outcome, userId: userId ?? null, detail: detail ? String(detail).slice(0, 500) : null, at: new Date(),
  }).catch(() => {});
}
