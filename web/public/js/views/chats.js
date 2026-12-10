// UI 3 – Messaging (API 3 · MongoDB). Drafts autosave to API 2 (SQLite); the list comes from API 1 (MySQL).
import { h, mount, clear, toast, errorText, avatar, clock, timeAgo, dateTime, debounce, busy, empty, dbTag, openModal } from '../ui.js';
import { mongoApi, sqliteApi } from '../api.js';
import { state, loadConversations, loadSummaries, conversationById, onChange } from '../state.js';

const EMOJIS = ['👍', '❤️', '😂', '🎉', '😮', '🙏', '✅'];
const CATEGORIES = { question: 'Question', announcement: 'Announcement', reminder: 'Reminder', important: 'Important' };
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const STATUS_LABEL = { sent: 'Sent', delivered: 'Delivered', read: 'Read' };

export function renderChats(main) {
  const v = {
    messages: [], hasMore: false, nextBefore: null, signature: '', editingId: null,
    boardOpen: false, boardFilter: null, searchResults: null, highlightId: null,
    attachments: [], cardOpen: false, draftState: '',
  };
  const listEl = h('div', { class: 'conv-list' });
  const threadEl = h('section', { class: 'thread', 'aria-label': 'Conversation' });
  const boardEl = h('aside', { class: 'board', 'aria-label': 'Context board' });
  const layout = h('div', { class: 'chats' }, h('section', { class: 'conv-pane' }, paneHead(), listEl), threadEl, boardEl);
  mount(main, layout);

  // ---------------------------------------------------------------- conversation list
  function paneHead() {
    const input = h('input', { type: 'search', placeholder: 'Search all messages', 'aria-label': 'Search all messages', minlength: 2 });
    const form = h('form', {
      class: 'search', role: 'search',
      onsubmit: async (e) => {
        e.preventDefault();
        const q = input.value.trim();
        if (q.length < 2) { v.searchResults = null; drawList(); return; }
        try {
          const { data } = await mongoApi.get(`/api/search?q=${encodeURIComponent(q)}`);
          v.searchResults = { q, data };
        } catch (err) { toast(errorText(err), 'error'); }
        drawList();
      },
    }, input);
    input.addEventListener('search', () => { if (!input.value) { v.searchResults = null; drawList(); } });
    return h('header', { class: 'pane-head' },
      h('div', { class: 'pane-title' }, h('h1', {}, 'Chats'), dbTag('MongoDB'),
        h('a', { class: 'btn btn-ghost btn-sm', href: '#/people', title: 'Create a conversation (MySQL)' }, '+ New')),
      form);
  }

  function drawList() {
    if (v.searchResults) {
      const { q, data } = v.searchResults;
      return mount(listEl,
        h('div', { class: 'list-note' }, `${data.length} result(s) for “${q}”`, h('button', { class: 'link-btn', onclick: () => { v.searchResults = null; drawList(); } }, 'Clear')),
        data.length ? data.map((m) => h('button', {
          class: 'conv-item', onclick: () => { v.highlightId = m.id; openConversation(m.conversationId); },
        },
        h('div', { class: 'conv-text' },
          h('div', { class: 'conv-row' }, h('strong', {}, conversationById(m.conversationId)?.title || `Conversation ${m.conversationId}`), h('time', {}, timeAgo(m.createdAt))),
          h('div', { class: 'conv-preview' }, m.contextCard && cardBadge(m.contextCard), `${m.senderName}: ${m.body}`)))) : empty('No matches', 'Search uses the MongoDB text index on message bodies and context card descriptions.'));
    }
    const items = state.conversations;
    mount(listEl,
      state.conversationsSource === 'sqlite-cache' && h('div', { class: 'banner banner-warn' }, 'MySQL API offline – showing the conversation list cached in SQLite.'),
      items.length ? items.map((c) => {
        const s = state.summaries[c.id] || {};
        const other = c.type === 'direct' ? c.participants.find((p) => p.userId !== state.user.id) : null;
        return h('button', { class: `conv-item${c.id === state.activeCid ? ' active' : ''}`, onclick: () => openConversation(c.id), 'aria-current': c.id === state.activeCid ? 'true' : null },
          c.type === 'group' ? h('span', { class: 'avatar avatar-md avatar-group', 'aria-hidden': 'true' }, String(c.participants.length)) : avatar(c.title, other?.avatarColor),
          h('div', { class: 'conv-text' },
            h('div', { class: 'conv-row' }, h('strong', {}, c.title), h('time', {}, s.lastMessageAt ? timeAgo(s.lastMessageAt) : '')),
            h('div', { class: 'conv-row' },
              h('span', { class: 'conv-preview' }, s.lastMessagePreview ? `${s.lastSenderName === state.user.displayName ? 'You' : s.lastSenderName}: ${s.lastMessagePreview}` : 'No messages yet'),
              h('span', { class: 'conv-badges' },
                s.activeCards ? h('span', { class: 'pill pill-card', title: 'Active context cards' }, `◆ ${s.activeCards}`) : null,
                s.unread ? h('span', { class: 'pill pill-unread', 'aria-label': `${s.unread} unread` }, s.unread) : null))));
      }) : empty('No conversations yet', 'Create one in People & Conversations.', h('a', { class: 'btn btn-primary btn-sm', href: '#/people' }, 'Start a conversation')));
  }

  // ---------------------------------------------------------------- thread
  const composer = buildComposer();
  const msgsEl = h('div', { class: 'messages', tabindex: '0', 'aria-label': 'Messages' });
  let threadHeadEl = h('header');

  function drawThread() {
    const c = conversationById(state.activeCid);
    if (!c) return mount(threadEl, empty('Pick a conversation', 'Messages are stored in MongoDB. Each one can carry a Context Card so nobody has to scroll to find what matters.'));
    const names = c.participants.map((p) => (p.userId === state.user.id ? 'You' : p.displayName)).join(', ');
    const count = state.summaries[c.id]?.activeCards || 0;
    threadHeadEl = h('header', { class: 'thread-head' },
      h('button', { class: 'icon-btn back-btn', 'aria-label': 'Back to chats', onclick: () => { state.activeCid = null; history.replaceState(null, '', '#/chats'); drawList(); drawThread(); clear(boardEl); } }, '←'),
      h('div', { class: 'thread-title' }, h('h2', {}, c.title), h('p', { class: 'muted' }, `${c.type === 'group' ? 'Group' : 'Direct'} · ${names}`)),
      h('div', { class: 'thread-actions' },
        h('button', { class: `btn btn-ghost btn-sm${v.boardOpen ? ' active' : ''}`, 'aria-pressed': String(v.boardOpen), onclick: () => { v.boardOpen = !v.boardOpen; drawThread(); drawBoard(); } },
          '◆ Context board', count ? h('span', { class: 'pill pill-card' }, count) : null)));
    mount(threadEl, threadHeadEl, msgsEl, state.conversationsSource === 'sqlite-cache'
      ? h('div', { class: 'banner banner-warn' }, 'Read-only while the MySQL API is offline. Use Queue offline below.') : null, composer.el);
    layout.classList.toggle('with-board', v.boardOpen);
  }

  /** scroll: 'auto' (stick to bottom only if already there) | 'bottom' | 'stay' | 'prepend' */
  function drawMessages({ scroll = 'auto' } = {}) {
    const nearBottom = msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 120;
    const prevHeight = msgsEl.scrollHeight;
    const prevTop = msgsEl.scrollTop;
    const c = conversationById(state.activeCid);
    mount(msgsEl,
      v.hasMore && h('button', { class: 'btn btn-ghost btn-sm load-older', onclick: loadOlder }, 'Load older messages'),
      v.messages.length ? v.messages.map((m, i) => messageEl(m, v.messages[i - 1], c)) : empty('No messages yet', 'Say hello, or attach a Context Card to make it stand out.'));
    if (v.highlightId) {
      const el = msgsEl.querySelector(`[data-id="${v.highlightId}"]`);
      if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); v.highlightId = null; return; }
    }
    if (scroll === 'bottom' || (scroll === 'auto' && nearBottom)) msgsEl.scrollTop = msgsEl.scrollHeight;
    else if (scroll === 'prepend') msgsEl.scrollTop = prevTop + (msgsEl.scrollHeight - prevHeight);
    else msgsEl.scrollTop = prevTop;
  }

  function messageEl(m, prev, c) {
    const mine = m.senderId === state.user.id;
    const showName = !mine && c?.type === 'group' && prev?.senderId !== m.senderId;
    const editing = v.editingId === m.id;
    const bubble = h('div', { class: 'bubble' },
      m.contextCard && contextCard(m.contextCard),
      m.deleted ? h('p', { class: 'deleted' }, 'Message deleted') : editing ? editForm(m) : h('p', { class: 'body' }, m.body),
      m.attachments.length ? h('ul', { class: 'attachments' }, m.attachments.map(attachmentEl)) : null);
    const reactions = Object.entries(m.reactionCounts);
    return h('article', { class: `msg${mine ? ' mine' : ''}${m.contextCard ? ` has-card card-${m.contextCard.category}` : ''}`, dataset: { id: m.id } },
      showName && h('span', { class: 'sender' }, m.senderName),
      bubble,
      reactions.length ? h('div', { class: 'reactions' }, reactions.map(([emoji, n]) => h('button', {
        class: `reaction${m.myReactions.includes(emoji) ? ' mine' : ''}`, 'aria-pressed': String(m.myReactions.includes(emoji)),
        title: m.myReactions.includes(emoji) ? 'Remove your reaction' : 'React', onclick: () => toggleReaction(m, emoji),
      }, emoji, ' ', n))) : null,
      h('div', { class: 'msg-meta' },
        h('time', { datetime: m.createdAt, title: dateTime(m.createdAt) }, clock(m.createdAt)),
        m.edited && !m.deleted ? h('button', { class: 'link-btn', onclick: () => showHistory(m) }, 'edited') : null,
        mine && !m.deleted ? h('span', { class: `status status-${m.status}`, title: `Delivered to ${m.deliveredTo.length}, read by ${m.readBy.length}` }, STATUS_LABEL[m.status]) : null),
      !m.deleted && !editing && h('div', { class: 'msg-actions', role: 'toolbar', 'aria-label': 'Message actions' },
        h('details', { class: 'emoji-picker' }, h('summary', { 'aria-label': 'Add reaction', title: 'React' }, '☺'),
          h('div', { class: 'emoji-pop' }, EMOJIS.map((e) => h('button', { 'aria-label': `React ${e}`, onclick: (ev) => { ev.target.closest('details').open = false; toggleReaction(m, e); } }, e)))),
        mine && h('button', { title: 'Edit', 'aria-label': 'Edit message', onclick: () => { v.editingId = m.id; drawMessages({ scroll: 'stay' }); } }, '✎'),
        mine && h('button', { title: 'Delete', 'aria-label': 'Delete message', onclick: () => deleteMessage(m) }, '🗑'),
        h('button', { title: 'Save on this device (SQLite)', 'aria-label': 'Save locally', onclick: () => saveLocally(m) }, '⤓'),
        h('button', { title: 'History', 'aria-label': 'Message history', onclick: () => showHistory(m) }, 'ⓘ')));
  }

  function editForm(m) {
    const ta = h('textarea', { class: 'edit-input', rows: 2, maxlength: 4000, 'aria-label': 'Edit message' });
    ta.value = m.body;
    setTimeout(() => ta.focus(), 0);
    const save = h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, 'Save');
    return h('form', {
      class: 'edit-form',
      onsubmit: async (e) => {
        e.preventDefault();
        if (!ta.value.trim()) return toast('Message cannot be empty', 'error');
        try {
          const { data } = await busy(save, mongoApi.patch(`/api/messages/${m.id}`, { body: ta.value }));
          replaceMessage(data);
          v.editingId = null;
          drawMessages({ scroll: 'stay' });
        } catch (err) { toast(errorText(err), 'error'); }
      },
      onkeydown: (e) => { if (e.key === 'Escape') { v.editingId = null; drawMessages({ scroll: 'stay' }); } },
    }, ta, h('div', { class: 'row-end' },
      h('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => { v.editingId = null; drawMessages({ scroll: 'stay' }); } }, 'Cancel'), save));
  }

  const replaceMessage = (m) => { v.messages = v.messages.map((x) => (x.id === m.id ? m : x)); };

  async function toggleReaction(m, emoji) {
    try {
      const { data } = m.myReactions.includes(emoji)
        ? await mongoApi.del(`/api/messages/${m.id}/reactions/${encodeURIComponent(emoji)}`)
        : await mongoApi.post(`/api/messages/${m.id}/reactions`, { emoji });
      replaceMessage(data);
      drawMessages({ scroll: 'stay' });
    } catch (err) { toast(errorText(err), 'error'); }
  }

  async function deleteMessage(m) {
    if (!confirm('Delete this message for everyone? Its text, card, attachments and reactions are removed.')) return;
    try {
      const { data } = await mongoApi.del(`/api/messages/${m.id}`);
      replaceMessage(data);
      drawMessages({ scroll: 'stay' });
      toast('Message deleted (MongoDB transaction committed)', 'ok');
    } catch (err) { toast(errorText(err), 'error'); }
  }

  async function saveLocally(m) {
    try {
      await sqliteApi.post('/api/saved', { messageId: m.id, conversationId: m.conversationId, message: m });
      toast('Saved on this device (SQLite). See Local Storage.', 'ok');
    } catch (err) { toast(errorText(err), 'error'); }
  }

  async function showHistory(m) {
    try {
      const { data } = await mongoApi.get(`/api/messages/${m.id}/history`);
      openModal('Message history', h('div', { class: 'history' },
        h('p', { class: 'muted' }, 'From the MongoDB message document (editHistory) and the message_events collection.'),
        h('h3', {}, 'Previous versions'),
        data.edits.length ? h('ol', {}, data.edits.map((e) => h('li', {}, h('q', {}, e.body), h('span', { class: 'muted' }, ` replaced ${dateTime(e.at)}`)))) : h('p', { class: 'muted' }, 'Never edited.'),
        h('h3', {}, 'Events'),
        h('ul', {}, data.events.map((e) => h('li', {}, h('strong', {}, e.type), ` by user ${e.actorId} · ${dateTime(e.at)}`)))));
    } catch (err) { toast(errorText(err), 'error'); }
  }

  // ---------------------------------------------------------------- data
  async function openConversation(id) {
    state.activeCid = Number(id);
    v.messages = []; v.signature = ''; v.editingId = null; v.attachments = [];
    history.replaceState(null, '', `#/chats?c=${id}`);
    drawList(); drawThread(); drawBoard();
    mount(msgsEl, h('p', { class: 'loading' }, 'Loading messages…'));
    composer.loadDraft();
    await refreshMessages(true);
  }

  async function refreshMessages(force = false) {
    const cid = state.activeCid;
    if (!cid || v.editingId) return;
    try {
      const { data, meta } = await mongoApi.get(`/api/conversations/${cid}/messages?limit=40`);
      if (cid !== state.activeCid) return;
      const older = v.messages.filter((m) => data.length && new Date(m.createdAt) < new Date(data[0].createdAt));
      const merged = [...older, ...data];
      const sig = JSON.stringify(merged.map((m) => [m.id, m.body, m.status, m.reactionCounts, m.myReactions, m.deleted, m.edited]));
      if (!force && sig === v.signature) return;
      v.signature = sig;
      v.messages = merged;
      if (!older.length) { v.hasMore = meta?.hasMore; v.nextBefore = meta?.nextBefore; }
      drawMessages({ scroll: force ? 'bottom' : 'auto' });
      if (data.some((m) => m.senderId !== state.user.id && !m.readBy.includes(state.user.id))) {
        await mongoApi.post(`/api/conversations/${cid}/read`).catch(() => {});
        if (state.summaries[cid]) state.summaries[cid].unread = 0;
        drawList();
      }
    } catch (err) {
      if (force) mount(msgsEl, empty('Could not load messages', errorText(err)));
    }
  }

  async function loadOlder() {
    try {
      const { data, meta } = await mongoApi.get(`/api/conversations/${state.activeCid}/messages?limit=40&before=${encodeURIComponent(v.nextBefore)}`);
      v.messages = [...data, ...v.messages];
      v.hasMore = meta.hasMore; v.nextBefore = meta.nextBefore;
      drawMessages({ scroll: 'prepend' });
    } catch (err) { toast(errorText(err), 'error'); }
  }

  // ---------------------------------------------------------------- context board
  async function drawBoard() {
    if (!v.boardOpen || !state.activeCid) return clear(boardEl);
    mount(boardEl, h('p', { class: 'loading' }, 'Loading cards…'));
    try {
      const q = v.boardFilter ? `?category=${v.boardFilter}` : '';
      const { data, meta } = await mongoApi.get(`/api/conversations/${state.activeCid}/context-cards${q}`);
      mount(boardEl,
        h('header', { class: 'board-head' }, h('h2', {}, 'Context board'), h('button', { class: 'icon-btn', 'aria-label': 'Close board', onclick: () => { v.boardOpen = false; drawThread(); clear(boardEl); } }, '✕')),
        h('p', { class: 'muted small' }, 'Active cards, most urgent first. Expired cards drop off automatically.'),
        h('div', { class: 'chip-row', role: 'group', 'aria-label': 'Filter by category' },
          h('button', { class: `chip${!v.boardFilter ? ' active' : ''}`, onclick: () => { v.boardFilter = null; drawBoard(); } }, 'All'),
          Object.entries(CATEGORIES).map(([k, label]) => h('button', { class: `chip chip-${k}${v.boardFilter === k ? ' active' : ''}`, onclick: () => { v.boardFilter = k; drawBoard(); } }, `${label} ${meta.counts[k] || ''}`))),
        data.length ? data.map((m) => h('button', { class: `board-card card-${m.contextCard.category}`, onclick: () => { v.highlightId = m.id; drawMessages(); } },
          contextCard(m.contextCard),
          h('p', {}, m.body),
          h('span', { class: 'muted small' }, `${m.senderName} · ${timeAgo(m.createdAt)}`))) : empty('No active cards', 'Use “Context card” in the composer to label a message.'));
    } catch (err) { mount(boardEl, empty('Board unavailable', errorText(err))); }
  }

  // ---------------------------------------------------------------- composer
  function buildComposer() {
    const ta = h('textarea', { rows: 2, maxlength: 4000, placeholder: 'Write a message…  (Enter to send, Shift+Enter for a new line)', 'aria-label': 'Message' });
    const cat = h('select', { 'aria-label': 'Card category' }, Object.entries(CATEGORIES).map(([k, l]) => h('option', { value: k }, l)));
    const pri = h('select', { 'aria-label': 'Priority' }, PRIORITIES.map((p) => h('option', { value: p, selected: p === 'normal' }, `${p[0].toUpperCase()}${p.slice(1)} priority`)));
    const exp = h('input', { type: 'datetime-local', 'aria-label': 'Expires (optional)', title: 'Expires (optional)' });
    const desc = h('input', { type: 'text', maxlength: 140, placeholder: 'Short description (optional)', 'aria-label': 'Card description' });
    const cardRow = h('div', { class: 'card-row', hidden: true }, h('span', { class: 'card-row-label' }, '◆ Context card'), cat, pri, exp, desc);
    const attachRow = h('ul', { class: 'attach-row' });
    const draftEl = h('span', { class: 'draft-state muted small', 'aria-live': 'polite' });
    const fileInput = h('input', { type: 'file', hidden: true, multiple: true, onchange: () => {
      for (const f of fileInput.files) if (v.attachments.length < 5) v.attachments.push({ kind: 'file', name: f.name, mimeType: f.type || 'application/octet-stream', sizeBytes: f.size });
      fileInput.value = '';
      drawAttachments();
    } });
    const cardBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'aria-pressed': 'false', onclick: () => setCardOpen(!v.cardOpen) }, '◆ Context card');
    const sendBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, 'Send');
    const queueBtn = h('button', { type: 'button', class: 'btn btn-ghost', title: 'Store in the SQLite offline queue and sync later', onclick: () => queueOffline() }, 'Queue offline');

    function setCardOpen(open) {
      v.cardOpen = open;
      cardRow.hidden = !open;
      cardBtn.setAttribute('aria-pressed', String(open));
      cardBtn.classList.toggle('active', open);
    }
    function currentCard() {
      if (!v.cardOpen) return null;
      return { category: cat.value, priority: pri.value, description: desc.value.trim() || null, expiresAt: exp.value ? new Date(exp.value).toISOString() : null };
    }
    function drawAttachments() {
      mount(attachRow, v.attachments.map((a, i) => h('li', { class: 'attach-chip' },
        a.kind === 'link' ? '🔗 ' : '📄 ', a.name, a.sizeBytes != null ? h('span', { class: 'muted' }, ` ${fmtSize(a.sizeBytes)}`) : null,
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${a.name}`, onclick: () => { v.attachments.splice(i, 1); drawAttachments(); } }, '✕'))));
    }
    function reset() {
      ta.value = ''; desc.value = ''; exp.value = ''; pri.value = 'normal'; cat.value = 'question';
      v.attachments = []; drawAttachments(); setCardOpen(false);
    }

    const saveDraft = debounce(async () => {
      const cid = state.activeCid;
      if (!cid) return;
      try {
        if (ta.value.trim()) {
          await sqliteApi.put(`/api/drafts/${cid}`, { body: ta.value, contextCard: currentCard() });
          draftEl.textContent = `Draft saved on this device (SQLite) · ${clock(new Date())}`;
        } else {
          await sqliteApi.del(`/api/drafts/${cid}`);
          draftEl.textContent = '';
        }
      } catch (err) { draftEl.textContent = err.network ? 'Draft not saved – SQLite API offline' : errorText(err); }
    }, 700);

    async function loadDraft() {
      reset(); draftEl.textContent = '';
      try {
        const { data } = await sqliteApi.get(`/api/drafts/${state.activeCid}`);
        if (data) {
          ta.value = data.body;
          if (data.contextCard) {
            setCardOpen(true);
            cat.value = data.contextCard.category; pri.value = data.contextCard.priority; desc.value = data.contextCard.description || '';
            if (data.contextCard.expiresAt) exp.value = toLocalInput(data.contextCard.expiresAt);
          }
          draftEl.textContent = `Draft restored from this device (SQLite) · saved ${timeAgo(data.updatedAt)}`;
        }
      } catch { /* drafts are optional */ }
    }

    async function send() {
      const body = ta.value.trim();
      if (!body) return;
      let contextCard;
      try { contextCard = currentCard(); } catch { return toast('Invalid expiry date', 'error'); }
      const cid = state.activeCid;
      try {
        await busy(sendBtn, mongoApi.post(`/api/conversations/${cid}/messages`, { body, contextCard, attachments: v.attachments }));
        reset();
        sqliteApi.del(`/api/drafts/${cid}`).catch(() => {});
        draftEl.textContent = '';
        await refreshMessages(true);
        loadSummaries().then(drawList);
        if (contextCard && v.boardOpen) drawBoard();
      } catch (err) {
        if (err.network || ['DB_UNAVAILABLE', 'MEMBERSHIP_UNAVAILABLE'].includes(err.code)) {
          toast(`${err.message} – message moved to the offline queue (SQLite).`, 'warn');
          return queueOffline();
        }
        toast(errorText(err), 'error');
      }
    }

    async function queueOffline() {
      const body = ta.value.trim();
      if (!body) return toast('Write a message first', 'error');
      if (v.attachments.length) return toast('Attachments cannot be queued offline. Remove them first.', 'error');
      try {
        const { meta } = await busy(queueBtn, sqliteApi.post('/api/queue', { conversationId: state.activeCid, body, contextCard: currentCard() }));
        reset();
        draftEl.textContent = `Queued in SQLite · ${meta.sync.pendingCount} waiting to sync`;
        toast('Queued locally (SQLite transaction committed). Sync it from Local Storage.', 'ok');
      } catch (err) { toast(errorText(err), 'error'); }
    }

    ta.addEventListener('input', saveDraft);
    for (const el of [cat, pri, exp, desc]) el.addEventListener('change', saveDraft);
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });

    const el = h('form', { class: 'composer', onsubmit: (e) => { e.preventDefault(); send(); } },
      cardRow, attachRow, ta,
      h('div', { class: 'composer-bar' },
        cardBtn,
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm', title: 'Attach file metadata (name, type, size) – the file itself is not uploaded', onclick: () => fileInput.click() }, '📄 File'),
        h('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => {
          const url = prompt('Link URL (http or https)');
          if (!url) return;
          try {
            const u = new URL(url);
            if (!/^https?:$/.test(u.protocol)) throw new Error();
            v.attachments.push({ kind: 'link', name: u.hostname + u.pathname.replace(/\/$/, ''), url: u.href });
            drawAttachments();
          } catch { toast('That is not a valid http(s) link', 'error'); }
        } }, '🔗 Link'),
        fileInput, draftEl, h('span', { class: 'spacer' }), queueBtn, sendBtn));
    return { el, loadDraft };
  }

  // ---------------------------------------------------------------- lifecycle
  drawList();
  drawThread();
  const initial = Number(new URLSearchParams(location.hash.split('?')[1]).get('c')) || state.activeCid || state.conversations[0]?.id;
  if (initial && conversationById(initial)) openConversation(initial);

  const off = onChange((what) => { if (what === 'conversations') { drawList(); drawThread(); } });
  const t1 = setInterval(() => { if (!document.hidden) refreshMessages(); }, 4000);
  const t2 = setInterval(async () => { if (!document.hidden) { await loadSummaries(); drawList(); } }, 12000);
  const t3 = setInterval(() => { if (!document.hidden) loadConversations().catch(() => {}); }, 30000);
  return () => { off(); clearInterval(t1); clearInterval(t2); clearInterval(t3); };
}

// ---------------------------------------------------------------- shared renderers
export function contextCard(card) {
  const expired = card.expiresAt && new Date(card.expiresAt) < new Date();
  return h('div', { class: `ctx-card ctx-${card.category}${expired ? ' expired' : ''}` },
    h('span', { class: 'ctx-cat' }, CATEGORIES[card.category]),
    h('span', { class: `ctx-pri pri-${card.priority}` }, card.priority),
    card.description && h('span', { class: 'ctx-desc' }, card.description),
    card.expiresAt && h('span', { class: 'ctx-exp', title: dateTime(card.expiresAt) }, expired ? 'expired' : `expires ${timeAgo(card.expiresAt)}`));
}

export function cardBadge(card) {
  return h('span', { class: `mini-card ctx-${card.category}` }, CATEGORIES[card.category]);
}

function attachmentEl(a) {
  return h('li', { class: 'attachment' }, a.kind === 'link'
    ? h('a', { href: a.url, target: '_blank', rel: 'noopener noreferrer' }, '🔗 ', a.name)
    : h('span', {}, '📄 ', a.name, h('span', { class: 'muted' }, ` · ${a.mimeType} · ${fmtSize(a.sizeBytes)}`)));
}

function fmtSize(n) {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

function toLocalInput(iso) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
