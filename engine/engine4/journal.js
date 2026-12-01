'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const { atomicWriteJson, readJsonWithBackup } = require('../atomic_json');

function ensureDirs() {
  for (const p of Object.values(config.PATHS)) {
    if (typeof p === 'string' && p.startsWith(config.PATHS.root)) {
      fs.mkdirSync(p, { recursive: true });
    }
  }
}

function appendJsonl(filePath, obj) {
  ensureDirs();
  fs.appendFileSync(filePath, JSON.stringify(obj) + '\n', 'utf8');
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const text = fs.readFileSync(filePath, 'utf8').trim();
  if (!text) return [];
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function signalPath(symbol) {
  return path.join(config.PATHS.signals, `${symbol}.jsonl`);
}
function tradePath(symbol) {
  return path.join(config.PATHS.trades, `${symbol}.jsonl`);
}
function equityPath() {
  return path.join(config.PATHS.equity, 'equity.jsonl');
}
function auditPath() {
  return path.join(config.PATHS.audit, 'events.jsonl');
}
function statePath() {
  return path.join(config.PATHS.state, 'engine4_state.json');
}

function payloadHash(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function audit(event_type, payload) {
  const row = {
    timestamp: new Date().toISOString(),
    event_type,
    symbol: payload.symbol || null,
    signal_id: payload.signal_id || null,
    trade_id: payload.trade_id || null,
    payload_hash: payloadHash(payload),
    payload,
  };
  appendJsonl(auditPath(), row);
  return row;
}

function defaultState() {
  return {
    version: 1,
    strategy_version: config.STRATEGY_VERSION,
    open_positions: {}, // symbol -> position
    pending_signals: {}, // symbol -> signal awaiting next open
    seen_signal_ids: [],
    seen_trade_ids: [],
    notified_event_ids: [],
    // Outbox for Telegram notifications: pending deliveries persisted
    // before any network call so a crash cannot silently lose them.
    // Reduces loss risk; cannot guarantee delivery and cannot prevent
    // duplicates when the send outcome is ambiguous.
    pending_notifications: [],
    equity: config.INITIAL_CAPITAL,
    peak_equity: config.INITIAL_CAPITAL,
    max_drawdown: 0,
    last_bar_ts: {}, // symbol -> last processed closed bar open time
    paused: false,
    pause_reason: null,
  };
}

function validateState(value) {
  if (!value) return false;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  if (typeof value.equity !== 'number') return false;
  if (typeof value.open_positions !== 'object' || value.open_positions === null) return false;
  if (typeof value.pending_signals !== 'object' || value.pending_signals === null) return false;
  if (!Array.isArray(value.notified_event_ids)) return false;
  // Backward compatibility: old state files predate pending_notifications.
  // States without the field are valid; states with it must hold an array.
  if (value.pending_notifications !== undefined && !Array.isArray(value.pending_notifications)) return false;
  return true;
}

function loadState() {
  ensureDirs();
  // Normalize missing pending_notifications on old state files.
  const value = readJsonWithBackup(statePath(), defaultState(), { validate: validateState });
  if (!Array.isArray(value.pending_notifications)) value.pending_notifications = [];
  return value;
}

function saveState(state) {
  ensureDirs();
  if (!Array.isArray(state.pending_notifications)) state.pending_notifications = [];
  // Cap id lists to prevent unbounded growth
  for (const key of ['seen_signal_ids', 'seen_trade_ids', 'notified_event_ids']) {
    if (Array.isArray(state[key]) && state[key].length > 5000) {
      state[key] = state[key].slice(-3000);
    }
  }
  if (Array.isArray(state.pending_notifications) && state.pending_notifications.length > 1000) {
    state.pending_notifications = state.pending_notifications.slice(-500);
  }
  // Atomic write with previous-value backup (engine/atomic_json.js), the
  // same helper used by every other engine state file. A crash mid-write
  // leaves either the old or new complete state, never a truncated file;
  // a corrupt primary falls back to the .bak copy on next load.
  atomicWriteJson(statePath(), state, { validate: validateState });
}

function hasSeen(state, listKey, id) {
  return (state[listKey] || []).includes(id);
}

function markSeen(state, listKey, id) {
  if (!state[listKey]) state[listKey] = [];
  if (!state[listKey].includes(id)) state[listKey].push(id);
}

// --- pending_notifications helpers (Telegram outbox) ---

function ensurePendingNotifications(state) {
  if (!Array.isArray(state.pending_notifications)) state.pending_notifications = [];
  return state.pending_notifications;
}

function findPendingNotification(state, eventId) {
  if (!eventId) return null;
  const list = ensurePendingNotifications(state);
  return list.find((entry) => entry && entry.event_id === eventId) || null;
}

function enqueuePendingNotification(state, eventId, text) {
  if (!eventId) return null;
  if (hasSeen(state, 'notified_event_ids', eventId)) return null;
  const existing = findPendingNotification(state, eventId);
  if (existing) return existing;
  const entry = {
    event_id: eventId,
    text,
    status: 'pending',
    attempts: 0,
    lastAttemptAt: null,
    nextAttemptAt: null,
    createdAt: new Date().toISOString(),
  };
  ensurePendingNotifications(state).push(entry);
  return entry;
}

function removePendingNotification(state, eventId) {
  if (!eventId) return false;
  const list = ensurePendingNotifications(state);
  const idx = list.findIndex((entry) => entry && entry.event_id === eventId);
  if (idx === -1) return false;
  list.splice(idx, 1);
  return true;
}

function recordSignal(signal) {
  appendJsonl(signalPath(signal.symbol), signal);
  audit('SIGNAL', signal);
}

function recordTrade(trade) {
  appendJsonl(tradePath(trade.symbol), trade);
  if (trade.status === 'OPEN') audit('ENTRY', trade);
  if (trade.status === 'CLOSED') audit('EXIT', trade);
}

function recordEquitySnapshot(snap) {
  appendJsonl(equityPath(), snap);
}

function allTrades() {
  const out = [];
  for (const sym of config.SYMBOLS) {
    out.push(...readJsonl(tradePath(sym)));
  }
  return out.sort((a, b) => (a.entry_time || '').localeCompare(b.entry_time || ''));
}

function allSignals() {
  const out = [];
  for (const sym of config.SYMBOLS) {
    out.push(...readJsonl(signalPath(sym)));
  }
  return out;
}

function closedTrades() {
  return allTrades().filter((t) => t.status === 'CLOSED');
}

module.exports = {
  ensureDirs,
  loadState,
  saveState,
  hasSeen,
  markSeen,
  recordSignal,
  recordTrade,
  recordEquitySnapshot,
  allTrades,
  allSignals,
  closedTrades,
  audit,
  readJsonl,
  signalPath,
  tradePath,
  equityPath,
  statePath,
  defaultState,
  validateState,
  ensurePendingNotifications,
  findPendingNotification,
  enqueuePendingNotification,
  removePendingNotification,
};
