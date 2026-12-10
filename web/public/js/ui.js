// Small DOM helpers. All text goes through textContent, so user content can never inject HTML.
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v; // CSSOM: allowed by the strict CSP
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (v === true) el.setAttribute(k, '');
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const clear = (el) => { while (el.firstChild) el.firstChild.remove(); return el; };
export const mount = (el, ...children) => { clear(el); append(el, children); return el; };

export function toast(message, kind = 'info') {
  const t = h('div', { class: `toast toast-${kind}` }, message);
  document.getElementById('toasts').append(t);
  setTimeout(() => t.classList.add('out'), 3800);
  setTimeout(() => t.remove(), 4300);
}

export function errorText(err) {
  if (!err) return '';
  const details = err.details && typeof err.details === 'object' && !err.details.transaction
    ? ' – ' + Object.entries(err.details).map(([k, v]) => `${k} ${v}`).join('; ') : '';
  return `${err.message}${details}`;
}

export function openModal(title, content, { wide = false } = {}) {
  const dlg = document.getElementById('modal');
  dlg.className = wide ? 'wide' : '';
  mount(document.getElementById('modal-body'),
    h('header', { class: 'modal-head' }, h('h2', {}, title), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => dlg.close() }, '✕')),
    content);
  dlg.showModal();
  return () => dlg.close();
}

export const dbTag = (db) => h('span', { class: `db-tag db-${db.toLowerCase()}` }, db);

export function avatar(name, color, size = 'md') {
  const initials = String(name || '?').split(/\s+/).map((p) => p[0]).join('').slice(0, 2).toUpperCase();
  return h('span', { class: `avatar avatar-${size}`, style: `background:${/^#[0-9a-f]{6}$/i.test(color) ? color : '#5B616B'}`, 'aria-hidden': 'true' }, initials);
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
export function timeAgo(d) {
  if (!d) return '';
  const s = (new Date(d).getTime() - Date.now()) / 1000;
  const abs = Math.abs(s);
  if (abs < 45) return s < 0 ? 'just now' : 'in a moment';
  if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
  return rtf.format(Math.round(s / 86400), 'day');
}
export const clock = (d) => new Date(d).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
export const dateTime = (d) => (d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function busy(button, promise) {
  button.disabled = true;
  button.classList.add('is-busy');
  return Promise.resolve(promise).finally(() => { button.disabled = false; button.classList.remove('is-busy'); });
}

export const empty = (title, text, action) => h('div', { class: 'empty' }, h('p', { class: 'empty-title' }, title), text && h('p', {}, text), action);
