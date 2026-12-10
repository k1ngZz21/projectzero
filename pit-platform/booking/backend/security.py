"""Password hashing (bcrypt) and signed bearer tokens (HMAC-SHA256) for customers."""
import base64
import hashlib
import hmac
import time

import bcrypt

from config import settings


def hash_password(password: str) -> str:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(rounds=10)).decode("ascii")


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return bcrypt.checkpw(password.encode("utf-8"), password_hash.encode("ascii"))
    except ValueError:
        return False


def _sign(payload: str) -> str:
    mac = hmac.new(settings.token_secret.encode(), payload.encode(), hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac).decode().rstrip("=")


def issue_token(customer_id: str) -> str:
    payload = f"{customer_id}.{int(time.time()) + settings.token_ttl_hours * 3600}"
    return f"{payload}.{_sign(payload)}"


def read_token(token: str) -> str | None:
    try:
        customer_id, expires, signature = token.split(".")
        if not hmac.compare_digest(signature, _sign(f"{customer_id}.{expires}")):
            return None
        if int(expires) < time.time():
            return None
        return customer_id
    except (ValueError, AttributeError):
        return None
