# 7. Inventory transaction flow: stock-out (SQLite)

Code: `stock_out()` and `_run()` in [inventory/backend/stock.py](../../inventory/backend/stock.py). Used by `POST /api/stock/out`, `POST /api/tx/commit-demo` and `POST /api/tx/rollback-demo`. Stock-in and adjustments use the same wrapper.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Inventory UI :3102
    participant API as Inventory API :8103
    participant DB as SQLite inventory.db

    UI->>API: POST /api/stock/out {product_id, quantity, reason}
    API->>DB: BEGIN IMMEDIATE (takes the write lock)
    API->>DB: SELECT id, sku, name, quantity FROM products WHERE id = ?
    alt product missing or quantity < requested
        API->>DB: ROLLBACK
        API-->>UI: 404 / 409 Insufficient stock + steps
    else enough stock
        API->>DB: UPDATE products SET quantity = quantity - n WHERE id = ?
        API->>DB: INSERT INTO inventory_transactions (type 'STOCK_OUT', quantity, -n, previous, new, reason ...)
        alt all constraints pass
            API->>DB: COMMIT
            API-->>UI: 201 {previous_stock, new_stock, transaction_id, steps}
        else CHECK / FK / NOT NULL violation
            API->>DB: ROLLBACK
            Note over DB: the UPDATE of products.quantity is undone
            API-->>UI: 409 constraint failed + steps
        end
    end
```

`BEGIN IMMEDIATE` is used instead of plain `BEGIN` so the write lock is taken before the stock is read. Two simultaneous stock-outs therefore run one after the other, and the stock check can never act on a stale value.

**ROLLBACK demonstrations** (`POST /api/tx/rollback-demo`):
* `mode: "constraint"`: the stock check passes and `products.quantity` is decreased, then the history row is inserted with a blank reason, violating `CHECK (length(trim(reason)) > 0)`. `ROLLBACK` restores the quantity: before/after show the same quantity and row counts.
* `mode: "insufficient"`: requests one unit more than is in stock; step 3 fails and the transaction rolls back before any write.
