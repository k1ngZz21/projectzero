// SQLite access layer for API 2, using Node's built-in node:sqlite driver (no native add-on).
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ROOT } from '../shared/env.js';

const SCHEMA = readFileSync(path.join(ROOT, 'api-sqlite', 'schema.sql'), 'utf8');

export function openDatabase(file) {
  const full = file === ':memory:' ? file : path.resolve(ROOT, file);
  if (full !== ':memory:') mkdirSync(path.dirname(full), { recursive: true });
  const db = new DatabaseSync(full);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  db.filePath = full;
  return db;
}

/**
 * Runs fn inside BEGIN IMMEDIATE ... COMMIT. Any thrown error triggers ROLLBACK.
 * `log` receives each step so the UI can show what happened.
 */
export function runTransaction(db, operation, userId, fn) {
  const steps = [];
  const log = (msg) => steps.push({ at: new Date().toISOString(), msg });
  log('BEGIN IMMEDIATE TRANSACTION');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn(log);
    db.exec('COMMIT');
    log('COMMIT - all statements made permanent');
    writeTxLog(db, operation, 'COMMIT', userId, steps.at(-2)?.msg);
    return { outcome: 'COMMIT', result, steps };
  } catch (err) {
    db.exec('ROLLBACK');
    log(`ERROR: ${err.message}`);
    log('ROLLBACK - every statement in this transaction was undone');
    writeTxLog(db, operation, 'ROLLBACK', userId, err.message);
    err.txSteps = steps;
    throw err;
  }
}

function writeTxLog(db, operation, outcome, userId, detail) {
  db.prepare('INSERT INTO tx_log(operation, outcome, user_id, detail) VALUES (?,?,?,?)')
    .run(operation, outcome, userId ?? null, detail ? String(detail).slice(0, 500) : null);
}
