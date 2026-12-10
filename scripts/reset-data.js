// Deletes all rows/documents from the LinkUp databases ONLY (MYSQL_DATABASE, MONGO_DB, SQLITE_PATH).
// Tables, collections, indexes and other databases are left untouched.
// Requires the --yes flag so it can never run by accident.
import mysql from 'mysql2/promise';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { MongoClient } from 'mongodb';
import { ROOT, required } from '../shared/env.js';

if (!process.argv.includes('--yes')) {
  console.log('This deletes ALL LinkUp data (users, conversations, messages, drafts, queue).');
  console.log('Run again with --yes to confirm:  node scripts/reset-data.js --yes');
  process.exit(1);
}
const conn = await mysql.createConnection({
  host: required('MYSQL_HOST'), port: Number(required('MYSQL_PORT')),
  user: required('MYSQL_USER'), password: required('MYSQL_PASSWORD'), database: required('MYSQL_DATABASE'),
});
for (const t of ['conversation_participants', 'conversations', 'auth_sessions', 'auth_credentials', 'users', 'transaction_log']) await conn.query(`DELETE FROM \`${t}\``);
await conn.end();
console.log(`MySQL ${required('MYSQL_DATABASE')}: cleared`);

const mongo = new MongoClient(required('MONGO_URI'));
await mongo.connect();
for (const c of ['messages', 'reactions', 'message_events', 'conversation_stats', 'tx_log']) await mongo.db(required('MONGO_DB')).collection(c).deleteMany({});
await mongo.close();
console.log(`MongoDB ${required('MONGO_DB')}: cleared`);

const db = new DatabaseSync(path.resolve(ROOT, required('SQLITE_PATH')));
for (const t of ['drafts', 'offline_queue', 'sync_state', 'cached_conversations', 'saved_messages', 'tx_log']) db.exec(`DELETE FROM ${t}`);
db.close();
console.log('SQLite: cleared');
