# Testing Procedures and Results

All tests run against **real databases**: MySQL protocol (MariaDB 10.4.32), MongoDB 7.0.28 replica set `rs0`, and SQLite 3.50.4. No mocks or in-memory substitutes are used. The unit suites use their own test databases, so the demo data is never changed:

| Suite | Database used | Isolation |
|---|---|---|
| `messenger/tests` | MySQL `messenger_test` | Tables are emptied at the start of the suite |
| `booking/tests` | MongoDB `booking_test` | Collections are emptied, and test-only services are created |
| `inventory/tests` | A temporary SQLite file | Created from `schema.sql`, deleted afterwards |
| `tests` (integration) | The six running services | Read-only, except for one login |

## 1. How to run

```bat
cd pit-platform
start-all.bat          :: the integration suite needs the six services
run-tests.bat          :: runs the four suites in separate pytest processes
```

You can also run one suite on its own:

```bat
.venv\Scripts\python -m pytest -q messenger\tests
.venv\Scripts\python -m pytest -q booking\tests
.venv\Scripts\python -m pytest -q inventory\tests
.venv\Scripts\python -m pytest -q tests
```

To check that all six services are running:

```bat
.venv\Scripts\python scripts\check_services.py
```

## 2. Latest result (2026-12-10)

```
=== Messenger (MySQL, database messenger_test) ===
16 passed in 8.15s
=== Booking (MongoDB, database booking_test) ===
15 passed in 4.99s
=== Inventory (SQLite, temporary test file) ===
19 passed in 1.65s
=== Integration (six running services) ===
15 passed in 1.73s
ALL TEST SUITES PASSED
```

**Total: 65 automated tests, 65 passed.**

## 3. What each test proves

### Messenger (MySQL), 16 tests
| Test | Requirement covered |
|---|---|
| `test_mysql_connection` | MySQL connection: health reports `mysql` and the `messenger_test` schema |
| `test_registration_and_login` | User registration, login, profile |
| `test_registration_rejects_invalid_input` (4 cases) | Too-short username, invalid email, short password, username with illegal characters (422) |
| `test_duplicate_username_rejected` | Unique username and email (409) |
| `test_wrong_password_and_missing_token` | Wrong password returns 401; a protected endpoint without a token returns 401 |
| `test_direct_conversation_is_unique_per_pair` | One-to-one conversation, with no duplicate per pair |
| `test_send_edit_react_search_delete_messages` | Send, history, priority, edit, reaction toggle, search, soft delete |
| `test_invalid_message_input` | Empty body, unknown priority, unknown emoji (422) |
| `test_group_creation_commits` | **COMMIT**: conversation plus all members saved |
| `test_group_creation_rolls_back_on_missing_member` | **ROLLBACK**: FK failure, so no conversation and no member rows remain |
| `test_commit_demo_and_rollback_demo` | The demo endpoints: before and after values, probe query, activity log |
| `test_group_management` | Rename, add and remove members, permissions, delete |
| `test_database_connection_failure` | MySQL unreachable returns 503 "Database unavailable" |

### Booking (MongoDB), 15 tests
| Test | Requirement covered |
|---|---|
| `test_mongodb_connection_and_replica_set` | MongoDB connection; replica set present, so transactions are supported |
| `test_validators_and_indexes_exist` | `$jsonSchema` validators and named indexes on all 5 collections |
| `test_customer_registration_validation` | Customer registration and invalid input |
| `test_browse_services_and_availability` | Services, calendar, slot availability |
| `test_reservation_commit_updates_slot_and_log` | **COMMIT**: reservation, `booked +seats` and a log entry, all together |
| `test_double_booking_same_slot_is_blocked` | **Double-booking prevention** (same slot): 409 |
| `test_overlap_across_services_is_identified` | Smart Availability finds overlapping times across services, returns the conflicting codes, and logs `conflict_blocked` |
| `test_capacity_is_enforced` | Seats above capacity are refused |
| `test_concurrent_last_seat_only_one_wins` | 4 threads race for the last seat; exactly one wins |
| `test_update_and_cancel_reservation` | Reschedule (seats move between slots) and cancel (seats released) |
| `test_search_and_filter_reservations` | Status, search text, date range and sort filters |
| `test_reservations_are_private` | Another customer's reservation returns 404 |
| `test_commit_demo_and_abort_demo` | **ABORT**: validator error 121 after the writes, so counts and `booked` are unchanged and the probe finds nothing |
| `test_conflict_audit_is_healthy` | The audit endpoint finds no overbooking or overlaps |
| `test_database_connection_failure` | MongoDB unreachable returns 503 |

### Inventory (SQLite), 19 tests
| Test | Requirement covered |
|---|---|
| `test_sqlite_connection` | SQLite connection: health reports `sqlite` and the 4 tables |
| `test_product_creation_records_opening_stock` | Product creation plus an `INITIAL` movement |
| `test_product_invalid_input` (5 cases) | Bad SKU, blank name, negative price, negative quantity, unknown category |
| `test_duplicate_sku` | Unique SKU (409) |
| `test_edit_search_and_categorize` | Edit, search, category filter |
| `test_stock_in` | **Stock-in** with previous and new stock |
| `test_stock_out_commit` | **Stock-out COMMIT** |
| `test_low_stock_alert` | Low-stock alerts and severity |
| `test_stock_out_insufficient_rolls_back` | **ROLLBACK**: insufficient stock |
| `test_rollback_after_update_leaves_no_partial_write` | **ROLLBACK after the UPDATE already ran**: the quantity is restored and no ledger row exists |
| `test_commit_demo` | Demo endpoint commits |
| `test_adjustment_writes_both_tables` | Stock count writes both `inventory_transactions` and `stock_adjustments` |
| `test_movement_tracker_is_consistent_and_append_only` | `new = previous + change` for every row; UPDATE and DELETE on the ledger are refused by triggers |
| `test_delete_product_keeps_history` | History is kept after a product is deleted |
| `test_database_connection_failure` | Missing database file returns 503 |

### Integration (six running services), 15 tests
| Test | Requirement covered |
|---|---|
| `test_frontend_served_on_own_port` (3) | Frontends on 3100, 3101 and 3102 serve their own page |
| `test_frontend_points_only_to_its_own_api` (3) | Each `config.js` points only to its own API port |
| `test_api_health_reports_its_database` (3) | 8101 uses MySQL, 8102 uses MongoDB, 8103 uses SQLite |
| `test_cors_allows_only_the_matching_frontend` (3) | Each API accepts only its own frontend origin |
| `test_three_distinct_database_engines` | Three different engines; Mongo is a replica set |
| `test_seeded_data_persists_across_restarts` | Data persistence through fresh API processes |
| `test_invalid_requests_return_clear_errors` | API failure paths: 401, 422 |

## 4. Manual and browser tests (performed)

These were done in Chrome against the six running services. The screenshots are in [screenshots/](screenshots/).

| Area | Steps | Result |
|---|---|---|
| Messenger chat | Log in as `alice`, open "Release 2.4 war room", send messages with Normal, Important and Urgent priority, react, edit, delete, search | Works. Priority colours, urgent strip and badges appear (01, 12). |
| Messenger TX page | Press COMMIT, then ROLLBACK | COMMIT: +1 conversation, +3 members. ROLLBACK: FK 1452 error, before and after identical, probe not found (02). |
| Booking | Log in as `maria@example.com`, open a service, pick a day, select a slot that overlaps an existing booking | Slot marked as a conflict. The server refused it with "You already have a booking that overlaps this time: …" (04). |
| Booking | Book a free slot, then reschedule and cancel it in the drawer | Confirmation card shown; the history timeline records each change (03 services, 05 reservations). |
| Booking audit | Open Availability | `healthy`, 0 overbooked slots (06) |
| Booking TX page | COMMIT, then ABORT | COMMIT: reservations +1, `booked` +1. ABORT: error 121, values unchanged (07). |
| Inventory | Dashboard, products, stock-out of more than the available stock, then a valid stock-out | Insufficient stock is rolled back with a clear message; the valid stock-out updated quantity and ledger (08, 09, 10). |
| Inventory TX page | COMMIT, ROLLBACK (constraint), ROLLBACK (insufficient) | Both rollbacks show before == after (11) |
| Responsive layout | Messenger at a mobile width | Sidebar collapses; chat usable (12) |

## 5. Service lifecycle tests (performed)

| Test | Command | Result |
|---|---|---|
| Start all six at the same time | `start-all.bat` | `check_services.py` showed six `UP` lines: 3100, 3101, 3102, 8101 (MariaDB 10.4.32), 8102 (MongoDB 7.0.28, rs0), 8103 (SQLite 3.50.4) |
| Stop all | `stop-all.bat` | All six ports reported `DOWN` |
| Restart and persistence | `start-all.bat` again, then `pytest tests` | All six `UP`; the integration suite passed with the data written before the restart |
| Database down | Each unit suite points its API at an unreachable database | `503 Database unavailable` and a clear message in the frontend |
