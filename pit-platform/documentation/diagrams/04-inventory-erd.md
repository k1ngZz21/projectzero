# 4. Inventory ERD (SQLite, `inventory.db`)

Source of truth: [inventory/database/schema.sql](../../inventory/database/schema.sql). `PRAGMA foreign_keys = ON` is set on every connection.

```mermaid
erDiagram
    categories ||--o{ products : "category_id (ON DELETE RESTRICT)"
    products ||--o{ inventory_transactions : "product_id (ON DELETE SET NULL)"
    products ||--o{ stock_adjustments : "product_id (ON DELETE SET NULL)"
    inventory_transactions ||--o| stock_adjustments : "transaction_id (UNIQUE)"

    categories {
        INTEGER id PK
        TEXT name UK "NOCASE, 1..60"
        TEXT description
        TEXT created_at "UTC ISO-8601"
    }
    products {
        INTEGER id PK
        TEXT sku UK "NOCASE, 2..32"
        TEXT name
        INTEGER category_id FK
        TEXT unit
        REAL unit_cost ">= 0"
        REAL unit_price ">= 0"
        INTEGER quantity ">= 0 (CHECK)"
        INTEGER reorder_level ">= 0"
        TEXT location
        TEXT created_at
        TEXT updated_at "trigger-maintained"
    }
    inventory_transactions {
        INTEGER id PK
        INTEGER product_id FK "NULL after product deletion"
        TEXT product_sku "snapshot"
        TEXT product_name "snapshot"
        TEXT type "INITIAL|STOCK_IN|STOCK_OUT|ADJUSTMENT"
        INTEGER quantity "> 0"
        INTEGER quantity_change "signed, = +/- quantity"
        INTEGER previous_stock ">= 0"
        INTEGER new_stock "= previous_stock + quantity_change"
        TEXT reason "NOT blank (CHECK)"
        TEXT reference
        TEXT performed_by
        TEXT created_at
    }
    stock_adjustments {
        INTEGER id PK
        INTEGER transaction_id FK,UK
        INTEGER product_id FK
        INTEGER counted_quantity ">= 0"
        INTEGER previous_stock
        INTEGER difference "= counted - previous (CHECK)"
        TEXT reason "stock_count|damaged|expired|lost|found|correction"
        TEXT notes
        TEXT created_at
    }
```

**Inventory Movement Tracker:** every stock change writes one `inventory_transactions` row in the same transaction as the `products.quantity` update. The row stores type, quantity, signed change, reason, reference, operator, time and the stock level before and after. CHECK constraints make the arithmetic self-verifying (`new_stock = previous_stock + quantity_change`, `abs(quantity_change) = quantity`). Triggers `trg_inv_tx_no_edit` and `trg_inv_tx_no_delete` make the ledger append-only. SKU and name snapshots keep history readable after a product is deleted.

Triggers: `trg_products_touch` (updated_at), `trg_inv_tx_no_edit`, `trg_inv_tx_no_delete`.
Indexes: `idx_products_category`, `idx_products_name`, `idx_inv_tx_product (product_id, id)`, `idx_inv_tx_type_time`, `idx_inv_tx_time`, `idx_adjust_product`.
