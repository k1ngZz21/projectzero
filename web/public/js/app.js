// LinkUp web client: authentication, app shell, navigation and service status.
import { h, mount, toast, errorText, avatar, busy } from './ui.js';
import { session, mysqlApi, sqliteApi, mongoApi, setUnauthorizedHandler } from './api.js';
import { state, loadConversations } from './state.js';
import { renderChats } from './views/chats.js';
import { renderPeople } from './views/people.js';
import { renderLocal } from './views/local.js';
import { renderLab } from './views/lab.js';

const root = document.getElementById('root');

const SECTIONS = [
  { id: 'chats', label: 'Chats', db: 'MongoDB', api: 'API 3', hint: 'Messages, reactions, search, context cards', render: renderChats },
  { id: 'people', label: 'People & Conversations', db: 'MySQL', api: 'API 1', hint: 'Profile, conversations, participants', render: renderPeople },
  { id: 'local', label: 'Local Storage', db: 'SQLite', api: 'API 2', hint: 'Drafts, offline queue, sync, cache', render: renderLocal },
  { id: 'lab', label: 'Transactions Lab', db: 'All', api: 'API 1-3', hint: 'COMMIT and ROLLBACK / ABORT demos', render: renderLab },
];

let teardown = null;
let healthTimer = null;

setUnauthorizedHandler((msg) => {
  if (!session.get()) return;
  session.clear();
  toast(msg || 'Session ended. Please sign in again.', 'error');
  start();
});

// ------------------------------------------------------------------ Auth (UI 1 - MySQL)
function renderAuth() {
  let mode = 'login';
  const card = h('section', { class: 'auth-card' });
  const draw = () => {
    const err = h('p', { class: 'form-error', role: 'alert' });
    const fields = mode === 'login'
      ? [field('Username or email', 'login', 'text', 'username'), field('Password', 'password', 'password', 'current-password')]
      : [field('Display name', 'displayName', 'text', 'name'), field('Username', 'username', 'text', 'username', 'lowercase letters, digits, _'),
        field('Email', 'email', 'email', 'email'), field('Password', 'password', 'password', 'new-password', 'at least 8 characters, a letter and a number')];
    const submit = h('button', { class: 'btn btn-primary btn-block', type: 'submit' }, mode === 'login' ? 'Sign in' : 'Create account');
    const form = h('form', {
      novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = '';
        const body = Object.fromEntries(new FormData(form));
        try {
          const { data } = await busy(submit, mode === 'login' ? mysqlApi.publicPost('/api/auth/login', body) : mysqlApi.publicPost('/api/auth/register', body));
          session.set({ token: data.token, user: data.user, expiresAt: data.expiresAt });
          start();
        } catch (ex) {
          err.textContent = errorText(ex);
        }
      },
    }, fields, err, submit);
    mount(card,
      h('div', { class: 'auth-tabs', role: 'tablist' },
        tab('Sign in', 'login'), tab('Create account', 'register')),
      form,
      h('p', { class: 'auth-foot' }, 'Accounts and passwords are handled by ', h('strong', {}, 'API 1 · MySQL'), '. Passwords are stored as bcrypt hashes.'));
    form.querySelector('input')?.focus();
  };
  const tab = (label, m) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(mode === m), class: mode === m ? 'active' : '', onclick: () => { mode = m; draw(); } }, label);
  draw();
  mount(root, h('main', { class: 'auth' },
    h('section', { class: 'auth-intro' },
      h('div', { class: 'brand brand-lg' }, h('span', { class: 'brand-mark' }, 'L'), 'LinkUp'),
      h('h1', {}, 'Messages that carry their own context.'),
      h('p', {}, 'Tag a message as a Question, Announcement, Reminder or Important notice, give it a priority and an expiry, and everyone in the conversation sees it on the Context Board.'),
      h('ul', { class: 'auth-points' },
        h('li', {}, h('span', { class: 'db-dot db-mysql' }), 'Accounts & conversations in MySQL'),
        h('li', {}, h('span', { class: 'db-dot db-sqlite' }), 'Drafts & offline queue in SQLite'),
        h('li', {}, h('span', { class: 'db-dot db-mongodb' }), 'Messages & reactions in MongoDB'))),
    card));
}

function field(label, name, type, autocomplete, hint) {
  const id = `f-${name}`;
  return h('label', { class: 'field', for: id },
    h('span', { class: 'field-label' }, label),
    h('input', { id, name, type, autocomplete, required: true }),
    hint && h('span', { class: 'field-hint' }, hint));
}

// ------------------------------------------------------------------ Shell
function renderShell() {
  const nav = h('nav', { class: 'nav', 'aria-label': 'Sections' });
  const main = h('main', { class: 'main', id: 'main' });
  const status = h('div', { class: 'service-status', 'aria-label': 'Service status' });
  const me = state.user;
  const sidebar = h('aside', { class: 'sidebar' },
    h('div', { class: 'brand' }, h('span', { class: 'brand-mark' }, 'L'), 'LinkUp'),
    nav,
    h('div', { class: 'sidebar-foot' },
      status,
      h('div', { class: 'me' },
        avatar(me.displayName, me.avatarColor, 'sm'),
        h('div', { class: 'me-text' }, h('strong', {}, me.displayName), h('span', {}, `@${me.username}`)),
        h('button', { class: 'icon-btn', title: 'Sign out', 'aria-label': 'Sign out', onclick: signOut }, '⎋'))));
  mount(root, h('div', { class: 'shell' }, sidebar, main));

  const route = () => {
    const id = (location.hash.replace('#/', '') || 'chats').split('?')[0];
    const section = SECTIONS.find((s) => s.id === id) || SECTIONS[0];
    mount(nav, SECTIONS.map((s) => h('a', { href: `#/${s.id}`, class: `nav-item${s.id === section.id ? ' active' : ''}`, 'aria-current': s.id === section.id ? 'page' : null },
      h('span', { class: 'nav-label' }, s.label),
      h('span', { class: 'nav-meta' }, h('span', { class: `db-dot db-${s.db.toLowerCase()}` }), `${s.db} · ${s.api}`))));
    if (teardown) teardown();
    teardown = section.render(main) || null;
  };
  window.onhashchange = route;
  route();

  const drawStatus = () => mount(status, [['mysql', 'MySQL API'], ['sqlite', 'SQLite API'], ['mongo', 'MongoDB API']].map(([k, label]) => {
    const hlt = state.health[k];
    const cls = hlt === null ? 'unknown' : hlt.ok ? 'up' : 'down';
    return h('span', { class: `svc svc-${cls}`, title: hlt?.ok ? `${hlt.data.database} ${hlt.data.version}` : hlt?.error || 'checking…' },
      h('span', { class: 'svc-dot' }), label);
  }));
  const checkHealth = async () => {
    const pairs = [['mysql', mysqlApi], ['sqlite', sqliteApi], ['mongo', mongoApi]];
    await Promise.all(pairs.map(async ([k, api]) => {
      try { state.health[k] = { ok: true, data: (await api.health()).data }; } catch (e) { state.health[k] = { ok: false, error: e.message }; }
    }));
    drawStatus();
  };
  drawStatus();
  checkHealth();
  clearInterval(healthTimer);
  healthTimer = setInterval(checkHealth, 15000);
}

async function signOut() {
  try { await mysqlApi.post('/api/auth/logout'); } catch { /* token may already be invalid */ }
  session.clear();
  if (teardown) teardown();
  teardown = null;
  clearInterval(healthTimer);
  location.hash = '';
  start();
}

async function start() {
  const s = session.get();
  if (!s?.token) return renderAuth();
  try {
    const { data } = await mysqlApi.get('/api/auth/me');
    state.user = data;
  } catch (err) {
    if (err.network || err.code === 'DB_UNAVAILABLE') {
      state.user = s.user; // MySQL API down: keep working from the stored profile
      toast('MySQL API unreachable – using cached profile and conversation list (SQLite).', 'warn');
    } else {
      session.clear();
      return renderAuth();
    }
  }
  try { await loadConversations(); } catch (err) { toast(errorText(err), 'error'); }
  renderShell();
}

start();
