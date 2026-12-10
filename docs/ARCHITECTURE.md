# LinkUp – Architecture and Database Design

All diagrams below match the code in this repository (`api-*/schema.sql`, `api-mongo/db.js`, `api-*/app.js`).

## 1. System architecture

```mermaid
flowchart LR
  U([User / Browser])

  subgraph WEB["Web UI  ·  web/  ·  :5100 (static files, no DB access)"]
    UI1["UI 1 – People & Conversations"]
    UI2["UI 2 – Local Storage"]
    UI3["UI 3 – Chats"]
    LAB["Transactions Lab"]
  end

  subgraph API1["API 1 · api-mysql · :5101"]
    A1[Express + mysql2<br/>auth, users, conversations]
  end
  subgraph API2["API 2 · api-sqlite · :5102"]
    A2[Express + node:sqlite<br/>drafts, offline queue, cache]
  end
  subgraph API3["API 3 · api-mongo · :5103"]
    A3[Express + mongodb driver<br/>messages, reactions, search]
  end

  DB1[(MySQL 8<br/>database: linkup)]
  DB2[(SQLite file<br/>data/linkup-local.db)]
  DB3[(MongoDB 7 replica set rs0<br/>database: linkup)]

  U --> WEB
  UI1 -- REST/JSON --> A1
  UI2 -- REST/JSON --> A2
  UI3 -- REST/JSON --> A3
  UI3 -. drafts .-> A2
  LAB --> A1 & A2 & A3

  A1 -- SQL, parameterized --> DB1
  A2 -- SQL, prepared statements --> DB2
  A3 -- driver, sessions --> DB3

  A3 -- "GET /membership<br/>(who may read a conversation)" --> A1
  A2 -- "POST messages + clientMsgId<br/>(offline queue sync, retried)" --> A3
```

Rules the code follows:

* Each API connects only to its own database. The browser only calls the APIs.
* API 1 issues a signed login token (JWT, `JWT_SECRET`). All APIs verify it, so one sign-in works everywhere. API 1 also checks the `auth_sessions` row, so logout is immediate there. The other APIs accept the token until it expires (8 h by default).
* Cross-database data moves through APIs, never through shared tables:
  * **API 3 → API 1**: before reading or writing messages, API 3 asks API 1 whether the user is a participant. This result is cached for 20 s. If API 1 is down, API 3 answers `503 MEMBERSHIP_UNAVAILABLE` and does not guess.
  * **API 2 → API 3**: the offline queue is sent with a `clientMsgId` idempotency key. MongoDB has a unique index on that key. A retry after a lost response returns the original message, never a duplicate. Failed items keep `status = failed`, `attempts` and `last_error`, and are retried up to 5 times. This is the compensation/retry mechanism. There is **no** distributed (cross-database) transaction.

## 2. Responsibilities

| Database | API | Owns | Why this database |
|---|---|---|---|
| MySQL | API 1 | users, credentials, sessions, conversations, participants | Relational data with strict integrity: FKs, unique keys, CHECK constraints |
| SQLite | API 2 | drafts, offline queue, sync state, conversation cache, saved messages | Single-file embedded store on the user's device. Survives restarts, needs no server |
| MongoDB | API 3 | messages, reactions, message events, conversation stats | Flexible documents (optional context card, attachments, edit history), text search |

## 3. MySQL ERD (API 1)

```mermaid
erDiagram
  users ||--|| auth_credentials : "has"
  users ||--o{ auth_sessions : "signs in with"
  users ||--o{ conversations : "creates (created_by)"
  users ||--o{ conversation_participants : "joins"
  conversations ||--|{ conversation_participants : "has"

  users {
    INT id PK
    VARCHAR username UK "3-32, lowercase"
    VARCHAR email UK
    VARCHAR display_name
    VARCHAR bio "nullable, 280"
    CHAR avatar_color "CHECK #RRGGBB"
    ENUM presence "online|away|busy|offline"
    DATETIME created_at
    DATETIME updated_at
  }
  auth_credentials {
    INT user_id PK,FK "ON DELETE CASCADE"
    VARCHAR password_hash "bcrypt cost 11"
    TINYINT failed_attempts
    DATETIME locked_until "lockout after 5 fails"
    DATETIME password_changed_at
  }
  auth_sessions {
    CHAR id PK "JWT jti"
    INT user_id FK
    VARCHAR user_agent
    DATETIME issued_at
    DATETIME expires_at
    DATETIME revoked_at "set by logout"
  }
  conversations {
    INT id PK
    ENUM type "direct|group"
    VARCHAR title "CHECK required for group"
    INT created_by FK
    VARCHAR direct_key UK "minId:maxId, no duplicate DMs"
    TINYINT is_archived
    DATETIME created_at
    DATETIME updated_at
  }
  conversation_participants {
    INT conversation_id PK,FK "ON DELETE CASCADE"
    INT user_id PK,FK "ON DELETE CASCADE"
    ENUM role "owner|admin|member"
    DATETIME joined_at
    TINYINT muted
  }
  transaction_log {
    BIGINT id PK
    VARCHAR operation
    ENUM outcome "COMMIT|ROLLBACK"
    INT user_id
    VARCHAR detail
    DATETIME created_at
  }
```

`transaction_log` has no foreign keys on purpose: it is written after a rollback too, and it describes rows that may not exist.

## 4. SQLite schema (API 2)

```mermaid
erDiagram
  sync_state ||--o{ offline_queue : "pending_count = unsynced rows (same user_id)"
  drafts {
    INTEGER id PK
    INTEGER user_id "UNIQUE(user_id, conversation_id)"
    INTEGER conversation_id
    TEXT body "CHECK length 1..4000"
    TEXT context_card "JSON, CHECK json_valid"
    TEXT created_at
    TEXT updated_at
  }
  offline_queue {
    INTEGER id PK
    TEXT client_msg_id UK "idempotency key"
    INTEGER user_id
    INTEGER conversation_id
    TEXT body
    TEXT context_card "JSON"
    TEXT status "CHECK pending|syncing|synced|failed"
    INTEGER attempts "CHECK >= 0"
    TEXT last_error
    TEXT remote_message_id "MongoDB _id after sync"
    TEXT created_at
    TEXT synced_at
  }
  sync_state {
    INTEGER user_id PK
    INTEGER pending_count "CHECK >= 0"
    TEXT last_sync_at
    TEXT last_result "CHECK never|ok|partial|failed"
    TEXT last_message
  }
  cached_conversations {
    INTEGER user_id PK
    INTEGER conversation_id PK
    TEXT payload "JSON snapshot from API 1"
    TEXT cached_at
  }
  saved_messages {
    INTEGER user_id PK
    TEXT message_id PK
    INTEGER conversation_id
    TEXT payload "JSON copy from API 3"
    TEXT note
    TEXT saved_at
  }
  tx_log {
    INTEGER id PK
    TEXT operation
    TEXT outcome "COMMIT|ROLLBACK"
    INTEGER user_id
    TEXT detail
    TEXT created_at
  }
  device_meta {
    TEXT key PK
    TEXT value "created_at of the file"
  }
```

User and conversation ids are stored as plain integers here. They refer to MySQL rows in another database, so SQLite cannot enforce them with foreign keys.

## 5. MongoDB document structure (API 3)

```mermaid
classDiagram
  class messages {
    ObjectId _id
    int conversationId  «MySQL conversations.id»
    int senderId        «MySQL users.id»
    string senderName
    string body         «≤ 4000»
    string? clientMsgId «unique, partial index»
    ContextCard? contextCard
    Attachment[] attachments «≤ 5»
    string status       «sent | delivered | read»
    int[] deliveredTo
    int[] readBy
    bool edited
    Edit[] editHistory
    bool deleted
    object reactionCounts «emoji -> count»
    date createdAt
    date updatedAt
  }
  class ContextCard {
    string category  «question | announcement | reminder | important»
    string priority  «low | normal | high | urgent»
    string? description «≤ 140»
    date? expiresAt
  }
  class Attachment {
    string kind «file | link»
    string name
    string? mimeType
    long? sizeBytes
    string? url
  }
  class reactions {
    ObjectId _id
    ObjectId messageId
    int conversationId
    int userId
    string emoji
    date createdAt
  }
  class message_events {
    ObjectId messageId
    int conversationId
    string type «created | edited | deleted»
    int actorId
    date at
  }
  class conversation_stats {
    int conversationId «unique»
    int messageCount
    date lastMessageAt
    string lastMessagePreview
    string lastSenderName
  }
  messages *-- ContextCard
  messages *-- Attachment
  messages "1" --> "*" reactions : messageId
  messages "1" --> "*" message_events : messageId
```

Indexes (from `ensureSchema` in `api-mongo/db.js`):

| Collection | Index | Purpose |
|---|---|---|
| messages | `{conversationId:1, createdAt:-1}` | history paging |
| messages | `{clientMsgId:1}` unique, partial | idempotent offline sync |
| messages | text on `body` (weight 3) + `contextCard.description` | message search |
| messages | `{conversationId, contextCard.category, contextCard.expiresAt}` partial | Context Board |
| reactions | `{messageId, userId, emoji}` unique | one reaction per user per emoji (also triggers the ABORT demo) |
| conversation_stats | `{conversationId}` unique | upsert target |

`messages`, `reactions` and `message_events` have `$jsonSchema` validators with `validationLevel: strict`.

## 6. Transaction flows (COMMIT and ABORT)

```mermaid
sequenceDiagram
  autonumber
  participant UI as Transactions Lab / UI
  participant A1 as API 1
  participant MY as MySQL
  UI->>A1: POST /api/conversations (or /api/demo/transaction)
  A1->>MY: START TRANSACTION
  A1->>MY: INSERT conversations
  A1->>MY: INSERT conversation_participants (xN)
  alt every insert valid
    A1->>MY: SELECT COUNT(*) participants = N ?
    A1->>MY: COMMIT
    A1-->>UI: 201 outcome COMMIT + steps
  else FK violation (unknown user) / count mismatch
    A1->>MY: ROLLBACK (conversation row is undone too)
    A1-->>UI: 422 outcome ROLLBACK + steps
  end
  A1->>MY: INSERT transaction_log (outside the transaction)
```

```mermaid
sequenceDiagram
  autonumber
  participant UI as UI
  participant A2 as API 2
  participant SL as SQLite
  UI->>A2: POST /api/queue
  A2->>SL: BEGIN IMMEDIATE
  A2->>SL: INSERT offline_queue
  A2->>SL: UPDATE sync_state SET pending_count = pending_count + 1
  alt OK
    A2->>SL: COMMIT
  else CHECK constraint fails (demo: last_result = 'corrupted')
    A2->>SL: ROLLBACK (queue row removed too)
  end
  A2->>SL: INSERT tx_log
```

```mermaid
sequenceDiagram
  autonumber
  participant UI as UI
  participant A3 as API 3
  participant MG as MongoDB (rs0)
  UI->>A3: POST /api/conversations/:id/messages
  A3->>MG: startSession() / startTransaction(snapshot, majority)
  A3->>MG: messages.insertOne
  A3->>MG: message_events.insertOne
  A3->>MG: reactions.insertOne (demo only)
  A3->>MG: conversation_stats.updateOne (upsert)
  alt all writes OK
    A3->>MG: commitTransaction()
  else E11000 duplicate reaction (demo) / validation error
    A3->>MG: abortTransaction() (message + event discarded)
  end
  A3->>MG: tx_log.insertOne
```

Other transactions in normal use: register (users + auth_credentials), leave conversation (delete participant + hand over ownership or delete the empty conversation), discard queue item, mark synced, refresh cache, edit / delete message, add / remove reaction.
