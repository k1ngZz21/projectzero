-- LinkUp - API 2 - SQLite schema (local device storage)
-- Responsibility: drafts, offline outgoing queue, sync status, cached conversations,
-- locally saved messages. The file lives on the user's machine (data/linkup-local.db).
PRAGMA foreign_keys = ON;

-- One draft per user per conversation (autosaved from the composer).
CREATE TABLE IF NOT EXISTS drafts (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id          INTEGER NOT NULL,
  conversation_id  INTEGER NOT NULL,
  body             TEXT    NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  context_card     TEXT    NULL CHECK (context_card IS NULL OR json_valid(context_card)),
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (user_id, conversation_id)
);

-- Messages written while offline (or deliberately queued). Synced to the MongoDB API later.
CREATE TABLE IF NOT EXISTS offline_queue (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  client_msg_id      TEXT    NOT NULL UNIQUE,            -- idempotency key sent to MongoDB API
  user_id            INTEGER NOT NULL,
  conversation_id    INTEGER NOT NULL,
  body               TEXT    NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  context_card       TEXT    NULL CHECK (context_card IS NULL OR json_valid(context_card)),
  status             TEXT    NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','syncing','synced','failed')),
  attempts           INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error         TEXT    NULL,
  remote_message_id  TEXT    NULL,
  created_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  synced_at          TEXT    NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_user_status ON offline_queue(user_id, status);

-- Per-user synchronization summary. pending_count must always match the queue.
CREATE TABLE IF NOT EXISTS sync_state (
  user_id        INTEGER PRIMARY KEY,
  pending_count  INTEGER NOT NULL DEFAULT 0 CHECK (pending_count >= 0),
  last_sync_at   TEXT    NULL,
  last_result    TEXT    NOT NULL DEFAULT 'never'
                 CHECK (last_result IN ('never','ok','partial','failed')),
  last_message   TEXT    NULL
);

-- Snapshot of the conversation list from the MySQL API, used when it is unreachable.
CREATE TABLE IF NOT EXISTS cached_conversations (
  user_id          INTEGER NOT NULL,
  conversation_id  INTEGER NOT NULL,
  payload          TEXT    NOT NULL CHECK (json_valid(payload)),
  cached_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, conversation_id)
);

-- Messages the user chose to keep on this device ("Save locally").
CREATE TABLE IF NOT EXISTS saved_messages (
  user_id          INTEGER NOT NULL,
  message_id       TEXT    NOT NULL,
  conversation_id  INTEGER NOT NULL,
  payload          TEXT    NOT NULL CHECK (json_valid(payload)),
  note             TEXT    NULL CHECK (note IS NULL OR length(note) <= 200),
  saved_at         TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (user_id, message_id)
);

-- Outcome of every transaction (written after COMMIT/ROLLBACK).
CREATE TABLE IF NOT EXISTS tx_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  operation   TEXT NOT NULL,
  outcome     TEXT NOT NULL CHECK (outcome IN ('COMMIT','ROLLBACK')),
  user_id     INTEGER NULL,
  detail      TEXT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Device metadata, e.g. when this database file was first created.
CREATE TABLE IF NOT EXISTS device_meta (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
INSERT OR IGNORE INTO device_meta(key, value) VALUES ('created_at', strftime('%Y-%m-%dT%H:%M:%fZ','now'));
