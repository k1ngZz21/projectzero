# 5. Messenger transaction flow: create a group conversation (MySQL)

Code: `create_group_transaction()` in [messenger/backend/transactions.py](../../messenger/backend/transactions.py). Used by `POST /api/conversations/group`, `POST /api/tx/commit-demo` and `POST /api/tx/rollback-demo`.

```mermaid
sequenceDiagram
    autonumber
    participant UI as Messenger UI :3100
    participant API as Messenger API :8101
    participant DB as MySQL messenger_db (InnoDB)

    UI->>API: POST /api/conversations/group {title, member_ids}
    API->>DB: BEGIN
    API->>DB: INSERT INTO conversations (type='group', title, created_by)
    DB-->>API: lastrowid = conversation id
    API->>DB: INSERT INTO conversation_members (... 'owner')
    loop each member
        API->>DB: INSERT INTO conversation_members (... 'member')
    end
    API->>DB: SELECT COUNT(*) FROM conversation_members WHERE conversation_id = ?
    alt every insert succeeded and count = members + 1 and count >= 3
        API->>DB: COMMIT
        API-->>UI: 201 conversation + steps
    else FK error 1452 (user missing), CHECK failure or validation failure
        API->>DB: ROLLBACK
        Note over DB: conversation row and earlier member rows are discarded
        API-->>UI: 400 {message, steps}
    end
```

**ABORT demonstration:** `rollback-demo` passes two real users plus `MAX(users.id) + 100000`. The conversation row and two member rows are inserted, then the third insert violates `fk_members_user`. After `ROLLBACK` the before/after snapshot (`COUNT(*)` of conversations and conversation_members, `MAX(conversations.id)`) is identical and `SELECT ... WHERE id = <the id used inside the transaction>` returns 0 rows.

Note: InnoDB does not reuse an AUTO_INCREMENT value consumed by a rolled-back insert, so the next committed group skips that id. This is normal MySQL behaviour and does not mean data was saved.
