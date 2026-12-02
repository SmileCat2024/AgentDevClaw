import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent, DebugHub, FileSessionStore, WorkThreadRuntimeBridge } from '@agentdevjs/core';
import { CallArbiter } from '../server/call-arbiter.js';
import { openManualStopLedger } from '../server/manual-stop-ledger.js';
import { createManualStopInputAuthority } from '../server/manual-stop-input-authority.js';
import { createThreadControl, bridgeParamsToSubmitTurnArgs } from '../server/thread-control/thread-controller.js';
import { submitUserTurn } from '../server/shared/user-turn.js';
import { createPassiveMailboxLoop } from '../scripts/runtime-passive-mailbox.js';
import { startRuntimeViewer } from './helpers/runtime-viewer.js';

const sessionId = 'three-queues-session';
const runtimeInstanceId = 'three-queues-runtime';

test('one stop cut covers Thread Inbox and Viewer leases; the next input reaches the model through CallArbiter', { timeout: 8000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'stop-three-queues-'));
  const filename = join(dir, 'stop.db');
  const ledger = openManualStopLedger(filename);
  const authority = createManualStopInputAuthority(ledger);
  const requests = [];
  const firstRequest = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const releaseModel = Promise.withResolvers();
  const interjectionRequest = Promise.withResolvers();
  const nextTurnRequest = Promise.withResolvers();
  const onBridge = new Map();
  const envBefore = Object.fromEntries(['AGENTDEV_UDS_PATH', 'AGENTDEV_VIEWER_ORIGIN', 'AGENTDEV_VIEWER_PORT'].map(key => [key, process.env[key]]));
  let hub, viewer, agent, arbiter, passive, running, mailboxOrigin;
  let disposed = false;
  t.after(async () => {
    releaseFirst.resolve({ content: 'cleanup' });
    releaseModel.resolve({ content: 'cleanup' });
    disposed = true;
    passive?.stop();
    try { await arbiter?.close(); await running; await agent?.dispose(); } finally {
      hub?.disconnect();
      await viewer?.stop();
      ledger.close();
      for (const [key, value] of Object.entries(envBefore)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await rm(dir, { force: true, recursive: true });
    }
  });
  const { core } = createThreadControl({ rootDir: join(dir, 'threads'), commandJournal: authority.commandJournal,
    bridge: new WorkThreadRuntimeBridge({ enabled: true,
      resolveRuntimeViewerId: () => agent?.agentId,
      submitTurn: async params => {
        await onBridge.get(params.sourceRef)?.();
        return submitUserTurn(bridgeParamsToSubmitTurnArgs(params), { viewerOrigin: mailboxOrigin });
      },
    }),
  });
  const thread = await core.start({ sessionRef: { agentId: 'coder', sessionId } });
  const threadId = thread.threadId;
  const scope = `thread:${threadId}`;
  const binding = { runtimeInstanceId, sessionId, headGeneration: 1 };
  assert.equal(ledger.bind(scope, 0, binding).result, 'bound');
  const bound = authority.forBinding(scope, 1, binding, { threadId });
  const ready = Promise.withResolvers();
  const worker = await startRuntimeViewer(dir, {}, {
    resolveHostInputMailbox: (_id, identity) => bound.matches(identity) ? bound.mailbox : null,
  });
  viewer = worker.viewer;
  mailboxOrigin = `http://127.0.0.1:${worker.env.AGENTDEV_VIEWER_PORT}`;
  process.env.AGENTDEV_UDS_PATH = worker.env.AGENTDEV_UDS_PATH;
  process.env.AGENTDEV_VIEWER_PORT = worker.env.AGENTDEV_VIEWER_PORT;
  process.env.AGENTDEV_VIEWER_ORIGIN = mailboxOrigin;
  hub = DebugHub.getInstance();
  const unsub = viewer.onSessionEvent(event => { if (event.kind === 'connection' && event.connected) ready.resolve(); });
  agent = new Agent({ name: 'Stop three queues', llm: {
    async chat(messages) {
      requests.push(messages.filter(message => message.role === 'user').map(message => message.content));
      if (requests.length === 1) { firstRequest.resolve(); return releaseFirst.promise; }
      if (requests.length === 2) { interjectionRequest.resolve(); return releaseModel.promise; }
      nextTurnRequest.resolve();
      return { content: 'done' };
    },
  } });
  agent.setRuntimeInputIdentity({ ...binding, threadId });
  agent.enableStepAutoSave(sessionId, new FileSessionStore(join(dir, 'sessions')));
  await agent.withViewer('Stop three queues', undefined, false);
  await ready.promise;
  unsub();
  arbiter = new CallArbiter(agent, { turnControl: bound.turnControl });
  passive = createPassiveMailboxLoop({ agent, callArbiter: arbiter, isDisposed: () => disposed,
    viewerOrigin: mailboxOrigin, pollIntervalMs: 100 });
  running = passive.run();
  const turnUrl = `${mailboxOrigin}/api/agents/${encodeURIComponent(agent.agentId)}`;
  const post = (path, body) => fetch(`${turnUrl}/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const append = async key => (await core.appendCommand({ threadId, kind: 'user_message', text: key, idempotencyKey: key })).command;

  const first = await append('first');
  assert.equal(ledger.readInput(scope, first.commandId).state, 'pending');
  assert.deepEqual(viewer.getQueuedInputsSnapshot(agent.agentId), [], 'unoffered Thread Inbox input cannot be claimed');
  assert.equal((await core.deliverPendingCommands(threadId)).delivered, 1);
  passive.poke();
  await firstRequest.promise;
  const turnId = arbiter.getStatus().activeEnvelopeId;
  const firstDone = arbiter.waitForCompletion(turnId);
  assert.equal(ledger.readInput(scope, first.commandId).consumedBy, turnId);
  const inserted = await append('insert during turn');
  assert.equal((await core.deliverPendingCommands(threadId)).delivered, 1);
  releaseFirst.resolve({ content: 'continue with the queued input' });
  await interjectionRequest.promise;
  assert.equal(ledger.readInput(scope, inserted.commandId).consumedBy, turnId);

  const leased = await append('leased before cut');
  assert.equal((await core.deliverPendingCommands(threadId)).delivered, 1);
  const claim = await post('command-input/claim', { runtimeInstanceId, turnId });
  assert.equal(claim.status, 200);
  const { input } = await claim.json();
  assert.equal(input.id, leased.commandId);
  assert.equal(input.inputLease.hostTurn.turnId, turnId);
  const late = await append('offer in transit');
  const arrived = Promise.withResolvers();
  const deliver = Promise.withResolvers();
  t.after(deliver.resolve);
  onBridge.set(late.commandId, () => { arrived.resolve(); return deliver.promise; });
  const inTransit = core.deliverPendingCommands(threadId);
  await arrived.promise;
  const stop = ledger.submitStop(scope, 'stop-first', { epoch: 1, turnId });
  assert.deepEqual(stop.cancelledInputIds, [leased.commandId, late.commandId]);
  assert.equal((await post('command-input/ack', { receipt: input.inputLease })).status, 409);
  deliver.resolve();
  const delivery = await inTransit;
  assert.equal(delivery.delivered, 0);
  assert.equal(delivery.results.find(result => result.commandId === late.commandId)?.reason, 'command_cancelled');
  assert.equal((await core.getThread(threadId)).commands.find(command => command.commandId === late.commandId)?.status, 'cancelled');
  const later = await append('after cut');
  assert.deepEqual(ledger.submitStop(scope, 'stop-first', { epoch: 1, turnId }).cancelledInputIds, stop.cancelledInputIds);
  assert.equal((await core.deliverPendingCommands(threadId)).delivered, 1);
  assert.equal((await post('command-input/claim', { runtimeInstanceId, turnId })).status, 204);
  const handedOff = arbiter.stopTurn({ operationId: 'stop-first', turnId });
  assert.equal(handedOff, 'accepted');
  ledger.recordStopHandoff(scope, 'stop-first', stop.target, handedOff);
  releaseModel.resolve({ content: 'first stopped' });
  assert.equal((await firstDone).status, 'cancelled');
  passive.poke();
  await nextTurnRequest.promise;
  assert.notEqual(ledger.readInput(scope, later.commandId).consumedBy, turnId);
  assert.equal(ledger.readInput(scope, later.commandId).state, 'consumed');
  assert.deepEqual(requests, [['first'], ['first', 'insert during turn'], ['first', 'insert during turn', 'after cut']]);
  const reopened = openManualStopLedger(filename);
  try {
    const receipt = reopened.readStop(scope, 'stop-first');
    assert.equal(receipt.outcome.status, 'cancelled');
    assert.deepEqual(receipt.cancelledInputIds, [leased.commandId, late.commandId]);
    assert.equal(reopened.readInput(scope, inserted.commandId).state, 'consumed');
    assert.equal(reopened.readInput(scope, later.commandId).state, 'consumed');
  } finally {
    reopened.close();
  }
});
