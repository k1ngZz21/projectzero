// Transactions Lab: real COMMIT and ROLLBACK/ABORT on each database, with before/after counts.
import { h, mount, errorText, busy, dbTag, dateTime, clock } from '../ui.js';
import { mysqlApi, sqliteApi, mongoApi } from '../api.js';
import { state } from '../state.js';

const LABS = [
  {
    key: 'mysql', db: 'MySQL', api: mysqlApi, failMode: 'rollback', failLabel: 'Run ROLLBACK',
    title: 'Create a conversation with participants',
    scenario: ['START TRANSACTION', 'INSERT conversation', 'INSERT each participant', 'Validate participant count', 'COMMIT, or ROLLBACK on any error'],
    failure: 'The failing run adds participant id 2147483000, which does not exist. The FOREIGN KEY on conversation_participants.user_id rejects it after the conversation row was already inserted.',
    labels: { conversations: 'conversations', participants: 'conversation_participants', demoConversations: '“TX demo” conversations' },
  },
  {
    key: 'sqlite', db: 'SQLite', api: sqliteApi, failMode: 'rollback', failLabel: 'Run ROLLBACK',
    title: 'Save a message to the offline queue',
    scenario: ['BEGIN IMMEDIATE', 'INSERT into offline_queue', 'UPDATE sync_state (pending_count + 1)', 'COMMIT, or ROLLBACK on any error'],
    failure: "The failing run also writes last_result = 'corrupted' in the sync_state update. The CHECK constraint only allows never/ok/partial/failed, so the second statement fails after the queue row was inserted.",
    labels: { queueRows: 'offline_queue rows (you)', pendingCount: 'sync_state.pending_count' },
  },
  {
    key: 'mongo', db: 'MongoDB', api: mongoApi, failMode: 'abort', failLabel: 'Run ABORT',
    title: 'Send a message with its metadata',
    scenario: ['startSession() + startTransaction()', 'insertOne message', 'insertOne message_event', 'insertOne initial reaction(s)', 'update conversation_stats', 'commitTransaction(), or abortTransaction()'],
    failure: 'The failing run inserts the same 👍 reaction twice. The unique index {messageId, userId, emoji} rejects the second one (E11000) after the message, event and first reaction were written in the session.',
    labels: { messages: 'messages', reactions: 'reactions', events: 'message_events' },
    needsConversation: true,
  },
];

export function renderLab(main) {
  const logEl = h('section', { class: 'card' });
  const cards = LABS.map((lab) => labCard(lab, () => drawLog()));
  mount(main, h('div', { class: 'page' },
    h('header', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Transactions Lab'),
        h('p', { class: 'muted' }, 'Each button runs a real transaction in its database through its own API. Compare the record counts before and after: a committed run adds rows, a rolled-back or aborted run leaves no partial rows.')),
      h('span', { class: 'db-tag db-all' }, 'MySQL · SQLite · MongoDB')),
    h('div', { class: 'grid-3' }, cards.map((c) => c.el)),
    h('p', { class: 'note' }, 'These are three independent transactions in three databases. LinkUp never treats them as one atomic operation. Data that crosses databases (the offline queue being sent to MongoDB) uses an idempotency key plus retries instead. See Local Storage › Sync.'),
    logEl));

  async function drawLog() {
    const results = await Promise.allSettled(LABS.map((l) => l.api.get('/api/demo/log')));
    const rows = results.flatMap((r, i) => (r.status === 'fulfilled' ? r.value.data.map((x) => ({ ...x, db: LABS[i].db })) : []))
      .sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 40);
    const down = results.map((r, i) => (r.status === 'rejected' ? LABS[i].db : null)).filter(Boolean);
    mount(logEl,
      h('div', { class: 'row-between' }, h('h2', {}, 'Transaction activity log'), h('button', { class: 'btn btn-ghost btn-sm', onclick: drawLog }, 'Refresh')),
      h('p', { class: 'muted small' }, 'Every transaction the APIs run (including normal app actions) is logged after it finishes, in its own database: MySQL transaction_log, SQLite tx_log, MongoDB tx_log.'),
      down.length ? h('div', { class: 'banner banner-warn' }, `Log unavailable for: ${down.join(', ')}`) : null,
      h('table', { class: 'table log-table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Time'), h('th', {}, 'Database'), h('th', {}, 'Operation'), h('th', {}, 'Outcome'), h('th', {}, 'Detail'))),
        h('tbody', {}, rows.map((r) => h('tr', {},
          h('td', { class: 'muted small nowrap', title: dateTime(r.at) }, clock(r.at)),
          h('td', {}, dbTag(r.db)),
          h('td', {}, h('code', {}, r.operation)),
          h('td', {}, h('span', { class: `tx-badge tx-${r.outcome.toLowerCase()}` }, r.outcome)),
          h('td', { class: 'small detail' }, r.detail || ''))))));
  }
  drawLog();
}

function labCard(lab, onRun) {
  const el = h('section', { class: `card lab lab-${lab.key}` });
  let result = null;
  let running = false;
  let counts = null;
  const convSelect = lab.needsConversation
    ? h('select', { 'aria-label': 'Conversation used for the MongoDB demo' }, state.conversations.map((c) => h('option', { value: c.id }, c.title)))
    : null;

  const loadCounts = async () => {
    try { counts = (await lab.api.get('/api/demo/stats')).data; } catch (err) { counts = { error: errorText(err) }; }
    draw();
  };

  const run = async (mode, btn) => {
    running = true; result = null; draw();
    try {
      const cid = convSelect ? Number(convSelect.value) : state.conversations[0]?.id;
      const body = { mode, ...(cid && lab.key !== 'mysql' ? { conversationId: cid } : {}) };
      result = (await busy(btn, lab.api.post('/api/demo/transaction', body))).data;
      counts = result.after;
    } catch (err) {
      result = { outcome: 'ERROR', error: errorText(err), steps: [] };
    }
    running = false;
    draw();
    onRun();
  };

  function draw() {
    const status = running ? 'running' : result ? result.outcome.toLowerCase() : 'idle';
    const statusText = { running: 'Running…', idle: 'Idle', commit: 'COMMITTED', rollback: 'ROLLED BACK', abort: 'ABORTED', error: 'ERROR' }[status];
    const commitBtn = h('button', { class: 'btn btn-commit', disabled: running || (lab.needsConversation && !state.conversations.length) }, 'Run COMMIT');
    const failBtn = h('button', { class: 'btn btn-fail', disabled: running || (lab.needsConversation && !state.conversations.length) }, lab.failLabel);
    commitBtn.onclick = () => run('commit', commitBtn);
    failBtn.onclick = () => run(lab.failMode, failBtn);

    mount(el,
      h('header', { class: 'lab-head' }, dbTag(lab.db), h('span', { class: `tx-status tx-${status}`, role: 'status' }, h('span', { class: 'svc-dot' }), statusText)),
      h('h2', {}, lab.title),
      h('ol', { class: 'scenario' }, lab.scenario.map((s) => h('li', {}, s))),
      h('details', { class: 'sub' }, h('summary', {}, 'How the failure is caused'), h('p', { class: 'small' }, lab.failure)),
      convSelect && (state.conversations.length
        ? h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Conversation'), convSelect)
        : h('p', { class: 'form-error small' }, 'Create a conversation first (People & Conversations).')),
      h('div', { class: 'lab-actions' }, commitBtn, failBtn),
      countsTable(lab, result, counts),
      result && result.steps?.length ? h('div', {},
        h('h3', {}, 'Steps executed'),
        h('ol', { class: 'steps' }, result.steps.map((s) => h('li', { class: /^(ERROR|ROLLBACK|abort)/.test(s.msg) ? 'bad' : /^(COMMIT|commit)/.test(s.msg) ? 'good' : '' }, s.msg)))) : null,
      result && h('div', { class: `explain ${result.verified ? 'ok' : 'bad'}` },
        result.error && result.outcome === 'ERROR' ? h('p', {}, result.error) : null,
        result.explanation && h('p', {}, result.explanation),
        result.outcome !== 'ERROR' && h('p', { class: 'verified' }, result.verified
          ? (result.outcome === 'COMMIT' ? '✓ Verified: the new rows are in the database.' : '✓ Verified: no partial records were left behind.')
          : '✗ Counts did not change as expected (another user may have written at the same time). Run again.')));
  }
  draw();
  loadCounts();
  return { el };
}

function countsTable(lab, result, counts) {
  if (!counts) return h('p', { class: 'muted small' }, 'Loading record counts…');
  if (counts.error) return h('p', { class: 'form-error small' }, counts.error);
  const before = result?.before;
  const after = result?.after || counts;
  return h('table', { class: 'table counts' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Table / collection'), h('th', { class: 'num' }, 'Before'), h('th', { class: 'num' }, 'After'), h('th', { class: 'num' }, 'Δ'))),
    h('tbody', {}, Object.entries(lab.labels).map(([k, label]) => {
      const d = before ? after[k] - before[k] : null;
      return h('tr', {}, h('td', {}, label), h('td', { class: 'num' }, before ? before[k] : '–'), h('td', { class: 'num' }, after[k]),
        h('td', { class: `num delta ${d > 0 ? 'up' : d === 0 ? 'zero' : ''}` }, d === null ? '' : d > 0 ? `+${d}` : String(d)));
    })));
}
