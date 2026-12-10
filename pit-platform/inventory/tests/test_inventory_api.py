"""Inventory API tests against a real SQLite file created fresh for the test run.

Run from pit-platform:  .venv\\Scripts\\python -m pytest inventory\\tests -q
"""
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1] / "backend"
sys.path.insert(0, str(BACKEND))
TEST_DB = Path(tempfile.mkdtemp(prefix="inventory-test-")) / "inventory_test.db"
os.environ["INVENTORY_SQLITE_PATH"] = str(TEST_DB)  # never the real inventory.db

from fastapi.testclient import TestClient  # noqa: E402

import db  # noqa: E402
from config import settings  # noqa: E402
from main import app  # noqa: E402

client = TestClient(app)


@pytest.fixture(scope="module", autouse=True)
def schema():
    assert settings.sqlite_path == TEST_DB
    db.init_schema(TEST_DB)
    yield


@pytest.fixture(scope="module")
def product():
    cat = client.post("/api/categories", json={"name": "Tools", "description": "Hand tools"}).json()
    r = client.post("/api/products", json={"sku": "tl-001", "name": "Claw Hammer", "category_id": cat["id"],
                                           "unit_cost": 150, "unit_price": 220, "initial_quantity": 20,
                                           "reorder_level": 5, "location": "R1"})
    assert r.status_code == 201, r.text
    return r.json()


def raw(sql: str, params=()):
    conn = sqlite3.connect(TEST_DB)
    try:
        return conn.execute(sql, params).fetchall()
    finally:
        conn.close()


def test_sqlite_connection():
    body = client.get("/api/health").json()
    assert body["status"] == "ok" and body["database"] == "sqlite"
    assert {"products", "categories", "inventory_transactions", "stock_adjustments"} <= set(body["tables"])


def test_product_creation_records_opening_stock(product):
    assert product["sku"] == "TL-001" and product["quantity"] == 20 and product["stock_status"] == "ok"
    moves = client.get(f"/api/products/{product['id']}/movements").json()
    assert len(moves) == 1 and moves[0]["type"] == "INITIAL" and moves[0]["new_stock"] == 20


@pytest.mark.parametrize("payload", [
    {"sku": "x", "name": "Too short SKU"},
    {"sku": "OK-1", "name": "   "},
    {"sku": "OK-2", "name": "Negative", "unit_price": -1},
    {"sku": "OK-3", "name": "Negative stock", "initial_quantity": -5},
    {"sku": "OK-4", "name": "Bad category", "category_id": 9999},
])
def test_product_invalid_input(payload):
    assert client.post("/api/products", json=payload).status_code == 422


def test_duplicate_sku(product):
    assert client.post("/api/products", json={"sku": "TL-001", "name": "Dup"}).status_code == 409


def test_edit_search_and_categorize(product):
    r = client.patch(f"/api/products/{product['id']}", json={"name": "Claw Hammer 16oz", "reorder_level": 8})
    assert r.json()["name"] == "Claw Hammer 16oz" and r.json()["quantity"] == 20
    assert [p["sku"] for p in client.get("/api/products", params={"q": "hammer"}).json()] == ["TL-001"]
    assert client.get("/api/products", params={"category_id": product["category_id"]}).json()[0]["category"] == "Tools"
    assert client.delete(f"/api/categories/{product['category_id']}").status_code == 409  # still has products


def test_stock_in(product):
    r = client.post("/api/stock/in", json={"product_id": product["id"], "quantity": 10, "reason": "Supplier delivery",
                                           "reference": "PO-1", "performed_by": "tester"})
    assert r.status_code == 201
    assert (r.json()["previous_stock"], r.json()["new_stock"]) == (20, 30)
    assert [s["action"] for s in r.json()["steps"]][-1] == "COMMIT"


def test_stock_out_commit(product):
    r = client.post("/api/stock/out", json={"product_id": product["id"], "quantity": 26, "reason": "Customer sale"})
    assert r.status_code == 201 and r.json()["new_stock"] == 4
    row = raw("SELECT type, quantity_change, previous_stock, new_stock, reason FROM inventory_transactions "
              "ORDER BY id DESC LIMIT 1")[0]
    assert row == ("STOCK_OUT", -26, 30, 4, "Customer sale")


def test_low_stock_alert(product):
    alerts = client.get("/api/alerts/low-stock").json()
    assert alerts[0]["sku"] == "TL-001" and alerts[0]["severity"] == "critical"  # 4 <= 8 // 2


def test_stock_out_insufficient_rolls_back(product):
    before = raw("SELECT COUNT(*) FROM inventory_transactions")[0][0]
    r = client.post("/api/stock/out", json={"product_id": product["id"], "quantity": 5, "reason": "Too many"})
    assert r.status_code == 409 and "Insufficient stock" in r.json()["detail"]
    assert r.json()["steps"][-1]["action"] == "ROLLBACK"
    assert raw("SELECT quantity FROM products WHERE id=?", (product["id"],))[0][0] == 4
    assert raw("SELECT COUNT(*) FROM inventory_transactions")[0][0] == before


def test_rollback_after_update_leaves_no_partial_write(product):
    r = client.post("/api/tx/rollback-demo", json={"product_id": product["id"], "quantity": 2, "mode": "constraint"}).json()
    actions = [s["action"] for s in r["steps"]]
    assert not r["committed"] and "CHECK constraint failed" in r["error"]
    assert actions.index("UPDATE products") < actions.index("ROLLBACK")
    assert r["before"] == r["after"] and r["after"]["product_quantity"] == 4


def test_commit_demo(product):
    r = client.post("/api/tx/commit-demo", json={"product_id": product["id"], "quantity": 1}).json()
    assert r["committed"] and r["after"]["product_quantity"] == 3
    assert r["after"]["inventory_transactions"] == r["before"]["inventory_transactions"] + 1
    log = client.get("/api/tx/log").json()
    assert log[0]["outcome"] == "COMMIT" and log[1]["outcome"] == "ROLLBACK"


def test_adjustment_writes_both_tables(product):
    r = client.post("/api/stock/adjust", json={"product_id": product["id"], "counted_quantity": 1, "reason": "damaged",
                                               "notes": "dropped"})
    assert r.status_code == 201 and r.json()["difference"] == -2
    assert raw("SELECT counted_quantity, previous_stock, difference, reason FROM stock_adjustments")[-1] == (1, 3, -2, "damaged")
    assert client.post("/api/stock/adjust", json={"product_id": product["id"], "counted_quantity": 1,
                                                   "reason": "damaged"}).status_code == 409
    assert client.post("/api/stock/adjust", json={"product_id": product["id"], "counted_quantity": 5,
                                                   "reason": "whatever"}).status_code == 422


def test_movement_tracker_is_consistent_and_append_only(product):
    rows = raw("SELECT previous_stock, quantity_change, new_stock FROM inventory_transactions WHERE product_id=? ORDER BY id",
               (product["id"],))
    level = 0
    for prev, change, new in rows:
        assert prev == level and new == prev + change
        level = new
    assert level == raw("SELECT quantity FROM products WHERE id=?", (product["id"],))[0][0]
    with pytest.raises(sqlite3.IntegrityError):
        raw("UPDATE inventory_transactions SET quantity_change = 999 WHERE id = 1")
    with pytest.raises(sqlite3.IntegrityError):
        raw("DELETE FROM inventory_transactions WHERE id = 1")
    page = client.get("/api/transactions", params={"type": "STOCK_OUT", "limit": 1}).json()
    assert page["total"] >= 2 and len(page["items"]) == 1


def test_delete_product_keeps_history(product):
    r = client.delete(f"/api/products/{product['id']}")
    assert r.status_code == 200 and r.json()["history_kept"]
    history = client.get("/api/transactions", params={"q": "TL-001"}).json()
    assert history["total"] >= 5 and all(i["product_id"] is None for i in history["items"])


def test_database_connection_failure(monkeypatch):
    monkeypatch.setattr(settings, "sqlite_path", TEST_DB.with_name("missing.db"))
    r = client.get("/api/health")
    assert r.status_code == 503 and r.json()["status"] == "down"
    r = client.get("/api/products")
    assert r.status_code == 503 and "Database unavailable" in r.json()["detail"]
