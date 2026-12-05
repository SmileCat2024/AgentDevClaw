import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Agent } from '@agentdevjs/core';
import { BG_AGGREGATION_WINDOW_MS, ShellFeature } from '@agentdevjs/shell-feature';
import { CallArbiter } from '../server/call-arbiter.js';
import { createCoderJobExecution } from '../scripts/coder-job-execution.js';
import { createCoderJobExecutor } from '../server/coder-job-executor.js';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';

// Real Agent, Shell registration/aggregation, Arbiter, executor and SQLite.
// Only OS exit, the model, IPC and the ordinary Viewer queue are controlled.
// The cap matches the test below: this case takes ~0.3s alone, but the full
// suite runs every file in parallel and inflates wall clock several times over.
test('a mixed Shell batch during a busy ordinary turn delivers only the owned reply to the ledger', { timeout: 4000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-job-shell-ownership-'));
  const ledger = openCoderJobLedger(dir);
  const identity = { threadId: 'coder', sessionId: 'coder-session', headGeneration: 1 };
  const thread = { threadId: identity.threadId, workspaceId: 'coder', status: 'open', headSessionId: identity.sessionId };
  const foreign = new EventEmitter();
  const owned = new EventEmitter();
  const ordinaryMail = [];
  const busy = Promise.withResolvers();
  const release = Promise.withResolvers();
  const scopeNotice = Promise.withResolvers();
  const runtime = {};
  let shell;
  const register = (child, command) => shell.getBgRegistry().register(child, {
    command, workdir: dir, access: shell.getBackgroundAccess(), intervalMs: 60_000, quietAfterMs: 30_000,
  });
  const modelInputs = [];
  const standby = taskId => ({ content: 'waiting for Shell',
    toolCalls: [{ id: `standby-${taskId}`, name: 'bg_tune', arguments: { taskId, then: 'standby' } }],
  });
  const replies = [
    () => { register(foreign, 'foreign command'); return 'prior ordinary reply'; },
    () => standby('bg-1'),
    () => { register(owned, 'owned command'); return 'premature job reply'; },
    () => standby('bg-2'),
    async () => { busy.resolve(); await release.promise; return 'ordinary reply'; },
    () => 'ordinary Shell reply',
    () => {
      // 工单轮现在在步骤边界消费会话输入（ADR-0063 2026-12-05 第二批）：
      // 第一条回复排入一条普通输入，下一步并入同一轮，由第二条回复收尾。
      ordinaryMail.push({ text: 'ordinary input during owned wakeup', source: 'web' });
      return 'premature job reply during wakeup';
    },
    () => 'real job result',
  ];
  const agent = new Agent({ llm: { chat: async messages => {
    modelInputs.push(messages.at(-1).content);
    const reply = await replies.shift()();
    return typeof reply === 'string' ? { content: reply } : reply;
  } } });
  agent.setRuntimeInputIdentity(identity);
  const arbiter = new CallArbiter(agent, {
    runInTurn: (envelope, run) => execution.runInTurn(envelope, run),
    // Keep the real arbiter, but don't send a request to an actual host.
    turnControl: { permitSegment: async () => 'permitted', finishTurn: async () => 'finished' },
  });
  const host = createCoderJobExecutor({ ledger, getRuntime: () => runtime,
    core: { getThread: async () => thread, headGeneration: () => 1, store: { update: async (_id, fn) => fn(thread) } },
    archive: { isArchived: async () => false }, request: async (_runtime, msg) => execution[msg.operation](msg) });
  const execution = createCoderJobExecution({ agent, arbiter, registerReport: report => host.registerReport(runtime, report) });
  let lastEffect;
  arbiter.on('callFinished', turn => (lastEffect = execution.onCallFinished(turn)));
  shell = new ShellFeature({ workspaceDir: dir, sessionId: identity.sessionId, requireBackgroundDisposition: true,
    scopedWakeup: { getWorkScope: execution.getWorkScope, deliver(event) {
      execution.deliverWakeup(event);
      scopeNotice.resolve(event);
    } },
  });
  agent.use(shell);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url).endsWith('/user-turn')) {
      ordinaryMail.push(JSON.parse(options.body));
      return Response.json({ success: true });
    }
    if (String(url).endsWith('/command-input/claim')) return new Response(null, { status: 204 });
    assert.match(String(url), /\/dequeue-input$/);
    return Response.json({ input: ordinaryMail.shift() ?? null });
  });
  const runTurn = async text => arbiter.waitForCompletion(arbiter.enqueue({ source: 'test', text }).id);
  try {
    await runTurn('prior ordinary turn');
    const { jobId } = ledger.submit({ targetThreadId: thread.threadId,
      recipientThreadId: 'origin', requestKey: 'key', instruction: 'do job' });
    await host.tick(thread.threadId);
    const initial = await arbiter.waitForCompletion(execution.inspect().meta.activeExecutionId);
    assert.equal(initial.result, 'waiting for Shell');
    assert.match(modelInputs[1], /仍在运行：bg-1。/);
    assert.match(modelInputs[3], /仍在运行：bg-2。/);
    assert.equal(ledger.get(jobId).result, null);
    const ordinary = runTurn('later ordinary turn');
    await busy.promise;
    // Advance the real batching window without spending the test's wall-clock budget.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      foreign.emit('close', 0);
      owned.emit('close', 0);
      t.mock.timers.tick(BG_AGGREGATION_WINDOW_MS);
    } finally {
      t.mock.timers.reset();
    }
    const event = await scopeNotice.promise;
    assert.match(event.text, /owned command/);
    assert.doesNotMatch(event.text, /foreign command/);
    assert.equal(ledger.get(jobId).result, null, 'neither the ongoing ordinary turn nor Shell exit publishes a result');
    const settled = Promise.withResolvers();
    arbiter.on('callFinished', turn => {
      if (turn.sourceRef === event.eventId) settled.resolve(lastEffect);
    });
    release.resolve();
    assert.equal((await ordinary).result, 'ordinary Shell reply');
    await settled.promise;
    await host.tick(thread.threadId);
    assert.deepEqual(ledger.get(jobId).result, { outcome: 'completed', report: 'real job result' });
    assert.deepEqual(ledger.pendingAcceptance('origin').map(job => job.result.report), ['real job result']);
    assert.match(modelInputs[5], /foreign command/);
    assert.doesNotMatch(modelInputs[5], /owned command/);
    assert.match(modelInputs[6], /owned command/);
    assert.doesNotMatch(modelInputs[6], /foreign command/);
    // 步骤边界并入的输入没有新开一轮：它被同一工单轮消费（模型上下文里出现
    // 其正文），工单结果仍是该轮的最后一条自有回复。
    assert.equal(modelInputs.length, 8);
    assert.match(modelInputs[7], /ordinary input during owned wakeup/);
    assert.deepEqual(ordinaryMail, [], 'the queued input was consumed inside the job turn');
  } finally {
    release.resolve();
    foreign.emit('close', 0);
    owned.emit('close', 0);
    await arbiter.close('test complete');
    await shell.onDestroy();
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});

// 轮次继续权撤销的第一阶段验收场景（ADR-0066）：无人值守执行开启
// bindBackgroundTasksToTurn 后，用户停止工单的执行轮 → 归属该轮的后台任务
// 在收口时被终止，它迟到的提醒在准入前被拒绝，工单以中断收场；归属会话的
// 任务跨轮存活。
test('stopping a job turn kills the background work it owns and blocks its late reminder', { timeout: 4000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-job-turn-ownership-'));
  const ledger = openCoderJobLedger(dir);
  const identity = { threadId: 'coder', sessionId: 'coder-session', headGeneration: 1 };
  const thread = { threadId: identity.threadId, workspaceId: 'coder', status: 'open', headSessionId: identity.sessionId };
  // Fake children: the registry only needs an event surface here, but the
  // settle path kills owned tasks, so a no-op kill keeps the OS path quiet.
  const fakeChild = () => Object.assign(new EventEmitter(), { pid: undefined, kill() {} });
  const owned = fakeChild();
  const sessionOwned = fakeChild();
  const modelInputs = [];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const runtime = {};
  let shell;
  const replies = [
    () => 'prior ordinary reply',
    async () => {
      shell.getBgRegistry().register(owned, { command: 'owned command', workdir: dir,
        access: shell.getBackgroundAccess(), intervalMs: 60_000, quietAfterMs: 30_000 });
      entered.resolve();
      await release.promise;
      return 'job reply that never gets published';
    },
  ];
  const agent = new Agent({ llm: { chat: async messages => {
    modelInputs.push(messages.at(-1).content);
    const reply = await replies.shift()();
    return { content: reply };
  } } });
  agent.setRuntimeInputIdentity(identity);
  const arbiter = new CallArbiter(agent, {
    runInTurn: (envelope, run) => execution.runInTurn(envelope, run),
    turnControl: { permitSegment: async () => 'permitted', finishTurn: async () => 'finished' },
  });
  const host = createCoderJobExecutor({ ledger, getRuntime: () => runtime,
    core: { getThread: async () => thread, headGeneration: () => 1, store: { update: async (_id, fn) => fn(thread) } },
    archive: { isArchived: async () => false }, request: async (_runtime, msg) => execution[msg.operation](msg) });
  const execution = createCoderJobExecution({ agent, arbiter, registerReport: report => host.registerReport(runtime, report) });
  arbiter.on('callFinished', turn => execution.onCallFinished(turn));
  shell = new ShellFeature({ workspaceDir: dir, sessionId: identity.sessionId, bindBackgroundTasksToTurn: true });
  agent.use(shell);
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/dequeue-input')) return Response.json({ input: null });
    return new Response(null, { status: 204 });
  });
  // These fake children carry no real PID. Report a POSIX platform for the
  // duration of the test so the settlement's kill path stays inert instead of
  // spawning taskkill against an undefined PID.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
  try {
    await arbiter.waitForCompletion(arbiter.enqueue({ source: 'test', text: 'prior ordinary turn' }).id);
    // Session-owned work: registered while no turn holds the authority.
    assert.equal(agent.getExecutionTurnId(), null);
    shell.getBgRegistry().register(sessionOwned, { command: 'session command', workdir: dir,
      access: shell.getBackgroundAccess(), intervalMs: 60_000, quietAfterMs: 30_000 });
    const sessionTaskId = shell.getBgRegistry().list().at(-1).id;

    const { jobId } = ledger.submit({ targetThreadId: thread.threadId,
      recipientThreadId: 'origin', requestKey: 'key', instruction: 'do job' });
    await host.tick(thread.threadId);
    const executionId = execution.inspect().meta.activeExecutionId;
    await entered.promise;
    const ownedTaskId = shell.getBgRegistry().list().find(task => task.command === 'owned command').id;
    assert.equal(agent.getExecutionTurnId(), executionId, 'the job turn owns the work it started');

    assert.equal(arbiter.stopTurn({ operationId: 'stop-job', turnId: executionId }), 'accepted');
    // The stub model does not observe the abort signal; release it so the call
    // unwinds and the turn can settle.
    release.resolve();
    const finished = await arbiter.waitForCompletion(executionId);
    assert.equal(finished.status, 'cancelled');
    assert.equal(shell.getBgRegistry().get(ownedTaskId).status, 'killed',
      'the task owned by the stopped turn is terminated when the turn settles');
    assert.equal(shell.getBgRegistry().get(sessionTaskId).status, 'running',
      'work owned by the session survives the turn it did not belong to');
    assert.equal(execution.inspect().meta.fact.kind, 'uncertain', 'the job ends interrupted, not completed');
    assert.equal(ledger.get(jobId).result, null);

    // A reminder from the killed work arriving late is rejected before admission.
    const callsBefore = modelInputs.length;
    const late = arbiter.enqueue({ source: 'shell', kind: 'reminder', text: 'owned command exited',
      ownerTurnIds: [executionId] });
    const lateDone = await arbiter.waitForCompletion(late.id);
    assert.equal(lateDone.status, 'cancelled');
    assert.equal(lateDone.interruptedBy, 'owner_revoked');
    assert.equal(modelInputs.length, callsBefore, 'the late reminder never opens a new turn');
  } finally {
    release.resolve();
    owned.emit('close', 0);
    sessionOwned.emit('close', 0);
    Object.defineProperty(process, 'platform', platform);
    await arbiter.close('test complete');
    await shell.onDestroy();
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  }
});
