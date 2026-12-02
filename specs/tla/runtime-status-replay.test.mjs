import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { ViewerWorker } from '@agentdevjs/viewer';
import { DebugHub } from '@agentdevjs/core';
import { withP2EsmCase } from '../../test/helpers/p2-esm-case.js';
import { prepareClassicSandbox } from '../../test/p2-classic-hosts.js';
import { createRuntimeStatusLoader } from '../../public/src/modules/runtime-status-loader.js';

// These experiments are not part of the ordinary test command. Strict mode is
// the acceptance gate; observational mode retains the minimized baseline trace.
const strict = process.env.REQUIRE_RUNTIME_STATUS_CONTRACT === '1';
const agentId = 'rt-status-replay';
function fixture() {
  const viewer = new ViewerWorker(0, false);
  viewer.getOrCreateSession(agentId, 'In-memory replay');
  let at = Date.now();
  return {
    viewer,
    read: () => viewer.getNotificationSnapshot(agentId),
    push(type, data = {}) {
      viewer.handlePushNotification({ agentId, notification: {
        type, category: type.startsWith('tool.') ? 'event' : 'state', data, timestamp: at++,
      } });
    },
  };
}

function observe(t, name, actual, expected) {
  if (strict) assert.deepEqual(actual, expected, name);
  else t.diagnostic(`${name}: ${JSON.stringify(actual) === JSON.stringify(expected) ? 'holds' : 'violated'}; actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}

test('Viewer active calls agree with the independently supplied execution intervals', t => {
  const intervals = fc.array(fc.tuple(fc.constantFrom('read', 'edit'), fc.nat(8), fc.integer({ min: 1, max: 8 })), { minLength: 1, maxLength: 5 });
  const result = fc.check(fc.property(intervals, calls => {
    const { push, read } = fixture();
    push('call.start');
    const spans = calls.map(([name, start, duration], id) => ({ name, start, end: start + duration, id: `call-${id}` }));
    // One event per edge, with a deterministic total order for equal ticks.
    const events = spans.flatMap(span => [
      { ...span, tick: span.start, type: 'tool.start' },
      { ...span, tick: span.end, type: 'tool.complete' },
    ]).sort((a, b) => a.tick - b.tick || Number(a.type === 'tool.start') - Number(b.type === 'tool.start'));
    for (const [i, edge] of events.entries()) {
      push(edge.type, { toolName: edge.name, callId: edge.id, success: true });
      const writes = events.slice(0, i + 1);
      const expected = spans.filter(s => writes.some(e => e.id === s.id && e.type === 'tool.start')
        && !writes.some(e => e.id === s.id && e.type === 'tool.complete')).length;
      const snapshot = read();
      assert.equal(snapshot.runtime.activeToolCount, expected, `edge ${i}: ${JSON.stringify(writes)}`);
      assert.equal(snapshot.runtime.stage === 'tool_executing', expected > 0);
    }
  }), { seed: 20261202, numRuns: 500 });
  if (result.failed) {
    assert.equal(result.errorInstance?.code, 'ERR_ASSERTION', result.error);
    t.diagnostic(JSON.stringify({ seed: result.seed, path: result.counterexamplePath, input: result.counterexample }));
    if (strict) throw result.errorInstance;
  }
  t.diagnostic(`active-call property: ${result.failed ? 'violated' : 'holds'}; ${result.numRuns} runs before verdict`);
});

test('same-process reconnect cannot invent a terminal state when there is no input lease', t => {
  const { viewer, push, read } = fixture();
  const registration = { agentId, name: 'In-memory replay', runtimeInstanceId: 'same-instance' };
  viewer.handleRegisterAgent(registration, 'first-connection');
  push('call.start');
  push('tool.start', { toolName: 'read', callId: 'call-1' });
  const before = read().runtime;
  assert.equal(before.stage, 'tool_executing');
  viewer.handleRegisterAgent(registration, 'second-connection');
  observe(t, 'same runtime remains active', read().runtime.callActive, true);
});

// Drive the production frame/HTTP handlers with a controlled transport. Holding
// the frame lets the test put a different turn or input in the gap deterministically.
function controlLink(viewer) {
  const sent = [];
  return {
    sent,
    register(clientId, runtimeInstanceId) {
      if (!viewer.udsClients.has(clientId)) {
        viewer.udsClients.set(clientId, { write(line) { sent.push(JSON.parse(line)); return true; } });
      }
      viewer.handleUDSMessage({ type: 'register-agent', agentId, name: agentId, runtimeInstanceId },
        viewer.udsClients.get(clientId), clientId);
    },
    notification(clientId, type, data = {}) {
      viewer.handleUDSMessage({ type: 'push-notification', agentId,
        notification: { type, category: 'state', timestamp: Date.now(), data } }, viewer.udsClients.get(clientId), clientId);
    },
    interrupt(operationId) {
      let status, body;
      viewer.handleInterrupt({ headers: { 'x-idempotency-key': operationId }, resume() {} }, {
        writeHead(code) { status = code; }, end(text) { body = JSON.parse(text); },
      }, agentId);
      return { status, body };
    },
  };
}

test('an old execution connection cannot finish another instance’s turn or take ownership back', t => {
  const { viewer, read } = fixture();
  const link = controlLink(viewer);
  link.register('old-link', 'instance-A');
  link.register('current-link', 'instance-B'); // fixture explicitly establishes B before the delayed A frames
  link.notification('current-link', 'call.start');
  assert.equal(read().runtime.callActive, true);
  link.notification('old-link', 'call.finish', { status: 'completed', reason: 'completed' });
  const afterOldFinish = read().runtime.callActive;
  link.register('old-link', 'instance-A');
  link.notification('current-link', 'call.start');
  link.notification('old-link', 'call.finish', { status: 'completed', reason: 'completed' });
  observe(t, 'old execution remains fenced even if it registers again',
    [afterOldFinish, read().runtime.callActive], [true, true]);
});

test('a delayed stop for one turn cannot interrupt its successor', t => {
  const { viewer } = fixture();
  const link = controlLink(viewer);
  link.register('current-link', 'instance-B');
  link.notification('current-link', 'call.start');
  const hub = DebugHub.getInstance();
  assert.equal(hub.agents.has(agentId), false);
  let active = 'turn-1';
  const effects = [];
  hub.agents.set(agentId, { agent: { interrupt() { effects.push(active); return true; } } });
  try {
    const response = link.interrupt('stop-turn-1');
    assert.ok(response.status >= 200 && response.status < 300, 'the baseline transport receives the stop for the first turn');
    assert.equal(effects.length, 0, 'the controlled transport has not delivered the stop yet');
    const delayed = link.sent.find(frame => frame.type === 'interrupt-agent');
    assert.ok(delayed, 'the baseline produced an interrupt frame to delay');
    link.notification('current-link', 'call.finish', { status: 'completed', reason: 'completed' });
    active = 'turn-2';
    link.notification('current-link', 'call.start');
    hub.handleWorkerMessage(delayed);
    observe(t, 'the successor is not interrupted', effects, []);
  } finally {
    hub.agents.delete(agentId);
  }
});

test('retrying the same stop cannot cancel an input submitted after its cutoff', t => {
  const { viewer } = fixture();
  const link = controlLink(viewer);
  link.register('current-link', 'instance-B');
  link.notification('current-link', 'call.start');
  const submit = text => viewer.submitUserTurn(agentId, { text });
  assert.equal(submit('before stop').success, true);
  assert.equal(link.interrupt('one-stop').status, 200);
  assert.deepEqual(viewer.getQueuedInputsSnapshot(agentId).map(input => input.text), []);
  assert.equal(submit('after stop').success, true);
  assert.deepEqual(viewer.getQueuedInputsSnapshot(agentId).map(input => input.text), ['after stop']);
  link.interrupt('one-stop');
  observe(t, 'the post-cutoff input survives retry', viewer.getQueuedInputsSnapshot(agentId).map(input => input.text), ['after stop']);
});

async function withStatus(fn) {
  return withP2EsmCase({ classic: prepareClassicSandbox, globals: { navigator: undefined, getComputedStyle: () => ({ gap: '0px' }) } }, async c => {
    c.read(`currentRuntimeAgentId = '${agentId}'; focusedAgentId = 'status-host';
      applySessionViewPatch({ identity: { agentId: 'status-host', sessionId: 'status-session' }, connected: true });`);
    const w = c.window;
    w.renderAgentList = () => {};
    w._syncPersistentActionButton = () => {};
    w._syncPersistentInputUi = () => {};
    w._syncQueueFromBackend = () => {};
    w._renderLastCallElapsed = () => {};
    w._markAgentCallStartedForNotify = () => {};
    w.getToolDisplayName = name => name;
    w.runWithSuppressedChatViewportObservers = work => work();
    return fn({ c, update: payload => w.updateNotificationStatus(payload, agentId),
      stage: () => c.read('_lastRenderedNotificationRuntime?.stage') });
  });
}

test('result-message lag cannot turn a completed tool back into a running tool', t => withStatus(async ({ c, update, stage }) => {
  const storage = await c.load('public/src/modules/session-view-storage.js');
  const { push, read } = fixture();
  storage.setCurrentMessages([{ role: 'assistant', toolCalls: [{ id: 'call-1', name: 'read' }] }]);
  push('call.start');
  push('tool.start', { toolName: 'read', callId: 'call-1' });
  update(read());
  assert.equal(stage(), 'tool_executing');
  push('tool.complete', { toolName: 'read', callId: 'call-1', success: true });
  const snapshot = read();
  assert.equal(snapshot.runtime.activeToolCount, 0);
  update(snapshot);
  observe(t, 'no longer executing before the result arrives', stage() === 'tool_executing', false);
}));

test('a delayed query for the same visit cannot revive a terminal call', t => withStatus(async ({ c, update }) => {
  const { push, read } = fixture();
  push('call.start');
  push('llm.char_count', { phase: 'thinking', charCount: 1 });
  const old = read();
  let release, entered;
  const body = new Promise(resolve => { release = resolve; });
  const parsing = new Promise(resolve => { entered = resolve; });
  const loader = createRuntimeStatusLoader({
    runtimeId: () => agentId, capture: () => c.window.captureSessionViewToken(agentId),
    isCurrent: token => c.window.isSessionViewTokenCurrent(token),
    patch: (token, patch, after) => c.window.commitSessionViewPatch(token, patch, after),
    ownerRecord: () => null, logicalId: () => '', sessionId: () => '',
    guardAvailable: () => false, runtimeRecord: () => null, applyGuard() {},
    fetch: async url => ({ ok: true, json: () => {
      if (url.endsWith('/notification')) { entered(); return body; }
      return { connected: true };
    } }),
    notify: (data, id, token) => c.window.updateNotificationStatus(data, id, token),
    warn(message, error) { throw new Error(message, { cause: error }); },
  });
  const inflight = loader.refreshCurrentRuntimeStatus();
  await parsing;
  push('call.finish', { status: 'completed', reason: 'completed' });
  update(read()); // the same entry used by the focused SSE consumer
  assert.equal(c.read(`_agentCallActive.has('${agentId}')`), false);
  release(old);
  assert.ok(await inflight);
  observe(t, 'old query cannot restore running after finish', c.read(`_agentCallActive.has('${agentId}')`), false);
}));
