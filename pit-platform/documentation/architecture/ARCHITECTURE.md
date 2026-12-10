# Architecture and Transactions

This document describes how the platform is built and how each application runs its mandatory database transaction. Every statement here matches the source code in this repository. The diagrams in [../diagrams](../diagrams) are rendered from the same facts.

## 1. Six independent services

```mermaid
flowchart LR
  subgraph M[Messenger]
    MF["Frontend :3100<br/>HTML/CSS/JS"] -->|fetch JSON + Bearer token| MA["MySQL API :8101<br/>FastAPI + PyMySQL"]
    MA --> MD[("MySQL protocol :3307<br/>messenger_db")]
  end
  subgraph B[Booking]
    BF["Frontend :3101<br/>HTML/CSS/JS"] -->|fetch JSON + Bearer token| BA["MongoDB API :8102<br/>FastAPI + PyMongo"]
    BA --> BD[("MongoDB :27017 rs0<br/>booking_db")]
  end
  subgraph I[Inventory]
    IF["Frontend :3102<br/>HTML/CSS/JS"] -->|fetch JSON| IA["SQLite API :8103<br/>FastAPI + sqlite3"]
    IA --> ID[("SQLite file<br/>inventory.db")]
  end
```

The detailed diagram with every port is in [01-system-architecture.md](../diagrams/01-system-architecture.md).

| Rule | How it is enforced |
|---|---|
| Separate frontends | Three folders (`messenger/frontend`, `booking/frontend`, `inventory/frontend`). Three `http.server` processes serve them on ports 3100, 3101 and 3102. Each one has its own design, CSS and JavaScript. Nothing is shared. |
| Each frontend talks only to its own API | Each `config.js` sets one `API_BASE` (`:8101`, `:8102` or `:8103`). Each API's CORS allow-list contains only its own frontend origin. The integration test `test_cors_allows_only_the_matching_frontend` proves this. |
| Separate APIs | Three FastAPI applications (`*/backend/main.py`), started by three `uvicorn` processes. None imports code from another. |
| Separate databases | MySQL for Messenger, MongoDB for Booking, SQLite for Inventory. Each API reads its own connection settings (`MESSENGER_*`, `BOOKING_*`, `INVENTORY_*`). |

### Backend layout (same pattern in all three)

| File | Responsibility |
|---|---|
| `config.py` | Reads environment variables, plus an optional `.env` written by the setup script (committed: dummy test values only). |
| `db.py` | Opens connections. Booking also defines validators and indexes (`ensure_schema`) and generates future slots (`ensure_slots`). |
| `security.py` (Messenger, Booking) | bcrypt password hashing. HMAC-SHA256 signed bearer tokens (`id.expiry.signature`). |
| `transactions.py` / `booking_tx.py` / `stock.py` | The transactional operations, each with a step log for the demonstration page. |
| `main.py` | HTTP endpoints, request validation (Pydantic), error handlers. A database that cannot be reached returns `503`. |

### Frontend layout

Each frontend is a single-page application written in plain JavaScript: `index.html`, `styles.css`, `app.js` and `config.js`. A small `api()` helper adds the token and turns error responses into readable messages. While a request runs, its button shows a busy state. Each app shows an "API offline" state when its health check fails.

| App | Visual identity | Main screens |
|---|---|---|
| Messenger | Dark ink sidebar, paper chat panel, teal accent. Amber marks Important messages and red marks Urgent ones. | Conversation list, chat panel, details drawer, message search, profile, Transactions |
| Booking | Warm paper background, forest green and clay, serif headings | Services (cards), Book (month calendar and slot grid), My reservations, Availability audit, Transactions |
| Inventory | Charcoal sidebar, ochre accent, monospaced numbers | Dashboard, Products, Stock movements, Categories, Movement tracker, Transactions |

All three layouts are responsive. Below about 820 px the sidebars collapse.

## 2. Data models

- Messenger (MySQL, InnoDB): `users`, `conversations`, `conversation_members`, `messages`, `message_reactions`. See [02-messenger-erd.md](../diagrams/02-messenger-erd.md).
- Booking (MongoDB): `customers`, `services`, `availability`, `reservations`, `booking_logs`, each with a `$jsonSchema` validator and named indexes. See [03-booking-document-structure.md](../diagrams/03-booking-document-structure.md).
- Inventory (SQLite): `categories`, `products`, `inventory_transactions`, `stock_adjustments`, with CHECK constraints and triggers. See [04-inventory-erd.md](../diagrams/04-inventory-erd.md).

## 3. Unique features

### Messenger: Message Priority System
- `messages.priority` is an `ENUM('normal','important','urgent')`, and the API accepts only those three values.
- In the chat, Important messages have an amber edge and tag, and Urgent messages have a red edge and tag. A strip above the chat lists the urgent messages.
- The conversation list shows an urgent-unread badge, computed in SQL. The chat can be filtered to All, Important or Urgent (`GET .../messages?priority=`). Search also filters by priority.
- The sender can change the priority later through the edit action (`PATCH /api/messages/{id}`).

### Booking: Smart Availability System
Five layers stop double booking:

1. **Conflict detection.** Before booking, `find_conflicts` looks for the customer's confirmed reservations whose time range overlaps the new slot (`start_at < new_end AND end_at > new_start`), across all services. Any conflict returns `409` with the list of conflicting codes. The blocked attempt is written to `booking_logs` as `conflict_blocked`.
2. **Atomic seat reservation.** `availability.update_one({_id, status:'open', $expr: booked + seats <= capacity}, {$inc: {booked: seats}})` succeeds only if the seats still fit. Two concurrent requests for the last seat cannot both succeed. The test `test_concurrent_last_seat_only_one_wins` proves this.
3. **Validator.** The `availability` validator includes `$expr: {$lte: ['$booked', '$capacity']}`, so the database itself rejects an overbooked slot.
4. **Partial unique index.** `uq_active_customer_slot` on `(customer_id, slot_id)` where `status = 'confirmed'` makes a second active booking of the same slot impossible.
5. **Audit.** `GET /api/availability/conflicts` recounts every slot from the reservations and lists overbooked slots and overlapping customer bookings. The Availability page shows the result.

The calendar and slot grid also mark conflicting slots in advance for the logged-in customer.

### Inventory: Inventory Movement Tracker
- Every change of `products.quantity` happens in the same transaction as an `inventory_transactions` row. That row stores the type (`INITIAL`, `STOCK_IN`, `STOCK_OUT`, `ADJUSTMENT`), quantity, signed change, `previous_stock`, `new_stock`, reason, reference, operator and timestamp.
- CHECK constraints keep the arithmetic correct: `new_stock = previous_stock + quantity_change` and `abs(quantity_change) = quantity`.
- The triggers `trg_inv_tx_no_edit` and `trg_inv_tx_no_delete` make the ledger append-only.
- The SKU and product name are copied into each row, and the foreign key uses `ON DELETE SET NULL`. Deleting a product therefore keeps its history.
- Stock counts (`POST /api/stock/adjust`) also write a `stock_adjustments` row that links to the ledger entry.
- Low-stock alerts compare `quantity` with `reorder_level`, and the API suggests an order quantity.

## 4. The three mandatory transactions

All three transactions run against the real database. The demonstration pages call the same functions that the normal application uses. The only difference is that the ABORT/ROLLBACK button injects one controlled failure **after** some writes have already happened inside the transaction. That shows the rollback undoes real writes.

### 4.1 Messenger: create a group conversation (MySQL)

Code: `messenger/backend/transactions.py`, function `create_group_transaction`. Flow diagram: [05-messenger-transaction-flow.md](../diagrams/05-messenger-transaction-flow.md).

1. `conn.begin()` starts the transaction (`START TRANSACTION`) on the request's own connection.
2. `INSERT INTO conversations (type='group', ...)`.
3. `INSERT INTO conversation_members` for the owner, then once for each member.
4. Validation inside the transaction: the member count read back must equal the expected count, and there must be at least 3 members.
5. `conn.commit()` on success.
6. `conn.rollback()` on any `pymysql.MySQLError` or validation error.

**ABORT demonstration** (`POST /api/tx/rollback-demo`): the member list includes a user id that does not exist (`MAX(users.id) + 100000`). The conversation row and the first member rows are inserted first. The bad member then fails the foreign key (MySQL error 1452), and the API rolls back. The page shows identical before and after counts for `conversations` and `conversation_members`. A probe query confirms that the conversation id assigned during the failed transaction does not exist.

### 4.2 Booking: create a booking (MongoDB replica set)

Code: `booking/backend/booking_tx.py`, functions `create_reservation` and `_run`. Flow diagram: [06-booking-transaction-flow.md](../diagrams/06-booking-transaction-flow.md).

1. `client.start_session()`.
2. `session.start_transaction(read_concern=snapshot, write_concern=majority)`.
3. Verify availability: load the slot (it must be open and in the future), check that the seats fit, and check the customer's overlapping reservations.
4. Insert the `reservations` document.
5. Update availability with a conditional `$inc` of `availability.booked`.
6. Insert a `booking_logs` entry (`created`).
7. `session.commit_transaction()`. On any error, `session.abort_transaction()`.

The MongoDB server runs as replica set `rs0`, because multi-document transactions need one. `GET /api/health` reports `replica_set` and `transactions_supported`.

**ABORT demonstration** (`POST /api/tx/abort-demo`): the reservation insert and the seat `$inc` succeed first. The booking log is then written with the action `demo_failure`, which the `booking_logs` validator does not allow (MongoDB error 121, *Document failed validation*). The transaction aborts. The page shows identical before and after values (reservation count, the slot's `booked` value, log count), and a lookup by the reservation code returns nothing.

### 4.3 Inventory: stock-out (SQLite)

Code: `inventory/backend/stock.py`, functions `stock_out` and `_run`. Flow diagram: [07-inventory-transaction-flow.md](../diagrams/07-inventory-transaction-flow.md).

1. `BEGIN IMMEDIATE` takes the write lock at once. The connection uses `isolation_level=None`, so Python issues no hidden BEGIN or COMMIT.
2. Read the product and check that `quantity >= requested`.
3. `UPDATE products SET quantity = quantity - ?`.
4. `INSERT INTO inventory_transactions (...)` with the previous and new stock.
5. `COMMIT` on success, `ROLLBACK` on any error.

**ROLLBACK demonstrations** (`POST /api/tx/rollback-demo`):
- `mode=constraint`: the product UPDATE runs, then the history insert uses a blank reason that fails `CHECK (length(trim(reason)) > 0)`. The rollback undoes the UPDATE that already ran.
- `mode=insufficient`: the request asks for more than the available stock, so the check in step 2 fails and the transaction rolls back.

In both modes the page shows the same product quantity and ledger count before and after.

### 4.4 Demonstration page contents (all three apps)

| Element | Source |
|---|---|
| COMMIT button | `POST /api/tx/commit-demo` |
| ABORT/ROLLBACK button | `POST /api/tx/rollback-demo` or `/abort-demo` |
| Transaction status | `committed` or `rolled_back` / `aborted` in the response |
| Before and after values | Snapshot queries run by the API before and after the transaction |
| Step log | Each step with its timing in milliseconds (BEGIN, INSERT/UPDATE, ERROR, COMMIT/ROLLBACK) |
| Activity log | `GET /api/tx/log`: the last 50 transaction runs, in API memory |
| Success and failure messages | Banner on the page, and the database error message for the failed run |
| Live state | `GET /api/tx/state`: current counts read directly from the database |

## 5. Error handling

| Situation | Result |
|---|---|
| Invalid input | `422` with one readable message per field |
| Missing or invalid token | `401` |
| Not a member or owner, or someone else's reservation | `403` or `404` |
| Business rule broken (double booking, insufficient stock, duplicate SKU) | `409` or `400` with the reason |
| Database unreachable | `503 Database unavailable` (each test suite points its API at an unreachable database and checks this) |

## 6. Security notes

- Passwords are stored as bcrypt hashes and are never returned by the API.
- Tokens are HMAC-SHA256 signed with a random per-installation secret and expire after 12 hours.
- All SQL uses parameterised queries, and MongoDB queries use typed ObjectIds.
- The Messenger API uses a least-privilege MySQL account (`SELECT/INSERT/UPDATE/DELETE` on its own two databases only).
- CORS allows only the matching frontend origin.
- Every service binds to `127.0.0.1`. The setup is for local use only and is not hardened for the internet.
