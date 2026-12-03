import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fc from 'fast-check';
import { createManualStopService } from '../server/manual-stop-service.js';
import { deliverUserInput } from '../server/thread-control/input-gateway.js';
import { startRuntimeViewer } from './helpers/runtime-viewer.js';

const agentId = 'agent-input-replay';
const sessionId = 'session-input-replay';
const runtime = { agentId: 'workspace', selectedSessionId: sessionId, viewerAgentId: agentId };
const key = 'browser-submission';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'input-replay-'));
  let host = createManualStopService(dir);
  const { viewer, env } = await startRuntimeViewer(dir, {}, {
    resolveHostInputMailbox: (...args) => host.mailbox(...args),
    readHostInputSubmission: (...args) => host.readSessionSubmission(...args),
  });
  const wire = connect(env.AGENTDEV_UDS_PATH);
  t.after(async () => {
    wire.destroy();
    await viewer.stop();
    host.close();
    await rm(dir, { recursive: true, force: true });
  });
  await once(wire, 'connect');
  let binding = host.bind(runtime, 'instance-one');
  function register(choices = false) {
    const viewerId = binding.viewerId;
    return new Promise(resolve => {
      const unsubscribe = viewer.onSessionEvent(event => {
        if (event.kind !== 'connection' || !event.connected || event.agentId !== viewerId) return;
        unsubscribe();
        resolve();
      });
      wire.write(`${JSON.stringify({ type: 'register-agent', agentId: viewerId, name: 'Replay fixture',
        runtimeInstanceId: binding.runtimeInstanceId, workSessionId: binding.sessionId,
        ...(choices ? { activeInputRequest: { mode: 'choices', requestId: 'choice', questions: [], timestamp: Date.now() } } : {}),
      })}\n`);
    });
  }
  await register();
  return {
    register,
    send: (text, idempotencyKey = key, target = {}) => deliverUserInput({ viewerAgentId: binding.viewerId, sessionId,
      text, idempotencyKey, source: 'chat-composer', ...target }, {
      integration: null,
      fetchImpl: (url, init) => fetch(`http://127.0.0.1:${env.AGENTDEV_VIEWER_PORT}${new URL(url).pathname}`, init),
    }),
    queue: () => viewer.getQueuedInputsSnapshot(binding.viewerId),
    consume() {
      const turnId = 'consume-turn';
      const box = host.mailbox(binding.viewerId, { runtimeInstanceId: binding.runtimeInstanceId, workSessionId: binding.sessionId });
      const input = box.claim({ runtimeInstanceId: binding.runtimeInstanceId, turnId, idle: true });
      assert.ok(input);
      assert.equal(host.execution({ ...binding, action: 'permit', turnId, segment: 1 }), 'permitted');
      assert.equal(box.confirm(input.inputLease), true);
    },
    stop() {
      const turnId = 'live-turn';
      assert.equal(host.execution({ ...binding, action: 'permit', turnId, segment: 1 }), 'permitted');
      return host.submit(agentId, 'manual-stop', { ...binding, turnId });
    },
    async reopen(choices = false) {
      host.close();
      host = createManualStopService(dir);
      binding = host.bind({ ...runtime, viewerAgentId: `${agentId}-replacement` }, 'instance-two');
      await register(choices);
    },
  };
}

test('same submission keeps its input identity; equal text with a new key remains a new input', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await fc.assert(fc.asyncProperty(fc.string({ minLength: 1, maxLength: 48 }), fc.integer({ min: 2, max: 4 }), async (text, copies) => {
    const before = f.queue().length;
    const scope = `case-${before}`;
    const receipts = await Promise.all(Array.from({ length: copies }, () => f.send(text, scope)));
    assert.ok(receipts[0].id);
    assert.equal(new Set(receipts.map(receipt => receipt.id)).size, 1);
    assert.equal(f.queue().length, before + 1);
    const distinct = await f.send(text, `${scope}-new`);
    assert.notEqual(distinct.id, receipts[0].id);
    assert.equal(f.queue().length, before + 2);
  }), { seed: 65, numRuns: 12 });
  const queuedIds = f.queue().map(input => input.id);
  const stopped = f.stop();
  assert.equal(stopped.cutoff, queuedIds.length);
  assert.deepEqual(stopped.cancelledInputIds, queuedIds);
});

test('after lost acknowledgement, stop and reopen, a choice lease cannot hide the cancelled submission', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await f.send('pending');
  const [original] = f.queue();
  assert.ok(original?.id);
  assert.deepEqual(f.stop().cancelledInputIds, [original.id]);
  await f.reopen(true);
  const cancelled = { status: 409, code: 'command_cancelled', inputId: original.id, retryable: false };
  await assert.rejects(f.send('pending'), cancelled);
  await assert.rejects(f.send('pending', key, { viewerAgentId: agentId }), cancelled);
  await assert.rejects(f.send('changed'), { status: 409, code: 'input_conflict', retryable: false });
  await assert.rejects(f.send('pending', 'new-key'), { status: 409, code: 'input_mode_conflict' });
  assert.deepEqual(f.queue(), []);
  await f.register();
  await assert.rejects(f.send('pending', 'new-key', { viewerAgentId: agentId }), { status: 409, code: 'runtime_not_accepting_input' });
  await assert.rejects(f.send('pending', key, { sessionId: 'different-session' }), { status: 409, code: 'runtime_not_accepting_input' });
  assert.deepEqual(f.queue(), []);
  assert.notEqual((await f.send('pending', 'new-key')).id, original.id);
});

test('replaying a consumed submission reports the original input without queuing it again', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  const first = await f.send('consume this');
  f.consume();
  await f.reopen();
  const receipt = await f.send('consume this', key, { viewerAgentId: agentId });
  assert.deepEqual([receipt.delivery, receipt.id, receipt.duplicate], ['consumed', first.id, true]);
  assert.deepEqual(f.queue(), []);
});
