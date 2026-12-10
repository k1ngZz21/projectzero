# 3. Booking document structure (MongoDB, `booking_db`)

Source of truth: `VALIDATORS` and `INDEXES` in [booking/backend/db.py](../../booking/backend/db.py). Every collection has a `$jsonSchema` validator with `validationLevel: strict` and `validationAction: error`.

```mermaid
erDiagram
    customers ||--o{ reservations : "customer_id"
    services ||--o{ availability : "service_id"
    services ||--o{ reservations : "service_id"
    availability ||--o{ reservations : "slot_id"
    reservations ||--o{ booking_logs : "reservation_id"
    customers ||--o{ booking_logs : "customer_id"

    customers {
        ObjectId oid PK "_id"
        string name "1..80"
        string email "unique, pattern"
        string phone "optional"
        string password_hash "bcrypt"
        date created_at
    }
    services {
        ObjectId oid PK "_id"
        string code "unique, ^[A-Z0-9-]{2,20}$"
        string name
        string category
        string description
        int duration_minutes "15..480"
        number price ">= 0"
        int capacity_per_slot "1..50"
        object schedule "weekdays[0..6], open HH:MM, close HH:MM"
        bool active
    }
    availability {
        ObjectId oid PK "_id"
        ObjectId service_id
        string date "YYYY-MM-DD"
        string start "HH:MM"
        string end "HH:MM"
        date start_at "unique with service_id"
        date end_at
        int capacity
        int booked "0..capacity ($expr)"
        string status "open|closed"
    }
    reservations {
        ObjectId oid PK "_id"
        string code "unique, BK-XXXXXX"
        ObjectId customer_id
        ObjectId service_id
        ObjectId slot_id
        string service_name "snapshot"
        string date
        string start
        string end
        date start_at
        date end_at
        int seats "1..10"
        string notes
        string status "confirmed|cancelled|completed"
        date created_at
        date updated_at
        date cancelled_at
    }
    booking_logs {
        ObjectId oid PK "_id"
        ObjectId reservation_id "null for blocked attempts"
        ObjectId customer_id
        string action "created|updated|cancelled|completed|conflict_blocked"
        date at
        object details
    }
```

## Example documents

```json
// availability
{ "_id": ObjectId("..."), "service_id": ObjectId("..."), "date": "2026-12-12",
  "start": "10:00", "end": "11:30", "start_at": ISODate("2026-12-12T10:00:00"),
  "end_at": ISODate("2026-12-12T11:30:00"), "capacity": 4, "booked": 1, "status": "open" }

// reservations
{ "_id": ObjectId("..."), "code": "BK-NQ7O0W", "customer_id": ObjectId("..."),
  "service_id": ObjectId("..."), "slot_id": ObjectId("..."), "service_name": "Pottery Workshop",
  "date": "2026-12-20", "start": "09:00", "end": "12:00", "start_at": ISODate("..."), "end_at": ISODate("..."),
  "seats": 2, "notes": null, "status": "confirmed", "created_at": ISODate("..."), "updated_at": ISODate("..."),
  "cancelled_at": null }

// booking_logs
{ "reservation_id": ObjectId("..."), "customer_id": ObjectId("..."), "action": "updated",
  "at": ISODate("..."), "details": { "from": { "date": "2026-12-20", "start": "12:00", "seats": 1 },
                                      "to":   { "date": "2026-12-20", "start": "09:00", "seats": 2 } } }
```

## Indexes

| Collection | Index | Purpose |
|---|---|---|
| customers | `uq_customer_email` unique | one account per email |
| services | `uq_service_code` unique, `ix_service_category` | lookup, browse by category |
| availability | `uq_slot_service_start` unique `(service_id, start_at)` | a slot exists once; idempotent slot generation |
| availability | `ix_slot_service_date` | calendar and day views |
| reservations | `uq_reservation_code` unique | confirmation codes |
| reservations | `uq_active_customer_slot` unique **partial** `(customer_id, slot_id)` where `status = "confirmed"` | a customer can never hold the same slot twice |
| reservations | `ix_reservation_customer_time` `(customer_id, start_at)` | overlap detection |
| reservations | `ix_reservation_slot_status`, `ix_reservation_status_time` | audit, filters |
| booking_logs | `ix_log_reservation`, `ix_log_customer` | history timelines |

**Smart Availability System** (three layers):
1. Validator `$expr: { $lte: ["$booked", "$capacity"] }` on `availability`: the database itself refuses an overbooked slot.
2. Conditional update inside the transaction: `updateOne({_id, $expr: booked + seats <= capacity}, {$inc: {booked: seats}})`. If two clients race for the last seat, only one matches; the other aborts.
3. Overlap detection: before inserting, the transaction searches the customer's confirmed reservations where `start_at < new.end_at AND end_at > new.start_at` (any service). Conflicts are returned to the client and recorded as `conflict_blocked` in `booking_logs`. `GET /api/availability/conflicts` re-audits the whole database.
