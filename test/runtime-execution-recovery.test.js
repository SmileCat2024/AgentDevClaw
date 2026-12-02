import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Agent, DebugHub, createToolProgress, emitNotification } from '@agentdevjs/core';
import { CallArbiter } from '../server/call-arbiter.js';
import { startRuntimeViewer } from './helpers/runtime-viewer.js';

function waitForStatus(viewer, predicate) {
  return new Promise((resolve, reject) => {
    const dispose = viewer.onSessionEvent(event => {
      const status = viewer.getNotificationSnapshot(event.agentId);
      if (status && predicate(status)) {
        clearTimeout(timer);
        dispose();
        resolve(status);
      }
    });
    const timer = setTimeout(() => {
      dispose();
      reject(new Error('expected execution state did not arrive'));
    }, 2000);
  });
}

test('an actual tool settles offline; reconnect reads the executing Agent, not the old Viewer copy', { timeout: 8000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'execution-recovery-'));
  const { viewer, env } = await startRuntimeViewer(dir);
  const previous = process.env.AGENTDEV_UDS_PATH;
  process.env.AGENTDEV_UDS_PATH = env.AGENTDEV_UDS_PATH;
  const hub = DebugHub.getInstance();
  const tool = Promise.withResolvers();
  const barrierEntered = Promise.withResolvers();
  const barrier = Promise.withResolvers();
  const secondRequest = Promise.withResolvers();
  const model = Promise.withResolvers();
  let calls = 0;
  const agent = new Agent({ name: 'Execution recovery test', llm: {
    async chat() {
      if (++calls === 1) return { content: '', toolCalls: [{ id: 'tool-a', name: 'read_test', arguments: {} }] };
      secondRequest.resolve();
      return model.promise;
    },
  }, tools: [{ name: 'read_test', description: 'Test tool', parameters: { type: 'object' }, async execute(_args, context) {
    context.registerContinuationRequest({ kind: 'checkpoint', checkpointId: 'before-resume' });
    emitNotification(createToolProgress({ callId: 'tool-a', toolName: 'read_test', startedAt: Date.now(), elapsedMs: 0, timeoutMs: null, outputTail: 'before disconnect' }));
    return tool.promise;
  } }] });
  const arbiter = new CallArbiter(agent);
  arbiter.sessionSaveFn = async () => {
    barrierEntered.resolve();
    await barrier.promise;
  };
  let completion;
  try {
    const registered = waitForStatus(viewer, payload => payload.executionAvailable);
    await agent.withViewer('Execution recovery test', undefined, false);
    await registered;
    const running = waitForStatus(viewer, payload => payload.runtime.toolProgress?.length === 1);
    const { id } = arbiter.enqueue({ text: 'run tool', source: 'test' });
    completion = arbiter.waitForCompletion(id);
    const before = await running;
    assert.equal(before.runtime.stage, 'tool_executing');
    assert.deepEqual(before.runtime.activeToolCallIds, ['tool-a']);
    const disconnected = waitForStatus(viewer, payload => payload.executionAvailable === false);
    hub.disconnect();
    await disconnected;
    tool.resolve('ok');
    await barrierEntered.promise;
    assert.equal(agent.readExecutionStatus().stage, 'processing');
    const repaired = waitForStatus(viewer, payload => payload.executionAvailable && payload.runtime.stage === 'processing');
    await hub.start(undefined, false);
    const after = await repaired;
    assert.equal(after.runtime.turnId, before.runtime.turnId);
    assert.ok(after.runtime.stateRevision > before.runtime.stateRevision);
    assert.equal(after.runtime.activeToolCount, 0);
    assert.deepEqual(after.runtime.toolProgress, []);
    assert.equal(after.runtime.callActive, true, 'segment ending at the checkpoint must not settle the turn');
    assert.equal(after.runtime.lastOutcome, null);
    const waitingForModel = waitForStatus(viewer, payload => payload.runtime.stage === 'model_waiting');
    barrier.resolve();
    await secondRequest.promise;
    assert.equal((await waitingForModel).runtime.turnId, before.runtime.turnId);
    const disconnectedAgain = waitForStatus(viewer, payload => payload.executionAvailable === false);
    hub.disconnect();
    await disconnectedAgain;
    model.resolve({ content: 'done' });
    await completion;
    // No further execution or notification follows the lost terminal update.
    const terminal = waitForStatus(viewer, payload => payload.executionAvailable && payload.runtime.lastOutcome?.status === 'completed');
    await hub.start(undefined, false);
    const finished = await terminal;
    assert.equal(finished.runtime.turnId, before.runtime.turnId);
    assert.equal(finished.runtime.callActive, false);
  } finally {
    tool.resolve('cleanup');
    barrier.resolve();
    model.resolve({ content: 'cleanup' });
    await completion;
    await agent.dispose();
    hub.disconnect();
    await viewer.stop();
    if (previous === undefined) delete process.env.AGENTDEV_UDS_PATH;
    else process.env.AGENTDEV_UDS_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
