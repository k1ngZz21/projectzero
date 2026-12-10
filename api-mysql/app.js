// API 1 - MySQL: users, authentication, conversations, participants.
import express from 'express';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { required, optional } from '../shared/env.js';
import { ApiError, send, cors, requireAuth, asyncRoute, finalHandlers, validate } from '../shared/http.js';

const USERNAME = /^[a-z0-9_]{3,32}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const COLOR = /^#[0-9A-Fa-f]{6}$/;
const MAX_FAILED = 5;
const LOCK_MINUTES = 10;
// Compared against when the login name is unknown, so timing does not reveal which accounts exist.
const DUMMY_HASH = bcrypt.hashSync('timing-equalizer-not-a-password', 11);

export function createPool(overrides = {}) {
  return mysql.createPool({
    host: required('MYSQL_HOST'),
    port: Number(required('MYSQL_PORT')),
    user: required('MYSQL_USER'),
    password: optional('MYSQL_PASSWORD', ''),
    database: required('MYSQL_DATABASE'),
    connectionLimit: 10,
    connectTimeout: 4000,
    dateStrings: false,
    ...overrides,
  });
}

/** Maps driver errors to API errors (connection loss -> 503, constraint -> 409/422). */
function mapMysqlError(err) {
  if (['ECONNREFUSED', 'ETIMEDOUT', 'PROTOCOL_CONNECTION_LOST', 'ER_ACCESS_DENIED_ERROR', 'ENOTFOUND', 'ER_BAD_DB_ERROR'].includes(err.code)) {
    return new ApiError(503, 'DB_UNAVAILABLE', 'MySQL database is unavailable');
  }
  if (err.code === 'ER_DUP_ENTRY') return new ApiError(409, 'DUPLICATE', 'A record with the same unique value already exists');
  if (err.code === 'ER_NO_REFERENCED_ROW_2') return new ApiError(422, 'FK_VIOLATION', 'Referenced record does not exist');
  return null;
}

const publicUser = (u) => u && ({
  id: u.id, username: u.username, email: u.email, displayName: u.display_name, bio: u.bio,
  avatarColor: u.avatar_color, presence: u.presence, createdAt: u.created_at,
});

export function createApp(pool) {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors);
  app.use(express.json({ limit: '32kb' }));

  /**
   * Transaction helper: BEGIN -> fn(conn, log) -> COMMIT, or ROLLBACK on any error.
   * The outcome is written to transaction_log afterwards (outside the transaction).
   */
  async function withTransaction(operation, userId, fn) {
    const steps = [];
    const log = (msg) => steps.push({ at: new Date().toISOString(), msg });
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      log('START TRANSACTION');
      try {
        const result = await fn(conn, log);
        await conn.commit();
        log('COMMIT - all changes made permanent');
        await pool.query('INSERT INTO transaction_log (operation, outcome, user_id, detail) VALUES (?,?,?,?)',
          [operation, 'COMMIT', userId, steps.at(-2)?.msg?.slice(0, 500) ?? null]);
        return { outcome: 'COMMIT', result, steps };
      } catch (err) {
        await conn.rollback();
        log(`ERROR: ${err.sqlMessage || err.message}`);
        log('ROLLBACK - every change in this transaction was undone');
        await pool.query('INSERT INTO transaction_log (operation, outcome, user_id, detail) VALUES (?,?,?,?)',
          [operation, 'ROLLBACK', userId, String(err.sqlMessage || err.message).slice(0, 500)]).catch(() => {});
        err.txSteps = steps;
        throw err;
      }
    } finally {
      conn.release();
    }
  }

  /** Revoked sessions are rejected here (the other APIs only check signature + expiry). */
  const authWithSession = [requireAuth, asyncRoute(async (req, _res, next) => {
    const [[s]] = await pool.query('SELECT revoked_at, expires_at FROM auth_sessions WHERE id = ?', [req.user.jti]);
    if (!s || s.revoked_at || new Date(s.expires_at) < new Date()) throw new ApiError(401, 'SESSION_REVOKED', 'Session ended. Please sign in again.');
    next();
  })];

  async function loadMembership(conversationId, userId) {
    const [[row]] = await pool.query(
      'SELECT role FROM conversation_participants WHERE conversation_id = ? AND user_id = ?', [conversationId, userId]);
    return row || null;
  }

  async function loadConversation(conversationId, viewerId) {
    const [[c]] = await pool.query('SELECT * FROM conversations WHERE id = ?', [conversationId]);
    if (!c) return null;
    const [parts] = await pool.query(
      `SELECT p.user_id, p.role, p.joined_at, p.muted, u.username, u.display_name, u.avatar_color, u.presence
         FROM conversation_participants p JOIN users u ON u.id = p.user_id
        WHERE p.conversation_id = ? ORDER BY FIELD(p.role,'owner','admin','member'), u.display_name`, [conversationId]);
    const participants = parts.map((p) => ({
      userId: p.user_id, role: p.role, joinedAt: p.joined_at, muted: !!p.muted, username: p.username,
      displayName: p.display_name, avatarColor: p.avatar_color, presence: p.presence,
    }));
    const others = participants.filter((p) => p.userId !== viewerId);
    return {
      id: c.id, type: c.type,
      title: c.type === 'group' ? c.title : (others[0]?.displayName ?? 'Just you'),
      createdBy: c.created_by, isArchived: !!c.is_archived, createdAt: c.created_at, updatedAt: c.updated_at,
      myRole: participants.find((p) => p.userId === viewerId)?.role ?? null,
      participants,
    };
  }

  async function requireMember(conversationId, userId, roles) {
    const m = await loadMembership(conversationId, userId);
    if (!m) throw new ApiError(404, 'NOT_FOUND', 'Conversation not found');
    if (roles && !roles.includes(m.role)) throw new ApiError(403, 'FORBIDDEN', `Only ${roles.join('/')} can do this`);
    return m;
  }

  /**
   * TRANSACTION: create a conversation and its participants atomically.
   * Participants that do not exist make the FK constraint fail -> ROLLBACK, so no
   * conversation row is left behind without participants.
   */
  async function createConversation(creatorId, { type, title, participantIds }, operation = 'create_conversation') {
    const memberIds = [...new Set([creatorId, ...participantIds])];
    if (type === 'direct' && memberIds.length !== 2) {
      throw new ApiError(422, 'VALIDATION_FAILED', 'A direct conversation needs exactly one other person', { participantIds: 'choose exactly one person' });
    }
    if (type === 'group' && !title) throw new ApiError(422, 'VALIDATION_FAILED', 'Group conversations need a title', { title: 'is required for groups' });
    const directKey = type === 'direct' ? [...memberIds].sort((a, b) => a - b).join(':') : null;
    if (directKey) {
      const [[dup]] = await pool.query('SELECT id FROM conversations WHERE direct_key = ?', [directKey]);
      if (dup) return { outcome: 'EXISTING', result: { id: dup.id }, steps: [{ at: new Date().toISOString(), msg: `Direct conversation already exists (#${dup.id}); nothing written` }] };
    }
    return withTransaction(operation, creatorId, async (conn, log) => {
      const [ins] = await conn.query(
        'INSERT INTO conversations (type, title, created_by, direct_key) VALUES (?,?,?,?)',
        [type, type === 'group' ? title : null, creatorId, directKey]);
      const id = ins.insertId;
      log(`INSERT INTO conversations -> id ${id}`);
      for (const uid of memberIds) {
        await conn.query('INSERT INTO conversation_participants (conversation_id, user_id, role) VALUES (?,?,?)',
          [id, uid, uid === creatorId ? 'owner' : 'member']);
        log(`INSERT INTO conversation_participants (conversation ${id}, user ${uid})`);
      }
      const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM conversation_participants WHERE conversation_id = ?', [id]);
      log(`VALIDATE participant count = ${n} (expected ${memberIds.length})`);
      if (n !== memberIds.length) throw new Error(`Participant count mismatch: ${n} != ${memberIds.length}`);
      return { id };
    });
  }

  // ---------------- Health ----------------
  app.get('/api/health', asyncRoute(async (_req, res) => {
    const started = Date.now();
    const [[row]] = await pool.query('SELECT VERSION() AS version, DATABASE() AS db');
    send(res, 200, { service: 'LinkUp API 1 (MySQL)', database: 'MySQL', version: row.version, schema: row.db, latencyMs: Date.now() - started });
  }));

  // ---------------- Auth ----------------
  app.post('/api/auth/register', asyncRoute(async (req, res) => {
    const v = validate(req.body, {
      username: { type: 'string', required: true, pattern: USERNAME, patternMessage: '3-32 lowercase letters, digits or _' },
      email: { type: 'string', required: true, max: 255, pattern: EMAIL, patternMessage: 'must be a valid email address' },
      displayName: { type: 'string', required: true, min: 2, max: 64 },
      password: { type: 'string', required: true, min: 8, max: 72, trim: false },
    });
    if (!/[A-Za-z]/.test(v.password) || !/\d/.test(v.password)) {
      throw new ApiError(422, 'VALIDATION_FAILED', 'Some fields are invalid', { password: 'must contain a letter and a number' });
    }
    const username = v.username.toLowerCase();
    const email = v.email.toLowerCase();
    const hash = await bcrypt.hash(v.password, 11);
    try {
      const { result } = await withTransaction('register_user', null, async (conn, log) => {
        const [ins] = await conn.query('INSERT INTO users (username, email, display_name, avatar_color) VALUES (?,?,?,?)',
          [username, email, v.displayName, pickColor(username)]);
        log(`INSERT INTO users -> id ${ins.insertId}`);
        await conn.query('INSERT INTO auth_credentials (user_id, password_hash) VALUES (?,?)', [ins.insertId, hash]);
        log('INSERT INTO auth_credentials (bcrypt hash)');
        return ins.insertId;
      });
      const [[u]] = await pool.query('SELECT * FROM users WHERE id = ?', [result]);
      const session = await issueSession(u, req);
      send(res, 201, { user: publicUser(u), ...session });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        const field = /email/.test(err.sqlMessage) ? 'email' : 'username';
        throw new ApiError(409, 'DUPLICATE', `That ${field} is already registered`, { [field]: 'is already taken' });
      }
      throw err;
    }
  }));

  async function issueSession(u, req) {
    const jti = randomUUID();
    const ttl = optional('JWT_TTL', '8h');
    const token = jwt.sign({ sub: String(u.id), username: u.username, name: u.display_name, jti }, required('JWT_SECRET'), { expiresIn: ttl });
    const { exp } = jwt.decode(token);
    await pool.query('INSERT INTO auth_sessions (id, user_id, user_agent, expires_at) VALUES (?,?,?,?)',
      [jti, u.id, String(req.headers['user-agent'] || '').slice(0, 255), new Date(exp * 1000)]);
    return { token, expiresAt: new Date(exp * 1000).toISOString() };
  }

  app.post('/api/auth/login', asyncRoute(async (req, res) => {
    const v = validate(req.body, {
      login: { type: 'string', required: true, max: 255 },
      password: { type: 'string', required: true, max: 200, trim: false },
    });
    const login = v.login.toLowerCase();
    const [[row]] = await pool.query(
      `SELECT u.*, c.password_hash, c.failed_attempts, c.locked_until
         FROM users u JOIN auth_credentials c ON c.user_id = u.id
        WHERE u.username = ? OR u.email = ?`, [login, login]);
    const bad = new ApiError(401, 'BAD_CREDENTIALS', 'Incorrect username/email or password');
    if (!row) { await bcrypt.compare(v.password, DUMMY_HASH); throw bad; }
    if (row.locked_until && new Date(row.locked_until) > new Date()) {
      throw new ApiError(423, 'ACCOUNT_LOCKED', `Too many failed attempts. Try again after ${new Date(row.locked_until).toLocaleTimeString()}.`);
    }
    if (!(await bcrypt.compare(v.password, row.password_hash))) {
      const attempts = row.failed_attempts + 1;
      await pool.query(
        'UPDATE auth_credentials SET failed_attempts = ?, locked_until = IF(? >= ?, NOW() + INTERVAL ? MINUTE, NULL) WHERE user_id = ?',
        [attempts >= MAX_FAILED ? 0 : attempts, attempts, MAX_FAILED, LOCK_MINUTES, row.id]);
      throw bad;
    }
    await pool.query('UPDATE auth_credentials SET failed_attempts = 0, locked_until = NULL WHERE user_id = ?', [row.id]);
    await pool.query("UPDATE users SET presence = 'online' WHERE id = ?", [row.id]);
    row.presence = 'online';
    send(res, 200, { user: publicUser(row), ...(await issueSession(row, req)) });
  }));

  app.post('/api/auth/logout', ...authWithSession, asyncRoute(async (req, res) => {
    await pool.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE id = ?', [req.user.jti]);
    await pool.query("UPDATE users SET presence = 'offline' WHERE id = ?", [req.user.id]);
    send(res, 200, { loggedOut: true });
  }));

  app.get('/api/auth/me', ...authWithSession, asyncRoute(async (req, res) => {
    const [[u]] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
    if (!u) throw new ApiError(404, 'NOT_FOUND', 'User no longer exists');
    send(res, 200, publicUser(u));
  }));

  // ---------------- Users ----------------
  app.get('/api/users', ...authWithSession, asyncRoute(async (req, res) => {
    const q = String(req.query.search || '').trim().slice(0, 64);
    const like = `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
    const [rows] = await pool.query(
      `SELECT * FROM users WHERE id <> ? AND (? = '' OR username LIKE ? OR display_name LIKE ?)
        ORDER BY display_name LIMIT 25`, [req.user.id, q, like, like]);
    send(res, 200, rows.map(publicUser).map(({ email, ...rest }) => rest));
  }));

  app.get('/api/users/:id', ...authWithSession, asyncRoute(async (req, res) => {
    const { id } = validate(req.params, { id: { type: 'int', required: true } });
    const [[u]] = await pool.query('SELECT * FROM users WHERE id = ?', [id]);
    if (!u) throw new ApiError(404, 'NOT_FOUND', 'User not found');
    const [[{ shared }]] = await pool.query(
      `SELECT COUNT(*) AS shared FROM conversation_participants a
         JOIN conversation_participants b ON a.conversation_id = b.conversation_id
        WHERE a.user_id = ? AND b.user_id = ?`, [req.user.id, id]);
    const { email, ...profile } = publicUser(u);
    send(res, 200, { ...profile, ...(id === req.user.id ? { email } : {}), sharedConversations: shared });
  }));

  app.patch('/api/users/me', ...authWithSession, asyncRoute(async (req, res) => {
    const v = validate(req.body, {
      displayName: { type: 'string', min: 2, max: 64 },
      bio: { type: 'string', max: 280 },
      avatarColor: { type: 'string', pattern: COLOR, patternMessage: 'must be a hex colour like #3D5A80' },
      presence: { type: 'string', enum: ['online', 'away', 'busy', 'offline'] },
    });
    const map = { displayName: 'display_name', bio: 'bio', avatarColor: 'avatar_color', presence: 'presence' };
    const sets = Object.keys(v).filter((k) => map[k]);
    if (req.body && req.body.bio === '') { sets.push('bio'); v.bio = null; }
    if (!sets.length) throw new ApiError(422, 'VALIDATION_FAILED', 'Nothing to update');
    // Column names come from the fixed map above; values are parameterized.
    await pool.query(`UPDATE users SET ${[...new Set(sets)].map((k) => `${map[k]} = ?`).join(', ')} WHERE id = ?`,
      [...[...new Set(sets)].map((k) => v[k]), req.user.id]);
    const [[u]] = await pool.query('SELECT * FROM users WHERE id = ?', [req.user.id]);
    send(res, 200, publicUser(u));
  }));

  app.put('/api/users/me/password', ...authWithSession, asyncRoute(async (req, res) => {
    const v = validate(req.body, {
      currentPassword: { type: 'string', required: true, trim: false },
      newPassword: { type: 'string', required: true, min: 8, max: 72, trim: false },
    });
    const [[c]] = await pool.query('SELECT password_hash FROM auth_credentials WHERE user_id = ?', [req.user.id]);
    if (!c || !(await bcrypt.compare(v.currentPassword, c.password_hash))) {
      throw new ApiError(422, 'VALIDATION_FAILED', 'Current password is wrong', { currentPassword: 'is incorrect' });
    }
    await pool.query('UPDATE auth_credentials SET password_hash = ?, password_changed_at = NOW() WHERE user_id = ?',
      [await bcrypt.hash(v.newPassword, 11), req.user.id]);
    await pool.query('UPDATE auth_sessions SET revoked_at = NOW() WHERE user_id = ? AND id <> ? AND revoked_at IS NULL', [req.user.id, req.user.jti]);
    send(res, 200, { changed: true });
  }));

  // ---------------- Conversations ----------------
  app.get('/api/conversations', ...authWithSession, asyncRoute(async (req, res) => {
    const includeArchived = req.query.archived === 'true';
    const [rows] = await pool.query(
      `SELECT c.id FROM conversations c JOIN conversation_participants p ON p.conversation_id = c.id
        WHERE p.user_id = ? AND (? OR c.is_archived = 0) ORDER BY c.updated_at DESC`, [req.user.id, includeArchived]);
    const list = [];
    for (const r of rows) list.push(await loadConversation(r.id, req.user.id));
    send(res, 200, list);
  }));

  app.post('/api/conversations', ...authWithSession, asyncRoute(async (req, res) => {
    const v = validate(req.body, {
      type: { type: 'string', required: true, enum: ['direct', 'group'] },
      title: { type: 'string', max: 100 },
      participantIds: { type: 'intArray', required: true, min: 1, max: 50 },
    });
    try {
      const tx = await createConversation(req.user.id, v);
      const conversation = await loadConversation(tx.result.id, req.user.id);
      send(res, tx.outcome === 'EXISTING' ? 200 : 201, conversation, { transaction: { outcome: tx.outcome, steps: tx.steps } });
    } catch (err) {
      if (err.code === 'ER_NO_REFERENCED_ROW_2') {
        throw new ApiError(422, 'UNKNOWN_PARTICIPANT', 'One or more participants do not exist. The transaction was rolled back; nothing was saved.', { transaction: { outcome: 'ROLLBACK', steps: err.txSteps } });
      }
      throw err;
    }
  }));

  app.get('/api/conversations/:id', ...authWithSession, asyncRoute(async (req, res) => {
    const { id } = validate(req.params, { id: { type: 'int', required: true } });
    await requireMember(id, req.user.id);
    send(res, 200, await loadConversation(id, req.user.id));
  }));

  // Used by the MongoDB API (service-to-service) to authorize message access.
  app.get('/api/conversations/:id/membership', requireAuth, asyncRoute(async (req, res) => {
    const { id } = validate(req.params, { id: { type: 'int', required: true } });
    const m = await loadMembership(id, req.user.id);
    send(res, 200, { conversationId: id, userId: req.user.id, isMember: !!m, role: m?.role ?? null });
  }));

  app.patch('/api/conversations/:id', ...authWithSession, asyncRoute(async (req, res) => {
    const { id } = validate(req.params, { id: { type: 'int', required: true } });
    const v = validate(req.body, { title: { type: 'string', min: 1, max: 100 }, isArchived: { type: 'bool' }, muted: { type: 'bool' } });
    const m = await requireMember(id, req.user.id);
    const [[c]] = await pool.query('SELECT type FROM conversations WHERE id = ?', [id]);
    if (v.title !== undefined) {
      if (c.type !== 'group') throw new ApiError(422, 'VALIDATION_FAILED', 'Only group conversations have a title');
      if (!['owner', 'admin'].includes(m.role)) throw new ApiError(403, 'FORBIDDEN', 'Only owner/admin can rename');
      await pool.query('UPDATE conversations SET title = ? WHERE id = ?', [v.title, id]);
    }
    if (v.isArchived !== undefined) await pool.query('UPDATE conversations SET is_archived = ? WHERE id = ?', [v.isArchived, id]);
    if (v.muted !== undefined) await pool.query('UPDATE conversation_participants SET muted = ? WHERE conversation_id = ? AND user_id = ?', [v.muted, id, req.user.id]);
    send(res, 200, await loadConversation(id, req.user.id));
  }));

  app.post('/api/conversations/:id/participants', ...authWithSession, asyncRoute(async (req, res) => {
    const { id } = validate(req.params, { id: { type: 'int', required: true } });
    const v = validate(req.body, { userId: { type: 'int', required: true }, role: { type: 'string', enum: ['admin', 'member'], default: 'member' } });
    await requireMember(id, req.user.id, ['owner', 'admin']);
    const [[c]] = await pool.query('SELECT type FROM conversations WHERE id = ?', [id]);
    if (c.type === 'direct') throw new ApiError(422, 'VALIDATION_FAILED', 'Direct conversations always have two people. Create a group instead.');
    try {
      await pool.query('INSERT INTO conversation_participants (conversation_id, user_id, role) VALUES (?,?,?)', [id, v.userId, v.role]);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw new ApiError(409, 'DUPLICATE', 'That person is already in this conversation');
      if (err.code === 'ER_NO_REFERENCED_ROW_2') throw new ApiError(422, 'UNKNOWN_PARTICIPANT', 'That user does not exist');
      throw err;
    }
    await pool.query('UPDATE conversations SET updated_at = NOW() WHERE id = ?', [id]);
    send(res, 201, await loadConversation(id, req.user.id));
  }));

  app.patch('/api/conversations/:id/participants/:userId', ...authWithSession, asyncRoute(async (req, res) => {
    const p = validate(req.params, { id: { type: 'int', required: true }, userId: { type: 'int', required: true } });
    const v = validate(req.body, { role: { type: 'string', required: true, enum: ['admin', 'member'] } });
    await requireMember(p.id, req.user.id, ['owner']);
    const target = await loadMembership(p.id, p.userId);
    if (!target) throw new ApiError(404, 'NOT_FOUND', 'That person is not in this conversation');
    if (target.role === 'owner') throw new ApiError(422, 'VALIDATION_FAILED', 'The owner role cannot be changed here');
    await pool.query('UPDATE conversation_participants SET role = ? WHERE conversation_id = ? AND user_id = ?', [v.role, p.id, p.userId]);
    send(res, 200, await loadConversation(p.id, req.user.id));
  }));

  /** Remove someone (owner/admin) or leave (self). Leaving as owner hands ownership over in one transaction. */
  app.delete('/api/conversations/:id/participants/:userId', ...authWithSession, asyncRoute(async (req, res) => {
    const p = validate(req.params, { id: { type: 'int', required: true }, userId: { type: 'int', required: true } });
    const me = await requireMember(p.id, req.user.id);
    const leaving = p.userId === req.user.id;
    if (!leaving && !['owner', 'admin'].includes(me.role)) throw new ApiError(403, 'FORBIDDEN', 'Only owner/admin can remove people');
    const target = await loadMembership(p.id, p.userId);
    if (!target) throw new ApiError(404, 'NOT_FOUND', 'That person is not in this conversation');
    if (!leaving && target.role === 'owner') throw new ApiError(403, 'FORBIDDEN', 'The owner cannot be removed');
    const [[c]] = await pool.query('SELECT type FROM conversations WHERE id = ?', [p.id]);
    if (c.type === 'direct' && !leaving) throw new ApiError(422, 'VALIDATION_FAILED', 'Nobody can be removed from a direct conversation');

    const tx = await withTransaction(leaving ? 'leave_conversation' : 'remove_participant', req.user.id, async (conn, log) => {
      await conn.query('DELETE FROM conversation_participants WHERE conversation_id = ? AND user_id = ?', [p.id, p.userId]);
      log(`DELETE participant ${p.userId} from conversation ${p.id}`);
      const [[next]] = await conn.query(
        `SELECT user_id FROM conversation_participants WHERE conversation_id = ?
          ORDER BY FIELD(role,'owner','admin','member'), joined_at LIMIT 1 FOR UPDATE`, [p.id]);
      if (!next) {
        await conn.query('DELETE FROM conversations WHERE id = ?', [p.id]);
        log(`DELETE conversation ${p.id} (no participants left)`);
        return { deleted: true };
      }
      if (target.role === 'owner') {
        await conn.query("UPDATE conversation_participants SET role = 'owner' WHERE conversation_id = ? AND user_id = ?", [p.id, next.user_id]);
        log(`UPDATE ownership -> user ${next.user_id}`);
      }
      return { deleted: false };
    });
    send(res, 200, { conversationId: p.id, removedUserId: p.userId, conversationDeleted: tx.result.deleted }, { transaction: { outcome: tx.outcome, steps: tx.steps } });
  }));

  // ---------------- Transaction demonstration ----------------
  async function counts() {
    const [[r]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM conversations) AS conversations,
              (SELECT COUNT(*) FROM conversation_participants) AS participants,
              (SELECT COUNT(*) FROM conversations WHERE title LIKE 'TX demo%') AS demoConversations`);
    return { conversations: Number(r.conversations), participants: Number(r.participants), demoConversations: Number(r.demoConversations) };
  }

  app.get('/api/demo/stats', ...authWithSession, asyncRoute(async (_req, res) => send(res, 200, await counts())));

  app.get('/api/demo/log', ...authWithSession, asyncRoute(async (_req, res) => {
    const [rows] = await pool.query('SELECT id, operation, outcome, user_id AS userId, detail, created_at AS at FROM transaction_log ORDER BY id DESC LIMIT 30');
    send(res, 200, rows);
  }));

  /**
   * COMMIT: creates "TX demo" group with the caller + one real user.
   * ROLLBACK: same, but adds participant id 2147483000 which does not exist ->
   * the FOREIGN KEY constraint rejects the 2nd/3rd insert and MySQL rolls back the conversation row too.
   */
  app.post('/api/demo/transaction', ...authWithSession, asyncRoute(async (req, res) => {
    const { mode } = validate(req.body, { mode: { type: 'string', required: true, enum: ['commit', 'rollback'] } });
    const before = await counts();
    const [[other]] = await pool.query('SELECT id FROM users WHERE id <> ? ORDER BY id LIMIT 1', [req.user.id]);
    const participantIds = [other?.id ?? req.user.id];
    if (mode === 'rollback') participantIds.push(2147483000);
    const title = `TX demo ${mode} ${new Date().toISOString().slice(11, 19)}`;
    let tx;
    try {
      tx = await createConversation(req.user.id, { type: 'group', title, participantIds }, `demo_${mode}`);
    } catch (err) {
      tx = { outcome: 'ROLLBACK', steps: err.txSteps || [], error: err.sqlMessage || err.message };
    }
    const after = await counts();
    send(res, 200, {
      database: 'MySQL', mode, outcome: tx.outcome, steps: tx.steps, error: tx.error ?? null, before, after,
      verified: tx.outcome === 'COMMIT'
        ? after.conversations === before.conversations + 1
        : after.conversations === before.conversations && after.participants === before.participants,
      explanation: tx.outcome === 'COMMIT'
        ? `Conversation "${title}" and its ${participantIds.length + 1} participant rows were inserted in one transaction and committed together.`
        : 'The conversation row was inserted, then a participant insert violated FOREIGN KEY fk_part_user (user 2147483000 does not exist). ROLLBACK undid the conversation insert too, so the counts are unchanged.',
    });
  }));

  finalHandlers(app, 'api-mysql', mapMysqlError);
  return app;
}

function pickColor(seed) {
  const palette = ['#3D5A80', '#7A4E9E', '#2F7D6D', '#B5523B', '#8A6D1F', '#4F6D7A', '#A23E6B', '#3F7A3A'];
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return palette[h % palette.length];
}
