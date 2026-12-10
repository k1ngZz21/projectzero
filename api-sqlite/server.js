// Starts API 2 (SQLite) on SQLITE_API_PORT.
import { createApp } from './app.js';
import { openDatabase } from './db.js';
import { required, optional } from '../shared/env.js';

const port = Number(optional('SQLITE_API_PORT', 5102));
const db = openDatabase(required('SQLITE_PATH'));
createApp(db).listen(port, () => console.log(`[api-sqlite] LinkUp API 2 (SQLite) listening on http://localhost:${port} - file ${db.filePath}`));

const shutdown = () => { try { db.close(); } catch { /* already closed */ } process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
