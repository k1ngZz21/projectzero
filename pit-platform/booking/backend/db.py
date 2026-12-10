"""MongoDB client, collection validators, indexes and slot generation for the Booking API."""
from datetime import date, datetime, timedelta

from pymongo import ASCENDING, DESCENDING, IndexModel, MongoClient
from pymongo.database import Database
from pymongo.errors import CollectionInvalid

from config import settings

_client: MongoClient | None = None


def client() -> MongoClient:
    global _client
    if _client is None:
        _client = MongoClient(settings.mongo_uri, serverSelectionTimeoutMS=3000,
                              connectTimeoutMS=3000, tz_aware=False)
    return _client


def get_database(name: str | None = None) -> Database:
    return client()[name or settings.mongo_db]


INT = ["int", "long"]
NUMBER = ["int", "long", "double", "decimal"]
DATE_STR = r"^\d{4}-\d{2}-\d{2}$"
TIME_STR = r"^([01]\d|2[0-3]):[0-5]\d$"

VALIDATORS: dict[str, dict] = {
    "customers": {"$jsonSchema": {
        "bsonType": "object",
        "required": ["name", "email", "password_hash", "created_at"],
        "properties": {
            "name": {"bsonType": "string", "minLength": 1, "maxLength": 80},
            "email": {"bsonType": "string", "pattern": r"^[^@\s]+@[^@\s]+\.[^@\s]+$"},
            "phone": {"bsonType": ["string", "null"], "maxLength": 30},
            "password_hash": {"bsonType": "string", "minLength": 20},
            "created_at": {"bsonType": "date"},
        }}},
    "services": {"$jsonSchema": {
        "bsonType": "object",
        "required": ["code", "name", "category", "duration_minutes", "price", "capacity_per_slot",
                     "schedule", "active"],
        "properties": {
            "code": {"bsonType": "string", "pattern": r"^[A-Z0-9-]{2,20}$"},
            "name": {"bsonType": "string", "minLength": 1, "maxLength": 80},
            "category": {"bsonType": "string"},
            "description": {"bsonType": "string", "maxLength": 500},
            "duration_minutes": {"bsonType": INT, "minimum": 15, "maximum": 480},
            "price": {"bsonType": NUMBER, "minimum": 0},
            "capacity_per_slot": {"bsonType": INT, "minimum": 1, "maximum": 50},
            "schedule": {"bsonType": "object", "required": ["weekdays", "open", "close"], "properties": {
                "weekdays": {"bsonType": "array", "items": {"bsonType": INT, "minimum": 0, "maximum": 6}},
                "open": {"bsonType": "string", "pattern": TIME_STR},
                "close": {"bsonType": "string", "pattern": TIME_STR}}},
            "active": {"bsonType": "bool"},
        }}},
    # $expr guards the core invariant inside the database itself:
    # a slot can never hold more bookings than its capacity.
    "availability": {
        "$jsonSchema": {
            "bsonType": "object",
            "required": ["service_id", "date", "start", "end", "start_at", "end_at", "capacity", "booked", "status"],
            "properties": {
                "service_id": {"bsonType": "objectId"},
                "date": {"bsonType": "string", "pattern": DATE_STR},
                "start": {"bsonType": "string", "pattern": TIME_STR},
                "end": {"bsonType": "string", "pattern": TIME_STR},
                "start_at": {"bsonType": "date"},
                "end_at": {"bsonType": "date"},
                "capacity": {"bsonType": INT, "minimum": 1},
                "booked": {"bsonType": INT, "minimum": 0},
                "status": {"enum": ["open", "closed"]},
            }},
        "$expr": {"$lte": ["$booked", "$capacity"]},
    },
    "reservations": {"$jsonSchema": {
        "bsonType": "object",
        "required": ["code", "customer_id", "service_id", "slot_id", "service_name", "date", "start", "end",
                     "start_at", "end_at", "seats", "status", "created_at", "updated_at"],
        "properties": {
            "code": {"bsonType": "string", "pattern": r"^BK-[A-Z0-9]{6}$"},
            "customer_id": {"bsonType": "objectId"},
            "service_id": {"bsonType": "objectId"},
            "slot_id": {"bsonType": "objectId"},
            "service_name": {"bsonType": "string"},
            "date": {"bsonType": "string", "pattern": DATE_STR},
            "start": {"bsonType": "string", "pattern": TIME_STR},
            "end": {"bsonType": "string", "pattern": TIME_STR},
            "start_at": {"bsonType": "date"},
            "end_at": {"bsonType": "date"},
            "seats": {"bsonType": INT, "minimum": 1, "maximum": 10},
            "notes": {"bsonType": ["string", "null"], "maxLength": 500},
            "status": {"enum": ["confirmed", "cancelled", "completed"]},
            "created_at": {"bsonType": "date"},
            "updated_at": {"bsonType": "date"},
            "cancelled_at": {"bsonType": ["date", "null"]},
        }}},
    "booking_logs": {"$jsonSchema": {
        "bsonType": "object",
        "required": ["action", "at", "details"],
        "properties": {
            "reservation_id": {"bsonType": ["objectId", "null"]},
            "customer_id": {"bsonType": ["objectId", "null"]},
            "action": {"enum": ["created", "updated", "cancelled", "completed", "conflict_blocked"]},
            "at": {"bsonType": "date"},
            "details": {"bsonType": "object"},
        }}},
}

INDEXES: dict[str, list[IndexModel]] = {
    "customers": [IndexModel([("email", ASCENDING)], unique=True, name="uq_customer_email")],
    "services": [IndexModel([("code", ASCENDING)], unique=True, name="uq_service_code"),
                 IndexModel([("category", ASCENDING), ("active", ASCENDING)], name="ix_service_category")],
    "availability": [
        IndexModel([("service_id", ASCENDING), ("start_at", ASCENDING)], unique=True, name="uq_slot_service_start"),
        IndexModel([("service_id", ASCENDING), ("date", ASCENDING)], name="ix_slot_service_date")],
    "reservations": [
        IndexModel([("code", ASCENDING)], unique=True, name="uq_reservation_code"),
        # A customer can hold only one confirmed booking per slot.
        IndexModel([("customer_id", ASCENDING), ("slot_id", ASCENDING)], unique=True,
                   partialFilterExpression={"status": "confirmed"}, name="uq_active_customer_slot"),
        IndexModel([("customer_id", ASCENDING), ("start_at", ASCENDING)], name="ix_reservation_customer_time"),
        IndexModel([("slot_id", ASCENDING), ("status", ASCENDING)], name="ix_reservation_slot_status"),
        IndexModel([("status", ASCENDING), ("start_at", DESCENDING)], name="ix_reservation_status_time")],
    "booking_logs": [
        IndexModel([("reservation_id", ASCENDING), ("at", ASCENDING)], name="ix_log_reservation"),
        IndexModel([("customer_id", ASCENDING), ("at", DESCENDING)], name="ix_log_customer")],
}


def ensure_schema(db: Database) -> list[str]:
    """Create or update every collection's validator and indexes. Never drops data."""
    notes = []
    existing = set(db.list_collection_names())
    for name, validator in VALIDATORS.items():
        if name in existing:
            db.command("collMod", name, validator=validator, validationLevel="strict", validationAction="error")
            notes.append(f"{name}: validator updated")
        else:
            try:
                db.create_collection(name, validator=validator, validationLevel="strict", validationAction="error")
                notes.append(f"{name}: created with validator")
            except CollectionInvalid:
                db.command("collMod", name, validator=validator)
        db[name].create_indexes(INDEXES[name])
    return notes


def _times(open_: str, close: str, minutes: int):
    start = datetime.strptime(open_, "%H:%M")
    end = datetime.strptime(close, "%H:%M")
    while start + timedelta(minutes=minutes) <= end:
        yield start.time(), (start + timedelta(minutes=minutes)).time()
        start += timedelta(minutes=minutes)


def ensure_slots(db: Database, days: int | None = None, today: date | None = None) -> int:
    """Upsert open availability slots for every active service for the next `days` days.
    Existing slots (and their booked counts) are never modified."""
    days = days or settings.slot_days_ahead
    today = today or date.today()
    created = 0
    for svc in db.services.find({"active": True}):
        sched = svc["schedule"]
        for offset in range(days):
            day = today + timedelta(days=offset)
            if day.weekday() not in sched["weekdays"]:
                continue
            for t_start, t_end in _times(sched["open"], sched["close"], svc["duration_minutes"]):
                start_at = datetime.combine(day, t_start)
                res = db.availability.update_one(
                    {"service_id": svc["_id"], "start_at": start_at},
                    {"$setOnInsert": {
                        "service_id": svc["_id"], "date": day.isoformat(),
                        "start": t_start.strftime("%H:%M"), "end": t_end.strftime("%H:%M"),
                        "start_at": start_at, "end_at": datetime.combine(day, t_end),
                        "capacity": svc["capacity_per_slot"], "booked": 0, "status": "open"}},
                    upsert=True)
                created += 1 if res.upserted_id else 0
    return created
