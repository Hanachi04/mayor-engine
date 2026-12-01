'use strict';

const config = require('./config');
const journal = require('./journal');

// Telegram outbox constants. Retry is bounded and excludes permanent failures.
const RETRY_BASE_MS = 60 * 1000; // 1m, matches core engine outbox
const RETRY_MAX_MS = 6 * 60 * 60 * 1000; // 6h cap
const SEND_TIMEOUT_MS = 10 * 1000;

function retryDelayMs(attempts) {
  const exponent = Math.max(0, Math.min(30, Number(attempts) - 1));
  return Math.min(RETRY_BASE_MS * (2 ** exponent), RETRY_MAX_MS);
}

function isTransientStatus(status) {
  return status === 408 || status === 429 || (typeof status === 'number' && status >= 500 && status < 600);
}

function isPermanentStatus(status) {
  return typeof status === 'number' && status >= 400 && status < 500 && !isTransientStatus(status);
}

// Classify a non-success response. Success is only res.ok && body.ok === true.
// HTTP 200 with ok:false is a confirmed logical rejection (permanent).
// Missing/unreadable body or transport problems are transient (retry; may duplicate).
function classifyFailure(status, body, resOk) {
  if (typeof status === 'number' && status !== 0) {
    if (isTransientStatus(status)) return 'transient';
    if (isPermanentStatus(status)) return 'permanent';
  }
  if (resOk && body && typeof body === 'object' && body.ok === false) return 'permanent';
  return 'transient';
}

function resolveFetch(opts) {
  if (opts && typeof opts.fetch === 'function') return opts.fetch;
  if (opts && typeof opts.fetchImpl === 'function') return opts.fetchImpl;
  return globalThis.fetch;
}

function resolveNow(opts) {
  if (opts && typeof opts.now === 'function') return opts.now();
  if (opts && typeof opts.now === 'number') return opts.now;
  return Date.now();
}

function persist(state, opts) {
  if (opts && typeof opts.save === 'function') return opts.save(state);
  return journal.saveState(state);
}

function candidateSignal() {
  try {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      return AbortSignal.timeout(SEND_TIMEOUT_MS);
    }
  } catch (_) { /* fall through */ }
  return undefined;
}

// Attempt delivery for an already-queued pending entry. Mutates the entry,
// persists the attempt before the network call, and resolves the outcome:
// success removes the entry and marks the event seen; transient keeps the
// entry with backoff; permanent removes the entry, marks the event seen
// to avoid an infinite requeue loop, and audits the terminal failure.
async function attemptDelivery(entry, state, opts) {
  const token = process.env[config.TELEGRAM.tokenEnv];
  const chatId = process.env[config.TELEGRAM.chatIdEnv];
  if (!token || !chatId) {
    journal.audit('TELEGRAM_QUEUED', {
      event_id: entry.event_id,
      preview: (entry.text || '').slice(0, 200),
      reason: 'no_credentials',
    });
    return { skipped: true, reason: 'no_credentials', queued: true, event_id: entry.event_id };
  }

  const nowMs = resolveNow(opts);
  entry.attempts = Math.max(0, Number(entry.attempts) || 0) + 1;
  entry.lastAttemptAt = new Date(nowMs).toISOString();
  entry.nextAttemptAt = new Date(nowMs + retryDelayMs(entry.attempts)).toISOString();

  // Persist attempts + backoff before the network request.
  try {
    persist(state, opts);
  } catch (err) {
    journal.audit('TELEGRAM_SAVE_FAIL', { event_id: entry.event_id, error: String(err.message || err) });
    return { ok: false, error: String(err.message || err), event_id: entry.event_id, save_failed: true };
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const fetchFn = resolveFetch(opts);
  let res;
  let body;
  try {
    if (typeof fetchFn !== 'function') throw new Error('no fetch implementation available');
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: entry.text, parse_mode: 'HTML' }),
      signal: candidateSignal(),
    });
  } catch (err) {
    journal.audit('TELEGRAM_FAIL', { event_id: entry.event_id, error: String(err.message || err), transient: true });
    try { persist(state, opts); } catch (_) { /* best effort; entry already persisted */ }
    return { ok: false, error: String(err.message || err), event_id: entry.event_id, transient: true };
  }

  body = await res.json().catch(() => ({}));
  const status = typeof res.status === 'number' ? res.status : (res.ok ? 200 : undefined);
  if (res.ok && body && body.ok === true) {
    journal.audit('TELEGRAM_SENT', { event_id: entry.event_id, ok: true, body });
    if (entry.event_id) journal.markSeen(state, 'notified_event_ids', entry.event_id);
    journal.removePendingNotification(state, entry.event_id);
    try { persist(state, opts); } catch (_) { /* best effort */ }
    return { ok: true, body, event_id: entry.event_id };
  }

  const kind = classifyFailure(status, body, res.ok);
  if (kind === 'permanent') {
    // Permanent (e.g. 400) failures are never retried automatically. We
    // drop the pending entry and mark the event seen to avoid requeueing
    // forever, and make the loss explicit in the audit trail. Manual
    // intervention (fix the payload/chat) is required to re-notify.
    journal.audit('TELEGRAM_PERMANENT_FAILURE', { event_id: entry.event_id, status: status || null, body: body || {} });
    if (entry.event_id) journal.markSeen(state, 'notified_event_ids', entry.event_id);
    journal.removePendingNotification(state, entry.event_id);
    try { persist(state, opts); } catch (_) { /* best effort */ }
    return { ok: false, permanent: true, status: status || null, body: body || {}, event_id: entry.event_id };
  }

  journal.audit('TELEGRAM_FAIL', { event_id: entry.event_id, status: status || null, body: body || {}, transient: true });
  try { persist(state, opts); } catch (_) { /* best effort */ }
  return { ok: false, status: status || null, body: body || {}, event_id: entry.event_id, transient: true };
}

async function sendTelegram(text, eventId, state, opts = {}) {
  if (eventId && journal.hasSeen(state, 'notified_event_ids', eventId)) {
    return { skipped: true, reason: 'duplicate', event_id: eventId };
  }
  if (eventId && journal.findPendingNotification(state, eventId)) {
    // Already queued; the retry path owns the next attempt. Do not send twice.
    return { skipped: true, reason: 'pending_duplicate', event_id: eventId };
  }
  if (!eventId) {
    // Legacy callers without an event id: direct send, still strict success.
    const entry = { event_id: null, text, status: 'pending', attempts: 0, lastAttemptAt: null, nextAttemptAt: null, createdAt: new Date().toISOString() };
    return attemptDelivery(entry, state, opts);
  }
  const entry = journal.enqueuePendingNotification(state, eventId, text);
  if (!entry) return { skipped: true, reason: 'duplicate', event_id: eventId };

  // Persist the pending entry before any network call.
  try {
    persist(state, opts);
  } catch (err) {
    journal.audit('TELEGRAM_SAVE_FAIL', { event_id: entry.event_id, error: String(err.message || err) });
    return { ok: false, error: String(err.message || err), event_id: entry.event_id, save_failed: true };
  }
  return attemptDelivery(entry, state, opts);
}

async function retryPendingNotifications(state, opts = {}) {
  const list = (state.pending_notifications || []).filter(
    (entry) => entry && entry.event_id && typeof entry.text === 'string'
  );
  const nowMs = resolveNow(opts);
  let attempted = 0;
  let sent = 0;
  for (const entry of [...list]) {
    const due = entry.nextAttemptAt ? Date.parse(entry.nextAttemptAt) : NaN;
    if (Number.isFinite(due) && due > nowMs) continue;
    // Re-check the entry is still pending (earlier deliveries may have changed state).
    if (!journal.findPendingNotification(state, entry.event_id)) continue;
    // Without credentials there is nothing to attempt; keep it queued due.
    const token = process.env[config.TELEGRAM.tokenEnv];
    const chatId = process.env[config.TELEGRAM.chatIdEnv];
    if (!token || !chatId) continue;
    attempted++;
    const result = await attemptDelivery(entry, state, opts);
    if (result && result.ok === true) sent++;
  }
  return { attempted, sent };
}

function fmtPct(x) {
  return `${(x * 100).toFixed(2)}%`;
}

function fmtNum(x, d = 2) {
  return Number(x).toFixed(d);
}

async function notifySignal(signal, state) {
  const text = [
    '🐢 TURTLE SIGNAL',
    '',
    `Symbol: ${signal.symbol}`,
    `Signal: ${signal.side}`,
    `Time: ${signal.signal_time}`,
    '',
    `Donchian 20: ${fmtNum(signal.donchian_level, 4)}`,
    `N: ${fmtNum(signal.N, 4)}`,
    `Entry: NEXT OPEN`,
    `Initial Stop: ${fmtNum(signal.stop_level, 4)}`,
    '',
    `Signal ID: ${signal.signal_id}`,
    `Strategy Version: ${signal.strategy_version}`,
    '',
    '⚠️ Virtual Forward Test — no real order.',
  ].join('\n');
  return sendTelegram(text, `sig:${signal.signal_id}`, state);
}

async function notifyOpen(trade, state) {
  const text = [
    '🐢 TRADE OPENED',
    '',
    `Symbol: ${trade.symbol}`,
    `Entry: ${fmtNum(trade.entry_price, 4)}`,
    `Stop: ${fmtNum(trade.initial_stop, 4)}`,
    `Position notional: ${fmtNum(trade.position_size, 2)} USDT`,
    `Signal ID: ${trade.signal_id}`,
    `Trade ID: ${trade.trade_id}`,
    '',
    'Mode: VIRTUAL',
  ].join('\n');
  return sendTelegram(text, `open:${trade.trade_id}`, state);
}

async function notifyClose(trade, state) {
  const result = trade.net_pnl > 0 ? 'WIN' : 'LOSS';
  const text = [
    '🐢 TRADE CLOSED',
    '',
    `Symbol: ${trade.symbol}`,
    `Entry: ${fmtNum(trade.entry_price, 4)}`,
    `Exit: ${fmtNum(trade.exit_price, 4)}`,
    `Reason: ${String(trade.exit_reason).toUpperCase()}`,
    '',
    `Gross PnL: ${fmtNum(trade.gross_pnl, 2)}`,
    `Fees: ${fmtNum(trade.fees, 2)}`,
    `Slippage: ${fmtNum(trade.slippage, 2)}`,
    `Net PnL: ${fmtNum(trade.net_pnl, 2)}`,
    `Return: ${fmtPct(trade.return_pct)}`,
    `Hold: ${fmtNum(trade.holding_time, 1)} days`,
    '',
    `Result: ${result}`,
  ].join('\n');
  return sendTelegram(text, `close:${trade.trade_id}`, state);
}

async function notifyDaily(report, state) {
  const closedLines = (report.closed_today || [])
    .map((t) => `${t.symbol} → ${fmtPct(t.return_pct)}`)
    .join('\n') || '—';
  const text = [
    '🐢 TURTLE FORWARD TEST',
    '',
    `Date: ${report.date}`,
    '',
    `Signals today: ${report.signals_today}`,
    `New trades: ${report.opened_today}`,
    `Closed trades: ${report.closed_today_n}`,
    '',
    `Open positions: ${report.open_positions}`,
    '',
    'Closed:',
    closedLines,
    '',
    `Today PnL: ${fmtNum(report.today_pnl, 2)} USDT`,
    `Total PnL: ${fmtNum(report.total_pnl, 2)} USDT`,
    '',
    `Win rate: ${fmtNum(report.win_rate, 1)}%`,
    `Trades: ${report.trades}`,
    `PF: ${fmtNum(report.pf, 2)}`,
    '',
    `Max DD: ${fmtNum(report.max_dd * 100, 1)}%`,
    '',
    'Status:',
    'FORWARD TEST ACTIVE',
  ].join('\n');
  return sendTelegram(text, `daily:${report.date}`, state);
}

async function notifyDataIssue(symbol, issue, state) {
  const text = [
    '⚠️ FORWARD TEST DATA ISSUE',
    '',
    `Symbol: ${symbol}`,
    `Issue: ${issue}`,
    `Time: ${new Date().toISOString()}`,
    '',
    'Action:',
    'SIGNAL GENERATION PAUSED',
  ].join('\n');
  // Stable per-day event id so the dedupe in sendTelegram can work:
  // the same (symbol, issue) alerts at most once per UTC day instead of
  // on every forward-test run. Previously Date.now() made every call a
  // new id, so the check never deduplicated.
  const day = new Date().toISOString().slice(0, 10);
  return sendTelegram(text, `data:${symbol}:${issue}:${day}`, state);
}

module.exports = {
  sendTelegram,
  notifySignal,
  notifyOpen,
  notifyClose,
  notifyDaily,
  notifyDataIssue,
  retryPendingNotifications,
  retryDelayMs,
  isTransientStatus,
  isPermanentStatus,
  classifyFailure,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  SEND_TIMEOUT_MS,
};
