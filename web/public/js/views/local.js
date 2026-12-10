// UI 2 – Local Storage (API 2 · SQLite): drafts, offline queue, sync status, saved messages, cache.
import { h, mount, toast, errorText, busy, empty, dbTag, dateTime, timeAgo } from '../ui.js';
import { sqliteApi } from '../api.js';
import { state, conversationById, loadSummaries } from '../state.js';
import { contextCard } from './chats.js';

export function renderLocal(main) {
  const deviceEl = h('section', { class: 'card device' });
  const syncEl = h('section', { class: 'card' });
  const queueEl = h('section', { class: 'card' });
  const draftsEl = h('section', { class: 'card' });
  const savedEl = h('section', { class: 'card' });
  const cacheEl = h('section', { class: 'card' });
  mount(main, h('div', { class: 'page' },
    h('header', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Local Storage'), h('p', { class: 'muted' }, 'Data kept on this device in a SQLite file through API 2: drafts, messages waiting to be sent, sync status, saved messages and cached conversations.')),
      dbTag('SQLite')),
    deviceEl,
    h('div', { class: 'grid-2' }, h('div', { class: 'stack' }, syncEl, queueEl), h('div', { class: 'stack' }, draftsEl, savedEl, cacheEl))));

  const convName = (id) => conversationById(id)?.title || `Conversation #${id}`;

  async function drawDevice() {
    try {
      const { data } = await sqliteApi.health();
      mount(deviceEl,
        h('div', { class: 'kv-grid' },
          kv('Database file', h('code', {}, data.file)),
          kv('SQLite version', data.version),
          kv('File created', dateTime(data.databaseCreatedAt)),
          kv('API process started', dateTime(data.processStartedAt))),
        h('p', { class: 'muted small' }, 'Persistence check: stop the SQLite API (or the whole app) and start it again. “API process started” changes, but your drafts, queue and saved messages below are still here, because they live in the file, not in memory.'));
    } catch (err) {
      mount(deviceEl, h('div', { class: 'banner banner-error' }, `SQLite API unreachable: ${errorText(err)}. Start it with “npm run start:sqlite-api”.`));
    }
  }

  async function drawQueueAndSync() {
    let items; let sync;
    try {
      const res = await sqliteApi.get('/api/queue');
      items = res.data; sync = res.meta.sync;
    } catch (err) {
      mount(syncEl, empty('Unavailable', errorText(err)));
      return mount(queueEl);
    }
    const syncBtn = h('button', { class: 'btn btn-primary btn-sm', onclick: async (e) => {
      try {
        const { data } = await busy(e.currentTarget, sqliteApi.post('/api/sync'));
        toast(data.message, data.attempted && data.synced < data.attempted ? 'warn' : 'ok');
        loadSummaries();
      } catch (err) { toast(errorText(err), 'error'); }
      drawQueueAndSync();
    } }, 'Sync now');
    mount(syncEl,
      h('div', { class: 'row-between' }, h('h2', {}, 'Sync status'), syncBtn),
      h('div', { class: 'stat-row' },
        stat('Waiting to sync', sync.pendingCount),
        stat('Last result', sync.lastResult),
        stat('Last sync', sync.lastSyncAt ? timeAgo(sync.lastSyncAt) : 'never')),
      h('p', { class: `consistency ${sync.consistent ? 'ok' : 'bad'}` },
        sync.consistent ? '✓ sync_state.pending_count matches the queue' : `✗ pending_count ${sync.pendingCount} ≠ ${sync.actualUnsynced} unsynced rows`),
      sync.lastMessage && h('p', { class: 'muted small' }, sync.lastMessage),
      h('p', { class: 'muted small' }, 'Sync sends each queued message to the MongoDB API with its client_msg_id. If a send times out and is retried, MongoDB returns the original message instead of a duplicate. Failed items are retried up to 5 times.'));

    mount(queueEl,
      h('h2', {}, 'Offline queue'),
      h('p', { class: 'muted small' }, 'Use “Queue offline” in Chats, or send while the MongoDB API is down. Queuing is a SQLite transaction: INSERT into offline_queue + UPDATE sync_state.'),
      items.length ? h('table', { class: 'table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Message'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Tries'), h('th', { class: 'num' }, ''))),
        h('tbody', {}, items.map((q) => h('tr', {},
          h('td', {}, h('div', { class: 'cell-main' }, q.contextCard && contextCard(q.contextCard), h('span', {}, q.body)),
            h('div', { class: 'muted small' }, `${convName(q.conversationId)} · ${timeAgo(q.createdAt)}`),
            q.lastError && h('div', { class: 'form-error small' }, q.lastError)),
          h('td', {}, h('span', { class: `qstatus q-${q.status}` }, q.status)),
          h('td', { class: 'num' }, q.attempts),
          h('td', { class: 'num' },
            q.status === 'failed' && h('button', { class: 'link-btn', onclick: async () => { try { await sqliteApi.post(`/api/queue/${q.id}/retry`); drawQueueAndSync(); } catch (err) { toast(errorText(err), 'error'); } } }, 'Retry'),
            q.status !== 'syncing' && h('button', { class: 'link-btn danger', onclick: async () => {
              if (q.status !== 'synced' && !confirm('Discard this unsent message?')) return;
              try { await sqliteApi.del(`/api/queue/${q.id}`); drawQueueAndSync(); } catch (err) { toast(errorText(err), 'error'); }
            } }, q.status === 'synced' ? 'Clear' : 'Discard'))))))
        : empty('Queue is empty', 'Nothing is waiting to be sent.'));
  }

  async function drawDrafts() {
    try {
      const { data } = await sqliteApi.get('/api/drafts');
      mount(draftsEl, h('h2', {}, 'Drafts'),
        h('p', { class: 'muted small' }, 'Autosaved while you type in Chats (one per conversation).'),
        data.length ? h('ul', { class: 'plain-list' }, data.map((d) => h('li', { class: 'list-row static' },
          h('div', { class: 'cell-main' }, h('strong', {}, convName(d.conversationId)), d.contextCard && contextCard(d.contextCard), h('span', { class: 'clamp' }, d.body),
            h('span', { class: 'muted small' }, `saved ${timeAgo(d.updatedAt)}`)),
          h('div', { class: 'row-end' },
            h('a', { class: 'link-btn', href: `#/chats?c=${d.conversationId}` }, 'Open'),
            h('button', { class: 'link-btn danger', onclick: async () => { await sqliteApi.del(`/api/drafts/${d.conversationId}`).catch((e) => toast(errorText(e), 'error')); drawDrafts(); } }, 'Delete'))))) : empty('No drafts', 'Start typing in a chat and leave without sending.'));
    } catch (err) { mount(draftsEl, h('h2', {}, 'Drafts'), empty('Unavailable', errorText(err))); }
  }

  async function drawSaved() {
    try {
      const { data } = await sqliteApi.get('/api/saved');
      mount(savedEl, h('h2', {}, 'Saved messages'),
        h('p', { class: 'muted small' }, 'Copies you kept with “Save locally” (⤓). Readable even if MongoDB is offline.'),
        data.length ? h('ul', { class: 'plain-list' }, data.map((s) => h('li', { class: 'list-row static' },
          h('div', { class: 'cell-main' }, h('strong', {}, `${s.message.senderName} in ${convName(s.conversationId)}`), s.message.contextCard && contextCard(s.message.contextCard), h('span', { class: 'clamp' }, s.message.body || '(deleted)'),
            h('span', { class: 'muted small' }, `sent ${dateTime(s.message.createdAt)} · saved ${timeAgo(s.savedAt)}`)),
          h('button', { class: 'link-btn danger', onclick: async () => { await sqliteApi.del(`/api/saved/${s.messageId}`).catch((e) => toast(errorText(e), 'error')); drawSaved(); } }, 'Remove')))) : empty('Nothing saved', 'Hover a message in Chats and press ⤓.'));
    } catch (err) { mount(savedEl, h('h2', {}, 'Saved messages'), empty('Unavailable', errorText(err))); }
  }

  async function drawCache() {
    try {
      const { data } = await sqliteApi.get('/api/cache/conversations');
      mount(cacheEl, h('h2', {}, 'Cached conversations'),
        h('p', { class: 'muted small' }, `Snapshot of your MySQL conversation list, refreshed in one SQLite transaction on every load. Used when the MySQL API is down${state.conversationsSource === 'sqlite-cache' ? ' – which is happening right now.' : '.'}`),
        data.length ? h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Conversation'), h('th', {}, 'Type'), h('th', { class: 'num' }, 'People'), h('th', {}, 'Cached'))),
          h('tbody', {}, data.map((c) => h('tr', {}, h('td', {}, c.title), h('td', {}, c.type), h('td', { class: 'num' }, c.participants?.length ?? '–'), h('td', { class: 'muted small' }, timeAgo(c.cachedAt)))))) : empty('Cache empty', 'It fills after the conversation list loads once.'));
    } catch (err) { mount(cacheEl, h('h2', {}, 'Cached conversations'), empty('Unavailable', errorText(err))); }
  }

  const all = () => { drawDevice(); drawQueueAndSync(); drawDrafts(); drawSaved(); drawCache(); };
  all();
  const t = setInterval(() => { if (!document.hidden) drawQueueAndSync(); }, 8000);
  return () => clearInterval(t);
}

const kv = (k, v) => h('div', { class: 'kv' }, h('span', { class: 'kv-k' }, k), h('span', { class: 'kv-v' }, v));
const stat = (label, value) => h('div', { class: 'stat' }, h('span', { class: 'stat-v' }, String(value)), h('span', { class: 'stat-k' }, label));
