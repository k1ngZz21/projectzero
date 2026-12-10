/* Relay · Messenger frontend. Talks only to the MySQL API (APP_CONFIG.API_BASE). */
"use strict";

const API = window.APP_CONFIG.API_BASE;
const POLL_MS = 3500;
const PAGE = 50;
const EMOJIS = ["👍", "❤️", "😂", "😮", "😢", "✅"];

const state = {
  token: localStorage.getItem("relay.token"),
  me: null,
  convos: [],
  users: [],
  activeId: null,
  messages: new Map(),
  hasOlder: false,
  pfilter: "",
  signature: "",
  pollTimer: null,
  view: "chats",
};

/* ------------------------------------------------------------------ helpers */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

class ApiError extends Error {
  constructor(message, status, data) { super(message); this.status = status; this.data = data; }
}

function detailText(detail) {
  if (!detail) return "Request failed";
  if (typeof detail === "string") return detail;
  if (detail.message) return detail.message;
  if (Array.isArray(detail)) return detail.map((d) => d.msg || d).join("; ");
  return JSON.stringify(detail);
}

async function api(path, { method = "GET", body } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  let res;
  try {
    res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiError(`Cannot reach the Messenger API at ${API}. Is it running?`, 0);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.token && !path.startsWith("/api/auth")) signOut(true);
    throw new ApiError(detailText(data.detail), res.status, data);
  }
  return data;
}

function toast(message, type = "") {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), type === "error" ? 6000 : 3500);
}

async function busy(button, fn) {
  const label = button.innerHTML;
  button.disabled = true;
  button.innerHTML = `<span class="spinner"></span> ${label}`;
  try { return await fn(); } finally { button.disabled = false; button.innerHTML = label; }
}

const parseTime = (s) => (s ? new Date(/[zZ]|[+-]\d\d:\d\d$/.test(s) ? s : s + "Z") : null);
const fmtClock = (d) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function fmtDay(d) {
  const today = new Date(); const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" });
}
function fmtShort(s) {
  const d = parseTime(s); if (!d) return "";
  return d.toDateString() === new Date().toDateString() ? fmtClock(d) : d.toLocaleDateString([], { month: "short", day: "numeric" });
}
const initials = (name) => (name || "?").split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();

function avatar(user, extra = "", withDot = false) {
  const color = user?.avatar_color || "#39404d";
  const dot = withDot && user?.status ? `<span class="dot ${esc(user.status)}"></span>` : "";
  return `<div class="avatar ${extra}" style="background:${esc(color)}" title="${esc(user?.display_name)}">${esc(initials(user?.display_name))}${dot}</div>`;
}
function convoAvatar(c, extra = "") {
  if (c.type === "direct") return avatar(c.peer || { display_name: c.display_title }, extra, true);
  return `<div class="avatar group ${extra}" style="background:#39404d">${esc(initials(c.display_title))}</div>`;
}

/* ------------------------------------------------------------------ auth */
function showAuth() {
  $("#app").hidden = true;
  $("#auth").hidden = false;
  stopPolling();
}

async function showApp() {
  $("#auth").hidden = true;
  $("#app").hidden = false;
  renderMe();
  await loadConvos();
  startPolling();
}

function renderMe() {
  const me = state.me;
  $("#rail-me").style.background = me.avatar_color;
  $("#rail-me").textContent = initials(me.display_name);
  $("#rail-me").title = `Signed in as ${me.display_name} (@${me.username})`;
}

function signOut(expired = false) {
  if (!expired && state.token) api("/api/auth/logout", { method: "POST" }).catch(() => {});
  localStorage.removeItem("relay.token");
  Object.assign(state, { token: null, me: null, convos: [], activeId: null, messages: new Map() });
  $("#chat").hidden = true; $("#chat-empty").hidden = false; $("#details").hidden = true;
  showAuth();
  if (expired) $("#auth-error").textContent = "Your session ended. Sign in again.";
}

function bindAuth() {
  $$("[data-auth-tab]").forEach((tab) => tab.addEventListener("click", () => {
    $$("[data-auth-tab]").forEach((t) => t.classList.toggle("active", t === tab));
    $("#login-form").hidden = tab.dataset.authTab !== "login";
    $("#register-form").hidden = tab.dataset.authTab !== "register";
    $("#auth-error").textContent = "";
  }));
  for (const [formId, path] of [["#login-form", "/api/auth/login"], ["#register-form", "/api/auth/register"]]) {
    $(formId).addEventListener("submit", async (e) => {
      e.preventDefault();
      $("#auth-error").textContent = "";
      const body = Object.fromEntries(new FormData(e.target));
      try {
        const data = await busy(e.submitter || $("button", e.target), () => api(path, { method: "POST", body }));
        state.token = data.token; state.me = data.user;
        localStorage.setItem("relay.token", data.token);
        e.target.reset();
        await showApp();
      } catch (err) { $("#auth-error").textContent = err.message; }
    });
  }
}

/* ------------------------------------------------------------------ navigation */
function setView(view) {
  state.view = view;
  $$(".rail-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  $$(".view").forEach((v) => v.classList.toggle("active", v.dataset.viewPanel === view));
  if (view === "profile") fillProfile();
  if (view === "tx") loadTx();
}

/* ------------------------------------------------------------------ conversations */
async function loadConvos(quiet = false) {
  if (!quiet && !state.convos.length) $("#convo-list").innerHTML = `<li class="loading-row"><span class="spinner"></span> Loading chats…</li>`;
  try {
    state.convos = await api("/api/conversations");
    renderConvos();
    if (state.activeId) {
      const c = state.convos.find((x) => x.id === state.activeId);
      if (c) renderChatHead(c); else closeChat();
    }
  } catch (err) {
    if (!quiet) $("#convo-list").innerHTML = `<li class="loading-row">${esc(err.message)} <button class="btn small" onclick="loadConvos()">Retry</button></li>`;
  }
}

function renderConvos() {
  const filter = $("#convo-filter").value.trim().toLowerCase();
  const list = state.convos.filter((c) => !filter || c.display_title.toLowerCase().includes(filter));
  if (!list.length) {
    $("#convo-list").innerHTML = `<li class="loading-row">${filter ? "No chats match." : "No chats yet. Start one with + or New group."}</li>`;
    return;
  }
  $("#convo-list").innerHTML = list.map((c) => {
    let preview = "No messages yet";
    if (c.last_message_id) {
      const who = c.type === "group" && c.last_sender_name ? `${c.last_sender_name.split(" ")[0]}: ` : "";
      const tag = c.last_priority !== "normal" && c.last_body !== null ? `<span class="tag ${c.last_priority}">${c.last_priority}</span>` : "";
      preview = `${tag}${esc(who)}${c.last_body === null ? "<em>message deleted</em>" : esc(c.last_body)}`;
    }
    const badge = c.urgent_unread ? `<span class="badge urgent" title="Unread urgent messages">${c.urgent_unread}!</span>`
      : c.unread ? `<span class="badge">${c.unread}</span>` : "";
    return `<li class="convo ${c.id === state.activeId ? "active" : ""}" data-id="${c.id}" tabindex="0">
      ${convoAvatar(c)}
      <div class="convo-main"><div class="convo-name">${esc(c.display_title)}</div><div class="convo-preview">${preview}</div></div>
      <div class="convo-meta"><span>${fmtShort(c.last_created_at || c.created_at)}</span>${badge}</div></li>`;
  }).join("");
}

function renderChatHead(c) {
  $("#chat-avatar").outerHTML = convoAvatar(c).replace('class="avatar', 'id="chat-avatar" class="avatar');
  $("#chat-name").textContent = c.display_title;
  $("#chat-sub").textContent = c.type === "group"
    ? `${c.members.length} members · ${c.members.map((m) => m.display_name.split(" ")[0]).join(", ")}`
    : `@${c.peer?.username || ""} · ${c.peer?.status || ""}`;
  if (!$("#details").hidden) renderDetails(c);
}

async function openConversation(id, focusMessageId = null) {
  state.activeId = id;
  state.messages = new Map();
  state.signature = "";
  state.pfilter = "";
  $$("#priority-filter button").forEach((b) => b.classList.toggle("active", b.dataset.pf === ""));
  const c = state.convos.find((x) => x.id === id);
  if (!c) return;
  $("#chat-empty").hidden = true;
  $("#chat").hidden = false;
  $(".view-chats").classList.add("chat-open");
  renderChatHead(c);
  renderConvos();
  $("#messages").innerHTML = `<div class="loading-row"><span class="spinner"></span> Loading messages…</div>`;
  try {
    await fetchLatest();
    let pages = 0;
    while (focusMessageId && state.hasOlder && minId() > focusMessageId && pages++ < 20) await fetchOlder(false);
    renderMessages(true);
    if (focusMessageId) flashMessage(focusMessageId);
    markRead(id);
  } catch (err) {
    $("#messages").innerHTML = `<div class="loading-row">${esc(err.message)}</div>`;
  }
  $("#composer-input").focus();
}

function closeChat() {
  state.activeId = null;
  $("#chat").hidden = true; $("#chat-empty").hidden = false; $("#details").hidden = true;
  $(".view-chats").classList.remove("chat-open");
  renderConvos();
}

async function markRead(id) {
  try {
    await api(`/api/conversations/${id}/read`, { method: "POST" });
    const c = state.convos.find((x) => x.id === id);
    if (c) { c.unread = 0; c.urgent_unread = 0; renderConvos(); }
  } catch { /* not critical */ }
}

/* ------------------------------------------------------------------ messages */
const minId = () => Math.min(...state.messages.keys());
const pfQuery = () => (state.pfilter ? `&priority=${state.pfilter}` : "");

async function fetchLatest() {
  const id = state.activeId;
  const rows = await api(`/api/conversations/${id}/messages?limit=${PAGE}${pfQuery()}`);
  if (id !== state.activeId) return false;
  if (!state.messages.size) state.hasOlder = rows.length === PAGE;
  rows.forEach((m) => state.messages.set(m.id, m));
  return true;
}

async function fetchOlder(render = true) {
  if (!state.messages.size) return;
  const rows = await api(`/api/conversations/${state.activeId}/messages?limit=${PAGE}&before=${minId()}${pfQuery()}`);
  state.hasOlder = rows.length === PAGE;
  rows.forEach((m) => state.messages.set(m.id, m));
  if (render) renderMessages(false, true);
}

function signatureOf() {
  return [...state.messages.values()].map((m) => `${m.id}:${m.edited_at}:${m.deleted_at}:${m.priority}:${m.reactions.map((r) => r.emoji + r.count + r.mine).join("")}`).join("|") + state.hasOlder;
}

function renderMessages(scrollBottom = false, keepTop = false) {
  const box = $("#messages");
  const sig = signatureOf();
  if (sig === state.signature && !scrollBottom) return;
  state.signature = sig;
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const prevHeight = box.scrollHeight;
  const editing = box.querySelector(".edit-box textarea");
  if (editing && !scrollBottom) return; // do not wipe an edit in progress
  const list = [...state.messages.values()].sort((a, b) => a.id - b.id);
  let html = state.hasOlder ? `<button class="btn small ghost load-older" id="load-older">Load older messages</button>` : "";
  if (!list.length) html += `<div class="empty-state"><p>${state.pfilter ? `No ${state.pfilter} messages here.` : "No messages yet. Say hello."}</p></div>`;
  let lastDay = "", prev = null;
  for (const m of list) {
    const d = parseTime(m.created_at);
    const day = d.toDateString();
    if (day !== lastDay) { html += `<div class="day-sep">${fmtDay(d)}</div>`; lastDay = day; prev = null; }
    const cont = prev && prev.sender_id === m.sender_id && d - parseTime(prev.created_at) < 5 * 60e3 && m.priority === "normal" && prev.priority === "normal";
    html += messageHtml(m, cont);
    prev = m;
  }
  box.innerHTML = html;
  renderUrgentStrip(list);
  if (scrollBottom || nearBottom) box.scrollTop = box.scrollHeight;
  else if (keepTop) box.scrollTop = box.scrollHeight - prevHeight;
}

function messageHtml(m, cont) {
  const mine = m.sender_id === state.me.id;
  const deleted = !!m.deleted_at;
  const tag = !deleted && m.priority !== "normal" ? `<span class="tag ${m.priority}">${m.priority}</span>` : "";
  const reactions = m.reactions.map((r) => `<button class="reaction ${r.mine ? "mine" : ""}" data-react="${esc(r.emoji)}" title="${esc(r.users.join(", "))}">${esc(r.emoji)} ${r.count}</button>`).join("");
  const actions = deleted ? "" : `<div class="msg-actions">
      <button data-act="react" title="React">☺</button>
      ${mine ? `<button data-act="edit" title="Edit or change priority">Edit</button><button data-act="delete" title="Delete">Delete</button>` : ""}
    </div>`;
  return `<div class="msg ${deleted ? "deleted" : m.priority} ${cont ? "cont" : ""}" data-id="${m.id}">
    ${avatar({ display_name: m.sender_name, avatar_color: m.sender_color }, "sm")}
    <div class="msg-main">
      ${cont ? "" : `<div class="msg-head"><strong>${esc(m.sender_name)}</strong><span class="msg-time" title="${parseTime(m.created_at).toLocaleString()}">${fmtClock(parseTime(m.created_at))}</span>${tag}</div>`}
      ${cont && tag ? `<div>${tag}</div>` : ""}
      <div class="msg-body">${deleted ? "This message was deleted" : esc(m.body)}${m.edited_at && !deleted ? ` <span class="edited" title="${parseTime(m.edited_at).toLocaleString()}">(edited)</span>` : ""}</div>
      ${reactions ? `<div class="reactions">${reactions}</div>` : ""}
    </div>${actions}</div>`;
}

function renderUrgentStrip(list) {
  const urgent = list.filter((m) => m.priority === "urgent" && !m.deleted_at).slice(-4).reverse();
  const strip = $("#urgent-strip");
  strip.hidden = !urgent.length || state.pfilter === "urgent";
  strip.innerHTML = `<strong>Urgent</strong>` + urgent.map((m) => `<button data-jump="${m.id}" title="${esc(m.body)}">${esc(m.sender_name.split(" ")[0])}: ${esc(m.body)}</button>`).join("");
}

function flashMessage(id) {
  const el = $(`.msg[data-id="${id}"]`);
  if (!el) return;
  el.scrollIntoView({ block: "center" });
  el.classList.add("flash");
  setTimeout(() => el.classList.remove("flash"), 2200);
}

async function sendMessage(e) {
  e.preventDefault();
  const input = $("#composer-input");
  const body = input.value;
  if (!body.trim() || !state.activeId) return;
  const priority = $("input[name=priority]:checked").value;
  try {
    const msg = await busy($("#send-btn"), () => api(`/api/conversations/${state.activeId}/messages`, { method: "POST", body: { body, priority } }));
    input.value = ""; autoSize();
    $("input[name=priority][value=normal]").checked = true; syncComposerClass();
    if (!state.pfilter || state.pfilter === msg.priority) state.messages.set(msg.id, msg);
    renderMessages(true);
    loadConvos(true);
  } catch (err) { toast(err.message, "error"); }
}

function autoSize() {
  const t = $("#composer-input");
  t.style.height = "auto";
  t.style.height = Math.min(t.scrollHeight, 160) + "px";
}
function syncComposerClass() {
  const p = $("input[name=priority]:checked").value;
  $("#composer").className = `composer ${p === "normal" ? "" : p}`;
}

async function onMessageClick(e) {
  if (e.target.id === "load-older") {
    return busy(e.target, () => fetchOlder()).catch((err) => toast(err.message, "error"));
  }
  const msgEl = e.target.closest(".msg");
  if (!msgEl) return;
  const id = Number(msgEl.dataset.id);
  const m = state.messages.get(id);
  const react = e.target.closest("[data-react]")?.dataset.react;
  const act = e.target.closest("[data-act]")?.dataset.act;
  try {
    if (react) return updateMessage(await api(`/api/messages/${id}/reactions`, { method: "POST", body: { emoji: react } }));
    if (act === "react") return showEmojiPop(msgEl, id);
    if (act === "delete") {
      if (!confirm("Delete this message for everyone?")) return;
      return updateMessage(await api(`/api/messages/${id}`, { method: "DELETE" }));
    }
    if (act === "edit") return showEditor(msgEl, m);
  } catch (err) { toast(err.message, "error"); }
}

function updateMessage(m) {
  if (state.pfilter && m.priority !== state.pfilter) state.messages.delete(m.id); else state.messages.set(m.id, m);
  renderMessages();
  loadConvos(true);
}

function showEmojiPop(msgEl, id) {
  $$(".emoji-pop").forEach((p) => p.remove());
  const pop = document.createElement("div");
  pop.className = "emoji-pop";
  pop.innerHTML = EMOJIS.map((e) => `<button data-emoji="${e}" title="React ${e}">${e}</button>`).join("");
  pop.addEventListener("click", async (ev) => {
    const emoji = ev.target.closest("[data-emoji]")?.dataset.emoji;
    if (!emoji) return;
    ev.stopPropagation();
    pop.remove();
    try { updateMessage(await api(`/api/messages/${id}/reactions`, { method: "POST", body: { emoji } })); }
    catch (err) { toast(err.message, "error"); }
  });
  msgEl.append(pop);
  setTimeout(() => document.addEventListener("click", () => pop.remove(), { once: true }), 0);
}

function showEditor(msgEl, m) {
  const body = $(".msg-body", msgEl);
  body.innerHTML = `<div class="edit-box">
    <textarea rows="2" maxlength="4000">${esc(m.body)}</textarea>
    <div class="row">
      <select aria-label="Priority">${["normal", "important", "urgent"].map((p) => `<option value="${p}" ${p === m.priority ? "selected" : ""}>${p[0].toUpperCase() + p.slice(1)}</option>`).join("")}</select>
      <button class="btn small primary" data-save>Save</button><button class="btn small ghost" data-cancel>Cancel</button>
    </div></div>`;
  const ta = $("textarea", body);
  ta.focus();
  $("[data-cancel]", body).onclick = (e) => { e.stopPropagation(); state.signature = ""; renderMessages(); };
  $("[data-save]", body).onclick = async (e) => {
    e.stopPropagation();
    const patch = {};
    if (ta.value !== m.body) patch.body = ta.value;
    const prio = $("select", body).value;
    if (prio !== m.priority) patch.priority = prio;
    if (!Object.keys(patch).length) { state.signature = ""; return renderMessages(); }
    try {
      const updated = await busy(e.target, () => api(`/api/messages/${m.id}`, { method: "PATCH", body: patch }));
      state.signature = "";
      $(".edit-box", msgEl)?.remove();
      updateMessage(updated);
      toast("Message updated", "ok");
    } catch (err) { toast(err.message, "error"); }
  };
}

/* ------------------------------------------------------------------ polling */
function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(async () => {
    if (document.hidden || !state.token) return;
    await loadConvos(true);
    if (state.activeId && state.view === "chats") {
      try {
        const before = state.messages.size;
        if (await fetchLatest()) {
          renderMessages();
          if (state.messages.size !== before) markRead(state.activeId);
        }
      } catch { /* shown on next user action */ }
    }
  }, POLL_MS);
}
function stopPolling() { clearInterval(state.pollTimer); state.pollTimer = null; }

/* ------------------------------------------------------------------ details drawer */
async function ensureUsers() {
  state.users = await api("/api/users");
  return state.users;
}

function renderDetails(c) {
  const d = $("#details");
  const canManage = c.type === "group" && ["owner", "admin"].includes(c.role);
  const members = c.members.map((m) => `<div class="member">${avatar(m, "sm", true)}
      <div class="who"><div>${esc(m.display_name)}${m.id === state.me.id ? " (you)" : ""}</div><div class="role">@${esc(m.username)} · ${esc(m.role)}</div></div>
      ${canManage && m.role !== "owner" && m.id !== state.me.id ? `<button class="btn small ghost" data-remove="${m.id}">Remove</button>` : ""}</div>`).join("");
  d.innerHTML = `
    <div class="card-head"><h2>${c.type === "group" ? "Group details" : "Contact"}</h2><button class="icon-btn" data-close-details title="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    ${c.type === "direct" ? `<p><strong>${esc(c.peer?.display_name)}</strong><br><span class="muted">@${esc(c.peer?.username)} · ${esc(c.peer?.status)}</span></p><p id="peer-bio" class="muted"></p>` : ""}
    ${c.type === "group" ? (canManage ? `<form class="form" id="group-edit">
        <label>Name<input name="title" value="${esc(c.title)}" required maxlength="100"></label>
        <label>Description<textarea name="description" rows="2" maxlength="280">${esc(c.description || "")}</textarea></label>
        <button class="btn small">Save changes</button></form>` : `<p><strong>${esc(c.title)}</strong></p><p class="muted">${esc(c.description || "No description")}</p>`) : ""}
    <p class="small muted">Created ${parseTime(c.created_at).toLocaleDateString()}</p>
    ${c.type === "group" ? `<h3>Members (${c.members.length})</h3>${members}
      ${canManage ? `<div class="stack"><select id="add-member-select" aria-label="Add member"><option value="">Add a member…</option></select><button class="btn small" id="add-member-btn">Add member</button></div>` : ""}` : ""}
    <h3>Manage</h3>
    <div class="stack">
      ${c.type === "group" ? `<button class="btn small" data-leave>Leave group</button>` : ""}
      ${c.type === "direct" || c.role === "owner" ? `<button class="btn small danger" data-delete-convo>Delete conversation</button>` : ""}
    </div>`;
  d.hidden = false;
  if (c.type === "direct" && c.peer) api(`/api/users/${c.peer.id}`).then((u) => { const el = $("#peer-bio"); if (el) el.textContent = u.bio || "No bio yet."; }).catch(() => {});
  if (canManage) ensureUsers().then((users) => {
    const sel = $("#add-member-select"); if (!sel) return;
    const inGroup = new Set(c.members.map((m) => m.id));
    sel.innerHTML += users.filter((u) => !inGroup.has(u.id)).map((u) => `<option value="${u.id}">${esc(u.display_name)} (@${esc(u.username)})</option>`).join("");
  }).catch(() => {});
}

async function onDetailsClick(e) {
  const c = state.convos.find((x) => x.id === state.activeId);
  if (!c) return;
  try {
    if (e.target.closest("[data-close-details]")) { $("#details").hidden = true; return; }
    const remove = e.target.closest("[data-remove]")?.dataset.remove;
    if (remove) {
      await api(`/api/conversations/${c.id}/members/${remove}`, { method: "DELETE" });
      toast("Member removed", "ok"); return refreshActive();
    }
    if (e.target.id === "add-member-btn") {
      const uid = Number($("#add-member-select").value);
      if (!uid) return toast("Choose a person to add", "error");
      await busy(e.target, () => api(`/api/conversations/${c.id}/members`, { method: "POST", body: { user_id: uid } }));
      toast("Member added", "ok"); return refreshActive();
    }
    if (e.target.closest("[data-leave]")) {
      if (!confirm("Leave this group?")) return;
      await api(`/api/conversations/${c.id}/members/${state.me.id}`, { method: "DELETE" });
      toast("You left the group"); closeChat(); return loadConvos();
    }
    if (e.target.closest("[data-delete-convo]")) {
      if (!confirm("Delete this conversation and all its messages for every member?")) return;
      await api(`/api/conversations/${c.id}`, { method: "DELETE" });
      toast("Conversation deleted"); closeChat(); return loadConvos();
    }
  } catch (err) { toast(err.message, "error"); }
}

async function refreshActive() {
  await loadConvos(true);
  const c = state.convos.find((x) => x.id === state.activeId);
  if (c) renderDetails(c);
}

/* ------------------------------------------------------------------ modals */
function openModal(title, html) {
  $("#modal-title").textContent = title;
  $("#modal-body").innerHTML = html;
  $("#modal").hidden = false;
  $("#modal-body input, #modal-body textarea")?.focus();
}
const closeModal = () => { $("#modal").hidden = true; };

async function newDirect() {
  openModal("New direct chat", `<div class="form"><input id="user-q" type="search" placeholder="Search people by name or username" aria-label="Search people"><div class="pick-list" id="user-pick"><div class="loading-row"><span class="spinner"></span></div></div></div>`);
  const draw = async () => {
    try {
      const users = await api(`/api/users?q=${encodeURIComponent($("#user-q").value)}`);
      $("#user-pick").innerHTML = users.length ? users.map((u) => `<div class="pick" data-uid="${u.id}">${avatar(u, "sm", true)}<div><div>${esc(u.display_name)}</div><div class="small muted">@${esc(u.username)}</div></div></div>`).join("") : `<div class="loading-row">No people found.</div>`;
    } catch (err) { $("#user-pick").innerHTML = `<div class="loading-row">${esc(err.message)}</div>`; }
  };
  let t; $("#user-q").addEventListener("input", () => { clearTimeout(t); t = setTimeout(draw, 250); });
  $("#user-pick").addEventListener("click", async (e) => {
    const uid = e.target.closest("[data-uid]")?.dataset.uid;
    if (!uid) return;
    try {
      const c = await api("/api/conversations/direct", { method: "POST", body: { user_id: Number(uid) } });
      closeModal(); setView("chats"); await loadConvos(true); openConversation(c.id);
    } catch (err) { toast(err.message, "error"); }
  });
  draw();
}

async function newGroup() {
  openModal("New group", `<form class="form" id="group-form">
      <label>Group name<input name="title" required maxlength="100"></label>
      <label>Description<textarea name="description" rows="2" maxlength="280"></textarea></label>
      <label>Members (choose at least 2)</label>
      <div class="pick-list" id="member-pick"><div class="loading-row"><span class="spinner"></span></div></div>
      <p class="hint">Saved in one MySQL transaction: the group and every member are committed together, or nothing is saved.</p>
      <p class="form-error" id="group-error"></p>
      <button class="btn primary">Create group</button></form>`);
  try {
    const users = await ensureUsers();
    $("#member-pick").innerHTML = users.map((u) => `<label class="pick"><input type="checkbox" value="${u.id}">${avatar(u, "sm")}<span>${esc(u.display_name)} <span class="muted small">@${esc(u.username)}</span></span></label>`).join("") || `<div class="loading-row">No other users yet.</div>`;
  } catch (err) { $("#member-pick").innerHTML = `<div class="loading-row">${esc(err.message)}</div>`; }
  $("#group-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const member_ids = $$("#member-pick input:checked").map((i) => Number(i.value));
    if (member_ids.length < 2) { $("#group-error").textContent = "Choose at least 2 members."; return; }
    try {
      const c = await busy(e.submitter || $("button", e.target), () => api("/api/conversations/group", { method: "POST", body: { title: f.get("title"), description: f.get("description") || null, member_ids } }));
      closeModal(); toast("Group created: transaction committed", "ok");
      setView("chats"); await loadConvos(true); openConversation(c.id);
    } catch (err) { $("#group-error").textContent = `Rolled back: ${err.message}`; }
  });
}

/* ------------------------------------------------------------------ search */
async function runSearch(e) {
  e.preventDefault();
  const f = new FormData(e.target);
  const q = f.get("q").trim();
  if (!q) return;
  const out = $("#search-results");
  out.innerHTML = `<div class="loading-row"><span class="spinner"></span> Searching…</div>`;
  try {
    const params = new URLSearchParams({ q }); if (f.get("priority")) params.set("priority", f.get("priority"));
    const rows = await api(`/api/messages/search?${params}`);
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    out.innerHTML = rows.length ? rows.map((m) => `<div class="result" data-conv="${m.conversation_id}" data-msg="${m.id}" tabindex="0">
        <div class="meta"><strong>${esc(m.conversation_title)}</strong><span>${esc(m.sender_name)}</span><span>${parseTime(m.created_at).toLocaleString()}</span>${m.priority !== "normal" ? `<span class="tag ${m.priority}">${m.priority}</span>` : ""}</div>
        <div>${esc(m.body).replace(rx, (x) => `<mark>${x}</mark>`)}</div></div>`).join("")
      : `<div class="loading-row">No messages match “${esc(q)}”.</div>`;
  } catch (err) { out.innerHTML = `<div class="loading-row">${esc(err.message)}</div>`; }
}

/* ------------------------------------------------------------------ profile */
function fillProfile() {
  const me = state.me; const f = $("#profile-form");
  f.display_name.value = me.display_name; f.bio.value = me.bio || ""; f.status.value = me.status; f.avatar_color.value = me.avatar_color;
  $("#profile-avatar").style.background = me.avatar_color; $("#profile-avatar").textContent = initials(me.display_name);
  $("#profile-name").textContent = me.display_name;
  $("#profile-handle").textContent = `@${me.username} · ${me.email}`;
  $("#profile-joined").textContent = `Member since ${parseTime(me.created_at).toLocaleDateString()}`;
}
async function saveProfile(e) {
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target));
  try {
    state.me = await busy(e.submitter || $("button", e.target), () => api("/api/users/me", { method: "PATCH", body }));
    renderMe(); fillProfile(); toast("Profile saved", "ok");
  } catch (err) { toast(err.message, "error"); }
}

/* ------------------------------------------------------------------ transaction lab */
const TX_LABELS = { conversations: "conversations rows", group_conversations: "group conversations", conversation_members: "conversation_members rows", max_conversation_id: "MAX(conversations.id)" };

async function loadTx() {
  try {
    const [st, log] = await Promise.all([api("/api/tx/state"), api("/api/tx/log")]);
    if (!$("#tx-compare tbody").dataset.filled) renderCompare(st.snapshot, null);
    renderTxLog(log);
  } catch (err) { toast(err.message, "error"); }
}

function renderCompare(before, after) {
  const body = $("#tx-compare tbody");
  body.innerHTML = Object.keys(TX_LABELS).map((k) => {
    const changed = after && after[k] !== before[k];
    return `<tr><td>${TX_LABELS[k]}</td><td>${before[k]}</td><td class="${changed ? "changed" : ""}">${after ? after[k] : "—"}</td></tr>`;
  }).join("");
}

function renderSteps(steps) {
  $("#tx-steps").innerHTML = steps.map((s) => `<li class="${s.status}"><span class="ms">${s.ms.toFixed(1)} ms</span><span class="act">${esc(s.action)}</span><span class="det">${esc(s.detail)}</span></li>`).join("");
}

function renderTxLog(log) {
  $("#tx-log tbody").innerHTML = log.length ? log.map((e) => `<tr><td>${new Date(e.at).toLocaleTimeString()}</td><td>${esc(e.scenario)}</td>
      <td><span class="pill ${e.outcome === "COMMIT" ? "commit" : "rollback"}">${e.outcome}</span></td>
      <td>${esc(e.error || `conversation #${e.conversation_id} “${e.title}”`)}</td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">No transactions since the API started.</td></tr>`;
}

async function runTx(kind, button) {
  const status = $("#tx-status");
  status.className = "tx-status running";
  status.innerHTML = `<span class="spinner"></span> Running ${kind === "commit" ? "COMMIT" : "ROLLBACK"} scenario on MySQL…`;
  try {
    const r = await busy(button, () => api(`/api/tx/${kind}-demo`, { method: "POST", body: {} }));
    renderCompare(r.before, r.after);
    $("#tx-compare tbody").dataset.filled = "1";
    renderSteps(r.steps);
    const probe = r.probe;
    $("#tx-probe").innerHTML = `<div><code>${esc(probe.query)}</code></div><div>${probe.found ? `Row found: <strong>${esc(probe.row.title)}</strong>. The data is permanent.` : `<strong>0 rows.</strong> Conversation #${r.conversation_id} existed only inside the transaction and was discarded.`}</div>`;
    if (r.committed) {
      status.className = "tx-status commit";
      status.textContent = `COMMITTED · group #${r.conversation_id} with ${r.after.conversation_members - r.before.conversation_members} members saved.`;
      loadConvos(true);
    } else {
      status.className = "tx-status rollback";
      status.textContent = `ROLLED BACK · ${r.error}. Database unchanged: before and after values are identical.`;
    }
    renderTxLog(await api("/api/tx/log"));
  } catch (err) {
    status.className = "tx-status rollback";
    status.textContent = `Request failed: ${err.message}`;
  }
}

/* ------------------------------------------------------------------ wiring */
function bind() {
  bindAuth();
  $$(".rail-btn").forEach((b) => b.addEventListener("click", () => setView(b.dataset.view)));
  $("#rail-me").addEventListener("click", () => setView("profile"));
  $("#convo-filter").addEventListener("input", renderConvos);
  $("#convo-list").addEventListener("click", (e) => { const li = e.target.closest(".convo"); if (li) openConversation(Number(li.dataset.id)); });
  $("#convo-list").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.closest(".convo")?.click(); });
  $("#new-direct").addEventListener("click", newDirect);
  $("#new-group").addEventListener("click", newGroup);
  $("#chat-back").addEventListener("click", closeChat);
  $("#chat-info").addEventListener("click", () => {
    const c = state.convos.find((x) => x.id === state.activeId);
    if ($("#details").hidden && c) renderDetails(c); else $("#details").hidden = true;
  });
  $("#details").addEventListener("click", onDetailsClick);
  $("#details").addEventListener("submit", async (e) => {
    if (e.target.id !== "group-edit") return;
    e.preventDefault();
    const f = new FormData(e.target);
    try {
      await busy(e.submitter || $("button", e.target), () => api(`/api/conversations/${state.activeId}`, { method: "PATCH", body: { title: f.get("title"), description: f.get("description") } }));
      toast("Group updated", "ok"); refreshActive();
    } catch (err) { toast(err.message, "error"); }
  });
  $("#priority-filter").addEventListener("click", async (e) => {
    const b = e.target.closest("button"); if (!b) return;
    $$("#priority-filter button").forEach((x) => x.classList.toggle("active", x === b));
    state.pfilter = b.dataset.pf; state.messages = new Map(); state.signature = "";
    try { await fetchLatest(); renderMessages(true); } catch (err) { toast(err.message, "error"); }
  });
  $("#urgent-strip").addEventListener("click", (e) => { const id = e.target.closest("[data-jump]")?.dataset.jump; if (id) flashMessage(Number(id)); });
  $("#messages").addEventListener("click", onMessageClick);
  $("#composer").addEventListener("submit", sendMessage);
  $("#composer-input").addEventListener("input", autoSize);
  $("#composer-input").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#composer").requestSubmit(); } });
  $$("input[name=priority]").forEach((r) => r.addEventListener("change", syncComposerClass));
  $("#search-form").addEventListener("submit", runSearch);
  $("#search-results").addEventListener("click", (e) => {
    const r = e.target.closest(".result"); if (!r) return;
    setView("chats"); openConversation(Number(r.dataset.conv), Number(r.dataset.msg));
  });
  $("#profile-form").addEventListener("submit", saveProfile);
  $("#logout").addEventListener("click", () => signOut());
  $("#tx-commit").addEventListener("click", (e) => runTx("commit", e.currentTarget));
  $("#tx-rollback").addEventListener("click", (e) => runTx("rollback", e.currentTarget));
  $("#tx-refresh").addEventListener("click", loadTx);
  $("#modal").addEventListener("click", (e) => { if (e.target.id === "modal" || e.target.closest("[data-close]")) closeModal(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeModal(); });
}

async function start() {
  bind();
  if (!state.token) return showAuth();
  try {
    state.me = await api("/api/users/me");
    await showApp();
  } catch (err) {
    showAuth();
    $("#auth-error").textContent = err.status === 0 ? err.message : "";
  }
}

start();
