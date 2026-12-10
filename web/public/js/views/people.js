// UI 1 – People & Conversations (API 1 · MySQL): profile, conversation creation, participant management.
import { h, mount, toast, errorText, avatar, busy, empty, dbTag, dateTime, debounce, openModal } from '../ui.js';
import { mysqlApi } from '../api.js';
import { state, loadConversations, conversationById, onChange } from '../state.js';
import { session } from '../api.js';

export function renderPeople(main) {
  const v = { selectedId: state.activeCid, showArchived: false, archived: [], lastTx: null };
  const profileEl = h('section', { class: 'card' });
  const createEl = h('section', { class: 'card' });
  const listEl = h('section', { class: 'card' });
  const manageEl = h('section', { class: 'card' });
  const txEl = h('div');
  mount(main, h('div', { class: 'page' },
    h('header', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'People & Conversations'), h('p', { class: 'muted' }, 'Accounts, profiles, conversations and participants. Every action here goes to API 1, which stores it in MySQL.')),
      dbTag('MySQL')),
    h('div', { class: 'grid-2' }, h('div', { class: 'stack' }, profileEl, createEl, txEl), h('div', { class: 'stack' }, listEl, manageEl))));

  // ------------------------------------------------------------ profile
  function drawProfile() {
    const u = state.user;
    const err = h('p', { class: 'form-error', role: 'alert' });
    const name = h('input', { id: 'p-name', value: u.displayName, maxlength: 64, required: true });
    const bio = h('textarea', { id: 'p-bio', rows: 2, maxlength: 280, placeholder: 'A line about you' });
    bio.value = u.bio || '';
    const color = h('input', { id: 'p-color', type: 'color', value: u.avatarColor });
    const presence = h('select', { id: 'p-presence' }, ['online', 'away', 'busy', 'offline'].map((p) => h('option', { value: p, selected: u.presence === p }, p)));
    const save = h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, 'Save profile');
    const preview = h('div', { class: 'profile-preview' }, avatar(u.displayName, u.avatarColor, 'lg'),
      h('div', {}, h('strong', {}, u.displayName), h('p', { class: 'muted' }, `@${u.username} · ${u.email || ''}`), h('p', { class: 'muted small' }, `Member since ${dateTime(u.createdAt)}`)));
    mount(profileEl,
      h('h2', {}, 'My profile'),
      preview,
      h('form', {
        class: 'form', onsubmit: async (e) => {
          e.preventDefault(); err.textContent = '';
          try {
            const { data } = await busy(save, mysqlApi.patch('/api/users/me', { displayName: name.value, bio: bio.value, avatarColor: color.value.toUpperCase(), presence: presence.value }));
            state.user = data;
            session.set({ ...session.get(), user: data });
            toast('Profile updated (MySQL users table)', 'ok');
            drawProfile();
          } catch (ex) { err.textContent = errorText(ex); }
        },
      },
      h('div', { class: 'form-grid' },
        lbl('Display name', 'p-name', name), lbl('Presence', 'p-presence', presence),
        lbl('Bio', 'p-bio', bio, 'span-2'), lbl('Avatar colour', 'p-color', color)),
      err, h('div', { class: 'row-end' }, save)),
      passwordForm());
  }

  function passwordForm() {
    const cur = h('input', { id: 'pw-cur', type: 'password', autocomplete: 'current-password', required: true });
    const next = h('input', { id: 'pw-new', type: 'password', autocomplete: 'new-password', minlength: 8, required: true });
    const err = h('p', { class: 'form-error', role: 'alert' });
    const btn = h('button', { class: 'btn btn-ghost btn-sm', type: 'submit' }, 'Change password');
    return h('details', { class: 'sub' }, h('summary', {}, 'Change password'),
      h('form', {
        class: 'form', onsubmit: async (e) => {
          e.preventDefault(); err.textContent = '';
          try {
            await busy(btn, mysqlApi.put('/api/users/me/password', { currentPassword: cur.value, newPassword: next.value }));
            cur.value = next.value = '';
            toast('Password changed. Other sessions were signed out.', 'ok');
          } catch (ex) { err.textContent = errorText(ex); }
        },
      }, h('div', { class: 'form-grid' }, lbl('Current password', 'pw-cur', cur), lbl('New password', 'pw-new', next)), err, h('div', { class: 'row-end' }, btn)));
  }

  // ------------------------------------------------------------ create conversation
  function drawCreate() {
    let type = 'direct';
    const picked = new Map();
    const err = h('p', { class: 'form-error', role: 'alert' });
    const title = h('input', { id: 'c-title', maxlength: 100, placeholder: 'e.g. Capstone team' });
    const titleField = lbl('Group title', 'c-title', title);
    const search = h('input', { id: 'c-search', type: 'search', placeholder: 'Search people by name or username', autocomplete: 'off' });
    const results = h('ul', { class: 'pick-results' });
    const chips = h('div', { class: 'chip-row' });
    const create = h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, 'Create conversation');

    const drawPicked = () => mount(chips, [...picked.values()].map((u) => h('span', { class: 'chip active' }, u.displayName,
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${u.displayName}`, onclick: () => { picked.delete(u.id); drawPicked(); } }, '✕'))));
    const doSearch = debounce(async () => {
      try {
        const { data } = await mysqlApi.get(`/api/users?search=${encodeURIComponent(search.value.trim())}`);
        mount(results, data.length ? data.map((u) => h('li', {}, h('button', {
          type: 'button', class: 'pick', onclick: () => {
            if (type === 'direct') picked.clear();
            picked.set(u.id, u); drawPicked();
          },
        }, avatar(u.displayName, u.avatarColor, 'sm'), h('span', {}, h('strong', {}, u.displayName), h('span', { class: 'muted' }, ` @${u.username}`))))) : h('li', { class: 'muted small' }, 'No people found'));
      } catch (ex) { mount(results, h('li', { class: 'form-error' }, errorText(ex))); }
    }, 250);
    search.addEventListener('input', doSearch);
    search.addEventListener('focus', doSearch);

    const typeBtn = (t, label) => h('button', { type: 'button', role: 'radio', 'aria-checked': String(type === t), class: `seg${type === t ? ' active' : ''}`, onclick: () => { type = t; if (t === 'direct' && picked.size > 1) picked.clear(); draw(); } }, label);
    const segs = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': 'Conversation type' });
    const draw = () => { mount(segs, typeBtn('direct', 'Direct (1:1)'), typeBtn('group', 'Group')); titleField.hidden = type !== 'group'; drawPicked(); };
    draw();

    mount(createEl,
      h('h2', {}, 'New conversation'),
      h('p', { class: 'muted small' }, 'Runs as one MySQL transaction: the conversation row and every participant row are committed together, or not at all.'),
      h('form', {
        class: 'form', onsubmit: async (e) => {
          e.preventDefault(); err.textContent = '';
          try {
            const res = await busy(create, mysqlApi.post('/api/conversations', { type, title: title.value, participantIds: [...picked.keys()] }));
            v.lastTx = { label: `Create conversation “${res.data.title}”`, ...res.meta.transaction };
            toast(res.meta.transaction.outcome === 'EXISTING' ? 'You already have a direct chat with this person' : 'Conversation created (MySQL COMMIT)', 'ok');
            picked.clear(); title.value = ''; search.value = ''; mount(results); drawPicked();
            v.selectedId = res.data.id;
            await loadConversations();
            drawTx();
          } catch (ex) {
            err.textContent = errorText(ex);
            if (ex.details?.transaction) { v.lastTx = { label: 'Create conversation (failed)', ...ex.details.transaction }; drawTx(); }
          }
        },
      }, segs, titleField, lbl('Participants', 'c-search', search), results, chips, err, h('div', { class: 'row-end' }, create)));
  }

  function drawTx() {
    if (!v.lastTx) return mount(txEl);
    mount(txEl, h('section', { class: `card tx-mini tx-${v.lastTx.outcome.toLowerCase()}` },
      h('div', { class: 'row-between' }, h('h3', {}, 'Last MySQL transaction'), h('span', { class: `tx-badge tx-${v.lastTx.outcome.toLowerCase()}` }, v.lastTx.outcome)),
      h('p', { class: 'muted small' }, v.lastTx.label),
      h('ol', { class: 'steps' }, (v.lastTx.steps || []).map((s) => h('li', {}, s.msg)))));
  }

  // ------------------------------------------------------------ list + manage
  async function drawList() {
    let list = state.conversations;
    if (v.showArchived) {
      try { list = (await mysqlApi.get('/api/conversations?archived=true')).data; } catch (ex) { toast(errorText(ex), 'error'); }
    }
    mount(listEl,
      h('div', { class: 'row-between' }, h('h2', {}, 'My conversations'),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: v.showArchived, onchange: (e) => { v.showArchived = e.target.checked; drawList(); } }), 'Show archived')),
      list.length ? h('ul', { class: 'plain-list' }, list.map((c) => h('li', {}, h('button', {
        class: `list-row${c.id === v.selectedId ? ' active' : ''}`, onclick: () => { v.selectedId = c.id; drawList(); drawManage(list); },
      },
      h('span', { class: 'list-main' }, h('strong', {}, c.title), c.isArchived && h('span', { class: 'pill' }, 'archived')),
      h('span', { class: 'muted small' }, `${c.type} · ${c.participants.length} people · you are ${c.myRole}`))))) : empty('No conversations', 'Create your first one on the left.'));
    drawManage(list);
  }

  function drawManage(list = state.conversations) {
    const c = list.find((x) => x.id === v.selectedId) || conversationById(v.selectedId);
    if (!c) return mount(manageEl, empty('Select a conversation', 'Manage its title, participants and roles here.'));
    const canAdmin = ['owner', 'admin'].includes(c.myRole);
    const err = h('p', { class: 'form-error', role: 'alert' });
    const act = async (btn, promise, okMsg) => {
      err.textContent = '';
      try { const r = await busy(btn, promise); if (okMsg) toast(okMsg, 'ok'); await loadConversations(); drawList(); return r; } catch (ex) { err.textContent = errorText(ex); }
    };
    const titleIn = h('input', { value: c.title, maxlength: 100, 'aria-label': 'Group title', disabled: !canAdmin || c.type !== 'group' });
    const renameBtn = h('button', { class: 'btn btn-ghost btn-sm', disabled: !canAdmin || c.type !== 'group', onclick: (e) => act(e.currentTarget, mysqlApi.patch(`/api/conversations/${c.id}`, { title: titleIn.value }), 'Renamed') }, 'Rename');
    const me = c.participants.find((p) => p.userId === state.user.id);

    const addSearch = h('input', { type: 'search', placeholder: 'Add someone…', 'aria-label': 'Add participant' });
    const addResults = h('ul', { class: 'pick-results' });
    addSearch.addEventListener('input', debounce(async () => {
      if (!addSearch.value.trim()) return mount(addResults);
      try {
        const { data } = await mysqlApi.get(`/api/users?search=${encodeURIComponent(addSearch.value.trim())}`);
        const inside = new Set(c.participants.map((p) => p.userId));
        mount(addResults, data.filter((u) => !inside.has(u.id)).map((u) => h('li', {}, h('button', {
          type: 'button', class: 'pick', onclick: (e) => act(e.currentTarget, mysqlApi.post(`/api/conversations/${c.id}/participants`, { userId: u.id }), `${u.displayName} added`),
        }, avatar(u.displayName, u.avatarColor, 'sm'), h('span', {}, h('strong', {}, u.displayName), h('span', { class: 'muted' }, ` @${u.username}`))))));
      } catch (ex) { mount(addResults, h('li', { class: 'form-error' }, errorText(ex))); }
    }, 250));

    mount(manageEl,
      h('div', { class: 'row-between' }, h('h2', {}, c.title), h('a', { class: 'btn btn-ghost btn-sm', href: `#/chats?c=${c.id}` }, 'Open in Chats →')),
      h('p', { class: 'muted small' }, `Conversation #${c.id} · ${c.type} · created ${dateTime(c.createdAt)} · your role: ${c.myRole}`),
      c.type === 'group' && h('div', { class: 'inline-form' }, titleIn, renameBtn),
      h('div', { class: 'chip-row' },
        h('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => act(e.currentTarget, mysqlApi.patch(`/api/conversations/${c.id}`, { isArchived: !c.isArchived }), c.isArchived ? 'Unarchived' : 'Archived') }, c.isArchived ? 'Unarchive' : 'Archive'),
        h('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => act(e.currentTarget, mysqlApi.patch(`/api/conversations/${c.id}`, { muted: !me?.muted }), me?.muted ? 'Unmuted' : 'Muted') }, me?.muted ? 'Unmute' : 'Mute'),
        h('button', { class: 'btn btn-danger btn-sm', onclick: async (e) => {
          if (!confirm(`Leave “${c.title}”?${c.myRole === 'owner' ? ' Ownership passes to the next admin/member.' : ''}`)) return;
          const r = await act(e.currentTarget, mysqlApi.del(`/api/conversations/${c.id}/participants/${state.user.id}`), 'You left the conversation');
          if (r) { v.lastTx = { label: 'Leave conversation', ...r.meta.transaction }; v.selectedId = null; drawTx(); if (state.activeCid === c.id) state.activeCid = null; }
        } }, 'Leave')),
      err,
      h('h3', {}, `Participants (${c.participants.length})`),
      h('table', { class: 'table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Person'), h('th', {}, 'Role'), h('th', {}, 'Joined'), h('th', { class: 'num' }, ''))),
        h('tbody', {}, c.participants.map((p) => h('tr', {},
          h('td', {}, h('button', { class: 'person', onclick: () => showProfile(p.userId) }, avatar(p.displayName, p.avatarColor, 'sm'), h('span', {}, p.displayName, h('span', { class: 'muted' }, ` @${p.username}`)), h('span', { class: `presence presence-${p.presence}`, title: p.presence }))),
          h('td', {}, h('span', { class: `role role-${p.role}` }, p.role)),
          h('td', { class: 'muted small' }, dateTime(p.joinedAt)),
          h('td', { class: 'num' },
            c.myRole === 'owner' && p.role !== 'owner' && c.type === 'group' && h('button', { class: 'link-btn', onclick: (e) => act(e.currentTarget, mysqlApi.patch(`/api/conversations/${c.id}/participants/${p.userId}`, { role: p.role === 'admin' ? 'member' : 'admin' }), 'Role updated') }, p.role === 'admin' ? 'Make member' : 'Make admin'),
            canAdmin && p.role !== 'owner' && p.userId !== state.user.id && c.type === 'group' && h('button', { class: 'link-btn danger', onclick: (e) => { if (confirm(`Remove ${p.displayName}?`)) act(e.currentTarget, mysqlApi.del(`/api/conversations/${c.id}/participants/${p.userId}`), `${p.displayName} removed`); } }, 'Remove')))))),
      c.type === 'group' && canAdmin && h('div', { class: 'add-participant' }, addSearch, addResults));
  }

  async function showProfile(id) {
    try {
      const { data: u } = await mysqlApi.get(`/api/users/${id}`);
      openModal('Profile', h('div', { class: 'profile-preview' }, avatar(u.displayName, u.avatarColor, 'lg'),
        h('div', {}, h('strong', {}, u.displayName), h('p', { class: 'muted' }, `@${u.username} · ${u.presence}`),
          u.bio && h('p', {}, u.bio),
          h('p', { class: 'muted small' }, `Member since ${dateTime(u.createdAt)} · ${u.sharedConversations} shared conversation(s)`))));
    } catch (ex) { toast(errorText(ex), 'error'); }
  }

  drawProfile(); drawCreate(); drawTx(); drawList();
  const off = onChange((what) => { if (what === 'conversations' && !v.showArchived) drawList(); });
  return off;
}

function lbl(text, id, input, cls = '') {
  return h('label', { class: `field ${cls}`, for: id }, h('span', { class: 'field-label' }, text), input);
}
