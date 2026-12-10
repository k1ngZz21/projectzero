# API Reference

There are three independent FastAPI applications. Each one also publishes interactive documentation generated from the code:

| API | Base URL | Swagger UI | OpenAPI JSON |
|---|---|---|---|
| MySQL API (Messenger) | http://localhost:8101 | http://localhost:8101/docs | http://localhost:8101/openapi.json |
| MongoDB API (Booking) | http://localhost:8102 | http://localhost:8102/docs | http://localhost:8102/openapi.json |
| SQLite API (Inventory) | http://localhost:8103 | http://localhost:8103/docs | http://localhost:8103/openapi.json |

## Common conventions

- Request and response bodies are JSON. Times are ISO-8601 UTC strings.
- Authentication (Messenger and Booking only): `POST /api/auth/login` returns a `token`. Send it as `Authorization: Bearer <token>`. Tokens expire after 12 hours.
- Errors always have the form `{"detail": "readable message"}`. Booking conflicts also include `conflicts` and `steps`.

| Status | Meaning |
|---|---|
| 200 / 201 | Success / created |
| 400 | Business rule broken (for example, a slot in the past) |
| 401 | Missing, invalid or expired token |
| 403 | Logged in, but not allowed (not a member, not the owner, not the sender) |
| 404 | Not found, or not visible to this user |
| 409 | Conflict: duplicate, double booking, insufficient stock, category in use |
| 422 | Invalid input. One message lists every bad field. |
| 503 | The application's database is unreachable |

---

## 1. MySQL API (Messenger), port 8101

Every endpoint except `health`, `register` and `login` needs a bearer token.

### System and auth
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/health` | | `{status:"ok", service:"messenger-api", database:"mysql", server_version, schema:"messenger_db"}`. Returns 503 with `status:"down"` if MySQL is unreachable. |
| POST | `/api/auth/register` | `{username, display_name, email, password}` | username: 3-32 characters, `[A-Za-z0-9_]`. password: at least 8 characters. Returns `{token, user}` (201). Duplicate username or email returns 409. |
| POST | `/api/auth/login` | `{login, password}` | `login` is a username or an email. Returns `{token, user}`. |
| POST | `/api/auth/logout` | | Sets the user's status to offline. |

### Users and profiles
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/users/me` | | Current profile |
| PATCH | `/api/users/me` | `{display_name?, bio?, status?, avatar_color?}` | status is `online`, `away`, `busy` or `offline` |
| GET | `/api/users` | `?q=` | Search other users by name or username |
| GET | `/api/users/{user_id}` | | Public profile |

### Conversations
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/conversations` | | The user's conversations, with last message, `unread` and `urgent_unread` |
| POST | `/api/conversations/direct` | `{user_id}` | Opens the one-to-one chat. It is unique per pair, so the existing chat is returned if there is one. |
| POST | `/api/conversations/group` | `{title, description?, member_ids:[...]}` | **Runs the MySQL transaction.** The response includes `transaction.steps`. |
| GET | `/api/conversations/{id}` | | Details and members (members only) |
| PATCH | `/api/conversations/{id}` | `{title?, description?}` | Group owner or admin only |
| POST | `/api/conversations/{id}/members` | `{user_id}` | Add a member (owner or admin) |
| DELETE | `/api/conversations/{id}/members/{user_id}` | | Remove a member, or leave the group yourself. Ownership is transferred if the owner leaves. |
| DELETE | `/api/conversations/{id}` | | Delete a group (owner only). Messages are removed by cascade. |
| POST | `/api/conversations/{id}/read` | | Marks the conversation as read |

### Messages
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/conversations/{id}/messages` | `?before=<message id>&limit=50&priority=` | History, oldest first, with reactions. Use `before` to page back through older messages. |
| POST | `/api/conversations/{id}/messages` | `{body, priority}` | priority is `normal`, `important` or `urgent`. 1-4000 characters. |
| PATCH | `/api/messages/{id}` | `{body?, priority?}` | Sender only. Sets `edited_at`. |
| DELETE | `/api/messages/{id}` | | Sender only. Soft delete: the text is removed and the reactions are cleared. |
| POST | `/api/messages/{id}/reactions` | `{emoji}` | Toggles a reaction. Allowed: 👍 ❤️ 😂 😮 😢 ✅ |
| GET | `/api/messages/search` | `?q=&priority=` | Searches all conversations the user belongs to |

### Transaction demonstration
| Method | Path | Notes |
|---|---|---|
| GET | `/api/tx/state` | Current counts of `conversations` and `conversation_members` |
| GET | `/api/tx/log` | The last 50 transaction runs (newest first) |
| POST | `/api/tx/commit-demo` | `{title?}`. Creates a group of the current user plus 2 other users. Returns `committed:true` with `before`, `after` and `steps`. |
| POST | `/api/tx/rollback-demo` | Adds a member id that does not exist. FK error 1452 causes a ROLLBACK. Returns `before == after`, and `probe.found` is `false`. |

Example:
```bash
curl -s -X POST localhost:8101/api/auth/login -H "Content-Type: application/json" \
     -d '{"login":"alice","password":"password123"}'
curl -s -X POST localhost:8101/api/tx/rollback-demo -H "Authorization: Bearer <token>"
```

---

## 2. MongoDB API (Booking), port 8102

### System and customers
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/health` | | `{status:"ok", service:"booking-api", database:"mongodb", server_version, replica_set:"rs0", transactions_supported:true, schema:"booking_db"}` |
| POST | `/api/auth/register` | `{name, email, phone?, password}` | Returns 201 with `{token, customer}`. A duplicate email returns 409 (unique index). |
| POST | `/api/auth/login` | `{email, password}` | |
| GET | `/api/customers/me` | | Profile plus reservation statistics |

### Services and availability
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/services` | `?category=&q=` | Active services with `open_slots` and `next_available` |
| GET | `/api/services/{id}` | | One service |
| GET | `/api/services/{id}/calendar` | `?month=YYYY-MM` | Free seats per day, for the month view |
| GET | `/api/services/{id}/availability` | `?date=YYYY-MM-DD` | Slots of one day. With a token, each slot also shows `conflicts` (your overlapping bookings) and `booked_by_me`. |
| GET | `/api/availability/check` | `?slot_id=&seats=1` | Smart Availability check before booking: `{available, reasons, conflicts}` |
| GET | `/api/availability/conflicts` | | Audit: overbooked slots, overlapping customer bookings and the number of blocked attempts. `healthy:true` when the data is clean. |

### Reservations
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/reservations` | `?status=&service_id=&q=&from=&to=&when=upcoming\|past&sort=date_asc\|date_desc\|created_desc` | Your reservations, searched and filtered |
| POST | `/api/reservations` | `{slot_id, seats:1-10, notes?}` | **Runs the MongoDB transaction.** Returns 201 with `{reservation, confirmation, transaction}`. Double booking or overlap returns 409 with `conflicts`. |
| GET | `/api/reservations/{id}` | | Details and status history from `booking_logs` |
| PATCH | `/api/reservations/{id}` | `{slot_id?, seats?, notes?}` | Reschedule or change seats. This is also one transaction: release the old seats, check, reserve the new seats, log. |
| POST | `/api/reservations/{id}/cancel` | `{reason?}` | Transaction: set status `cancelled`, release the seats, log |
| GET | `/api/booking-logs` | `?limit=50` | Your booking activity, including blocked conflicts |

Reservation statuses: `confirmed`, `cancelled`, `completed`.

### Transaction demonstration
| Method | Path | Notes |
|---|---|---|
| GET | `/api/tx/state` | `?slot_id=` Counts of reservations and logs, and the slot's `booked` value |
| GET | `/api/tx/log` | The last 50 transaction runs |
| POST | `/api/tx/commit-demo` | `{slot_id?}`. Books the first suitable open slot. Returns `committed:true`, `before`, `after` and `steps`. |
| POST | `/api/tx/abort-demo` | `{slot_id?}`. The reservation and the `$inc` succeed, then the log insert fails the validator (code 121), so the transaction is ABORTED. `before == after`, and `probe.found` is `false`. |

---

## 3. SQLite API (Inventory), port 8103

There is no authentication. The operator name is sent as `performed_by` on each movement.

### System and dashboard
| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `{status:"ok", service:"inventory-api", database:"sqlite", server_version, file:"inventory.db", tables:[...]}`. Returns 503 if the database file is missing. |
| GET | `/api/dashboard` | Totals, today's movements, stock by category, top stock-outs, daily movements for 14 days, recent movements, alerts |
| GET | `/api/alerts/low-stock` | Products at or below their reorder level, with `severity` (`out`, `critical`, `low`) and `suggested_order` |

### Categories
| Method | Path | Body | Notes |
|---|---|---|---|
| GET | `/api/categories` | | Includes `product_count` and total `units` of each category |
| POST | `/api/categories` | `{name, description?}` | A duplicate name returns 409 |
| PATCH | `/api/categories/{id}` | `{name?, description?}` | |
| DELETE | `/api/categories/{id}` | | Returns 409 if the category still has products |

### Products
| Method | Path | Body / query | Notes |
|---|---|---|---|
| GET | `/api/products` | `?q=&category_id=&status=ok\|low\|out&sort=name\|sku\|quantity\|value\|updated` | Search by SKU, name or location |
| POST | `/api/products` | `{sku, name, category_id?, unit, unit_cost, unit_price, initial_quantity, reorder_level, location?}` | One transaction: insert the product, plus an `INITIAL` movement if the quantity is above 0 |
| GET | `/api/products/{id}` | | Product and `movement_summary` |
| PATCH | `/api/products/{id}` | same fields, all optional, except quantity | Quantity changes only through stock movements |
| DELETE | `/api/products/{id}` | | The movement history is kept (SKU and name are stored in each row) |
| GET | `/api/products/{id}/movements` | | Ledger of one product |

### Stock movements (Inventory Movement Tracker)
| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/api/stock/in` | `{product_id, quantity, reason, reference?, performed_by}` | Transaction: UPDATE plus ledger row |
| POST | `/api/stock/out` | same | **The mandatory transaction.** Insufficient stock returns 409 and a ROLLBACK. |
| POST | `/api/stock/adjust` | `{product_id, counted_quantity, reason, notes?, performed_by}` | reason is `stock_count`, `damaged`, `expired`, `lost`, `found` or `correction`. Writes a ledger row and a `stock_adjustments` row. |
| GET | `/api/transactions` | `?type=INITIAL\|STOCK_IN\|STOCK_OUT\|ADJUSTMENT&product_id=&q=&from=&to=&limit=100&offset=0` | Full movement history with previous and new stock |
| GET | `/api/adjustments` | | Stock count adjustments |

Every stock response contains `transaction.steps`, the step log of BEGIN, the reads and writes, and COMMIT or ROLLBACK.

### Transaction demonstration
| Method | Path | Notes |
|---|---|---|
| GET | `/api/tx/state` | `?product_id=` Product quantity and ledger counts |
| GET | `/api/tx/log` | The last 50 transaction runs |
| POST | `/api/tx/commit-demo` | `{product_id?, quantity}`. A real stock-out that commits. |
| POST | `/api/tx/rollback-demo` | `{product_id?, quantity, mode:"constraint"\|"insufficient"}`. `constraint`: the UPDATE runs, then the ledger insert fails a CHECK, so everything rolls back. `insufficient`: the stock check fails. In both modes `before == after`. |
