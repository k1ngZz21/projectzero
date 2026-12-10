"""Booking API tests against the real MongoDB replica set, test database booking_test.

Run from pit-platform:  .venv\\Scripts\\python -m pytest booking\\tests -q
"""
import os
import sys
import threading
from datetime import date, datetime, timedelta
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1] / "backend"
sys.path.insert(0, str(BACKEND))
os.environ["BOOKING_MONGO_DB"] = "booking_test"  # never the real booking_db

from fastapi.testclient import TestClient  # noqa: E402
from pymongo import MongoClient  # noqa: E402
from pymongo.errors import WriteError  # noqa: E402

import db as booking_db  # noqa: E402
from config import settings  # noqa: E402
from main import app  # noqa: E402

client = TestClient(app)


@pytest.fixture(scope="module", autouse=True)
def fresh_test_db():
    assert settings.mongo_db == "booking_test"
    database = booking_db.get_database()
    for name in booking_db.VALIDATORS:
        database[name].delete_many({})
    booking_db.ensure_schema(database)
    weekdays = [0, 1, 2, 3, 4, 5, 6]
    database.services.insert_many([
        {"code": "ROOM", "name": "Room", "category": "Workspace", "description": "", "duration_minutes": 60,
         "price": 100, "capacity_per_slot": 2, "schedule": {"weekdays": weekdays, "open": "09:00", "close": "12:00"},
         "active": True},
        {"code": "DESK", "name": "Desk", "category": "Workspace", "description": "", "duration_minutes": 60,
         "price": 50, "capacity_per_slot": 1, "schedule": {"weekdays": weekdays, "open": "09:00", "close": "12:00"},
         "active": True},
    ])
    booking_db.ensure_slots(database, days=5, today=date.today() + timedelta(days=1))
    yield database


def register(name: str) -> dict:
    r = client.post("/api/auth/register", json={"name": name, "email": f"{name.lower()}@test.local",
                                                "password": "password123"})
    assert r.status_code == 201, r.text
    return {"Authorization": f"Bearer {r.json()['token']}"}


@pytest.fixture(scope="module")
def alice():
    return register("Alice")


@pytest.fixture(scope="module")
def bob():
    return register("Bob")


def slots(code: str, day_offset: int = 1, headers: dict | None = None) -> list[dict]:
    svc = next(s for s in client.get("/api/services").json() if s["code"] == code)
    day = (date.today() + timedelta(days=day_offset)).isoformat()
    return client.get(f"/api/services/{svc['id']}/availability", params={"date": day}, headers=headers or {}).json()


def test_mongodb_connection_and_replica_set():
    body = client.get("/api/health").json()
    assert body["status"] == "ok" and body["replica_set"] and body["transactions_supported"]
    assert body["schema"] == "booking_test"


def test_validators_and_indexes_exist(fresh_test_db):
    info = {c["name"]: c for c in fresh_test_db.list_collections()}
    for name in ("customers", "services", "reservations", "availability", "booking_logs"):
        assert "$jsonSchema" in info[name]["options"]["validator"]
    assert "uq_active_customer_slot" in fresh_test_db.reservations.index_information()
    with pytest.raises(WriteError):  # $expr: booked may never exceed capacity
        fresh_test_db.availability.update_one({}, {"$set": {"booked": 999}})


def test_customer_registration_validation(alice):
    assert client.post("/api/auth/register", json={"name": "A", "email": "alice@test.local",
                                                   "password": "password123"}).status_code == 409
    assert client.post("/api/auth/register", json={"name": "", "email": "bad", "password": "x"}).status_code == 422
    assert client.post("/api/auth/login", json={"email": "alice@test.local", "password": "wrong"}).status_code == 401


def test_browse_services_and_availability():
    services = client.get("/api/services").json()
    assert {s["code"] for s in services} == {"ROOM", "DESK"}
    s = slots("ROOM")
    assert len(s) == 3 and all(x["state"] == "available" and x["remaining"] == 2 for x in s)


def test_reservation_commit_updates_slot_and_log(alice, fresh_test_db):
    slot = slots("ROOM")[0]
    before = fresh_test_db.booking_logs.count_documents({})
    r = client.post("/api/reservations", headers=alice, json={"slot_id": slot["id"], "seats": 1, "notes": "first"})
    assert r.status_code == 201, r.text
    body = r.json()
    assert body["status"] == "confirmed" and body["code"].startswith("BK-")
    assert [s["action"] for s in body["transaction"]][-1] == "COMMIT"
    assert slots("ROOM")[0]["remaining"] == 1
    assert fresh_test_db.booking_logs.count_documents({}) == before + 1


def test_double_booking_same_slot_is_blocked(alice, fresh_test_db):
    slot = slots("ROOM")[0]
    count = fresh_test_db.reservations.count_documents({})
    r = client.post("/api/reservations", headers=alice, json={"slot_id": slot["id"]})
    assert r.status_code == 409
    assert r.json()["conflicts"], "conflicting reservation should be identified"
    assert fresh_test_db.reservations.count_documents({}) == count
    assert fresh_test_db.booking_logs.count_documents({"action": "conflict_blocked"}) >= 1


def test_overlap_across_services_is_identified(alice):
    desk_same_time = slots("DESK", headers=alice)[0]
    assert desk_same_time["conflicts"], "availability endpoint flags the overlap in advance"
    check = client.get("/api/availability/check", headers=alice, params={"slot_id": desk_same_time["id"]}).json()
    assert check["bookable"] is False and check["conflicts"]
    r = client.post("/api/reservations", headers=alice, json={"slot_id": desk_same_time["id"]})
    assert r.status_code == 409 and r.json()["conflicts"][0]["service_name"] == "Room"


def test_capacity_is_enforced(bob, alice):
    slot = slots("ROOM")[0]  # 1 seat left
    assert client.post("/api/reservations", headers=bob, json={"slot_id": slot["id"], "seats": 2}).status_code == 409
    assert client.post("/api/reservations", headers=bob, json={"slot_id": slot["id"], "seats": 1}).status_code == 201
    carol = register("Carol")
    r = client.post("/api/reservations", headers=carol, json={"slot_id": slot["id"]})
    assert r.status_code == 409 and "seat" in r.json()["detail"]


def test_concurrent_last_seat_only_one_wins(fresh_test_db):
    slot = slots("DESK", day_offset=2)[0]  # capacity 1
    racers = [register(f"Racer{i}") for i in range(4)]
    results = []

    def book(headers):
        results.append(TestClient(app).post("/api/reservations", headers=headers, json={"slot_id": slot["id"]}).status_code)

    threads = [threading.Thread(target=book, args=(h,)) for h in racers]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert results.count(201) == 1 and all(code == 409 for code in results if code != 201)
    from bson import ObjectId
    assert fresh_test_db.availability.find_one({"_id": ObjectId(slot["id"])})["booked"] == 1


def test_update_and_cancel_reservation(alice):
    first = client.get("/api/reservations", headers=alice, params={"status": "confirmed"}).json()[0]
    new_slot = slots("ROOM", day_offset=3)[1]
    moved = client.patch(f"/api/reservations/{first['id']}", headers=alice, json={"slot_id": new_slot["id"], "notes": "moved"})
    assert moved.status_code == 200, moved.text
    assert moved.json()["start"] == new_slot["start"] and moved.json()["notes"] == "moved"
    assert next(s for s in slots("ROOM", 3) if s["id"] == new_slot["id"])["remaining"] == 1

    cancelled = client.post(f"/api/reservations/{first['id']}/cancel", headers=alice, json={"reason": "test"})
    assert cancelled.json()["status"] == "cancelled"
    assert next(s for s in slots("ROOM", 3) if s["id"] == new_slot["id"])["remaining"] == 2
    assert client.post(f"/api/reservations/{first['id']}/cancel", headers=alice).status_code == 409
    history = client.get(f"/api/reservations/{first['id']}", headers=alice).json()["history"]
    assert [h["action"] for h in history] == ["created", "updated", "cancelled"]


def test_search_and_filter_reservations(alice):
    all_rows = client.get("/api/reservations", headers=alice).json()
    assert len(all_rows) >= 1
    code = all_rows[0]["code"]
    assert [r["code"] for r in client.get("/api/reservations", headers=alice, params={"q": code}).json()] == [code]
    assert all(r["status"] == "cancelled" for r in
               client.get("/api/reservations", headers=alice, params={"status": "cancelled"}).json())
    assert client.get("/api/reservations", headers=alice, params={"status": "bogus"}).status_code == 422
    assert client.get("/api/reservations", headers=alice, params={"from": "not-a-date"}).status_code == 422


def test_reservations_are_private(alice, bob):
    rid = client.get("/api/reservations", headers=alice).json()[0]["id"]
    assert client.get(f"/api/reservations/{rid}", headers=bob).status_code == 404
    assert client.get("/api/reservations/not-an-id", headers=alice).status_code == 422


def test_commit_demo_and_abort_demo(alice):
    c = client.post("/api/tx/commit-demo", headers=alice).json()
    assert c["committed"] and c["probe"]["found"]
    assert c["after"]["reservations"] == c["before"]["reservations"] + 1
    assert c["after"]["slot_booked"] == c["before"]["slot_booked"] + 1

    a = client.post("/api/tx/abort-demo", headers=alice).json()
    actions = [s["action"] for s in a["steps"]]
    assert not a["committed"] and "error 121" in a["error"]
    assert actions.index("INSERT reservations") < actions.index("UPDATE availability") < actions.index("ABORT")
    assert a["before"] == a["after"] and a["probe"]["found"] is False


def test_conflict_audit_is_healthy(alice):
    report = client.get("/api/availability/conflicts", headers=alice).json()
    assert report["healthy"] and report["blocked_attempts"] >= 2


def test_database_connection_failure(monkeypatch):
    bad = MongoClient("mongodb://127.0.0.1:1/", serverSelectionTimeoutMS=300)
    monkeypatch.setattr(booking_db, "_client", bad)
    r = client.get("/api/health")
    assert r.status_code == 503 and r.json()["status"] == "down"
    r = client.get("/api/services")
    assert r.status_code == 503 and "Database unavailable" in r.json()["detail"]
