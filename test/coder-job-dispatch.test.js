import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import fc from 'fast-check';
import { createCoderJobDispatch, createCoderJobDispatchIPC } from '../server/coder-job-dispatch.js';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';
import { makeThreadEnv, startCoderThread } from './t007-helpers.js';
import { createThreadLifecycleService } from '../server/thread-control/thread-lifecycle.js';
import { createThreadDeleteService } from '../server/thread-control/thread-delete.js';
import { setupThreadRoutes } from '../server/thread-control/thread-routes.js';

async function fixture(run) {
  const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-dispatch-'));
  const ledger = openCoderJobLedger(join(baseDir, 'workspaces', 'coder'));
  try {
    const { core, archive, control, board } = makeThreadEnv({ baseDir, suffix: 'threads' });
    const source = await core.start({ sessionRef: { agentId: 'programming-helper', sessionId: 'source' } });
    const branch = await core.start({ sessionRef: { agentId: 'programming-helper', sessionId: 'branch' } });
    const target = await startCoderThread({ core }, 'target');
    const caller = { agentId: source.agentId, sessionId: source.headSessionId };
    const otherCaller = { agentId: branch.agentId, sessionId: branch.headSessionId };
    const live = new Set([caller, otherCaller]);
    // 投递入口由宿主注入；夹具记录调用以便断言「只在真的写入新指令时投递」。
    const delivered = [];
    const deliver = async threadId => { delivered.push(threadId); };
    const dispatch = (supportsTransport = async () => true, isAccepting) => createCoderJobDispatch({ ledger, core, archive,
      deliver, isCurrentRuntime: runtime => live.has(runtime), supportsTransport, isAccepting });
    const input = { targetThreadId: target.threadId, requestKey: 'one', instruction: 'work' };
    await run({ baseDir, ledger, core, archive, control, board, caller, otherCaller, source, branch, target,
      dispatch, input, live, delivered });
  } finally {
    ledger.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
}

test('a caller cannot pick another recipient, and result reads do not take delivery', () => fixture(async env => {
  const { ledger, caller, otherCaller, source, branch, input } = env;
  const host = env.dispatch();
  const { jobId } = await host.submit(caller, { ...input, recipientThreadId: branch.threadId });
  await assert.rejects(host.result(otherCaller, jobId), { code: 'coder_job_not_found' });
  await assert.rejects(host.result({ ...caller }, jobId), { code: 'coder_caller_not_current' });
  ledger.cancelQueued({ jobId, recipientThreadId: source.threadId, report: 'evidence' });
  const result = await host.result(caller, jobId);
  assert.equal(result.recipientThreadId, source.threadId);
  assert.equal(result.result.report, 'evidence');
  assert.equal(result.delivery, 'pending_acceptance');
  assert.equal(ledger.get(jobId).delivery, 'pending_acceptance');
}));

test('a lost dispatch response can be retried without an eligible target', () => fixture(async env => {
  const { caller, control, target, input } = env;
  const host = env.dispatch();
  const first = await host.submit(caller, input);
  await createThreadLifecycleService({ control }).archiveThread(target.threadId);
  assert.deepEqual(await host.submit(caller, input), { jobId: first.jobId, duplicate: true });
  await assert.rejects(host.submit(caller, { ...input, instruction: 'different' }), { code: 'request_conflict' });
  await assert.rejects(host.submit(caller, { ...input, requestKey: 'another' }), { code: 'coder_thread_unavailable' });
}));

test('queued cancellation and a replacement retain the original job and its receipt', () => fixture(async env => {
  const { caller, otherCaller, target, input, ledger, dispatch } = env;
  const host = dispatch();
  const { jobId } = await host.submit(caller, input);
  await assert.rejects(host.cancel(otherCaller, { jobId, reason: 'wrong thread' }), { code: 'coder_job_not_found' });
  const replacement = { ...input, requestKey: 'replacement', priorJobId: jobId };
  await assert.rejects(host.submit(caller, replacement), { code: 'coder_prior_job_unsettled' });
  const canceled = await host.cancel(caller, { jobId, reason: 'no longer needed' });
  assert.equal(canceled.state, 'canceled');
  assert.equal(canceled.delivery, 'pending_acceptance');
  assert.equal(ledger.hasUnsettledThreadJobs(target.threadId), false);
  const next = await host.submit(caller, replacement);
  assert.equal((await host.result(caller, next.jobId)).priorJobId, jobId);
  await assert.rejects(host.submit(caller, { ...replacement, priorJobId: null }), { code: 'request_conflict' });
}));

test('an interruption admits a new job without replacing the old receipt', () => fixture(async env => {
  const { caller, target, input, ledger, dispatch } = env;
  const host = dispatch();
  const { jobId } = await host.submit(caller, input);
  const targetBinding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(targetBinding);
  const { executionId } = ledger.claimNext(targetBinding);
  assert.equal((await host.cancel(caller, { jobId, reason: 'stop' })).state, 'running');
  ledger.markExecutionUncertain({ jobId, executionId, reason: 'lost runtime' });
  const next = await host.submit(caller, { ...input, requestKey: 'new' });
  assert.notEqual(next.jobId, jobId);
  assert.equal(ledger.get(next.jobId).state, 'queued');
  assert.equal(ledger.claimNext(targetBinding), null);
  assert.deepEqual(await host.submit(caller, input), { jobId, duplicate: true });
}));

test('transport rejection and runtime retirement during admission do not accept a job', () => fixture(async env => {
  const { ledger, caller, live, input } = env;
  await assert.rejects(env.dispatch(async () => false).submit(caller, input), { code: 'coder_job_transport_unavailable' });
  await assert.rejects(env.dispatch(async () => { live.delete(caller); return true; }).submit(caller, input),
    { code: 'coder_caller_not_current' });
  assert.deepEqual(ledger.executionWorkTargets(), []);
  live.add(caller);
  assert.equal((await env.dispatch().submit(caller, input)).duplicate, false);
}));

test('deletion racing dispatch sees the accepted job before any destructive cleanup', { timeout: 2000 }, () => fixture(async env => {
  const { ledger, caller, target, control, core, input } = env;
  const entered = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const inFlight = env.dispatch(async () => { entered.resolve(); await proceed.promise; return true; }).submit(caller, input);
  const cleanup = [];
  const deletion = createThreadDeleteService({ control,
    assertDeletable: ({ threadId }) => {
      if (ledger.hasUnsettledThreadJobs(threadId)) throw Object.assign(new Error('unsettled'), { code: 'unsettled' });
    },
    stopSession: async (_agentId, sessionId) => { cleanup.push(sessionId); },
  });
  try {
    await entered.promise;
    const removed = assert.rejects(deletion.deleteThread(target.threadId), { code: 'unsettled' });
    proceed.resolve();
    const { jobId } = await inFlight;
    await removed;
    assert.deepEqual(cleanup, []);
    assert.equal((await core.getThread(target.threadId)).headSessionId, 'target');
    assert.equal(ledger.get(jobId).state, 'queued');
  } finally { proceed.resolve(); await inFlight.catch(() => {}); }
}));

test('IPC receipt loss and retry preserve one job, and another runtime cannot read or create for that session', () => fixture(async env => {
  const { caller, otherCaller, input, ledger, source, dispatch } = env;
  const replies = [];
  const child = { connected: true, send: value => replies.push(value) };
  const stranger = { connected: true, send: value => replies.push(value) };
  Object.assign(caller, { selectedSessionId: caller.sessionId, viewerAgentId: 'viewer-a', process: child });
  Object.assign(otherCaller, { selectedSessionId: otherCaller.sessionId, viewerAgentId: 'viewer-b', process: child });
  let sample = 0;
  let accepting = true;
  const ipc = createCoderJobDispatchIPC({ dispatch: dispatch(undefined, () => accepting),
    resolveRuntime: sessionId => [caller, otherCaller].find(runtime => runtime.selectedSessionId === sessionId) });
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(fc.constantFrom('retry', 'wrong-child', 'wrong-viewer', 'other-thread', 'pause', 'resume'),
    { minLength: 1, maxLength: 8 }), async (loseFirstReceipt, operations) => {
    accepting = true;
    const key = `ipc-key-${sample++}`;
    const command = { ...input, requestKey: key };
    const before = ledger.listForPanel(source.threadId).length;
    const request = { requestId: 'fixture-request', sessionId: caller.sessionId, viewerAgentId: caller.viewerAgentId };
    const invoke = async (process, fields) => {
      replies.length = 0;
      await ipc(process, { ...request, ...fields });
      return replies[0];
    };
    const deliverResponse = child.send;
    if (loseFirstReceipt) child.send = () => {};
    let first;
    try { first = await invoke(child, { operation: 'submit', input: command }); }
    finally { child.send = deliverResponse; }
    assert.equal(ledger.listForPanel(source.threadId).length, before + 1);
    const jobId = ledger.listForPanel(source.threadId)[0].jobId;
    if (loseFirstReceipt) assert.equal(first, undefined);
    else assert.deepEqual(first.value, { jobId, duplicate: false });
    assert.deepEqual((await invoke(child, { operation: 'submit', input: command })).value, { jobId, duplicate: true });
    for (const operation of operations) {
      if (operation === 'pause' || operation === 'resume') {
        accepting = operation === 'resume';
        if (!accepting) {
          const paused = await invoke(child, { operation: 'submit', input: { ...command, requestKey: `${key}-paused` } });
          assert.equal(paused.code, 'coder_job_admission_paused');
          assert.deepEqual((await invoke(child, { operation: 'submit', input: command })).value, { jobId, duplicate: true });
        }
      } else if (operation === 'retry') {
        assert.deepEqual((await invoke(child, { operation: 'submit', input: command })).value, { jobId, duplicate: true });
      } else if (operation === 'wrong-child') {
        assert.equal((await invoke(stranger, { operation: 'submit', input: { ...command, requestKey: `${key}-wrong` } })).code,
          'coder_caller_not_current');
      } else if (operation === 'wrong-viewer') {
        assert.equal((await invoke(child, { operation: 'list', viewerAgentId: otherCaller.viewerAgentId })).code,
          'coder_caller_not_current');
      } else {
          assert.deepEqual((await invoke(child, { operation: 'watch', input: { targetThreadId: input.targetThreadId, commandId: jobId },
            sessionId: otherCaller.sessionId, viewerAgentId: otherCaller.viewerAgentId })).value, { legacy: false });
      }
      assert.equal(ledger.listForPanel(source.threadId).length, before + 1);
    }
    // A second dispatch to the same target would now be a supplement (ADR-0063
    // 2026-12-05 第二批). Close this sample's job so the next one starts clean.
    ledger.cancelQueued({ jobId, recipientThreadId: source.threadId, report: 'sample cleanup' });
  }), { seed: 6303, numRuns: 25 });
}));

test('pausing admission keeps existing receipts and jobs available without accepting another job', () => fixture(async env => {
  const { ledger, caller, input, dispatch } = env;
  let accepting = true;
  const { jobId } = await dispatch().submit(caller, input);
  const ready = Promise.withResolvers();
  const allowTransport = Promise.withResolvers();
  const host = dispatch(async () => { ready.resolve(); await allowTransport.promise; return true; }, () => accepting);
  const pending = host.submit(caller, { ...input, requestKey: 'new' });
  await ready.promise;
  accepting = false;
  const rejected = assert.rejects(pending, { code: 'coder_job_admission_paused' });
  allowTransport.resolve();
  await rejected;
  assert.deepEqual(await host.submit(caller, input), { jobId, duplicate: true });
  assert.equal((await host.result(caller, jobId)).state, 'queued');
  assert.deepEqual(ledger.listForPanel(env.source.threadId).map(job => job.jobId), [jobId]);
}));

test('local review requires a stop attestation and publishes a single audited result', () => fixture(async env => {
  const { baseDir, ledger, caller, target, input } = env;
  const { jobId } = await env.dispatch().submit(caller, input);
  const identity = { targetThreadId: target.threadId, runtimeIdentity: 'old-runtime' };
  ledger.admitExecutionTarget(identity);
  const { executionId } = ledger.claimNext(identity);
  ledger.markExecutionUncertain({ jobId, executionId, reason: 'runtime_lost' });
  const reviewPath = join(baseDir, 'review.json');
  const review = { operatorId: 'operator', outcome: 'failed', report: 'work did not finish', evidence: 'process and child checked' };
  const run = (...args) => spawnSync(process.execPath, ['scripts/coder-job-review.mjs', baseDir, ...args],
    { encoding: 'utf8', timeout: 2000 });
  const shown = run('show', jobId);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(JSON.parse(shown.stdout).job.uncertainty, 'runtime_lost');
  writeFileSync(reviewPath, JSON.stringify(review));
  assert.equal(run('resolve', jobId, reviewPath).status, 1);
  assert.equal(ledger.get(jobId).state, 'uncertain');
  writeFileSync(reviewPath, JSON.stringify({ ...review, stopped: true }));
  const resolution = run('resolve', jobId, reviewPath);
  assert.equal(resolution.status, 0, resolution.stderr);
  assert.equal(run('resolve', jobId, reviewPath).status, 0);
  assert.equal(ledger.get(jobId).executionReview.review.originalReason, 'runtime_lost');
  assert.equal(ledger.get(jobId).executionReview.review.evidence, review.evidence);
  assert.deepEqual(ledger.pendingAcceptance(env.source.threadId).map(item => item.jobId), [jobId]);

  const next = await env.dispatch().submit(caller, { ...input, requestKey: 'next' });
  assert.equal(ledger.claimNext(identity), null, 'outcome review does not release the execution');
  writeFileSync(reviewPath, JSON.stringify({ operatorId: review.operatorId, evidence: review.evidence, stopped: true }));
  const attestation = run('attest-stopped', jobId, reviewPath);
  assert.equal(attestation.status, 0, attestation.stderr);
  assert.equal(run('attest-stopped', jobId, reviewPath).status, 0, 'same attestation can be retried');
  assert.equal(ledger.claimNext(identity).job.jobId, next.jobId);
  assert.equal(ledger.get(jobId).result.outcome, 'interrupted');
  assert.deepEqual(ledger.pendingAcceptance(env.source.threadId).map(item => item.jobId), [jobId]);
}));

test('operator can discover and settle a followup without replay or rewriting its report', () => fixture(async env => {
  const { baseDir, ledger, caller, source, input } = env;
  const { jobId } = await env.dispatch().submit(caller, input);
  const recipient = { recipientThreadId: source.threadId, sessionId: source.headSessionId,
    generation: 1, runtimeIdentity: 'recipient-runtime' };
  ledger.bindRecipient(recipient);
  ledger.cancelQueued({ jobId, recipientThreadId: source.threadId, report: 'original report' });
  ledger.acceptPendingResults(recipient);
  const { grantId } = ledger.claimFollowup(recipient);
  ledger.settleFollowup(recipient, { jobId, grantId, reason: 'followup_snapshot_not_saved' });
  const run = (...args) => spawnSync(process.execPath, ['scripts/coder-job-review.mjs', baseDir, ...args],
    { encoding: 'utf8', timeout: 2000 });
  const listed = run('list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).map(row => [row.jobId, row.delivery]), [[jobId, 'followup_uncertain']]);
  const reviewPath = join(baseDir, 'followup-review.json');
  const review = { operatorId: 'operator', evidence: 'Verified paused turn and handled the report.' };
  writeFileSync(reviewPath, JSON.stringify(review));
  assert.equal(run('resolve-followup', jobId, reviewPath).status, 1);
  assert.equal(ledger.get(jobId).delivery, 'followup_uncertain');
  writeFileSync(reviewPath, JSON.stringify({ ...review, stopped: true }));
  const settled = run('resolve-followup', jobId, reviewPath);
  assert.equal(settled.status, 0, settled.stderr);
  assert.deepEqual(JSON.parse(settled.stdout).followupReview, review);
  assert.equal(ledger.get(jobId).result.report, 'original report');
  assert.equal(ledger.get(jobId).delivery, 'followup_reviewed');
  assert.equal(ledger.get(jobId).followupReason, 'followup_snapshot_not_saved');
  assert.throws(() => ledger.settleFollowup(recipient, { jobId, grantId }), { code: 'followup_not_running' });
  assert.equal(ledger.claimFollowup(recipient), null);
  const remaining = run('list');
  assert.equal(remaining.status, 0, remaining.stderr);
  assert.deepEqual(JSON.parse(remaining.stdout), []);
}));

test('dispatch-only jobs are delivered like any other; only the tracked list waits for a watch', () => fixture(async env => {
  const { caller, target, source, input, ledger, dispatch } = env;
  const host = dispatch();
  const silent = await host.submit(caller, { ...input, dispatchOnly: true });
  // A second dispatch to the same target would become a supplement of the open
  // job (ADR-0063 2026-12-05 第二批), so the tracked job goes to another target.
  const second = await startCoderThread({ core: env.core }, 'target-2');
  const watched = await host.submit(caller, { ...input, requestKey: 'watched', dispatchOnly: true,
    targetThreadId: second.threadId });
  // The list shows the jobs the sender waits for: dispatch-only alone does not
  // qualify, an explicit watch does.
  assert.deepEqual(await host.list(caller), []);
  assert.equal((await host.watch(caller, { targetThreadId: second.threadId })).commandId, watched.jobId);
  assert.deepEqual((await host.list(caller)).map(row => row.jobId), [watched.jobId]);
  for (const job of [silent, watched]) ledger.cancelQueued({ jobId: job.jobId, recipientThreadId: source.threadId, report: `report-${job.jobId}` });
  // Delivery does not depend on the list: both published results are owed to
  // the recipient, the unwatched one included.
  const recipient = { recipientThreadId: source.threadId, sessionId: source.headSessionId, generation: 1 };
  ledger.bindRecipient(recipient);
  assert.equal(ledger.acceptPendingResults(recipient), 2);
  assert.deepEqual(ledger.pendingFollowups(source.threadId).map(row => row.jobId).sort(), [silent.jobId, watched.jobId].sort());
  assert.equal((await host.watch(caller, { targetThreadId: target.threadId, commandId: silent.jobId })).report, `report-${silent.jobId}`);
  assert.deepEqual((await host.list(caller)).map(row => row.jobId), [watched.jobId, silent.jobId], 'most recent first');
}));

test('archive cancels queued dispatches and unarchive does not restart them', () => fixture(async env => {
  const { caller, target, input, control, ledger, dispatch } = env;
  const { jobId } = await dispatch().submit(caller, input);
  const lifecycle = createThreadLifecycleService({ control, onArchive: thread => ledger.cancelQueuedForTarget(thread.threadId) });
  await lifecycle.archiveThread(target.threadId);
  assert.equal(ledger.get(jobId).state, 'canceled');
  await lifecycle.unarchiveThread(target.threadId);
  assert.deepEqual(ledger.executionWorkTargets(), []);
  assert.equal(ledger.get(jobId).state, 'canceled');
}));

test('send queues for the same thread while its head is changing and show still reports pending commands', () => fixture(async env => {
  const { caller, input, target, core, control, ledger, dispatch } = env;
  await core.beginSessionHandoff({ threadId: target.threadId, fromSessionId: target.headSessionId });
  const { jobId } = await dispatch().submit(caller, input);
  assert.equal(ledger.get(jobId).state, 'queued');
  assert.equal(ledger.get(jobId).targetThreadId, target.threadId);
  assert.equal(ledger.inspectExecution(target.threadId), null);
  let detail;
  setupThreadRoutes({ get(path, ...handlers) { if (path === '/protoclaw/threads/:threadId') detail = handlers.at(-1); }, post() {} },
    { json: () => () => {} }, { control, coderCommandCounts: ledger.commandCounts });
  const res = { status(code) { assert.fail(`unexpected HTTP ${code}`); }, json(body) { this.body = body; } };
  await detail({ params: { threadId: target.threadId } }, res);
  assert.equal(res.body.thread.lifeState, 'executing');
  assert.deepEqual(res.body.thread.commandCounts, { total: 1, pending: 1 });
}));

test('a legacy dispatch record is not converted into or replayed as a durable job', () => fixture(async env => {
  const { caller, input, target, ledger, core, dispatch } = env;
  const { command } = await core.appendCommand({ threadId: target.threadId, text: input.instruction, source: 'coder_shell' });
  assert.deepEqual(await dispatch().submit(caller, input), { legacy: true });
  const next = await dispatch().appendLegacy({ threadId: target.threadId, text: 'follow up', idempotencyKey: 'follow-up' });
  assert.notEqual(next.command.commandId, command.commandId);
  assert.deepEqual(ledger.executionWorkTargets(), []);
  assert.equal((await core.getThread(target.threadId)).commands[0].commandId, command.commandId);
}));

// ADR-0063 2026-12-05 第二批 §1「追加指令」：再向同一目标线程派发时，若发起
// 线程在该目标上还有未结束的自有工单，这条指令成为它的追加指令，不新建工单。
const appendedHeader = /^【追加指令｜工单 .+】/;

test('a second dispatch during execution becomes an input supplement on the thread', () => fixture(async env => {
  const { ledger, caller, target, input, dispatch } = env;
  const host = dispatch();
  const { jobId } = await host.submit(caller, input);
  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  ledger.claimNext(binding);
  const before = (await env.core.getThread(target.threadId)).commands.length;

  const receipt = await host.submit(caller, { ...input, requestKey: 'more', instruction: 'also handle retries' });
  assert.equal(receipt.appended.jobId, jobId, 'the instruction joins the running job');
  assert.equal(receipt.appended.mode, 'input');
  assert.equal(receipt.appended.duplicate, false);
  assert.equal(ledger.listForPanel(env.source.threadId).length, 1, 'no second job was accepted');

  const thread = await env.core.getThread(target.threadId);
  assert.equal(thread.commands.length, before + 1, 'the supplement became a thread command');
  const command = thread.commands.at(-1);
  assert.equal(command.source, 'coder_shell');
  assert.equal(command.idempotencyKey, `coder-supplement:${receipt.appended.supplementId}`,
    'the thread command key derives from the supplement, not from the request key');
  assert.match(command.text, appendedHeader);
  assert.match(command.text, /also handle retries/);
  assert.match(command.text, new RegExp(jobId));

  // Retrying with the same key reuses the durable receipt and adds no command.
  assert.deepEqual(await host.submit(caller, { ...input, requestKey: 'more', instruction: 'also handle retries' }),
    { appended: { ...receipt.appended, duplicate: true } });
  assert.equal((await env.core.getThread(target.threadId)).commands.length, before + 1);
  await assert.rejects(host.submit(caller, { ...input, requestKey: 'more', instruction: 'different' }),
    { code: 'request_conflict' });
}));

// 投递触发只发生在确实写入了新线程指令时：新工单与批次追加不碰目标线程的
// 指令通道，同键重试回执也没有改动任何内容。
test('only a supplement written to the thread triggers delivery through the injected deliver', () => fixture(async env => {
  const { ledger, caller, target, input, dispatch, delivered } = env;
  const host = dispatch();
  await host.submit(caller, input);
  assert.deepEqual(delivered, [], 'a new job writes no thread command');
  await host.submit(caller, { ...input, requestKey: 'batched', instruction: 'runs with the job' });
  assert.deepEqual(delivered, [], 'a batched supplement travels with the job');

  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  ledger.claimNext(binding);
  const receipt = await host.submit(caller, { ...input, requestKey: 'during', instruction: 'also handle retries' });
  assert.equal(receipt.appended.mode, 'input');
  assert.deepEqual(delivered, [target.threadId], 'the new thread command is delivered once');

  assert.deepEqual(await host.submit(caller, { ...input, requestKey: 'during', instruction: 'also handle retries' }),
    { appended: { ...receipt.appended, duplicate: true } });
  assert.deepEqual(delivered, [target.threadId], 'an unchanged retry delivers nothing');
}));

// 受理分两步落盘：账本先提交，线程指令随后写。两步之间中断后同键重试要补回
// 这条指令并投递，回执不变、不重新受理。
test('a retry backfills a supplement the ledger accepted but the thread never received', () => fixture(async env => {
  const { ledger, caller, source, target, input, dispatch, delivered } = env;
  const host = dispatch();
  const { jobId } = await host.submit(caller, input);
  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  ledger.claimNext(binding);
  const supplement = { recipientThreadId: source.threadId, targetThreadId: target.threadId,
    requestKey: 'more', instruction: 'also handle retries' };
  // The ledger committed; the process stopped before the thread command landed.
  const first = ledger.appendSupplement(supplement);
  assert.equal(first.appended.mode, 'input');
  assert.equal((await env.core.getThread(target.threadId)).commands.length, 0);
  assert.deepEqual(delivered, []);

  assert.deepEqual(await host.submit(caller, { ...input, requestKey: 'more', instruction: 'also handle retries' }),
    { appended: { ...first.appended, duplicate: true } });
  const commands = (await env.core.getThread(target.threadId)).commands;
  assert.equal(commands.length, 1, 'the missing thread command is written once');
  assert.equal(commands[0].idempotencyKey, `coder-supplement:${first.appended.supplementId}`);
  assert.equal(commands[0].source, 'coder_shell');
  assert.match(commands[0].text, appendedHeader);
  assert.match(commands[0].text, /also handle retries/);
  assert.match(commands[0].text, new RegExp(jobId));
  assert.deepEqual(delivered, [target.threadId], 'the recovered command is delivered');
  assert.equal(ledger.listForPanel(source.threadId).length, 1, 'no second job was accepted');
}));

test('retrying a missing supplement after interruption returns only its receipt', () => fixture(async env => {
  const { ledger, caller, source, target, input, dispatch, delivered } = env;
  const host = dispatch();
  const { jobId } = await host.submit(caller, input);
  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  const { executionId } = ledger.claimNext(binding);
  const retry = { ...input, requestKey: 'more', instruction: 'also handle retries' };
  const original = ledger.appendSupplement({ ...retry, recipientThreadId: source.threadId });
  assert.equal(original.appended.jobId, jobId);
  ledger.markExecutionUncertain({ jobId, executionId, reason: 'stopped' });
  assert.deepEqual(await host.submit(caller, retry), { appended: { ...original.appended, duplicate: true } });
  assert.deepEqual((await env.core.getThread(target.threadId)).commands, []);
  assert.deepEqual(delivered, []);
}));

// 请求键可能正好落在框架给线程指令保留的 reissue- 前缀里：派生键让受理照常
// 成功，指令照常进入线程记录。
test('a request key using the reserved reissue- prefix still reaches the thread record', () => fixture(async env => {
  const { ledger, caller, target, input, dispatch } = env;
  const host = dispatch();
  await host.submit(caller, input);
  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  ledger.claimNext(binding);
  const receipt = await host.submit(caller, { ...input, requestKey: 'reissue-fix-001', instruction: 'fix the retry loop' });
  assert.equal(receipt.appended.mode, 'input');
  const commands = (await env.core.getThread(target.threadId)).commands;
  assert.equal(commands.length, 1);
  assert.equal(commands[0].idempotencyKey, `coder-supplement:${receipt.appended.supplementId}`);
  assert.match(commands[0].text, /fix the retry loop/);
}));

// 同键指令已到终态时同键重试不再追加第二条：appendCommand 只对 pending /
// delivered 判重，补写前的查找必须按任意状态判存在。
test('a supplement whose thread command already reached a terminal state is not appended again', () => fixture(async env => {
  const { ledger, caller, target, input, dispatch, delivered } = env;
  const host = dispatch();
  await host.submit(caller, input);
  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  ledger.claimNext(binding);
  const receipt = await host.submit(caller, { ...input, requestKey: 'more', instruction: 'also handle retries' });
  const command = (await env.core.getThread(target.threadId)).commands.at(-1);
  await env.core.cancelCommand(target.threadId, command.commandId);
  assert.equal((await env.core.getThread(target.threadId)).commands.at(-1).status, 'cancelled');

  await host.submit(caller, { ...input, requestKey: 'more', instruction: 'also handle retries' });
  const commands = (await env.core.getThread(target.threadId)).commands;
  assert.equal(commands.filter(entry => entry.idempotencyKey === `coder-supplement:${receipt.appended.supplementId}`).length, 1);
  assert.deepEqual(delivered, [target.threadId], 'nothing new was written, so nothing is delivered');
}));

// 目标线程已 closed 时不再补写，只返回原回执。
test('a closed target thread takes no backfilled command and still returns its receipt', () => fixture(async env => {
  const { ledger, caller, target, input, dispatch, delivered } = env;
  const host = dispatch();
  await host.submit(caller, input);
  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  ledger.claimNext(binding);
  const accepted = ledger.appendSupplement({ recipientThreadId: env.source.threadId, requestKey: 'more',
    targetThreadId: target.threadId, instruction: 'also handle retries' });
  await env.core.closeThread(target.threadId);
  assert.deepEqual(await host.submit(caller, { ...input, requestKey: 'more', instruction: 'also handle retries' }),
    { appended: { ...accepted.appended, duplicate: true } });
  assert.equal((await env.core.getThread(target.threadId)).commands.length, 0, 'a closed thread takes no backfill');
  assert.deepEqual(delivered, []);
}));

// 目标线程已不存在时直接返回原回执：读取既有回执不要求目标仍然可用。
test('a vanished target thread still returns the accepted receipt', () => fixture(async env => {
  const { ledger, caller, target, input, dispatch, delivered } = env;
  const host = dispatch();
  await host.submit(caller, input);
  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  ledger.claimNext(binding);
  const accepted = ledger.appendSupplement({ recipientThreadId: env.source.threadId, requestKey: 'more',
    targetThreadId: target.threadId, instruction: 'also handle retries' });
  await env.control.store.remove(target.threadId);
  assert.deepEqual(await host.submit(caller, { ...input, requestKey: 'more', instruction: 'also handle retries' }),
    { appended: { ...accepted.appended, duplicate: true } });
  assert.deepEqual(delivered, []);
}));

test('a supplement to a queued job is batched and writes no thread command', () => fixture(async env => {
  const { ledger, caller, target, input, dispatch } = env;
  const host = dispatch();
  const { jobId } = await host.submit(caller, input);
  const before = (await env.core.getThread(target.threadId)).commands.length;
  const receipt = await host.submit(caller, { ...input, requestKey: 'queued-more', instruction: 'extra' });
  assert.deepEqual(receipt.appended.jobId, jobId);
  assert.equal(receipt.appended.mode, 'batch');
  assert.equal((await env.core.getThread(target.threadId)).commands.length, before,
    'a batched supplement travels with the job, not through the thread inbox');
  assert.deepEqual(ledger.batchedSupplements(jobId).map(entry => entry.instruction), ['extra']);

  // A batched receipt keeps returning without a usable target: unlike an input
  // supplement it never had a thread command to recover.
  await env.core.closeThread(target.threadId);
  assert.deepEqual(await host.submit(caller, { ...input, requestKey: 'queued-more', instruction: 'extra' }),
    { appended: { ...receipt.appended, duplicate: true } });
}));

test('explicit rework of a published interruption creates a new job without review', () => fixture(async env => {
  const { ledger, caller, target, input, dispatch } = env;
  const host = dispatch();
  const { jobId } = await host.submit(caller, input);
  const binding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  ledger.admitExecutionTarget(binding);
  const { executionId } = ledger.claimNext(binding);
  ledger.registerExecutionReport({ ...binding, jobId, executionId, outcome: 'completed', report: 'done' });
  ledger.finish({ jobId, executionId });
  const replacement = await host.submit(caller, { ...input, requestKey: 'replacement', priorJobId: jobId });
  assert.equal(replacement.appended, undefined, 'an explicit rework request never appends');
  assert.notEqual(replacement.jobId, jobId);
  assert.equal(replacement.duplicate, false);
  ledger.cancelQueued({ jobId: replacement.jobId, recipientThreadId: env.source.threadId, report: 'not needed' });

  // An interrupted job is already terminal for the purpose of linking rework.
  const reviewedBinding = { targetThreadId: target.threadId, runtimeIdentity: 'executor' };
  const { jobId: running } = await host.submit(caller, { ...input, requestKey: 'running' });
  const grant = ledger.claimNext(reviewedBinding);
  assert.equal(grant.job.jobId, running);
  ledger.markExecutionUncertain({ jobId: running, executionId: grant.executionId, reason: 'lost runtime' });
  const rework = await host.submit(caller, { ...input, requestKey: 'rework', priorJobId: running });
  assert.equal(rework.appended, undefined);
  assert.equal(ledger.get(rework.jobId).priorJobId, running);
  assert.equal(ledger.get(running).result.outcome, 'interrupted');
  assert.equal(ledger.claimNext(binding), null);
}));
