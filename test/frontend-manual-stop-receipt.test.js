import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';

const modulePath = 'public/src/modules/manual-stop.js';
const runtimeId = 'remote:remote-a:viewer-1';
const target = { scope: 'thread:wt-1', epoch: 2, viewerId: 'viewer-1', runtimeInstanceId: 'instance-a',
  sessionId: 'session-1', headGeneration: 1, turnId: 'turn-1' };

function accepted({ operationId }) {
  return { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
    operationId, target: { turnId: 'turn-1', epoch: 2 }, admission: 'accepted', cancelledInputIds: [],
  } }) };
}

test('a user retry keeps the original stop ID, but a new stop after confirmation has its own ID', async () => {
  const posts = [];
  await withP2EsmCase({ globals: { fetch: async (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url, body, key: init.headers['x-idempotency-key'] });
    if (posts.length === 1) throw new TypeError('Connection lost');
    return accepted(body);
  } } }, async c => {
    const { stopObservedTurn } = await c.load(modulePath);
    await assert.rejects(stopObservedTurn(runtimeId, target), { unconfirmed: true });
    await stopObservedTurn(runtimeId, { ...target });
    const original = posts[0];
    assert.equal(original.url, '/api/agents/remote%3Aremote-a%3Aviewer-1/manual-stop');
    assert.deepEqual(original.body.target, target);
    assert.equal(original.body.query, false);
    assert.equal(original.body.operationId, original.key);
    assert.deepEqual(posts, [original, original]);

    await stopObservedTurn(runtimeId, target);
    assert.equal(posts.length, 3);
    assert.notEqual(posts[2].key, original.key, 'a confirmed stop must not absorb the next independent stop');
    assert.deepEqual(posts[2].body, { ...original.body, operationId: posts[2].key });
  });
});

test('a stop that cannot be saved for recovery is not sent', async () => {
  const posts = [];
  await withP2EsmCase({ globals: { fetch: async (...args) => { posts.push(args); } } }, async c => {
    c.window.sessionStorage.setItem = () => { throw new Error('Storage unavailable'); };
    const { stopObservedTurn } = await c.load(modulePath);
    await assert.rejects(stopObservedTurn(runtimeId, target), /未发送|Nothing was sent/);
    assert.deepEqual(posts, []);
  });
});

test('a confirmed stop clears cancelled optimistic queue anchors and refreshes thread projections', async () => {
  const forgotten = [];
  const threadRefreshes = [];
  let immediatePolls = 0;
  await withP2EsmCase({ globals: { fetch: async (url, init) => {
    const body = JSON.parse(init.body);
    return { ok: true, status: 200, json: async () => ({ ok: true, receipt: {
      operationId: body.operationId, target: { turnId: 'turn-1', epoch: 2 }, admission: 'accepted',
      cancelledInputIds: ['queued-1', 'queued-2'],
    } }) };
  } } }, async c => {
    c.window.ClawFW = {
      SseClient: { forgetQueuedOptimistic: ids => { forgotten.push(ids); return true; } },
      requestImmediatePoll: () => { immediatePolls += 1; },
    };
    c.window.refreshThreads = force => { threadRefreshes.push(force); };
    const { stopObservedTurn } = await c.load(modulePath);
    const receipt = await stopObservedTurn(runtimeId, target);
    assert.deepEqual(receipt.cancelledInputIds, ['queued-1', 'queued-2']);
    assert.deepEqual(forgotten, [['queued-1', 'queued-2']]);
    assert.deepEqual(threadRefreshes, [true]);
    assert.equal(immediatePolls, 1);
  });
});
