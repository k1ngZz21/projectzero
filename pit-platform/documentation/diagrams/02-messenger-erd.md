# 2. Messenger ERD (MySQL, `messenger_db`)

Source of truth: [messenger/database/schema.sql](../../messenger/database/schema.sql). All tables are InnoDB (needed for transactions and foreign keys).

```mermaid
erDiagram
    users ||--o{ conversations : "creates (created_by)"
    users ||--o{ conversation_members : "joins"
    conversations ||--|{ conversation_members : "has (ON DELETE CASCADE)"
    conversations ||--o{ messages : "contains (ON DELETE CASCADE)"
    users ||--o{ messages : "sends"
    messages ||--o{ message_reactions : "receives (ON DELETE CASCADE)"
    users ||--o{ message_reactions : "reacts"

    users {
        INT_UNSIGNED id PK
        VARCHAR_32 username UK
        VARCHAR_80 display_name
        VARCHAR_120 email UK
        VARCHAR_100 password_hash "bcrypt"
        VARCHAR_280 bio
        ENUM status "online|away|busy|offline"
        CHAR_7 avatar_color
        DATETIME_3 created_at
        DATETIME_3 last_seen_at
    }
    conversations {
        INT_UNSIGNED id PK
        ENUM type "direct|group"
        VARCHAR_100 title "required for groups (CHECK)"
        VARCHAR_280 description
        INT_UNSIGNED created_by FK
        VARCHAR_23 direct_key UK "lowId:highId, direct only (CHECK)"
        DATETIME_3 created_at
        DATETIME_3 updated_at
        DATETIME_3 last_message_at
    }
    conversation_members {
        INT_UNSIGNED conversation_id PK,FK
        INT_UNSIGNED user_id PK,FK
        ENUM role "owner|admin|member"
        DATETIME_3 joined_at
        BIGINT_UNSIGNED last_read_message_id
    }
    messages {
        BIGINT_UNSIGNED id PK
        INT_UNSIGNED conversation_id FK
        INT_UNSIGNED sender_id FK
        TEXT body "1..4000 chars (CHECK)"
        ENUM priority "normal|important|urgent"
        DATETIME_3 created_at
        DATETIME_3 edited_at
        DATETIME_3 deleted_at "soft delete"
    }
    message_reactions {
        BIGINT_UNSIGNED message_id PK,FK
        INT_UNSIGNED user_id PK,FK
        VARCHAR_16 emoji PK
        DATETIME_3 created_at
    }
```

Indexes: `idx_messages_conversation (conversation_id, id)` for paging, `idx_messages_priority (conversation_id, priority)` for the priority filter, `idx_members_user (user_id)` for the inbox, `idx_conversations_last_message`.

**Message Priority System:** `messages.priority` is an ENUM. The inbox query counts unread `urgent` messages separately (`urgent_unread`), the chat view can filter by priority, and the UI marks Important (amber bar + tag) and Urgent (red bar + tag + pinned "Urgent" strip).
