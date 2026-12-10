# Requirement Compliance Checklist

Status as of 2026-12-10. "Verified" means it was run on this machine: by the automated tests (`npm test`, 36/36 passing), by API smoke calls, or in the browser UI (screenshots in `docs/screenshots/`).

**Environment note:** during development the MySQL API ran against XAMPP **MariaDB 10.4** on port 3307, because the MySQL 8.0 (port 3306) admin password was not available. The SQL uses only MySQL 8.0.16+-compatible syntax. To use MySQL 8, set `MYSQL_PORT=3306` and `MYSQL_ADMIN_PASSWORD` in `.env`, then run `npm run setup:mysql`, `npm run seed` and `npm test`. **This has not been verified against MySQL 8 yet.**

| # | Requirement | Status | Evidence |
|---|---|---|---|
| A1 | MySQL: users, auth data, conversations, participants, PK/FK/constraints | ✅ Verified (MariaDB) | `api-mysql/schema.sql`: 6 tables, FKs with cascade, UNIQUE, CHECK; setup output lists the tables |
| A2 | SQLite: drafts, offline queue, cached data, persistence, transactions | ✅ Verified | `api-sqlite/schema.sql`; test "drafts survive an application restart" |
| A3 | MongoDB: messages, reactions, attachment metadata, flexible structure, indexes | ✅ Verified | `api-mongo/db.js` (validators + 7 indexes); `tests/mongo-api.test.js` |
| A4 | Each DB has a real purpose | ✅ | `docs/ARCHITECTURE.md` §2 |
| B1 | Three separate APIs, one per DB | ✅ Verified | 3 processes on ports 5101/5102/5103; each imports only its own driver |
| B2 | REST methods GET/POST/PUT/PATCH/DELETE | ✅ | `docs/API.md` |
| B3 | Validation + error handling + consistent JSON | ✅ Verified | `shared/http.js`; 422/409/401/403/503 tests in all suites |
| B4 | Frontend cannot reach DBs | ✅ | `web/server.js` serves static files only; browser config contains API URLs only |
| C1 | UI 1 MySQL: register/login, profile, create conversation, participants | ✅ Verified in browser | screenshots 01, 03 |
| C2 | UI 2 SQLite: drafts, queue, saved messages, sync status, restart persistence | ✅ Verified in browser | screenshot 04 (queue synced, failed items with errors, consistency check) |
| C3 | UI 3 MongoDB: messaging, history, reactions, edit/delete, search | ✅ Verified in browser | screenshot 02; send with card performed in UI |
| 3a | MySQL COMMIT/ROLLBACK (conversation + participants) | ✅ Verified | test "unknown participant ROLLs BACK: no partial conversation row remains" |
| 3b | SQLite COMMIT/ROLLBACK (queue + sync status) | ✅ Verified | test "failed transaction ROLLs BACK…" |
| 3c | MongoDB session COMMIT/ABORT (message + metadata) | ✅ Verified on replica set rs0 | test "COMMIT adds 1…; ABORT leaves no partial documents" |
| 3d | No fake cross-DB atomicity; retry/compensation instead | ✅ Verified | clientMsgId idempotency: integration test "retry never duplicates" |
| 3e | Transaction Demo UI: commit, abort, status, before/after counts, log, explanation | ✅ Verified in browser | screenshot 05; all 6 runs showed the expected status + "✓ Verified" |
| 4 | Architecture, ERD, SQLite schema, Mongo document diagram, transaction flow | ✅ | `docs/ARCHITECTURE.md` (Mermaid, matches the code) |
| 5 | Original feature: Message Context Cards (category, priority, expiry, description) | ✅ Verified | stored in MongoDB (validated), drafts/queue in SQLite; Context Board UI + `/context-cards` endpoint + tests |
| 6 | Responsive, clean UI with empty/loading/error states | ✅ | screenshots 01–06 (06 = 400px mobile) |
| 7 | Password hashing, parameterized SQL, env-based credentials, no secrets in frontend | ✅ Verified | bcrypt test; SQL-injection test; `.env` holds dummy test credentials only (committed on purpose); least-privilege DB user |
| 8 | Tests: users, conversations, messages, drafts, history, edit/delete, DB failure, invalid input, commit, rollback, sync | ✅ 36/36 pass | `npm test` |
| 9 | Deliverables: code, docs, setup/run/test instructions, screenshots, presentation guide | ✅ | `README.md`, `docs/` |

## Known limitations (honest list)

* Not verified on MySQL 8.0 yet (see the note above).
* Attachments store **metadata only** (name, type, size, or a link). File contents are not uploaded. The UI says so in the button tooltip.
* Updates arrive by polling every 4 s. There are no WebSockets.
* After logout, a token keeps working on APIs 2 and 3 until it expires (8 h by default), because only API 1 can see the session table.
* Message delivery and read status is per message: "read" means at least one other participant has read it.
* The UI does not fully reload after you run demo transactions: new "TX demo" conversations appear in the list after the next 30-second refresh.
