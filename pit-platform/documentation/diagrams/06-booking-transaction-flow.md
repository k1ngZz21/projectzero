# 6. Booking transaction flow: create a booking (MongoDB)

Code: `create_reservation()` and `_run()` in [booking/backend/booking_tx.py](../../booking/backend/booking_tx.py). Used by `POST /api/reservations`, `POST /api/tx/commit-demo` and `POST /api/tx/abort-demo`. Reschedule and cancel use the same `_run()` wrapper.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Booking UI :3101
    participant API as Booking API :8102
    participant DB as MongoDB booking_db (replica set rs0)

    UI->>API: POST /api/reservations {slot_id, seats, notes}
    API->>DB: startSession()
    API->>DB: startTransaction(readConcern snapshot, writeConcern majority)
    API->>DB: availability.findOne({_id: slot_id})
    Note right of API: verify: slot exists, open, in the future,<br/>capacity - booked >= seats
    API->>DB: reservations.find(customer, confirmed, start_at < end AND end_at > start)
    alt overlapping booking found
        API->>DB: abortTransaction()
        API->>DB: booking_logs.insertOne(action 'conflict_blocked') (outside the transaction)
        API-->>UI: 409 {detail, conflicts[]}
    else no conflict
        API->>DB: reservations.insertOne({code, status 'confirmed', ...})
        API->>DB: availability.updateOne({_id, $expr booked+seats <= capacity}, {$inc: {booked: seats}})
        alt modified_count = 1
            API->>DB: booking_logs.insertOne({action 'created'})
            alt validator accepts
                API->>DB: commitTransaction()
                API-->>UI: 201 reservation + confirmation + steps
            else validation error 121
                API->>DB: abortTransaction()
                API-->>UI: 500/abort result with steps
            end
        else slot filled meanwhile / WriteConflict
            API->>DB: abortTransaction()
            API-->>UI: 409 slot filled, try again
        end
    end
```

**ABORT demonstration:** `abort-demo` runs the real path with `inject_failure=True`: the booking log is written with `action: "demo_failure"`, which the `booking_logs` `$jsonSchema` rejects (error 121) after the reservation insert and the `$inc` on the slot. `abortTransaction()` discards both. The response shows the reservation code that existed inside the transaction and `db.reservations.findOne({code})` returns `null`; reservation count, log count and `slot.booked` are unchanged.

Requirement: transactions need a replica set. `GET /api/health` reports `replica_set` and `transactions_supported`; the setup script refuses to continue on a standalone server.
