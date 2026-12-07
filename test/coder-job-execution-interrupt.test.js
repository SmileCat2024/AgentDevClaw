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
    outcome: { pendingWakeups: [{ source: 'shell', id: 'owned-bg', workScope: 'execution' }] } });
  execution.onUserInterrupt({ active: true });
  assert.equal(execution.inspect().meta.fact, null, 'an unrelated active turn can be stopped without ending the job');
  execution.onUserInterrupt({ active: false });
  assert.equal(execution.inspect().meta.activeExecutionId, null);
  assert.equal(execution.inspect().meta.fact.kind, 'uncertain');
});

test('publishing and acknowledging an interruption does not certify process exit', async () => {
  const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
  const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
    arbiter: { getStatus: () => ({ status: 'idle' }), enqueue() {} }, tracksProcesses: () => true });
  const { runtimeIdentity } = execution.inspect().meta;
  const grant = { ...identity, runtimeIdentity, executionId: 'execution', jobId: 'job', instruction: 'work' };
  assert.equal(execution.start(grant).ok, true);
  let exited = false;
  await execution.runInTurn({ id: grant.executionId }, async () => {
    execution.getProcessTracker()({ hasExited: () => exited, stop() {} });
  });
  await execution.onCallFinished({ id: grant.executionId, status: 'cancelled' });
  const drain = { drainRuntimeIdentity: runtimeIdentity, drainExecutionId: grant.executionId };
  const interrupted = execution.inspect(drain).meta;
  assert.equal(interrupted.fact.kind, 'uncertain');
  assert.equal(interrupted.drainedExecutionId, undefined);
  const acknowledged = execution.inspect({ ...drain, runtimeIdentity, acknowledgedExecutionId: grant.executionId }).meta;
  assert.equal(acknowledged.idle, true);
  assert.equal(acknowledged.drainedExecutionId, undefined);
  exited = true;
  assert.equal(execution.inspect(drain).meta.drainedExecutionId, grant.executionId);
  assert.equal(execution.start(grant).ok, false, 'the old execution cannot start again');
});

test('a session pending snapshot cannot give an older Shell task ownership of a new job', async () => {
  const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
  const reports = [];
  const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
    arbiter: { getStatus: () => ({ status: 'idle' }), enqueue() {} }, hasLiveBackground: () => false,
    registerReport: async report => reports.push(report.report) });
  assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);
  await execution.onCallFinished({ id: 'execution', status: 'completed', result: 'job reply',
    outcome: { pendingWakeups: [{ source: 'shell', id: 'older-ordinary-task' }] } });
  await execution.onCallFinished({ id: 'wake', kind: 'reminder', source: 'shell', status: 'completed',
    metadata: { shell: { taskIds: ['older-ordinary-task'] } }, result: 'unrelated reply' });
  assert.deepEqual(reports, ['job reply']);
});

test('canceling the job while an ordinary turn is busy revokes a queued owned wakeup', async () => {
  const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
  const turns = [];
  const reports = [];
  let status = { status: 'idle' };
  const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
    arbiter: { getStatus: () => status, enqueue: turn => turns.push(turn),
      interruptActive: () => assert.fail('cancellation must not interrupt the ordinary turn') },
    registerReport: async report => reports.push(report) });
  const grant = { ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'work' };
  assert.equal(execution.start(grant).ok, true);
  await execution.onCallFinished({ id: 'execution', status: 'completed',
    outcome: { pendingWakeups: [{ source: 'shell', id: 'task', workScope: 'execution' }] } });
  status = { status: 'running', activeEnvelopeId: 'ordinary' };
  execution.deliverWakeup({ eventId: 'shell-event', workScope: 'execution', text: 'Shell exited' });
  assert.equal(execution.cancel(grant).ok, true);
  const wake = turns.at(-1);
  await assert.rejects(execution.runInTurn(wake, () => assert.fail('revoked wakeup must not run')),
    /authorization is no longer active/);
  await execution.onCallFinished({ ...wake, status: 'failed' });
  assert.equal(execution.inspect().meta.fact?.kind, 'canceled');
  assert.deepEqual(reports, []);
});

for (const interrupted of [true, false]) {
  test(`only an owned Shell wakeup can settle the job (${interrupted ? 'interrupted' : 'completed'})`, async () => {
    const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
    const reports = [];
    const turns = [];
    const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
      arbiter: { getStatus: () => ({ status: 'idle' }), enqueue: turn => turns.push(turn) }, hasLiveBackground: () => false,
      registerReport: async report => reports.push(report) });
    assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
      executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);
    await execution.onCallFinished({ id: 'execution', status: 'completed',
      outcome: { pendingWakeups: [{ source: 'shell', id: 'owned-bg', workScope: 'execution' }] } });
    const wake = (taskId, status) => execution.onCallFinished({ id: taskId, kind: 'reminder', source: 'shell', status,
      metadata: { shell: { taskIds: [taskId] } }, result: 'complete report' });
    await wake('foreign-bg', 'completed');
    assert.equal(execution.inspect().meta.fact, null);
    assert.equal(reports.length, 0);
    // A similarly shaped mailbox reminder cannot authorize a job turn, even
    // when it names a task that really belongs to that job.
    await wake('owned-bg', 'completed');
    assert.equal(reports.length, 0);
    execution.deliverWakeup({ eventId: 'shell-event', workScope: 'execution', workIds: ['owned-bg'], text: 'Shell exited' });
    await execution.onCallFinished({ ...turns.at(-1), status: interrupted ? 'cancelled' : 'completed', result: 'complete report' });
    assert.equal(execution.inspect().meta.fact.kind, interrupted ? 'uncertain' : 'result');
    assert.deepEqual(reports.map(report => report.report), interrupted ? [] : ['complete report']);
  });
}

test('cancellation reports its cause and keeps the wakeup owner turn ids on the reminder envelope', async () => {
  const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
  const turns = [];
  const interrupts = [];
  let status = { status: 'idle' };
  const execution = createCoderJobExecution({
    agent: { getRuntimeInputIdentity: () => identity, interrupt: cause => interrupts.push(cause) },
    arbiter: {
      getStatus: () => status,
      enqueue: turn => turns.push(turn),
      interruptActive: (reason, options) => interrupts.push({ reason, ...options }),
    },
    registerReport: async () => assert.fail('a cancelled job publishes no completion report'),
  });
  assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);

  status = { status: 'running', activeEnvelopeId: 'execution' };
  execution.deliverWakeup({ eventId: 'shell-event', workScope: 'execution', text: 'Shell exited',
    workIds: ['owned-bg'], ownerTurnIds: ['execution'] });
  assert.deepEqual(turns.at(-1).ownerTurnIds, ['execution'],
    'the reminder carries the turn that owns the background work');

  assert.equal(execution.cancel({ runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job' }).ok, true);
  assert.deepEqual(interrupts[0], { reason: 'coder job cancellation requested', clearQueue: false,
    cause: 'coder-job-cancel' }, 'the cancellation cause is reported to the arbiter');
  assert.deepEqual(interrupts[1], 'coder-job-cancel',
    'the direct agent.interrupt is retained so the observable contract keeps interruptedBy');
});

test('a wakeup without owner turn ids carries none', async () => {
  const identity = { threadId: 'coder', sessionId: 's', headGeneration: 1 };
  const turns = [];
  const execution = createCoderJobExecution({ agent: { getRuntimeInputIdentity: () => identity },
    arbiter: { getStatus: () => ({ status: 'idle' }), enqueue: turn => turns.push(turn) },
    registerReport: async () => {} });
  assert.equal(execution.start({ ...identity, runtimeIdentity: execution.inspect().meta.runtimeIdentity,
    executionId: 'execution', jobId: 'job', instruction: 'work' }).ok, true);
  execution.deliverWakeup({ eventId: 'shell-event', workScope: 'execution', text: 'Shell exited', workIds: ['bg-1'] });
  assert.equal('ownerTurnIds' in turns.at(-1), false, 'session-owned work carries no turn ownership');
});
