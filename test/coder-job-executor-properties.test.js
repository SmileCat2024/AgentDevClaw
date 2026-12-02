import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fc from 'fast-check';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';
import { createCoderJobExecutor } from '../server/coder-job-executor.js';

test('one missed inspection can recover; repeated misses publish an interruption without replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'claw-job-unresponsive-'));
  const ledger = openCoderJobLedger(root);
  try {
    const thread = { threadId: 'coder', workspaceId: 'coder', status: 'open', headSessionId: 'session' };
    const runtime = {};
    let unavailable = false;
    let activeExecutionId;
    let starts = 0;
    const submit = requestKey => ledger.submit({ targetThreadId: 'coder', recipientThreadId: 'origin', requestKey, instruction: requestKey });
    const { jobId } = submit('first');
    const next = submit('second');
    const host = createCoderJobExecutor({ ledger, core: { getThread: async () => thread, headGeneration: () => 1,
      store: { update: async (_id, mutate) => mutate(thread) } }, archive: { isArchived: async () => false },
      getRuntime: () => runtime, request: async (_child, msg) => {
        if (msg.operation === 'start') { starts++; activeExecutionId = msg.executionId; return { ok: true }; }
        if (unavailable) return { ok: false, error: 'IPC timeout' };
        return { ok: true, meta: { runtimeIdentity: 'worker', threadId: 'coder', sessionId: 'session', headGeneration: 1,
          idle: !activeExecutionId, activeExecutionId } };
      } });
    await host.scan();
    unavailable = true;
    await host.scan();
    assert.equal(ledger.get(jobId).state, 'running');
    unavailable = false;
    await host.scan();
    unavailable = true;
    await host.scan();
    assert.equal(ledger.get(jobId).state, 'running', 'a successful inspection cleared prior misses');
    await host.scan();
    assert.equal(ledger.get(jobId).result?.outcome, 'interrupted');
    assert.equal(ledger.get(jobId).uncertainty, 'execution_runtime_unresponsive');
    unavailable = false;
    await host.scan();
    assert.equal(ledger.get(next.jobId).state, 'queued');
    assert.equal(starts, 1);
  } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
});

// Model only the transport at the child-process seam. The host logic and both
// SQLite connections are real. The oracle is the count of observed starts,
// independent of either the host's receipt or the ledger's execution state.
test('ambiguous IPC cannot restart the same job or turn a late result into a new outcome', async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom('delivered', 'lost-before-start', 'lost-after-start'),
    fc.boolean(), fc.boolean(), fc.boolean(),
    async (startDelivery, loseResultRead, loseReceipt, replaceRuntime) => {
      const root = mkdtempSync(join(tmpdir(), 'claw-job-executor-property-'));
      const ledger = openCoderJobLedger(root);
      const reader = openCoderJobLedger(root);
      try {
        const threadId = 'coder-thread';
        const thread = { threadId, workspaceId: 'coder', status: 'open', headSessionId: 'session' };
        const { jobId } = ledger.submit({ targetThreadId: threadId, recipientThreadId: 'origin', requestKey: 'key', instruction: 'work' });
        const next = ledger.submit({ targetThreadId: threadId, recipientThreadId: 'origin', requestKey: 'next', instruction: 'other work' });
        const starts = [];
        let runtime = { id: 'runtime-A', active: null, fact: null };
        let cutRead = loseResultRead;
        let cutReceipt = loseReceipt;
        const host = createCoderJobExecutor({ ledger, core: { getThread: async () => thread, headGeneration: () => 1,
          store: { update: async (_id, mutate) => mutate(thread) } },
          archive: { isArchived: async () => false }, getRuntime: () => runtime, wakeRuntime: async () => assert.fail('head is live'),
          request: async (child, msg) => {
            if (msg.operation === 'start') {
              if (msg.jobId === jobId && startDelivery === 'lost-before-start') return { ok: false };
              starts.push(msg.jobId);
              child.active = msg.executionId;
              return { ok: msg.jobId !== jobId || startDelivery !== 'lost-after-start' };
            }
            if (msg.acknowledgedExecutionId) {
              assert.notEqual(reader.get(child.fact.jobId).state, 'running', 'ack must observe durable settlement');
              if (cutReceipt) { cutReceipt = false; return { ok: false }; }
              child.fact = null;
            } else if (child.fact && cutRead) {
              cutRead = false;
              return { ok: false };
            }
            return { ok: true, meta: { runtimeIdentity: child.id, activeExecutionId: child.active,
              threadId, sessionId: thread.headSessionId, headGeneration: 1,
              idle: !child.active && !child.fact, fact: child.fact } };
          },
        });
        await host.scan();
        assert.equal(reader.get(jobId).state, 'running', 'grant is durable even without IPC response');
        const executionId = reader.inspectExecution(threadId).executionId;
        const report = { jobId, executionId, outcome: 'completed', report: 'evidence', runtimeIdentity: runtime.id };
        if (runtime.active) await host.registerReport(runtime, report);
        if (replaceRuntime) runtime = { id: 'runtime-B', active: null, fact: null };
        else if (runtime.active) {
          runtime.active = null;
          runtime.fact = { jobId, executionId, kind: 'result' };
        }
        for (let i = 0; i < 5; i++) await host.scan();
        const published = !replaceRuntime && startDelivery !== 'lost-before-start';
        assert.equal(reader.get(jobId).state, published ? 'completed' : 'uncertain');
        assert.equal(starts.filter(id => id === jobId).length, startDelivery === 'lost-before-start' ? 0 : 1);
        assert.equal(reader.get(next.jobId).state, published ? 'running' : 'queued');
        if (published) assert.deepEqual(reader.pendingAcceptance('origin').map(x => x.result.report), ['evidence']);
        else assert.throws(() => ledger.finish({ jobId, executionId, outcome: 'completed', report: 'late' }),
          { code: 'execution_not_running' });
      } finally {
        reader.close();
        ledger.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  ), { seed: Number(process.env.FAST_CHECK_SEED ?? 6302), numRuns: Number(process.env.FAST_CHECK_NUM_RUNS ?? 48) });
});
