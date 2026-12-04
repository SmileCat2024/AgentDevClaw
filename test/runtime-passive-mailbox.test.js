/**
 * Tests for the passive mailbox loop (scripts/runtime-passive-mailbox.js).
 *
 * Regression coverage for the "delivered but never consumed" bug: agents
 * without UserInputFeature never open an input lease, so external user-turns
 * land in ViewerWorker's mailbox with no idle consumer. The loop must
 * dequeue idle-time mailbox messages into the CallArbiter, transparently
 * forwarding source identity.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPassiveMailboxLoop } from '../scripts/runtime-passive-mailbox.js';
import { CallArbiter } from '../server/call-arbiter.js';

function jsonResponse(body, ok = true) {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
  };
}

function createMockArbiter({
  status = 'idle',
  enqueueResult = { id: 'arb-1', status: 'queued' },
  completionDelayMs = 0,
} = {}) {
  const calls = { enqueued: [], waits: [], statusQueries: 0 };
  let statusOverride = status;
  return {
    calls,
    setStatus(next) { statusOverride = next; },
    getStatus() {
      calls.statusQueries++;
      return { status: statusOverride, queueLength: 0, activeEnvelopeId: null };
    },
    enqueue(envelope) {
      calls.enqueued.push(envelope);
      return { ...enqueueResult, ...envelope, id: `arb-${calls.enqueued.length}` };
    },
    async waitForCompletion(id) {
      calls.waits.push(id);
      if (completionDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, completionDelayMs));
      }
    },
  };
}

function createHarness({ fetchImpl, arbiter, runtimeIdentity, context, pollIntervalMsOverride } = {}) {
  let disposed = false;
  const ctx = {
    agent: {
      agentId: 'viewer-agent-1',
      ...(runtimeIdentity ? { getRuntimeInputIdentity: () => runtimeIdentity } : {}),
      ...(context ? { getContext: () => context } : {}),
    },
    callArbiter: arbiter,
    isDisposed: () => disposed,
    pollIntervalMs: pollIntervalMsOverride ?? 1,
    viewerPort: '2026',
    ...(fetchImpl ? { fetchImpl } : {}),
  };
  const loop = createPassiveMailboxLoop(ctx);
  return {
    loop,
    dispose() { disposed = true; },
    ctx,
  };
}

// Wait until predicate() returns truthy or timeout (ms) elapses.
async function until(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return predicate();
}

describe('createPassiveMailboxLoop', () => {
  it('dequeues an idle-time mailbox message and enqueues it with original source identity', async () => {
    const dequeueUrls = [];
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async (url) => {
        dequeueUrls.push(String(url));
        return jsonResponse({ input: { text: 'ticket-002 指令', source: 'thread', sourceRef: 'cmd-f76896b3' } });
      },
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.enqueued.length === 1 && arbiter.calls.waits.length === 1));
    assert.match(dequeueUrls[0], /\/api\/agents\/viewer-agent-1\/dequeue-input$/);
    assert.equal(arbiter.calls.enqueued[0].source, 'thread');
    assert.equal(arbiter.calls.enqueued[0].sourceRef, 'cmd-f76896b3');
    assert.equal(arbiter.calls.enqueued[0].text, 'ticket-002 指令');

    harness.dispose();
    await running;
  });

  it('claims a durable thread command and acknowledges only through the Agent receipt callback', async () => {
    const receipt = {
      commandId: 'cmd-17', threadId: 'thread-3', headGeneration: 4,
      leaseId: 'lease-8', sessionId: 'session-9', runtimeInstanceId: 'runtime-2',
    };
    const requests = [];
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      runtimeIdentity: { threadId: 'thread-3', headGeneration: 4 },
      fetchImpl: async (url, init) => {
        requests.push({ url: String(url), init });
        if (String(url).endsWith('/command-input/claim')) {
          return jsonResponse({ input: { text: 'resume task', source: 'thread', sourceRef: 'cmd-17', commandIdentity: { commandId: 'cmd-17', threadId: 'thread-3', headGeneration: 4 }, inputLease: receipt } });
        }
        if (String(url).endsWith('/command-input/ack')) return jsonResponse({ acknowledged: true });
        throw new Error(`Unexpected endpoint: ${url}`);
      },
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
    const envelope = arbiter.calls.enqueued[0];
    assert.deepEqual(envelope.inputReceipt, receipt);
    assert.equal(typeof envelope.acknowledgeInputReceipt, 'function');
    assert.equal(requests.length, 1, 'claim must not ack before the Agent has saved its snapshot');
    await envelope.acknowledgeInputReceipt(receipt);
    assert.match(requests[1].url, /command-input\/ack$/);
    assert.deepEqual(JSON.parse(requests[1].init.body), { receipt });

    harness.dispose();
    await running;
  });

  it('falls back to source "queued-input" when the mailbox item has no source', async () => {
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async () => jsonResponse({ input: { text: 'plain message' }, remaining: 0 }),
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
    assert.equal(arbiter.calls.enqueued[0].source, 'queued-input');
    assert.equal('sourceRef' in arbiter.calls.enqueued[0], false);

    harness.dispose();
    await running;
  });

  it('forwards the reminder kind of mailbox items to the arbiter envelope', async () => {
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async () => jsonResponse({
        input: { text: '[后台任务 bg-1 已完成]', kind: 'reminder', source: 'shell', sourceRef: 'bg-1' },
      }),
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
    assert.equal(arbiter.calls.enqueued[0].kind, 'reminder');
    assert.equal(arbiter.calls.enqueued[0].source, 'shell');

    harness.dispose();
    await running;
  });

  it('forwards the owner turn ids of a mailbox reminder to the arbiter envelope', async () => {
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async () => jsonResponse({
        input: { text: '[后台任务 bg-1 已完成]', kind: 'reminder', source: 'shell',
          ownerTurnIds: ['turn-1', 42] },
      }),
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
    assert.deepEqual(arbiter.calls.enqueued[0].ownerTurnIds, ['turn-1'],
      'owner turn ids travel with the reminder; non-strings are dropped');

    harness.dispose();
    await running;
  });

  it('does not attach owner turn ids to an ordinary user input', async () => {
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async () => jsonResponse({ input: { text: 'hello', ownerTurnIds: ['turn-1'] } }),
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
    assert.equal('ownerTurnIds' in arbiter.calls.enqueued[0], false,
      'turn ownership only applies to reminders');

    harness.dispose();
    await running;
  });

  it('does not dequeue while the arbiter is busy', async () => {
    const arbiter = createMockArbiter({ status: 'running' });
    const fetchCalls = [];
    const harness = createHarness({
      arbiter,
      fetchImpl: async () => {
        fetchCalls.push(1);
        return jsonResponse({ input: { text: 'should not be consumed' } });
      },
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.statusQueries >= 3));
    assert.equal(fetchCalls.length, 0, 'busy arbiter must not trigger dequeues');

    harness.dispose();
    await running;
  });

  it('consumes serially: no further dequeue until the previous envelope settles', async () => {
    let releaseEnvelope;
    const gate = new Promise((resolve) => { releaseEnvelope = resolve; });
    const arbiter = createMockArbiter();
    arbiter.waitForCompletion = async (id) => {
      arbiter.calls.waits.push(id);
      await gate; // hold the envelope open
    };
    let mailbox = [{ text: 'first' }, { text: 'second' }];
    const harness = createHarness({
      arbiter,
      fetchImpl: async () => jsonResponse({ input: mailbox.shift() ?? null, remaining: mailbox.length }),
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.waits.length === 1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(arbiter.calls.enqueued.length, 1, 'must not dequeue the next message while waiting');

    releaseEnvelope();
    assert.ok(await until(() => arbiter.calls.enqueued.length === 2));

    harness.dispose();
    await running;
  });

  it('keeps polling after transient fetch failures and skips empty mailboxes', async () => {
    const arbiter = createMockArbiter();
    let attempt = 0;
    const harness = createHarness({
      arbiter,
      fetchImpl: async () => {
        attempt++;
        if (attempt === 1) throw new Error('ECONNREFUSED');
        if (attempt === 2) return jsonResponse(null, false); // HTTP 500
        if (attempt === 3) return jsonResponse({ input: null });
        return jsonResponse({ input: { text: 'recovered', source: 'cli' } });
      },
    });
    const running = harness.loop.run();

    assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
    assert.equal(arbiter.calls.enqueued[0].text, 'recovered');
    assert.equal(attempt, 4);

    harness.dispose();
    await running;
  });

  it('exits promptly once the session is disposed', async () => {
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async () => jsonResponse({ input: { text: 'late' } }),
    });
    const running = harness.loop.run();
    harness.dispose();
    await running; // resolves without consuming anything

    assert.equal(arbiter.calls.enqueued.length, 0);
    assert.equal(arbiter.calls.statusQueries, 0);
  });

  it('skips iterations while agent or arbiter are not yet attached', async () => {
    const arbiter = createMockArbiter();
    const fetchCalls = [];
    const ctx = {
      agent: null,
      callArbiter: arbiter,
      isDisposed: () => false,
      pollIntervalMs: 1,
      viewerPort: '2026',
      fetchImpl: async () => {
        fetchCalls.push(1);
        return jsonResponse({ input: { text: 'x' } });
      },
    };
    const loop = createPassiveMailboxLoop(ctx);
    const running = loop.run();

    assert.ok(await until(() => arbiter.calls.statusQueries === 0 && fetchCalls.length === 0 && Date.now() > 0));
    // status is never queried because agentId is missing → no fetch, no crash
    assert.equal(arbiter.calls.statusQueries, 0);

    ctx.agent = { agentId: 'viewer-agent-late' };
    assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
    ctx.isDisposed = () => true;
    await running;
  });
});

describe('createPassiveMailboxLoop poke (queued-input-available signal)', () => {
  it('poke wakes the loop before the poll interval elapses', async () => {
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      // 远大于观察窗口的轮询间隔：没有 poke 时，观察窗口内不应有任何消费
      pollIntervalMsOverride: 60_000,
      fetchImpl: async () => jsonResponse({ input: { text: 'poke-consumed', source: 'thread' } }),
    });
    const running = harness.loop.run();
    try {
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(arbiter.calls.enqueued.length, 0, 'long poll interval must hold the loop dormant');

      harness.loop.poke();
      assert.ok(
        await until(() => arbiter.calls.enqueued.length === 1, 500),
        'poke must trigger immediate consumption instead of waiting out the interval',
      );
      assert.equal(arbiter.calls.enqueued[0].text, 'poke-consumed');
    } finally {
      // dispose 后循环可能仍挂在长间隔等待里：poke 唤醒它让 isDisposed 检查生效
      harness.dispose();
      harness.loop.poke();
      await running;
    }
  });

  it('poke while an envelope is settling is a harmless no-op (serial consumption preserved)', async () => {
    let releaseEnvelope;
    const gate = new Promise((resolve) => { releaseEnvelope = resolve; });
    const arbiter = createMockArbiter();
    arbiter.waitForCompletion = async (id) => {
      arbiter.calls.waits.push(id);
      await gate;
    };
    let mailbox = [{ text: 'first' }];
    let fetchCount = 0;
    const harness = createHarness({
      arbiter,
      pollIntervalMsOverride: 60_000,
      fetchImpl: async () => {
        fetchCount++;
        return jsonResponse({ input: mailbox.shift() ?? null, remaining: mailbox.length });
      },
    });
    const running = harness.loop.run();
    try {
      // 第一轮靠 poke 触发；envelope 挂起期间连发 poke 不得引发并发 claim
      harness.loop.poke();
      assert.ok(await until(() => arbiter.calls.waits.length === 1, 500));
      for (let i = 0; i < 5; i++) harness.loop.poke();
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(fetchCount, 1, 'busy loop must not claim again while the envelope is settling');

      releaseEnvelope();
      // 让 waitForCompletion 的微任务链走完（循环回到间隔等待态、_wake 重新
      // 武装）再发信号——poke 契约只保证等待态内唤醒；落在结算窗口的信号
      // 属于设计允许的丢失（轮询兜底），本用例不制造该竞态。
      await new Promise((resolve) => setTimeout(resolve, 10));
      harness.loop.poke();
      assert.ok(await until(() => fetchCount === 2, 500));
      assert.equal(mailbox.length, 0, 'second claim finds the mailbox empty (input: null) and moves on');
    } finally {
      harness.dispose();
      harness.loop.poke();
      await running;
    }
  });

  it('keeps the signal while the arbiter is busy and consumes as soon as it turns idle', async () => {
    // 真实交互场景：用户看到「空闲」时，CallArbiter 可能仍在上一轮收尾。
    // 若这时的信号被作废，指令要等满一个轮询周期（1s）才被看见。
    const arbiter = createMockArbiter({ status: 'running' });
    const harness = createHarness({
      arbiter,
      pollIntervalMsOverride: 60_000, // 常规间隔远大于观察窗：只有短间隔重试能命中
      fetchImpl: async () => jsonResponse({ input: { text: 'after-busy' } }),
    });
    const running = harness.loop.run();
    try {
      harness.loop.poke();
      // 忙期间即便反复唤醒也不得 claim（串行/idle-only 契约不变）
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(arbiter.calls.enqueued.length, 0, 'busy arbiter must not be preempted');
      assert.equal(arbiter.calls.statusQueries > 0, true, 'loop keeps re-checking while the signal is held');

      arbiter.setStatus('idle');
      assert.ok(
        await until(() => arbiter.calls.enqueued.length === 1, 600),
        'signal must survive the busy window and consume right after the arbiter turns idle',
      );
      assert.equal(arbiter.calls.enqueued[0].text, 'after-busy');
    } finally {
      harness.dispose();
      harness.loop.poke();
      await running;
    }
  });

  it('drops the held signal once the mailbox is empty (no lingering fast polling)', async () => {
    const arbiter = createMockArbiter();
    let fetchCount = 0;
    const harness = createHarness({
      arbiter,
      pollIntervalMsOverride: 60_000,
      fetchImpl: async () => {
        fetchCount++;
        return jsonResponse({ input: null }); // 队列已空
      },
    });
    const running = harness.loop.run();
    try {
      harness.loop.poke();
      assert.ok(await until(() => fetchCount >= 1, 500));
      const afterFirst = fetchCount;
      // 队列空即清除信号：不再以短间隔续转，退回常规间隔（此值远大于观察窗）
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(fetchCount, afterFirst, 'empty mailbox must stop the fast retry loop');
    } finally {
      harness.dispose();
      harness.loop.poke();
      await running;
    }
  });
});

describe('passive mailbox delivery into CallArbiter', () => {
  it('runs a queued background completion while the prior call save effect is still pending', async () => {
    let releaseSave;
    const saveBarrier = new Promise((resolve) => { releaseSave = resolve; });
    let firstSaveStarted;
    const firstSaveStartedPromise = new Promise((resolve) => { firstSaveStarted = resolve; });
    const calls = [];
    // Arbiter's safety-net uses process-global fetch; leave its agentId unset so
    // this test stays isolated from any real ViewerWorker on the developer machine.
    const agent = {
      async onCall(text, _images, _activations, _metadata, options) {
        calls.push({ text, options });
        return '';
      },
    };
    const mailboxAgent = { agentId: 'viewer-agent-1' };
    const arbiter = new CallArbiter(agent);
    arbiter.on('callFinished', async (envelope) => {
      if (envelope.text !== 'initial request') return;
      firstSaveStarted();
      await saveBarrier;
    });

    const first = arbiter.enqueue({ source: 'chat-composer', text: 'initial request' });
    const firstDone = arbiter.waitForCompletion(first.id);
    await firstSaveStartedPromise;

    let disposed = false;
    const mailbox = [];
    let dequeueAttempts = 0;
    const loop = createPassiveMailboxLoop({
      agent: mailboxAgent,
      callArbiter: arbiter,
      isDisposed: () => disposed,
      pollIntervalMs: 60_000,
      viewerPort: '2026',
      fetchImpl: async () => {
        dequeueAttempts++;
        return jsonResponse({ input: mailbox.shift() ?? null });
      },
    });
    const running = loop.run();

    try {
      mailbox.push({
        text: '[后台任务 bg-1 已完成] 测试结果',
        kind: 'reminder',
        source: 'shell',
        sourceRef: 'bg-1',
      });
      loop.poke();
      assert.ok(await until(() => calls.length === 2),
        'the mailbox completion must start without waiting for the save effect');
      assert.ok(dequeueAttempts > 0, 'the mailbox loop must actually consume the completion');
      assert.equal(mailbox.length, 0, 'the consumed completion must leave the mailbox');
      assert.equal(arbiter.getStatus().status, 'idle',
        'the arbiter must return idle even while the save effect is pending');
      assert.deepEqual(calls, [
        { text: 'initial request', options: { source: 'chat-composer' } },
        {
          text: '[后台任务 bg-1 已完成] 测试结果',
          options: { kind: 'reminder', source: 'shell', sourceRef: 'bg-1' },
        },
      ], 'the delivered completion must reach Agent.onCall with its reminder identity intact');

      releaseSave();
      await firstDone;
    } finally {
      releaseSave();
      disposed = true;
      loop.poke();
      await running;
    }
  });
});

describe('createPassiveMailboxLoop viewer HTTP face addressing (ADR-0037 decision 3)', () => {
  const savedOrigin = process.env.AGENTDEV_VIEWER_ORIGIN;
  const savedToken = process.env.PROTOCLAW_INTERNAL_TOKEN;

  async function restoreEnv() {
    if (savedOrigin === undefined) delete process.env.AGENTDEV_VIEWER_ORIGIN;
    else process.env.AGENTDEV_VIEWER_ORIGIN = savedOrigin;
    if (savedToken === undefined) delete process.env.PROTOCLAW_INTERNAL_TOKEN;
    else process.env.PROTOCLAW_INTERNAL_TOKEN = savedToken;
  }

  it('dequeues from AGENTDEV_VIEWER_ORIGIN when the env is injected (deployment override)', async () => {
    process.env.AGENTDEV_VIEWER_ORIGIN = 'http://192.0.2.10:2526';
    delete process.env.PROTOCLAW_INTERNAL_TOKEN;
    const dequeueUrls = [];
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async (url) => {
        dequeueUrls.push(String(url));
        return jsonResponse({ input: { text: 'via-origin' } });
      },
    });
    const running = harness.loop.run();

    try {
      assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
      assert.ok(
        dequeueUrls[0].startsWith('http://192.0.2.10:2526/api/agents/'),
        `dequeue must target the injected origin, got: ${dequeueUrls[0]}`,
      );
    } finally {
      harness.dispose();
      await running;
      await restoreEnv();
    }
  });

  it('explicit ctx.viewerOrigin wins over the env (test injection precedence)', async () => {
    process.env.AGENTDEV_VIEWER_ORIGIN = 'http://192.0.2.10:2526';
    delete process.env.PROTOCLAW_INTERNAL_TOKEN;
    const dequeueUrls = [];
    const arbiter = createMockArbiter();
    // viewerOrigin 在工厂调用时求值，必须在构造 ctx 时就位
    let disposed = false;
    const loop = createPassiveMailboxLoop({
      agent: { agentId: 'viewer-agent-1' },
      callArbiter: arbiter,
      isDisposed: () => disposed,
      pollIntervalMs: 1,
      viewerOrigin: 'http://198.51.100.7:3026',
      fetchImpl: async (url) => {
        dequeueUrls.push(String(url));
        return jsonResponse({ input: { text: 'via-ctx-origin' } });
      },
    });
    const running = loop.run();

    try {
      assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
      assert.ok(dequeueUrls[0].startsWith('http://198.51.100.7:3026/api/agents/'));
    } finally {
      disposed = true;
      await running;
      await restoreEnv();
    }
  });

  it('sends Bearer from PROTOCLAW_INTERNAL_TOKEN when present, omits otherwise', async () => {
    process.env.AGENTDEV_VIEWER_ORIGIN = 'http://192.0.2.10:2526';
    process.env.PROTOCLAW_INTERNAL_TOKEN = 'tok-mailbox-internal';
    const seenHeaders = [];
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async (url, init) => {
        seenHeaders.push(init?.headers);
        return jsonResponse({ input: { text: 'auth-check' } });
      },
    });
    const running = harness.loop.run();

    try {
      assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
      assert.equal(seenHeaders.length, 1);
      assert.equal(seenHeaders[0].Authorization, 'Bearer tok-mailbox-internal');
      assert.equal(seenHeaders[0]['Content-Type'], 'application/json');
    } finally {
      harness.dispose();
      await running;
      await restoreEnv();
    }
  });

  it('omits the Authorization header when no internal token is set', async () => {
    process.env.AGENTDEV_VIEWER_ORIGIN = 'http://192.0.2.10:2526';
    delete process.env.PROTOCLAW_INTERNAL_TOKEN;
    const seenHeaders = [];
    const arbiter = createMockArbiter();
    const harness = createHarness({
      arbiter,
      fetchImpl: async (url, init) => {
        seenHeaders.push(init?.headers);
        return jsonResponse({ input: { text: 'no-auth-check' } });
      },
    });
    const running = harness.loop.run();

    try {
      assert.ok(await until(() => arbiter.calls.enqueued.length === 1));
      assert.equal(seenHeaders.length, 1);
      assert.equal('Authorization' in seenHeaders[0], false);
    } finally {
      harness.dispose();
      await running;
      await restoreEnv();
    }
  });
});
