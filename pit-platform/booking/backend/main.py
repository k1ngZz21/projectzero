"""Booking API: FastAPI + MongoDB (replica set). Port 8102.

Run:  uvicorn main:app --port 8102   (from booking/backend)
"""
import re
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta

from bson import ObjectId
from bson.errors import InvalidId
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator
from pymongo.errors import DuplicateKeyError, PyMongoError, ServerSelectionTimeoutError

import booking_tx as btx
from config import settings
from db import ensure_slots, get_database
from security import hash_password, issue_token, read_token, verify_password


@asynccontextmanager
async def lifespan(_: FastAPI):
    # Keep the calendar populated: add any missing future slots on start-up.
    try:
        ensure_slots(get_database())
    except PyMongoError:
        pass  # the API still starts; /api/health reports the database as down
    yield


app = FastAPI(title="Booking API (MongoDB)", version="1.0.0", lifespan=lifespan,
              description="Customers, services, availability and reservations stored in MongoDB.")
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins,
                   allow_methods=["*"], allow_headers=["*"])

EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
STATUSES = ("confirmed", "cancelled", "completed")


# --------------------------------------------------------------------------- helpers
def clean(value):
    """ObjectId -> str, datetime -> ISO string, recursively."""
    if isinstance(value, ObjectId):
        return str(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, dict):
        return {("id" if k == "_id" else k): clean(v) for k, v in value.items() if k != "password_hash"}
    if isinstance(value, list):
        return [clean(v) for v in value]
    return value


def oid(value: str, what: str = "id") -> ObjectId:
    try:
        return ObjectId(value)
    except (InvalidId, TypeError):
        raise HTTPException(422, f"{what}: not a valid id")


def get_db():
    return get_database()


@app.exception_handler(ServerSelectionTimeoutError)
async def db_unavailable(_: Request, exc: ServerSelectionTimeoutError):
    return JSONResponse(status_code=503, content={"detail": "Database unavailable: cannot reach MongoDB"})


@app.exception_handler(btx.BookingError)
async def booking_error(_: Request, exc: btx.BookingError):
    return JSONResponse(status_code=exc.status, content={
        "detail": str(exc), "conflicts": exc.conflicts, "steps": getattr(exc, "steps", [])})


@app.exception_handler(RequestValidationError)
async def invalid_input(_: Request, exc: RequestValidationError):
    problems = []
    for err in exc.errors():
        field = ".".join(str(p) for p in err["loc"] if p != "body")
        problems.append(f"{field}: {err['msg']}" if field else err["msg"])
    return JSONResponse(status_code=422, content={"detail": "; ".join(problems)})


# --------------------------------------------------------------------------- models
class RegisterIn(BaseModel):
    name: str = Field(min_length=1, max_length=80)
    email: str = Field(max_length=120)
    phone: str | None = Field(default=None, max_length=30)
    password: str = Field(min_length=8, max_length=128)

    @field_validator("email")
    @classmethod
    def check_email(cls, v: str) -> str:
        if not EMAIL_RE.match(v):
            raise ValueError("must be a valid email address")
        return v.lower()

    @field_validator("name")
    @classmethod
    def check_name(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("cannot be blank")
        return v.strip()


class LoginIn(BaseModel):
    email: str = Field(min_length=3, max_length=120)
    password: str = Field(min_length=1, max_length=128)


class ReservationIn(BaseModel):
    slot_id: str
    seats: int = Field(default=1, ge=1, le=10)
    notes: str | None = Field(default=None, max_length=500)


class ReservationPatch(BaseModel):
    slot_id: str | None = None
    seats: int | None = Field(default=None, ge=1, le=10)
    notes: str | None = Field(default=None, max_length=500)


class CancelIn(BaseModel):
    reason: str | None = Field(default=None, max_length=200)


class TxDemoIn(BaseModel):
    slot_id: str | None = None


# --------------------------------------------------------------------------- auth
def current_customer(authorization: str | None = Header(default=None), db=Depends(get_db)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign in required")
    customer_id = read_token(authorization[7:])
    if customer_id is None:
        raise HTTPException(401, "Session expired or invalid. Sign in again")
    try:
        customer = db.customers.find_one({"_id": ObjectId(customer_id)}, {"password_hash": 0})
    except InvalidId:
        customer = None
    if not customer:
        raise HTTPException(401, "Account no longer exists")
    return customer


def optional_customer(authorization: str | None = Header(default=None), db=Depends(get_db)) -> dict | None:
    if not authorization:
        return None
    try:
        return current_customer(authorization, db)
    except HTTPException:
        return None


# --------------------------------------------------------------------------- system
@app.get("/api/health", tags=["system"])
def health(db=Depends(get_db)):
    try:
        info = db.client.admin.command("hello")
        version = db.client.server_info()["version"]
    except PyMongoError as exc:
        return JSONResponse(status_code=503, content={"status": "down", "database": "mongodb", "detail": str(exc)[:200]})
    return {"status": "ok", "service": "booking-api", "database": "mongodb", "server_version": version,
            "replica_set": info.get("setName"), "transactions_supported": bool(info.get("setName")),
            "schema": db.name}


# --------------------------------------------------------------------------- customers
@app.post("/api/auth/register", status_code=201, tags=["customers"])
def register(body: RegisterIn, db=Depends(get_db)):
    doc = {"name": body.name, "email": body.email, "phone": body.phone,
           "password_hash": hash_password(body.password), "created_at": datetime.now().replace(microsecond=0)}
    try:
        doc["_id"] = db.customers.insert_one(doc).inserted_id
    except DuplicateKeyError:
        raise HTTPException(409, "That email is already registered")
    return {"token": issue_token(str(doc["_id"])), "customer": clean(doc)}


@app.post("/api/auth/login", tags=["customers"])
def login(body: LoginIn, db=Depends(get_db)):
    customer = db.customers.find_one({"email": body.email.lower()})
    if not customer or not verify_password(body.password, customer["password_hash"]):
        raise HTTPException(401, "Wrong email or password")
    return {"token": issue_token(str(customer["_id"])), "customer": clean(customer)}


@app.get("/api/customers/me", tags=["customers"])
def me(customer=Depends(current_customer), db=Depends(get_db)):
    stats = {s["_id"]: s["n"] for s in db.reservations.aggregate([
        {"$match": {"customer_id": customer["_id"]}}, {"$group": {"_id": "$status", "n": {"$sum": 1}}}])}
    upcoming = db.reservations.count_documents({"customer_id": customer["_id"], "status": "confirmed",
                                                "start_at": {"$gt": datetime.now()}})
    return {**clean(customer), "stats": {**{s: stats.get(s, 0) for s in STATUSES}, "upcoming": upcoming}}


# --------------------------------------------------------------------------- services & availability
@app.get("/api/services", tags=["services"])
def list_services(category: str | None = None, q: str | None = Query(default=None, max_length=80),
                  db=Depends(get_db)):
    query: dict = {"active": True}
    if category:
        query["category"] = category
    if q:
        query["name"] = {"$regex": re.escape(q), "$options": "i"}
    services = list(db.services.find(query).sort([("category", 1), ("name", 1)]))
    today = date.today().isoformat()
    free = {r["_id"]: r for r in db.availability.aggregate([
        {"$match": {"status": "open", "date": {"$gte": today}, "start_at": {"$gt": datetime.now()},
                    "$expr": {"$lt": ["$booked", "$capacity"]}}},
        {"$sort": {"start_at": 1}},
        {"$group": {"_id": "$service_id", "open_slots": {"$sum": 1}, "next_date": {"$first": "$date"},
                    "next_start": {"$first": "$start"}}}])}
    out = []
    for s in services:
        info = free.get(s["_id"], {})
        out.append({**clean(s), "open_slots": info.get("open_slots", 0),
                    "next_available": f"{info['next_date']} {info['next_start']}" if info else None})
    return out


@app.get("/api/services/{service_id}", tags=["services"])
def get_service(service_id: str, db=Depends(get_db)):
    svc = db.services.find_one({"_id": oid(service_id, "service_id")})
    if not svc:
        raise HTTPException(404, "Service not found")
    return clean(svc)


@app.get("/api/services/{service_id}/calendar", tags=["availability"])
def service_calendar(service_id: str, month: str = Query(pattern=r"^\d{4}-\d{2}$"), db=Depends(get_db)):
    sid = oid(service_id, "service_id")
    if not db.services.find_one({"_id": sid}):
        raise HTTPException(404, "Service not found")
    rows = db.availability.aggregate([
        {"$match": {"service_id": sid, "date": {"$regex": f"^{month}-"}, "status": "open"}},
        {"$group": {"_id": "$date", "slots": {"$sum": 1},
                    "free_slots": {"$sum": {"$cond": [{"$and": [{"$lt": ["$booked", "$capacity"]},
                                                                {"$gt": ["$start_at", datetime.now()]}]}, 1, 0]}},
                    "free_seats": {"$sum": {"$cond": [{"$gt": ["$start_at", datetime.now()]},
                                                      {"$subtract": ["$capacity", "$booked"]}, 0]}}}},
        {"$sort": {"_id": 1}}])
    return [{"date": r["_id"], "slots": r["slots"], "free_slots": r["free_slots"], "free_seats": r["free_seats"]}
            for r in rows]


@app.get("/api/services/{service_id}/availability", tags=["availability"])
def service_slots(service_id: str, day: str = Query(alias="date", pattern=r"^\d{4}-\d{2}-\d{2}$"),
                  customer=Depends(optional_customer), db=Depends(get_db)):
    sid = oid(service_id, "service_id")
    slots = list(db.availability.find({"service_id": sid, "date": day}).sort("start_at", 1))
    now = datetime.now()
    mine = []
    if customer and slots:
        mine = list(db.reservations.find({"customer_id": customer["_id"], "status": "confirmed",
                                          "start_at": {"$lt": slots[-1]["end_at"]},
                                          "end_at": {"$gt": slots[0]["start_at"]}}))
    out = []
    for s in slots:
        clash = [m for m in mine if m["start_at"] < s["end_at"] and m["end_at"] > s["start_at"]]
        remaining = s["capacity"] - s["booked"]
        state = ("past" if s["start_at"] <= now else "closed" if s["status"] != "open"
                 else "full" if remaining <= 0 else "available")
        out.append({**clean(s), "remaining": remaining, "state": state,
                    "booked_by_me": any(m["slot_id"] == s["_id"] for m in clash),
                    "conflicts": [{"code": m["code"], "service_name": m["service_name"],
                                   "start": m["start"], "end": m["end"]} for m in clash]})
    return out


@app.get("/api/availability/check", tags=["availability"])
def check_slot(slot_id: str, seats: int = Query(default=1, ge=1, le=10),
               customer=Depends(current_customer), db=Depends(get_db)):
    slot = db.availability.find_one({"_id": oid(slot_id, "slot_id")})
    if not slot:
        raise HTTPException(404, "Slot not found")
    remaining = slot["capacity"] - slot["booked"]
    conflicts = btx.find_conflicts(db, customer["_id"], slot["start_at"], slot["end_at"])
    reasons = []
    if slot["start_at"] <= datetime.now():
        reasons.append("slot has already started")
    if slot["status"] != "open":
        reasons.append("slot is closed")
    if remaining < seats:
        reasons.append(f"only {remaining} seat(s) left")
    if conflicts:
        reasons.append("overlaps your booking " + ", ".join(c["code"] for c in conflicts))
    return {"bookable": not reasons, "remaining": remaining, "reasons": reasons,
            "conflicts": btx._conflict_summary(conflicts)}


@app.get("/api/availability/conflicts", tags=["availability"])
def conflicts_report(_=Depends(current_customer), db=Depends(get_db)):
    return clean(btx.scan_conflicts(db))


# --------------------------------------------------------------------------- reservations
def _own_reservation(db, reservation_id: str, customer: dict) -> dict:
    res = db.reservations.find_one({"_id": oid(reservation_id, "reservation_id"), "customer_id": customer["_id"]})
    if not res:
        raise HTTPException(404, "Reservation not found")
    return res


@app.get("/api/reservations", tags=["reservations"])
def list_reservations(status: str | None = None, service_id: str | None = None,
                      q: str | None = Query(default=None, max_length=60),
                      date_from: str | None = Query(default=None, alias="from", pattern=r"^\d{4}-\d{2}-\d{2}$"),
                      date_to: str | None = Query(default=None, alias="to", pattern=r"^\d{4}-\d{2}-\d{2}$"),
                      when: str | None = Query(default=None, pattern="^(upcoming|past)$"),
                      sort: str = Query(default="date_desc", pattern="^(date_asc|date_desc|created_desc)$"),
                      customer=Depends(current_customer), db=Depends(get_db)):
    query: dict = {"customer_id": customer["_id"]}
    if status:
        if status not in STATUSES:
            raise HTTPException(422, "status: must be confirmed, cancelled or completed")
        query["status"] = status
    if service_id:
        query["service_id"] = oid(service_id, "service_id")
    if q:
        rx = {"$regex": re.escape(q), "$options": "i"}
        query["$or"] = [{"code": rx}, {"service_name": rx}, {"notes": rx}]
    if date_from or date_to:
        query["date"] = {**({"$gte": date_from} if date_from else {}), **({"$lte": date_to} if date_to else {})}
    if when == "upcoming":
        query["start_at"] = {"$gt": datetime.now()}
    elif when == "past":
        query["start_at"] = {"$lte": datetime.now()}
    order = {"date_asc": [("start_at", 1)], "date_desc": [("start_at", -1)], "created_desc": [("created_at", -1)]}[sort]
    return clean(list(db.reservations.find(query).sort(order).limit(200)))


@app.post("/api/reservations", status_code=201, tags=["reservations"])
def create_reservation(body: ReservationIn, customer=Depends(current_customer), db=Depends(get_db)):
    doc, steps = btx.create_reservation(db, customer["_id"], oid(body.slot_id, "slot_id"), body.seats,
                                        (body.notes or "").strip() or None)
    return {**clean(doc), "confirmation": _confirmation(doc, customer), "transaction": steps}


def _confirmation(doc: dict, customer: dict) -> dict:
    return {"code": doc["code"], "customer": customer["name"], "service": doc["service_name"],
            "date": doc["date"], "time": f"{doc['start']}-{doc['end']}", "seats": doc["seats"],
            "status": doc["status"]}


@app.get("/api/reservations/{reservation_id}", tags=["reservations"])
def get_reservation(reservation_id: str, customer=Depends(current_customer), db=Depends(get_db)):
    res = _own_reservation(db, reservation_id, customer)
    history = list(db.booking_logs.find({"reservation_id": res["_id"]}).sort("at", 1))
    service = db.services.find_one({"_id": res["service_id"]}, {"name": 1, "category": 1, "price": 1,
                                                                  "duration_minutes": 1})
    return {**clean(res), "service": clean(service), "history": clean(history),
            "confirmation": _confirmation(res, customer)}


@app.patch("/api/reservations/{reservation_id}", tags=["reservations"])
def update_reservation(reservation_id: str, body: ReservationPatch, customer=Depends(current_customer),
                       db=Depends(get_db)):
    res = _own_reservation(db, reservation_id, customer)
    fields = body.model_fields_set
    if not fields:
        raise HTTPException(422, "Nothing to change")
    new_slot = oid(body.slot_id, "slot_id") if body.slot_id else None
    notes = (body.notes or "").strip() or None
    updated, steps = btx.reschedule_reservation(db, res, new_slot, body.seats, notes, "notes" in fields)
    return {**clean(updated), "transaction": steps}


@app.post("/api/reservations/{reservation_id}/cancel", tags=["reservations"])
def cancel(reservation_id: str, body: CancelIn | None = None, customer=Depends(current_customer),
           db=Depends(get_db)):
    res = _own_reservation(db, reservation_id, customer)
    updated, steps = btx.cancel_reservation(db, res, body.reason if body else None)
    return {**clean(updated), "transaction": steps}


@app.get("/api/booking-logs", tags=["reservations"])
def my_logs(customer=Depends(current_customer), db=Depends(get_db),
            limit: int = Query(default=50, ge=1, le=200)):
    return clean(list(db.booking_logs.find({"customer_id": customer["_id"]}).sort("at", -1).limit(limit)))


# --------------------------------------------------------------------------- transaction demo
def _snapshot(db, slot_id: ObjectId | None) -> dict:
    slot = db.availability.find_one({"_id": slot_id}) if slot_id else None
    return {"reservations": db.reservations.count_documents({}),
            "confirmed_reservations": db.reservations.count_documents({"status": "confirmed"}),
            "booking_logs": db.booking_logs.count_documents({}),
            "slot_booked": slot["booked"] if slot else None,
            "slot_capacity": slot["capacity"] if slot else None}


def _demo_slot(db, customer: dict, requested: str | None) -> dict:
    if requested:
        slot = db.availability.find_one({"_id": oid(requested, "slot_id")})
        if not slot:
            raise HTTPException(404, "Slot not found")
        return slot
    now = datetime.now()
    for slot in db.availability.find({"status": "open", "start_at": {"$gt": now + timedelta(hours=1)},
                                      "$expr": {"$lt": ["$booked", "$capacity"]}}).sort("start_at", 1).limit(300):
        if not btx.find_conflicts(db, customer["_id"], slot["start_at"], slot["end_at"]):
            return slot
    raise HTTPException(409, "No free slot without a conflict was found for the demo")


@app.get("/api/tx/state", tags=["transactions"])
def tx_state(slot_id: str | None = None, customer=Depends(current_customer), db=Depends(get_db)):
    slot = _demo_slot(db, customer, slot_id)
    service = db.services.find_one({"_id": slot["service_id"]}, {"name": 1})
    return {"slot": {**clean(slot), "service_name": service["name"] if service else "?"},
            "snapshot": _snapshot(db, slot["_id"])}


@app.get("/api/tx/log", tags=["transactions"])
def tx_log(_=Depends(current_customer)):
    return list(btx.ACTIVITY_LOG)


def _demo(db, customer: dict, body: TxDemoIn | None, fail: bool) -> dict:
    slot = _demo_slot(db, customer, body.slot_id if body else None)
    before = _snapshot(db, slot["_id"])
    try:
        doc, steps = btx.create_reservation(db, customer["_id"], slot["_id"], 1,
                                            "Created by the transaction demo",
                                            scenario="abort-demo" if fail else "commit-demo", inject_failure=fail)
        outcome = {"committed": True, "reservation_id": str(doc["_id"]), "code": doc["code"], "error": None}
    except btx.BookingError as exc:
        steps = getattr(exc, "steps", [])
        outcome = {"committed": False, "reservation_id": None, "code": None, "error": str(exc)}
    after = _snapshot(db, slot["_id"])
    inserted = next((s["detail"] for s in steps if s["action"] == "INSERT reservations"), None)
    probe_code = inserted.split()[1] if inserted else None
    found = db.reservations.find_one({"code": probe_code}) if probe_code else None
    return {**outcome, "steps": steps, "before": before, "after": after,
            "slot": {"id": str(slot["_id"]), "date": slot["date"], "start": slot["start"]},
            "probe": {"query": f"db.reservations.findOne({{code: '{probe_code}'}})", "found": found is not None,
                      "code": probe_code}}


@app.post("/api/tx/commit-demo", tags=["transactions"])
def tx_commit_demo(body: TxDemoIn | None = None, customer=Depends(current_customer), db=Depends(get_db)):
    return _demo(db, customer, body, fail=False)


@app.post("/api/tx/abort-demo", tags=["transactions"])
def tx_abort_demo(body: TxDemoIn | None = None, customer=Depends(current_customer), db=Depends(get_db)):
    return _demo(db, customer, body, fail=True)
