"""Create the Messenger MySQL database, its app user, the tables and demo data.

Usage (from the pit-platform folder):
    .venv\\Scripts\\python messenger\\database\\setup_db.py            # schema + demo data
    .venv\\Scripts\\python messenger\\database\\setup_db.py --no-seed  # schema only

Admin credentials (used only here) come from MYSQL_ADMIN_USER / MYSQL_ADMIN_PASSWORD
(default root / empty). Host and port: MESSENGER_MYSQL_HOST / MESSENGER_MYSQL_PORT.
Safe to run again: it never drops a database or deletes rows. It only touches
messenger_db and messenger_test.
"""
import os
import secrets
import sys
from pathlib import Path

import pymysql

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parent / "backend"
ENV_FILE = BACKEND / ".env"
sys.path.insert(0, str(BACKEND))


def read_env() -> dict:
    values = {}
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.strip().startswith("#"):
                k, v = line.split("=", 1)
                values[k.strip()] = v.strip()
    return values


def main() -> None:
    env = read_env()
    host = os.getenv("MESSENGER_MYSQL_HOST", env.get("MESSENGER_MYSQL_HOST", "127.0.0.1"))
    port = int(os.getenv("MESSENGER_MYSQL_PORT", env.get("MESSENGER_MYSQL_PORT", "3307")))
    app_user = env.get("MESSENGER_MYSQL_USER", "messenger_app")
    app_password = env.get("MESSENGER_MYSQL_PASSWORD") or secrets.token_urlsafe(18)
    token_secret = env.get("MESSENGER_TOKEN_SECRET") or secrets.token_urlsafe(48)

    admin = pymysql.connect(host=host, port=port, user=os.getenv("MYSQL_ADMIN_USER", "root"),
                            password=os.getenv("MYSQL_ADMIN_PASSWORD", ""), autocommit=True,
                            connect_timeout=5)
    schema_sql = (HERE / "schema.sql").read_text(encoding="utf-8")
    statements = [s.strip() for s in _strip_comments(schema_sql).split(";") if s.strip()]

    with admin.cursor() as cur:
        cur.execute("SELECT VERSION()")
        print(f"Connected to MySQL-compatible server {cur.fetchone()[0]} on {host}:{port}")
        for db in ("messenger_db", "messenger_test"):
            cur.execute(f"CREATE DATABASE IF NOT EXISTS {db} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci")
            cur.execute(f"USE {db}")
            for stmt in statements:
                cur.execute(stmt)
            print(f"  {db}: 5 tables ready")
        for h in ("localhost", "127.0.0.1"):
            cur.execute(f"CREATE USER IF NOT EXISTS '{app_user}'@'{h}' IDENTIFIED BY %s", (app_password,))
            cur.execute(f"ALTER USER '{app_user}'@'{h}' IDENTIFIED BY %s", (app_password,))
            for db in ("messenger_db", "messenger_test"):
                cur.execute(f"GRANT SELECT, INSERT, UPDATE, DELETE ON {db}.* TO '{app_user}'@'{h}'")
        cur.execute("FLUSH PRIVILEGES")
        print(f"  app user '{app_user}' has SELECT/INSERT/UPDATE/DELETE only")
    admin.close()

    ENV_FILE.write_text(
        "# Written by messenger/database/setup_db.py. Test project: committed on purpose, dummy values only.\n"
        f"MESSENGER_MYSQL_HOST={host}\nMESSENGER_MYSQL_PORT={port}\n"
        f"MESSENGER_MYSQL_USER={app_user}\nMESSENGER_MYSQL_PASSWORD={app_password}\n"
        f"MESSENGER_MYSQL_DATABASE=messenger_db\nMESSENGER_TOKEN_SECRET={token_secret}\n",
        encoding="utf-8")
    print(f"  wrote {ENV_FILE}")

    if "--no-seed" not in sys.argv:
        for key, val in read_env().items():
            os.environ[key] = val
        seed()


def _strip_comments(sql: str) -> str:
    return "\n".join(line for line in sql.splitlines() if not line.strip().startswith("--"))


DEMO_USERS = [
    ("alice", "Alice Reyes", "alice@example.com", "#c0392b", "Product lead. Ping me for release dates."),
    ("bob", "Bob Santos", "bob@example.com", "#2e86ab", "Backend on-call this week."),
    ("carol", "Carol Lim", "carol@example.com", "#6a994e", "QA and test automation."),
    ("dave", "Dave Cruz", "dave@example.com", "#8e6c8a", "Design and front end."),
]
DEMO_PASSWORD = "password123"


def seed() -> None:
    """Insert demo users and chats only when the users table is empty."""
    import db  # noqa: E402  (backend module, reads the .env just written)
    from security import hash_password
    from transactions import create_group_transaction

    with db.connection() as conn:
        if db.fetch_one(conn, "SELECT COUNT(*) AS n FROM users")["n"]:
            print("  users already present: demo data not inserted")
            return
        pw = hash_password(DEMO_PASSWORD)
        ids = {}
        for username, name, email, color, bio in DEMO_USERS:
            ids[username] = db.execute(conn, "INSERT INTO users (username, display_name, email, password_hash, "
                                             "avatar_color, bio) VALUES (%s,%s,%s,%s,%s,%s)",
                                       (username, name, email, pw, color, bio))
        a, b, c, d = (ids[u] for u in ("alice", "bob", "carol", "dave"))

        result = create_group_transaction(conn, a, "Release 2.4 war room", "Launch coordination",
                                          [b, c, d], scenario="seed")
        group = result["conversation_id"]
        conv_ab = db.execute(conn, "INSERT INTO conversations (type, created_by, direct_key) VALUES "
                                   "('direct', %s, %s)", (a, f"{min(a, b)}:{max(a, b)}"))
        db.execute(conn, "INSERT INTO conversation_members (conversation_id, user_id) VALUES (%s,%s),(%s,%s)",
                   (conv_ab, a, conv_ab, b))
        script = [
            (group, a, "Morning all. Release 2.4 goes out Thursday 14:00.", "normal"),
            (group, b, "Migrations are merged. Staging deploy is green.", "normal"),
            (group, c, "Regression suite: 2 failures on checkout. Looking now.", "important"),
            (group, a, "Checkout failures block the release. Carol, Bob, please pair on it today.", "urgent"),
            (group, d, "New empty-state screens are in Figma for review.", "normal"),
            (conv_ab, a, "Can you own the rollback plan for Thursday?", "important"),
            (conv_ab, b, "Yes. I'll write it up and share by Wednesday noon.", "normal"),
        ]
        for conv, sender, body, priority in script:
            mid = db.execute(conn, "INSERT INTO messages (conversation_id, sender_id, body, priority) "
                                   "VALUES (%s,%s,%s,%s)", (conv, sender, body, priority))
            db.execute(conn, "UPDATE conversations SET last_message_at=CURRENT_TIMESTAMP(3) WHERE id=%s", (conv,))
        db.execute(conn, "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (%s,%s,%s)",
                   (mid, a, "👍"))
        print(f"  seeded 4 users (password '{DEMO_PASSWORD}'), 2 conversations, {len(script)} messages")


if __name__ == "__main__":
    main()
