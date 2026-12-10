# 1. Overall system architecture

Three independent applications. Each frontend is served on its own port and calls only its own API (enforced by each API's CORS allow-list). Each API owns exactly one database.

```mermaid
flowchart LR
    subgraph Browser
        M["Relay · Messenger<br/>HTML/CSS/JS<br/>localhost:3100"]
        B["Slotwise · Booking<br/>HTML/CSS/JS<br/>localhost:3101"]
        I["Stockroom · Inventory<br/>HTML/CSS/JS<br/>localhost:3102"]
    end

    subgraph APIs["Three separate FastAPI processes (uvicorn)"]
        MA["Messenger API<br/>messenger/backend/main.py<br/>localhost:8101"]
        BA["Booking API<br/>booking/backend/main.py<br/>localhost:8102"]
        IA["Inventory API<br/>inventory/backend/main.py<br/>localhost:8103"]
    end

    subgraph Databases
        MY[("MySQL-compatible server<br/>MariaDB 10.4 · port 3307<br/>database messenger_db<br/>InnoDB")]
        MO[("MongoDB 7.0<br/>replica set rs0 · port 27017<br/>database booking_db")]
        SQ[("SQLite 3.50<br/>file inventory/database/inventory.db<br/>WAL mode")]
    end

    M -- "REST/JSON + Bearer token<br/>CORS: only :3100" --> MA
    B -- "REST/JSON + Bearer token<br/>CORS: only :3101" --> BA
    I -- "REST/JSON<br/>CORS: only :3102" --> IA
    MA -- "PyMySQL<br/>user messenger_app" --> MY
    BA -- "PyMongo<br/>sessions + transactions" --> MO
    IA -- "sqlite3 (stdlib)" --> SQ
```

| Service | Folder | Port | Process | Talks to |
|---|---|---|---|---|
| Messenger frontend | `messenger/frontend` | 3100 | `python -m http.server 3100` | Messenger API only |
| Booking frontend | `booking/frontend` | 3101 | `python -m http.server 3101` | Booking API only |
| Inventory frontend | `inventory/frontend` | 3102 | `python -m http.server 3102` | Inventory API only |
| Messenger API | `messenger/backend` | 8101 | `uvicorn main:app --port 8101` | MySQL `messenger_db` |
| Booking API | `booking/backend` | 8102 | `uvicorn main:app --port 8102` | MongoDB `booking_db` |
| Inventory API | `inventory/backend` | 8103 | `uvicorn main:app --port 8103` | SQLite `inventory.db` |

No code is shared between the three applications: each backend has its own `config.py`, `db.py` and (where needed) `security.py`.
