# LinkUp – Presentation Guide (about 10 minutes)

Before the session: `npm start`, then `npm run seed` (first time only). Open http://localhost:5100 and sign in as **alice / LinkUp2026**. Open a second browser profile or private window signed in as **ben / LinkUp2026**.

## 1. The idea (1 min)

"LinkUp is a messenger where a message can carry a **Context Card**: Question, Announcement, Reminder or Important, with a priority and an expiry. The **Context Board** shows only what still matters, most urgent first, so nobody has to scroll through the whole chat."

## 2. Architecture (2 min) – show `docs/ARCHITECTURE.md` §1

* Three databases, three separate Node processes (APIs), one web UI. The UI never touches a database.
* **MySQL** holds the relational core: accounts, conversations, participants. It needs foreign keys and unique constraints.
* **SQLite** is the on-device store: drafts, the offline queue and caches. It is a single file and needs no server.
* **MongoDB** holds the flexible message documents: optional card, attachments, edit history, reactions, and full-text search.
* APIs talk only through HTTP. API 3 asks API 1 "is this user in the conversation?". API 2 sends queued messages to API 3 with an idempotency key.
* Point at the sidebar: each section is labelled with its database and API, and the status box shows all three APIs as up.

## 3. UI 1 – MySQL (1.5 min)

People & Conversations: edit the profile, then create a **Group** with two people. Point at the **Last MySQL transaction** box: START TRANSACTION, INSERT conversation, INSERT participants, validate count, COMMIT. Then show participant roles: make someone admin, remove someone.

## 4. UI 3 – MongoDB (2 min)

Chats → Capstone Team:
* Send a message with **◆ Context card** (Reminder, high priority, expires tomorrow).
* Open the **Context board** and filter by category.
* In Ben's window the message appears. Alice's status changes from *Sent* to *Delivered* to *Read*.
* React 👍, edit a message (→ "edited", ⓘ shows the history), delete one.
* Search "projector" or "meeting" (MongoDB text index).

## 5. UI 2 – SQLite (1.5 min)

* Type in the composer without sending, then go to Local Storage → **Drafts**.
* Press **Queue offline** in Chats. Local Storage → Offline queue shows *pending*, and pending_count matches.
* **Persistence:** stop the SQLite API (Ctrl+C in its terminal, or stop `npm start`) and start it again. "API process started" changes, but the drafts and the queue are still there.
* Optional: stop the MongoDB API, then send a message. It falls back to the queue automatically. Restart the API and press **Sync now**: the message is *synced* and appears in the chat exactly once.

## 6. Transactions Lab (2 min) – the key requirement

For each database press **Run COMMIT**, then **Run ROLLBACK / ABORT**:

| DB | How the failure is real | What to point at |
|---|---|---|
| MySQL | participant id 2147483000 violates FOREIGN KEY `fk_part_user` after the conversation row was inserted | conversations count unchanged → the inserted row was rolled back |
| SQLite | `last_result = 'corrupted'` violates the CHECK constraint after the queue row was inserted | queue rows and pending_count unchanged |
| MongoDB | a duplicate 👍 violates unique index `one_reaction_per_user_emoji` (E11000) after the message and event were inserted in the session | messages / reactions / events unchanged |

The before/after table, the step log and the "✓ Verified: no partial records" line come from real queries made after the transaction. The activity log at the bottom is read from each database's own log table.

Say clearly: "These are three separate transactions. We do **not** claim one atomic transaction across three databases. Between databases we use idempotent retries: the clientMsgId and its unique index."

## 7. Testing (30 s)

Run `npm test`: 36 tests in 4 suites, one per API plus integration, including connection-failure and rollback cases.

## Likely questions

* **Why does MongoDB need a replica set?** Multi-document transactions need the oplog, which exists only on replica sets and sharded clusters. We use a single-node set `rs0`.
* **What if MySQL is down?** Login fails (API 1 owns accounts). A signed-in user still sees the conversation list from the SQLite cache. API 3 refuses message access with 503 because it cannot verify membership, and sending falls back to the offline queue.
* **How do you prevent duplicates on retry?** Each queued message gets a UUID `client_msg_id`. MongoDB has a unique partial index on `clientMsgId`, and the API returns the existing document on a repeat.
* **Where are passwords?** In MySQL `auth_credentials.password_hash`, as bcrypt hashes. They are never returned by any endpoint.
