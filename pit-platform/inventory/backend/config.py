"""Inventory API settings: environment variables, with an optional .env next to this file."""
import os
from pathlib import Path

HERE = Path(__file__).resolve().parent
ENV_FILE = HERE / ".env"

if ENV_FILE.exists():
    for raw in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip())


class Settings:
    sqlite_path = Path(os.getenv("INVENTORY_SQLITE_PATH", str(HERE.parent / "database" / "inventory.db")))
    schema_path = HERE.parent / "database" / "schema.sql"
    cors_origins = [o.strip() for o in os.getenv(
        "INVENTORY_CORS_ORIGINS", "http://localhost:3102,http://127.0.0.1:3102").split(",") if o.strip()]


settings = Settings()
