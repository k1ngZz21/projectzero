"""Reservation writes as MongoDB multi-document transactions, plus the
Smart Availability System (capacity check + customer time-overlap detection).

Create booking:
  start session -> start transaction -> verify slot availability ->
  detect conflicts -> insert reservation -> conditional $inc on the slot ->
  insert booking log -> COMMIT  (any failure: ABORT)
"""
import secrets
import string
import time
from collections import deque
from datetime import datetime, timezone

from bson import ObjectId
from pymongo import ReadPreference
from pymongo.database import Database
from pymongo.errors import OperationFailure, PyMongoError
from pymongo.read_concern import ReadConcern
from pymongo.write_concern import WriteConcern

ACTIVITY_LOG: deque = deque(maxlen=50)
CODE_CHARS = string.ascii_uppercase + string.digits


class BookingError(Exception):
    """A rule violation. status is the HTTP status the API should return."""

    def __init__(self, message: str, status: int = 400, conflicts: list | None = None):
        super().__init__(message)
        self.status = status
        self.conflicts = conflicts or []


class StepLog:
    def __init__(self):
        self.steps: list[dict] = []
        self._t0 = time.perf_counter()

    def __call__(self, action: str, detail: str, status: str = "ok") -> None:
        self.steps.append({"action": action, "detail": detail, "status": status,
                           "ms": round((time.perf_counter() - self._t0) * 1000, 2)})


def _txn_options() -> dict:
    return {"read_concern": ReadConcern("snapshot"), "write_concern": WriteConcern("majority"),
            "read_preference": ReadPreference.PRIMARY}


def new_code() -> str:
    return "BK-" + "".join(secrets.choice(CODE_CHARS) for _ in range(6))


def find_conflicts(db: Database, customer_id: ObjectId, start_at: datetime, end_at: datetime,
                   exclude_id: ObjectId | None = None, session=None) -> list[dict]:
    """Confirmed reservations of this customer whose time range overlaps [start_at, end_at)."""
    query = {"customer_id": customer_id, "status": "confirmed",
             "start_at": {"$lt": end_at}, "end_at": {"$gt": start_at}}
    if exclude_id:
        query["_id"] = {"$ne": exclude_id}
    return list(db.reservations.find(query, {"code": 1, "service_name": 1, "date": 1, "start": 1, "end": 1},
                                     session=session))


def _conflict_summary(conflicts: list[dict]) -> list[dict]:
    return [{"id": str(c["_id"]), "code": c["code"], "service_name": c["service_name"],
             "date": c["date"], "start": c["start"], "end": c["end"]} for c in conflicts]


def _load_open_slot(db, slot_id: ObjectId, seats: int, session, log: StepLog) -> dict:
    slot = db.availability.find_one({"_id": slot_id}, session=session)
    if not slot:
        raise BookingError("That time slot does not exist", 404)
    if slot["status"] != "open":
        raise BookingError("That time slot is closed", 409)
    if slot["start_at"] <= datetime.now():
        raise BookingError("That time slot has already started", 409)
    remaining = slot["capacity"] - slot["booked"]
    if remaining < seats:
        raise BookingError(f"Only {remaining} seat(s) left in this slot (requested {seats})", 409)
    log("VERIFY availability", f"slot {slot['date']} {slot['start']}-{slot['end']}: "
                               f"{slot['booked']}/{slot['capacity']} booked, {remaining} free")
    return slot


def _reserve_seats(db, slot_id: ObjectId, seats: int, session, log: StepLog) -> None:
    # Conditional update: matches only while enough seats remain. Two clients
    # racing for the last seat cannot both succeed: the loser matches 0
    # documents (or hits a WriteConflict) and its transaction aborts.
    res = db.availability.update_one(
        {"_id": slot_id, "status": "open", "$expr": {"$lte": [{"$add": ["$booked", seats]}, "$capacity"]}},
        {"$inc": {"booked": seats}}, session=session)
    if res.modified_count != 1:
        raise BookingError("The slot filled up while you were booking. Pick another time", 409)
    log("UPDATE availability", f"$inc booked +{seats} on slot {slot_id}")


def _release_seats(db, slot_id: ObjectId, seats: int, session, log: StepLog) -> None:
    res = db.availability.update_one({"_id": slot_id, "booked": {"$gte": seats}},
                                     {"$inc": {"booked": -seats}}, session=session)
    if res.modified_count != 1:
        raise BookingError("Availability record is inconsistent; operation cancelled", 500)
    log("UPDATE availability", f"$inc booked -{seats} on slot {slot_id}")


def _record(scenario: str, outcome: str, log: StepLog, **extra) -> None:
    ACTIVITY_LOG.appendleft({"at": datetime.now(timezone.utc).isoformat(), "scenario": scenario,
                             "outcome": outcome, "steps": log.steps, **extra})


def _run(db: Database, scenario: str, body, log: StepLog) -> dict:
    """Run body(session) inside one transaction with explicit commit / abort."""
    with db.client.start_session() as session:
        log("START SESSION", f"logical session {session.session_id['id'].hex()[:8]}…")
        session.start_transaction(**_txn_options())
        log("START TRANSACTION", "readConcern snapshot, writeConcern majority")
        try:
            result = body(session)
            session.commit_transaction()
            log("COMMIT", "All writes became visible atomically")
            _record(scenario, "COMMIT", log, reservation_code=result.get("code"))
            return result
        except (BookingError, PyMongoError) as exc:
            if session.in_transaction:
                session.abort_transaction()
            message = _describe(exc)
            log("ERROR", message, "failed")
            log("ABORT", "Transaction aborted: no reservation, slot count or log entry was saved", "rolled_back")
            _record(scenario, "ABORT", log, error=message)
            if isinstance(exc, BookingError):
                raise
            if isinstance(exc, OperationFailure) and exc.has_error_label("TransientTransactionError"):
                raise BookingError("Another booking changed this slot at the same moment. Try again", 409) from exc
            raise BookingError(message, 500) from exc


def _describe(exc: Exception) -> str:
    if isinstance(exc, OperationFailure) and exc.code == 121:
        return "Document failed collection validation (MongoDB error 121)"
    if isinstance(exc, OperationFailure):
        return f"MongoDB error {exc.code}: {exc.details.get('errmsg', str(exc)) if exc.details else exc}"
    return str(exc)


def create_reservation(db: Database, customer_id: ObjectId, slot_id: ObjectId, seats: int,
                       notes: str | None, scenario: str = "create-booking",
                       inject_failure: bool = False) -> tuple[dict, list[dict]]:
    log = StepLog()
    now = datetime.now().replace(microsecond=0)

    def body(session):
        slot = _load_open_slot(db, slot_id, seats, session, log)
        service = db.services.find_one({"_id": slot["service_id"]}, session=session)
        if not service or not service.get("active"):
            raise BookingError("This service is not available for booking", 409)

        conflicts = find_conflicts(db, customer_id, slot["start_at"], slot["end_at"], session=session)
        if conflicts:
            raise BookingError("You already have a booking that overlaps this time", 409,
                               _conflict_summary(conflicts))
        log("CHECK conflicts", "No overlapping confirmed reservation for this customer")

        doc = {"code": new_code(), "customer_id": customer_id, "service_id": service["_id"],
               "slot_id": slot["_id"], "service_name": service["name"], "date": slot["date"],
               "start": slot["start"], "end": slot["end"], "start_at": slot["start_at"],
               "end_at": slot["end_at"], "seats": seats, "notes": notes, "status": "confirmed",
               "created_at": now, "updated_at": now, "cancelled_at": None}
        doc["_id"] = db.reservations.insert_one(doc, session=session).inserted_id
        log("INSERT reservations", f"reservation {doc['code']} (_id {doc['_id']})")

        _reserve_seats(db, slot["_id"], seats, session, log)

        log_doc = {"reservation_id": doc["_id"], "customer_id": customer_id, "action": "created", "at": now,
                   "details": {"code": doc["code"], "slot_id": slot["_id"], "seats": seats}}
        if inject_failure:
            # Controlled failure for the ABORT demonstration: 'demo_failure' is
            # not an allowed action, so the booking_logs $jsonSchema validator
            # rejects this insert AFTER the reservation and slot were written.
            log_doc["action"] = "demo_failure"
            log("INJECT failure", "booking_logs.action='demo_failure' violates the collection validator", "warn")
        db.booking_logs.insert_one(log_doc, session=session)
        log("INSERT booking_logs", "action 'created'")
        return doc

    try:
        doc = _run(db, scenario, body, log)
    except BookingError as exc:
        if exc.conflicts:
            _log_blocked(db, customer_id, slot_id, exc)
        exc.steps = log.steps  # type: ignore[attr-defined]
        raise
    return doc, log.steps


def _log_blocked(db: Database, customer_id: ObjectId, slot_id: ObjectId, exc: BookingError) -> None:
    """Record a blocked double booking outside the aborted transaction."""
    try:
        db.booking_logs.insert_one({"reservation_id": None, "customer_id": customer_id,
                                    "action": "conflict_blocked", "at": datetime.now().replace(microsecond=0),
                                    "details": {"slot_id": slot_id, "reason": str(exc),
                                                "conflicting_codes": [c["code"] for c in exc.conflicts]}})
    except PyMongoError:
        pass


def reschedule_reservation(db: Database, reservation: dict, new_slot_id: ObjectId | None, seats: int | None,
                           notes: str | None, notes_set: bool) -> tuple[dict, list[dict]]:
    log = StepLog()
    now = datetime.now().replace(microsecond=0)
    target_slot = new_slot_id or reservation["slot_id"]
    new_seats = seats or reservation["seats"]

    def body(session):
        current = db.reservations.find_one({"_id": reservation["_id"], "status": "confirmed"}, session=session)
        if not current:
            raise BookingError("Only confirmed reservations can be changed", 409)
        if current["start_at"] <= datetime.now():
            raise BookingError("This reservation has already started", 409)
        changes: dict = {"updated_at": now}
        moving = target_slot != current["slot_id"]
        if moving or new_seats != current["seats"]:
            # Release the old seats first so a same-slot seat change is checked correctly.
            _release_seats(db, current["slot_id"], current["seats"], session, log)
            slot = _load_open_slot(db, target_slot, new_seats, session, log)
            if slot["service_id"] != current["service_id"]:
                raise BookingError("You can only move a booking to a slot of the same service", 400)
            conflicts = find_conflicts(db, current["customer_id"], slot["start_at"], slot["end_at"],
                                       exclude_id=current["_id"], session=session)
            if conflicts:
                raise BookingError("The new time overlaps another of your bookings", 409,
                                   _conflict_summary(conflicts))
            log("CHECK conflicts", "No overlap at the new time")
            _reserve_seats(db, slot["_id"], new_seats, session, log)
            changes.update({"slot_id": slot["_id"], "date": slot["date"], "start": slot["start"],
                            "end": slot["end"], "start_at": slot["start_at"], "end_at": slot["end_at"],
                            "seats": new_seats})
        if notes_set:
            changes["notes"] = notes
        db.reservations.update_one({"_id": current["_id"]}, {"$set": changes}, session=session)
        log("UPDATE reservations", f"{current['code']}: {', '.join(k for k in changes if k != 'updated_at') or 'touched'}")
        db.booking_logs.insert_one({"reservation_id": current["_id"], "customer_id": current["customer_id"],
                                    "action": "updated", "at": now,
                                    "details": {"from": {"date": current["date"], "start": current["start"],
                                                         "seats": current["seats"]},
                                                "to": {"date": changes.get("date", current["date"]),
                                                       "start": changes.get("start", current["start"]),
                                                       "seats": changes.get("seats", current["seats"])}}},
                                   session=session)
        log("INSERT booking_logs", "action 'updated'")
        return {"code": current["code"]}

    _run(db, "update-booking", body, log)
    return db.reservations.find_one({"_id": reservation["_id"]}), log.steps


def cancel_reservation(db: Database, reservation: dict, reason: str | None) -> tuple[dict, list[dict]]:
    log = StepLog()
    now = datetime.now().replace(microsecond=0)

    def body(session):
        res = db.reservations.update_one(
            {"_id": reservation["_id"], "status": "confirmed"},
            {"$set": {"status": "cancelled", "cancelled_at": now, "updated_at": now}}, session=session)
        if res.modified_count != 1:
            raise BookingError("Only confirmed reservations can be cancelled", 409)
        log("UPDATE reservations", f"{reservation['code']} status -> cancelled")
        _release_seats(db, reservation["slot_id"], reservation["seats"], session, log)
        db.booking_logs.insert_one({"reservation_id": reservation["_id"], "customer_id": reservation["customer_id"],
                                    "action": "cancelled", "at": now, "details": {"reason": reason or ""}},
                                   session=session)
        log("INSERT booking_logs", "action 'cancelled'")
        return {"code": reservation["code"]}

    _run(db, "cancel-booking", body, log)
    return db.reservations.find_one({"_id": reservation["_id"]}), log.steps


def scan_conflicts(db: Database) -> dict:
    """Integrity audit used by the Conflicts page.

    1. Slots whose stored 'booked' differs from the sum of confirmed seats.
    2. Slots holding more seats than their capacity.
    3. Customers holding two confirmed reservations that overlap in time.
    """
    # Confirmed and completed bookings both occupy seats; cancelled ones release them.
    seat_totals = {r["_id"]: r["seats"] for r in db.reservations.aggregate([
        {"$match": {"status": {"$in": ["confirmed", "completed"]}}},
        {"$group": {"_id": "$slot_id", "seats": {"$sum": "$seats"}}}])}
    mismatched, overbooked = [], []
    for slot in db.availability.find({"$or": [{"booked": {"$gt": 0}}, {"_id": {"$in": list(seat_totals)}}]}):
        actual = seat_totals.get(slot["_id"], 0)
        if actual != slot["booked"]:
            mismatched.append({"slot_id": str(slot["_id"]), "date": slot["date"], "start": slot["start"],
                               "stored_booked": slot["booked"], "actual_seats": actual})
        if actual > slot["capacity"]:
            overbooked.append({"slot_id": str(slot["_id"]), "date": slot["date"], "start": slot["start"],
                               "capacity": slot["capacity"], "actual_seats": actual})
    overlaps = list(db.reservations.aggregate([
        {"$match": {"status": "confirmed"}},
        {"$lookup": {"from": "reservations", "let": {"cid": "$customer_id", "s": "$start_at", "e": "$end_at",
                                                     "me": "$_id"},
                     "pipeline": [{"$match": {"$expr": {"$and": [
                         {"$eq": ["$customer_id", "$$cid"]}, {"$eq": ["$status", "confirmed"]},
                         {"$lt": ["$start_at", "$$e"]}, {"$gt": ["$end_at", "$$s"]},
                         {"$gt": ["$_id", "$$me"]}]}}}],
                     "as": "clashes"}},
        {"$match": {"clashes.0": {"$exists": True}}},
        {"$project": {"code": 1, "date": 1, "start": 1, "service_name": 1, "customer_id": 1,
                      "clashes": {"code": 1, "service_name": 1, "start": 1}}}]))
    for o in overlaps:
        o["_id"] = str(o["_id"])
        o["customer_id"] = str(o["customer_id"])
        for c in o["clashes"]:
            c["_id"] = str(c["_id"])
    blocked = db.booking_logs.count_documents({"action": "conflict_blocked"})
    recent_blocked = list(db.booking_logs.find({"action": "conflict_blocked"}).sort("at", -1).limit(10))
    return {"mismatched_slots": mismatched, "overbooked_slots": overbooked, "customer_overlaps": overlaps,
            "blocked_attempts": blocked, "recent_blocked": recent_blocked,
            "healthy": not (mismatched or overbooked or overlaps)}
