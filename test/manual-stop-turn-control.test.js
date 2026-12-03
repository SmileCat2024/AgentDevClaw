import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '@agentdevjs/core';
import { CallArbiter } from '../server/call-arbiter.js';
import { openManualStopLedger } from '../server/manual-stop-ledger.js';

const scope = 'session:stop-turn-test';
const target = turnId => ({ epoch: 1, turnId });

function setup(t, hooks = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'claw-stop-turn-'));
  const ledger = openManualStopLedger(directory);
  ledger.bind(scope, 0, { runtimeInstanceId: 'test-runtime', sessionId: 'test-session' });
  const calls = [];
  const agent = new Agent({ name: 'Stop turn test', llm: {
    async chat(messages) {
      calls.push(messages.filter(m => m.role === 'user').map(m => m.content));
      return hooks.chat?.() ?? { content: 'done' };
    },
  } });
  const arbiter = new CallArbiter(agent, { turnControl: {
    async permitSegment(id, segment) {
      const decision = ledger.permitSegment(scope, target(id), segment);
      await hooks.afterPermit?.(id, segment);
      return decision;
    },
    async finishTurn(id, outcome) {
      const decision = ledger.finishTurn(scope, target(id), outcome);
      await hooks.afterFinish?.(id);
      return decision;
    },
  } });
  t.after(async () => {
    hooks.release?.();
    try { await arbiter.close(); await agent.dispose(); } finally {
      ledger.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  function dispatch(op) {
    const decision = arbiter.stopTurn({ operationId: op.operationId, turnId: op.target.turnId });
    if (decision === 'accepted' || decision === 'joined') ledger.recordStopHandoff(scope, op.operationId, op.target, decision);
    return decision;
  }
  return { ledger, calls, agent, arbiter, dispatch, submit: (id, turnId) => ledger.submitStop(scope, id, target(turnId)) };
}

test('targeted stop during pending segment admission cannot reach the model or clear a later envelope', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const { ledger, arbiter, calls, dispatch, submit } = setup(t, {
    afterPermit(id) { if (id === 'first') { entered.resolve(); return resume.promise; } },
    release: resume.resolve,
  });
  const first = arbiter.enqueue({ id: 'first', text: 'cancel this' });
  const firstDone = arbiter.waitForCompletion(first.id);
  await entered.promise;
  const a = submit('a', first.id);
  assert.equal(a.admission, 'accepted');
  const later = arbiter.enqueue({ id: 'later', text: 'keep this' });
  const laterDone = arbiter.waitForCompletion(later.id);
  const b = submit('b', first.id);
  assert.equal(dispatch(a), 'accepted');
  assert.equal(dispatch(b), 'joined');
  assert.equal(dispatch(a), 'accepted');
  resume.resolve();
  assert.equal((await firstDone).status, 'cancelled');
  assert.equal((await laterDone).status, 'completed');
  assert.deepEqual(calls, [['keep this']]);
  assert.equal(ledger.readStop(scope, 'a').outcome.status, 'cancelled');
  assert.equal(ledger.readStop(scope, 'b').handoff, 'joined');
});

test('a late operation never reaches the next turn, including after a lost terminal write response', { timeout: 2000 }, async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let requests = 0;
  let lost = false;
  const { ledger, calls, arbiter, dispatch, submit } = setup(t, {
    chat() {
      if (++requests === 2) { entered.resolve(); return release.promise; }
      return { content: 'done' };
    },
    afterFinish(id) {
      if (id === 'first' && !lost) { lost = true; throw new Error('lost terminal reply'); }
    },
    release: () => release.resolve({ content: 'cleanup' }),
  });
  const first = arbiter.enqueue({ id: 'first', text: 'first text' });
  assert.equal((await arbiter.waitForCompletion(first.id)).status, 'completed');
  assert.equal(lost, true);
  const next = arbiter.enqueue({ id: 'next', text: 'next text' });
  const nextDone = arbiter.waitForCompletion(next.id);
  await entered.promise;
  const stale = submit('late', first.id);
  assert.equal(stale.admission, 'ended');
  assert.equal(dispatch(stale), 'not-active');
  assert.deepEqual(stale.cancelledInputIds, []);
  assert.equal(ledger.readBinding(scope).turnId, next.id);
  release.resolve({ content: 'next result' });
  assert.equal((await nextDone).result, 'next result');
  assert.deepEqual(calls, [['first text'], ['first text', 'next text']]);
});

test('a committed stop fences a continuation even before its delivery frame arrives', { timeout: 2000 }, async t => {
  const checkpoint = Promise.withResolvers();
  const saved = Promise.withResolvers();
  const { agent, calls, arbiter, submit, ledger } = setup(t, {
    chat() {
      agent.registerContinuationRequest({ kind: 'checkpoint', checkpointId: 'stop-before-next-segment' });
      return { content: 'done' };
    },
    release: saved.resolve,
  });
  arbiter.sessionSaveFn = () => { checkpoint.resolve(); return saved.promise; };
  const first = arbiter.enqueue({ id: 'first', text: 'one segment only' });
  const done = arbiter.waitForCompletion(first.id);
  await checkpoint.promise;
  assert.equal(submit('between', first.id).admission, 'accepted');
  saved.resolve();
  assert.equal((await done).status, 'cancelled');
  assert.deepEqual(calls, [['one segment only']]);
  const receipt = ledger.readStop(scope, 'between');
  assert.equal(receipt.handoff, null, 'a permission denial is not a receiver receipt');
  assert.equal(receipt.outcome.status, 'cancelled');
});
