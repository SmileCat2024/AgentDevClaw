import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';

const worker = fileURLToPath(new URL('./helpers/coder-job-ledger-process.mjs', import.meta.url));
const request = { recipientThreadId: 'origin', requestKey: 'key', targetThreadId: 'coder', instruction: 'make it work' };
const predecessor = { targetThreadId: 'coder', runtimeIdentity: 'current-session:old-runtime' };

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

function publish(ledger) {
  const { jobId } = ledger.submit(request);
  ledger.admitExecutionTarget(predecessor);
  const { executionId } = ledger.claimNext(predecessor);
  return { jobId, executionId, outcome: 'completed', report: 'durable report' };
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
      assert.deepEqual(ledger.pendingAcceptance('origin'), []);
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
      ledger.finish({ jobId: receipt.jobId, executionId: grant.executionId, outcome: 'completed', report: 'done' });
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
  acceptResult: {
    setup(ledger) {
      const payload = publish(ledger);
      ledger.finish(payload);
      return { jobId: payload.jobId, recipientThreadId: 'origin' };
    },
    verify(ledger, payload, committed) {
      const { jobId } = payload;
      assert.deepEqual(ledger.pendingAcceptance('origin').map(job => job.jobId), committed ? [] : [jobId]);
      assert.equal(ledger.get(jobId).delivery, committed ? 'pending_followup' : 'pending_acceptance');
      assert.deepEqual(ledger.pendingFollowups('origin').map(job => job.jobId), committed ? [jobId] : []);
      const receipt = ledger.acceptResult(payload);
      assert.equal(receipt.delivery, 'pending_followup');
      assert.deepEqual(ledger.acceptResult(payload), receipt);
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
      reopened.finish({ ...result, executionId: grant.executionId });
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
    assert.equal(receipt.result.review.originalReason, 'checkpoint not verifiable');
    assert.deepEqual(reopened.resolveExecution(review), receipt);
    assert.throws(() => reopened.resolveExecution({ ...review, evidence: 'changed' }), { code: 'result_conflict' });
    assert.equal(reopened.activeExecution('coder'), null);
    assert.deepEqual(reopened.pendingAcceptance('origin')[0].result, receipt.result);
    assert.equal(reopened.activateExecutionHandoff(activation).grant, null);
    assert.throws(() => reopened.claimNext(predecessor), { code: 'stale_target' });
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
