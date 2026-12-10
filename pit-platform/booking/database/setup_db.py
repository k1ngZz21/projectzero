"""Create the Booking MongoDB collections (validators + indexes), slots and demo data.

Usage (from the pit-platform folder):
    .venv\\Scripts\\python booking\\database\\setup_db.py            # schema + demo data
    .venv\\Scripts\\python booking\\database\\setup_db.py --no-seed  # schema only

Requires MongoDB running as a replica set (transactions). Touches only the
booking_db and booking_test databases and never deletes documents.
"""
import os
import secrets
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parent / "backend"
ENV_FILE = BACKEND / ".env"
sys.path.insert(0, str(BACKEND))


def write_env() -> None:
    values = {}
    if ENV_FILE.exists():
        for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.startswith("#"):
                k, v = line.split("=", 1)
                values[k.strip()] = v.strip()
    values.setdefault("BOOKING_MONGO_URI", os.getenv("BOOKING_MONGO_URI",
                                                     "mongodb://127.0.0.1:27017/?replicaSet=rs0"))
    values.setdefault("BOOKING_MONGO_DB", "booking_db")
    values.setdefault("BOOKING_TOKEN_SECRET", secrets.token_urlsafe(48))
    ENV_FILE.write_text("# Written by booking/database/setup_db.py. Test project: committed on purpose, dummy values only.\n" +
                        "".join(f"{k}={v}\n" for k, v in values.items()), encoding="utf-8")
    for k, v in values.items():
        os.environ.setdefault(k, v)


SERVICES = [
    {"code": "STUDIO-A", "name": "Recording Studio A", "category": "Studio",
     "description": "Treated live room with a 24-channel desk. Engineer on site.",
     "duration_minutes": 120, "price": 1800, "capacity_per_slot": 1,
     "schedule": {"weekdays": [0, 1, 2, 3, 4, 5], "open": "09:00", "close": "21:00"}},
    {"code": "MEET-6", "name": "Meeting Room (6 seats)", "category": "Workspace",
     "description": "Screen, whiteboard and video-call kit. Book per seat for co-working sessions.",
     "duration_minutes": 60, "price": 250, "capacity_per_slot": 6,
     "schedule": {"weekdays": [0, 1, 2, 3, 4], "open": "08:00", "close": "18:00"}},
    {"code": "CONSULT", "name": "Business Consultation", "category": "Consulting",
     "description": "One-to-one session on permits, tax registration and bookkeeping.",
     "duration_minutes": 45, "price": 1200, "capacity_per_slot": 1,
     "schedule": {"weekdays": [0, 2, 4], "open": "10:00", "close": "16:00"}},
    {"code": "PHOTO", "name": "Photo Studio Session", "category": "Studio",
     "description": "Cyclorama wall, 3-light kit and backdrops. Up to 4 people per booking slot.",
     "duration_minutes": 90, "price": 1500, "capacity_per_slot": 4,
     "schedule": {"weekdays": [1, 2, 3, 4, 5, 6], "open": "10:00", "close": "19:00"}},
    {"code": "WORKSHOP", "name": "Pottery Workshop", "category": "Classes",
     "description": "Hands-on wheel class. Clay and firing included.",
     "duration_minutes": 180, "price": 950, "capacity_per_slot": 8,
     "schedule": {"weekdays": [5, 6], "open": "09:00", "close": "18:00"}},
]

DEMO_CUSTOMERS = [("Maria Dela Cruz", "maria@example.com", "+63 917 555 0101"),
                  ("Jose Rizal Tan", "jose@example.com", "+63 917 555 0102")]
DEMO_PASSWORD = "password123"


def main() -> None:
    write_env()
    import db as booking_db  # noqa: E402
    from pymongo.errors import PyMongoError

    client = booking_db.client()
    try:
        hello = client.admin.command("hello")
    except PyMongoError as exc:
        sys.exit(f"Cannot reach MongoDB: {exc}")
    if not hello.get("setName"):
        sys.exit("MongoDB is not a replica set. Transactions need one: see README section 'MongoDB replica set'.")
    print(f"Connected to MongoDB {client.server_info()['version']}, replica set '{hello['setName']}'")

    for name in ("booking_db", "booking_test"):
        database = client[name]
        for note in booking_db.ensure_schema(database):
            print(f"  {name}.{note}")
    if "--no-seed" not in sys.argv:
        seed(client["booking_db"])


def seed(database) -> None:
    import booking_tx
    import db as booking_db
    from security import hash_password

    for svc in SERVICES:
        database.services.update_one({"code": svc["code"]}, {"$setOnInsert": {**svc, "active": True}}, upsert=True)
    print(f"  services: {database.services.count_documents({})}")
    # Past two weeks (for history) plus the configured days ahead.
    past = booking_db.ensure_slots(database, days=14, today=date.today() - timedelta(days=14))
    future = booking_db.ensure_slots(database)
    print(f"  availability slots added: {past + future} (total {database.availability.count_documents({})})")

    if database.customers.count_documents({}):
        print("  customers already present: demo reservations not inserted")
        return
    pw = hash_password(DEMO_PASSWORD)
    ids = []
    for name, email, phone in DEMO_CUSTOMERS:
        ids.append(database.customers.insert_one({"name": name, "email": email, "phone": phone,
                                                  "password_hash": pw,
                                                  "created_at": datetime.now().replace(microsecond=0)}).inserted_id)
    maria, jose = ids

    # Completed history: past slots, written in one transaction per booking.
    now = datetime.now().replace(microsecond=0)
    past_slots = list(database.availability.find({"start_at": {"$lt": now - timedelta(days=1)}})
                      .sort("start_at", -1).limit(40))
    taken = set()
    for i, slot in enumerate(past_slots[::9][:3]):
        svc = database.services.find_one({"_id": slot["service_id"]})
        with database.client.start_session() as s, s.start_transaction():
            rid = database.reservations.insert_one({
                "code": booking_tx.new_code(), "customer_id": maria, "service_id": svc["_id"], "slot_id": slot["_id"],
                "service_name": svc["name"], "date": slot["date"], "start": slot["start"], "end": slot["end"],
                "start_at": slot["start_at"], "end_at": slot["end_at"], "seats": 1, "notes": None,
                "status": "completed", "created_at": slot["start_at"] - timedelta(days=3),
                "updated_at": slot["end_at"], "cancelled_at": None}, session=s).inserted_id
            database.availability.update_one({"_id": slot["_id"]}, {"$inc": {"booked": 1}}, session=s)
            database.booking_logs.insert_many([
                {"reservation_id": rid, "customer_id": maria, "action": "created",
                 "at": slot["start_at"] - timedelta(days=3), "details": {"seeded": True}},
                {"reservation_id": rid, "customer_id": maria, "action": "completed", "at": slot["end_at"],
                 "details": {"seeded": True}}], session=s)
        taken.add(slot["_id"])

    # Upcoming bookings through the real transactional path.
    upcoming = database.availability.find({"start_at": {"$gt": now + timedelta(days=1)}}).sort("start_at", 1)
    made = 0
    for slot in upcoming:
        if made >= 4:
            break
        who = maria if made % 2 == 0 else jose
        try:
            booking_tx.create_reservation(database, who, slot["_id"], 1, "Seeded demo booking", scenario="seed")
            made += 1
        except booking_tx.BookingError:
            continue
    print(f"  seeded 2 customers (password '{DEMO_PASSWORD}'), {len(taken)} past + {made} upcoming reservations")


if __name__ == "__main__":
    main()
