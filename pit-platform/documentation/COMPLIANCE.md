# Final Compliance Checklist

Each row links a laboratory requirement to where it is implemented and how it was verified. "Test" refers to the automated tests in [TESTING.md](TESTING.md). "Browser" refers to the manual checks in Chrome and the [screenshots](screenshots/). Status on 2026-12-10: **all requirements met; 65/65 automated tests passed.**

## 1. Core requirements

| # | Requirement | Implementation | Verified by | Status |
|---|---|---|---|---|
| 1.1 | Exactly 3 database technologies | MySQL protocol (MariaDB 10.4.32), MongoDB 7.0.28, SQLite 3.50.4 | `test_three_distinct_database_engines`, `check_services.py` | ✅ |
| 1.2 | Exactly 3 independent APIs | `messenger/backend`, `booking/backend`, `inventory/backend`, three separate FastAPI apps and uvicorn processes | `test_api_health_reports_its_database` (3) | ✅ |
| 1.3 | Exactly 3 independent frontends, each on its own port, not merged | `messenger/frontend` :3100, `booking/frontend` :3101, `inventory/frontend` :3102 | `test_frontend_served_on_own_port` (3) | ✅ |

## 2. Messenger (frontend 3100, MySQL API 8101)

| # | Requirement | Implementation | Verified by | Status |
|---|---|---|---|---|
| 2.1 | Registration and login | `POST /api/auth/register`, `/login`; bcrypt passwords and signed tokens | `test_registration_and_login`, invalid-input tests | ✅ |
| 2.2 | User profiles | `GET/PATCH /api/users/me`, `GET /api/users/{id}`, profile screen | `test_registration_and_login`, Browser | ✅ |
| 2.3 | One-to-one conversations | `POST /api/conversations/direct`, unique `direct_key` | `test_direct_conversation_is_unique_per_pair` | ✅ |
| 2.4 | Group conversations | `POST /api/conversations/group` (transaction) | `test_group_creation_commits` | ✅ |
| 2.5 | Send and receive, history, timestamps | `POST/GET /api/conversations/{id}/messages`, paging with `before`, polling every 3.5 s, day separators and times | `test_send_edit_react_search_delete_messages`, Browser (01) | ✅ |
| 2.6 | Message search | `GET /api/messages/search` and the Search view with highlighting | same test, Browser | ✅ |
| 2.7 | Edit and delete | `PATCH`/`DELETE /api/messages/{id}` (sender only, soft delete) | same test | ✅ |
| 2.8 | Reactions | `POST /api/messages/{id}/reactions` (toggle) | same test | ✅ |
| 2.9 | Conversation management | Rename, add or remove members, leave, delete, mark read | `test_group_management` | ✅ |
| 2.10 | **Unique: Message Priority System** | `ENUM('normal','important','urgent')`, amber and red styling, Urgent strip, urgent-unread badge, priority filter | `test_send_edit_react_search_delete_messages`, Browser (01, 12) | ✅ |
| 2.11 | Tables `users`, `conversations`, `conversation_members`, `messages`, `message_reactions` | `messenger/database/schema.sql` | [02-messenger-erd.md](diagrams/02-messenger-erd.md) | ✅ |

## 3. Booking (frontend 3101, MongoDB API 8102)

| # | Requirement | Implementation | Verified by | Status |
|---|---|---|---|---|
| 3.1 | Customer registration | `POST /api/auth/register`, unique email index | `test_customer_registration_validation` | ✅ |
| 3.2 | Browse services | `GET /api/services`, service cards with category chips | `test_browse_services_and_availability`, Browser (03) | ✅ |
| 3.3 | View available schedules | Month calendar and slot grid (`/calendar`, `/availability`) | same test, Browser (04) | ✅ |
| 3.4 | Create, update and cancel reservations | `POST /api/reservations`, `PATCH`, `POST .../cancel` (each one transaction) | `test_reservation_commit_updates_slot_and_log`, `test_update_and_cancel_reservation` | ✅ |
| 3.5 | Reservation history and status tracking | `GET /api/reservations/{id}` history from `booking_logs`; statuses confirmed, cancelled, completed | same tests, Browser (05) | ✅ |
| 3.6 | Search and filter reservations | `?status&service_id&q&from&to&when&sort` | `test_search_and_filter_reservations` | ✅ |
| 3.7 | Booking confirmation | Confirmation code and card after booking | Browser | ✅ |
| 3.8 | **Unique: Smart Availability System** | Overlap detection, conditional `$inc`, `$expr` validator, partial unique index, conflict audit | `test_double_booking_same_slot_is_blocked`, `test_overlap_across_services_is_identified`, `test_capacity_is_enforced`, `test_concurrent_last_seat_only_one_wins`, `test_conflict_audit_is_healthy`, Browser (04, 06) | ✅ |
| 3.9 | Collections `customers`, `services`, `reservations`, `availability`, `booking_logs` with validation and indexes | `booking/backend/db.py` (`VALIDATORS`, `INDEXES`) | `test_validators_and_indexes_exist`, [03-booking-document-structure.md](diagrams/03-booking-document-structure.md) | ✅ |

## 4. Inventory (frontend 3102, SQLite API 8103)

| # | Requirement | Implementation | Verified by | Status |
|---|---|---|---|---|
| 4.1 | Add, edit, delete and view products | `/api/products` CRUD, products table and modal | `test_product_creation_records_opening_stock`, `test_edit_search_and_categorize`, `test_delete_product_keeps_history` | ✅ |
| 4.2 | Search and categorize | `?q&category_id&status&sort`, categories CRUD | `test_edit_search_and_categorize` | ✅ |
| 4.3 | Stock-in and stock-out | `POST /api/stock/in`, `/api/stock/out` | `test_stock_in`, `test_stock_out_commit` | ✅ |
| 4.4 | Low-stock alerts | `GET /api/alerts/low-stock`, dashboard panel, row badges | `test_low_stock_alert`, Browser (08) | ✅ |
| 4.5 | Transaction history | `GET /api/transactions` with filters and paging | `test_movement_tracker_is_consistent_and_append_only` | ✅ |
| 4.6 | **Unique: Inventory Movement Tracker** (reason, date, quantity, previous and new stock) | `inventory_transactions` with arithmetic CHECKs and append-only triggers; tracker page | same test, Browser (10) | ✅ |
| 4.7 | Tables `products`, `categories`, `inventory_transactions`, `stock_adjustments` | `inventory/database/schema.sql` | `test_sqlite_connection`, [04-inventory-erd.md](diagrams/04-inventory-erd.md) | ✅ |

## 5. Transactions: COMMIT and ABORT (mandatory)

| # | Requirement | Implementation | Verified by | Status |
|---|---|---|---|---|
| 5.1 | MySQL: BEGIN, insert conversation, insert members, validate, COMMIT or ROLLBACK | `messenger/backend/transactions.py` `create_group_transaction` | `test_group_creation_commits`, `test_group_creation_rolls_back_on_missing_member` | ✅ |
| 5.2 | MongoDB: session, transaction, verify availability, insert reservation, update availability, COMMIT or ABORT | `booking/backend/booking_tx.py` `create_reservation` / `_run` | `test_reservation_commit_updates_slot_and_log`, `test_commit_demo_and_abort_demo` | ✅ |
| 5.3 | MongoDB configured as a replica set | `rs0`; setup refuses a standalone server; `/api/health` reports it | `test_mongodb_connection_and_replica_set` | ✅ |
| 5.4 | SQLite: BEGIN, check stock, update quantity, insert history, COMMIT or ROLLBACK | `inventory/backend/stock.py` `stock_out` / `_run` (`BEGIN IMMEDIATE`) | `test_stock_out_commit`, `test_stock_out_insufficient_rolls_back`, `test_rollback_after_update_leaves_no_partial_write` | ✅ |

## 6. Transaction demonstration interface

| # | Requirement | Messenger | Booking | Inventory | Status |
|---|---|---|---|---|---|
| 6.1 | Dedicated page | Transaction demo | Transaction lab | Transaction lab | ✅ |
| 6.2 | COMMIT button | Run COMMIT | Run COMMIT | Run COMMIT | ✅ |
| 6.3 | ABORT/ROLLBACK test | Run ROLLBACK test | Run ABORT test | Run ROLLBACK test (2 modes) | ✅ |
| 6.4 | Transaction status | COMMITTED / ROLLED BACK | COMMITTED / ABORTED | COMMITTED / ROLLED BACK | ✅ |
| 6.5 | Before and after database values | Counts of conversations and members | Reservations, logs, slot `booked` | Product quantity, ledger counts | ✅ |
| 6.6 | Activity log | `GET /api/tx/log` and step timings | same | same | ✅ |
| 6.7 | Success and failure messages | Banner plus database error text | same | same | ✅ |
| 6.8 | Controlled failure proves no partial change | FK 1452 after the inserts; probe finds nothing | Validator 121 after the insert and `$inc`; probe finds nothing | CHECK failure after the UPDATE; quantity restored | ✅ |
| 6.9 | Real transactions, not simulated | Same code path as the app; verified by the tests in section 5 and screenshots 02, 07 and 11 | | | ✅ |

## 7. Architecture and ports

| # | Requirement | Evidence | Status |
|---|---|---|---|
| 7.1 | Brief ports 3000–3002 and 8001–8003 | Moved to 3100, 3101, 3102, 8101, 8102, 8103 because another project on the machine holds the brief's ports. See the port note in README. `start-all.bat`, `check_services.py` output (six `UP`) | ⚠️ ports changed, still six separate ports |
| 7.2 | Each frontend calls only its own API | `config.js` per app; CORS allow-list per API; tests `test_frontend_points_only_to_its_own_api` and `test_cors_allows_only_the_matching_frontend` | ✅ |
| 7.3 | Independent folders | `messenger/`, `booking/`, `inventory/`, each with `frontend/ backend/ database/`; `documentation/{architecture,diagrams,api-documentation}`; `README.md` | ✅ |
| 7.4 | All six services running at the same time | `start-all.bat` followed by `check_services.py`; the integration suite runs against all six | ✅ |

## 8. Technology stack

| Requirement | Used | Status |
|---|---|---|
| HTML, CSS, JavaScript | Plain HTML, CSS and JavaScript single-page apps (React was optional and not needed) | ✅ |
| Python FastAPI, separate apps | FastAPI with uvicorn, three apps | ✅ |
| MySQL, MongoDB, SQLite | PyMySQL, PyMongo, the stdlib `sqlite3` module | ✅ |

## 9. UI and UX

| Requirement | Evidence | Status |
|---|---|---|
| Own visual identity per app | Relay (ink and teal chat), Slotwise (paper, forest green, serif), Stockroom (charcoal and ochre dashboard): screenshots 01-12 | ✅ |
| Messenger: sidebar, conversation list, chat panel | Screenshot 01 | ✅ |
| Booking: service cards, calendar, slots, history | Screenshots 03, 04, 05 | ✅ |
| Inventory: product tables, stock indicators, transaction history | Screenshots 08, 09, 10 | ✅ |
| Responsive | Breakpoints in each `styles.css`; screenshot 12 (mobile) | ✅ |
| Working buttons, loading states, error handling, navigation | Busy buttons with a spinner, "Loading…" placeholders, error banners, "API offline" state, hash-routed navigation | ✅ |
| Few animations, consistent typography | Only short hover and focus transitions plus the loading spinner; one type scale per app | ✅ |

## 10. Diagrams (Mermaid, matching the implementation; all 7 render with Mermaid 11)

| # | Diagram | File | Status |
|---|---|---|---|
| 1 | Overall system architecture | [01-system-architecture.md](diagrams/01-system-architecture.md) | ✅ |
| 2 | Messenger ERD | [02-messenger-erd.md](diagrams/02-messenger-erd.md) | ✅ |
| 3 | Booking document structure | [03-booking-document-structure.md](diagrams/03-booking-document-structure.md) | ✅ |
| 4 | Inventory ERD | [04-inventory-erd.md](diagrams/04-inventory-erd.md) | ✅ |
| 5 | Messenger transaction flow | [05-messenger-transaction-flow.md](diagrams/05-messenger-transaction-flow.md) | ✅ |
| 6 | Booking transaction flow | [06-booking-transaction-flow.md](diagrams/06-booking-transaction-flow.md) | ✅ |
| 7 | Inventory transaction flow | [07-inventory-transaction-flow.md](diagrams/07-inventory-transaction-flow.md) | ✅ |

## 11. Testing

| Required test | Messenger | Booking | Inventory |
|---|---|---|---|
| Database connection | `test_mysql_connection` ✅ | `test_mongodb_connection_and_replica_set` ✅ | `test_sqlite_connection` ✅ |
| Registration or creation | `test_registration_and_login`, `test_group_creation_commits` ✅ | `test_reservation_commit_updates_slot_and_log` ✅ | `test_product_creation_records_opening_stock` ✅ |
| Core operation | sending messages ✅ | availability and double booking ✅ | stock-in and stock-out ✅ |
| COMMIT | ✅ | ✅ | ✅ |
| ROLLBACK / ABORT | ✅ | ✅ | ✅ (2 scenarios) |
| Invalid inputs | ✅ | ✅ | ✅ |
| Database connection failure (503) | ✅ | ✅ | ✅ |
| API failures (401, 404, 409, 422) | ✅ | ✅ | ✅ |
| Data persistence across a restart | `test_seeded_data_persists_across_restarts`, after `stop-all.bat` and `start-all.bat` ✅ | | |
| Frontend-to-API integration | Integration suite plus browser checks ✅ | | |

## 12. Documentation and presentation

| Deliverable | Location | Status |
|---|---|---|
| Complete source code | `messenger/`, `booking/`, `inventory/`, `scripts/`, `tests/` | ✅ |
| Installation instructions | [README.md](../README.md) sections 1-2 | ✅ |
| Database configuration | README section 3 | ✅ |
| API endpoint documentation | [api-documentation/API.md](api-documentation/API.md) and `/docs` on each API | ✅ |
| Architecture diagrams, ERDs, document schemas | [architecture/ARCHITECTURE.md](architecture/ARCHITECTURE.md), [diagrams/](diagrams/) | ✅ |
| Transaction explanations | ARCHITECTURE.md section 4, diagrams 5-7 | ✅ |
| Testing procedures | [TESTING.md](TESTING.md) | ✅ |
| Screenshots of all three apps | [screenshots/](screenshots/) (12 files) | ✅ |
| Instructions for running all six servers | README section 4 | ✅ |
| One start script | `start-all.bat` (plus `stop-all.bat`, `setup-all.bat`, `run-tests.bat`) | ✅ |
| Demonstration script | [PRESENTATION.md](PRESENTATION.md) | ✅ |

## 13. Development rules

| # | Rule | How it was followed | Status |
|---|---|---|---|
| 1 | Inspect the environment first | Checked the installed Python, MySQL 8 on 3306, MariaDB on 3307, MongoDB (already `rs0`), the used ports, and the existing projects before creating files | ✅ |
| 2 | Check databases and ports | The existing databases were listed; ports 3100-3102 and 8101-8103 were confirmed free | ✅ |
| 3 | Never overwrite unrelated databases | Only `messenger_db`/`messenger_test`, `booking_db`/`booking_test` and `inventory*.db` are created. The setup scripts never drop anything. | ✅ |
| 4 | Never delete user data | Seeding runs only into empty databases; tests use separate test databases | ✅ |
| 5 | No claim without testing | 65 automated tests plus browser checks; results in TESTING.md | ✅ |
| 6 | No mock databases | All tests use real servers or a real SQLite file | ✅ |
| 7 | Frontends not merged | Three folders, three ports | ✅ |
| 8 | APIs not merged | Three FastAPI apps, three processes | ✅ |
| 9 | No fake transactions | Database-level BEGIN/COMMIT/ROLLBACK and session transactions | ✅ |
| 10 | Separate database responsibilities | Each API connects only to its own database | ✅ |
| 11 | All six run at the same time | `check_services.py`: six `UP` | ✅ |
| 12 | Exact commands | README sections 2, 4 and 6 | ✅ |
