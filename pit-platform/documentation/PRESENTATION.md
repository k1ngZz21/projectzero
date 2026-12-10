# Lab Exam Demonstration Script

The demonstration takes about 15 minutes. Do the steps in this order.

## 0. Before the examiner arrives

1. Start MySQL/MariaDB (XAMPP, port 3307) and the MongoDB service.
2. Open a terminal in `pit-platform` and run `start-all.bat`.
3. Wait for six `UP` lines. Leave the six service windows open; they show live request logs.
4. Open three browser tabs: http://localhost:3100, http://localhost:3101 and http://localhost:3102.

## 1. Architecture (2 min)

1. Show [diagrams/01-system-architecture.md](diagrams/01-system-architecture.md): three frontends, three APIs, three databases, six ports.
2. Point to the six windows titled `API 8101`, `API 8102`, `API 8103`, `WEB 3100`, `WEB 3101` and `WEB 3102`.
3. Run `.venv\Scripts\python scripts\check_services.py`. It shows each API reporting a different engine: `mysql 10.4.32-MariaDB`, `mongodb 7.0.28, replica set rs0`, `sqlite 3.50.4`.
4. Open each `frontend/config.js` to show that each app calls only its own API.

## 2. Messenger, port 3100 (4 min)

1. Log in as `alice` / `password123`.
2. Open **Release 2.4 war room**. Send one message with each priority: Normal, Important (amber) and Urgent (red). Show the Urgent strip and the All / Important / Urgent filter.
3. Hover over a message: react with 👍, edit the text and change the priority, then delete a message.
4. Open **Search**, search for a word, and jump to the result.
5. Open the **Transaction demo** page (the last icon in the left rail):
   - Press **Run COMMIT**. Status `COMMITTED`. Before and after: conversations +1, members +3. The step log shows BEGIN, INSERT, VALIDATE, COMMIT.
   - Press **Run ROLLBACK test**. Status `ROLLED BACK`. The error is the foreign key violation (1452). Before equals after, and the probe query finds no conversation with the assigned id.
6. Optional: in MySQL run `SELECT COUNT(*) FROM messenger_db.conversations;` to confirm the count.

## 3. Booking, port 3101 (4 min)

1. Log in as `maria@example.com` / `password123`.
2. **Services**: show the service cards. Choose one and press **Choose a time**.
3. **Calendar**: pick a day. Slots that overlap Maria's existing bookings are marked as conflicts. Select one and press **Confirm booking**. The server refuses it with 409 and lists the conflicting codes (Smart Availability).
4. Pick a free slot and confirm. The confirmation card shows the code, and the transaction steps are listed.
5. **My reservations**: filter by status, open the reservation, reschedule it, then cancel it. The history timeline shows each change.
6. **Availability check**: the audit is healthy, with 0 overbooked slots, and it counts the blocked attempts.
7. **Transaction lab**:
   - **Run COMMIT**: reservations +1, the slot's `booked` +1.
   - **Run ABORT test**: the reservation and the seat update happen first. The booking log then fails the validator (error 121), so the transaction is aborted. Before equals after, and the reservation code is not found.

## 4. Inventory, port 3102 (4 min)

1. **Dashboard**: KPIs, low-stock alerts, the 14-day movement chart.
2. **Products**: search, filter by category, add a product with an opening quantity, edit it.
3. Press **Stock out** for a product. Ask for more than the available stock: the transaction rolls back and the message explains why. Then make a valid stock-out: the quantity drops.
4. **Movement tracker**: the new rows show type, quantity, previous stock, new stock, reason, operator and time.
5. **Transaction lab**:
   - **Run COMMIT**: quantity −N, ledger +1.
   - Set the failure mode to *Failure after the UPDATE* and press **Run ROLLBACK test**. The UPDATE runs, then the ledger insert fails a CHECK constraint. Before equals after: the quantity is restored.
   - Set the failure mode to *Insufficient stock* and press **Run ROLLBACK test** again. The stock check fails. Before equals after.

## 5. Evidence (1 min)

1. Run `run-tests.bat`. All four suites pass: 16 + 15 + 19 + 15 = 65 tests.
2. Show [COMPLIANCE.md](COMPLIANCE.md).

## Questions examiners often ask

| Question | Answer |
|---|---|
| Are the transactions real? | Yes. The demo pages call the same functions the app uses: `transactions.py`, `booking_tx.py` and `stock.py`. Each uses `BEGIN`/`COMMIT`/`ROLLBACK`, or `start_transaction`/`commit_transaction`/`abort_transaction` on the database. |
| How do you prove there was no partial write? | The failure is injected **after** some writes inside the same transaction. The page then shows identical before and after values from the database, plus a probe query for the row that was inserted. |
| Why does MongoDB need a replica set? | MongoDB supports multi-document transactions only on a replica set or a sharded cluster. `/api/health` reports `replica_set: rs0`. |
| Why MariaDB? | MariaDB is a MySQL-compatible server, used through the standard MySQL client library `pymysql`. The port and credentials can be changed with environment variables to use MySQL 8 instead. |
| What stops two people from taking the last seat? | A conditional `$inc` that matches only when `booked + seats <= capacity`, inside the transaction, plus a validator and a partial unique index. A 4-thread race test proves that only one request wins. |
