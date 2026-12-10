/* Slotwise · Booking frontend. Talks only to the MongoDB API (APP_CONFIG.API_BASE). */
"use strict";

const API = window.APP_CONFIG.API_BASE;
const state = {
  token: localStorage.getItem("slotwise.token"),
  me: null,
  services: [],
  category: "",
  serviceId: null,
  month: null,        // "YYYY-MM"
  day: null,          // "YYYY-MM-DD"
  slots: [],
  slot: null,
  reservations: [],
};

/* ------------------------------------------------------------------ helpers */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const peso = (n) => "₱" + Number(n).toLocaleString("en-PH", { minimumFractionDigits: 0 });
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const niceDate = (s) => new Date(s + "T00:00:00").toLocaleDateString([], { weekday: "short", month: "short", day: "numeric", year: "numeric" });

class ApiError extends Error { constructor(m, status, data) { super(m); this.status = status; this.data = data; } }

async function api(path, { method = "GET", body } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  let res;
  try { res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { throw new ApiError(`Cannot reach the Booking API at ${API}. Is it running?`, 0); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.token && !path.startsWith("/api/auth")) { setSession(null, null); toast("Your session ended. Sign in again.", "error"); }
    throw new ApiError(typeof data.detail === "string" ? data.detail : "Request failed", res.status, data);
  }
  return data;
}

function toast(msg, type = "") {
  const el = document.createElement("div");
  el.className = `toast ${type}`; el.textContent = msg;
  $("#toasts").append(el);
  setTimeout(() => el.remove(), type === "error" ? 6000 : 3500);
}

async function busy(btn, fn) {
  const html = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="spinner"></span> ${html}`;
  try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = html; }
}
const loading = (text = "Loading…") => `<div class="empty"><span class="spinner"></span> ${esc(text)}</div>`;

/* ------------------------------------------------------------------ session */
function setSession(token, customer) {
  state.token = token; state.me = customer;
  if (token) localStorage.setItem("slotwise.token", token); else localStorage.removeItem("slotwise.token");
  renderAccount();
  route();
}

function renderAccount() {
  $("#account").innerHTML = state.me
    ? `<span>${esc(state.me.name)}</span><button class="btn small" id="sign-out">Sign out</button>`
    : `<button class="btn small" data-auth="login">Sign in</button><button class="btn small primary" data-auth="register">Register</button>`;
}

function authModal(mode = "login", note = "") {
  const reg = mode === "register";
  openModal(reg ? "Create your account" : "Sign in", `
    ${note ? `<p class="warn">${esc(note)}</p>` : ""}
    <form class="form" id="auth-form">
      ${reg ? `<label>Full name<input name="name" required maxlength="80"></label>` : ""}
      <label>Email<input name="email" type="email" required maxlength="120" autocomplete="email"></label>
      ${reg ? `<label>Phone (optional)<input name="phone" maxlength="30"></label>` : ""}
      <label>Password<input name="password" type="password" required ${reg ? 'minlength="8"' : ""} autocomplete="${reg ? "new-password" : "current-password"}"></label>
      <p class="form-error" id="auth-error"></p>
      <button class="btn primary">${reg ? "Register" : "Sign in"}</button>
      <p class="small muted">${reg ? `Already registered? <a href="#" data-switch="login">Sign in</a>` : `New here? <a href="#" data-switch="register">Create an account</a>. Demo: maria@example.com / password123`}</p>
    </form>`);
  $("#auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    if (!body.phone) delete body.phone;
    try {
      const data = await busy(e.submitter || $("button", e.target), () => api(`/api/auth/${reg ? "register" : "login"}`, { method: "POST", body }));
      closeModal();
      setSession(data.token, data.customer);
      toast(reg ? "Account created. Welcome!" : `Welcome back, ${data.customer.name.split(" ")[0]}`, "ok");
    } catch (err) { $("#auth-error").textContent = err.message; }
  });
  $("[data-switch]", $("#modal")).addEventListener("click", (e) => { e.preventDefault(); authModal(e.target.dataset.switch, note); });
}

function requireLogin(note) {
  if (state.me) return true;
  authModal("login", note);
  return false;
}

/* ------------------------------------------------------------------ routing */
function route() {
  const view = (location.hash.slice(1) || "services").split("?")[0];
  const known = ["services", "book", "reservations", "availability", "tx"];
  const v = known.includes(view) ? view : "services";
  $$(".view").forEach((s) => s.classList.toggle("active", s.dataset.view === v));
  $$("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === v));
  if (v === "services") loadServices();
  if (v === "book") enterBook();
  if (v === "reservations") gated("#res-body", "see your reservations", loadReservations, 7);
  if (v === "availability") gated("#audit", "run the availability audit", runAudit);
  if (v === "tx") gated("#tx-steps", "run transaction demonstrations", loadTx);
}

function gated(target, what, fn, cols) {
  if (state.me) return fn();
  const msg = `<div class="empty">Sign in to ${what}. <button class="btn small primary" data-auth="login">Sign in</button></div>`;
  $(target).innerHTML = cols ? `<tr><td colspan="${cols}">${msg}</td></tr>` : msg;
}

/* ------------------------------------------------------------------ services */
async function loadServices() {
  if (!state.services.length) $("#svc-cards").innerHTML = loading("Loading services…");
  try {
    state.services = await api("/api/services");
    renderCategories(); renderServices(); fillServiceSelects();
  } catch (err) { $("#svc-cards").innerHTML = `<div class="empty">${esc(err.message)} <button class="btn small" onclick="loadServices()">Retry</button></div>`; }
}

function renderCategories() {
  const cats = [...new Set(state.services.map((s) => s.category))];
  $("#svc-cats").innerHTML = ["", ...cats].map((c) => `<button class="chip ${c === state.category ? "active" : ""}" data-cat="${esc(c)}">${c || "All"}</button>`).join("");
}

function renderServices() {
  const q = $("#svc-q").value.trim().toLowerCase();
  const list = state.services.filter((s) => (!state.category || s.category === state.category) && (!q || (s.name + s.description).toLowerCase().includes(q)));
  $("#svc-cards").innerHTML = list.length ? list.map((s) => `
    <article class="card" data-cat="${esc(s.category)}">
      <div class="cat">${esc(s.category)}</div>
      <h2>${esc(s.name)}</h2>
      <p>${esc(s.description)}</p>
      <div class="facts"><div><strong>${s.duration_minutes} min</strong>duration</div><div><strong>${peso(s.price)}</strong>per seat</div><div><strong>${s.capacity_per_slot}</strong>seat${s.capacity_per_slot > 1 ? "s" : ""}/slot</div></div>
      <div class="next">${s.next_available ? `Next free: <strong>${esc(niceDate(s.next_available.slice(0, 10)))} · ${esc(s.next_available.slice(11))}</strong> · ${s.open_slots} open slots` : "No free slots in the next weeks"}</div>
      <button class="btn primary" data-book="${s.id}" ${s.open_slots ? "" : "disabled"}>Choose a time</button>
    </article>`).join("") : `<div class="empty">No services match.</div>`;
}

function fillServiceSelects() {
  const opts = state.services.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join("");
  $("#book-service").innerHTML = opts;
  const resSel = $("#res-service"); const keep = resSel.value;
  resSel.innerHTML = `<option value="">All services</option>${opts}`; resSel.value = keep;
  if (state.serviceId) $("#book-service").value = state.serviceId;
}

/* ------------------------------------------------------------------ booking flow */
async function enterBook() {
  if (!state.services.length) await loadServices();
  if (!state.services.length) return;
  if (!state.serviceId) state.serviceId = state.services[0].id;
  $("#book-service").value = state.serviceId;
  if (!state.month) state.month = ymd(new Date()).slice(0, 7);
  renderBookHead();
  await loadCalendar();
}

function service() { return state.services.find((s) => s.id === state.serviceId); }

function renderBookHead() {
  const s = service();
  $("#book-title").textContent = s.name;
  $("#book-meta").textContent = `${s.duration_minutes} minutes · ${peso(s.price)} per seat · up to ${s.capacity_per_slot} seat${s.capacity_per_slot > 1 ? "s" : ""} per slot`;
}

async function loadCalendar(reloadSlots = true) {
  const [y, m] = state.month.split("-").map(Number);
  $("#cal-title").textContent = new Date(y, m - 1, 1).toLocaleDateString([], { month: "long", year: "numeric" });
  $("#calendar").innerHTML = loading();
  let days = [];
  try { days = await api(`/api/services/${state.serviceId}/calendar?month=${state.month}`); }
  catch (err) { $("#calendar").innerHTML = `<div class="empty">${esc(err.message)}</div>`; return; }
  const info = Object.fromEntries(days.map((d) => [d.date, d]));
  const first = new Date(y, m - 1, 1);
  const lead = (first.getDay() + 6) % 7; // Monday first
  const total = new Date(y, m, 0).getDate();
  const today = ymd(new Date());
  let html = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => `<div class="dow">${d}</div>`).join("");
  html += `<div class="day blank"></div>`.repeat(lead);
  for (let d = 1; d <= total; d++) {
    const key = `${state.month}-${pad(d)}`;
    const i = info[key];
    let cls = "", label = "";
    if (i && i.free_slots > 0) {
      cls = i.free_slots / i.slots <= 0.3 ? "few" : "free";
      label = `<small>${i.free_slots} free</small>`;
    }
    html += `<div class="day ${cls} ${key === today ? "today" : ""} ${key === state.day ? "selected" : ""}" ${cls ? `data-day="${key}" tabindex="0" role="button"` : ""} title="${i ? `${i.free_slots} of ${i.slots} slots free` : "No slots"}">${d}${label}</div>`;
  }
  $("#calendar").innerHTML = html;
  if (reloadSlots && state.day && state.day.startsWith(state.month)) loadSlots(state.day);
}

async function loadSlots(day) {
  state.day = day; state.slot = null;
  $$(".day").forEach((el) => el.classList.toggle("selected", el.dataset.day === day));
  $("#slots-title").textContent = niceDate(day);
  $("#slots").innerHTML = loading("Checking availability…");
  renderSummary();
  try {
    state.slots = await api(`/api/services/${state.serviceId}/availability?date=${day}`);
    renderSlots();
  } catch (err) { $("#slots").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

function renderSlots() {
  if (!state.slots.length) { $("#slots").innerHTML = `<p class="muted">No slots on this day.</p>`; return; }
  $("#slots").innerHTML = state.slots.map((s) => {
    const blocked = s.state !== "available";
    let note = s.state === "available" ? `${s.remaining} of ${s.capacity} free` : s.state === "full" ? "Fully booked" : s.state === "past" ? "Started" : "Closed";
    let cls = "";
    if (s.booked_by_me) { cls = "mine conflict"; note = "You booked this"; }
    else if (s.conflicts.length && !blocked) { cls = "conflict"; note = `Clashes with ${s.conflicts[0].code}`; }
    return `<button class="slot ${cls} ${state.slot?.id === s.id ? "selected" : ""}" data-slot="${s.id}" ${blocked ? "disabled" : ""}><strong>${s.start}–${s.end}</strong><span>${esc(note)}</span></button>`;
  }).join("");
}

function renderSummary(confirmation) {
  const box = $("#summary");
  if (confirmation) {
    box.innerHTML = `<h2>Booking confirmed</h2>
      <div class="confirm-card">
        <div class="small muted">Confirmation code</div><div class="code">${esc(confirmation.code)}</div>
        <dl style="display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:10px 0 0">
          <dt>Service</dt><dd>${esc(confirmation.service)}</dd><dt>Date</dt><dd>${esc(niceDate(confirmation.date))}</dd>
          <dt>Time</dt><dd>${esc(confirmation.time)}</dd><dt>Seats</dt><dd>${confirmation.seats}</dd><dt>Name</dt><dd>${esc(confirmation.customer)}</dd>
        </dl></div>
      <p class="small muted">Saved in one MongoDB transaction: reservation, slot count and booking log.</p>
      <div class="btn-row"><a class="btn" href="#reservations">View my reservations</a><button class="btn ghost" data-another>Book another</button></div>`;
    return;
  }
  const s = state.slot;
  if (!s) { box.innerHTML = `<h2>Your booking</h2><p class="muted">Select a time slot to continue.</p>`; return; }
  const svc = service();
  const clash = s.conflicts.length ? `<div class="warn"><strong>Time conflict.</strong> You already hold ${s.conflicts.map((c) => `${esc(c.code)} (${esc(c.service_name)} ${c.start}–${c.end})`).join(", ")}. The system will refuse this booking.</div>` : "";
  box.innerHTML = `<h2>Your booking</h2>${clash}
    <dl><dt>Service</dt><dd>${esc(svc.name)}</dd><dt>Date</dt><dd>${esc(niceDate(s.date))}</dd><dt>Time</dt><dd>${s.start}–${s.end}</dd><dt>Free</dt><dd>${s.remaining} of ${s.capacity}</dd></dl>
    <form class="form" id="book-form">
      <label>Seats<input name="seats" type="number" min="1" max="${Math.min(10, s.remaining)}" value="1" required></label>
      <label>Notes (optional)<textarea name="notes" rows="2" maxlength="500"></textarea></label>
      <p class="small muted" id="book-total">Total ${peso(svc.price)}</p>
      <p class="form-error" id="book-error"></p>
      <button class="btn primary">${state.me ? "Confirm booking" : "Sign in to book"}</button>
    </form>`;
}

async function submitBooking(e) {
  e.preventDefault();
  if (!requireLogin("Sign in or register to confirm your booking.")) return;
  const f = new FormData(e.target);
  $("#book-error").textContent = "";
  try {
    const r = await busy(e.submitter || $("button", e.target), () => api("/api/reservations", { method: "POST", body: { slot_id: state.slot.id, seats: Number(f.get("seats")), notes: f.get("notes") || null } }));
    renderSummary(r.confirmation);
    toast(`Booked: ${r.code}`, "ok");
    state.slot = null;
    await loadCalendar(false);
    state.slots = await api(`/api/services/${state.serviceId}/availability?date=${state.day}`); renderSlots();
    loadServices();
  } catch (err) {
    const conflicts = err.data?.conflicts || [];
    $("#book-error").innerHTML = esc(err.message) + (conflicts.length ? `: ${conflicts.map((c) => esc(c.code)).join(", ")}` : "") + ". Transaction aborted, nothing was saved.";
  }
}

/* ------------------------------------------------------------------ reservations */
async function loadReservations() {
  const params = new URLSearchParams();
  for (const [k, v] of new FormData($("#res-filters"))) if (v) params.set(k, v);
  $("#res-body").innerHTML = `<tr><td colspan="7">${loading()}</td></tr>`;
  try {
    const [rows, me] = await Promise.all([api(`/api/reservations?${params}`), api("/api/customers/me")]);
    state.reservations = rows;
    const st = me.stats;
    $("#my-stats").innerHTML = `<span class="stat"><strong>${st.upcoming}</strong>upcoming</span><span class="stat"><strong>${st.confirmed}</strong>confirmed</span><span class="stat"><strong>${st.completed}</strong>completed</span><span class="stat"><strong>${st.cancelled}</strong>cancelled</span>`;
    const now = new Date();
    $("#res-body").innerHTML = rows.length ? rows.map((r) => `<tr data-res="${r.id}" tabindex="0">
        <td class="mono">${esc(r.code)}</td><td>${esc(r.service_name)}</td><td>${esc(niceDate(r.date))}</td><td>${r.start}–${r.end}</td><td>${r.seats}</td>
        <td><span class="status ${r.status}">${r.status}</span></td>
        <td>${r.status === "confirmed" && new Date(r.start_at) > now ? `<button class="btn small" data-cancel="${r.id}">Cancel</button>` : ""}</td></tr>`).join("")
      : `<tr><td colspan="7" class="empty">No reservations match these filters. <a href="#book">Make a booking</a></td></tr>`;
  } catch (err) { $("#res-body").innerHTML = `<tr><td colspan="7" class="empty">${esc(err.message)}</td></tr>`; }
}

async function openReservation(id) {
  $("#drawer").hidden = false;
  $("#drawer-body").innerHTML = loading();
  try {
    const r = await api(`/api/reservations/${id}`);
    const upcoming = r.status === "confirmed" && new Date(r.start_at) > new Date();
    const labels = { created: "Booked", updated: "Changed", cancelled: "Cancelled", completed: "Completed", conflict_blocked: "Blocked" };
    $("#drawer-body").innerHTML = `
      <div class="panel-head"><div><p class="eyebrow">Reservation</p><h2 id="drawer-title" class="mono">${esc(r.code)}</h2></div><button class="icon-btn" data-close-drawer aria-label="Close">×</button></div>
      <p><span class="status ${r.status}">${r.status}</span></p>
      <div class="panel"><dl class="summary" style="display:grid;grid-template-columns:auto 1fr;gap:6px 12px;margin:0">
        <dt>Service</dt><dd>${esc(r.service_name)}</dd><dt>Date</dt><dd>${esc(niceDate(r.date))}</dd><dt>Time</dt><dd>${r.start}–${r.end}</dd>
        <dt>Seats</dt><dd>${r.seats}</dd><dt>Total</dt><dd>${r.service ? peso(r.service.price * r.seats) : "—"}</dd><dt>Notes</dt><dd>${esc(r.notes || "—")}</dd></dl></div>
      ${upcoming ? `<h3>Change this booking</h3>
        <form class="form" id="resched-form" data-id="${r.id}" data-service="${r.service_id}">
          <label>New date<input type="date" name="date" value="${r.date}" min="${ymd(new Date())}" required></label>
          <label>Time slot<select name="slot_id" id="resched-slot"><option value="${r.slot_id}">${r.start}–${r.end} (current)</option></select></label>
          <label>Seats<input type="number" name="seats" min="1" max="10" value="${r.seats}"></label>
          <label>Notes<textarea name="notes" rows="2" maxlength="500">${esc(r.notes || "")}</textarea></label>
          <p class="form-error" id="resched-error"></p>
          <div class="btn-row"><button class="btn primary">Save changes</button><button class="btn danger" type="button" data-cancel="${r.id}">Cancel reservation</button></div>
        </form>` : ""}
      <h3>Status history</h3>
      <ol class="timeline">${r.history.map((h) => `<li class="${h.action}"><strong>${labels[h.action] || h.action}</strong>${h.details?.to ? ` → ${esc(niceDate(h.details.to.date))} ${esc(h.details.to.start)}, ${h.details.to.seats} seat(s)` : ""}${h.details?.reason ? ` · ${esc(h.details.reason)}` : ""}<time>${new Date(h.at).toLocaleString()}</time></li>`).join("")}</ol>`;
    if (upcoming) loadReschedSlots(r);
  } catch (err) { $("#drawer-body").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

async function loadReschedSlots(r) {
  const form = $("#resched-form"); if (!form) return;
  const date = form.date.value;
  const sel = $("#resched-slot");
  sel.innerHTML = `<option>Loading…</option>`;
  try {
    const slots = await api(`/api/services/${r.service_id || form.dataset.service}/availability?date=${date}`);
    const opts = slots.filter((s) => s.id === r.slot_id || (s.state === "available" && !s.conflicts.some((c) => c.code !== r.code)))
      .map((s) => `<option value="${s.id}" ${s.id === r.slot_id ? "selected" : ""}>${s.start}–${s.end} ${s.id === r.slot_id ? "(current)" : `· ${s.remaining} free`}</option>`);
    sel.innerHTML = opts.join("") || `<option value="">No free slots that day</option>`;
  } catch (err) { sel.innerHTML = `<option value="">${esc(err.message)}</option>`; }
}

async function cancelReservation(id) {
  const reason = prompt("Cancel this reservation? Optional reason:", "");
  if (reason === null) return;
  try {
    const r = await api(`/api/reservations/${id}/cancel`, { method: "POST", body: { reason } });
    toast(`${r.code} cancelled. Seat released.`, "ok");
    $("#drawer").hidden = true;
    loadReservations(); loadServices();
  } catch (err) { toast(err.message, "error"); }
}

/* ------------------------------------------------------------------ audit */
async function runAudit() {
  $("#audit").innerHTML = loading("Auditing every slot and reservation…");
  try {
    const a = await api("/api/availability/conflicts");
    const rows = [...a.mismatched_slots.map((m) => `<tr><td>Count mismatch</td><td>${m.date} ${m.start}</td><td>stored ${m.stored_booked}, actual ${m.actual_seats}</td></tr>`),
      ...a.overbooked_slots.map((m) => `<tr><td>Overbooked</td><td>${m.date} ${m.start}</td><td>${m.actual_seats} seats, capacity ${m.capacity}</td></tr>`),
      ...a.customer_overlaps.map((o) => `<tr><td>Customer overlap</td><td>${o.date} ${o.start}</td><td>${esc(o.code)} clashes with ${o.clashes.map((c) => esc(c.code)).join(", ")}</td></tr>`)];
    $("#audit").innerHTML = `
      <div class="audit-banner ${a.healthy ? "ok" : "bad"}">${a.healthy ? "No double bookings. Every slot count matches its reservations." : "Conflicts found. See the table below."}</div>
      <div class="audit-tiles">
        <div class="tile"><strong>${a.overbooked_slots.length}</strong><span>overbooked slots</span></div>
        <div class="tile"><strong>${a.mismatched_slots.length}</strong><span>slot count mismatches</span></div>
        <div class="tile"><strong>${a.customer_overlaps.length}</strong><span>overlapping customer bookings</span></div>
        <div class="tile"><strong>${a.blocked_attempts}</strong><span>double bookings blocked</span></div>
      </div>
      ${rows.length ? `<div class="table-wrap"><table><thead><tr><th>Problem</th><th>Slot</th><th>Detail</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>` : ""}
      <div class="panel"><h2>Recently blocked attempts</h2>
        ${a.recent_blocked.length ? `<table><thead><tr><th>When</th><th>Reason</th><th>Clashed with</th></tr></thead><tbody>${a.recent_blocked.map((b) => `<tr><td>${new Date(b.at).toLocaleString()}</td><td>${esc(b.details.reason)}</td><td class="mono">${esc((b.details.conflicting_codes || []).join(", "))}</td></tr>`).join("")}</tbody></table>`
        : `<p class="muted">None yet. Try booking a slot that overlaps one of your reservations.</p>`}</div>`;
  } catch (err) { $("#audit").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

/* ------------------------------------------------------------------ transaction lab */
const TX_LABELS = { reservations: "reservations documents", confirmed_reservations: "confirmed reservations", booking_logs: "booking_logs documents", slot_booked: "slot.booked", slot_capacity: "slot.capacity" };

async function loadTx() {
  try {
    const [st, log] = await Promise.all([api("/api/tx/state"), api("/api/tx/log")]);
    $("#tx-slot").innerHTML = `Demo slot: <strong>${esc(st.slot.service_name)}</strong>, ${esc(niceDate(st.slot.date))} ${st.slot.start}–${st.slot.end} (${st.slot.booked}/${st.slot.capacity} booked)`;
    if (!$("#tx-compare tbody").dataset.filled) renderCompare(st.snapshot, null);
    renderTxLog(log);
  } catch (err) { $("#tx-slot").textContent = err.message; }
}

function renderCompare(before, after) {
  $("#tx-compare tbody").innerHTML = Object.keys(TX_LABELS).map((k) => {
    const changed = after && after[k] !== before[k];
    return `<tr><td>${TX_LABELS[k]}</td><td>${before[k] ?? "—"}</td><td class="${changed ? "changed" : ""}">${after ? after[k] ?? "—" : "—"}</td></tr>`;
  }).join("");
}

function renderTxLog(log) {
  $("#tx-log").innerHTML = log.length ? log.map((e) => `<tr><td>${new Date(e.at).toLocaleTimeString()}</td><td>${esc(e.scenario)}</td>
    <td><span class="pill ${e.outcome === "COMMIT" ? "commit" : "abort"}">${e.outcome}</span></td><td>${esc(e.error || e.reservation_code || "")}</td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">No transactions since the API started.</td></tr>`;
}

async function runTx(kind, btn) {
  const status = $("#tx-status");
  status.className = "tx-status running";
  status.innerHTML = `<span class="spinner"></span> Running ${kind === "commit" ? "COMMIT" : "ABORT"} scenario on MongoDB…`;
  try {
    const r = await busy(btn, () => api(`/api/tx/${kind}-demo`, { method: "POST", body: {} }));
    renderCompare(r.before, r.after); $("#tx-compare tbody").dataset.filled = "1";
    $("#tx-steps").innerHTML = r.steps.map((s) => `<li class="${s.status}"><span class="ms">${s.ms.toFixed(1)} ms</span><span class="act">${esc(s.action)}</span><span class="det">${esc(s.detail)}</span></li>`).join("");
    $("#tx-probe").innerHTML = `<div><code>${esc(r.probe.query)}</code></div><div>${r.probe.found ? `Document found: <strong>${esc(r.probe.code)}</strong> is permanent.` : `<strong>null.</strong> Reservation ${esc(r.probe.code || "")} existed only inside the aborted transaction.`}</div>`;
    if (r.committed) { status.className = "tx-status commit"; status.textContent = `COMMITTED · reservation ${r.code} saved; slot ${r.slot.date} ${r.slot.start} now has ${r.after.slot_booked}/${r.after.slot_capacity} booked.`; }
    else { status.className = "tx-status abort"; status.textContent = `ABORTED · ${r.error}. Reservation, slot count and logs are unchanged.`; }
    loadTx();
  } catch (err) { status.className = "tx-status abort"; status.textContent = `Request failed: ${err.message}`; }
}

/* ------------------------------------------------------------------ modal */
function openModal(title, html) { $("#modal-title").textContent = title; $("#modal-body").innerHTML = html; $("#modal").hidden = false; $("#modal-body input")?.focus(); }
const closeModal = () => { $("#modal").hidden = true; };

/* ------------------------------------------------------------------ wiring */
function bind() {
  window.addEventListener("hashchange", route);
  document.addEventListener("click", (e) => {
    const auth = e.target.closest("[data-auth]"); if (auth) return authModal(auth.dataset.auth);
    if (e.target.id === "sign-out") { setSession(null, null); toast("Signed out"); return; }
    const book = e.target.closest("[data-book]");
    if (book) { state.serviceId = book.dataset.book; state.day = null; state.slot = null; location.hash = "book"; if (location.hash === "#book") enterBook(); return; }
    const cancel = e.target.closest("[data-cancel]");
    if (cancel) { e.stopPropagation(); return cancelReservation(cancel.dataset.cancel); }
    if (e.target.closest("[data-close-drawer]") || e.target.id === "drawer") { $("#drawer").hidden = true; return; }
    if (e.target.id === "modal" || e.target.closest("[data-close]")) closeModal();
    if (e.target.closest("[data-another]")) { state.slot = null; renderSummary(); }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closeModal(); $("#drawer").hidden = true; } });
  $("#svc-q").addEventListener("input", renderServices);
  $("#svc-cats").addEventListener("click", (e) => { const c = e.target.closest("[data-cat]"); if (!c) return; state.category = c.dataset.cat; renderCategories(); renderServices(); });
  $("#book-service").addEventListener("change", (e) => { state.serviceId = e.target.value; state.day = null; state.slot = null; renderBookHead(); renderSummary(); $("#slots").innerHTML = `<p class="muted">Pick a day on the calendar.</p>`; $("#slots-title").textContent = "Pick a day"; loadCalendar(); });
  $("#cal-prev").addEventListener("click", () => shiftMonth(-1));
  $("#cal-next").addEventListener("click", () => shiftMonth(1));
  $("#calendar").addEventListener("click", (e) => { const d = e.target.closest("[data-day]"); if (d) loadSlots(d.dataset.day); });
  $("#calendar").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.closest("[data-day]")?.click(); });
  $("#slots").addEventListener("click", (e) => {
    const b = e.target.closest("[data-slot]"); if (!b) return;
    state.slot = state.slots.find((s) => s.id === b.dataset.slot); renderSlots(); renderSummary();
  });
  $("#summary").addEventListener("submit", (e) => { if (e.target.id === "book-form") submitBooking(e); });
  $("#summary").addEventListener("input", (e) => { if (e.target.name === "seats") $("#book-total").textContent = `Total ${peso(service().price * (Number(e.target.value) || 0))}`; });
  let t; $("#res-filters").addEventListener("input", () => { clearTimeout(t); t = setTimeout(loadReservations, 250); });
  $("#res-filters").addEventListener("reset", () => setTimeout(loadReservations, 0));
  $("#res-filters").addEventListener("submit", (e) => { e.preventDefault(); loadReservations(); });
  $("#res-body").addEventListener("click", (e) => { const tr = e.target.closest("[data-res]"); if (tr && !e.target.closest("[data-cancel]")) openReservation(tr.dataset.res); });
  $("#res-body").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.closest("[data-res]")?.click(); });
  $("#drawer").addEventListener("change", (e) => {
    if (e.target.name === "date") { const f = $("#resched-form"); const r = state.reservations.find((x) => x.id === f.dataset.id); if (r) loadReschedSlots(r); }
  });
  $("#drawer").addEventListener("submit", async (e) => {
    if (e.target.id !== "resched-form") return;
    e.preventDefault();
    const f = new FormData(e.target);
    const body = { notes: f.get("notes") || null, seats: Number(f.get("seats")) };
    if (f.get("slot_id")) body.slot_id = f.get("slot_id");
    try {
      const r = await busy(e.submitter || $("button", e.target), () => api(`/api/reservations/${e.target.dataset.id}`, { method: "PATCH", body }));
      toast(`${r.code} updated`, "ok"); loadReservations(); openReservation(r.id);
    } catch (err) {
      const c = err.data?.conflicts || [];
      $("#resched-error").textContent = err.message + (c.length ? `: ${c.map((x) => x.code).join(", ")}` : "");
    }
  });
  $("#audit-run").addEventListener("click", (e) => state.me ? busy(e.currentTarget, runAudit) : requireLogin("Sign in to run the audit."));
  $("#tx-commit").addEventListener("click", (e) => requireLogin("Sign in to run the demo.") && runTx("commit", e.currentTarget));
  $("#tx-abort").addEventListener("click", (e) => requireLogin("Sign in to run the demo.") && runTx("abort", e.currentTarget));
  $("#tx-refresh").addEventListener("click", () => state.me && loadTx());
}

function shiftMonth(delta) {
  const [y, m] = state.month.split("-").map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  state.month = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  loadCalendar();
}

async function start() {
  bind();
  if (state.token) {
    try { state.me = await api("/api/customers/me"); }
    catch (err) { if (err.status === 0) toast(err.message, "error"); state.token = null; localStorage.removeItem("slotwise.token"); }
  }
  renderAccount();
  route();
}

start();
