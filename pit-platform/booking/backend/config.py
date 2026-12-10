"""Booking API settings: environment variables, with an optional .env next to this file."""
import os
from pathlib import Path

ENV_FILE = Path(__file__).with_name(".env")

if ENV_FILE.exists():
    for raw in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip())


class Settings:
    mongo_uri = os.getenv("BOOKING_MONGO_URI", "mongodb://127.0.0.1:27017/?replicaSet=rs0")
    mongo_db = os.getenv("BOOKING_MONGO_DB", "booking_db")
    token_secret = os.getenv("BOOKING_TOKEN_SECRET", "dev-only-secret-change-me")
    token_ttl_hours = int(os.getenv("BOOKING_TOKEN_TTL_HOURS", "12"))
    slot_days_ahead = int(os.getenv("BOOKING_SLOT_DAYS_AHEAD", "28"))
    cors_origins = [o.strip() for o in os.getenv(
        "BOOKING_CORS_ORIGINS", "http://localhost:3101,http://127.0.0.1:3101").split(",") if o.strip()]


settings = Settings()
