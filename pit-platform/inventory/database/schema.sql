-- =====================================================================
-- Inventory database (SQLite 3)
-- File: inventory/database/inventory.db   API: inventory/backend (port 8003)
-- Safe to run repeatedly: every object is CREATE ... IF NOT EXISTS.
-- Timestamps are UTC ISO-8601 text, e.g. 2026-12-10T08:15:30.123Z
-- =====================================================================
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS categories (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL COLLATE NOCASE UNIQUE CHECK (length(trim(name)) BETWEEN 1 AND 60),
  description  TEXT    CHECK (description IS NULL OR length(description) <= 280),
  created_at   TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS products (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  sku            TEXT    NOT NULL COLLATE NOCASE UNIQUE CHECK (length(sku) BETWEEN 2 AND 32),
  name           TEXT    NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  category_id    INTEGER REFERENCES categories(id) ON DELETE RESTRICT,
  unit           TEXT    NOT NULL DEFAULT 'pcs',
  unit_cost      REAL    NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  unit_price     REAL    NOT NULL DEFAULT 0 CHECK (unit_price >= 0),
  quantity       INTEGER NOT NULL DEFAULT 0 CHECK (quantity >= 0),
  reorder_level  INTEGER NOT NULL DEFAULT 10 CHECK (reorder_level >= 0),
  location       TEXT,
  created_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at     TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_products_category ON products(category_id);
CREATE INDEX IF NOT EXISTS idx_products_name ON products(name COLLATE NOCASE);

-- Inventory Movement Tracker: one immutable row per stock change.
-- product_sku / product_name are snapshots so history survives product deletion.
CREATE TABLE IF NOT EXISTS inventory_transactions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id       INTEGER REFERENCES products(id) ON DELETE SET NULL,
  product_sku      TEXT    NOT NULL,
  product_name     TEXT    NOT NULL,
  type             TEXT    NOT NULL CHECK (type IN ('INITIAL', 'STOCK_IN', 'STOCK_OUT', 'ADJUSTMENT')),
  quantity         INTEGER NOT NULL CHECK (quantity > 0),
  quantity_change  INTEGER NOT NULL CHECK (quantity_change <> 0),
  previous_stock   INTEGER NOT NULL CHECK (previous_stock >= 0),
  new_stock        INTEGER NOT NULL CHECK (new_stock >= 0),
  reason           TEXT    NOT NULL CHECK (length(trim(reason)) > 0),
  reference        TEXT,
  performed_by     TEXT    NOT NULL DEFAULT 'system',
  created_at       TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (new_stock = previous_stock + quantity_change),
  CHECK (abs(quantity_change) = quantity)
);
CREATE INDEX IF NOT EXISTS idx_inv_tx_product ON inventory_transactions(product_id, id);
CREATE INDEX IF NOT EXISTS idx_inv_tx_type_time ON inventory_transactions(type, created_at);
CREATE INDEX IF NOT EXISTS idx_inv_tx_time ON inventory_transactions(created_at);

CREATE TABLE IF NOT EXISTS stock_adjustments (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id    INTEGER NOT NULL UNIQUE REFERENCES inventory_transactions(id),
  product_id        INTEGER REFERENCES products(id) ON DELETE SET NULL,
  counted_quantity  INTEGER NOT NULL CHECK (counted_quantity >= 0),
  previous_stock    INTEGER NOT NULL CHECK (previous_stock >= 0),
  difference        INTEGER NOT NULL CHECK (difference <> 0),
  reason            TEXT    NOT NULL CHECK (reason IN ('stock_count', 'damaged', 'expired', 'lost', 'found', 'correction')),
  notes             TEXT,
  created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (difference = counted_quantity - previous_stock)
);
CREATE INDEX IF NOT EXISTS idx_adjust_product ON stock_adjustments(product_id);

-- Keep updated_at current on every product change.
CREATE TRIGGER IF NOT EXISTS trg_products_touch AFTER UPDATE ON products
FOR EACH ROW WHEN NEW.updated_at = OLD.updated_at
BEGIN
  UPDATE products SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = NEW.id;
END;

-- The movement ledger is append-only: its figures can never be edited or deleted.
CREATE TRIGGER IF NOT EXISTS trg_inv_tx_no_edit
BEFORE UPDATE OF type, quantity, quantity_change, previous_stock, new_stock, reason, created_at ON inventory_transactions
BEGIN
  SELECT RAISE(ABORT, 'inventory_transactions is append-only');
END;

CREATE TRIGGER IF NOT EXISTS trg_inv_tx_no_delete BEFORE DELETE ON inventory_transactions
BEGIN
  SELECT RAISE(ABORT, 'inventory_transactions is append-only');
END;
