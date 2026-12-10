"""Inventory API: FastAPI + SQLite. Port 8103.

Run:  uvicorn main:app --port 8103   (from inventory/backend)
"""
import sqlite3

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from typing import Annotated

from pydantic import AfterValidator, BaseModel, Field, field_validator

import stock
from config import settings
from db import DatabaseUnavailable, connect, get_db, row, rows

app = FastAPI(title="Inventory API (SQLite)", version="1.0.0",
              description="Products, categories and the stock movement ledger stored in SQLite.")
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins,
                   allow_methods=["*"], allow_headers=["*"])


# --------------------------------------------------------------------------- errors
@app.exception_handler(DatabaseUnavailable)
async def db_missing(_: Request, exc: DatabaseUnavailable):
    return JSONResponse(status_code=503, content={"detail": f"Database unavailable: {exc}"})


@app.exception_handler(sqlite3.OperationalError)
async def db_error(_: Request, exc: sqlite3.OperationalError):
    return JSONResponse(status_code=503, content={"detail": f"Database unavailable: {exc}"})


@app.exception_handler(stock.StockError)
async def stock_error(_: Request, exc: stock.StockError):
    return JSONResponse(status_code=exc.status, content={"detail": str(exc), "steps": exc.steps})


@app.exception_handler(RequestValidationError)
async def invalid_input(_: Request, exc: RequestValidationError):
    problems = []
    for err in exc.errors():
        field = ".".join(str(p) for p in err["loc"] if p != "body")
        problems.append(f"{field}: {err['msg']}" if field else err["msg"])
    return JSONResponse(status_code=422, content={"detail": "; ".join(problems)})


# --------------------------------------------------------------------------- models
def _not_blank(v: str) -> str:
    v = v.strip()
    if not v:
        raise ValueError("cannot be blank")
    return v


Text = Annotated[str, AfterValidator(_not_blank)]


class CategoryIn(BaseModel):
    name: Text = Field(min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=280)


class CategoryPatch(BaseModel):
    name: Text | None = Field(default=None, min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=280)


class ProductIn(BaseModel):
    sku: str = Field(min_length=2, max_length=32, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    name: Text = Field(min_length=1, max_length=120)
    category_id: int | None = Field(default=None, gt=0)
    unit: str = Field(default="pcs", min_length=1, max_length=12)
    unit_cost: float = Field(default=0, ge=0, le=10_000_000)
    unit_price: float = Field(default=0, ge=0, le=10_000_000)
    initial_quantity: int = Field(default=0, ge=0, le=1_000_000)
    reorder_level: int = Field(default=10, ge=0, le=1_000_000)
    location: str | None = Field(default=None, max_length=60)


class ProductPatch(BaseModel):
    sku: str | None = Field(default=None, min_length=2, max_length=32, pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
    name: Text | None = Field(default=None, min_length=1, max_length=120)
    category_id: int | None = Field(default=None, gt=0)
    unit: str | None = Field(default=None, min_length=1, max_length=12)
    unit_cost: float | None = Field(default=None, ge=0, le=10_000_000)
    unit_price: float | None = Field(default=None, ge=0, le=10_000_000)
    reorder_level: int | None = Field(default=None, ge=0, le=1_000_000)
    location: str | None = Field(default=None, max_length=60)


class MovementIn(BaseModel):
    product_id: int = Field(gt=0)
    quantity: int = Field(gt=0, le=1_000_000)
    reason: Text = Field(min_length=1, max_length=200)
    reference: str | None = Field(default=None, max_length=60)
    performed_by: Text = Field(default="staff", min_length=1, max_length=60)


class AdjustmentIn(BaseModel):
    product_id: int = Field(gt=0)
    counted_quantity: int = Field(ge=0, le=1_000_000)
    reason: str
    notes: str | None = Field(default=None, max_length=200)
    performed_by: Text = Field(default="staff", min_length=1, max_length=60)

    @field_validator("reason")
    @classmethod
    def check_reason(cls, v: str) -> str:
        if v not in stock.ADJUST_REASONS:
            raise ValueError(f"must be one of {', '.join(stock.ADJUST_REASONS)}")
        return v


class TxDemoIn(BaseModel):
    product_id: int | None = Field(default=None, gt=0)
    quantity: int = Field(default=1, gt=0, le=1_000_000)
    mode: str = Field(default="constraint", pattern="^(constraint|insufficient)$")


# --------------------------------------------------------------------------- system
@app.get("/api/health", tags=["system"])
def health():
    try:
        conn = connect()
        try:
            version = conn.execute("SELECT sqlite_version()").fetchone()[0]
            tables = [r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")]
        finally:
            conn.close()
    except (DatabaseUnavailable, sqlite3.Error) as exc:
        return JSONResponse(status_code=503, content={"status": "down", "database": "sqlite", "detail": str(exc)})
    return {"status": "ok", "service": "inventory-api", "database": "sqlite", "server_version": version,
            "file": str(settings.sqlite_path.name), "tables": tables}


# --------------------------------------------------------------------------- dashboard & alerts
PRODUCT_COLS = ("p.id, p.sku, p.name, p.category_id, c.name AS category, p.unit, p.unit_cost, p.unit_price, "
                "p.quantity, p.reorder_level, p.location, p.created_at, p.updated_at, "
                "CASE WHEN p.quantity = 0 THEN 'out' WHEN p.quantity <= p.reorder_level THEN 'low' "
                "ELSE 'ok' END AS stock_status")


@app.get("/api/dashboard", tags=["dashboard"])
def dashboard(conn=Depends(get_db)):
    totals = row(conn, "SELECT COUNT(*) AS products, COALESCE(SUM(quantity),0) AS units, "
                       "ROUND(COALESCE(SUM(quantity*unit_cost),0),2) AS stock_value_cost, "
                       "ROUND(COALESCE(SUM(quantity*unit_price),0),2) AS stock_value_retail, "
                       "SUM(quantity = 0) AS out_of_stock, "
                       "SUM(quantity > 0 AND quantity <= reorder_level) AS low_stock FROM products")
    totals["categories"] = row(conn, "SELECT COUNT(*) AS n FROM categories")["n"]
    today = row(conn, "SELECT COALESCE(SUM(CASE WHEN quantity_change>0 THEN quantity_change END),0) AS units_in, "
                      "COALESCE(SUM(CASE WHEN quantity_change<0 THEN -quantity_change END),0) AS units_out, "
                      "COUNT(*) AS movements FROM inventory_transactions "
                      "WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z','now')")
    by_category = rows(conn, "SELECT COALESCE(c.name,'Uncategorised') AS category, COUNT(p.id) AS products, "
                             "COALESCE(SUM(p.quantity),0) AS units, "
                             "ROUND(COALESCE(SUM(p.quantity*p.unit_cost),0),2) AS value "
                             "FROM products p LEFT JOIN categories c ON c.id=p.category_id "
                             "GROUP BY c.id ORDER BY value DESC")
    top_out = rows(conn, "SELECT product_sku AS sku, product_name AS name, SUM(quantity) AS units_out "
                         "FROM inventory_transactions WHERE type='STOCK_OUT' "
                         "AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days') "
                         "GROUP BY product_sku ORDER BY units_out DESC LIMIT 5")
    daily = rows(conn, "SELECT substr(created_at,1,10) AS day, "
                       "COALESCE(SUM(CASE WHEN quantity_change>0 THEN quantity_change END),0) AS units_in, "
                       "COALESCE(SUM(CASE WHEN quantity_change<0 THEN -quantity_change END),0) AS units_out "
                       "FROM inventory_transactions WHERE type<>'INITIAL' "
                       "AND created_at >= strftime('%Y-%m-%dT00:00:00Z','now','-13 days') GROUP BY day ORDER BY day")
    recent = rows(conn, "SELECT * FROM inventory_transactions ORDER BY id DESC LIMIT 8")
    return {"totals": totals, "today": today, "by_category": by_category, "top_stock_out": top_out,
            "daily_movements": daily, "recent_movements": recent, "alerts": low_stock(conn)}


@app.get("/api/alerts/low-stock", tags=["dashboard"])
def low_stock(conn=Depends(get_db)):
    items = rows(conn, f"SELECT {PRODUCT_COLS} FROM products p LEFT JOIN categories c ON c.id=p.category_id "
                       "WHERE p.quantity <= p.reorder_level ORDER BY (p.quantity > 0), "
                       "CAST(p.quantity AS REAL) / MAX(p.reorder_level,1), p.name")
    for it in items:
        it["severity"] = ("out" if it["quantity"] == 0 else
                          "critical" if it["quantity"] <= it["reorder_level"] // 2 else "low")
        it["suggested_order"] = max(it["reorder_level"] * 2 - it["quantity"], 1)
    return items


# --------------------------------------------------------------------------- categories
@app.get("/api/categories", tags=["categories"])
def list_categories(conn=Depends(get_db)):
    return rows(conn, "SELECT c.*, COUNT(p.id) AS product_count, COALESCE(SUM(p.quantity),0) AS units "
                      "FROM categories c LEFT JOIN products p ON p.category_id=c.id GROUP BY c.id ORDER BY c.name")


@app.post("/api/categories", status_code=201, tags=["categories"])
def create_category(body: CategoryIn, conn=Depends(get_db)):
    try:
        cur = conn.execute("INSERT INTO categories (name, description) VALUES (?,?)", (body.name, body.description))
    except sqlite3.IntegrityError:
        raise HTTPException(409, f"Category '{body.name}' already exists")
    return row(conn, "SELECT * FROM categories WHERE id=?", (cur.lastrowid,))


@app.patch("/api/categories/{category_id}", tags=["categories"])
def update_category(category_id: int, body: CategoryPatch, conn=Depends(get_db)):
    if not row(conn, "SELECT id FROM categories WHERE id=?", (category_id,)):
        raise HTTPException(404, "Category not found")
    changes = body.model_dump(exclude_unset=True)
    if changes.get("name") is None:
        changes.pop("name", None)
    if changes:
        try:
            conn.execute(f"UPDATE categories SET {', '.join(f'{k}=?' for k in changes)} WHERE id=?",
                         (*changes.values(), category_id))
        except sqlite3.IntegrityError:
            raise HTTPException(409, "Another category already has that name")
    return row(conn, "SELECT * FROM categories WHERE id=?", (category_id,))


@app.delete("/api/categories/{category_id}", tags=["categories"])
def delete_category(category_id: int, conn=Depends(get_db)):
    if not row(conn, "SELECT id FROM categories WHERE id=?", (category_id,)):
        raise HTTPException(404, "Category not found")
    try:
        conn.execute("DELETE FROM categories WHERE id=?", (category_id,))
    except sqlite3.IntegrityError:
        raise HTTPException(409, "Category still has products. Move or delete them first")
    return {"ok": True}


# --------------------------------------------------------------------------- products
def _get_product(conn, product_id: int) -> dict:
    p = row(conn, f"SELECT {PRODUCT_COLS} FROM products p LEFT JOIN categories c ON c.id=p.category_id "
                  "WHERE p.id=?", (product_id,))
    if not p:
        raise HTTPException(404, "Product not found")
    return p


def _check_category(conn, category_id: int | None) -> None:
    if category_id is not None and not row(conn, "SELECT id FROM categories WHERE id=?", (category_id,)):
        raise HTTPException(422, "category_id: category does not exist")


@app.get("/api/products", tags=["products"])
def list_products(q: str | None = Query(default=None, max_length=80), category_id: int | None = None,
                  status: str | None = Query(default=None, pattern="^(ok|low|out)$"),
                  sort: str = Query(default="name", pattern="^(name|sku|quantity|value|updated)$"),
                  conn=Depends(get_db)):
    sql = f"SELECT {PRODUCT_COLS} FROM products p LEFT JOIN categories c ON c.id=p.category_id WHERE 1=1"
    params: list = []
    if q:
        sql += " AND (p.name LIKE ? ESCAPE '\\' OR p.sku LIKE ? ESCAPE '\\' OR p.location LIKE ? ESCAPE '\\')"
        like = "%" + q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
        params += [like, like, like]
    if category_id:
        sql += " AND p.category_id=?"
        params.append(category_id)
    if status == "out":
        sql += " AND p.quantity = 0"
    elif status == "low":
        sql += " AND p.quantity > 0 AND p.quantity <= p.reorder_level"
    elif status == "ok":
        sql += " AND p.quantity > p.reorder_level"
    sql += {"name": " ORDER BY p.name COLLATE NOCASE", "sku": " ORDER BY p.sku",
            "quantity": " ORDER BY p.quantity, p.name", "value": " ORDER BY p.quantity*p.unit_cost DESC",
            "updated": " ORDER BY p.updated_at DESC"}[sort]
    return rows(conn, sql, params)


@app.post("/api/products", status_code=201, tags=["products"])
def create_product(body: ProductIn, conn=Depends(get_db)):
    _check_category(conn, body.category_id)
    try:
        conn.execute("BEGIN IMMEDIATE")
        cur = conn.execute("INSERT INTO products (sku, name, category_id, unit, unit_cost, unit_price, quantity, "
                           "reorder_level, location) VALUES (?,?,?,?,?,?,?,?,?)",
                           (body.sku.upper(), body.name, body.category_id, body.unit, body.unit_cost,
                            body.unit_price, body.initial_quantity, body.reorder_level, body.location))
        product_id = cur.lastrowid
        if body.initial_quantity > 0:
            conn.execute("INSERT INTO inventory_transactions (product_id, product_sku, product_name, type, quantity, "
                         "quantity_change, previous_stock, new_stock, reason, performed_by) "
                         "VALUES (?,?,?,'INITIAL',?,?,0,?,'Opening stock','system')",
                         (product_id, body.sku.upper(), body.name, body.initial_quantity, body.initial_quantity,
                          body.initial_quantity))
        conn.execute("COMMIT")
    except sqlite3.IntegrityError:
        conn.execute("ROLLBACK")
        raise HTTPException(409, f"SKU '{body.sku.upper()}' already exists")
    return _get_product(conn, product_id)


@app.get("/api/products/{product_id}", tags=["products"])
def get_product(product_id: int, conn=Depends(get_db)):
    p = _get_product(conn, product_id)
    p["movement_summary"] = row(conn, "SELECT COUNT(*) AS movements, "
                                      "COALESCE(SUM(CASE WHEN quantity_change>0 THEN quantity_change END),0) AS total_in, "
                                      "COALESCE(SUM(CASE WHEN quantity_change<0 THEN -quantity_change END),0) AS total_out "
                                      "FROM inventory_transactions WHERE product_id=?", (product_id,))
    return p


@app.patch("/api/products/{product_id}", tags=["products"])
def update_product(product_id: int, body: ProductPatch, conn=Depends(get_db)):
    _get_product(conn, product_id)
    changes = body.model_dump(exclude_unset=True)
    for key in ("sku", "name", "unit", "unit_cost", "unit_price", "reorder_level"):
        if key in changes and changes[key] is None:
            raise HTTPException(422, f"{key}: cannot be empty")
    if "category_id" in changes:
        _check_category(conn, changes["category_id"])
    if "sku" in changes:
        changes["sku"] = changes["sku"].upper()
    if changes:
        try:
            conn.execute(f"UPDATE products SET {', '.join(f'{k}=?' for k in changes)} WHERE id=?",
                         (*changes.values(), product_id))
        except sqlite3.IntegrityError:
            raise HTTPException(409, "Another product already uses that SKU")
    return _get_product(conn, product_id)


@app.delete("/api/products/{product_id}", tags=["products"])
def delete_product(product_id: int, conn=Depends(get_db)):
    p = _get_product(conn, product_id)
    # inventory_transactions.product_id becomes NULL (ON DELETE SET NULL); the
    # SKU and name snapshots keep the movement history readable.
    conn.execute("DELETE FROM products WHERE id=?", (product_id,))
    return {"ok": True, "deleted": p["sku"], "history_kept": True}


@app.get("/api/products/{product_id}/movements", tags=["movements"])
def product_movements(product_id: int, conn=Depends(get_db)):
    _get_product(conn, product_id)
    return rows(conn, "SELECT t.*, a.reason AS adjustment_reason, a.counted_quantity FROM inventory_transactions t "
                      "LEFT JOIN stock_adjustments a ON a.transaction_id=t.id WHERE t.product_id=? ORDER BY t.id DESC",
                (product_id,))


# --------------------------------------------------------------------------- stock movements
@app.post("/api/stock/in", status_code=201, tags=["movements"])
def post_stock_in(body: MovementIn, conn=Depends(get_db)):
    result = stock.stock_in(conn, body.product_id, body.quantity, body.reason, body.reference, body.performed_by)
    return {**result, "product": _get_product(conn, body.product_id)}


@app.post("/api/stock/out", status_code=201, tags=["movements"])
def post_stock_out(body: MovementIn, conn=Depends(get_db)):
    result = stock.stock_out(conn, body.product_id, body.quantity, body.reason, body.reference, body.performed_by)
    return {**result, "product": _get_product(conn, body.product_id)}


@app.post("/api/stock/adjust", status_code=201, tags=["movements"])
def post_adjustment(body: AdjustmentIn, conn=Depends(get_db)):
    result = stock.adjust(conn, body.product_id, body.counted_quantity, body.reason, body.notes, body.performed_by)
    return {**result, "product": _get_product(conn, body.product_id)}


@app.get("/api/transactions", tags=["movements"])
def list_transactions(product_id: int | None = None,
                      type: str | None = Query(default=None, pattern="^(INITIAL|STOCK_IN|STOCK_OUT|ADJUSTMENT)$"),
                      q: str | None = Query(default=None, max_length=80),
                      date_from: str | None = Query(default=None, alias="from", pattern=r"^\d{4}-\d{2}-\d{2}$"),
                      date_to: str | None = Query(default=None, alias="to", pattern=r"^\d{4}-\d{2}-\d{2}$"),
                      limit: int = Query(default=100, ge=1, le=500), offset: int = Query(default=0, ge=0),
                      conn=Depends(get_db)):
    where, params = ["1=1"], []
    if product_id:
        where.append("t.product_id=?")
        params.append(product_id)
    if type:
        where.append("t.type=?")
        params.append(type)
    if q:
        where.append("(t.product_sku LIKE ? OR t.product_name LIKE ? OR t.reason LIKE ? OR t.reference LIKE ?)")
        params += [f"%{q}%"] * 4
    if date_from:
        where.append("t.created_at >= ?")
        params.append(f"{date_from}T00:00:00")
    if date_to:
        where.append("t.created_at <= ?")
        params.append(f"{date_to}T23:59:59.999Z")
    clause = " AND ".join(where)
    total = row(conn, f"SELECT COUNT(*) AS n FROM inventory_transactions t WHERE {clause}", params)["n"]
    items = rows(conn, f"SELECT t.*, a.reason AS adjustment_reason FROM inventory_transactions t "
                       f"LEFT JOIN stock_adjustments a ON a.transaction_id=t.id WHERE {clause} "
                       f"ORDER BY t.id DESC LIMIT ? OFFSET ?", (*params, limit, offset))
    return {"total": total, "items": items}


@app.get("/api/adjustments", tags=["movements"])
def list_adjustments(conn=Depends(get_db)):
    return rows(conn, "SELECT a.*, t.product_sku, t.product_name, t.performed_by FROM stock_adjustments a "
                      "JOIN inventory_transactions t ON t.id=a.transaction_id ORDER BY a.id DESC LIMIT 200")


# --------------------------------------------------------------------------- transaction demo
def _snapshot(conn, product_id: int) -> dict:
    p = row(conn, "SELECT quantity FROM products WHERE id=?", (product_id,))
    return {"product_quantity": p["quantity"] if p else None,
            "inventory_transactions": row(conn, "SELECT COUNT(*) AS n FROM inventory_transactions")["n"],
            "product_movements": row(conn, "SELECT COUNT(*) AS n FROM inventory_transactions WHERE product_id=?",
                                     (product_id,))["n"],
            "max_transaction_id": row(conn, "SELECT COALESCE(MAX(id),0) AS n FROM inventory_transactions")["n"]}


def _demo_product(conn, product_id: int | None) -> dict:
    if product_id:
        return _get_product(conn, product_id)
    p = row(conn, f"SELECT {PRODUCT_COLS} FROM products p LEFT JOIN categories c ON c.id=p.category_id "
                  "WHERE p.quantity > 0 ORDER BY p.quantity DESC LIMIT 1")
    if not p:
        raise HTTPException(409, "No product with stock is available for the demo")
    return p


@app.get("/api/tx/state", tags=["transactions"])
def tx_state(product_id: int | None = None, conn=Depends(get_db)):
    p = _demo_product(conn, product_id)
    return {"product": p, "snapshot": _snapshot(conn, p["id"])}


@app.get("/api/tx/log", tags=["transactions"])
def tx_log():
    return list(stock.ACTIVITY_LOG)


def _demo(conn, body: TxDemoIn, fail_mode: str | None) -> dict:
    p = _demo_product(conn, body.product_id)
    before = _snapshot(conn, p["id"])
    quantity = body.quantity
    if fail_mode == "insufficient":
        quantity = p["quantity"] + 1
    try:
        result = stock.stock_out(conn, p["id"], quantity,
                                 "Transaction demo stock-out", "TX-DEMO", "demo",
                                 scenario="commit-demo" if not fail_mode else f"rollback-demo ({fail_mode})",
                                 inject_failure=fail_mode == "constraint")
        outcome = {"committed": True, "error": None, "transaction_id": result["transaction_id"],
                   "steps": result["steps"]}
    except stock.StockError as exc:
        outcome = {"committed": False, "error": str(exc), "transaction_id": None, "steps": exc.steps}
    after = _snapshot(conn, p["id"])
    return {**outcome, "product": {"id": p["id"], "sku": p["sku"], "name": p["name"]}, "requested": quantity,
            "before": before, "after": after}


@app.post("/api/tx/commit-demo", tags=["transactions"])
def tx_commit_demo(body: TxDemoIn | None = None, conn=Depends(get_db)):
    return _demo(conn, body or TxDemoIn(), None)


@app.post("/api/tx/rollback-demo", tags=["transactions"])
def tx_rollback_demo(body: TxDemoIn | None = None, conn=Depends(get_db)):
    body = body or TxDemoIn()
    return _demo(conn, body, body.mode)
