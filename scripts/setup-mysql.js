// Creates the LinkUp MySQL database(s), the least-privilege app user, and the schema.
// Uses MYSQL_ADMIN_USER / MYSQL_ADMIN_PASSWORD only here; the API itself uses MYSQL_USER.
// Safe to re-run: every statement is IF NOT EXISTS. Existing databases are never dropped.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { ROOT, required, optional } from '../shared/env.js';

const dbName = required('MYSQL_DATABASE');
const databases = [dbName, `${dbName}_test`]; // second one is used by the automated tests
const appUser = required('MYSQL_USER');
const appPassword = required('MYSQL_PASSWORD');
if (!/^[A-Za-z0-9_]+$/.test(dbName) || !/^[A-Za-z0-9_]+$/.test(appUser)) {
  throw new Error('MYSQL_DATABASE and MYSQL_USER may only contain letters, digits and underscores');
}

const admin = await mysql.createConnection({
  host: required('MYSQL_HOST'),
  port: Number(required('MYSQL_PORT')),
  user: required('MYSQL_ADMIN_USER'),
  password: optional('MYSQL_ADMIN_PASSWORD', ''),
  multipleStatements: true,
});

const [[{ v }]] = await admin.query('SELECT VERSION() AS v');
console.log(`Connected to ${required('MYSQL_HOST')}:${required('MYSQL_PORT')} (server ${v})`);

for (const host of ['localhost', '127.0.0.1']) {
  await admin.query('CREATE USER IF NOT EXISTS ?@? IDENTIFIED BY ?', [appUser, host, appPassword]);
  await admin.query('ALTER USER ?@? IDENTIFIED BY ?', [appUser, host, appPassword]);
}

const schema = readFileSync(path.join(ROOT, 'api-mysql', 'schema.sql'), 'utf8');
for (const db of databases) {
  await admin.query(`CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  for (const host of ['localhost', '127.0.0.1']) {
    // Data access only: no DROP / ALTER / GRANT for the application account.
    await admin.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON \`${db}\`.* TO ?@?`, [appUser, host]);
  }
  await admin.query(`USE \`${db}\``);
  await admin.query(schema);
  const [tables] = await admin.query('SHOW TABLES');
  console.log(`Database ${db}: ${tables.map((t) => Object.values(t)[0]).join(', ')}`);
}
await admin.query('FLUSH PRIVILEGES');
await admin.end();

// Prove the app account works.
const app = await mysql.createConnection({
  host: required('MYSQL_HOST'), port: Number(required('MYSQL_PORT')),
  user: appUser, password: appPassword, database: dbName,
});
const [[{ n }]] = await app.query('SELECT COUNT(*) AS n FROM users');
await app.end();
console.log(`App user '${appUser}' connected OK. users table has ${n} row(s). MySQL setup complete.`);
