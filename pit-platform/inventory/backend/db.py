"""SQLite connection handling for the Inventory API (Python sqlite3)."""
import sqlite3
from pathlib import Path

from config import settings


class DatabaseUnavailable(Exception):
    pass


def connect(path: Path | None = None) -> sqlite3.Connection:
    """One connection per request.

    isolation_level=None puts sqlite3 in autocommit mode, so the API controls
    transactions itself with explicit BEGIN IMMEDIATE / COMMIT / ROLLBACK.
    """
    path = Path(path or settings.sqlite_path)
    if not path.exists():
        raise DatabaseUnavailable(f"SQLite file not found: {path}. Run inventory/database/setup_db.py")
    conn = sqlite3.connect(path, isolation_level=None, timeout=5, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def init_schema(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, isolation_level=None)
    try:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(settings.schema_path.read_text(encoding="utf-8"))
    finally:
        conn.close()


def get_db():
    conn = connect()
    try:
        yield conn
    finally:
        conn.close()


def rows(conn: sqlite3.Connection, sql: str, params=()) -> list[dict]:
    return [dict(r) for r in conn.execute(sql, params).fetchall()]


def row(conn: sqlite3.Connection, sql: str, params=()) -> dict | None:
    r = conn.execute(sql, params).fetchone()
    return dict(r) if r else None
