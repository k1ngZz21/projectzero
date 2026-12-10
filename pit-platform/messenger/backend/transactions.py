"""Group-conversation creation as one MySQL transaction.

BEGIN -> INSERT conversation -> INSERT members -> validate -> COMMIT,
or ROLLBACK as soon as any step fails. The same function serves the normal
"create group" endpoint and the transaction demonstration page.
"""
import time
from collections import deque
from datetime import datetime, timezone

import pymysql

# Last 50 transaction runs, newest first, for the demo page's activity log.
ACTIVITY_LOG: deque = deque(maxlen=50)


class TxValidationError(Exception):
    pass


def snapshot(conn) -> dict:
    """Row counts and the newest ids: the 'before' and 'after' values."""
    with conn.cursor() as cur:
        cur.execute(
            "SELECT (SELECT COUNT(*) FROM conversations) AS conversations,"
            " (SELECT COUNT(*) FROM conversations WHERE type='group') AS group_conversations,"
            " (SELECT COUNT(*) FROM conversation_members) AS conversation_members,"
            " (SELECT COALESCE(MAX(id),0) FROM conversations) AS max_conversation_id")
        return cur.fetchone()


def create_group_transaction(conn, creator_id: int, title: str, description: str | None,
                             member_ids: list[int], scenario: str = "api") -> dict:
    steps: list[dict] = []
    started = time.perf_counter()

    def step(action: str, detail: str, status: str = "ok") -> None:
        steps.append({"action": action, "detail": detail, "status": status,
                      "ms": round((time.perf_counter() - started) * 1000, 2)})

    others = [m for m in dict.fromkeys(member_ids) if m != creator_id]
    conversation_id = None
    try:
        conn.begin()
        step("BEGIN", "START TRANSACTION on a dedicated connection (InnoDB)")
        with conn.cursor() as cur:
            cur.execute(
                "INSERT INTO conversations (type, title, description, created_by) "
                "VALUES ('group', %s, %s, %s)", (title, description, creator_id))
            conversation_id = cur.lastrowid
            step("INSERT conversations", f"New group row id={conversation_id}, title='{title}'")

            cur.execute(
                "INSERT INTO conversation_members (conversation_id, user_id, role) "
                "VALUES (%s, %s, 'owner')", (conversation_id, creator_id))
            step("INSERT conversation_members", f"user {creator_id} added as owner")
            for uid in others:
                cur.execute(
                    "INSERT INTO conversation_members (conversation_id, user_id, role) "
                    "VALUES (%s, %s, 'member')", (conversation_id, uid))
                step("INSERT conversation_members", f"user {uid} added as member")

            cur.execute("SELECT COUNT(*) AS n FROM conversation_members WHERE conversation_id=%s",
                        (conversation_id,))
            count = cur.fetchone()["n"]
            if count != len(others) + 1:
                raise TxValidationError(f"expected {len(others) + 1} members, found {count}")
            if count < 3:
                raise TxValidationError("a group needs the creator plus at least 2 members")
            step("VALIDATE", f"{count} members present inside the transaction")

        conn.commit()
        step("COMMIT", "Conversation and all members are now permanent")
        result = {"committed": True, "conversation_id": conversation_id, "error": None}
    except (pymysql.MySQLError, TxValidationError) as exc:
        conn.rollback()
        message = _describe(exc)
        step("ERROR", message, "failed")
        step("ROLLBACK", "Every insert made in this transaction was undone", "rolled_back")
        result = {"committed": False, "conversation_id": conversation_id, "error": message}

    entry = {
        "at": datetime.now(timezone.utc).isoformat(),
        "scenario": scenario,
        "outcome": "COMMIT" if result["committed"] else "ROLLBACK",
        "conversation_id": conversation_id,
        "title": title,
        "error": result["error"],
        "steps": steps,
    }
    ACTIVITY_LOG.appendleft(entry)
    return {**result, "steps": steps}


def _describe(exc: Exception) -> str:
    if isinstance(exc, TxValidationError):
        return f"Validation failed: {exc}"
    if isinstance(exc, pymysql.err.IntegrityError) and exc.args and exc.args[0] == 1452:
        return "Foreign key violation: a member user id does not exist (MySQL error 1452)"
    if exc.args and len(exc.args) > 1:
        return f"MySQL error {exc.args[0]}: {exc.args[1]}"
    return str(exc)
