"""Messenger API settings.

Values come from environment variables. A `.env` file next to this module
(written by setup_db.py; dummy test values) is loaded first; real environment
variables win over it.
"""
import os
from pathlib import Path

ENV_FILE = Path(__file__).with_name(".env")


def _load_env_file() -> None:
    if not ENV_FILE.exists():
        return
    for raw in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip())


_load_env_file()


class Settings:
    mysql_host = os.getenv("MESSENGER_MYSQL_HOST", "127.0.0.1")
    mysql_port = int(os.getenv("MESSENGER_MYSQL_PORT", "3307"))
    mysql_user = os.getenv("MESSENGER_MYSQL_USER", "messenger_app")
    mysql_password = os.getenv("MESSENGER_MYSQL_PASSWORD", "")
    mysql_database = os.getenv("MESSENGER_MYSQL_DATABASE", "messenger_db")
    token_secret = os.getenv("MESSENGER_TOKEN_SECRET", "dev-only-secret-change-me")
    token_ttl_hours = int(os.getenv("MESSENGER_TOKEN_TTL_HOURS", "12"))
    cors_origins = [o.strip() for o in os.getenv(
        "MESSENGER_CORS_ORIGINS", "http://localhost:3100,http://127.0.0.1:3100").split(",") if o.strip()]


settings = Settings()
