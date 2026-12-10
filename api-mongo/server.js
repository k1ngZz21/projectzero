// Starts API 3 (MongoDB) on MONGO_API_PORT.
import { createApp } from './app.js';
import { connectMongo, ensureSchema } from './db.js';
import { required, optional } from '../shared/env.js';

const port = Number(optional('MONGO_API_PORT', 5103));
const mongo = await connectMongo(required('MONGO_URI'), required('MONGO_DB'));
await ensureSchema(mongo.db);
createApp(mongo).listen(port, () => console.log(`[api-mongo] LinkUp API 3 (MongoDB) listening on http://localhost:${port} - db ${mongo.db.databaseName}`));

const shutdown = async () => { await mongo.client.close().catch(() => {}); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
