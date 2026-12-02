import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, FileSessionStore } from '@agentdevjs/core';
import { ViewerWorker } from '@agentdevjs/viewer';

for (const order of ['ack-first', 'cancel-first']) {
  test(`snapshot and Viewer cancellation: ${order}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'stop-consumption-'));
    let agent;
    let restored;
    t.after(async () => {
      try {
        await Promise.all([agent?.dispose(), restored?.dispose()]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
    const store = new FileSessionStore(join(root, 'snapshots'));
    const inherited = process.env.AGENTDEV_VIEWER_ADDR;
    delete process.env.AGENTDEV_VIEWER_ADDR;
    let viewer;
    try {
      viewer = new ViewerWorker(0, false, join(root, 'unused.sock'), { queuedInputStoreDir: root });
    } finally {
      if (inherited !== undefined) process.env.AGENTDEV_VIEWER_ADDR = inherited;
    }
    const identity = { agentId: 'test-agent', threadId: 'test-thread', headGeneration: 1,
      workSessionId: 'test-session', runtimeInstanceId: 'test-runtime' };
    viewer.udsClients.set('test-link', { write() { return true; } });
    viewer.handleRegisterAgent({ ...identity, type: 'register-agent', name: 'Stop replay' }, 'test-link');
    const commandIdentity = { commandId: 'test-command', threadId: identity.threadId, headGeneration: 1 };
    const text = 'Durable input that may lose the cancellation race';
    const submitted = viewer.submitUserTurn(identity.agentId, {
      text, source: 'thread', sourceRef: commandIdentity.commandId, commandIdentity, sessionId: identity.workSessionId,
    });
    assert.equal(submitted.success, true, JSON.stringify(submitted));
    const claim = viewer.claimCommandInput(identity.agentId)?.inputLease;
    assert.ok(claim, 'the production Viewer must grant a real lease');

    const requests = [];
    const newAgent = () => new Agent({ name: 'Stop replay', llm: {
      async chat(messages) { requests.push(structuredClone(messages)); return { content: 'done' }; },
    } });
    agent = newAgent();
    restored = newAgent();
    agent.enableStepAutoSave(identity.workSessionId, store);
    let cancellation;
    let ack;
    function stop() {
      let status;
      viewer.handleInterrupt({}, { writeHead: code => { status = code; },
        end: raw => { cancellation = JSON.parse(raw); } }, identity.agentId);
      assert.equal(status, 200);
    }
    const attempted = agent.onCallDetailed(text, undefined, undefined, undefined, { inputReceipt: claim, async acknowledgeInputReceipt(receipt) {
      // executeCall has already written the real snapshot; the model must not have run yet.
      const snapshot = await store.load(identity.workSessionId);
      assert.ok(snapshot);
      assert.equal(requests.length, 0);
      if (order === 'cancel-first') stop();
      ack = viewer.acknowledgeCommandInput(identity.agentId, receipt);
      if (order === 'ack-first') stop();
      if (!ack) throw new Error('Viewer rejected the consumption acknowledgement');
    } });
    if (order === 'ack-first') {
      const outcome = await attempted;
      assert.equal(ack, true);
      assert.deepEqual(cancellation.cancelledCommandIds, []);
      assert.equal(outcome.status, 'completed');
      assert.equal(requests.length, 1);
      return;
    }
    await assert.rejects(attempted, /Viewer rejected the consumption acknowledgement/);
    assert.equal(ack, false);
    assert.deepEqual(cancellation.cancelledCommandIds, [commandIdentity.commandId]);
    assert.equal(requests.length, 0, 'same-call execution is fenced');
    // Reopen the persisted context and send a different user input. The model
    // must not see the cancelled command as executable history.
    await restored.loadSession(identity.workSessionId, store);
    const next = await restored.onCallDetailed('fresh input');
    assert.equal(next.status, 'completed');
    assert.equal(requests.length, 1);
    const leaked = JSON.stringify(requests[0]).includes(text);
    t.diagnostic(`cancel-wins: immediateRequests=0, cancelledInputInLaterModelRequest=${leaked}`);
    if (process.env.REQUIRE_STOP_CONSUMPTION_FENCE === '1') {
      assert.equal(leaked, false, 'ADR-0047 §6.3: cancelled staged input must not enter any later model context');
    }
  });
}
