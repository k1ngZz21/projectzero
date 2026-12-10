/* Stockroom · Inventory frontend. Talks only to the SQLite API (APP_CONFIG.API_BASE). */
"use strict";

const API = window.APP_CONFIG.API_BASE;
const PAGE = 50;
const ADJUST_REASONS = ["stock_count", "damaged", "expired", "lost", "found", "correction"];
const TITLES = { dashboard: "Dashboard", products: "Products", categories: "Categories", movements: "Movement tracker", tx: "Transaction lab · SQLite" };
const state = { categories: [], products: [], movOffset: 0 };

/* ------------------------------------------------------------------ helpers */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => "₱" + Number(n || 0).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = (n) => Number(n || 0).toLocaleString();
const when = (s) => new Date(s).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const operator = () => $("#operator").value.trim() || "staff";

class ApiError extends Error { constructor(m, status, data) { super(m); this.status = status; this.data = data; } }

async function api(path, { method = "GET", body } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try { res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
  catch { setApiStatus(false); throw new ApiError(`Cannot reach the Inventory API at ${API}. Is it running?`, 0); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(typeof data.detail === "string" ? data.detail : "Request failed", res.status, data);
  return data;
}

function toast(msg, type = "") {
  const el = document.createElement("div"); el.className = `toast ${type}`; el.textContent = msg;
  $("#toasts").append(el); setTimeout(() => el.remove(), type === "error" ? 6000 : 3500);
}
async function busy(btn, fn) {
  const html = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="spinner"></span> ${html}`;
  try { return await fn(); } finally { btn.disabled = false; btn.innerHTML = html; }
}
const loadingRow = (cols, text = "Loading…") => `<tr><td colspan="${cols}" class="empty"><span class="spinner"></span> ${text}</td></tr>`;
const errorRow = (cols, err) => `<tr><td colspan="${cols}" class="empty">${esc(err.message)}</td></tr>`;

function setApiStatus(ok, text) {
  const el = $("#api-status");
  el.className = `api-status ${ok ? "ok" : "down"}`;
  el.textContent = text || (ok ? "API connected" : "API unreachable");
}

function stockCell(p) {
  const max = Math.max(p.reorder_level * 3, p.quantity, 1);
  return `<div class="stock"><b>${int(p.quantity)}</b><div class="bar ${p.stock_status}" style="--mark:${(p.reorder_level / max) * 100}%" title="Reorder at ${p.reorder_level}"><i style="width:${(p.quantity / max) * 100}%"></i></div></div>`;
}
const statusTag = (s) => `<span class="tag ${s}">${{ ok: "In stock", low: "Low", out: "Out", critical: "Critical" }[s] || s}</span>`;
const typeTag = (t) => `<span class="type ${t}">${{ STOCK_IN: "IN", STOCK_OUT: "OUT", ADJUSTMENT: "ADJUST", INITIAL: "OPENING" }[t]}</span>`;
const chg = (n) => `<span class="chg ${n > 0 ? "pos" : "neg"}">${n > 0 ? "+" : "−"}${int(Math.abs(n))}</span>`;

/* ------------------------------------------------------------------ routing */
function route() {
  const [view, query] = (location.hash.slice(1) || "dashboard").split("?");
  const v = TITLES[view] ? view : "dashboard";
  $$(".view").forEach((s) => s.classList.toggle("active", s.dataset.view === v));
  $$("[data-nav]").forEach((a) => a.classList.toggle("active", a.dataset.nav === v));
  $("#page-title").textContent = TITLES[v];
  const params = new URLSearchParams(query || "");
  if (v === "dashboard") loadDashboard();
  if (v === "products") {
    if (params.has("status")) $("#prod-filters").status.value = params.get("status");
    loadProducts();
  }
  if (v === "categories") loadCategories();
  if (v === "movements") { state.movOffset = 0; loadMovements(); }
  if (v === "tx") loadTx();
}

async function refreshLookups() {
  try {
    const [cats, prods] = await Promise.all([api("/api/categories"), api("/api/products")]);
    state.categories = cats; state.products = prods;
    const catOpts = cats.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join("");
    const keepCat = $("#prod-cat").value; $("#prod-cat").innerHTML = `<option value="">All categories</option>${catOpts}`; $("#prod-cat").value = keepCat;
    const prodOpts = prods.map((p) => `<option value="${p.id}">${esc(p.sku)} · ${esc(p.name)}</option>`).join("");
    const keepP = $("#mov-product").value; $("#mov-product").innerHTML = `<option value="">All products</option>${prodOpts}`; $("#mov-product").value = keepP;
    const keepT = $("#tx-product").value;
    $("#tx-product").innerHTML = prods.map((p) => `<option value="${p.id}">${esc(p.sku)} · ${esc(p.name)} (${p.quantity} in stock)</option>`).join("");
    if (keepT) $("#tx-product").value = keepT;
  } catch { /* each view shows its own error */ }
}

/* ------------------------------------------------------------------ dashboard */
async function loadDashboard() {
  $("#kpis").innerHTML = `<div class="kpi"><span>Loading</span><strong><span class="spinner"></span></strong></div>`;
  try {
    const d = await api("/api/dashboard");
    const t = d.totals;
    $("#kpis").innerHTML = [
      ["Products", int(t.products)], ["Units on hand", int(t.units)], ["Stock value (cost)", money(t.stock_value_cost)],
      ["Low stock", int(t.low_stock), t.low_stock ? "warn" : ""], ["Out of stock", int(t.out_of_stock), t.out_of_stock ? "bad" : ""],
      ["Moved today", `+${int(d.today.units_in)} / −${int(d.today.units_out)}`],
    ].map(([l, v, c = ""]) => `<div class="kpi ${c}"><span>${l}</span><strong>${v}</strong></div>`).join("");

    $("#alerts").innerHTML = d.alerts.length ? d.alerts.slice(0, 7).map((a) => `<div class="alert">
        <div><div class="name">${esc(a.name)}</div><div class="meta">${esc(a.sku)} · ${a.quantity} left · reorder at ${a.reorder_level} · suggest ordering ${a.suggested_order}</div></div>
        ${statusTag(a.severity)}<button class="btn small" data-move="in" data-pid="${a.id}">Restock</button></div>`).join("")
      : `<p class="muted">All products are above their reorder level.</p>`;

    const days = [];
    for (let i = 13; i >= 0; i--) { const dt = new Date(); dt.setUTCDate(dt.getUTCDate() - i); days.push(dt.toISOString().slice(0, 10)); }
    const byDay = Object.fromEntries(d.daily_movements.map((x) => [x.day, x]));
    const max = Math.max(1, ...d.daily_movements.flatMap((x) => [x.units_in, x.units_out]));
    $("#chart").innerHTML = days.map((day) => {
      const x = byDay[day] || { units_in: 0, units_out: 0 };
      const label = new Date(day + "T00:00:00Z").toLocaleDateString([], { month: "numeric", day: "numeric", timeZone: "UTC" });
      return `<div class="col" title="${day}: in ${x.units_in}, out ${x.units_out}"><div class="bars"><i class="in" style="height:${(x.units_in / max) * 100}%"></i><i class="out" style="height:${(x.units_out / max) * 100}%"></i></div><div class="lbl">${label}</div></div>`;
    }).join("");

    $("#by-cat").innerHTML = `<thead><tr><th>Category</th><th class="num">Products</th><th class="num">Units</th><th class="num">Value</th></tr></thead><tbody>` +
      d.by_category.map((c) => `<tr><td>${esc(c.category)}</td><td class="num">${c.products}</td><td class="num">${int(c.units)}</td><td class="num">${money(c.value)}</td></tr>`).join("") + "</tbody>";
    $("#recent").innerHTML = `<thead><tr><th>When</th><th>Product</th><th>Type</th><th class="num">Change</th><th class="num">Stock</th></tr></thead><tbody>` +
      d.recent_movements.map((m) => `<tr><td>${when(m.created_at)}</td><td>${esc(m.product_name)}</td><td>${typeTag(m.type)}</td><td class="num">${chg(m.quantity_change)}</td><td class="num mono">${m.previous_stock}→${m.new_stock}</td></tr>`).join("") + "</tbody>";
  } catch (err) {
    $("#kpis").innerHTML = `<div class="panel empty" style="grid-column:1/-1">${esc(err.message)} <button class="btn small" onclick="loadDashboard()">Retry</button></div>`;
  }
}

/* ------------------------------------------------------------------ products */
async function loadProducts() {
  const params = new URLSearchParams();
  for (const [k, v] of new FormData($("#prod-filters"))) if (v) params.set(k, v);
  $("#prod-body").innerHTML = loadingRow(8);
  try {
    const rows = await api(`/api/products?${params}`);
    $("#prod-body").innerHTML = rows.length ? rows.map((p) => `<tr data-pid="${p.id}" tabindex="0">
        <td class="mono">${esc(p.sku)}</td><td>${esc(p.name)} ${p.stock_status !== "ok" ? statusTag(p.stock_status) : ""}</td>
        <td>${esc(p.category || "—")}</td><td class="mono">${esc(p.location || "—")}</td><td class="num">${money(p.unit_price)}</td>
        <td>${stockCell(p)}</td><td class="num">${money(p.quantity * p.unit_cost)}</td>
        <td><div class="row-actions"><button class="btn small" data-move="in" data-pid="${p.id}" title="Stock in">+ In</button><button class="btn small" data-move="out" data-pid="${p.id}" title="Stock out">− Out</button><button class="btn small" data-adjust="${p.id}" title="Adjust to a counted quantity">Adjust</button><button class="btn small" data-edit="${p.id}">Edit</button></div></td></tr>`).join("")
      : `<tr><td colspan="8" class="empty">No products match these filters.</td></tr>`;
  } catch (err) { $("#prod-body").innerHTML = errorRow(8, err); }
}

function productForm(p = {}) {
  const editing = !!p.id;
  openModal(editing ? `Edit ${p.sku}` : "Add product", `<form class="form" id="product-form">
    <div class="form-row"><label>SKU<input name="sku" required minlength="2" maxlength="32" pattern="[A-Za-z0-9][A-Za-z0-9._\\-]*" value="${esc(p.sku || "")}"></label>
      <label>Category<select name="category_id"><option value="">Uncategorised</option>${state.categories.map((c) => `<option value="${c.id}" ${c.id === p.category_id ? "selected" : ""}>${esc(c.name)}</option>`).join("")}</select></label></div>
    <label>Product name<input name="name" required maxlength="120" value="${esc(p.name || "")}"></label>
    <div class="form-row three"><label>Unit<input name="unit" required maxlength="12" value="${esc(p.unit || "pcs")}"></label>
      <label>Unit cost<input name="unit_cost" type="number" min="0" step="0.01" required value="${p.unit_cost ?? 0}"></label>
      <label>Unit price<input name="unit_price" type="number" min="0" step="0.01" required value="${p.unit_price ?? 0}"></label></div>
    <div class="form-row three">${editing ? `<label>Current stock<input value="${p.quantity}" disabled title="Change stock with Stock in / Stock out / Adjust"></label>` : `<label>Opening stock<input name="initial_quantity" type="number" min="0" value="0" required></label>`}
      <label>Reorder level<input name="reorder_level" type="number" min="0" required value="${p.reorder_level ?? 10}"></label>
      <label>Location<input name="location" maxlength="60" value="${esc(p.location || "")}"></label></div>
    ${editing ? `<p class="small muted">Stock is changed only through movements, so every change is tracked.</p>` : ""}
    <p class="form-error" id="product-error"></p>
    <div class="btn-row"><button class="btn primary">${editing ? "Save changes" : "Add product"}</button>${editing ? `<button type="button" class="btn danger" data-delete="${p.id}">Delete product</button>` : ""}</div></form>`);
  $("#product-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    const body = { sku: f.sku, name: f.name, unit: f.unit, unit_cost: Number(f.unit_cost), unit_price: Number(f.unit_price),
      reorder_level: Number(f.reorder_level), location: f.location || null, category_id: f.category_id ? Number(f.category_id) : null };
    if (!editing) body.initial_quantity = Number(f.initial_quantity);
    try {
      const saved = await busy(e.submitter || $("button", e.target), () => api(editing ? `/api/products/${p.id}` : "/api/products", { method: editing ? "PATCH" : "POST", body }));
      closeModal(); toast(`${saved.sku} ${editing ? "updated" : "added"}`, "ok"); afterChange();
    } catch (err) { $("#product-error").textContent = err.message; }
  });
}

async function deleteProduct(id) {
  const p = state.products.find((x) => x.id === id);
  if (!confirm(`Delete ${p ? p.sku + " " + p.name : "this product"}? Its movement history is kept.`)) return;
  try { await api(`/api/products/${id}`, { method: "DELETE" }); closeModal(); $("#drawer").hidden = true; toast("Product deleted", "ok"); afterChange(); }
  catch (err) { toast(err.message, "error"); }
}

async function openProduct(id) {
  $("#drawer").hidden = false;
  $("#drawer-body").innerHTML = `<div class="empty"><span class="spinner"></span> Loading…</div>`;
  try {
    const [p, moves] = await Promise.all([api(`/api/products/${id}`), api(`/api/products/${id}/movements`)]);
    const s = p.movement_summary;
    $("#drawer-body").innerHTML = `
      <div class="panel-head"><div><div class="mono muted">${esc(p.sku)}</div><h2>${esc(p.name)}</h2></div><button class="icon-btn" data-close-drawer aria-label="Close">×</button></div>
      <div>${statusTag(p.stock_status)} <span class="muted">${esc(p.category || "Uncategorised")} · ${esc(p.location || "no location")}</span></div>
      <div class="facts"><div><strong>${int(p.quantity)}</strong>${esc(p.unit)} on hand</div><div><strong>${p.reorder_level}</strong>reorder level</div><div><strong>+${int(s.total_in)}</strong>total in</div><div><strong>−${int(s.total_out)}</strong>total out</div></div>
      <div class="btn-row"><button class="btn" data-move="in" data-pid="${p.id}">Stock in</button><button class="btn" data-move="out" data-pid="${p.id}">Stock out</button><button class="btn" data-adjust="${p.id}">Adjust</button><button class="btn" data-edit="${p.id}">Edit</button></div>
      <h2 style="margin:14px 0 8px">Movement history (${moves.length})</h2>
      <div class="panel flush"><table class="tbl"><thead><tr><th>When</th><th>Type</th><th class="num">Change</th><th class="num">Before</th><th class="num">After</th><th>Reason</th></tr></thead><tbody>
      ${moves.map((m) => `<tr><td>${when(m.created_at)}</td><td>${typeTag(m.type)}</td><td class="num">${chg(m.quantity_change)}</td><td class="num mono">${m.previous_stock}</td><td class="num mono">${m.new_stock}</td><td>${esc(m.reason)}${m.reference ? ` <span class="muted mono">${esc(m.reference)}</span>` : ""}<div class="small muted">${esc(m.performed_by)}</div></td></tr>`).join("")}</tbody></table></div>`;
  } catch (err) { $("#drawer-body").innerHTML = `<div class="empty">${esc(err.message)}</div>`; }
}

/* ------------------------------------------------------------------ stock movements */
function movementForm(kind, productId) {
  const isIn = kind === "in";
  const reasons = isIn ? ["Supplier delivery", "Purchase order received", "Customer return", "Transfer in"] : ["Customer sale", "Wholesale order", "Store transfer", "Online order", "Internal use"];
  openModal(isIn ? "Stock in" : "Stock out", `<form class="form" id="move-form">
    <label>Product<select name="product_id" required>${state.products.map((p) => `<option value="${p.id}" data-q="${p.quantity}" ${p.id === productId ? "selected" : ""}>${esc(p.sku)} · ${esc(p.name)} (${p.quantity} ${esc(p.unit)})</option>`).join("")}</select></label>
    <div class="form-row"><label>Quantity<input name="quantity" type="number" min="1" required value="1"></label>
      <label>Reference<input name="reference" maxlength="60" placeholder="${isIn ? "PO-1234" : "SO-1234"}"></label></div>
    <label>Reason<input name="reason" list="reason-list" required maxlength="200" value="${reasons[0]}"><datalist id="reason-list">${reasons.map((r) => `<option value="${r}">`).join("")}</datalist></label>
    <div class="preview" id="move-preview"></div>
    <p class="form-error" id="move-error"></p>
    <button class="btn ${isIn ? "primary" : "primary"}">${isIn ? "Record stock in" : "Record stock out"}</button></form>`);
  const form = $("#move-form");
  const preview = () => {
    const opt = form.product_id.selectedOptions[0]; if (!opt) return;
    const cur = Number(opt.dataset.q), q = Number(form.quantity.value) || 0;
    const next = isIn ? cur + q : cur - q;
    $("#move-preview").innerHTML = next < 0 ? `<strong style="color:var(--red)">Only ${cur} in stock.</strong> The transaction will be rolled back.` : `Stock will go from <b class="mono">${cur}</b> to <b class="mono">${next}</b>. Change and history are saved in one transaction.`;
  };
  form.addEventListener("input", preview); preview();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    try {
      const r = await busy(e.submitter || $("button", form), () => api(`/api/stock/${kind}`, { method: "POST", body: { product_id: Number(f.product_id), quantity: Number(f.quantity), reason: f.reason, reference: f.reference || null, performed_by: operator() } }));
      closeModal(); toast(`${r.sku}: ${r.previous_stock} → ${r.new_stock}`, "ok"); afterChange();
    } catch (err) { $("#move-error").textContent = `${err.message}. Rolled back, nothing changed.`; }
  });
}

function adjustForm(productId) {
  const p = state.products.find((x) => x.id === productId);
  if (!p) return;
  openModal(`Adjust ${p.sku}`, `<form class="form" id="adjust-form">
    <p class="muted">Record a physical count. The difference is saved to <code>stock_adjustments</code> and the movement tracker.</p>
    <div class="form-row"><label>System stock<input value="${p.quantity}" disabled></label><label>Counted quantity<input name="counted_quantity" type="number" min="0" required value="${p.quantity}"></label></div>
    <label>Reason<select name="reason">${ADJUST_REASONS.map((r) => `<option value="${r}">${r.replace("_", " ")}</option>`).join("")}</select></label>
    <label>Notes<input name="notes" maxlength="200"></label>
    <p class="form-error" id="adjust-error"></p><button class="btn primary">Save adjustment</button></form>`);
  $("#adjust-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try {
      const r = await busy(e.submitter || $("button", e.target), () => api("/api/stock/adjust", { method: "POST", body: { product_id: p.id, counted_quantity: Number(f.counted_quantity), reason: f.reason, notes: f.notes || null, performed_by: operator() } }));
      closeModal(); toast(`${r.sku} adjusted ${r.difference > 0 ? "+" : ""}${r.difference}`, "ok"); afterChange();
    } catch (err) { $("#adjust-error").textContent = err.message; }
  });
}

async function afterChange() {
  await refreshLookups();
  route();
  if (!$("#drawer").hidden) { const id = $("#drawer [data-edit]")?.dataset.edit; if (id) openProduct(Number(id)); }
}

/* ------------------------------------------------------------------ categories */
async function loadCategories() {
  $("#cat-table").innerHTML = loadingRow(5);
  try {
    state.categories = await api("/api/categories");
    $("#cat-table").innerHTML = `<thead><tr><th>Name</th><th>Description</th><th class="num">Products</th><th class="num">Units</th><th></th></tr></thead><tbody>` +
      (state.categories.map((c) => `<tr><td><strong>${esc(c.name)}</strong></td><td class="muted">${esc(c.description || "")}</td><td class="num">${c.product_count}</td><td class="num">${int(c.units)}</td>
        <td><div class="row-actions"><a href="#products" data-filter-cat="${c.id}">Products</a> <button class="btn small" data-cat-edit="${c.id}">Edit</button><button class="btn small danger" data-cat-del="${c.id}">Delete</button></div></td></tr>`).join("")
        || `<tr><td colspan="5" class="empty">No categories yet.</td></tr>`) + "</tbody>";
  } catch (err) { $("#cat-table").innerHTML = errorRow(5, err); }
}

function editCategory(id) {
  const c = state.categories.find((x) => x.id === id);
  openModal(`Edit ${c.name}`, `<form class="form" id="cat-edit"><label>Name<input name="name" required maxlength="60" value="${esc(c.name)}"></label>
    <label>Description<textarea name="description" rows="2" maxlength="280">${esc(c.description || "")}</textarea></label><p class="form-error" id="cat-error"></p><button class="btn primary">Save</button></form>`);
  $("#cat-edit").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try { await busy(e.submitter || $("button", e.target), () => api(`/api/categories/${id}`, { method: "PATCH", body: { name: f.name, description: f.description || null } })); closeModal(); toast("Category saved", "ok"); afterChange(); }
    catch (err) { $("#cat-error").textContent = err.message; }
  });
}

/* ------------------------------------------------------------------ movement tracker */
async function loadMovements() {
  const params = new URLSearchParams({ limit: PAGE, offset: state.movOffset });
  for (const [k, v] of new FormData($("#mov-filters"))) if (v) params.set(k, v);
  $("#mov-body").innerHTML = loadingRow(10);
  try {
    const { total, items } = await api(`/api/transactions?${params}`);
    $("#mov-body").innerHTML = items.length ? items.map((m) => `<tr><td class="mono muted">${m.id}</td><td>${when(m.created_at)}</td>
      <td><span class="mono">${esc(m.product_sku)}</span> ${esc(m.product_name)}${m.product_id === null ? ' <span class="muted small">(deleted)</span>' : ""}</td><td>${typeTag(m.type)}</td>
      <td class="num">${chg(m.quantity_change)}</td><td class="num mono">${m.previous_stock}</td><td class="num mono">${m.new_stock}</td>
      <td>${esc(m.reason)}</td><td class="mono small">${esc(m.reference || "")}</td><td class="small">${esc(m.performed_by)}</td></tr>`).join("")
      : `<tr><td colspan="10" class="empty">No movements match these filters.</td></tr>`;
    const from = total ? state.movOffset + 1 : 0, to = Math.min(state.movOffset + PAGE, total);
    $("#mov-pager").innerHTML = `<span>${from}–${to} of ${int(total)} movements</span><span><button class="btn small" data-page="-1" ${state.movOffset ? "" : "disabled"}>Newer</button> <button class="btn small" data-page="1" ${to < total ? "" : "disabled"}>Older</button></span>`;
  } catch (err) { $("#mov-body").innerHTML = errorRow(10, err); $("#mov-pager").innerHTML = ""; }
}

/* ------------------------------------------------------------------ transaction lab */
const TX_LABELS = { product_quantity: "products.quantity", product_movements: "movements of this product", inventory_transactions: "inventory_transactions rows", max_transaction_id: "MAX(inventory_transactions.id)" };

async function loadTx() {
  await refreshLookups();
  try {
    const pid = $("#tx-product").value;
    const [st, log] = await Promise.all([api(`/api/tx/state${pid ? `?product_id=${pid}` : ""}`), api("/api/tx/log")]);
    $("#tx-product").value = st.product.id;
    if (!$("#tx-compare tbody").dataset.filled) renderCompare(st.snapshot, null);
    renderTxLog(log);
  } catch (err) { toast(err.message, "error"); }
}

function renderCompare(before, after) {
  $("#tx-compare tbody").innerHTML = Object.keys(TX_LABELS).map((k) => {
    const changed = after && after[k] !== before[k];
    return `<tr><td>${TX_LABELS[k]}</td><td class="num">${before[k]}</td><td class="num ${changed ? "changed" : ""}">${after ? after[k] : "—"}</td></tr>`;
  }).join("");
}

function renderTxLog(log) {
  $("#tx-log").innerHTML = log.length ? log.map((e) => `<tr><td>${new Date(e.at).toLocaleTimeString()}</td><td>${esc(e.scenario)}</td>
    <td><span class="pill ${e.outcome === "COMMIT" ? "commit" : "rollback"}">${e.outcome}</span></td><td>${esc(e.error || `${e.sku} · movement #${e.transaction_id}`)}</td></tr>`).join("")
    : `<tr><td colspan="4" class="muted">No transactions since the API started.</td></tr>`;
}

async function runTx(kind, btn) {
  const f = Object.fromEntries(new FormData($("#tx-form")));
  const body = { product_id: Number(f.product_id), quantity: Number(f.quantity) || 1, mode: f.mode };
  const status = $("#tx-status");
  status.className = "tx-status running";
  status.innerHTML = `<span class="spinner"></span> Running ${kind === "commit" ? "COMMIT" : "ROLLBACK"} scenario on SQLite…`;
  try {
    const r = await busy(btn, () => api(`/api/tx/${kind}-demo`, { method: "POST", body }));
    renderCompare(r.before, r.after); $("#tx-compare tbody").dataset.filled = "1";
    $("#tx-steps").innerHTML = r.steps.map((s) => `<li class="${s.status}"><span class="ms">${s.ms.toFixed(1)} ms</span><span class="act">${esc(s.action)}</span><span class="det">${esc(s.detail)}</span></li>`).join("");
    if (r.committed) { status.className = "tx-status commit"; status.textContent = `COMMITTED · ${r.product.sku}: ${r.before.product_quantity} → ${r.after.product_quantity}, movement #${r.transaction_id} recorded.`; }
    else { status.className = "tx-status rollback"; status.textContent = `ROLLED BACK · ${r.error}. ${r.product.sku} still has ${r.after.product_quantity}; no history row was added.`; }
    renderTxLog(await api("/api/tx/log"));
    refreshLookups();
  } catch (err) { status.className = "tx-status rollback"; status.textContent = `Request failed: ${err.message}`; }
}

/* ------------------------------------------------------------------ modal */
function openModal(title, html) { $("#modal-title").textContent = title; $("#modal-body").innerHTML = html; $("#modal").hidden = false; $("#modal-body input:not([disabled]), #modal-body select")?.focus(); }
const closeModal = () => { $("#modal").hidden = true; };

/* ------------------------------------------------------------------ wiring */
function bind() {
  window.addEventListener("hashchange", route);
  $("#operator").value = localStorage.getItem("stockroom.operator") || "";
  $("#operator").addEventListener("change", (e) => localStorage.setItem("stockroom.operator", e.target.value.trim()));
  document.addEventListener("click", (e) => {
    const t = e.target;
    const move = t.closest("[data-move]");
    if (move) { e.stopPropagation(); return movementForm(move.dataset.move, Number(move.dataset.pid) || undefined); }
    const adj = t.closest("[data-adjust]"); if (adj) { e.stopPropagation(); return adjustForm(Number(adj.dataset.adjust)); }
    const edit = t.closest("[data-edit]");
    if (edit) { e.stopPropagation(); const p = state.products.find((x) => x.id === Number(edit.dataset.edit)); if (p) productForm(p); return; }
    if (t.closest("[data-new-product]")) return productForm();
    const del = t.closest("[data-delete]"); if (del) return deleteProduct(Number(del.dataset.delete));
    const ce = t.closest("[data-cat-edit]"); if (ce) return editCategory(Number(ce.dataset.catEdit));
    const cd = t.closest("[data-cat-del]");
    if (cd) {
      if (!confirm("Delete this category?")) return;
      return api(`/api/categories/${cd.dataset.catDel}`, { method: "DELETE" }).then(() => { toast("Category deleted", "ok"); afterChange(); }).catch((err) => toast(err.message, "error"));
    }
    const fc = t.closest("[data-filter-cat]"); if (fc) { $("#prod-cat").value = fc.dataset.filterCat; }
    const row = t.closest("#prod-body [data-pid]"); if (row) return openProduct(Number(row.dataset.pid));
    const pg = t.closest("[data-page]"); if (pg) { state.movOffset = Math.max(0, state.movOffset + Number(pg.dataset.page) * PAGE); return loadMovements(); }
    if (t.closest("[data-close-drawer]") || t.id === "drawer") { $("#drawer").hidden = true; return; }
    if (t.id === "modal" || t.closest("[data-close]")) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { closeModal(); $("#drawer").hidden = true; }
    if (e.key === "Enter" && e.target.matches("#prod-body [data-pid]")) openProduct(Number(e.target.dataset.pid));
  });
  let t1; $("#prod-filters").addEventListener("input", () => { clearTimeout(t1); t1 = setTimeout(loadProducts, 200); });
  $("#prod-filters").addEventListener("submit", (e) => { e.preventDefault(); loadProducts(); });
  let t2; $("#mov-filters").addEventListener("input", () => { clearTimeout(t2); t2 = setTimeout(() => { state.movOffset = 0; loadMovements(); }, 250); });
  $("#mov-filters").addEventListener("reset", () => setTimeout(() => { state.movOffset = 0; loadMovements(); }, 0));
  $("#mov-filters").addEventListener("submit", (e) => e.preventDefault());
  $("#cat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    try { await busy(e.submitter || $("button", e.target), () => api("/api/categories", { method: "POST", body: { name: f.name, description: f.description || null } })); e.target.reset(); toast("Category added", "ok"); afterChange(); }
    catch (err) { toast(err.message, "error"); }
  });
  $("#tx-product").addEventListener("change", () => { delete $("#tx-compare tbody").dataset.filled; loadTx(); });
  $("#tx-commit").addEventListener("click", (e) => runTx("commit", e.currentTarget));
  $("#tx-rollback").addEventListener("click", (e) => runTx("rollback", e.currentTarget));
  $("#tx-refresh").addEventListener("click", loadTx);
}

async function start() {
  bind();
  try { const h = await api("/api/health"); setApiStatus(true, `SQLite ${h.server_version} connected`); }
  catch (err) { setApiStatus(false); toast(err.message, "error"); }
  await refreshLookups();
  route();
}

start();
