// Creates demo accounts, conversations and messages THROUGH THE APIS (not the databases),
// so seeding exercises the same validation and transactions as the UI. The APIs must be running.
// Demo password comes from SEED_PASSWORD (default below is for local demo accounts only).
import { optional } from '../shared/env.js';

const M = `http://localhost:${optional('MYSQL_API_PORT', 5101)}`;
const G = `http://localhost:${optional('MONGO_API_PORT', 5103)}`;
const S = `http://localhost:${optional('SQLITE_API_PORT', 5102)}`;
const PASSWORD = optional('SEED_PASSWORD', 'LinkUp2026');

async function call(base, path, method = 'GET', body, token) {
  const r = await fetch(base + path, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await r.json();
  if (!json.ok) { const e = new Error(`${method} ${path}: ${json.error.message}`); e.status = r.status; throw e; }
  return json;
}

const people = [
  { username: 'alice', displayName: 'Alice Santos', email: 'alice@linkup.test', bio: 'Team lead. Ask me about deadlines.' },
  { username: 'ben', displayName: 'Ben Reyes', email: 'ben@linkup.test', bio: 'Backend and databases.' },
  { username: 'carla', displayName: 'Carla Mendoza', email: 'carla@linkup.test', bio: 'UI/UX and documentation.' },
  { username: 'dan', displayName: 'Dan Villanueva', email: 'dan@linkup.test', bio: 'QA and testing.' },
];

const users = {};
for (const p of people) {
  try {
    const { data } = await call(M, '/api/auth/register', 'POST', { ...p, password: PASSWORD });
    users[p.username] = data;
    await call(M, '/api/users/me', 'PATCH', { bio: p.bio }, data.token);
    console.log(`registered ${p.username}`);
  } catch (e) {
    if (e.status !== 409) throw e;
    users[p.username] = (await call(M, '/api/auth/login', 'POST', { login: p.username, password: PASSWORD })).data;
    console.log(`logged in existing ${p.username}`);
  }
}
const tok = (u) => users[u].token;
const id = (u) => users[u].user.id;

const direct = (await call(M, '/api/conversations', 'POST', { type: 'direct', participantIds: [id('ben')] }, tok('alice'))).data;
const groupList = (await call(M, '/api/conversations', 'GET', null, tok('alice'))).data;
let group = groupList.find((c) => c.title === 'Capstone Team');
if (!group) group = (await call(M, '/api/conversations', 'POST', { type: 'group', title: 'Capstone Team', participantIds: [id('ben'), id('carla'), id('dan')] }, tok('alice'))).data;
console.log(`conversations: direct #${direct.id}, group #${group.id}`);

const existing = (await call(G, `/api/conversations/${group.id}/messages`, 'GET', null, tok('alice'))).data;
if (existing.length) {
  console.log('messages already seeded; skipping');
} else {
  const inDays = (d) => new Date(Date.now() + d * 86400000).toISOString();
  const send = (u, cid, body, contextCard, attachments) => call(G, `/api/conversations/${cid}/messages`, 'POST', { body, contextCard, attachments }, tok(u));
  await send('alice', group.id, 'Good morning team! Kickoff notes are below.', { category: 'announcement', priority: 'normal', description: 'Project kickoff' });
  await send('ben', group.id, 'Which MongoDB version are we standardising on for the replica set?', { category: 'question', priority: 'normal', description: 'Need an answer before setup' });
  await send('alice', group.id, 'MongoDB 7.0, single-node replica set rs0. Instructions are in the README.');
  await send('carla', group.id, 'Wireframes for the Context Board are ready for review.', null, [{ kind: 'file', name: 'context-board-wireframes.pdf', mimeType: 'application/pdf', sizeBytes: 482113 }]);
  await send('alice', group.id, 'Lab exam demo is on Friday 9:00. Bring the architecture diagram printout.', { category: 'reminder', priority: 'high', description: 'Friday 9:00 – lab demo', expiresAt: inDays(5) });
  await send('dan', group.id, 'All transaction tests pass on my machine. Do not change the schema without telling me.', { category: 'important', priority: 'urgent', description: 'Schema freeze' });
  await send('ben', group.id, 'Reference for the commit/abort API:', null, [{ kind: 'link', name: 'MongoDB transactions docs', url: 'https://www.mongodb.com/docs/manual/core/transactions/' }]);
  const m1 = await send('ben', direct.id, 'Hey Alice, can you review my pull request today?', { category: 'question', priority: 'high', description: 'PR review', expiresAt: inDays(1) });
  await send('alice', direct.id, 'Sure, after lunch.');
  await call(G, `/api/messages/${m1.data.id}/reactions`, 'POST', { emoji: '👍' }, tok('alice'));
  console.log('messages seeded');
}

// A local draft for Alice (SQLite) so the Local Storage page has something to show.
await call(S, `/api/drafts/${group.id}`, 'PUT', { body: 'Reminder: upload the final screenshots to the shared folder', contextCard: null }, tok('alice'));
console.log(`\nDone. Sign in as alice / ben / carla / dan with password "${PASSWORD}".`);
