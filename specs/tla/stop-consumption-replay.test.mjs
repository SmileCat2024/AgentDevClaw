import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, FileSessionStore } from '@agentdevjs/core';
import { ViewerWorker } from '@agentdevjs/viewer';
import { CallArbiter } from '../../server/call-arbiter.js';
import { mapEnvelopeToTurnEvent } from '../../scripts/turn-event-mapping.js';

for (const order of ['ack-first', 'cancel-first', 'ack-response-lost', 'cancel-before-arbiter-admission']) {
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
    if (order === 'cancel-before-arbiter-admission') {
      const arbiter = new CallArbiter(agent);
      const started = [];
      arbiter.on('callStarted', envelope => started.push(envelope.id));
      try {
        const entry = arbiter.enqueue({ text, source: 'thread', sourceRef: commandIdentity.commandId,
          inputReceipt: claim, async acknowledgeInputReceipt(receipt) {
            stop();
            if (!viewer.acknowledgeCommandInput(identity.agentId, receipt)) throw new Error('Viewer rejected the consumption acknowledgement');
          },
        });
        const settled = await arbiter.waitForCompletion(entry.id);
        assert.equal(settled.status, 'failed');
        assert.match(settled.error, /Viewer rejected the consumption acknowledgement/);
        assert.deepEqual(cancellation.cancelledCommandIds, [commandIdentity.commandId]);
        assert.deepEqual(started, []);
        assert.equal(mapEnvelopeToTurnEvent(settled).sourceRef, undefined, 'never report a cancelled receipt as a consumption reference');
        assert.deepEqual(requests, []);
      } finally {
        await arbiter.close();
      }
      return;
    }
    const attempted = agent.onCallDetailed(text, undefined, undefined, undefined, { inputReceipt: claim, async acknowledgeInputReceipt(receipt) {
      const snapshot = await store.load(identity.workSessionId);
      assert.ok(snapshot.stagedInputReceipts?.some(entry => entry.receipt.commandId === commandIdentity.commandId && entry.text === text));
      assert.ok(!snapshot.runtime.context?.messages.some(message => message.content === text));
      assert.equal(requests.length, 0);
      if (order === 'cancel-first') stop();
      ack = viewer.acknowledgeCommandInput(identity.agentId, receipt);
      if (order !== 'cancel-first') stop();
      if (!ack) throw new Error('Viewer rejected the consumption acknowledgement');
      if (order === 'ack-response-lost') throw new Error('Lost consumption acknowledgement response');
    } });
    if (order === 'ack-first') {
      const outcome = await attempted;
      assert.equal(ack, true);
      assert.deepEqual(cancellation.cancelledCommandIds, []);
      assert.equal(outcome.status, 'completed');
      assert.equal(requests.length, 1);
      return;
    }
    if (order === 'cancel-first') {
      await assert.rejects(attempted, /Viewer rejected the consumption acknowledgement/);
      assert.equal(ack, false);
      assert.deepEqual(cancellation.cancelledCommandIds, [commandIdentity.commandId]);
    } else {
      await assert.rejects(attempted, /Lost consumption acknowledgement response/);
      assert.equal(ack, true);
      assert.deepEqual(cancellation.cancelledCommandIds, []);
      assert.equal(viewer.acknowledgeCommandInput(identity.agentId, claim), true, 'the original decision remains queryable by retry');
    }
    assert.equal(requests.length, 0, 'same-call execution is fenced');
    // Reopen the persisted context and send a different user input. The model
    // must not see the cancelled command as executable history.
    await restored.loadSession(identity.workSessionId, store);
    const next = await restored.onCallDetailed('fresh input');
    assert.equal(next.status, 'completed');
    assert.equal(requests.length, 1);
    assert.equal(JSON.stringify(requests[0]).includes(text), false,
      'an input without an observed confirmation must not enter a later model context');
    const evidence = await restored.createSessionSnapshot(identity.workSessionId);
    assert.ok(evidence.stagedInputReceipts?.some(entry => entry.receipt.commandId === commandIdentity.commandId));
  });
}
