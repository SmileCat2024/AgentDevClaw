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
test('a mixed Shell batch during a busy ordinary turn delivers only the owned reply to the ledger', { timeout: 2000 }, async (t) => {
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
      ordinaryMail.push({ text: 'ordinary input during owned wakeup', source: 'web' });
      return 'real job result';
    },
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
    assert.equal(ordinaryMail[0]?.text, 'ordinary input during owned wakeup');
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
