"""Messenger API tests against the real MySQL test database (messenger_test).

Run from pit-platform:  .venv\\Scripts\\python -m pytest messenger\\tests -q
"""
import os
import sys
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1] / "backend"
sys.path.insert(0, str(BACKEND))
os.environ["MESSENGER_MYSQL_DATABASE"] = "messenger_test"  # never the real messenger_db

from fastapi.testclient import TestClient  # noqa: E402

import db  # noqa: E402
from config import settings  # noqa: E402
from main import app  # noqa: E402

client = TestClient(app)


@pytest.fixture(scope="module", autouse=True)
def clean_test_db():
    assert settings.mysql_database == "messenger_test"
    with db.connection() as conn:
        for table in ("message_reactions", "messages", "conversation_members", "conversations", "users"):
            db.execute(conn, f"DELETE FROM {table}")
    yield


def register(username: str) -> tuple[dict, dict]:
    r = client.post("/api/auth/register", json={"username": username, "display_name": username.title(),
                                                "email": f"{username}@test.local", "password": "password123"})
    assert r.status_code == 201, r.text
    return {"Authorization": f"Bearer {r.json()['token']}"}, r.json()["user"]


@pytest.fixture(scope="module")
def users():
    return {name: register(name) for name in ("ann", "ben", "cat", "dan")}


def test_mysql_connection():
    r = client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok" and body["database"] == "mysql" and body["schema"] == "messenger_test"


def test_registration_and_login(users):
    h, user = users["ann"]
    assert user["username"] == "ann" and "password_hash" not in user
    r = client.post("/api/auth/login", json={"login": "ann", "password": "password123"})
    assert r.status_code == 200 and r.json()["token"]
    assert client.get("/api/users/me", headers=h).json()["id"] == user["id"]


@pytest.mark.parametrize("payload, fragment", [
    ({"username": "x", "display_name": "X", "email": "x@test.local", "password": "password123"}, "username"),
    ({"username": "okname", "display_name": "X", "email": "not-an-email", "password": "password123"}, "email"),
    ({"username": "okname", "display_name": "X", "email": "o@test.local", "password": "short"}, "password"),
    ({"username": "bad name!", "display_name": "X", "email": "o@test.local", "password": "password123"}, "username"),
])
def test_registration_rejects_invalid_input(payload, fragment):
    r = client.post("/api/auth/register", json=payload)
    assert r.status_code == 422 and fragment in r.json()["detail"]


def test_duplicate_username_rejected(users):
    r = client.post("/api/auth/register", json={"username": "ann", "display_name": "Other", "email": "other@test.local",
                                                "password": "password123"})
    assert r.status_code == 409


def test_wrong_password_and_missing_token():
    assert client.post("/api/auth/login", json={"login": "ann", "password": "nope"}).status_code == 401
    assert client.get("/api/conversations").status_code == 401
    assert client.get("/api/conversations", headers={"Authorization": "Bearer forged.123.sig"}).status_code == 401


def test_direct_conversation_is_unique_per_pair(users):
    h, _ = users["ann"]
    _, ben = users["ben"]
    first = client.post("/api/conversations/direct", headers=h, json={"user_id": ben["id"]})
    second = client.post("/api/conversations/direct", headers=h, json={"user_id": ben["id"]})
    assert first.status_code == 201 and first.json()["id"] == second.json()["id"]


def test_send_edit_react_search_delete_messages(users):
    h, ann = users["ann"]
    hb, ben = users["ben"]
    conv = client.post("/api/conversations/direct", headers=h, json={"user_id": ben["id"]}).json()["id"]
    sent = client.post(f"/api/conversations/{conv}/messages", headers=h,
                       json={"body": "Server room door is open", "priority": "urgent"})
    assert sent.status_code == 201 and sent.json()["priority"] == "urgent"
    mid = sent.json()["id"]

    inbox = client.get("/api/conversations", headers=hb).json()
    assert inbox[0]["unread"] == 1 and inbox[0]["urgent_unread"] == 1

    assert client.patch(f"/api/messages/{mid}", headers=hb, json={"body": "hijack"}).status_code == 403
    edited = client.patch(f"/api/messages/{mid}", headers=h, json={"body": "Server room door is OPEN", "priority": "important"})
    assert edited.json()["edited_at"] and edited.json()["priority"] == "important"

    react = client.post(f"/api/messages/{mid}/reactions", headers=hb, json={"emoji": "👍"}).json()
    assert react["reactions"][0]["count"] == 1
    assert client.post(f"/api/messages/{mid}/reactions", headers=hb, json={"emoji": "👍"}).json()["reactions"] == []

    found = client.get("/api/messages/search", headers=hb, params={"q": "door", "priority": "important"}).json()
    assert [m["id"] for m in found] == [mid]
    only_important = client.get(f"/api/conversations/{conv}/messages", headers=h, params={"priority": "important"}).json()
    assert len(only_important) == 1

    deleted = client.delete(f"/api/messages/{mid}", headers=h).json()
    assert deleted["deleted_at"] and deleted["body"] is None
    assert client.get("/api/messages/search", headers=hb, params={"q": "door"}).json() == []


def test_invalid_message_input(users):
    h, _ = users["ann"]
    _, ben = users["ben"]
    conv = client.post("/api/conversations/direct", headers=h, json={"user_id": ben["id"]}).json()["id"]
    assert client.post(f"/api/conversations/{conv}/messages", headers=h, json={"body": "   "}).status_code == 422
    assert client.post(f"/api/conversations/{conv}/messages", headers=h,
                       json={"body": "x", "priority": "critical"}).status_code == 422
    hd, _ = users["dan"]
    assert client.get(f"/api/conversations/{conv}/messages", headers=hd).status_code == 404  # not a member


def test_group_creation_commits(users):
    h, ann = users["ann"]
    ids = [users[n][1]["id"] for n in ("ben", "cat")]
    before = client.get("/api/tx/state", headers=h).json()["snapshot"]
    r = client.post("/api/conversations/group", headers=h, json={"title": "Ops", "member_ids": ids})
    assert r.status_code == 201
    assert [s["action"] for s in r.json()["transaction"]][-1] == "COMMIT"
    after = client.get("/api/tx/state", headers=h).json()["snapshot"]
    assert after["conversations"] == before["conversations"] + 1
    assert after["conversation_members"] == before["conversation_members"] + 3


def test_group_creation_rolls_back_on_missing_member(users):
    h, _ = users["ann"]
    before = client.get("/api/tx/state", headers=h).json()["snapshot"]
    r = client.post("/api/conversations/group", headers=h,
                    json={"title": "Broken", "member_ids": [users["ben"][1]["id"], 987654321]})
    assert r.status_code == 400
    assert "Foreign key" in r.json()["detail"]["message"]
    assert client.get("/api/tx/state", headers=h).json()["snapshot"] == before


def test_commit_demo_and_rollback_demo(users):
    h, _ = users["ann"]
    c = client.post("/api/tx/commit-demo", headers=h).json()
    assert c["committed"] and c["probe"]["found"]
    assert c["after"]["conversations"] == c["before"]["conversations"] + 1

    r = client.post("/api/tx/rollback-demo", headers=h).json()
    assert not r["committed"]
    actions = [s["action"] for s in r["steps"]]
    assert actions[0] == "BEGIN" and actions[-1] == "ROLLBACK"
    assert actions.count("INSERT conversation_members") == 3  # owner + 2 members written before the failure
    assert r["before"] == r["after"] and r["probe"]["found"] is False
    log = client.get("/api/tx/log", headers=h).json()
    assert log[0]["outcome"] == "ROLLBACK" and log[1]["outcome"] == "COMMIT"


def test_group_management(users):
    h, ann = users["ann"]
    hc, cat = users["cat"]
    ids = [users["ben"][1]["id"], cat["id"]]
    conv = client.post("/api/conversations/group", headers=h, json={"title": "Plan", "member_ids": ids}).json()["id"]
    assert client.patch(f"/api/conversations/{conv}", headers=hc, json={"title": "X"}).status_code == 403
    assert client.patch(f"/api/conversations/{conv}", headers=h, json={"title": "Plan B"}).json()["title"] == "Plan B"
    dan = users["dan"][1]["id"]
    assert len(client.post(f"/api/conversations/{conv}/members", headers=h, json={"user_id": dan}).json()["members"]) == 4
    assert client.delete(f"/api/conversations/{conv}/members/{dan}", headers=h).status_code == 200
    assert client.delete(f"/api/conversations/{conv}/members/{cat['id']}", headers=hc).json()["left"] is True
    assert client.delete(f"/api/conversations/{conv}", headers=h).status_code == 200


def test_database_connection_failure(monkeypatch):
    monkeypatch.setattr(settings, "mysql_port", 1)
    r = client.get("/api/health")
    assert r.status_code == 503 and r.json()["status"] == "down"
    r = client.post("/api/auth/login", json={"login": "ann", "password": "password123"})
    assert r.status_code == 503 and "Database unavailable" in r.json()["detail"]
