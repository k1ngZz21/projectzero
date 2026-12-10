// Creates (or upgrades) the local SQLite database file used by API 2.
import { openDatabase } from '../api-sqlite/db.js';
import { required } from '../shared/env.js';

const db = openDatabase(required('SQLITE_PATH'));
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
console.log(`SQLite file: ${db.filePath}`);
console.log(`Tables: ${tables.map((t) => t.name).join(', ')}`);
db.close();
console.log('SQLite setup complete.');
