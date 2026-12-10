// Starts API 1 (MySQL) on MYSQL_API_PORT.
import { createApp, createPool } from './app.js';
import { optional } from '../shared/env.js';

const port = Number(optional('MYSQL_API_PORT', 5101));
const pool = createPool();
createApp(pool).listen(port, () => console.log(`[api-mysql] LinkUp API 1 (MySQL) listening on http://localhost:${port}`));

const shutdown = async () => { await pool.end().catch(() => {}); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
