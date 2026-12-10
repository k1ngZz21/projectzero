# LinkUp – Smart Messaging Platform

A messenger web app built for the Lab Exam / PIT. It uses **three databases, each behind its own API, each with its own UI section**:

| | Database | API (port) | UI section | Stores |
|---|---|---|---|---|
| 1 | **MySQL 8** | `api-mysql` (5101) | People & Conversations | users, credentials, sessions, conversations, participants |
| 2 | **SQLite** | `api-sqlite` (5102) | Local Storage | drafts, offline queue, sync status, cache, saved messages |
| 3 | **MongoDB 7** (replica set) | `api-mongo` (5103) | Chats | messages, reactions, events, stats |

The web UI runs on port **5100**. It also has a **Transactions Lab** that runs real COMMIT and ROLLBACK/ABORT operations on all three databases.

**Original feature – Message Context Cards.** A message can carry a card with a category (Question, Announcement, Reminder, Important), a priority, an optional expiry and a short description. Cards appear on the message and in the conversation's **Context Board**, sorted by urgency. Expired cards drop off the board.

Documentation:
* [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) – architecture diagram, MySQL ERD, SQLite schema, MongoDB documents, transaction flows
* [docs/API.md](docs/API.md) – every endpoint
* [docs/PRESENTATION.md](docs/PRESENTATION.md) – demo script for the lab exam
* [docs/COMPLIANCE.md](docs/COMPLIANCE.md) – requirement checklist with evidence
* [docs/screenshots/](docs/screenshots/)

---

## 1. Requirements

* Node.js **22.13 or newer** (tested on 24.14). SQLite needs no install: the APIs use Node's built-in `node:sqlite`.
* MySQL **8.0.16+** (MariaDB 10.4+ also works).
* MongoDB **6+** running as a **replica set**. Transactions do not work on a standalone server.

## 2. MongoDB replica set (one-time)

A single-node replica set is enough. On Windows (MongoDB service), add this to `C:\Program Files\MongoDB\Server\7.0\bin\mongod.cfg`:

```yaml
replication:
  replSetName: rs0
```

Then restart the service (`net stop MongoDB` and `net start MongoDB` in an admin terminal) and initiate the set once:

```bash
mongosh --eval "rs.initiate({_id:'rs0', members:[{_id:0, host:'localhost:27017'}]})"
```

Check it: `mongosh --eval "rs.status().ok"` prints `1`. With Docker instead:

```bash
docker run -d --name linkup-mongo -p 27017:27017 mongo:7 --replSet rs0 --bind_ip_all
docker exec linkup-mongo mongosh --eval "rs.initiate({_id:'rs0',members:[{_id:0,host:'localhost:27017'}]})"
```

## 3. Install and configure

```bash
npm install
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
```

Edit `.env`:

* `JWT_SECRET`: a long random string. Generate one with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`.
* `MYSQL_HOST`, `MYSQL_PORT`, and `MYSQL_ADMIN_USER` / `MYSQL_ADMIN_PASSWORD`: an admin account. Only the setup script uses it.
* `MYSQL_USER` / `MYSQL_PASSWORD`: the app account the setup script creates. Choose any strong password.
* `MONGO_URI` (default `mongodb://127.0.0.1:27017/?replicaSet=rs0`).

This is a test project, so `.env` is committed. It holds dummy credentials only (MySQL admin `dummy_admin` / `dummy_admin_123`, a local MariaDB test account). No credentials are sent to the browser.

## 4. Create the databases

```bash
npm run setup
```

This runs three scripts. Each one is safe to run again and never drops data:

* `setup:mysql` creates databases `linkup` and `linkup_test`, the least-privilege user (SELECT/INSERT/UPDATE/DELETE only) and the tables from `api-mysql/schema.sql`.
* `setup:mongo` checks the replica set and creates the collections, `$jsonSchema` validators and indexes in `linkup` and `linkup_test`.
* `setup:sqlite` creates `data/linkup-local.db` from `api-sqlite/schema.sql`.

## 5. Run

```bash
npm start            # starts all 4 processes; open http://localhost:5100
```

Or run each service separately, to show that the APIs are independent:

```bash
npm run start:mysql-api
npm run start:sqlite-api
npm run start:mongo-api
npm run start:web
```

Optional demo data, created through the APIs (start the APIs first):

```bash
npm run seed         # users alice, ben, carla, dan – password LinkUp2026
```

To clear all LinkUp data (only the LinkUp databases), run `node scripts/reset-data.js --yes`.

## 6. Test

The tests use the `linkup_test` databases and a temporary SQLite file. Your real data is not touched.

```bash
npm test                 # all 36 tests
npm run test:mysql       # API 1 only
npm run test:sqlite      # API 2 only (MongoDB API replaced by a fake)
npm run test:mongo       # API 3 only (membership stubbed)
npm run test:integration # all three APIs talking to each other
```

Covered: creating users, invalid input, SQL-injection strings, login and lockout, logout, conversations, participants, sending, history, delivery and read receipts, edit/delete permissions, reactions, search, Context Board, drafts, persistence after restart, offline queue, sync success, sync failure, idempotent retry, COMMIT and ROLLBACK/ABORT with before/after counts, and connection failures (`503`) on each database.

## 7. Project layout

```
api-mysql/   schema.sql, app.js (routes + transactions), server.js
api-sqlite/  schema.sql, db.js (open + transaction helper), app.js, server.js
api-mongo/   db.js (validators, indexes, transaction helper), app.js, server.js
shared/      env loader, JSON/HTTP helpers, auth check, context-card validation (no DB code)
web/         server.js (static + CSP) and public/ (vanilla JS UI, no build step)
scripts/     setup-*.js, start-all.js, seed.js, reset-data.js
tests/       node:test suites per API + integration
docs/        architecture, API, presentation guide, compliance, screenshots
```

## 8. Security notes

* Passwords are hashed with bcrypt (cost 11). Login uses a constant-time dummy comparison for unknown users and locks an account for 10 minutes after 5 failures.
* Every SQL statement is parameterized (mysql2 placeholders, SQLite prepared statements). The search uses `LIKE` with escaping. The only dynamic column names come from a fixed allow-list.
* MongoDB inputs are validated before queries, and `$jsonSchema` validates them again in the database. Regex search input is escaped.
* The MySQL app account has no DDL rights. CORS allows only the UI origin. The UI has a strict Content-Security-Policy and renders all user text with `textContent` (no HTML injection).
* Every error returns a consistent JSON body, and stack traces are never sent to the client.
