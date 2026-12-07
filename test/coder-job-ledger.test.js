import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';

const worker = fileURLToPath(new URL('./helpers/coder-job-ledger-process.mjs', import.meta.url));
const request = { recipientThreadId: 'origin', requestKey: 'key', targetThreadId: 'coder', instruction: 'make it work' };
const predecessor = { targetThreadId: 'coder', runtimeIdentity: 'current-session:old-runtime' };
const recipient = { recipientThreadId: 'origin', sessionId: 'head', generation: 1, runtimeIdentity: 'new-runtime' };

async function withLedger(signal, run) {
  const dir = mkdtempSync(join(tmpdir(), 'claw-job-ledger-'));
  const processes = [];
  const connections = new Set();
  const open = () => {
    const ledger = openCoderJobLedger(dir);
    connections.add(ledger);
    return ledger;
  };
  const close = (ledger) => {
    connections.delete(ledger);
    ledger.close();
  };
  try {
    await run({ open, close, async start(operation, payload, cut) {
      const child = fork(worker, [dir, operation, JSON.stringify(payload), ...(cut ? [cut] : [])], {
        execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], signal,
      });
      const exit = once(child, 'exit');
      exit.catch(() => {});
      processes.push({ child, exit });
      function message() {
        return new Promise((resolve, reject) => {
          function beforeExit(code, signal) {
            child.off('message', received);
            reject(new Error(`worker exited before response: ${code}/${signal}`));
          }
          function received(value) {
            child.off('exit', beforeExit);
            resolve(value);
          }
          child.once('exit', beforeExit);
          child.once('message', received);
          exit.catch(reject);
        });
      }
      assert.equal(await message(), 'ready');
      return { child, exit, go() {
        const response = message();
        child.send('go');
        return response;
      } };
    } });
  } finally {
    for (const { child } of processes) child.kill();
    await Promise.allSettled(processes.map(({ exit }) => exit));
    for (const ledger of connections) close(ledger);
    rmSync(dir, { recursive: true, force: true });
  }
}

// The runtime registers its report before the host publishes the result; finish
// then publishes exactly what was registered (an unregistered payload is a
// programming error, not a race).
function publish(ledger, { register = true } = {}) {
  const { jobId } = ledger.submit(request);
  ledger.admitExecutionTarget(predecessor);
  const { executionId } = ledger.claimNext(predecessor);
  const result = { jobId, executionId, outcome: 'completed', report: 'durable report' };
  if (register) ledger.registerExecutionReport({ ...predecessor, ...result });
  return result;
}

const successor = 'current-session:next-runtime';
function handoffFor({ jobId, executionId }) {
  return { jobId, executionId, targetThreadId: predecessor.targetThreadId, predecessorIdentity: predecessor.runtimeIdentity,
    handoffId: 'handoff-1', checkpoint: 'checkpoint-1', successorIdentity: successor };
}
const activation = { handoffId: 'handoff-1', committedIdentity: successor };

const scenarios = {
  sealExecutionHandoff: {
    setup: ledger => handoffFor(publish(ledger)),
    verify(ledger, payload, committed) {
      assert.equal(ledger.getExecutionHandoff(payload.handoffId)?.phase, committed ? 'sealed' : undefined);
      assert.equal(ledger.inspectExecution('coder').executionId, payload.executionId);
      if (committed) {
        assert.throws(() => ledger.finish({ ...payload, outcome: 'completed', report: 'late' }), { code: 'execution_sealed' });
      }
      assert.equal(ledger.sealExecutionHandoff(payload).phase, 'sealed');
      assert.equal(ledger.claimNext(predecessor), null);
    },
  },
  sealWithoutCheckpoint: {
    operation: 'sealExecutionHandoff',
    setup: ledger => ({ ...handoffFor(publish(ledger)), checkpoint: null }),
    verify(ledger, payload, committed) {
      assert.equal(ledger.get(payload.jobId).state, committed ? 'uncertain' : 'running');
      assert.equal(ledger.getExecutionHandoff(payload.handoffId)?.phase, committed ? 'sealed' : undefined);
      assert.equal(ledger.claimNext(predecessor), null);
      assert.equal(ledger.sealExecutionHandoff(payload).phase, 'sealed');
      assert.equal(ledger.activateExecutionHandoff(activation).grant, null);
      const successorTarget = { ...predecessor, runtimeIdentity: successor };
      assert.equal(ledger.claimNext(successorTarget), null);
      assert.equal(ledger.get(payload.jobId).uncertainty, 'handoff_without_verified_checkpoint');
      assert.deepEqual(ledger.pendingAcceptance('origin').map(job => job.result.outcome), ['interrupted']);
    },
  },
  activateExecutionHandoff: {
    setup(ledger) {
      ledger.sealExecutionHandoff(handoffFor(publish(ledger)));
      return activation;
    },
    verify(ledger, payload, committed) {
      assert.equal(ledger.getExecutionHandoff(payload.handoffId).phase, committed ? 'activated' : 'sealed');
      const receipt = ledger.activateExecutionHandoff(payload);
      assert.equal(receipt.handoff.phase, 'activated');
      if (committed) assert.equal(receipt.grant, null);
      else assert.equal(receipt.grant.executionId, ledger.inspectExecution('coder').executionId);
      assert.equal(ledger.activateExecutionHandoff(payload).grant, null);
    },
  },
  submit: {
    setup: () => request,
    verify(ledger, payload, committed) {
      const receipt = ledger.submit(payload);
      assert.equal(receipt.duplicate, committed);
      assert.equal(ledger.get(receipt.jobId).state, 'queued');
      ledger.admitExecutionTarget(predecessor);
      const grant = ledger.claimNext(predecessor);
      assert.equal(grant.job.jobId, receipt.jobId);
      const done = { jobId: receipt.jobId, executionId: grant.executionId, outcome: 'completed', report: 'done' };
      ledger.registerExecutionReport({ ...predecessor, ...done });
      ledger.finish(done);
      assert.equal(ledger.claimNext(predecessor), null);
      assert.throws(() => ledger.submit({ ...payload, instruction: 'other' }), { code: 'request_conflict' });
    },
  },
  claimNext: {
    setup(ledger) {
      ledger.submit(request);
      ledger.admitExecutionTarget(predecessor);
      return predecessor;
    },
    verify(ledger, target, committed) {
      const active = ledger.activeExecution(target.targetThreadId);
      if (committed) {
        assert.equal(active?.state, 'running');
        assert.equal(ledger.claimNext(target), null, 'a committed grant without a response is not a fresh claim');
      } else {
        assert.equal(active, null);
        assert.equal(ledger.claimNext(target)?.job.state, 'running');
      }
    },
  },
  finish: {
    setup: publish,
    verify(ledger, payload, committed) {
      const { jobId, outcome, report } = payload;
      const job = ledger.get(jobId);
      assert.equal(job.state, committed ? 'completed' : 'running');
      assert.deepEqual(ledger.pendingAcceptance('origin').map(entry => entry.result), committed ? [{ outcome, report }] : []);
      assert.deepEqual(ledger.finish(payload), { jobId, result: { outcome, report } });
      assert.throws(() => ledger.finish({ ...payload, report: 'changed' }), { code: 'result_conflict' });
      assert.deepEqual(ledger.pendingAcceptance('origin').map(entry => entry.jobId), [jobId]);
    },
  },
  acceptPendingResults: {
    setup(ledger) {
      const payload = publish(ledger);
      ledger.finish(payload);
      // Acceptance is fenced on the recipient head, so the head must exist first.
      ledger.bindRecipient(recipient);
      return { ...recipient, jobId: payload.jobId };
    },
    verify(ledger, payload, committed) {
      const { jobId } = payload;
      assert.deepEqual(ledger.pendingAcceptance('origin').map(job => job.jobId), committed ? [] : [jobId]);
      assert.equal(ledger.get(jobId).delivery, committed ? 'pending_followup' : 'pending_acceptance');
      assert.deepEqual(ledger.pendingFollowups('origin').map(job => job.jobId), committed ? [jobId] : []);
      // Idempotent: a committed acceptance is not a second transition.
      assert.equal(ledger.acceptPendingResults(payload), committed ? 0 : 1);
      assert.deepEqual(ledger.pendingAcceptance('origin'), []);
      assert.equal(ledger.get(jobId).result.report, 'durable report');
    },
  },
};

for (const [scenario, { setup, verify, operation = scenario }] of Object.entries(scenarios)) {
  for (const cut of ['before', 'after']) {
    test(`${scenario}: survive process termination ${cut} commit without a business response`, { timeout: 2000 }, ({ signal }) =>
      withLedger(signal, async ({ open, close, start }) => {
        const parent = open();
        const payload = setup(parent);
        close(parent);
        const worker = await start(operation, payload, cut);
        assert.equal(await worker.go(), 'cut');
        assert.equal(worker.child.kill('SIGKILL'), true);
        assert.equal((await worker.exit)[1], 'SIGKILL');
        verify(open(), payload, cut === 'after');
      }));
  }
}

test('two independent processes racing to claim a Coder slot can grant only one job', { timeout: 2000 }, ({ signal }) =>
  withLedger(signal, async ({ open, close, start }) => {
    const ledger = open();
    ledger.admitExecutionTarget(predecessor);
    const first = ledger.submit(request).jobId;
    const second = ledger.submit({ ...request, requestKey: 'second' }).jobId;
    close(ledger);
    const processes = await Promise.all([start('claimNext', predecessor), start('claimNext', predecessor)]);
    const responses = await Promise.all(processes.map(process => process.go()));
    const grants = responses.flatMap(response => {
      assert.ok('value' in response);
      return response.value ? [response.value] : [];
    });
    assert.equal(grants.length, 1);
    assert.equal(grants[0].job.jobId, first);
    const reopened = open();
    assert.equal(reopened.get(second).state, 'queued');
    assert.equal(reopened.claimNext(predecessor), null);
    reopened.markExecutionUncertain({ jobId: first, executionId: grants[0].executionId, reason: 'worker gone' });
    assert.equal(reopened.get(first).state, 'uncertain');
    assert.equal(reopened.claimNext(predecessor), null);
  }));

test('claim and cancellation race: either the grant wins or the canceled result exists, never both', { timeout: 2000 }, ({ signal }) =>
  withLedger(signal, async ({ open, close, start }) => {
    const ledger = open();
    const { jobId } = ledger.submit(request);
    ledger.admitExecutionTarget(predecessor);
    close(ledger);
    const payload = { jobId, recipientThreadId: 'origin', report: 'not needed' };
    const [claim, cancel] = await Promise.all([start('claimNext', predecessor), start('cancelQueued', payload)]);
    const [grant, canceled] = await Promise.all([claim.go(), cancel.go()]);
    const reopened = open();
    if (grant.value) {
      assert.equal(grant.value.job.jobId, jobId);
      assert.equal(canceled.code, 'job_not_queued');
      assert.equal(reopened.activeExecution('coder')?.jobId, jobId);
      assert.deepEqual(reopened.pendingAcceptance('origin'), []);
    } else {
      assert.deepEqual(grant, { value: null });
      assert.deepEqual(canceled, { value: { jobId, result: { outcome: 'canceled', report: payload.report } } });
      assert.equal(reopened.activeExecution('coder'), null);
      assert.deepEqual(reopened.pendingAcceptance('origin').map(job => job.jobId), [jobId]);
    }
  }));

test('publish and seal are mutually exclusive; the loser cannot change the outcome', { timeout: 2000 }, ({ signal }) =>
  withLedger(signal, async ({ open, close, start }) => {
    const ledger = open();
    const result = publish(ledger);
    const transition = handoffFor(result);
    close(ledger);
    const [publisher, sealer] = await Promise.all([start('finish', result), start('sealExecutionHandoff', transition)]);
    const [submitted, sealed] = await Promise.all([publisher.go(), sealer.go()]);
    const reopened = open();
    if (submitted.value) {
      assert.equal(sealed.code, 'execution_not_running');
      assert.equal(reopened.getExecutionHandoff(transition.handoffId), null);
      assert.deepEqual(reopened.finish(result), submitted.value);
    } else {
      assert.equal(submitted.code, 'execution_sealed');
      assert.equal(sealed.value.phase, 'sealed');
      assert.deepEqual(reopened.pendingAcceptance('origin'), []);
      assert.throws(() => reopened.activateExecutionHandoff({ ...activation, committedIdentity: 'other' }),
        { code: 'handoff_identity_mismatch' });
      const { grant } = reopened.activateExecutionHandoff(activation);
      assert.equal(grant.job.jobId, result.jobId);
      assert.throws(() => reopened.finish(result), { code: 'stale_execution' });
      // The continuation grant is a new execution: its runtime registers its own
      // report before the host publishes, exactly as the first one did.
      const successorReport = { ...result, executionId: grant.executionId };
      assert.throws(() => reopened.finish(successorReport), { code: 'report_not_registered' });
      reopened.registerExecutionReport({ targetThreadId: 'coder', runtimeIdentity: successor, ...successorReport });
      reopened.finish(successorReport);
      assert.equal(reopened.pendingAcceptance('origin')[0].jobId, result.jobId);
    }
  }));

test('review and handoff settle independently; a reviewed job is never granted again', ({ signal }) =>
  withLedger(signal, async ({ open, close }) => {
    const ledger = open();
    const result = publish(ledger);
    const transition = handoffFor(result);
    const queued = ledger.submit({ ...request, requestKey: 'next' });
    ledger.sealExecutionHandoff(transition);
    assert.throws(() => ledger.sealExecutionHandoff({ ...transition, checkpoint: 'other' }), { code: 'handoff_conflict' });
    ledger.markExecutionUncertain({ ...result, reason: 'checkpoint not verifiable' });
    close(ledger);
    const reopened = open();
    assert.equal(reopened.sealExecutionHandoff(transition).phase, 'sealed');
    assert.equal(reopened.claimNext(predecessor), null);
    const nextTarget = { ...predecessor, runtimeIdentity: successor };
    assert.equal(reopened.activateExecutionHandoff(activation).grant, null);
    assert.equal(reopened.claimNext(nextTarget), null);
    assert.throws(() => reopened.finish(result), { code: 'execution_not_running' });
    const review = { jobId: result.jobId, operatorId: 'maintainer', outcome: 'failed',
      report: 'checked the working tree', evidence: 'no verified deliverable' };
    const receipt = reopened.resolveExecution(review);
    assert.equal(receipt.executionReview.review.originalReason, 'checkpoint not verifiable');
    assert.deepEqual(reopened.resolveExecution(review), receipt);
    assert.throws(() => reopened.resolveExecution({ ...review, evidence: 'changed' }), { code: 'result_conflict' });
    assert.equal(reopened.activeExecution('coder'), null);
    assert.deepEqual(reopened.pendingAcceptance('origin')[0].result, receipt.result);
    assert.equal(reopened.activateExecutionHandoff(activation).grant, null);
    assert.throws(() => reopened.claimNext(predecessor), { code: 'stale_target' });
    assert.equal(reopened.claimNext(nextTarget), null, 'a result review does not prove the old execution stopped');
    assert.equal(reopened.confirmExecutionDrained({ ...nextTarget, executionId: result.executionId }), false);
    assert.equal(reopened.confirmExecutionDrained({ ...predecessor, executionId: result.executionId }), true);
    assert.equal(reopened.claimNext(nextTarget)?.job.jobId, queued.jobId);
  }));

test('a sealed but empty execution slot rejects both runtimes until the successor is activated', { timeout: 2000 }, ({ signal }) =>
  withLedger(signal, async ({ open, close, start }) => {
    const ledger = open();
    const result = publish(ledger);
    const queued = ledger.submit({ ...request, requestKey: 'next' });
    ledger.finish(result);
    const { targetThreadId, runtimeIdentity: predecessorIdentity } = predecessor;
    const handoff = { targetThreadId, predecessorIdentity, handoffId: 'empty-slot', successorIdentity: successor };
    ledger.sealExecutionHandoff(handoff);
    close(ledger);

    const nextTarget = { targetThreadId, runtimeIdentity: successor };
    const [oldWorker, nextWorker] = await Promise.all([start('claimNext', predecessor), start('claimNext', nextTarget)]);
    const [oldClaim, newClaim] = await Promise.all([oldWorker.go(), nextWorker.go()]);
    assert.deepEqual(oldClaim, { value: null });
    assert.equal(newClaim.code, 'stale_target');
    const reopened = open();
    assert.deepEqual(reopened.inspectExecution(targetThreadId), { runtimeIdentity: predecessorIdentity,
      executionId: null, job: null, handoff: { ...handoff, jobId: null, checkpoint: null, phase: 'sealed' } });
    assert.equal(reopened.get(queued.jobId).state, 'queued');
    assert.throws(() => reopened.admitExecutionTarget(nextTarget), { code: 'stale_target' });
    assert.equal(reopened.activateExecutionHandoff({ handoffId: handoff.handoffId, committedIdentity: successor }).grant, null);
    assert.throws(() => reopened.claimNext(predecessor), { code: 'stale_target' });
    assert.equal(reopened.claimNext(nextTarget).job.jobId, queued.jobId);
    assert.deepEqual(reopened.pendingAcceptance('origin').map(job => job.jobId), [result.jobId]);
  }));

test('sealing an empty slot and claiming its next job cannot both succeed', { timeout: 2000 }, ({ signal }) =>
  withLedger(signal, async ({ open, close, start }) => {
    const ledger = open();
    ledger.admitExecutionTarget(predecessor);
    const queued = ledger.submit(request);
    close(ledger);
    const { targetThreadId, runtimeIdentity: predecessorIdentity } = predecessor;
    const handoff = { targetThreadId, predecessorIdentity, handoffId: 'empty-slot', successorIdentity: successor };
    const [claimer, sealer] = await Promise.all([start('claimNext', predecessor), start('sealExecutionHandoff', handoff)]);
    const [claim, seal] = await Promise.all([claimer.go(), sealer.go()]);
    const reopened = open();
    const state = reopened.inspectExecution(targetThreadId);
    if (claim.value) {
      assert.equal(claim.value.job.jobId, queued.jobId);
      assert.equal(seal.code, 'execution_slot_busy');
      assert.equal(state.job.jobId, queued.jobId);
      assert.equal(state.handoff, null);
    } else {
      assert.deepEqual(claim, { value: null });
      assert.equal(seal.value.phase, 'sealed');
      assert.equal(state.handoff.handoffId, handoff.handoffId);
      assert.equal(state.job, null);
      assert.equal(reopened.get(queued.jobId).state, 'queued');
    }
  }));

test('same-key cross-process submissions return a single durable identity', { timeout: 2000 }, ({ signal }) =>
  withLedger(signal, async ({ open, start }) => {
    const processes = await Promise.all([start('submit', request), start('submit', request)]);
    const responses = await Promise.all(processes.map(process => process.go()));
    assert.ok(responses.every(response => response.value));
    const [a, b] = responses.map(response => response.value);
    assert.equal(a.jobId, b.jobId);
    assert.notEqual(a.duplicate, b.duplicate);
    assert.deepEqual(open().submit(request), { jobId: a.jobId, duplicate: true });
  }));

// ADR-0019 挂起判定的权威口径：这条收件线程「还会收到一次唤醒」的工单。
// 判错任一侧都有代价——多算会让会话永久停在等待态，少算会让轮次在还有
// 结果没交时被当成做完。
test('undelivered lists what still owes the recipient a wakeup, and nothing else', ({ signal }) =>
  withLedger(signal, async ({ open, close }) => {
    const ledger = open();
    assert.deepEqual(ledger.listUndelivered('origin'), [], 'nothing is owed before anything is dispatched');

    const result = publish(ledger);
    ledger.registerExecutionReport({ ...predecessor, ...result });
    assert.deepEqual(ledger.listUndelivered('origin').map(job => job.jobId), [result.jobId],
      'a running job still owes a result');

    ledger.finish(result);
    assert.deepEqual(ledger.listUndelivered('origin').map(job => job.jobId), [result.jobId],
      'a published result that has not been delivered yet still owes a wakeup');

    // 唤醒正在投递（followup=running）时不能再算未交付：否则本轮会被判挂起，
    // 而投递轮自己的收尾被自己打断，形成永远纠缠的正反馈。
    const recipient = { recipientThreadId: 'origin', sessionId: 'head', generation: 1, runtimeIdentity: 'new-runtime' };
    ledger.bindRecipient(recipient);
    assert.equal(ledger.acceptPendingResults(recipient), 1);
    const grant = ledger.claimFollowup(recipient);
    assert.ok(grant, 'the delivered result is granted once');
    assert.deepEqual(ledger.listUndelivered('origin'), [], 'a wakeup already being delivered is not pending work');

    ledger.settleFollowup(recipient, { jobId: result.jobId, grantId: grant.grantId });
    assert.deepEqual(ledger.listUndelivered('origin'), [], 'a settled job is never pending again');
    close(ledger);
  }));

// Only the runtime's explicit report that nothing reached the session input
// returns a one-shot grant. The job is then granted again later, while the
// returned grant can never be returned twice and no other grant, runtime or
// thread can return the live one.
test('a returned followup grant is granted again later, and only its live owner can return it', ({ signal }) =>
  withLedger(signal, async ({ open, close }) => {
    const ledger = open();
    const result = publish(ledger);
    ledger.registerExecutionReport({ ...predecessor, ...result });
    ledger.finish(result);
    ledger.bindRecipient(recipient);
    assert.equal(ledger.acceptPendingResults(recipient), 1);
    const grant = ledger.claimFollowup(recipient);
    assert.ok(grant, 'the result is granted once');
    assert.equal(ledger.get(result.jobId).delivery, 'followup_running');

    const returned = ledger.requeueFollowup(recipient, { jobId: result.jobId, grantId: grant.grantId });
    assert.equal(returned.delivery, 'pending_followup');
    assert.equal(ledger.inspectFollowup('origin'), null, 'no grant is outstanding');
    assert.deepEqual(ledger.listUndelivered('origin').map(job => job.jobId), [result.jobId],
      'the recipient owes the result again');
    assert.throws(() => ledger.requeueFollowup(recipient, { jobId: result.jobId, grantId: grant.grantId }),
      { code: 'stale_followup' }, 'a returned grant is no longer live and cannot be returned again');

    const again = ledger.claimFollowup(recipient);
    assert.ok(again, 'the job is granted again later');
    assert.notEqual(again.grantId, grant.grantId);
    assert.throws(() => ledger.requeueFollowup(recipient, { jobId: result.jobId, grantId: grant.grantId }),
      { code: 'stale_followup' }, 'an older grant cannot return the live one');
    const other = { recipientThreadId: 'other', sessionId: 'head', generation: 1, runtimeIdentity: 'other-runtime' };
    ledger.bindRecipient(other);
    assert.throws(() => ledger.requeueFollowup(other, { jobId: result.jobId, grantId: again.grantId }),
      { code: 'wrong_recipient' }, "another thread's binding cannot touch this result");
    assert.equal(ledger.get(result.jobId).delivery, 'followup_running', 'the live grant survived every refusal');
    close(ledger);
  }));

test('undelivered counts only jobs the sender waits for: dispatch-only is excluded until watched', ({ signal }) =>
  withLedger(signal, async ({ open, close }) => {
    const ledger = open();
    const silent = ledger.submit({ ...request, dispatchOnly: true });
    assert.deepEqual(ledger.listUndelivered('origin'), [],
      'dispatch-only does not make the turn wait; its result is still delivered');

    // 显式 watch 声明「在等这个结果」：此后它才计入未交付。
    ledger.observeDispatch({ recipientThreadId: 'origin', targetThreadId: 'coder', commandId: silent.jobId });
    assert.deepEqual(ledger.listUndelivered('origin').map(job => job.jobId), [silent.jobId],
      'watching makes the job one the turn waits for');
    close(ledger);
  }));

// An interrupted dispatch-only job owes its recipient a stop notice like any
// other: the sender did not wait for the result, but it must still learn that
// the work stopped without one.
test('a dispatch-only interruption has the same delivery debt as a completed job', ({ signal }) =>
  withLedger(signal, async ({ open, close }) => {
    const ledger = open();
    const silent = ledger.submit({ ...request, dispatchOnly: true });
    ledger.admitExecutionTarget(predecessor);
    const { executionId } = ledger.claimNext(predecessor);
    ledger.markExecutionUncertain({ jobId: silent.jobId, executionId, reason: 'worker gone' });
    assert.deepEqual(ledger.deliveryWorkRecipients(), ['origin'],
      'the recipient is owed a result without having watched the job');
    ledger.bindRecipient(recipient);
    assert.equal(ledger.acceptPendingResults(recipient), 1);
    const grant = ledger.claimFollowup(recipient);
    assert.equal(grant.job.result.outcome, 'interrupted');
    assert.equal(grant.job.jobId, silent.jobId);
    ledger.settleFollowup(recipient, { jobId: silent.jobId, grantId: grant.grantId });
    assert.deepEqual(ledger.deliveryWorkRecipients(), [], 'the processed notice is no longer owed');
    assert.equal(ledger.hasUnsettledThreadJobs('origin'), false, 'delivery settled the recipient debt');
    assert.equal(ledger.hasUnsettledThreadJobs('coder'), true, 'execution review still blocks the target');
    close(ledger);
  }));

// A checkpoint is evidence that the host verified the runtime before handoff,
// not a seal. Recording one must not strand the execution: if the handoff then
// fails, the job still has to be finishable (or cancellable) or the slot stays
// occupied forever with no automatic way out.
test('recording a checkpoint does not seal the execution', ({ signal }) =>
  withLedger(signal, async ({ open, close }) => {
    const ledger = open();
    const result = publish(ledger);
    ledger.recordExecutionCheckpoint({ ...predecessor, sessionId: 'head', generation: 1,
      jobId: result.jobId, executionId: result.executionId, checkpoint: 'checkpoint-1' });
    assert.equal(ledger.get(result.jobId).state, 'running', 'the execution keeps running after a checkpoint');

    // The handoff never commits, so the same execution must still be able to
    // close out instead of being stuck behind a seal it never received.
    assert.deepEqual(ledger.finish(result), { jobId: result.jobId, result: { outcome: 'completed', report: 'durable report' } });
    assert.equal(ledger.get(result.jobId).state, 'completed');
    close(ledger);
  }));

// A thread cannot be deleted while a job still owes it a notification, or
// will owe one on completion — however it was dispatched. `--dispatch-only`
// only means the sender does not wait for the result; the result is still
// delivered, so an unwatched dispatch-only job blocks deleting exactly like
// a default one, until its result has been processed.
test('deletion is blocked exactly while a job owes the thread a notification', ({ signal }) =>
  withLedger(signal, async ({ open, close }) => {
    const ledger = open();
    const silent = ledger.submit({ ...request, dispatchOnly: true });
    ledger.admitExecutionTarget(predecessor);
    const { executionId } = ledger.claimNext(predecessor);
    assert.equal(ledger.hasUnsettledThreadJobs('origin'), true,
      'a dispatch-only job owes its recipient a result as much as a default one');
    const result = { jobId: silent.jobId, executionId, outcome: 'completed', report: 'done' };
    ledger.registerExecutionReport({ ...predecessor, ...result });
    ledger.finish(result);
    assert.equal(ledger.get(silent.jobId).result.report, 'done', 'the result itself stays on record');
    assert.equal(ledger.get(silent.jobId).delivery, 'pending_acceptance',
      'the published result is owed even though nobody watched the job');
    assert.equal(ledger.hasUnsettledThreadJobs('origin'), true);

    // No watch is needed: the unwatched result is deliverable like any other.
    ledger.bindRecipient(recipient);
    assert.equal(ledger.acceptPendingResults(recipient), 1, 'the unwatched result becomes deliverable');
    assert.equal(ledger.hasUnsettledThreadJobs('origin'), true, 'still owed until the model processes it');

    const grant = ledger.claimFollowup(recipient);
    ledger.settleFollowup(recipient, { jobId: silent.jobId, grantId: grant.grantId });
    assert.equal(ledger.hasUnsettledThreadJobs('origin'), false, 'a processed result no longer blocks deleting');

    // An ordinary job owes a notification from submission, so its recipient and
    // its target both stay until the result exists.
    const owed = ledger.submit({ ...request, requestKey: 'owed' });
    assert.equal(ledger.hasUnsettledThreadJobs('origin'), true, 'a job still running owes its recipient a result');
    assert.equal(ledger.hasUnsettledThreadJobs('coder'), true, 'work is in flight on the target thread');
    ledger.admitExecutionTarget(predecessor);
    const owedResult = { jobId: owed.jobId, executionId: ledger.claimNext(predecessor).executionId,
      outcome: 'completed', report: 'durable report' };
    ledger.registerExecutionReport({ ...predecessor, ...owedResult });
    ledger.finish(owedResult);
    assert.equal(ledger.hasUnsettledThreadJobs('coder'), false, 'the target is free once the result exists');
    assert.equal(ledger.hasUnsettledThreadJobs('origin'), true, 'the recipient stays until the result is processed');
    close(ledger);
  }));

// ADR-0063 2026-12-05 第二批 §1「追加指令」：账本在受理事务内判定去向。
// 追加指令没有结算状态，只记录受理事实与生效方式（batch / input）。
function supplementLedger(run) {
  const dir = mkdtempSync(join(tmpdir(), 'claw-job-supplement-'));
  const ledger = openCoderJobLedger(dir);
  try { return run({ ledger, dir }); }
  finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
}
const supplementInput = (fields = {}) => ({ recipientThreadId: 'origin', targetThreadId: 'coder',
  requestKey: 'supplement', instruction: 'also cover the edge case', ...fields });
const coderTarget = { targetThreadId: 'coder', runtimeIdentity: 'runtime' };

test('a supplement joins a queued job and a running job without a cancellation request', () => supplementLedger(({ ledger }) => {
  const { jobId } = ledger.submit(request);
  const queued = ledger.appendSupplement(supplementInput());
  assert.deepEqual({ jobId: queued.appended.jobId, mode: queued.appended.mode }, { jobId, mode: 'batch' });
  assert.equal(queued.appended.duplicate, false);

  ledger.admitExecutionTarget(coderTarget);
  ledger.claimNext(coderTarget);
  const running = ledger.appendSupplement(supplementInput({ requestKey: 'supplement-running' }));
  assert.deepEqual({ jobId: running.appended.jobId, mode: running.appended.mode }, { jobId, mode: 'input' });
  assert.equal(ledger.get(jobId).state, 'running', 'appending never changes the job state');
}));

// The remaining states have no open own job to append to: a running job with a
// pending cancellation request, a finished job (completed / failed / canceled),
// and a job under review. Each returns null so the caller accepts a new job
// (review is refused earlier by `submit`).
test('a supplement is not appended to a canceling, finished or reviewed job', () => supplementLedger(({ ledger }) => {
  assert.equal(ledger.appendSupplement(supplementInput()), null, 'no job yet: the dispatch accepts a new one');

  const first = ledger.submit(request);
  ledger.admitExecutionTarget(coderTarget);
  const grant = ledger.claimNext(coderTarget);
  ledger.requestCancellation({ jobId: first.jobId, recipientThreadId: 'origin', reason: 'stop' });
  assert.equal(ledger.appendSupplement(supplementInput({ requestKey: 'canceling' })), null,
    'a cancellation request makes further instructions a new job');
  ledger.confirmCancellation({ jobId: first.jobId, executionId: grant.executionId });
  assert.equal(ledger.appendSupplement(supplementInput({ requestKey: 'canceled' })), null,
    'a canceled job takes no supplements');

  const completed = ledger.submit({ ...request, requestKey: 'second' });
  const completedGrant = ledger.claimNext(coderTarget);
  ledger.registerExecutionReport({ ...coderTarget, jobId: completed.jobId, executionId: completedGrant.executionId,
    outcome: 'completed', report: 'done' });
  ledger.finish({ jobId: completed.jobId, executionId: completedGrant.executionId });
  assert.equal(ledger.appendSupplement(supplementInput({ requestKey: 'completed' })), null,
    'a completed job takes no supplements');

  const interrupted = ledger.submit({ ...request, requestKey: 'third' });
  const interruptedGrant = ledger.claimNext(coderTarget);
  ledger.markExecutionUncertain({ jobId: interrupted.jobId, executionId: interruptedGrant.executionId, reason: 'lost runtime' });
  assert.equal(ledger.appendSupplement(supplementInput({ requestKey: 'interrupted' })), null);
  const next = ledger.submit({ ...request, requestKey: 'fourth' });
  assert.equal(ledger.get(next.jobId).state, 'queued');
  assert.equal(ledger.claimNext(coderTarget), null);
}));

test('a queued job accepts supplements while the previous execution drains',
  () => supplementLedger(({ ledger }) => {
    const otherRequest = { ...request, recipientThreadId: 'other-origin', requestKey: 'other-key' };
    const occupied = ledger.submit(otherRequest);
    const own = ledger.submit(request);
    assert.equal(ledger.get(own.jobId).state, 'queued');
    ledger.admitExecutionTarget(coderTarget);
    const grant = ledger.claimNext(coderTarget);
    assert.equal(grant.job.jobId, occupied.jobId, 'the other thread holds the execution slot');
    ledger.markExecutionUncertain({ jobId: occupied.jobId, executionId: grant.executionId, reason: 'lost runtime' });
    assert.equal(ledger.get(own.jobId).state, 'queued', 'own work is still queued, not the review holder');

    const receipt = ledger.appendSupplement(supplementInput());
    assert.equal(receipt.appended.jobId, own.jobId);
    assert.equal(receipt.appended.mode, 'batch');
    assert.equal(ledger.appendSupplement(supplementInput({ recipientThreadId: 'other-origin' })), null);
    assert.equal(ledger.claimNext(coderTarget), null);
  }));

test('supplement idempotency: the same key returns its receipt, a different body or a job key conflicts', () => supplementLedger(({ ledger }) => {
  ledger.submit(request);
  const first = ledger.appendSupplement(supplementInput());
  assert.deepEqual(ledger.appendSupplement(supplementInput()), { appended: { ...first.appended, duplicate: true } });
  assert.throws(() => ledger.appendSupplement(supplementInput({ instruction: 'different' })), { code: 'request_conflict' });
  assert.throws(() => ledger.appendSupplement(supplementInput({ targetThreadId: 'other-coder' })), { code: 'request_conflict' });
  // A request key already used by a job cannot address a supplement, and vice versa.
  assert.throws(() => ledger.appendSupplement(supplementInput({ requestKey: 'key' })), { code: 'request_conflict' });
  assert.equal(ledger.lookupSubmission({ ...request, requestKey: 'key', instruction: 'make it work' }).duplicate, true);
  assert.deepEqual(ledger.lookupSubmission(supplementInput()), { appended: { ...first.appended, duplicate: true } });
  assert.throws(() => ledger.submit({ ...supplementInput() }), { code: 'request_conflict' },
    'a supplement key cannot be reused to accept a job');
}));

test('batchedSupplements returns only batch supplements in acceptance order', () => supplementLedger(({ ledger }) => {
  const { jobId } = ledger.submit(request);
  const second = ledger.appendSupplement(supplementInput({ requestKey: 'second', instruction: 'second' }));
  const first = ledger.appendSupplement(supplementInput({ requestKey: 'first', instruction: 'first' }));
  ledger.admitExecutionTarget(coderTarget);
  ledger.claimNext(coderTarget);
  ledger.appendSupplement(supplementInput({ requestKey: 'third', instruction: 'third' }));
  assert.deepEqual(ledger.batchedSupplements(jobId), [
    { supplementId: second.appended.supplementId, instruction: 'second' },
    { supplementId: first.appended.supplementId, instruction: 'first' },
  ]);
  assert.deepEqual(ledger.batchedSupplements('another-job'), []);
}));

test('upgrading a v8 ledger keeps old jobs readable and repeats idempotently', () => {
  const dir = mkdtempSync(join(tmpdir(), 'claw-job-upgrade-'));
  try {
    const before = openCoderJobLedger(dir);
    const { jobId } = before.submit(request);
    const other = { ...coderTarget, targetThreadId: 'legacy-target' };
    const interrupted = before.submit({ ...request, targetThreadId: other.targetThreadId, requestKey: 'legacy' });
    before.admitExecutionTarget(other);
    const { executionId } = before.claimNext(other);
    before.markExecutionUncertain({ jobId: interrupted.jobId, executionId, reason: 'legacy interruption' });
    const original = before.get(interrupted.jobId).result;
    before.close();
    // Drop the new table and rewind the marker: this is the on-disk shape a
    // ledger from before the revision leaves behind.
    const raw = new DatabaseSync(join(dir, 'jobs.db'));
    raw.exec(`DROP TABLE job_supplements; DROP TABLE execution_drains; DROP TABLE execution_exit_proofs;
      DROP TABLE execution_stop_attestations;
      DROP INDEX jobs_execution_slot;
      CREATE UNIQUE INDEX jobs_execution_slot ON jobs(target_thread_id) WHERE state IN ('running', 'uncertain');
      PRAGMA user_version = 8;`);
    raw.close();
    const upgraded = openCoderJobLedger(dir);
    assert.equal(upgraded.get(jobId).request.instruction, 'make it work');
    assert.deepEqual(upgraded.get(interrupted.jobId).result, original);
    assert.deepEqual(upgraded.executionDrain(other.targetThreadId), { executionId, runtimeIdentity: null });
    const next = upgraded.submit({ ...request, targetThreadId: other.targetThreadId, requestKey: 'after-upgrade' });
    assert.equal(upgraded.claimNext(other), null);
    assert.equal(upgraded.confirmExecutionDrained({ ...other, executionId }), false);
    upgraded.attestExecutionStopped({ jobId: interrupted.jobId, operatorId: 'operator', evidence: 'old process tree verified absent' });
    assert.equal(upgraded.claimNext(other).job.jobId, next.jobId);
    const receipt = upgraded.appendSupplement(supplementInput());
    assert.equal(receipt.appended.jobId, jobId);
    upgraded.close();
    const reopened = openCoderJobLedger(dir);
    assert.deepEqual(reopened.batchedSupplements(jobId),
      [{ supplementId: receipt.appended.supplementId, instruction: supplementInput().instruction }]);
    reopened.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
