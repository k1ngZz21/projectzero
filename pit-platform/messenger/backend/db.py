"""MySQL connection handling for the Messenger API (PyMySQL)."""
from contextlib import contextmanager

import pymysql
from pymysql.cursors import DictCursor

from config import settings


def connect(database: str | None = None) -> pymysql.connections.Connection:
    """Open one connection. Autocommit is on, so every multi-statement unit of
    work must call conn.begin() / conn.commit() / conn.rollback() explicitly."""
    return pymysql.connect(
        host=settings.mysql_host,
        port=settings.mysql_port,
        user=settings.mysql_user,
        password=settings.mysql_password,
        database=database or settings.mysql_database,
        cursorclass=DictCursor,
        charset="utf8mb4",
        autocommit=True,
        connect_timeout=3,
        init_command="SET time_zone = '+00:00'",
    )


@contextmanager
def connection():
    conn = connect()
    try:
        yield conn
    finally:
        conn.close()


def get_db():
    """FastAPI dependency: one connection per request."""
    with connection() as conn:
        yield conn


def fetch_all(conn, sql: str, params=None) -> list[dict]:
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return list(cur.fetchall())


def fetch_one(conn, sql: str, params=None) -> dict | None:
    with conn.cursor() as cur:
        cur.execute(sql, params)
        return cur.fetchone()


def execute(conn, sql: str, params=None) -> int:
    """Run a statement and return lastrowid (for INSERT) or affected rows."""
    with conn.cursor() as cur:
        affected = cur.execute(sql, params)
        return cur.lastrowid or affected
