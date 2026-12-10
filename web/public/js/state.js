// Shared client state + conversation loading (MySQL API, with SQLite cache fallback).
import { mysqlApi, sqliteApi, mongoApi } from './api.js';

export const state = {
  user: null,
  conversations: [],
  conversationsSource: 'mysql', // 'mysql' | 'sqlite-cache'
  summaries: {},
  activeCid: null,
  health: { mysql: null, sqlite: null, mongo: null },
};

const listeners = new Set();
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const emit = (what) => listeners.forEach((fn) => fn(what));

/**
 * Conversations live in MySQL. After every successful load we store a snapshot in SQLite,
 * so the list still appears (read-only) when the MySQL API is down.
 */
export async function loadConversations() {
  try {
    const { data } = await mysqlApi.get('/api/conversations');
    state.conversations = data;
    state.conversationsSource = 'mysql';
    sqliteApi.put('/api/cache/conversations', { conversations: data }).catch(() => {});
  } catch (err) {
    if (!err.network && err.code !== 'DB_UNAVAILABLE') throw err;
    const { data } = await sqliteApi.get('/api/cache/conversations');
    state.conversations = data;
    state.conversationsSource = 'sqlite-cache';
  }
  await loadSummaries();
  emit('conversations');
  return state.conversations;
}

export async function loadSummaries() {
  if (!state.conversations.length || state.conversationsSource !== 'mysql') { state.summaries = {}; return; }
  try {
    const { data } = await mongoApi.get(`/api/summaries?ids=${state.conversations.map((c) => c.id).join(',')}`);
    state.summaries = data;
  } catch { /* summaries are optional decoration */ }
}

export const conversationById = (id) => state.conversations.find((c) => c.id === Number(id));
