# LinkUp – API Reference

Three independent services. Every response is JSON:

```json
{ "ok": true,  "data": { ... }, "meta": { ... } }
{ "ok": false, "error": { "code": "VALIDATION_FAILED", "message": "Some fields are invalid", "details": { "email": "must be a valid email address" } } }
```

Authentication: `Authorization: Bearer <token>`. The token comes from API 1 (`/api/auth/login` or `/register`) and is accepted by all three APIs.

Common error codes: `400 BAD_JSON / BAD_ID`, `401 AUTH_REQUIRED / INVALID_TOKEN / SESSION_REVOKED / BAD_CREDENTIALS`, `403 FORBIDDEN / NOT_A_MEMBER`, `404 NOT_FOUND`, `409 DUPLICATE`, `413 TOO_LARGE`, `422 VALIDATION_FAILED / UNKNOWN_PARTICIPANT / CONSTRAINT_FAILED`, `423 ACCOUNT_LOCKED`, `503 DB_UNAVAILABLE / MEMBERSHIP_UNAVAILABLE`, `500 INTERNAL`.

Calls that run a transaction return the steps in `meta.transaction` (`outcome` and `steps[]`).

---

## API 1 – MySQL (`http://localhost:5101`)

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/api/health` | – | Server version and schema |
| POST | `/api/auth/register` | – | `{username, email, displayName, password}` → `{user, token, expiresAt}`. **Transaction**: users + auth_credentials |
| POST | `/api/auth/login` | – | `{login (username or email), password}`. Locks the account for 10 min after 5 failures |
| POST | `/api/auth/logout` | ✓ | Revokes the session (`auth_sessions.revoked_at`) |
| GET | `/api/auth/me` | ✓ | Current profile |
| GET | `/api/users?search=` | ✓ | Find people (max 25, email hidden) |
| GET | `/api/users/:id` | ✓ | Profile + number of shared conversations |
| PATCH | `/api/users/me` | ✓ | `{displayName?, bio?, avatarColor?, presence?}` |
| PUT | `/api/users/me/password` | ✓ | `{currentPassword, newPassword}`; revokes your other sessions |
| GET | `/api/conversations?archived=true` | ✓ | My conversations with participants |
| POST | `/api/conversations` | ✓ | `{type: direct\|group, title?, participantIds[]}`. **Transaction**: conversation + participants; unknown user → `422` + ROLLBACK. An existing direct chat returns `200` |
| GET | `/api/conversations/:id` | ✓ | One conversation (members only) |
| PATCH | `/api/conversations/:id` | ✓ | `{title?, isArchived?, muted?}` (rename: owner/admin, groups only) |
| GET | `/api/conversations/:id/membership` | ✓ | `{isMember, role}`, used by API 3 |
| POST | `/api/conversations/:id/participants` | ✓ owner/admin | `{userId, role?}` |
| PATCH | `/api/conversations/:id/participants/:userId` | ✓ owner | `{role: admin\|member}` |
| DELETE | `/api/conversations/:id/participants/:userId` | ✓ | Remove (owner/admin) or leave (self). **Transaction**: hands ownership over, or deletes the empty conversation |
| GET | `/api/demo/stats` | ✓ | Row counts |
| GET | `/api/demo/log` | ✓ | Last 30 `transaction_log` rows |
| POST | `/api/demo/transaction` | ✓ | `{mode: commit\|rollback}` → `{outcome, steps, before, after, verified, explanation}` |

## API 2 – SQLite (`http://localhost:5102`)

All routes except health need a token. All data is scoped to the token's user.

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | File path, SQLite version, file creation time, process start time |
| GET | `/api/drafts` | My drafts |
| GET / PUT / DELETE | `/api/drafts/:conversationId` | Read, upsert `{body, contextCard?}`, delete |
| GET | `/api/queue?status=` | Offline queue + `meta.sync` |
| POST | `/api/queue` | `{conversationId, body, contextCard?}`. **Transaction**: INSERT queue + UPDATE sync_state |
| POST | `/api/queue/:id/retry` | Reset a failed item to pending |
| DELETE | `/api/queue/:id` | Discard. **Transaction**: delete + decrement pending_count |
| GET | `/api/sync/status` | pending count, consistency check, last result |
| POST | `/api/sync` | Sends pending/failed items (< 5 attempts) to API 3 with `clientMsgId` |
| GET / PUT | `/api/cache/conversations` | Read / replace the snapshot `{conversations: [...]}` (**transaction**) |
| GET / POST | `/api/saved` | List / save `{messageId, conversationId, message, note?}` |
| DELETE | `/api/saved/:messageId` | Remove |
| GET | `/api/demo/stats`, `/api/demo/log` | Counts / `tx_log` |
| POST | `/api/demo/transaction` | `{mode: commit\|rollback, conversationId?}` |

## API 3 – MongoDB (`http://localhost:5103`)

All routes except health need a token. Conversation routes check membership with API 1.

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Version, replica set name, `transactionsSupported` |
| GET | `/api/conversations/:cid/messages?limit=&before=` | History, newest page first (returned oldest→newest). Marks others' messages *delivered* |
| POST | `/api/conversations/:cid/messages` | `{body, contextCard?, attachments?, clientMsgId?}`. **Transaction**: message + event + stats. A repeated `clientMsgId` returns `200` with `meta.duplicate` |
| POST | `/api/conversations/:cid/read` | Mark messages *read* |
| GET | `/api/conversations/:cid/context-cards?category=&includeExpired=` | Context Board, most urgent first; `meta.counts` per category |
| PATCH | `/api/messages/:id` | `{body}`; sender only, within 24 h. **Transaction**: update + editHistory + event |
| DELETE | `/api/messages/:id` | Soft delete; sender only. **Transaction**: wipe content + delete reactions + event |
| GET | `/api/messages/:id/history` | Previous versions + events |
| GET / POST | `/api/messages/:id/reactions` | List / add `{emoji}` (👍 ❤️ 😂 🎉 😮 🙏 ✅). **Transaction** |
| DELETE | `/api/messages/:id/reactions/:emoji` | Remove my reaction. **Transaction** |
| GET | `/api/search?q=&conversationId=&category=` | `$text` search over my conversations, regex fallback for partial words |
| GET | `/api/summaries?ids=1,2` | Last message, unread count, active cards per conversation |
| GET | `/api/demo/stats`, `/api/demo/log` | Counts / `tx_log` |
| POST | `/api/demo/transaction` | `{mode: commit\|abort, conversationId}` |

### Context card object (original feature)

```json
{ "category": "reminder", "priority": "high", "description": "Friday 9:00 – lab demo", "expiresAt": "2026-12-15T01:00:00.000Z" }
```

`category`: question, announcement, reminder or important (required). `priority`: low, normal, high or urgent (default normal). `description`: up to 140 characters. `expiresAt`: optional, must be in the future. Validation is the same in API 2 (drafts and queue) and API 3, and MongoDB enforces it again with `$jsonSchema`.
