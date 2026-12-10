# PIT Platform: Three Independent Web Applications

This lab exam project has three separate applications. Each one has its own frontend, its own FastAPI backend and its own database engine.

| Application | Frontend | API | Database | Unique feature |
|---|---|---|---|---|
| Messenger | http://localhost:3100 | http://localhost:8101 (MySQL API) | MySQL (MariaDB 10.4 server), `messenger_db` | Message Priority System (Normal / Important / Urgent) |
| Booking System | http://localhost:3101 | http://localhost:8102 (MongoDB API) | MongoDB 7 replica set `rs0`, `booking_db` | Smart Availability System (blocks double booking, finds conflicts) |
| Inventory Management | http://localhost:3102 | http://localhost:8103 (SQLite API) | SQLite 3, `inventory/database/inventory.db` | Inventory Movement Tracker (append-only ledger with previous/new stock) |

> **Port note.** The exam brief assigns ports 3000–3002 and 8001–8003. On the development machine, another project already used those ports, so every port moved up by 100: frontends 3100–3102, APIs 8101–8103. To go back to the brief's ports, change the numbers in `start-all.bat`, `stop-all.bat`, each `frontend/config.js`, each `backend/config.py` (CORS origins), `scripts/check_services.py` and `tests/test_integration.py`.

Each frontend calls only its own API. Each API connects only to its own database. The three frontends, three APIs and three databases share no code and no data, and they run as **six independent processes**.

Each application has a **Transactions** page. On that page you can run a real database COMMIT and a real, deliberately failed ABORT/ROLLBACK, and compare the database values before and after.

```
pit-platform/
  messenger/   frontend/  backend/  database/  tests/
  booking/     frontend/  backend/  database/  tests/
  inventory/   frontend/  backend/  database/  tests/
  documentation/
    architecture/ARCHITECTURE.md      architecture and transaction explanations
    api-documentation/API.md          every endpoint of the three APIs
    diagrams/01..07-*.md              Mermaid diagrams (architecture, ERDs, flows)
    screenshots/*.png                 screenshots of the three applications
    TESTING.md                        test procedures and results
    PRESENTATION.md                   step-by-step demonstration script
    COMPLIANCE.md                     final compliance checklist
  tests/                              integration tests (all six services)
  scripts/check_services.py           checks all six ports
  setup-all.bat  start-all.bat  stop-all.bat  run-tests.bat  open-all.bat
  requirements.txt
```

## 1. Requirements

| Software | Version used and tested | Notes |
|---|---|---|
| Windows | 11 | The `.bat` scripts are written for Windows `cmd`. |
| Python | 3.11 or newer (tested on 3.14) | Runs the three APIs and serves the three static frontends. |
| MySQL server | MariaDB 10.4.32 (XAMPP) on port **3307** | Any MySQL 8 or MariaDB 10.4+ server works. Set the port and admin password (see section 3). |
| MongoDB | 7.0.28, **replica set `rs0`** | Multi-document transactions need a replica set. A standalone server is refused. |
| SQLite | 3.50 (bundled with Python) | Nothing to install. |
| Browser | Any current Chrome, Edge or Firefox | |

The frontends are plain HTML, CSS and JavaScript. They need no Node.js or build step.

### MongoDB replica set (one-time)

If your MongoDB server is not yet a replica set:

1. Add this to `mongod.cfg` (for example `C:\Program Files\MongoDB\Server\7.0\bin\mongod.cfg`):
   ```yaml
   replication:
     replSetName: rs0
   ```
2. Restart the service: `net stop MongoDB` and then `net start MongoDB` (run as Administrator).
3. Initiate the replica set once: `mongosh --eval "rs.initiate()"`.
4. Check it: `mongosh --eval "rs.status().set"` must print `rs0`.

## 2. Installation (one command)

```bat
cd pit-platform
setup-all.bat
```

`setup-all.bat` does the following:

1. Creates `.venv` and installs `requirements.txt` (fastapi, uvicorn, pymysql, pymongo, bcrypt, httpx, pytest).
2. Runs `messenger\database\setup_db.py`. This creates the databases `messenger_db` and `messenger_test`, loads `schema.sql`, and creates a least-privilege user `messenger_app`. It writes `messenger\backend\.env` and seeds demo data, but only into an empty database.
3. Runs `booking\database\setup_db.py`. This checks for a replica set and creates `booking_db` and `booking_test` with `$jsonSchema` validators and indexes. It writes `booking\backend\.env` and seeds services, slots, customers and reservations, but only into an empty database.
4. Runs `inventory\database\setup_db.py`. This creates `inventory.db` and `inventory_test.db` from `schema.sql` and seeds categories, products and movement history, but only into an empty database.

All setup scripts can be run again safely. They never drop or overwrite an existing database, and they never touch any database other than their own.

Manual equivalent:

```bat
python -m venv .venv
.venv\Scripts\python -m pip install -r requirements.txt
.venv\Scripts\python messenger\database\setup_db.py
.venv\Scripts\python booking\database\setup_db.py
.venv\Scripts\python inventory\database\setup_db.py
```

## 3. Database configuration

All settings come from environment variables. The setup scripts also write each API's private `.env` file. This is a test project, so these files are committed. They hold dummy test credentials only.

| Variable | Default | Used by |
|---|---|---|
| `MYSQL_ADMIN_USER` / `MYSQL_ADMIN_PASSWORD` | `root` / empty | `messenger/database/setup_db.py` only (creates the DB and the app user) |
| `MESSENGER_MYSQL_HOST` / `MESSENGER_MYSQL_PORT` | `127.0.0.1` / `3307` | Messenger setup and API |
| `MESSENGER_MYSQL_USER` / `MESSENGER_MYSQL_PASSWORD` / `MESSENGER_MYSQL_DATABASE` | `messenger_app` / generated / `messenger_db` | Messenger API (written to `messenger/backend/.env`) |
| `BOOKING_MONGO_URI` | `mongodb://127.0.0.1:27017/?replicaSet=rs0` | Booking setup and API |
| `BOOKING_MONGO_DB` | `booking_db` | Booking API |
| `INVENTORY_SQLITE_PATH` | `inventory/database/inventory.db` | Inventory API |
| `MESSENGER_TOKEN_SECRET` / `BOOKING_TOKEN_SECRET` | generated by setup | Messenger and Booking token signing |
| `BOOKING_SLOT_DAYS_AHEAD` | `28` | How many days of bookable slots the Booking API keeps generated |

Example: to use a MySQL 8 server on port 3306 with a root password, run this before `setup-all.bat`:

```bat
set MYSQL_ADMIN_PASSWORD=your-root-password
set MESSENGER_MYSQL_PORT=3306
setup-all.bat
```

> On the development machine, a MySQL 8 service on port 3306 belonged to another installation with an unknown root password. For that reason the MariaDB server (MySQL-compatible, port 3307) was used. MariaDB speaks the MySQL protocol and is driven through the `pymysql` MySQL client.

## 4. Running all six servers

```bat
start-all.bat
```

The script opens six titled windows and then runs `scripts\check_services.py`. That check must print six `UP` lines:

| Window title | Command |
|---|---|
| API 8101 - Messenger (MySQL) | `.venv\Scripts\python -m uvicorn main:app --port 8101` (in `messenger\backend`) |
| API 8102 - Booking (MongoDB) | `.venv\Scripts\python -m uvicorn main:app --port 8102` (in `booking\backend`) |
| API 8103 - Inventory (SQLite) | `.venv\Scripts\python -m uvicorn main:app --port 8103` (in `inventory\backend`) |
| WEB 3100 - Messenger | `.venv\Scripts\python -m http.server 3100` (in `messenger\frontend`) |
| WEB 3101 - Booking | `.venv\Scripts\python -m http.server 3101` (in `booking\frontend`) |
| WEB 3102 - Inventory | `.venv\Scripts\python -m http.server 3102` (in `inventory\frontend`) |

- To stop all six services: `stop-all.bat`. It closes only those six windows.
- To open everything for the demo: `open-all.bat`. It opens the three app UIs, the three API `/docs` pages, MySQL Workbench on MariaDB `127.0.0.1:3307` (`messenger_db`), a mongosh window on `booking_db` with collection counts, and DB Browser for SQLite on `inventory.db` in read-only mode.
- To check the services at any time: `.venv\Scripts\python scripts\check_services.py`.
- Interactive API docs (Swagger UI) are at http://localhost:8101/docs, http://localhost:8102/docs and http://localhost:8103/docs.

## 5. Demo accounts

| Application | Login | Password |
|---|---|---|
| Messenger | `alice`, `bob`, `carol`, `dave` (username or email) | `password123` |
| Booking | `maria@example.com`, `jose@example.com` | `password123` |
| Inventory | no login (type an operator name on each stock movement) | |
| MySQL / MariaDB `127.0.0.1:3307` (admin, dummy) | `dummy_admin` | `dummy_admin_123` |
| MySQL / MariaDB `127.0.0.1:3307` (Messenger API) | `messenger_app` | see `messenger\backend\.env` |

You can also register new accounts in Messenger and Booking.

## 6. Tests

Start the six services first, then run:

```bat
run-tests.bat
```

The script runs four separate pytest processes: Messenger (16 tests, against `messenger_test`), Booking (15 tests, against `booking_test`), Inventory (19 tests, against a temporary SQLite file) and Integration (15 tests, against the six running services). The test suites never write to the demo databases. See [documentation/TESTING.md](documentation/TESTING.md).

## 7. Documentation

- [Architecture and transactions](documentation/architecture/ARCHITECTURE.md)
- [API reference](documentation/api-documentation/API.md)
- Diagrams:
  - [System architecture](documentation/diagrams/01-system-architecture.md)
  - [Messenger ERD](documentation/diagrams/02-messenger-erd.md)
  - [Booking document structure](documentation/diagrams/03-booking-document-structure.md)
  - [Inventory ERD](documentation/diagrams/04-inventory-erd.md)
  - Transaction flows: [Messenger](documentation/diagrams/05-messenger-transaction-flow.md), [Booking](documentation/diagrams/06-booking-transaction-flow.md), [Inventory](documentation/diagrams/07-inventory-transaction-flow.md)
- [Testing procedures and results](documentation/TESTING.md)
- [Demonstration script](documentation/PRESENTATION.md)
- [Compliance checklist](documentation/COMPLIANCE.md)
- [Screenshots](documentation/screenshots/)

## 8. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| An API returns `503 Database unavailable` | The database server is stopped. Start MariaDB/MySQL or MongoDB. For Inventory, run `inventory\database\setup_db.py`. |
| Booking setup says "not a replica set" | Follow the replica set steps in section 1. |
| `Access denied for user 'root'` during Messenger setup | Set `MYSQL_ADMIN_PASSWORD` and, if needed, `MESSENGER_MYSQL_PORT`. |
| A port is already in use | Run `stop-all.bat`, or find the process with `netstat -ano | findstr :8101`. |
| The frontend shows "API offline" | The API window is closed or crashed. Check its window for the error and run `start-all.bat` again. |
