'use strict';
/**
 * Engine #4 Telegram outbox — no live sends. Mocked fetch, isolated audit/state.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'engine4-outbox-test-'));
process.env.ENGINE4_MODE = 'REPLAY';
process.env.TELEGRAM_BOT_TOKEN = 'test-token';
process.env.TELEGRAM_CHAT_ID = '123';

const config = require('../../engine/engine4/config');
for (const k of Object.keys(config.PATHS)) {
  if (k === 'root') config.PATHS.root = tmpRoot;
  else config.PATHS[k] = path.join(tmpRoot, k);
}

const journal = require('../../engine/engine4/journal');
const notifications = require('../../engine/engine4/notifications');

function makeState() {
  const s = journal.defaultState();
  return s;
}

function mockRes({ ok, status, body }) {
  return { ok, status, json: async () => body };
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('✓', name);
  } catch (e) {
    console.error('✗', name);
    console.error(e);
    process.exitCode = 1;
    throw e;
  }
}

(async () => {
  await test('success: strict ok marks seen and clears pending', async () => {
    const state = makeState();
    let calls = 0;
    const result = await notifications.sendTelegram('hello', 'test:1', state, {
      fetch: async (url, opts) => { calls++; assert.ok(opts.signal, 'timeout signal expected'); return mockRes({ ok: true, status: 200, body: { ok: true, result: {} } }); },
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls, 1);
    assert.ok(state.notified_event_ids.includes('test:1'));
    assert.strictEqual(state.pending_notifications.length, 0);
  });

  await test('body.ok:false with HTTP ok is permanent, not retried forever', async () => {
    const state = makeState();
    const r1 = await notifications.sendTelegram('x', 'test:2', state, {
      fetch: async () => mockRes({ ok: true, status: 200, body: { ok: false, description: 'bad request' } }),
    });
    assert.strictEqual(r1.permanent, true);
    assert.strictEqual(state.pending_notifications.length, 0);
    // Second call must be duplicate (seen), not a requeue/fetch loop.
    let calls = 0;
    const r2 = await notifications.sendTelegram('x', 'test:2', state, {
      fetch: async () => { calls++; return mockRes({ ok: true, status: 200, body: { ok: true } }); },
    });
    assert.strictEqual(r2.skipped, true);
    assert.strictEqual(calls, 0);
  });

  await test('HTTP 429 transient stays pending with backoff', async () => {
    const state = makeState();
    const r = await notifications.sendTelegram('x', 'test:429', state, {
      fetch: async () => mockRes({ ok: false, status: 429, body: { ok: false } }),
    });
    assert.strictEqual(r.transient, true);
    assert.strictEqual(state.pending_notifications.length, 1);
    assert.strictEqual(state.pending_notifications[0].attempts, 1);
    assert.ok(state.pending_notifications[0].nextAttemptAt);
    assert.ok(!state.notified_event_ids.includes('test:429'));
  });

  await test('HTTP 500 transient stays pending', async () => {
    const state = makeState();
    const r = await notifications.sendTelegram('x', 'test:500', state, {
      fetch: async () => mockRes({ ok: false, status: 500, body: {} }),
    });
    assert.strictEqual(r.transient, true);
    assert.strictEqual(state.pending_notifications.length, 1);
  });

  await test('HTTP 400 permanent removes pending and stops loop', async () => {
    const state = makeState();
    const r = await notifications.sendTelegram('x', 'test:400', state, {
      fetch: async () => mockRes({ ok: false, status: 400, body: { ok: false } }),
    });
    assert.strictEqual(r.permanent, true);
    assert.strictEqual(state.pending_notifications.length, 0);
    assert.ok(state.notified_event_ids.includes('test:400'));
  });

  await test('network timeout throw is transient', async () => {
    const state = makeState();
    const r = await notifications.sendTelegram('x', 'test:timeout', state, {
      fetch: async () => { throw new Error('The operation was aborted due to timeout'); },
    });
    assert.strictEqual(r.transient, true);
    assert.strictEqual(state.pending_notifications.length, 1);
    assert.ok(!state.notified_event_ids.includes('test:timeout'));
  });

  await test('no credentials queues pending without marking seen', async () => {
    const savedToken = process.env.TELEGRAM_BOT_TOKEN;
    const savedChat = process.env.TELEGRAM_CHAT_ID;
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    try {
      const state = makeState();
      let calls = 0;
      const r = await notifications.sendTelegram('x', 'test:nocred', state, {
        fetch: async () => { calls++; return mockRes({ ok: true, status: 200, body: { ok: true } }); },
      });
      assert.strictEqual(calls, 0);
      assert.strictEqual(r.queued, true);
      assert.strictEqual(state.pending_notifications.length, 1);
      assert.ok(!state.notified_event_ids.includes('test:nocred'));
    } finally {
      if (savedToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = savedToken;
      if (savedChat !== undefined) process.env.TELEGRAM_CHAT_ID = savedChat;
    }
  });

  await test('duplicate pending is not sent twice', async () => {
    const state = makeState();
    let calls = 0;
    const fetch429 = async () => { calls++; return mockRes({ ok: false, status: 429, body: { ok: false } }); };
    await notifications.sendTelegram('x', 'test:dup', state, { fetch: fetch429 });
    const r2 = await notifications.sendTelegram('x', 'test:dup', state, { fetch: fetch429 });
    assert.strictEqual(r2.skipped, true);
    assert.strictEqual(r2.reason, 'pending_duplicate');
    assert.strictEqual(calls, 1);
    assert.strictEqual(state.pending_notifications.length, 1);
  });

  await test('duplicate seen is not sent', async () => {
    const state = makeState();
    let calls = 0;
    const f = async () => { calls++; return mockRes({ ok: true, status: 200, body: { ok: true } }); };
    await notifications.sendTelegram('x', 'test:seen', state, { fetch: f });
    const r2 = await notifications.sendTelegram('x', 'test:seen', state, { fetch: f });
    assert.strictEqual(r2.skipped, true);
    assert.strictEqual(r2.reason, 'duplicate');
    assert.strictEqual(calls, 1);
  });

  await test('retry sends due entry and clears it', async () => {
    const state = makeState();
    const past = new Date(Date.now() - 1000).toISOString();
    state.pending_notifications.push({ event_id: 'retry:due', text: 'due text', status: 'pending', attempts: 0, lastAttemptAt: null, nextAttemptAt: past, createdAt: new Date().toISOString() });
    let calls = 0;
    const out = await notifications.retryPendingNotifications(state, { now: Date.now(), fetch: async () => { calls++; return mockRes({ ok: true, status: 200, body: { ok: true } }); } });
    assert.strictEqual(calls, 1);
    assert.strictEqual(out.sent, 1);
    assert.strictEqual(state.pending_notifications.length, 0);
    assert.ok(state.notified_event_ids.includes('retry:due'));
  });

  await test('retry skips not-yet-due entry', async () => {
    const state = makeState();
    const future = new Date(Date.now() + 60 * 1000).toISOString();
    state.pending_notifications.push({ event_id: 'retry:notdue', text: 'later', status: 'pending', attempts: 1, lastAttemptAt: new Date().toISOString(), nextAttemptAt: future, createdAt: new Date().toISOString() });
    let calls = 0;
    const out = await notifications.retryPendingNotifications(state, { now: Date.now(), fetch: async () => { calls++; return mockRes({ ok: true, status: 200, body: { ok: true } }); } });
    assert.strictEqual(calls, 0);
    assert.strictEqual(out.attempted, 0);
    assert.strictEqual(state.pending_notifications.length, 1);
  });

  await test('old state without pending_notifications is accepted', async () => {
    const state = makeState();
    delete state.pending_notifications;
    // validateState must accept legacy shape
    assert.strictEqual(journal.validateState(state), true);
    const r = await notifications.sendTelegram('x', 'test:legacy', state, {
      fetch: async () => mockRes({ ok: true, status: 200, body: { ok: true } }),
    });
    assert.strictEqual(r.ok, true);
    assert.ok(Array.isArray(state.pending_notifications));
  });

  await test('pending is persisted (save called) before fetch', async () => {
    const state = makeState();
    const saved = [];
    const saveSpy = (s) => { saved.push(JSON.parse(JSON.stringify(s.pending_notifications || []))); };
    await notifications.sendTelegram('x', 'test:save-first', state, {
      save: saveSpy,
      fetch: async () => {
        // At fetch time the first save must already contain the event.
        assert.ok(saved.length >= 1, 'save must precede fetch');
        assert.ok(saved[0].some((e) => e.event_id === 'test:save-first'));
        return mockRes({ ok: true, status: 200, body: { ok: true } });
      },
    });
  });

  await test('retryDelay is exponential with cap', async () => {
    assert.strictEqual(notifications.retryDelayMs(1), 60 * 1000);
    assert.strictEqual(notifications.retryDelayMs(2), 120 * 1000);
    assert.strictEqual(notifications.retryDelayMs(100), 6 * 60 * 60 * 1000);
  });

  console.log(`\nEngine4 outbox tests passed: ${passed}`);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
