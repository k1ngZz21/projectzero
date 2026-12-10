"""Messenger API: FastAPI + MySQL. Port 8101.

Run:  uvicorn main:app --port 8101   (from messenger/backend)
"""
import re

import pymysql
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, field_validator

import transactions as tx
from config import settings
from db import connection, execute, fetch_all, fetch_one, get_db
from security import hash_password, issue_token, read_token, verify_password

app = FastAPI(title="Messenger API (MySQL)", version="1.0.0",
              description="Users, conversations and messages stored in MySQL.")
app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins,
                   allow_methods=["*"], allow_headers=["*"])

PRIORITIES = ("normal", "important", "urgent")
STATUSES = ("online", "away", "busy", "offline")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
ALLOWED_REACTIONS = ("👍", "❤️", "😂", "😮", "😢", "✅")


# --------------------------------------------------------------------------- errors
@app.exception_handler(pymysql.err.OperationalError)
async def db_unavailable(_: Request, exc: pymysql.err.OperationalError):
    return JSONResponse(status_code=503, content={"detail": "Database unavailable: cannot reach MySQL"})


@app.exception_handler(RequestValidationError)
async def invalid_input(_: Request, exc: RequestValidationError):
    problems = []
    for err in exc.errors():
        field = ".".join(str(p) for p in err["loc"] if p != "body")
        problems.append(f"{field}: {err['msg']}" if field else err["msg"])
    return JSONResponse(status_code=422, content={"detail": "; ".join(problems)})


# --------------------------------------------------------------------------- models
class RegisterIn(BaseModel):
    username: str = Field(min_length=3, max_length=32, pattern=r"^[A-Za-z0-9_]+$")
    display_name: str = Field(min_length=1, max_length=80)
    email: str = Field(max_length=120)
    password: str = Field(min_length=8, max_length=128)

    @field_validator("email")
    @classmethod
    def check_email(cls, v: str) -> str:
        if not EMAIL_RE.match(v):
            raise ValueError("must be a valid email address")
        return v.lower()

    @field_validator("display_name")
    @classmethod
    def strip_name(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("cannot be blank")
        return v.strip()


class LoginIn(BaseModel):
    login: str = Field(min_length=1, max_length=120)
    password: str = Field(min_length=1, max_length=128)


class ProfileIn(BaseModel):
    display_name: str | None = Field(default=None, min_length=1, max_length=80)
    bio: str | None = Field(default=None, max_length=280)
    status: str | None = None
    avatar_color: str | None = None

    @field_validator("status")
    @classmethod
    def check_status(cls, v):
        if v is not None and v not in STATUSES:
            raise ValueError(f"must be one of {', '.join(STATUSES)}")
        return v

    @field_validator("avatar_color")
    @classmethod
    def check_color(cls, v):
        if v is not None and not COLOR_RE.match(v):
            raise ValueError("must be a hex colour like #3d5a80")
        return v


class DirectIn(BaseModel):
    user_id: int = Field(gt=0)


class GroupIn(BaseModel):
    title: str = Field(min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=280)
    member_ids: list[int] = Field(min_length=2, max_length=50)


class ConversationPatch(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=280)


class MemberIn(BaseModel):
    user_id: int = Field(gt=0)


class MessageIn(BaseModel):
    body: str = Field(min_length=1, max_length=4000)
    priority: str = "normal"

    @field_validator("body")
    @classmethod
    def not_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("message cannot be blank")
        return v

    @field_validator("priority")
    @classmethod
    def check_priority(cls, v: str) -> str:
        if v not in PRIORITIES:
            raise ValueError("must be normal, important or urgent")
        return v


class MessagePatch(BaseModel):
    body: str | None = Field(default=None, min_length=1, max_length=4000)
    priority: str | None = None

    @field_validator("priority")
    @classmethod
    def check_priority(cls, v):
        if v is not None and v not in PRIORITIES:
            raise ValueError("must be normal, important or urgent")
        return v


class ReactionIn(BaseModel):
    emoji: str

    @field_validator("emoji")
    @classmethod
    def check_emoji(cls, v: str) -> str:
        if v not in ALLOWED_REACTIONS:
            raise ValueError(f"must be one of {' '.join(ALLOWED_REACTIONS)}")
        return v


class TxDemoIn(BaseModel):
    title: str | None = Field(default=None, max_length=100)


# --------------------------------------------------------------------------- auth
PUBLIC_USER = "id, username, display_name, email, bio, status, avatar_color, created_at, last_seen_at"


def current_user(authorization: str | None = Header(default=None), conn=Depends(get_db)) -> dict:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(401, "Sign in required")
    user_id = read_token(authorization[7:])
    if user_id is None:
        raise HTTPException(401, "Session expired or invalid. Sign in again")
    user = fetch_one(conn, f"SELECT {PUBLIC_USER} FROM users WHERE id=%s", (user_id,))
    if not user:
        raise HTTPException(401, "Account no longer exists")
    return user


def require_member(conn, conversation_id: int, user_id: int) -> dict:
    row = fetch_one(conn,
                    "SELECT c.*, m.role FROM conversations c JOIN conversation_members m "
                    "ON m.conversation_id=c.id AND m.user_id=%s WHERE c.id=%s",
                    (user_id, conversation_id))
    if not row:
        raise HTTPException(404, "Conversation not found")
    return row


# --------------------------------------------------------------------------- health
@app.get("/api/health", tags=["system"])
def health():
    try:
        with connection() as conn:
            info = fetch_one(conn, "SELECT VERSION() AS version, DATABASE() AS db")
    except pymysql.MySQLError as exc:
        return JSONResponse(status_code=503, content={
            "status": "down", "database": "mysql", "detail": str(exc.args[-1] if exc.args else exc)})
    return {"status": "ok", "service": "messenger-api", "database": "mysql",
            "server_version": info["version"], "schema": info["db"]}


# --------------------------------------------------------------------------- auth routes
@app.post("/api/auth/register", status_code=201, tags=["auth"])
def register(body: RegisterIn, conn=Depends(get_db)):
    taken = fetch_one(conn, "SELECT username, email FROM users WHERE username=%s OR email=%s",
                      (body.username, body.email))
    if taken:
        field = "Username" if taken["username"].lower() == body.username.lower() else "Email"
        raise HTTPException(409, f"{field} is already registered")
    try:
        user_id = execute(conn,
                          "INSERT INTO users (username, display_name, email, password_hash, status) "
                          "VALUES (%s, %s, %s, %s, 'online')",
                          (body.username, body.display_name, body.email, hash_password(body.password)))
    except pymysql.err.IntegrityError:
        raise HTTPException(409, "Username or email is already registered")
    user = fetch_one(conn, f"SELECT {PUBLIC_USER} FROM users WHERE id=%s", (user_id,))
    return {"token": issue_token(user_id), "user": user}


@app.post("/api/auth/login", tags=["auth"])
def login(body: LoginIn, conn=Depends(get_db)):
    row = fetch_one(conn, "SELECT id, password_hash FROM users WHERE username=%s OR email=%s",
                    (body.login, body.login.lower()))
    if not row or not verify_password(body.password, row["password_hash"]):
        raise HTTPException(401, "Wrong username or password")
    execute(conn, "UPDATE users SET status='online', last_seen_at=CURRENT_TIMESTAMP(3) WHERE id=%s",
            (row["id"],))
    user = fetch_one(conn, f"SELECT {PUBLIC_USER} FROM users WHERE id=%s", (row["id"],))
    return {"token": issue_token(row["id"]), "user": user}


@app.post("/api/auth/logout", tags=["auth"])
def logout(user=Depends(current_user), conn=Depends(get_db)):
    execute(conn, "UPDATE users SET status='offline', last_seen_at=CURRENT_TIMESTAMP(3) WHERE id=%s",
            (user["id"],))
    return {"ok": True}


# --------------------------------------------------------------------------- users
@app.get("/api/users/me", tags=["users"])
def me(user=Depends(current_user)):
    return user


@app.patch("/api/users/me", tags=["users"])
def update_me(body: ProfileIn, user=Depends(current_user), conn=Depends(get_db)):
    changes = body.model_dump(exclude_none=True)
    if "display_name" in changes:
        changes["display_name"] = changes["display_name"].strip()
        if not changes["display_name"]:
            raise HTTPException(422, "display_name: cannot be blank")
    if changes:
        cols = ", ".join(f"{k}=%s" for k in changes)
        execute(conn, f"UPDATE users SET {cols} WHERE id=%s", (*changes.values(), user["id"]))
    return fetch_one(conn, f"SELECT {PUBLIC_USER} FROM users WHERE id=%s", (user["id"],))


@app.get("/api/users", tags=["users"])
def list_users(q: str = Query(default="", max_length=80), user=Depends(current_user), conn=Depends(get_db)):
    like = f"%{_escape_like(q)}%"
    return fetch_all(conn,
                     "SELECT id, username, display_name, bio, status, avatar_color, last_seen_at FROM users "
                     "WHERE id<>%s AND (username LIKE %s OR display_name LIKE %s) "
                     "ORDER BY display_name LIMIT 50", (user["id"], like, like))


@app.get("/api/users/{user_id}", tags=["users"])
def get_user(user_id: int, _=Depends(current_user), conn=Depends(get_db)):
    row = fetch_one(conn,
                    "SELECT id, username, display_name, bio, status, avatar_color, created_at, last_seen_at "
                    "FROM users WHERE id=%s", (user_id,))
    if not row:
        raise HTTPException(404, "User not found")
    return row


# --------------------------------------------------------------------------- conversations
def _members_for(conn, conversation_ids: list[int]) -> dict[int, list[dict]]:
    if not conversation_ids:
        return {}
    marks = ",".join(["%s"] * len(conversation_ids))
    rows = fetch_all(conn,
                     "SELECT cm.conversation_id, cm.role, u.id, u.username, u.display_name, u.avatar_color, u.status "
                     f"FROM conversation_members cm JOIN users u ON u.id=cm.user_id "
                     f"WHERE cm.conversation_id IN ({marks}) ORDER BY cm.joined_at", conversation_ids)
    grouped: dict[int, list[dict]] = {}
    for r in rows:
        cid = r.pop("conversation_id")
        grouped.setdefault(cid, []).append(r)
    return grouped


def _conversation_view(conv: dict, members: list[dict], me_id: int) -> dict:
    if conv["type"] == "direct":
        other = next((m for m in members if m["id"] != me_id), None)
        conv["display_title"] = other["display_name"] if other else "Direct chat"
        conv["peer"] = other
    else:
        conv["display_title"] = conv["title"]
    conv["members"] = members
    return conv


@app.get("/api/conversations", tags=["conversations"])
def list_conversations(user=Depends(current_user), conn=Depends(get_db)):
    rows = fetch_all(conn, """
        SELECT c.id, c.type, c.title, c.description, c.created_by, c.created_at, c.last_message_at,
               m.role, m.last_read_message_id,
               lm.id AS last_message_id, lm.body AS last_body, lm.priority AS last_priority,
               lm.created_at AS last_created_at, lm.deleted_at AS last_deleted_at,
               ls.display_name AS last_sender_name,
               (SELECT COUNT(*) FROM messages x WHERE x.conversation_id=c.id AND x.deleted_at IS NULL
                  AND x.sender_id<>%s AND x.id > COALESCE(m.last_read_message_id,0)) AS unread,
               (SELECT COUNT(*) FROM messages x WHERE x.conversation_id=c.id AND x.deleted_at IS NULL
                  AND x.sender_id<>%s AND x.priority='urgent'
                  AND x.id > COALESCE(m.last_read_message_id,0)) AS urgent_unread
        FROM conversation_members m
        JOIN conversations c ON c.id=m.conversation_id
        LEFT JOIN messages lm ON lm.id=(SELECT MAX(id) FROM messages WHERE conversation_id=c.id)
        LEFT JOIN users ls ON ls.id=lm.sender_id
        WHERE m.user_id=%s
        ORDER BY COALESCE(c.last_message_at, c.created_at) DESC""", (user["id"], user["id"], user["id"]))
    members = _members_for(conn, [r["id"] for r in rows])
    for r in rows:
        if r["last_deleted_at"]:
            r["last_body"] = None
        _conversation_view(r, members.get(r["id"], []), user["id"])
    return rows


@app.post("/api/conversations/direct", status_code=201, tags=["conversations"])
def open_direct(body: DirectIn, user=Depends(current_user), conn=Depends(get_db)):
    if body.user_id == user["id"]:
        raise HTTPException(400, "You cannot start a direct chat with yourself")
    if not fetch_one(conn, "SELECT id FROM users WHERE id=%s", (body.user_id,)):
        raise HTTPException(404, "User not found")
    low, high = sorted((user["id"], body.user_id))
    key = f"{low}:{high}"
    existing = fetch_one(conn, "SELECT id FROM conversations WHERE direct_key=%s", (key,))
    if existing:
        conv_id = existing["id"]
        execute(conn, "INSERT IGNORE INTO conversation_members (conversation_id, user_id, role) "
                      "VALUES (%s,%s,'member'),(%s,%s,'member')",
                (conv_id, low, conv_id, high))
    else:
        conn.begin()
        try:
            conv_id = execute(conn, "INSERT INTO conversations (type, created_by, direct_key) VALUES ('direct', %s, %s)",
                              (user["id"], key))
            execute(conn, "INSERT INTO conversation_members (conversation_id, user_id, role) "
                          "VALUES (%s,%s,'member'),(%s,%s,'member')", (conv_id, low, conv_id, high))
            conn.commit()
        except pymysql.MySQLError:
            conn.rollback()
            raise HTTPException(409, "Could not open the conversation. Try again")
    return get_conversation(conv_id, user, conn)


@app.post("/api/conversations/group", status_code=201, tags=["conversations"])
def create_group(body: GroupIn, user=Depends(current_user), conn=Depends(get_db)):
    result = tx.create_group_transaction(conn, user["id"], body.title.strip(), body.description,
                                         body.member_ids, scenario="create-group")
    if not result["committed"]:
        raise HTTPException(400, {"message": result["error"], "steps": result["steps"]})
    conv = get_conversation(result["conversation_id"], user, conn)
    conv["transaction"] = result["steps"]
    return conv


@app.get("/api/conversations/{conversation_id}", tags=["conversations"])
def get_conversation(conversation_id: int, user=Depends(current_user), conn=Depends(get_db)):
    conv = require_member(conn, conversation_id, user["id"])
    members = _members_for(conn, [conversation_id]).get(conversation_id, [])
    return _conversation_view(conv, members, user["id"])


@app.patch("/api/conversations/{conversation_id}", tags=["conversations"])
def update_conversation(conversation_id: int, body: ConversationPatch, user=Depends(current_user),
                        conn=Depends(get_db)):
    conv = require_member(conn, conversation_id, user["id"])
    if conv["type"] != "group":
        raise HTTPException(400, "Only group conversations can be renamed")
    if conv["role"] not in ("owner", "admin"):
        raise HTTPException(403, "Only the owner or an admin can edit this group")
    changes = body.model_dump(exclude_none=True)
    if changes:
        cols = ", ".join(f"{k}=%s" for k in changes)
        execute(conn, f"UPDATE conversations SET {cols} WHERE id=%s", (*changes.values(), conversation_id))
    return get_conversation(conversation_id, user, conn)


@app.post("/api/conversations/{conversation_id}/members", status_code=201, tags=["conversations"])
def add_member(conversation_id: int, body: MemberIn, user=Depends(current_user), conn=Depends(get_db)):
    conv = require_member(conn, conversation_id, user["id"])
    if conv["type"] != "group":
        raise HTTPException(400, "Members can only be added to group conversations")
    if conv["role"] not in ("owner", "admin"):
        raise HTTPException(403, "Only the owner or an admin can add members")
    if not fetch_one(conn, "SELECT id FROM users WHERE id=%s", (body.user_id,)):
        raise HTTPException(404, "User not found")
    if fetch_one(conn, "SELECT 1 AS x FROM conversation_members WHERE conversation_id=%s AND user_id=%s",
                 (conversation_id, body.user_id)):
        raise HTTPException(409, "User is already a member")
    execute(conn, "INSERT INTO conversation_members (conversation_id, user_id) VALUES (%s,%s)",
            (conversation_id, body.user_id))
    return get_conversation(conversation_id, user, conn)


@app.delete("/api/conversations/{conversation_id}/members/{user_id}", tags=["conversations"])
def remove_member(conversation_id: int, user_id: int, user=Depends(current_user), conn=Depends(get_db)):
    conv = require_member(conn, conversation_id, user["id"])
    if conv["type"] != "group":
        raise HTTPException(400, "Use delete conversation for direct chats")
    leaving_self = user_id == user["id"]
    if not leaving_self and conv["role"] not in ("owner", "admin"):
        raise HTTPException(403, "Only the owner or an admin can remove members")
    target = fetch_one(conn, "SELECT role FROM conversation_members WHERE conversation_id=%s AND user_id=%s",
                       (conversation_id, user_id))
    if not target:
        raise HTTPException(404, "User is not a member")
    if target["role"] == "owner" and not leaving_self:
        raise HTTPException(403, "The owner cannot be removed")
    conn.begin()
    try:
        execute(conn, "DELETE FROM conversation_members WHERE conversation_id=%s AND user_id=%s",
                (conversation_id, user_id))
        left = fetch_one(conn, "SELECT user_id FROM conversation_members WHERE conversation_id=%s "
                               "ORDER BY role='admin' DESC, joined_at LIMIT 1", (conversation_id,))
        if left is None:
            execute(conn, "DELETE FROM conversations WHERE id=%s", (conversation_id,))
        elif target["role"] == "owner":
            execute(conn, "UPDATE conversation_members SET role='owner' WHERE conversation_id=%s AND user_id=%s",
                    (conversation_id, left["user_id"]))
        conn.commit()
    except pymysql.MySQLError:
        conn.rollback()
        raise
    return {"ok": True, "left": leaving_self}


@app.delete("/api/conversations/{conversation_id}", tags=["conversations"])
def delete_conversation(conversation_id: int, user=Depends(current_user), conn=Depends(get_db)):
    conv = require_member(conn, conversation_id, user["id"])
    if conv["type"] == "group" and conv["role"] != "owner":
        raise HTTPException(403, "Only the group owner can delete the group")
    execute(conn, "DELETE FROM conversations WHERE id=%s", (conversation_id,))
    return {"ok": True}


@app.post("/api/conversations/{conversation_id}/read", tags=["conversations"])
def mark_read(conversation_id: int, user=Depends(current_user), conn=Depends(get_db)):
    require_member(conn, conversation_id, user["id"])
    execute(conn, "UPDATE conversation_members SET last_read_message_id="
                  "(SELECT MAX(id) FROM messages WHERE conversation_id=%s) "
                  "WHERE conversation_id=%s AND user_id=%s", (conversation_id, conversation_id, user["id"]))
    return {"ok": True}


# --------------------------------------------------------------------------- messages
MESSAGE_COLS = ("m.id, m.conversation_id, m.sender_id, u.display_name AS sender_name, "
                "u.avatar_color AS sender_color, m.body, m.priority, m.created_at, m.edited_at, m.deleted_at")


def _attach_reactions(conn, messages: list[dict], me_id: int) -> list[dict]:
    ids = [m["id"] for m in messages]
    by_msg: dict[int, dict] = {}
    if ids:
        marks = ",".join(["%s"] * len(ids))
        rows = fetch_all(conn, "SELECT r.message_id, r.emoji, r.user_id, u.display_name FROM message_reactions r "
                               f"JOIN users u ON u.id=r.user_id WHERE r.message_id IN ({marks}) "
                               "ORDER BY r.created_at", ids)
        for r in rows:
            slot = by_msg.setdefault(r["message_id"], {}).setdefault(
                r["emoji"], {"emoji": r["emoji"], "count": 0, "users": [], "mine": False})
            slot["count"] += 1
            slot["users"].append(r["display_name"])
            slot["mine"] = slot["mine"] or r["user_id"] == me_id
    for m in messages:
        if m["deleted_at"]:
            m["body"] = None
        m["reactions"] = list(by_msg.get(m["id"], {}).values())
    return messages


@app.get("/api/conversations/{conversation_id}/messages", tags=["messages"])
def list_messages(conversation_id: int, before: int | None = Query(default=None, gt=0),
                  limit: int = Query(default=50, ge=1, le=200), priority: str | None = None,
                  user=Depends(current_user), conn=Depends(get_db)):
    require_member(conn, conversation_id, user["id"])
    if priority is not None and priority not in PRIORITIES:
        raise HTTPException(422, "priority: must be normal, important or urgent")
    sql = f"SELECT {MESSAGE_COLS} FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.conversation_id=%s"
    params: list = [conversation_id]
    if before:
        sql += " AND m.id < %s"
        params.append(before)
    if priority:
        sql += " AND m.priority=%s AND m.deleted_at IS NULL"
        params.append(priority)
    sql += " ORDER BY m.id DESC LIMIT %s"
    params.append(limit)
    rows = fetch_all(conn, sql, params)
    rows.reverse()
    return _attach_reactions(conn, rows, user["id"])


@app.post("/api/conversations/{conversation_id}/messages", status_code=201, tags=["messages"])
def send_message(conversation_id: int, body: MessageIn, user=Depends(current_user), conn=Depends(get_db)):
    require_member(conn, conversation_id, user["id"])
    conn.begin()
    try:
        message_id = execute(conn, "INSERT INTO messages (conversation_id, sender_id, body, priority) "
                                   "VALUES (%s,%s,%s,%s)", (conversation_id, user["id"], body.body, body.priority))
        execute(conn, "UPDATE conversations SET last_message_at=CURRENT_TIMESTAMP(3) WHERE id=%s", (conversation_id,))
        execute(conn, "UPDATE conversation_members SET last_read_message_id=%s WHERE conversation_id=%s AND user_id=%s",
                (message_id, conversation_id, user["id"]))
        conn.commit()
    except pymysql.MySQLError:
        conn.rollback()
        raise
    return _message(conn, message_id, user["id"])


def _message(conn, message_id: int, me_id: int) -> dict:
    row = fetch_one(conn, f"SELECT {MESSAGE_COLS} FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.id=%s",
                    (message_id,))
    if not row:
        raise HTTPException(404, "Message not found")
    return _attach_reactions(conn, [row], me_id)[0]


def _own_message(conn, message_id: int, user_id: int) -> dict:
    row = fetch_one(conn, "SELECT m.*, cm.user_id AS member FROM messages m LEFT JOIN conversation_members cm "
                          "ON cm.conversation_id=m.conversation_id AND cm.user_id=%s WHERE m.id=%s",
                    (user_id, message_id))
    if not row or row["member"] is None:
        raise HTTPException(404, "Message not found")
    if row["deleted_at"]:
        raise HTTPException(410, "Message was deleted")
    return row


@app.patch("/api/messages/{message_id}", tags=["messages"])
def edit_message(message_id: int, body: MessagePatch, user=Depends(current_user), conn=Depends(get_db)):
    row = _own_message(conn, message_id, user["id"])
    if row["sender_id"] != user["id"]:
        raise HTTPException(403, "You can only edit your own messages")
    if body.body is None and body.priority is None:
        raise HTTPException(422, "Nothing to change")
    if body.body is not None:
        if not body.body.strip():
            raise HTTPException(422, "body: message cannot be blank")
        execute(conn, "UPDATE messages SET body=%s, edited_at=CURRENT_TIMESTAMP(3) WHERE id=%s",
                (body.body, message_id))
    if body.priority is not None:
        execute(conn, "UPDATE messages SET priority=%s WHERE id=%s", (body.priority, message_id))
    return _message(conn, message_id, user["id"])


@app.delete("/api/messages/{message_id}", tags=["messages"])
def delete_message(message_id: int, user=Depends(current_user), conn=Depends(get_db)):
    row = _own_message(conn, message_id, user["id"])
    if row["sender_id"] != user["id"]:
        raise HTTPException(403, "You can only delete your own messages")
    conn.begin()
    try:
        execute(conn, "UPDATE messages SET deleted_at=CURRENT_TIMESTAMP(3) WHERE id=%s", (message_id,))
        execute(conn, "DELETE FROM message_reactions WHERE message_id=%s", (message_id,))
        conn.commit()
    except pymysql.MySQLError:
        conn.rollback()
        raise
    return _message(conn, message_id, user["id"])


@app.post("/api/messages/{message_id}/reactions", tags=["messages"])
def toggle_reaction(message_id: int, body: ReactionIn, user=Depends(current_user), conn=Depends(get_db)):
    _own_message(conn, message_id, user["id"])
    removed = execute(conn, "DELETE FROM message_reactions WHERE message_id=%s AND user_id=%s AND emoji=%s",
                      (message_id, user["id"], body.emoji))
    if not removed:
        execute(conn, "INSERT INTO message_reactions (message_id, user_id, emoji) VALUES (%s,%s,%s)",
                (message_id, user["id"], body.emoji))
    return _message(conn, message_id, user["id"])


@app.get("/api/messages/search", tags=["messages"])
def search_messages(q: str = Query(min_length=1, max_length=100), priority: str | None = None,
                    conversation_id: int | None = None, user=Depends(current_user), conn=Depends(get_db)):
    if priority is not None and priority not in PRIORITIES:
        raise HTTPException(422, "priority: must be normal, important or urgent")
    sql = (f"SELECT {MESSAGE_COLS}, c.type AS conversation_type, c.title AS conversation_title "
           "FROM messages m JOIN users u ON u.id=m.sender_id "
           "JOIN conversations c ON c.id=m.conversation_id "
           "JOIN conversation_members cm ON cm.conversation_id=m.conversation_id AND cm.user_id=%s "
           "WHERE m.deleted_at IS NULL AND m.body LIKE %s")
    params: list = [user["id"], f"%{_escape_like(q)}%"]
    if priority:
        sql += " AND m.priority=%s"
        params.append(priority)
    if conversation_id:
        sql += " AND m.conversation_id=%s"
        params.append(conversation_id)
    sql += " ORDER BY m.id DESC LIMIT 50"
    rows = fetch_all(conn, sql, params)
    members = _members_for(conn, list({r["conversation_id"] for r in rows}))
    for r in rows:
        if r["conversation_type"] == "direct":
            other = next((m for m in members.get(r["conversation_id"], []) if m["id"] != user["id"]), None)
            r["conversation_title"] = other["display_name"] if other else "Direct chat"
    return rows


# --------------------------------------------------------------------------- transaction demo
@app.get("/api/tx/state", tags=["transactions"])
def tx_state(user=Depends(current_user), conn=Depends(get_db)):
    recent = fetch_all(conn, "SELECT c.id, c.title, c.created_at, COUNT(cm.user_id) AS members "
                             "FROM conversations c LEFT JOIN conversation_members cm ON cm.conversation_id=c.id "
                             "WHERE c.type='group' GROUP BY c.id ORDER BY c.id DESC LIMIT 5")
    return {"snapshot": tx.snapshot(conn), "recent_groups": recent}


@app.get("/api/tx/log", tags=["transactions"])
def tx_log(_=Depends(current_user)):
    return list(tx.ACTIVITY_LOG)


def _demo_members(conn, me_id: int) -> list[int]:
    rows = fetch_all(conn, "SELECT id FROM users WHERE id<>%s ORDER BY id LIMIT 2", (me_id,))
    if len(rows) < 2:
        raise HTTPException(400, "The demo needs at least 3 registered users. Run the seed script first")
    return [r["id"] for r in rows]


@app.post("/api/tx/commit-demo", tags=["transactions"])
def tx_commit_demo(body: TxDemoIn | None = None, user=Depends(current_user), conn=Depends(get_db)):
    before = tx.snapshot(conn)
    members = _demo_members(conn, user["id"])
    title = (body.title if body and body.title else None) or f"TX demo group #{before['max_conversation_id'] + 1}"
    result = tx.create_group_transaction(conn, user["id"], title, "Created by the COMMIT demonstration",
                                         members, scenario="commit-demo")
    after = tx.snapshot(conn)
    probe = fetch_one(conn, "SELECT id, title FROM conversations WHERE id=%s", (result["conversation_id"],))
    return {**result, "before": before, "after": after, "probe": {
        "query": f"SELECT id, title FROM conversations WHERE id={result['conversation_id']}",
        "found": probe is not None, "row": probe}}


@app.post("/api/tx/rollback-demo", tags=["transactions"])
def tx_rollback_demo(user=Depends(current_user), conn=Depends(get_db)):
    before = tx.snapshot(conn)
    members = _demo_members(conn, user["id"])
    missing = fetch_one(conn, "SELECT COALESCE(MAX(id),0) + 100000 AS id FROM users")["id"]
    # Controlled failure: the third member does not exist, so its INSERT
    # violates fk_members_user AFTER the conversation row and two members
    # were already inserted inside the same transaction.
    result = tx.create_group_transaction(conn, user["id"], f"ROLLBACK demo (user {missing} missing)",
                                         "This group must never be saved", members + [missing],
                                         scenario="rollback-demo")
    after = tx.snapshot(conn)
    probe = fetch_one(conn, "SELECT id, title FROM conversations WHERE id=%s", (result["conversation_id"],))
    return {**result, "before": before, "after": after, "injected_failure": f"member user_id={missing} does not exist",
            "probe": {"query": f"SELECT id, title FROM conversations WHERE id={result['conversation_id']}",
                      "found": probe is not None, "row": probe}}


def _escape_like(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
