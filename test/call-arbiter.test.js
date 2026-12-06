/**
 * Tests for CallArbiter (server/call-arbiter.js)
 *
 * Covers: serialization guarantee, enqueue/drain, waitForCompletion,
 * event listeners, error handling, continuation (checkpoint/rollback),
 * budget enforcement, supplement buffer.
 *
 * Imports the REAL CallArbiter class — no inline mirror.
 */

import { listenHttp } from '../local-features/http-test-listener.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DebugHub } from '@agentdevjs/core';
import { CallArbiter } from '../server/call-arbiter.js';

it('releases the next envelope without waiting for callFinished effects', async () => {
  const effectStarted = Promise.withResolvers();
  const releaseEffect = Promise.withResolvers();
  const calls = [];
  const arbiter = new CallArbiter({
    async onCall(text) {
      calls.push(text);
      return '';
    },
    async quiesce() {},
  });
  arbiter.on('callFinished', async () => {
    effectStarted.resolve();
    await releaseEffect.promise;
  });

  const first = arbiter.enqueue({ source: 'test', text: 'first' });
  await effectStarted.promise;
  const second = arbiter.enqueue({ source: 'test', text: 'second' });
  await arbiter.waitForCompletion(second.id);

  assert.deepEqual(calls, ['first', 'second']);
  assert.equal(arbiter.getStatus().status, 'idle');
  releaseEffect.resolve();
  await arbiter.close();
});

it('closing cancels queued work, rejects new input and waits for completion effects', async () => {
  const running = Promise.withResolvers();
  const listenerStarted = Promise.withResolvers();
  const releaseListener = Promise.withResolvers();
  const calls = [];
  const agent = {
    async onCall(text) { calls.push(text); return running.promise; },
    async quiesce() { running.resolve('interrupted'); },
  };
  const arbiter = new CallArbiter(agent);
  arbiter.on('callFinished', async () => {
    listenerStarted.resolve();
    await releaseListener.promise;
  });
  const active = arbiter.enqueue({ text: 'active' });
  const queued = arbiter.enqueue({ text: 'queued' });
  const queuedDone = arbiter.waitForCompletion(queued.id);
  const activeDone = arbiter.waitForCompletion(active.id);
  const closing = arbiter.close();
  assert.equal(arbiter.close(), closing);
  assert.throws(() => arbiter.enqueue({ text: 'late' }), { code: 'session_closing' });
  assert.equal((await queuedDone).status, 'cancelled');
  let settled = false;
  closing.then(() => { settled = true; });
  await listenerStarted.promise;
  assert.equal(settled, false, 'close cannot acknowledge before completion writes settle');
  releaseListener.resolve();
  await closing;
  assert.equal((await activeDone).status, 'cancelled');
  assert.deepEqual(calls, ['active']);
  assert.equal(arbiter.getStatus().status, 'idle');
});

// ── Helpers ──

function makeSlowAgent(delayMs) {
  const callLog = [];
  return {
    onCall: async (text) => {
      callLog.push({ text, start: Date.now() });
      await new Promise(r => setTimeout(r, delayMs));
      callLog[callLog.length - 1].end = Date.now();
      return `result:${text}`;
    },
    callLog,
  };
}

// 轮询等待条件成立（默认 2s 上限、5ms 间隔）。
// drain 安全网用例的消息串行执行（后到项 waiting-for-active），
// 全量套件负载下固定 sleep 不可靠，统一改条件等待。
async function waitForCond(cond, { timeoutMs = 2000, intervalMs = 5 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise(r => setTimeout(r, intervalMs));
  }
}

/**
 * Agent mock that registers a checkpoint continuation on the first call,
 * then completes normally on subsequent calls.
 */
function makeCheckpointAgent(opts = {}) {
  const { checkpointId = 'cp-1', sessionSaveDelay = 0 } = opts;
  const calls = [];
  let _continuation = null;
  const checkpoints = [];
  const _ctxMessages = [];

  return {
    onCall: async (text) => {
      calls.push(text);
      if (calls.length === 1) {
        _continuation = { kind: 'checkpoint', checkpointId };
        return 'checkpoint requested';
      }
      return 'done after checkpoint';
    },
    consumeContinuationRequest: () => {
      const req = _continuation;
      _continuation = null;
      return req;
    },
    createNamedCheckpoint: async (id) => {
      checkpoints.push(id);
      if (sessionSaveDelay > 0) await new Promise(r => setTimeout(r, sessionSaveDelay));
    },
    rollbackToNamedCheckpoint: async (_id) => {},
    getContext: () => ({ add: (msg) => { _ctxMessages.push(msg); } }),
    calls,
    checkpoints,
    ctxMessages: _ctxMessages,
  };
}

/**
 * Agent mock that does checkpoint → explore → rollback → complete.
 * Segment 1: checkpoint(cp-1)
 * Segment 2: explore (returns normally, no continuation)
 * Segment 3: rollback(cp-1, summary)
 * Segment 4: final completion
 */
function makeCheckpointRollbackAgent() {
  const calls = [];
  let _continuation = null;
  const checkpoints = [];
  const rollbacks = [];
  const _ctxMessages = [];

  return {
    onCall: async (text) => {
      calls.push(text);
      const segmentIndex = calls.length;

      if (segmentIndex === 1) {
        // Original task: agent decides to checkpoint
        _continuation = { kind: 'checkpoint', checkpointId: 'cp-1' };
        return 'checkpoint established';
      }
      if (segmentIndex === 2) {
        // Continuation after checkpoint: agent explores
        _continuation = { kind: 'rollback', checkpointId: 'cp-1', summary: 'Tried approach A, failed because B.' };
        return 'exploration failed';
      }
      // After rollback: final completion
      return 'task completed after rollback';
    },
    consumeContinuationRequest: () => {
      const req = _continuation;
      _continuation = null;
      return req;
    },
    createNamedCheckpoint: async (id) => { checkpoints.push(id); },
    rollbackToNamedCheckpoint: async (id) => { rollbacks.push(id); },
    getContext: () => ({ add: (msg) => { _ctxMessages.push(msg); } }),
    calls,
    checkpoints,
    rollbacks,
    ctxMessages: _ctxMessages,
  };
}

// ── Tests ──

describe('CallArbiter', () => {
  it('enqueues and processes a single call', async () => {
    const agent = makeSlowAgent(10);
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'hello' });
    // Entry may be 'running' immediately since _kick() runs synchronously
    assert.ok(['queued', 'running'].includes(entry.status));
    const finished = await arbiter.waitForCompletion(entry.id);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.result, 'result:hello');
  });

  it('serializes multiple calls', async () => {
    const agent = makeSlowAgent(50);
    const arbiter = new CallArbiter(agent);

    const e1 = arbiter.enqueue({ source: 'test', text: 'first' });
    const e2 = arbiter.enqueue({ source: 'test', text: 'second' });
    const e3 = arbiter.enqueue({ source: 'test', text: 'third' });

    const [f1, f2, f3] = await Promise.all([
      arbiter.waitForCompletion(e1.id),
      arbiter.waitForCompletion(e2.id),
      arbiter.waitForCompletion(e3.id),
    ]);

    assert.equal(f1.result, 'result:first');
    assert.equal(f2.result, 'result:second');
    assert.equal(f3.result, 'result:third');

    // Verify serialization: each call should have non-overlapping execution window
    assert.ok(f1.start !== undefined || agent.callLog[0].end !== undefined);
    assert.ok(
      agent.callLog[0].end <= agent.callLog[1].start + 5, // allow 5ms tolerance
      'Second call should start after first finishes'
    );
    assert.ok(
      agent.callLog[1].end <= agent.callLog[2].start + 5,
      'Third call should start after second finishes'
    );
  });

  it('handles onCall errors gracefully', async () => {
    const agent = {
      onCall: async () => { throw new Error('boom'); },
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'fail' });
    const finished = await arbiter.waitForCompletion(entry.id);
    assert.equal(finished.status, 'failed');
    assert.equal(finished.error, 'boom');
  });

  // ── Structured call outcome consumption ──
  // onCall() returning without throwing does NOT imply completion: model
  // request failures / interrupts / step limits surface only via the
  // structured CallOutcome. The envelope must honor it.

  function makeOutcomeAgent(outcome, continuation = null) {
    let _continuation = continuation;
    return {
      onCall: async (text) => `result:${text}`,
      getLastCallOutcome: () => outcome,
      consumeContinuationRequest: () => {
        const req = _continuation;
        _continuation = null;
        return req;
      },
    };
  }

  it('marks envelope failed when the call outcome reports a model failure', async () => {
    const agent = makeOutcomeAgent({
      status: 'failed',
      reason: 'error',
      response: 'result:hello',
      steps: 3,
      error: { category: 'rate_limit', message: 'rate limited', retryable: true },
    }, { kind: 'checkpoint', checkpointId: 'cp-leak' });
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'hello' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'failed');
    assert.equal(finished.error, 'rate limited');
    assert.equal(finished.outcome.status, 'failed');
    assert.equal(finished.outcome.reason, 'error');
    assert.equal(finished.outcome.error.category, 'rate_limit');
    // A continuation registered just before termination must not leak
    assert.equal(agent.consumeContinuationRequest(), null);
  });

  it('marks envelope cancelled when the call outcome reports a user interrupt', async () => {
    const agent = makeOutcomeAgent({
      status: 'cancelled',
      reason: 'cancelled',
      response: 'result:hello',
      steps: 2,
    });
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'hello' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'cancelled');
    assert.equal(finished.outcome.status, 'cancelled');
  });

  it('records the outcome summary on normally completed envelopes', async () => {
    const agent = makeOutcomeAgent({
      status: 'completed',
      reason: 'completed',
      response: 'result:hello',
      steps: 5,
      model: { providerStopReason: 'end_turn' },
    });
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'hello' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'completed');
    assert.equal(finished.outcome.status, 'completed');
    assert.equal(finished.outcome.steps, 5);
    assert.deepEqual(finished.outcome.model, { providerStopReason: 'end_turn' });
  });

  it('falls back to completed for agents without structured outcomes', async () => {
    const agent = makeSlowAgent(5);
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'hello' });
    const finished = await arbiter.waitForCompletion(entry.id);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.outcome, undefined);
  });

  it('emits callStarted and callFinished events', async () => {
    const agent = makeSlowAgent(10);
    const arbiter = new CallArbiter(agent);
    const started = [];
    const finished = [];
    arbiter.on('callStarted', (env) => started.push(env));
    arbiter.on('callFinished', (env) => finished.push(env));

    const entry = arbiter.enqueue({ source: 'test', text: 'event-test' });
    await arbiter.waitForCompletion(entry.id);

    assert.equal(started.length, 1);
    assert.equal(started[0].text, 'event-test');
    assert.equal(finished.length, 1);
    assert.equal(finished[0].status, 'completed');
  });

  it('getStatus reflects current state', async () => {
    const agent = makeSlowAgent(50);
    const arbiter = new CallArbiter(agent);

    assert.equal(arbiter.getStatus().status, 'idle');

    const e1 = arbiter.enqueue({ source: 'test', text: 's1' });
    // May be 'running' or 'queued' depending on async scheduling
    const s = arbiter.getStatus();
    assert.ok(['queued', 'running'].includes(s.status));
    assert.ok(s.activeEnvelopeId === e1.id || s.queueLength > 0);

    await arbiter.waitForCompletion(e1.id);
    assert.equal(arbiter.getStatus().status, 'idle');
  });

  it('never runs two calls concurrently', async () => {
    let concurrentCount = 0;
    let maxConcurrent = 0;
    const agent = {
      onCall: async (text) => {
        concurrentCount++;
        maxConcurrent = Math.max(maxConcurrent, concurrentCount);
        await new Promise(r => setTimeout(r, 30));
        concurrentCount--;
        return 'ok';
      },
    };
    const arbiter = new CallArbiter(agent);

    const entries = [];
    for (let i = 0; i < 5; i++) {
      entries.push(arbiter.enqueue({ source: 'test', text: `c${i}` }));
    }
    await Promise.all(entries.map(e => arbiter.waitForCompletion(e.id)));

    assert.equal(maxConcurrent, 1, 'Should never have more than 1 concurrent onCall');
  });

  // ── Continuation (multi-segment envelope) tests ──

  it('runs multi-segment envelope with checkpoint continuation', async () => {
    const agent = makeCheckpointAgent({ checkpointId: 'cp-test' });
    const arbiter = new CallArbiter(agent);

    const entry = arbiter.enqueue({ source: 'test', text: 'do task with checkpoint' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'completed');
    assert.equal(finished.result, 'done after checkpoint');
    assert.equal(agent.calls.length, 2, 'should have 2 segments (checkpoint + continuation)');
    // System message should be injected before the user input
    assert.equal(agent.ctxMessages.length, 1, 'should have 1 system message for checkpoint continuation');
    assert.equal(agent.ctxMessages[0].role, 'system', 'continuation system message should have system role');
    assert.deepEqual(agent.checkpoints, ['cp-test'], 'checkpoint should be committed');
    assert.equal(finished._segmentCount, 2);
    assert.equal(finished._checkpointCount, 1);
  });

  it('runs checkpoint → explore → rollback → complete', async () => {
    const agent = makeCheckpointRollbackAgent();
    const arbiter = new CallArbiter(agent);

    const entry = arbiter.enqueue({ source: 'test', text: 'complex task' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'completed');
    assert.equal(finished.result, 'task completed after rollback');
    assert.equal(agent.calls.length, 3, 'should have 3 onCall segments');
    assert.deepEqual(agent.checkpoints, ['cp-1'], 'checkpoint cp-1 should be created');
    assert.deepEqual(agent.rollbacks, ['cp-1'], 'rollback to cp-1 should be executed');

    // Verify system messages are injected for both checkpoint and rollback
    assert.equal(agent.ctxMessages.length, 2, 'should have 2 system messages (checkpoint + rollback)');
    assert.equal(agent.ctxMessages[0].role, 'system', 'checkpoint continuation should have system role');
    assert.equal(agent.ctxMessages[1].role, 'system', 'rollback continuation should have system role');
  });

  it('does not start E2 while E1 has pending continuation', async () => {
    const agent = makeCheckpointAgent({ sessionSaveDelay: 20 });
    const arbiter = new CallArbiter(agent);

    const e1 = arbiter.enqueue({ source: 'test', text: 'E1 with checkpoint' });
    const e2 = arbiter.enqueue({ source: 'test', text: 'E2 should wait' });

    const [f1, f2] = await Promise.all([
      arbiter.waitForCompletion(e1.id),
      arbiter.waitForCompletion(e2.id),
    ]);

    assert.equal(f1.status, 'completed');
    assert.equal(f2.status, 'completed');
    assert.equal(f1.result, 'done after checkpoint');
    assert.equal(f2.result, 'done after checkpoint');

    // E1 should have 2 segments, E2 should have 1
    assert.equal(f1._segmentCount, 2, 'E1 should have 2 segments');
    assert.equal(f2._segmentCount, 1, 'E2 should have 1 segment');

    // E1 should fully complete before E2 starts
    const e1CallsEnd = 2; // E1 used calls[0] and calls[1]
    assert.ok(agent.calls.length >= 3, 'E1 + E2 should produce at least 3 calls');
  });

  it('fires callStarted/callFinished once per envelope, not per segment', async () => {
    const agent = makeCheckpointRollbackAgent();
    const arbiter = new CallArbiter(agent);
    const started = [];
    const finished = [];
    arbiter.on('callStarted', (env) => started.push(env));
    arbiter.on('callFinished', (env) => finished.push(env));

    const entry = arbiter.enqueue({ source: 'test', text: 'multi-segment' });
    await arbiter.waitForCompletion(entry.id);

    assert.equal(started.length, 1, 'callStarted should fire once per envelope');
    assert.equal(finished.length, 1, 'callFinished should fire once per envelope');
    assert.equal(finished[0].status, 'completed');
  });

  it('enforces maxSegments budget', async () => {
    let _continuation = null;
    const agent = {
      onCall: async () => {
        _continuation = { kind: 'checkpoint', checkpointId: 'cp-loop' };
        return 'looping';
      },
      consumeContinuationRequest: () => {
        const req = _continuation;
        _continuation = null;
        return req;
      },
      createNamedCheckpoint: async () => {},
    };

    const arbiter = new CallArbiter(agent);
    arbiter.continuationBudget = { maxSegments: 3, maxCheckpoints: 10, maxRollbacks: 10 };

    const entry = arbiter.enqueue({ source: 'test', text: 'infinite checkpoint loop' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'failed');
    assert.ok(finished.error.includes('maxSegments'), 'should fail with maxSegments budget error');
    assert.equal(finished._segmentCount, 4, 'should have tried 4 segments (3 max + 1 check)');
  });

  it('never retries framework step limits even when a feature is mounted', async () => {
    // Step-limit failures remain terminal; the API retry feature must not be consulted.
    const calls = [];
    let outcome = null;
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        if (calls.length === 1) {
          outcome = { status: 'failed', reason: 'limit_reached', response: '', steps: 40 };
          return '';
        }
        outcome = { status: 'completed', reason: 'completed', response: 'done', steps: 2 };
        return 'done';
      },
      getLastCallOutcome: () => outcome,
      consumeContinuationRequest: () => null,
      features: {
        get: (name) => {
          if (name !== 'force-continuation') return null;
          return { requestApiErrorContinuation: () => { assert.fail('step limit is not a network error'); } };
        },
      },
    };

    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'long task' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'failed');
    assert.equal(calls.length, 1);
    assert.equal(finished.outcome.reason, 'limit_reached');
  });

  it('closes envelope as failed on framework step limit without API retry', async () => {
    const calls = [];
    let outcome = null;
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        outcome = { status: 'failed', reason: 'limit_reached', response: '', steps: 40 };
        return '';
      },
      getLastCallOutcome: () => outcome,
      consumeContinuationRequest: () => null,
      features: { get: () => null },
    };

    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'long task' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'failed', 'no continuation → envelope fails honestly');
    assert.equal(calls.length, 1, 'no extra segment without continuation approval');
    assert.match(finished.error, /limit_reached/);
  });

  it('enforces maxCheckpoints budget', async () => {
    let _continuation = null;
    let segmentIdx = 0;
    const agent = {
      onCall: async () => {
        segmentIdx++;
        if (segmentIdx <= 4) {
          _continuation = { kind: 'checkpoint', checkpointId: `cp-${segmentIdx}` };
        }
        return 'ok';
      },
      consumeContinuationRequest: () => {
        const req = _continuation;
        _continuation = null;
        return req;
      },
      createNamedCheckpoint: async () => {},
    };

    const arbiter = new CallArbiter(agent);
    arbiter.continuationBudget = { maxSegments: 20, maxCheckpoints: 2, maxRollbacks: 10 };

    const entry = arbiter.enqueue({ source: 'test', text: 'too many checkpoints' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'failed');
    assert.ok(finished.error.includes('maxCheckpoints'), 'should fail with maxCheckpoints budget error');
    assert.equal(finished._checkpointCount, 3, 'should have tried 3 checkpoints (2 max + 1 check)');
  });

  it('enforces maxRollbacks budget', async () => {
    let _continuation = null;
    let segmentIdx = 0;
    const agent = {
      onCall: async () => {
        segmentIdx++;
        if (segmentIdx === 1) {
          _continuation = { kind: 'checkpoint', checkpointId: 'cp-1' };
        } else if (segmentIdx <= 5) {
          _continuation = { kind: 'rollback', checkpointId: 'cp-1', summary: 'failed again' };
        }
        return 'ok';
      },
      consumeContinuationRequest: () => {
        const req = _continuation;
        _continuation = null;
        return req;
      },
      createNamedCheckpoint: async () => {},
      rollbackToNamedCheckpoint: async () => {},
    };

    const arbiter = new CallArbiter(agent);
    arbiter.continuationBudget = { maxSegments: 20, maxCheckpoints: 10, maxRollbacks: 2 };

    const entry = arbiter.enqueue({ source: 'test', text: 'rollback loop' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'failed');
    assert.ok(finished.error.includes('maxRollbacks'), 'should fail with maxRollbacks budget error');
  });

  it('calls sessionSaveFn during barriers', async () => {
    const agent = makeCheckpointRollbackAgent();
    let saveCount = 0;
    const arbiter = new CallArbiter(agent);
    arbiter.sessionSaveFn = async () => { saveCount++; };

    const entry = arbiter.enqueue({ source: 'test', text: 'task' });
    await arbiter.waitForCompletion(entry.id);

    // checkpoint barrier saves once, rollback barrier saves once
    assert.equal(saveCount, 2, 'sessionSaveFn should be called for each barrier');
  });

  it('backward-compatible with agents lacking consumeContinuationRequest', async () => {
    const agent = {
      onCall: async (text) => `processed: ${text}`,
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'simple' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'completed');
    assert.equal(finished.result, 'processed: simple');
    assert.equal(finished._segmentCount, 1);
  });

  // ── Queued-input routing tests (post-supplement-removal) ──
  // After the useArbiterQueue / supplement mechanism was removed,
  // queued-input source envelopes go through the normal queue path,
  // NOT the supplement buffer. They wait for the active call to finish
  // and then execute as a new onCall. Mid-call injection is handled
  // by the react-loop HTTP dequeue path, not by CallArbiter.

  it('routes queued-input to normal queue when agent is busy', async () => {
    const agent = makeSlowAgent(50);
    const arbiter = new CallArbiter(agent);

    // First call starts immediately (agent idle)
    const e1 = arbiter.enqueue({ source: 'test', text: 'main task' });

    // Wait a tick so agent is definitely active
    await new Promise(r => setTimeout(r, 5));

    // queued-input while agent is busy — should be queued, NOT supplemented
    const entry = arbiter.enqueue({ source: 'queued-input', text: 'additional info' });

    assert.equal(entry.status, 'queued', 'queued-input should be queued, not supplemented');
    assert.ok(!entry.id.startsWith('supp-'), 'should not use supplement id prefix');

    // drainSupplements should always return empty (mechanism removed)
    assert.equal(arbiter.drainSupplements().length, 0);

    // Both should complete
    await arbiter.waitForCompletion(e1.id);
    await arbiter.waitForCompletion(entry.id);
  });

  it('clearQueued removes all queued envelopes including queued-input source', async () => {
    const agent = makeSlowAgent(100);
    const arbiter = new CallArbiter(agent);

    const e1 = arbiter.enqueue({ source: 'test', text: 'main' });
    await new Promise(r => setTimeout(r, 5));

    // Queue a queued-input envelope (would have been supplemented before)
    const q1 = arbiter.enqueue({ source: 'queued-input', text: 'supp1' });
    // Queue a regular call
    const e2 = arbiter.enqueue({ source: 'test', text: 'next' });

    // Register waitForCompletion BEFORE clearQueued (clearQueued resolves it)
    const q1Promise = arbiter.waitForCompletion(q1.id);
    const e2Promise = arbiter.waitForCompletion(e2.id);

    const cleared = arbiter.clearQueued('test cancel');
    // 2 queued envelopes (queued-input + regular)
    assert.equal(cleared, 2, 'should clear all queued envelopes');

    // Both should be cancelled
    const fq1 = await q1Promise;
    const f2 = await e2Promise;
    assert.equal(fq1.status, 'cancelled');
    assert.equal(f2.status, 'cancelled');
    assert.equal(f2.error, 'test cancel');

    await arbiter.waitForCompletion(e1.id);
  });

  it('an interrupt with a cause marks the cleared queued envelopes with it', async () => {
    const agent = makeSlowAgent(100);
    const arbiter = new CallArbiter(agent);

    const active = arbiter.enqueue({ source: 'test', text: 'main' });
    await new Promise(r => setTimeout(r, 5));
    // 工单的唤醒轮、普通轮与被清掉的排队项混在一起：只有带着原因的这一次
    // 中断给被清掉的轮次记原因（ADR-0063 2026-12-06 修订）。
    const wake = arbiter.enqueue({ source: 'shell', kind: 'reminder', text: 'background done' });
    const ordinary = arbiter.enqueue({ source: 'test', text: 'next' });
    const wakeDone = arbiter.waitForCompletion(wake.id);
    const ordinaryDone = arbiter.waitForCompletion(ordinary.id);
    const activeDone = arbiter.waitForCompletion(active.id);

    assert.deepEqual(arbiter.interruptActive('context rotation', { cause: 'context_rotation' }),
      { active: true, cleared: 2 });
    const [clearedWake, clearedOrdinary] = await Promise.all([wakeDone, ordinaryDone]);
    assert.equal(clearedWake.status, 'cancelled');
    assert.equal(clearedWake.interruptedBy, 'context_rotation',
      'a queued turn cleared by rotation carries the cause the running turn does');
    assert.equal(clearedOrdinary.interruptedBy, 'context_rotation');

    const withoutCause = arbiter.enqueue({ source: 'test', text: 'after' });
    const withoutCauseDone = arbiter.waitForCompletion(withoutCause.id);
    arbiter.interruptActive('plain interrupt');
    const finished = await withoutCauseDone;
    assert.equal(finished.status, 'cancelled');
    assert.equal('interruptedBy' in finished, false, 'no cause means no field');

    await activeDone;
  });

  it('stopping a turn clears ordinary queued work but still delivers retained reminders', async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const calls = [];
    const arbiter = new CallArbiter({ onCall: async text => {
      calls.push(text);
      if (text === 'main') { entered.resolve(); await release.promise; }
      return 'done';
    } });
    const active = arbiter.enqueue({ text: 'main' });
    await entered.promise;
    const ordinary = arbiter.enqueue({ text: 'ordinary' });
    const reminder = arbiter.enqueue({ text: 'result', kind: 'reminder', retainOnInterrupt: true });
    const ordinaryDone = arbiter.waitForCompletion(ordinary.id);
    const reminderDone = arbiter.waitForCompletion(reminder.id);
    const activeDone = arbiter.waitForCompletion(active.id);
    const stopped = arbiter.interruptActive('user stopped', { retainReminders: true });
    release.resolve();
    assert.deepEqual(stopped, { active: true, cleared: 1 });
    assert.equal((await activeDone).status, 'cancelled');
    assert.equal((await ordinaryDone).status, 'cancelled');
    assert.equal((await reminderDone).status, 'completed');
    assert.deepEqual(calls, ['main', 'result']);
  });

  it('does not launch a continuation after the active envelope is interrupted', async () => {
    let releaseFirstCall;
    let continuation = null;
    const calls = [];
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        await new Promise((resolve) => { releaseFirstCall = resolve; });
        continuation = { kind: 'checkpoint', checkpointId: 'late-checkpoint' };
        return 'interrupted segment result';
      },
      consumeContinuationRequest: () => {
        const value = continuation;
        continuation = null;
        return value;
      },
      createNamedCheckpoint: async () => {},
      getContext: () => ({ add() {} }),
    };
    const arbiter = new CallArbiter(agent);
    const envelope = arbiter.enqueue({ source: 'test', text: 'main' });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const interruption = arbiter.interruptActive('user stopped', { clearQueue: true });
    assert.equal(interruption.active, true);
    releaseFirstCall();

    const finished = await arbiter.waitForCompletion(envelope.id);
    assert.equal(finished.status, 'cancelled');
    assert.equal(finished.error, 'user stopped');
    assert.deepEqual(calls, ['main'], 'continuation must not become a second onCall');
    assert.equal(continuation, null, 'late continuation request should be consumed and discarded');
  });

  it('queued-input arriving during interrupt is processed after call finishes', async () => {
    let releaseMain;
    const calls = [];
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        if (calls.length === 1) {
          // First call blocks until released
          await new Promise((resolve) => { releaseMain = resolve; });
        }
        return 'done';
      },
    };
    const arbiter = new CallArbiter(agent);
    const envelope = arbiter.enqueue({ source: 'test', text: 'main' });
    await new Promise((resolve) => setTimeout(resolve, 5));

    // Interrupt with clearQueue=true — clears any pending items
    arbiter.interruptActive('user stopped', { clearQueue: true });

    // queued-input arrives while interrupt is unwinding — goes to normal queue
    const entry = arbiter.enqueue({ source: 'queued-input', text: 'late arrival' });
    assert.equal(entry.status, 'queued', 'queued-input should be queued normally');
    releaseMain();

    // The interrupted call should be cancelled
    const finished = await arbiter.waitForCompletion(envelope.id);
    assert.equal(finished.status, 'cancelled');

    // The late-arrival queued-input should execute after the interrupted call finishes
    const entryResult = await arbiter.waitForCompletion(entry.id);
    assert.equal(entryResult.status, 'completed');
    assert.deepEqual(calls, ['main', 'late arrival']);

    assert.equal(arbiter.getStatus().status, 'idle');
  });

  it('queued-input auto-processes after current call finishes', async () => {
    const agent = makeSlowAgent(30);
    const arbiter = new CallArbiter(agent);

    const e1 = arbiter.enqueue({ source: 'test', text: 'task1' });
    await new Promise(r => setTimeout(r, 5));

    // queued-input while busy — goes to normal queue
    const q1 = arbiter.enqueue({ source: 'queued-input', text: 'follow-up' });

    // Wait for e1 to complete
    await arbiter.waitForCompletion(e1.id);

    // The queued-input should be auto-processed by _kick in finally
    // Wait for it to complete
    const q1Result = await arbiter.waitForCompletion(q1.id);
    assert.equal(q1Result.status, 'completed');

    // Everything settled
    await new Promise(r => setTimeout(r, 50));
    assert.equal(arbiter.getStatus().status, 'idle');
  });

  it('drainSupplements always returns empty array (mechanism removed)', () => {
    const arbiter = new CallArbiter({ onCall: async () => '' });
    const result = arbiter.drainSupplements();
    assert.deepEqual(result, []);
  });

  it('_drainViewerQueuedInputs: picks up leftover messages after call completion', async () => {
    // Simulates: call completes, react-loop missed a queued message (e.g. maxTurns),
    // CallArbiter's safety net drains it from ViewerWorker and enqueues as new call.
    //
    // We stand up a tiny HTTP server that mimics the ViewerWorker dequeue endpoint.
    const http = await import('node:http');
    const queue = [
      { text: 'leftover-1' },
      { text: 'leftover-2', images: [{ type: 'image', source_type: 'base64', media_type: 'image/png', data: 'AAAA' }] },
    ];

    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url?.includes('/dequeue-input')) {
        if (req.headers.authorization !== 'Bearer test-viewer-token') {
          res.writeHead(401);
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (queue.length > 0) {
          res.end(JSON.stringify({ input: queue.shift() }));
        } else {
          res.end(JSON.stringify({ input: null }));
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    await listenHttp(server);
    const port = server.address().port;
    const prevViewerPort = process.env.AGENTDEV_VIEWER_PORT;
    const prevInternalToken = process.env.PROTOCLAW_INTERNAL_TOKEN;
    process.env.AGENTDEV_VIEWER_PORT = String(port);
    process.env.PROTOCLAW_INTERNAL_TOKEN = 'test-viewer-token';

    const agent = makeSlowAgent(10);
    agent.agentId = 'test-drain-agent';
    const arbiter = new CallArbiter(agent);

    // Run a normal call first
    const e1 = arbiter.enqueue({ source: 'test', text: 'main-task' });
    await arbiter.waitForCompletion(e1.id);

    // After the call, _drainViewerQueuedInputs should have run in .finally()
    // and enqueued the 2 leftover messages. 两条 leftover 由仲裁器串行执行
    // （第二条 waiting-for-active），负载下完成时间不固定：轮询等条件成立，
    // 不用固定 sleep。
    try {
      await waitForCond(() => agent.callLog.length === 3 && arbiter.getStatus().status === 'idle');

      // The agent should have processed all 3 messages: main-task + 2 leftovers
      assert.equal(agent.callLog.length, 3, 'agent should have processed main + 2 drained messages');
      assert.equal(agent.callLog[0].text, 'main-task');
      assert.equal(agent.callLog[1].text, 'leftover-1');
      assert.equal(agent.callLog[2].text, 'leftover-2');

      assert.equal(arbiter.getStatus().status, 'idle');
    } finally {
      // 断言失败也必须释放资源：未关闭的 server 句柄会挂住测试子进程
      // （--test-isolation=process 下父 runner 等子进程退出，整个套件卡死）
      server.closeAllConnections();
      server.close();
      if (prevViewerPort === undefined) delete process.env.AGENTDEV_VIEWER_PORT;
      else process.env.AGENTDEV_VIEWER_PORT = prevViewerPort;
      if (prevInternalToken === undefined) delete process.env.PROTOCLAW_INTERNAL_TOKEN;
      else process.env.PROTOCLAW_INTERNAL_TOKEN = prevInternalToken;
    }
  });

  it('passes reminder identity to onCall and drops it on continuation segments', async () => {
    const onCallArgs = [];
    const agent = {
      onCall: async (text, images, activations, metadata, options) => {
        onCallArgs.push({ text, options });
        return 'ok';
      },
    };
    const arbiter = new CallArbiter(agent);

    const reminder = arbiter.enqueue({ source: 'shell', text: '[后台任务 bg-1 已完成]', kind: 'reminder' });
    await arbiter.waitForCompletion(reminder.id);
    const plain = arbiter.enqueue({ source: 'viewer-input', text: 'hello' });
    await arbiter.waitForCompletion(plain.id);

    assert.equal(onCallArgs.length, 2);
    // reminder envelope：身份只随首段传给 onCall（kind + source）
    assert.deepEqual(onCallArgs[0].options, { kind: 'reminder', source: 'shell' });
    // 普通 envelope：kind 不传（框架走缺省 user 分支），source 身份透传
    // （ADR-0031 步骤一：user command 的 source 同样进框架 CallOutcome）
    assert.deepEqual(onCallArgs[1].options, { source: 'viewer-input' });
  });

  it('drain preserves the reminder kind of leftover mailbox items', async () => {
    const http = await import('node:http');
    const queue = [
      { text: '[后台任务 bg-3 已完成]', kind: 'reminder', source: 'shell', sourceRef: 'bg-3' },
    ];
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url?.includes('/dequeue-input')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (queue.length > 0) {
          res.end(JSON.stringify({ input: queue.shift() }));
        } else {
          res.end(JSON.stringify({ input: null }));
        }
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    await listenHttp(server);
    const prevViewerPort = process.env.AGENTDEV_VIEWER_PORT;
    process.env.AGENTDEV_VIEWER_PORT = String(server.address().port);

    const onCallArgs = [];
    const agent = {
      agentId: 'test-drain-reminder-agent',
      onCall: async (text, images, activations, metadata, options) => {
        onCallArgs.push({ text, options });
        return 'ok';
      },
    };
    const arbiter = new CallArbiter(agent);

    const e1 = arbiter.enqueue({ source: 'test', text: 'main-task' });
    await arbiter.waitForCompletion(e1.id);
    await waitForCond(() => onCallArgs.length === 2 && arbiter.getStatus().status === 'idle');

    // busy 期间积压的 reminder 在 call 结束后被安全网捞起时必须保住身份，
    // 不能退化成 user 消息落账；sourceRef（ADR-0031 步骤一）同样随项转正，
    // 其执行随新 envelope 的 turn 事件可被关联回原提交
    try {
      assert.equal(onCallArgs.length, 2);
      assert.equal(onCallArgs[1].text, '[后台任务 bg-3 已完成]');
      assert.deepEqual(onCallArgs[1].options, { kind: 'reminder', source: 'shell', sourceRef: 'bg-3' });
    } finally {
      // 同上：断言失败也必须释放 server 句柄与环境变量
      server.closeAllConnections();
      server.close();
      if (prevViewerPort === undefined) delete process.env.AGENTDEV_VIEWER_PORT;
      else process.env.AGENTDEV_VIEWER_PORT = prevViewerPort;
    }
  });

  // ── Interrupt timing matrix (state-kernel 迁移基线，计划 §1.4 清单 8) ──
  // 特征测试：锁死 _interruptRequested 布尔 + 3 处检查点（段首 / onCall 返回后 /
  // 障碍后）+ 无 active envelope 的现状裁决。只记录现状、不判断对错；
  // 阶段 2 中断检查点收敛时以本矩阵为对照基线。
  // 落点全部用受控 Promise / fake agent 钩子精确编排，不依赖 sleep 竞态。

  function makeGate() {
    let open;
    const closed = new Promise((resolve) => { open = resolve; });
    return { closed, open };
  }

  it('interrupt before the segment-start check cancels without starting the next onCall segment', async () => {
    // 落点：多段 envelope 的"障碍后检查"已放行、下一段"段首检查"尚未执行
    // （下一段 onCall 尚未开始）。编排：continuation 系统消息注入发生在两个
    // 检查点之间（同步、无 await），在其 ctx.add 钩子里置位中断即可精确落点。
    const calls = [];
    let _continuation = null;
    let arbiter;
    const ctxMessages = [];
    const checkpoints = [];
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        if (calls.length === 1) {
          _continuation = { kind: 'checkpoint', checkpointId: 'cp-seg-start' };
          return 'checkpoint registered';
        }
        return 'segment 2 (must never run)';
      },
      consumeContinuationRequest: () => {
        const req = _continuation;
        _continuation = null;
        return req;
      },
      createNamedCheckpoint: async (id) => { checkpoints.push(id); },
      getContext: () => ({
        add: (msg) => {
          ctxMessages.push(msg);
          // 此刻障碍后检查已通过、段首检查未到——中断恰好落在段首检查前
          arbiter.interruptActive('interrupt before segment start');
        },
      }),
    };
    arbiter = new CallArbiter(agent);
    const started = [];
    const finishedEvents = [];
    arbiter.on('callStarted', (env) => started.push(env));
    arbiter.on('callFinished', (env) => finishedEvents.push(env));

    const entry = arbiter.enqueue({ source: 'test', text: 'task' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'cancelled');
    assert.equal(finished.error, 'interrupt before segment start');
    assert.deepEqual(calls, ['task'], 'second segment must never start');
    assert.equal(finished._segmentCount, 1);
    assert.deepEqual(checkpoints, ['cp-seg-start'], 'barrier fully completed before the interrupt landed');
    assert.equal(ctxMessages.length, 1, 'interrupt landed during the continuation system-message injection');
    assert.equal(started.length, 1, 'callStarted fires exactly once per envelope');
    assert.equal(finishedEvents.length, 1, 'callFinished fires exactly once per envelope');
    assert.equal(finishedEvents[0].status, 'cancelled');
  });

  it('interrupt while onCall is pending cancels after onCall returns without starting any continuation', async () => {
    const calls = [];
    let _continuation = null;
    const onCallEntered = makeGate();
    const releaseOnCall = makeGate();
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        onCallEntered.open();
        await releaseOnCall.closed; // onCall 悬挂期间置位中断
        _continuation = { kind: 'checkpoint', checkpointId: 'late-registration' };
        return 'segment result';
      },
      consumeContinuationRequest: () => {
        const req = _continuation;
        _continuation = null;
        return req;
      },
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'main' });
    await onCallEntered.closed; // 确认 onCall 已开始并悬挂，此刻置位中断

    arbiter.interruptActive('interrupt mid-call');
    releaseOnCall.open(); // onCall 返回 → "onCall 返回后"检查点裁决

    const finished = await arbiter.waitForCompletion(entry.id);
    assert.equal(finished.status, 'cancelled');
    assert.equal(finished.error, 'interrupt mid-call');
    assert.deepEqual(calls, ['main'], 'no continuation segment may start');
    assert.equal(finished._segmentCount, 1);
    assert.equal(agent.consumeContinuationRequest(), null, 'late-registered continuation must be consumed and discarded');
    assert.equal(arbiter.getStatus().status, 'idle');
  });

  it('interrupt between onCall return and the outcome branch outranks the outcome terminal state', async () => {
    // 落点：onCall 已返回、结构化 outcome 正在观察（第二个检查点之前）。
    // 编排：getLastCallOutcome 在 onCall 的 await 恢复后同步调用——在其内部
    // 置位中断，使中断标志与 outcome=cancelled 同时在场，锁定裁决优先级：
    // 中断检查点先于 outcome 终态分支生效。
    const calls = [];
    let _continuation = null;
    let arbiter;
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        _continuation = { kind: 'checkpoint', checkpointId: 'pre-outcome' };
        return 'segment result';
      },
      consumeContinuationRequest: () => {
        const req = _continuation;
        _continuation = null;
        return req;
      },
      getLastCallOutcome: () => {
        arbiter.interruptActive('interrupt at outcome observation');
        return {
          status: 'cancelled',
          reason: 'cancelled',
          steps: 2,
          error: { message: 'cancelled by user stop' },
        };
      },
    };
    arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'main' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'cancelled');
    // 关键裁决：error 是中断理由而非 outcome.error.message——
    // 若 outcome 终态分支胜出，这里会是 'cancelled by user stop'
    assert.equal(finished.error, 'interrupt at outcome observation');
    // outcome 仍被完整记录（观察先于检查点），证明中断介入点在其后
    assert.equal(finished.outcome.status, 'cancelled');
    assert.equal(finished.outcome.error.message, 'cancelled by user stop');
    assert.equal(finished._segmentCount, 1);
    assert.equal(agent.consumeContinuationRequest(), null, 'continuation must not leak past the interrupt checkpoint');
  });

  it('interrupt inside the checkpoint barrier await cancels after the barrier without entering the next segment', async () => {
    const calls = [];
    let _continuation = null;
    const barrierEntered = makeGate();
    const releaseBarrier = makeGate();
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        _continuation = { kind: 'checkpoint', checkpointId: 'cp-barrier' };
        return 'checkpoint registered';
      },
      consumeContinuationRequest: () => {
        const req = _continuation;
        _continuation = null;
        return req;
      },
      createNamedCheckpoint: async () => {
        barrierEntered.open();
        await releaseBarrier.closed; // 障碍悬挂期间置位中断
      },
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'main' });
    await barrierEntered.closed; // 确认障碍已进入并悬挂，此刻置位中断

    arbiter.interruptActive('interrupt during barrier');
    releaseBarrier.open(); // 障碍完成 → 障碍后检查点裁决

    const finished = await arbiter.waitForCompletion(entry.id);
    assert.equal(finished.status, 'cancelled');
    assert.equal(finished.error, 'interrupt during barrier');
    assert.deepEqual(calls, ['main'], 'must not enter the next segment');
    assert.equal(finished._segmentCount, 1);
    assert.equal(finished._checkpointCount, 1, 'the barrier itself completed (checkpoint committed)');
    assert.equal(arbiter.getStatus().status, 'idle');
  });

  it('interruptActive with no active envelope reports inactive and cancels the entire queue', async () => {
    const calls = [];
    const agent = {
      onCall: async (text) => { calls.push(text); return `done:${text}`; },
    };
    const arbiter = new CallArbiter(agent);

    // 完全空闲：无 active、无积压
    assert.deepEqual(arbiter.interruptActive('idle interrupt'), { active: false, cleared: 0 });

    // 构造"无 active envelope 但队列非空"的唯一窗口：E1 收口的 finally 里
    // _activeEnvelope 已置 null，而 drain → _kick 的微任务尚未运行；
    // waitForCompletion(E1) 的 await 恰好恢复在该窗口内（微任务 FIFO 保证）。
    const e1 = arbiter.enqueue({ source: 'test', text: 'first' });
    const e2 = arbiter.enqueue({ source: 'test', text: 'second' });
    const e3 = arbiter.enqueue({ source: 'test', text: 'third' });
    const e2Promise = arbiter.waitForCompletion(e2.id);
    const e3Promise = arbiter.waitForCompletion(e3.id);

    const f1 = await arbiter.waitForCompletion(e1.id);
    assert.equal(f1.status, 'completed');

    // 窗口内：E1 已收口，E2/E3 仍在队列等待被推迟的 _kick 拾起
    assert.equal(arbiter.getStatus().activeEnvelopeId, null);
    assert.equal(arbiter.getStatus().queueLength, 2);

    const result = arbiter.interruptActive('no active interrupt');
    assert.deepEqual(result, { active: false, cleared: 2 });

    const [f2, f3] = await Promise.all([e2Promise, e3Promise]);
    assert.equal(f2.status, 'cancelled');
    assert.equal(f2.error, 'no active interrupt');
    assert.equal(f3.status, 'cancelled');
    assert.equal(f3.error, 'no active interrupt');
    assert.deepEqual(calls, ['first'], 'queued envelopes must never execute');

    // 被推迟的 _kick 在空队列上空转
    await new Promise(r => setTimeout(r, 5));
    assert.equal(arbiter.getStatus().status, 'idle');
  });

  // ── _status 三态观察（计划 §1.4 清单 9）──
  // 特征测试：只锁现状。注意现状与计划措辞有出入——
  // 空闲 enqueue 后 getStatus() 观察到的是 running（enqueue 内先置 queued，
  // _kick 同步接管即改写为 running，'queued' 不可从空闲态外部观察）；
  // 运行中再 enqueue 反而落到 queued（enqueue 无条件置 queued，_kick 因
  // active 直接返回）——queued 在此的语义是"有积压"，与"是否已启动"正交。

  it('_status transitions: idle->running takeover, queued backlog while running, clearQueued fallback', async () => {
    const calls = [];
    const firstCallGate = makeGate();
    const agent = {
      onCall: async (text) => {
        calls.push(text);
        if (calls.length === 1) await firstCallGate.closed; // E1 悬挂以观察运行中状态
        return `done:${text}`;
      },
    };
    const arbiter = new CallArbiter(agent);

    // 空闲态
    assert.equal(arbiter.getStatus().status, 'idle');

    // 空闲时 enqueue：_kick 同步接管，观察值直接是 running
    const e1 = arbiter.enqueue({ source: 'test', text: 'first' });
    assert.equal(arbiter.getStatus().status, 'running');
    assert.equal(arbiter.getStatus().activeEnvelopeId, e1.id);
    assert.equal(arbiter.getStatus().queueLength, 0);

    // 运行中再 enqueue：状态变为 queued（积压标志），active 不变
    arbiter.enqueue({ source: 'test', text: 'second' });
    assert.equal(arbiter.getStatus().status, 'queued');
    assert.equal(arbiter.getStatus().activeEnvelopeId, e1.id, 'E1 remains the active envelope');
    assert.equal(arbiter.getStatus().queueLength, 1);

    // clearQueued 回落：active 存在 → running
    //（active 不存在 → idle 的分支由上方"无 active envelope"用例覆盖）
    assert.equal(arbiter.clearQueued('status probe'), 1);
    assert.equal(arbiter.getStatus().status, 'running');
    assert.equal(arbiter.getStatus().queueLength, 0);

    // E1 完成、队列已空 → finally 回落 idle
    firstCallGate.open();
    await arbiter.waitForCompletion(e1.id);
    assert.equal(arbiter.getStatus().status, 'idle');
    assert.deepEqual(calls, ['first'], 'cleared envelope must never execute');
  });
});

// ── C3 增量特征：中断事件队列 + _drainInterrupts（阶段 2 收敛）──
// interruptActive 不再写 envelope 任何字段：中断事件进 arbiter 级队列，
// 由 _runEnvelope 的三个 drain 点（段首 / onCall settle 后 / barrier settle 后）
// 收口。以下用例只锁增量语义；既有 36 用例是更全面的对照基线。

describe('CallArbiter interrupt event queue (C3)', () => {
  function makeGate() {
    let open;
    const closed = new Promise((resolve) => { open = resolve; });
    return { closed, open };
  }

  it('takes the last reason when multiple interrupt events queue for the same envelope', async () => {
    // 末值语义：旧机制下每次 interruptActive 都覆盖 envelope.error，最后
    // 一次的 reason 胜出；事件队列等价映射为取末条事件的 reason。
    const onCallEntered = makeGate();
    const releaseOnCall = makeGate();
    const agent = {
      onCall: async () => {
        onCallEntered.open();
        await releaseOnCall.closed; // onCall 悬挂期间排队多条中断事件
        return 'segment result';
      },
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'main' });
    await onCallEntered.closed;

    arbiter.interruptActive('first stop');
    arbiter.interruptActive('second stop');
    releaseOnCall.open(); // onCall 返回 → drain 点 1 裁决

    const finished = await arbiter.waitForCompletion(entry.id);
    assert.equal(finished.status, 'cancelled');
    assert.equal(finished.error, 'second stop', 'the last queued reason wins');
    assert.equal(finished._segmentCount, 1);
    assert.equal(arbiter.getStatus().status, 'idle');
  });

  it('silently drops interrupt events whose target envelope has already closed', async () => {
    // D6 宽容分支：E1 已终态、_activeEnvelope 尚未置 null 的 finally 窗口内
    // 到达的中断事件，目标已收口——后续 envelope 的 drain 必须静默丢弃，
    // 不得影响后续 envelope 的裁决，也不得对已收口 envelope 补写任何字段。
    const calls = [];
    const agent = {
      onCall: async (text) => { calls.push(text); return `done:${text}`; },
    };
    const arbiter = new CallArbiter(agent);
    let lateInterruptResult = null;
    arbiter.on('callFinished', (env) => {
      if (env.text === 'E1' && lateInterruptResult === null) {
        // 此刻 env 已 completed（终态），_activeEnvelope 仍指向它
        lateInterruptResult = arbiter.interruptActive('late for E1');
      }
    });

    const e1 = arbiter.enqueue({ source: 'test', text: 'E1' });
    const f1 = await arbiter.waitForCompletion(e1.id);
    assert.equal(f1.status, 'completed');
    assert.equal(f1.error, null, 'a closed envelope must not be mutated by a late interrupt event');
    assert.deepEqual(lateInterruptResult, { active: true, cleared: 0 });
    assert.equal(arbiter._interruptEvents.length, 1, 'late event sits in the queue until the next drain');

    // E2 正常执行：drain 在队列中找不到指向自己的事件，迟到条目被静默丢弃
    const e2 = arbiter.enqueue({ source: 'test', text: 'E2' });
    const f2 = await arbiter.waitForCompletion(e2.id);
    assert.equal(f2.status, 'completed');
    assert.equal(f2.result, 'done:E2');
    assert.equal(f2.error, null);
    assert.deepEqual(calls, ['E1', 'E2'], 'the late event must not affect the next envelope');
    assert.equal(arbiter._interruptEvents.length, 0, 'unmatched late entries are dropped by the drain');
  });

  it('does not enqueue interrupt events when there is no active envelope', async () => {
    const agent = { onCall: async () => 'ok' };
    const arbiter = new CallArbiter(agent);

    // 完全空闲：无 active、无积压
    assert.deepEqual(arbiter.interruptActive('idle interrupt'), { active: false, cleared: 0 });
    assert.equal(arbiter._interruptEvents.length, 0, 'idle interrupt must not leave residue in the event queue');

    // 跑完一个 envelope 回到 idle 后再中断：同样不入队
    const e1 = arbiter.enqueue({ source: 'test', text: 'main' });
    await arbiter.waitForCompletion(e1.id);
    await new Promise((resolve) => setTimeout(resolve, 5)); // 等 finally 链落定（_activeEnvelope 置 null）
    assert.deepEqual(arbiter.interruptActive('idle again'), { active: false, cleared: 0 });
    assert.equal(arbiter._interruptEvents.length, 0, 'no residual garbage after a completed envelope');
  });
});

describe('CallArbiter PreCallStart admission', () => {
  function createAdmissionTestAgent({ blockReminderUntil } = {}) {
    const calls = [];
    let holdReminders = true;
    const agent = {
      onCallDetailed: async (text, images, activations, metadata, options, callbacks) => {
        if (holdReminders && options?.kind === 'reminder') {
          if (blockReminderUntil) await blockReminderUntil();
          const error = new Error('human takeover required');
          error.code = 'call_admission_denied';
          error.reason = 'human takeover required';
          throw error;
        }
        await callbacks?.onAdmitted?.();
        calls.push({ text, kind: options?.kind });
        return { response: 'ok', status: 'completed', reason: 'completed', steps: 0 };
      },
    };
    return { agent, calls, releaseReminders() { holdReminders = false; } };
  }

  it('defers a denied reminder without starting it, then runs it after a human call is admitted', async () => {
    const { agent, calls, releaseReminders } = createAdmissionTestAgent();
    const arbiter = new CallArbiter(agent);
    const started = [];
    arbiter.on('callStarted', (entry) => started.push(entry.text));

    const reminder = arbiter.enqueue({ source: 'shell', kind: 'reminder', text: 'background result' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reminder.status, 'deferred');
    assert.deepEqual(calls, []);
    assert.deepEqual(started, []);
    assert.equal(arbiter.getStatus().deferredCount, 1);

    releaseReminders();
    const human = arbiter.enqueue({ source: 'viewer-input', kind: 'user', text: 'continue manually' });
    await arbiter.waitForCompletion(human.id);
    await arbiter.waitForCompletion(reminder.id);

    assert.deepEqual(calls, [
      { text: 'continue manually', kind: undefined },
      { text: 'background result', kind: 'reminder' },
    ]);
    assert.deepEqual(started, ['continue manually', 'background result']);
  });

  it('keeps a denied reminder deferred when human input queues before denial returns', async () => {
    let releaseDenial;
    const denialStarted = new Promise(resolve => { releaseDenial = resolve; });
    const { agent, calls, releaseReminders } = createAdmissionTestAgent({
      blockReminderUntil: () => denialStarted,
    });
    const arbiter = new CallArbiter(agent);

    const reminder = arbiter.enqueue({ source: 'shell', kind: 'reminder', text: 'background result' });
    await new Promise(resolve => setImmediate(resolve));
    const human = arbiter.enqueue({ source: 'viewer-input', kind: 'user', text: 'take over now' });
    releaseReminders();
    releaseDenial();

    await arbiter.waitForCompletion(human.id);
    await arbiter.waitForCompletion(reminder.id);
    assert.deepEqual(calls, [
      { text: 'take over now', kind: undefined },
      { text: 'background result', kind: 'reminder' },
    ]);
  });
});

describe('CallArbiter source identity passthrough (ADR-0031 step 1)', () => {
  it('forwards envelope sourceRef to onCall turn options on the first segment', async () => {
    const onCallArgs = [];
    const agent = {
      onCall: async (text, images, activations, metadata, options) => {
        onCallArgs.push({ text, images, activations, metadata, options });
        return 'ok';
      },
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'thread', sourceRef: 'cmd-1', text: 'main' });
    await arbiter.waitForCompletion(entry.id);

    assert.equal(onCallArgs.length, 1);
    assert.equal(onCallArgs[0].options?.sourceRef, 'cmd-1', 'first segment carries the dispatch identity');
  });

  it('forwards durable input receipt and acknowledgement callback through the real envelope path', async () => {
    const args = [];
    const receipt = { commandId: 'cmd-17', threadId: 'thread-3', headGeneration: 4, leaseId: 'lease-8', sessionId: 'session-9', runtimeInstanceId: 'runtime-2' };
    const acknowledgeInputReceipt = async (identity) => { args.push({ acknowledged: identity }); };
    const agent = {
      onCallDetailed: async (...callArgs) => {
        args.push({ callOptions: callArgs[4] });
        await callArgs[4].acknowledgeInputReceipt(callArgs[4].inputReceipt);
        return { response: 'ok', status: 'completed' };
      },
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'thread', text: 'task', inputReceipt: receipt, acknowledgeInputReceipt });
    await arbiter.waitForCompletion(entry.id);

    assert.deepEqual(args[0].callOptions.inputReceipt, receipt);
    assert.deepEqual(args[1].acknowledged, receipt);
  });

  it('passes user-command source to onCall; envelope source is always a label (unknown fallback)', async () => {
    const onCallArgs = [];
    const agent = {
      onCall: async (text, images, activations, metadata, options) => {
        onCallArgs.push({ options });
        return 'ok';
      },
    };
    const arbiter = new CallArbiter(agent);
    // user command（source=thread）：source 身份进框架（ADR-0031 步骤一）
    const withSource = arbiter.enqueue({ source: 'thread', text: 'dispatched task' });
    await arbiter.waitForCompletion(withSource.id);
    assert.deepEqual(onCallArgs[0].options, { source: 'thread' });

    // 无显式 source 的 envelope：enqueue 兜底 'unknown' 标签同样透传——
    // source 只是来源标签，框架侧不因它改变落地形态
    const anonymous = arbiter.enqueue({ text: 'plain turn' });
    await arbiter.waitForCompletion(anonymous.id);
    assert.deepEqual(onCallArgs[1].options, { source: 'unknown' });
  });

  it('merges consumedSourceRefs across segments; pendingWakeups follow the current segment facts', async () => {
    // 多段 envelope：每段 onCall 的 outcome 会覆盖观察对象。已消费身份是
    // 历史事实，跨段累积不丢；pendingWakeups 以当前段为准——框架只在仍有
    // 待唤醒工作时携带该字段，续跑段不带 = 当前无 pending，终态不得继承
    // 先前段的过时快照（一度 suspended 不等于永远 pending，ADR-0031 步骤一）。
    let segment = 0;
    const outcomes = [
      { status: 'continued', reason: 'suspended', sourceRef: 'cmd-1', consumedSourceRefs: ['cmd-a'], pendingWakeups: [{ source: 'shell', id: 'bg-9', summary: 'npm test' }] },
      { status: 'completed', reason: 'completed', sourceRef: 'cmd-1', consumedSourceRefs: ['cmd-b'] },
    ];
    const agent = {
      onCall: async () => 'ok',
      getLastCallOutcome: () => outcomes[Math.min(segment, outcomes.length - 1)],
      // 首段登记 checkpoint 续跑请求 → arbiter 跑第二段
      consumeContinuationRequest: () => (segment++ === 0 ? { kind: 'checkpoint', checkpointId: 'cp-1' } : null),
      clearNamedCheckpoints: () => {},
      createNamedCheckpoint: async () => {},
      getContext: () => ({ add: () => {} }),
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'thread', sourceRef: 'cmd-1', text: 'main' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'completed');
    assert.deepEqual(finished.outcome.consumedSourceRefs, ['cmd-a', 'cmd-b'], 'consumed identity accumulates across segments');
    assert.equal(
      finished.outcome.pendingWakeups, undefined,
      'terminal segment without pendingWakeups clears the stale suspended-segment snapshot',
    );
    // 末段仍挂起时：当前段的 pendingWakeups 照常透传
    const suspendedOnly = new CallArbiter({
      onCall: async () => 'ok',
      getLastCallOutcome: () => ({ status: 'continued', reason: 'suspended', pendingWakeups: [{ source: 'shell', id: 'bg-1', summary: 'x' }] }),
    });
    const e2 = suspendedOnly.enqueue({ source: 'thread', text: 'y' });
    const f2 = await suspendedOnly.waitForCompletion(e2.id);
    assert.deepEqual(f2.outcome.pendingWakeups, [{ source: 'shell', id: 'bg-1', summary: 'x' }]);
  });

  it('keeps reminder turn options and adds sourceRef together', async () => {
    const onCallArgs = [];
    const agent = {
      onCall: async (text, images, activations, metadata, options) => {
        onCallArgs.push({ options });
        return 'ok';
      },
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'shell', sourceRef: 'cmd-r1', kind: 'reminder', text: 'notify' });
    await arbiter.waitForCompletion(entry.id);

    assert.deepEqual(onCallArgs[0].options, { kind: 'reminder', source: 'shell', sourceRef: 'cmd-r1' });
  });

  it('records outcome.sourceRef and consumedSourceRefs on the terminal envelope', async () => {
    const agent = {
      onCall: async () => 'ok',
      getLastCallOutcome: () => ({
        status: 'completed',
        reason: 'completed',
        steps: 1,
        sourceRef: 'cmd-1',
        consumedSourceRefs: ['cmd-2'],
      }),
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'thread', sourceRef: 'cmd-1', text: 'main' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'completed');
    assert.equal(finished.outcome.sourceRef, 'cmd-1');
    assert.deepEqual(finished.outcome.consumedSourceRefs, ['cmd-2']);
  });
});

// ── 交付文本落到 envelope.result ──
//
// 真实 agent（走 onCallDetailed）返回的是 CallOutcome 对象，最终文本在
// outcome.response；只有旧 onCall 路径直接返回字符串。两条路径都必须让
// envelope.result 拿到交付文本——IM 网关、结果镜像、线程轮次事件的
// resultText 全依赖它。曾因只判 typeof result === 'string' 让真实路径
// 恒为空串，端到端实测才发现（turn.completed 缺 resultText）。
describe('CallArbiter delivered text (envelope.result)', () => {
  it('reads outcome.response when onCallDetailed returns a CallOutcome', async () => {
    const agent = {
      async onCallDetailed() {
        return {
          status: 'completed',
          reason: 'completed',
          response: 'SECOND_OK',
          steps: 1,
          startedAt: Date.now(),
          finishedAt: Date.now(),
        };
      },
      getLastCallOutcome: () => ({ status: 'completed', reason: 'completed', steps: 1 }),
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'thread', text: 'ping' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'completed');
    assert.equal(finished.result, 'SECOND_OK', '交付文本必须来自 outcome.response');
  });

  it('still reads the plain string when the agent only implements onCall', async () => {
    const agent = { onCall: async () => 'legacy-result' };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'test', text: 'ping' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.result, 'legacy-result', '旧路径语义不变');
  });

  it('empty outcome.response yields empty string, not undefined', async () => {
    const agent = {
      async onCallDetailed() {
        return { status: 'completed', reason: 'completed', response: '', steps: 0 };
      },
    };
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({ source: 'thread', text: 'silent' });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.result, '', '空交付是空串，消费端据空串判无结果');
  });
});

// ── 轮次继续权撤销（ADR-0066）──
//
// 仲裁器是宿主侧的唯一撤销入口：stopTurn 与每条打断路径都经
// interruptActive → agent.revokeExecutionTurn。整轮结局在 _kick 的 finally
// 里 await agent.finishExecutionTurn，且必须先于 callFinished 监听器完成
// ——监听器会落盘与投影这一轮，归属本轮的后台工作也依赖收口先发生。

function createRevocationAgent({ onCall: customOnCall, ...rest } = {}) {
  const log = { revoked: [], begun: [], finished: [], events: [] };
  const agent = {
    async onCall(text) {
      log.events.push(`onCall:${text}`);
      if (customOnCall) return customOnCall(text);
      return `done:${text}`;
    },
    beginExecutionTurn(turnId) {
      log.events.push(`begin:${turnId}`);
      log.begun.push(turnId);
    },
    async finishExecutionTurn(turnId, outcome) {
      log.events.push(`finish:${turnId}`);
      log.finished.push({ turnId, outcome });
      await rest.finishDelay?.();
    },
    revokeExecutionTurn(turnId, cause) {
      // Mirrors the framework: only the first revocation of a turn is recorded,
      // later calls return null (the reason stays the first one reported).
      log.events.push(`revoke:${turnId}`);
      if (log.revoked.some(entry => entry.turnId === turnId)) return null;
      log.revoked.push({ turnId, cause });
      return { turnId, cause, revokedAt: Date.now(), callActive: rest.callActive === true };
    },
    isExecutionTurnRevoked() { return false; },
    ...rest,
  };
  return { agent, log };
}

describe('CallArbiter turn revocation (ADR-0066)', () => {
  it('settles the turn exactly once before callFinished listeners run', async () => {
    const order = [];
    const { agent, log } = createRevocationAgent({
      finishDelay: async () => { order.push('finish-hook'); },
    });
    const arbiter = new CallArbiter(agent);
    arbiter.on('callFinished', () => { order.push('callFinished'); });
    const entry = arbiter.enqueue({ id: 'turn-1', source: 'test', text: 'hello' });
    await arbiter.waitForCompletion(entry.id);

    assert.deepEqual(log.begun, ['turn-1'], 'the hosted turn begins under its envelope id');
    assert.equal(log.finished.length, 1, 'finishExecutionTurn runs exactly once');
    assert.equal(log.finished[0].turnId, 'turn-1');
    assert.equal(log.finished[0].outcome.status, 'completed');
    assert.deepEqual(order, ['finish-hook', 'callFinished'],
      'the enclosing turn must settle before its completion listeners persist or project it');
  });

  it('revokes the turn when a targeted stop is accepted, without a direct agent.interrupt call', async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { agent, log } = createRevocationAgent({
      async onCall() { entered.resolve(); return release.promise; },
      callActive: true,
      finishDelay: async () => {},
    });
    let interruptCalls = 0;
    agent.interrupt = () => { interruptCalls++; return true; };
    const arbiter = new CallArbiter(agent, {
      turnControl: { permitSegment: async () => 'permitted', finishTurn: async () => 'finished' },
    });
    const entry = arbiter.enqueue({ id: 'turn-stop', source: 'test', text: 'long task' });
    const done = arbiter.waitForCompletion(entry.id);
    await entered.promise;

    assert.equal(arbiter.stopTurn({ operationId: 'op-1', turnId: entry.id }), 'accepted');
    assert.deepEqual(log.revoked, [{ turnId: 'turn-stop', cause: 'user' }],
      'the bound turn is revoked exactly once with the user cause');
    assert.equal(interruptCalls, 0, 'the arbiter must not call agent.interrupt directly');

    release.resolve('');
    const finished = await done;
    assert.equal(finished.status, 'cancelled');
    assert.equal(log.finished.length, 1, 'a cancelled turn still settles exactly once');
  });

  it('keeps the revocation record so callActive decides input-request cancellation', async t => {
    const cancelCalls = [];
    t.mock.method(DebugHub.getInstance(), 'cancelInputRequests', (agentId, reason) => cancelCalls.push({ agentId, reason }));
    for (const callActive of [true, false]) {
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      const { agent } = createRevocationAgent({
        async onCall() { entered.resolve(); return release.promise; },
        callActive,
        finishDelay: async () => {},
      });
      agent.interrupt = () => assert.fail('stopTurn must not delegate to agent.interrupt');
      const arbiter = new CallArbiter(agent, {
        turnControl: { permitSegment: async () => 'permitted', finishTurn: async () => 'finished' },
      });
      const entry = arbiter.enqueue({ id: `turn-call-${callActive}`, source: 'test', text: 'long task' });
      const done = arbiter.waitForCompletion(entry.id);
      await entered.promise;
      assert.equal(arbiter.stopTurn({ operationId: `op-${callActive}`, turnId: entry.id }), 'accepted');
      release.resolve('');
      await done;
    }
    assert.deepEqual(cancelCalls.map(call => call.reason), ['The bound turn was stopped'],
      'only a revocation taken while an execution segment was running cancels input requests');
  });

  it('settles a turn stopped before its segment was admitted', async () => {
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const { agent, log } = createRevocationAgent({ finishDelay: async () => {} });
    const arbiter = new CallArbiter(agent, {
      turnControl: {
        async permitSegment() { entered.resolve(); await resume.promise; return 'stopping'; },
        finishTurn: async () => 'finished',
      },
    });
    const entry = arbiter.enqueue({ id: 'turn-pre', source: 'test', text: 'never runs' });
    const done = arbiter.waitForCompletion(entry.id);
    await entered.promise;
    assert.equal(arbiter.stopTurn({ operationId: 'op-pre', turnId: entry.id }), 'accepted');
    resume.resolve();

    const finished = await done;
    assert.equal(finished.status, 'cancelled');
    assert.equal(log.finished.length, 1, 'a pre-segment stop still settles the turn');
    assert.equal(log.finished[0].turnId, 'turn-pre');
    assert.equal(log.finished[0].outcome.status, 'cancelled');
    assert.equal(log.begun.length, 0, 'the segment never started');
  });

  it('cancels a reminder whose owner turn was revoked before admission', async () => {
    let modelCalls = 0;
    const { agent } = createRevocationAgent({
      async onCall() { modelCalls++; return 'should not run'; },
      isExecutionTurnRevoked: turnId => turnId === 'dead-turn',
      finishDelay: async () => {},
    });
    const arbiter = new CallArbiter(agent, {
      turnControl: { permitSegment: async () => 'permitted', finishTurn: async () => 'finished' },
    });
    const entry = arbiter.enqueue({
      id: 'reminder-1', source: 'shell', kind: 'reminder', text: 'background done',
      ownerTurnIds: ['dead-turn'],
    });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'cancelled');
    assert.equal(finished.interruptedBy, 'owner_revoked');
    assert.equal(modelCalls, 0, 'an orphaned reminder must never reach the model');
  });

  it('cancels an orphaned reminder at the loop head without host turn control', async () => {
    let modelCalls = 0;
    const { agent, log } = createRevocationAgent({
      async onCall() { modelCalls++; return 'should not run'; },
      isExecutionTurnRevoked: turnId => turnId === 'dead-turn',
    });
    const arbiter = new CallArbiter(agent);
    const entry = arbiter.enqueue({
      id: 'reminder-2', source: 'shell', kind: 'reminder', text: 'background done',
      ownerTurnIds: ['dead-turn'],
    });
    const finished = await arbiter.waitForCompletion(entry.id);

    assert.equal(finished.status, 'cancelled');
    assert.equal(finished.interruptedBy, 'owner_revoked');
    assert.equal(modelCalls, 0);
    assert.equal(log.finished.length, 1, 'the rejected reminder still settles its turn');
    assert.equal(log.finished[0].outcome.status, 'cancelled');
  });
});
