import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createCoderJobExecution } from '../scripts/coder-job-execution.js';

test('stopping a suspended Coder ends the grant without claiming its background work has stopped', async () => {
  const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
  const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
    arbiter: { getStatus: () => ({ status: 'idle' }), enqueue() {} }, hasLiveBackground: () => true,
    registerReport: async () => assert.fail('stop cannot publish a completion report') });
  assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);
  await execution.onCallFinished({ id: 'execution', status: 'completed',
    outcome: { pendingWakeups: [{ source: 'shell', id: 'owned-bg' }] } });
  execution.onUserInterrupt({ active: true });
  assert.equal(execution.inspect().meta.fact, null, 'an unrelated active turn can be stopped without ending the job');
  execution.onUserInterrupt({ active: false });
  assert.equal(execution.inspect().meta.activeExecutionId, null);
  assert.equal(execution.inspect().meta.fact.kind, 'uncertain');
});

for (const interrupted of [true, false]) {
  test(`only an owned Shell wakeup can settle the job (${interrupted ? 'interrupted' : 'completed'})`, async () => {
    const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
    const reports = [];
    const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
      arbiter: { getStatus: () => ({ status: 'idle' }), enqueue() {} }, hasLiveBackground: () => false,
      registerReport: async report => reports.push(report) });
    assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
      executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);
    await execution.onCallFinished({ id: 'execution', status: 'completed',
      outcome: { pendingWakeups: [{ source: 'shell', id: 'owned-bg' }] } });
    const wake = (taskId, status) => execution.onCallFinished({ id: taskId, kind: 'reminder', source: 'shell', status,
      metadata: { shell: { taskIds: [taskId] } }, result: 'complete report' });
    await wake('foreign-bg', 'completed');
    assert.equal(execution.inspect().meta.fact, null);
    assert.equal(reports.length, 0);
    await wake('owned-bg', interrupted ? 'cancelled' : 'completed');
    assert.equal(execution.inspect().meta.fact.kind, interrupted ? 'uncertain' : 'result');
    assert.deepEqual(reports.map(report => report.report), interrupted ? [] : ['complete report']);
  });
}
