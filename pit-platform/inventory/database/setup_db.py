"""Create the Inventory SQLite database file, its tables and demo data.

Usage (from the pit-platform folder):
    .venv\\Scripts\\python inventory\\database\\setup_db.py            # schema + demo data
    .venv\\Scripts\\python inventory\\database\\setup_db.py --no-seed  # schema only

Creates inventory/database/inventory.db (and inventory_test.db). Safe to run
again: tables are created only if missing and demo data is added only when
the products table is empty.
"""
import random
import sqlite3
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "backend"))

from db import init_schema  # noqa: E402

CATEGORIES = [
    ("Beverages", "Bottled drinks, coffee and tea"),
    ("Snacks", "Chips, biscuits and confectionery"),
    ("Household", "Cleaning and home supplies"),
    ("Personal Care", "Toiletries and hygiene"),
    ("Office", "Paper, pens and desk supplies"),
]
# sku, name, category, unit, cost, price, reorder level, location, target stock
PRODUCTS = [
    ("BEV-001", "Arabica Coffee Beans 1kg", "Beverages", "bag", 620, 845, 8, "A1-01", 23),
    ("BEV-002", "Green Tea 50 bags", "Beverages", "box", 95, 145, 15, "A1-02", 41),
    ("BEV-003", "Mineral Water 500ml x24", "Beverages", "case", 180, 260, 20, "A1-05", 12),
    ("BEV-004", "Calamansi Juice 1L", "Beverages", "bottle", 48, 75, 24, "A1-06", 0),
    ("SNK-001", "Banana Chips 250g", "Snacks", "pack", 42, 68, 30, "B2-01", 96),
    ("SNK-002", "Butter Cookies Tin", "Snacks", "tin", 165, 249, 10, "B2-03", 4),
    ("SNK-003", "Roasted Peanuts 500g", "Snacks", "pack", 70, 110, 25, "B2-04", 58),
    ("HSH-001", "Dishwashing Liquid 1L", "Household", "bottle", 85, 129, 18, "C1-02", 31),
    ("HSH-002", "Laundry Powder 2kg", "Household", "bag", 210, 299, 12, "C1-04", 9),
    ("HSH-003", "Trash Bags Large x30", "Household", "roll", 60, 95, 20, "C1-07", 64),
    ("PCR-001", "Bath Soap 3-pack", "Personal Care", "pack", 72, 115, 20, "D1-01", 47),
    ("PCR-002", "Toothpaste 150g", "Personal Care", "tube", 58, 89, 24, "D1-03", 18),
    ("OFF-001", "A4 Bond Paper 500 sheets", "Office", "ream", 210, 285, 15, "E2-01", 36),
    ("OFF-002", "Ballpoint Pens Blue x12", "Office", "box", 65, 99, 10, "E2-02", 7),
    ("OFF-003", "Sticky Notes 3x3 x12", "Office", "pack", 88, 135, 10, "E2-04", 22),
]
STAFF = ["R. Mendoza", "A. Villanueva", "J. Bautista"]
IN_REASONS = ["Supplier delivery", "Purchase order received", "Customer return"]
OUT_REASONS = ["Customer sale", "Wholesale order", "Store transfer", "Online order"]


def iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def seed(path: Path) -> None:
    conn = sqlite3.connect(path, isolation_level=None)
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        if conn.execute("SELECT COUNT(*) FROM products").fetchone()[0]:
            print("  products already present: demo data not inserted")
            return
        rng = random.Random(2026)
        now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
        conn.execute("BEGIN")
        cat_ids = {}
        for name, desc in CATEGORIES:
            conn.execute("INSERT OR IGNORE INTO categories (name, description) VALUES (?,?)", (name, desc))
            cat_ids[name] = conn.execute("SELECT id FROM categories WHERE name=?", (name,)).fetchone()[0]
        movements = 0
        for sku, name, cat, unit, cost, price, reorder, loc, target in PRODUCTS:
            # Build a believable 3-week history that ends exactly at `target`.
            stock = target + rng.randint(30, 90)
            events = [("INITIAL", stock, "Opening stock", None, "system")]
            level = stock
            for _ in range(rng.randint(5, 9)):
                if level - target > 5 and rng.random() < 0.7:
                    q = rng.randint(1, max(1, min(level - target, 25)))
                    events.append(("STOCK_OUT", -q, rng.choice(OUT_REASONS), f"SO-{rng.randint(1000, 9999)}",
                                   rng.choice(STAFF)))
                    level -= q
                else:
                    q = rng.randint(5, 20)
                    events.append(("STOCK_IN", q, rng.choice(IN_REASONS), f"PO-{rng.randint(1000, 9999)}",
                                   rng.choice(STAFF)))
                    level += q
            if level != target:
                diff = target - level
                events.append(("STOCK_OUT" if diff < 0 else "STOCK_IN", diff,
                               "Customer sale" if diff < 0 else "Supplier delivery",
                               f"{'SO' if diff < 0 else 'PO'}-{rng.randint(1000, 9999)}", rng.choice(STAFF)))
            start = now - timedelta(days=21)
            step = timedelta(days=21) / (len(events) + 1)
            created = iso(start)
            pid = conn.execute("INSERT INTO products (sku, name, category_id, unit, unit_cost, unit_price, quantity, "
                               "reorder_level, location, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                               (sku, name, cat_ids[cat], unit, cost, price, target, reorder, loc, created,
                                created)).lastrowid
            prev = 0
            for i, (kind, change, reason, ref, who) in enumerate(events):
                at = start + step * i + timedelta(minutes=rng.randint(0, 600))
                conn.execute("INSERT INTO inventory_transactions (product_id, product_sku, product_name, type, "
                             "quantity, quantity_change, previous_stock, new_stock, reason, reference, performed_by, "
                             "created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                             (pid, sku, name, kind, abs(change), change, prev, prev + change, reason, ref, who,
                              iso(at)))
                prev += change
                movements += 1
            assert prev == target, (sku, prev, target)
        # One stock-count adjustment, recorded in both tables.
        pid, qty, sku, pname = conn.execute(
            "SELECT id, quantity, sku, name FROM products WHERE sku='SNK-003'").fetchone()
        tx_id = conn.execute("INSERT INTO inventory_transactions (product_id, product_sku, product_name, type, "
                             "quantity, quantity_change, previous_stock, new_stock, reason, performed_by, created_at) "
                             "VALUES (?,?,?,'ADJUSTMENT',2,-2,?,?,'Adjustment: damaged - torn packs',?,?)",
                             (pid, sku, pname, qty, qty - 2, STAFF[0], iso(now - timedelta(hours=5)))).lastrowid
        conn.execute("INSERT INTO stock_adjustments (transaction_id, product_id, counted_quantity, previous_stock, "
                     "difference, reason, notes, created_at) VALUES (?,?,?,?,-2,'damaged','torn packs',?)",
                     (tx_id, pid, qty - 2, qty, iso(now - timedelta(hours=5))))
        conn.execute("UPDATE products SET quantity=? WHERE id=?", (qty - 2, pid))
        conn.execute("COMMIT")
        print(f"  seeded {len(CATEGORIES)} categories, {len(PRODUCTS)} products, {movements + 1} stock movements")
    except Exception:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        raise
    finally:
        conn.close()


def main() -> None:
    for name in ("inventory.db", "inventory_test.db"):
        path = HERE / name
        existed = path.exists()
        init_schema(path)
        print(f"{'Updated' if existed else 'Created'} {path} (SQLite {sqlite3.sqlite_version})")
    if "--no-seed" not in sys.argv:
        seed(HERE / "inventory.db")


if __name__ == "__main__":
    main()
