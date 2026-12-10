"""Stock movements as SQLite transactions (the Inventory Movement Tracker).

Stock-out:  BEGIN IMMEDIATE -> read product stock -> check enough stock ->
            UPDATE products.quantity -> INSERT inventory_transactions -> COMMIT
            (any failure: ROLLBACK)
Stock-in and adjustments follow the same pattern.
"""
import sqlite3
import time
from collections import deque
from datetime import datetime, timezone

ACTIVITY_LOG: deque = deque(maxlen=50)
ADJUST_REASONS = ("stock_count", "damaged", "expired", "lost", "found", "correction")


class StockError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status
        self.steps: list[dict] = []


class StepLog:
    def __init__(self):
        self.steps: list[dict] = []
        self._t0 = time.perf_counter()

    def __call__(self, action: str, detail: str, status: str = "ok") -> None:
        self.steps.append({"action": action, "detail": detail, "status": status,
                           "ms": round((time.perf_counter() - self._t0) * 1000, 2)})


def _record(scenario: str, outcome: str, log: StepLog, **extra) -> None:
    ACTIVITY_LOG.appendleft({"at": datetime.now(timezone.utc).isoformat(), "scenario": scenario,
                             "outcome": outcome, "steps": log.steps, **extra})


def _load(conn: sqlite3.Connection, product_id: int, log: StepLog) -> sqlite3.Row:
    product = conn.execute("SELECT id, sku, name, quantity, reorder_level FROM products WHERE id=?",
                           (product_id,)).fetchone()
    if not product:
        raise StockError("Product not found", 404)
    log("SELECT products", f"{product['sku']} '{product['name']}': {product['quantity']} in stock")
    return product


def _insert_movement(conn, product, tx_type: str, change: int, reason: str, reference: str | None,
                     performed_by: str, log: StepLog) -> int:
    previous = product["quantity"]
    cur = conn.execute(
        "INSERT INTO inventory_transactions (product_id, product_sku, product_name, type, quantity, "
        "quantity_change, previous_stock, new_stock, reason, reference, performed_by) "
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (product["id"], product["sku"], product["name"], tx_type, abs(change), change, previous,
         previous + change, reason, reference, performed_by))
    log("INSERT inventory_transactions", f"{tx_type} {change:+d}: {previous} -> {previous + change}, reason '{reason}'")
    return cur.lastrowid


def _run(conn: sqlite3.Connection, scenario: str, body, log: StepLog) -> dict:
    try:
        conn.execute("BEGIN IMMEDIATE")
        log("BEGIN IMMEDIATE", "Write lock taken: no other writer can change stock until COMMIT/ROLLBACK")
        result = body()
        conn.execute("COMMIT")
        log("COMMIT", "Stock level and movement history saved together")
        _record(scenario, "COMMIT", log, **{k: result.get(k) for k in ("sku", "transaction_id")})
        return result
    except (StockError, sqlite3.Error) as exc:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
        message = _describe(exc)
        log("ERROR", message, "failed")
        log("ROLLBACK", "Every change made in this transaction was undone", "rolled_back")
        _record(scenario, "ROLLBACK", log, error=message)
        err = exc if isinstance(exc, StockError) else StockError(message, 409 if isinstance(
            exc, sqlite3.IntegrityError) else 500)
        err.steps = log.steps
        raise err from (None if err is exc else exc)


def _describe(exc: Exception) -> str:
    if isinstance(exc, sqlite3.IntegrityError):
        return f"SQLite constraint failed: {exc}"
    if isinstance(exc, sqlite3.OperationalError):
        return f"SQLite error: {exc}"
    return str(exc)


def stock_out(conn, product_id: int, quantity: int, reason: str, reference: str | None = None,
              performed_by: str = "staff", scenario: str = "stock-out", inject_failure: bool = False) -> dict:
    log = StepLog()

    def body():
        product = _load(conn, product_id, log)
        if product["quantity"] < quantity:
            raise StockError(f"Insufficient stock: {product['quantity']} available, {quantity} requested", 409)
        log("CHECK stock", f"{product['quantity']} >= {quantity}: enough stock")
        conn.execute("UPDATE products SET quantity = quantity - ? WHERE id=?", (quantity, product_id))
        log("UPDATE products", f"quantity {product['quantity']} -> {product['quantity'] - quantity}")
        movement_reason = reason
        if inject_failure:
            # Controlled failure for the ROLLBACK demonstration: a blank reason
            # violates CHECK (length(trim(reason)) > 0) on inventory_transactions,
            # AFTER products.quantity was already decreased in this transaction.
            movement_reason = "   "
            log("INJECT failure", "history row with a blank reason violates its CHECK constraint", "warn")
        tx_id = _insert_movement(conn, product, "STOCK_OUT", -quantity, movement_reason, reference,
                                 performed_by, log)
        return {"transaction_id": tx_id, "sku": product["sku"], "previous_stock": product["quantity"],
                "new_stock": product["quantity"] - quantity}

    return {**_run(conn, scenario, body, log), "steps": log.steps}


def stock_in(conn, product_id: int, quantity: int, reason: str, reference: str | None = None,
             performed_by: str = "staff", scenario: str = "stock-in") -> dict:
    log = StepLog()

    def body():
        product = _load(conn, product_id, log)
        conn.execute("UPDATE products SET quantity = quantity + ? WHERE id=?", (quantity, product_id))
        log("UPDATE products", f"quantity {product['quantity']} -> {product['quantity'] + quantity}")
        tx_id = _insert_movement(conn, product, "STOCK_IN", quantity, reason, reference, performed_by, log)
        return {"transaction_id": tx_id, "sku": product["sku"], "previous_stock": product["quantity"],
                "new_stock": product["quantity"] + quantity}

    return {**_run(conn, scenario, body, log), "steps": log.steps}


def adjust(conn, product_id: int, counted: int, reason: str, notes: str | None,
           performed_by: str = "staff") -> dict:
    log = StepLog()
    if reason not in ADJUST_REASONS:
        raise StockError(f"reason must be one of {', '.join(ADJUST_REASONS)}", 422)

    def body():
        product = _load(conn, product_id, log)
        diff = counted - product["quantity"]
        if diff == 0:
            raise StockError("Counted quantity equals the current stock: nothing to adjust", 409)
        conn.execute("UPDATE products SET quantity = ? WHERE id=?", (counted, product_id))
        log("UPDATE products", f"quantity {product['quantity']} -> {counted}")
        label = reason.replace("_", " ")
        tx_id = _insert_movement(conn, product, "ADJUSTMENT", diff, f"Adjustment: {label}" + (f" - {notes}" if notes else ""),
                                 None, performed_by, log)
        conn.execute("INSERT INTO stock_adjustments (transaction_id, product_id, counted_quantity, previous_stock, "
                     "difference, reason, notes) VALUES (?,?,?,?,?,?,?)",
                     (tx_id, product_id, counted, product["quantity"], diff, reason, notes))
        log("INSERT stock_adjustments", f"difference {diff:+d} ({label})")
        return {"transaction_id": tx_id, "sku": product["sku"], "previous_stock": product["quantity"],
                "new_stock": counted, "difference": diff}

    return {**_run(conn, "adjustment", body, log), "steps": log.steps}
