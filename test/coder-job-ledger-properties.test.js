import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fc from 'fast-check';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';

const recipients = ['origin', 'branch'];
const targets = ['coder-1', 'coder-2'];
const body = fc.constantFrom('work', ' work ', '两行\n中文', '😀\0content');
const action = fc.oneof(
  { weight: 4, arbitrary: fc.record({ op: fc.constant('submit'), recipientThreadId: fc.constantFrom(...recipients),
    targetThreadId: fc.constantFrom(...targets), requestKey: fc.constantFrom('one', 'two', 'three'), instruction: body }) },
  fc.record({ op: fc.constant('claim'), target: fc.constantFrom(...targets) }),
  fc.record({ op: fc.constantFrom('register', 'finish', 'uncertain', 'accept', 'cancel', 'retry'), select: fc.nat(10),
    recipientThreadId: fc.constantFrom(...recipients), stale: fc.boolean(),
    outcome: fc.constantFrom('completed', 'failed', 'canceled'), report: body }),
  fc.constant({ op: 'reopen' }),
);

function expect(call, refusal, expected) {
  if (refusal) assert.throws(call, { code: refusal });
  else assert.deepEqual(call(), expected);
}

// Small reference model: ordered request history, one owner per target and
// a set of accepted job IDs. Real SQLite is the system under test.
test('ledger matches reachable request, execution and acceptance histories across reopen', () => {
  const seed = Number(process.env.FAST_CHECK_SEED ?? 6301);
  fc.assert(fc.property(fc.array(action, { minLength: 1, maxLength: 55 }), (actions) => {
    const dir = mkdtempSync(join(tmpdir(), 'claw-job-prop-'));
    let ledger = openCoderJobLedger(dir);
    const admission = targetThreadId => ({ targetThreadId, runtimeIdentity: `runtime-${targetThreadId}` });
    for (const target of targets) ledger.admitExecutionTarget(admission(target));
    const receiver = recipientThreadId => ({ recipientThreadId, sessionId: `session-${recipientThreadId}`, generation: 1 });
    for (const recipient of recipients) ledger.bindRecipient(receiver(recipient));
    const jobs = [];
    const accepted = new Set();
    const bySlot = new Map();
    const expectedView = ({ jobId, recipientThreadId, targetThreadId, instruction, state, result, uncertainty, registered }) => ({
      jobId, recipientThreadId, targetThreadId, request: { instruction }, state, result, uncertainty,
      ...(state === 'uncertain' && registered ? { registeredReport: registered } : {}),
      delivery: !result ? null : accepted.has(jobId) ? 'pending_followup' : 'pending_acceptance',
    });
    try {
      for (const step of actions) {
        if (step.op === 'reopen') {
          ledger.close();
          ledger = null;
          ledger = openCoderJobLedger(dir);
        } else if (step.op === 'submit') {
          const prior = jobs.find(j => j.recipientThreadId === step.recipientThreadId && j.requestKey === step.requestKey);
          if (prior) {
            const conflict = ['targetThreadId', 'instruction'].some(field => prior[field] !== step[field]);
            expect(() => ledger.submit(step), conflict && 'request_conflict', { jobId: prior.jobId, duplicate: true });
          } else if (jobs.some(j => j.targetThreadId === step.targetThreadId && j.state === 'uncertain')) {
            assert.throws(() => ledger.submit(step), { code: 'coder_target_needs_review' });
          } else {
            const submitted = ledger.submit(step);
            assert.equal(submitted.duplicate, false);
            assert.ok(!jobs.some(j => j.jobId === submitted.jobId));
            jobs.push({ ...step, jobId: submitted.jobId, state: 'queued', result: null, uncertainty: null });
          }
        } else if (step.op === 'claim') {
          const candidate = !bySlot.has(step.target) && jobs.find(j => j.targetThreadId === step.target && j.state === 'queued');
          const grant = ledger.claimNext(admission(step.target));
          if (candidate) {
            assert.ok(grant.executionId);
            candidate.executionId = grant.executionId;
            candidate.state = 'running';
            bySlot.set(step.target, candidate.jobId);
            assert.deepEqual(grant.job, expectedView(candidate));
          } else assert.equal(grant, null);
        } else if (jobs.length) {
          const job = jobs[step.select % jobs.length];
          const input = { jobId: job.jobId, recipientThreadId: step.recipientThreadId,
            executionId: step.stale ? 'stale' : job.executionId ?? 'unissued', outcome: step.outcome, report: step.report };
          if (step.op === 'retry') {
            assert.deepEqual(ledger.submit(job), { jobId: job.jobId, duplicate: true });
          } else if (step.op === 'accept') {
            const pending = jobs.filter(j => j.recipientThreadId === step.recipientThreadId && j.result && !accepted.has(j.jobId));
            assert.equal(ledger.acceptPendingResults(receiver(step.recipientThreadId)), pending.length);
            for (const entry of pending) accepted.add(entry.jobId);
          } else if (step.op === 'uncertain') {
            const refusal = input.executionId !== job.executionId ? 'stale_execution'
              : job.state !== 'running' && job.uncertainty !== step.report ? 'execution_not_running' : null;
            if (!refusal) Object.assign(job, { state: 'uncertain', uncertainty: step.report });
            expect(() => ledger.markExecutionUncertain({ ...input, reason: step.report }), refusal, expectedView(job));
          } else if (step.op === 'register') {
            const report = { outcome: step.outcome, report: step.report };
            const same = job.registered?.outcome === report.outcome && job.registered?.report === report.report;
            const refusal = step.outcome === 'canceled' ? 'invalid_outcome'
              : input.executionId !== job.executionId ? 'stale_execution'
                : same ? null : job.state !== 'running' ? 'execution_not_running'
                  : job.registered ? 'report_conflict' : null;
            expect(() => ledger.registerExecutionReport({ ...input, ...admission(job.targetThreadId) }), refusal, undefined);
            if (!refusal) job.registered = report;
          } else {
            const isCancel = step.op === 'cancel';
            const result = isCancel ? { outcome: 'canceled', report: step.report } : job.registered;
            const same = job.result?.outcome === result?.outcome && job.result?.report === result?.report;
            const refusal = isCancel
              ? job.recipientThreadId !== step.recipientThreadId ? 'wrong_recipient'
                : job.state !== 'queued' && (job.executionId || !same) ? 'job_not_queued' : null
              : input.executionId !== job.executionId ? 'stale_execution'
                : !job.result && job.state !== 'running' ? 'execution_not_running'
                  : !job.registered ? 'report_not_registered' : null;
            if (!refusal && !job.result) {
              if (!isCancel) bySlot.delete(job.targetThreadId);
              Object.assign(job, { state: result.outcome, result });
            }
            expect(() => isCancel ? ledger.cancelQueued(input) : ledger.finish({ jobId: input.jobId, executionId: input.executionId }), refusal, { jobId: job.jobId, result });
          }
        }
        for (const job of jobs) assert.deepEqual(ledger.get(job.jobId), expectedView(job));
        for (const recipient of recipients) {
          const results = jobs.filter(j => j.recipientThreadId === recipient && j.result);
          assert.deepEqual(ledger.pendingAcceptance(recipient), results.filter(j => !accepted.has(j.jobId)).map(expectedView));
          assert.deepEqual(ledger.pendingFollowups(recipient), results.filter(j => accepted.has(j.jobId)).map(expectedView));
        }
        for (const target of targets) {
          const owner = jobs.find(j => j.jobId === bySlot.get(target));
          assert.deepEqual(ledger.activeExecution(target), owner ? expectedView(owner) : null);
        }
      }
    } finally {
      ledger?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }), { seed, numRuns: Number(process.env.FAST_CHECK_NUM_RUNS ?? 75) });
});

test('repeated runtime replacements preserve the same job and revoke every earlier grant', () => {
  fc.assert(fc.property(fc.array(fc.boolean(), { minLength: 2, maxLength: 6 }), (reopenAtSeal) => {
    const dir = mkdtempSync(join(tmpdir(), 'claw-job-handoff-'));
    let ledger = openCoderJobLedger(dir);
    try {
      const { jobId } = ledger.submit({ recipientThreadId: 'origin', requestKey: 'one',
        targetThreadId: 'coder-1', instruction: 'original instruction' });
      const targetThreadId = 'coder-1';
      let runtimeIdentity = 'same-session:original';
      ledger.admitExecutionTarget({ targetThreadId, runtimeIdentity });
      let { executionId } = ledger.claimNext({ targetThreadId, runtimeIdentity });
      const retired = [];
      const settled = [];
      const result = { jobId, outcome: 'completed', report: 'one report' };
      for (const [generation, reopen] of reopenAtSeal.entries()) {
        // The session portion stays unchanged: replacing the runtime is enough.
        const successorIdentity = `same-session:runtime-${generation}`;
        const handoff = { jobId, executionId, targetThreadId, predecessorIdentity: runtimeIdentity,
          handoffId: `handoff-${generation}`, checkpoint: `checkpoint-${generation}`, successorIdentity };
        const activation = { handoffId: handoff.handoffId, committedIdentity: successorIdentity };
        assert.equal(ledger.sealExecutionHandoff(handoff).phase, 'sealed');
        if (reopen) {
          ledger.close();
          ledger = null;
          ledger = openCoderJobLedger(dir);
        }
        assert.throws(() => ledger.finish({ ...result, executionId }), { code: 'execution_sealed' });
        const { grant } = ledger.activateExecutionHandoff(activation);
        assert.equal(grant.job.jobId, jobId);
        retired.push(executionId);
        settled.push({ handoff, activation });
        executionId = grant.executionId;
        for (const old of retired) {
          assert.throws(() => ledger.finish({ ...result, executionId: old }), { code: 'stale_execution' });
        }
        for (const previous of settled) {
          assert.equal(ledger.sealExecutionHandoff(previous.handoff).phase, 'activated');
          assert.equal(ledger.activateExecutionHandoff(previous.activation).grant, null);
        }
        assert.throws(() => ledger.claimNext({ targetThreadId, runtimeIdentity }), { code: 'stale_target' });
        runtimeIdentity = successorIdentity;
        assert.equal(ledger.claimNext({ targetThreadId, runtimeIdentity }), null);
        assert.deepEqual(ledger.pendingAcceptance('origin'), []);
      }
      ledger.registerExecutionReport({ ...result, executionId, targetThreadId, runtimeIdentity });
      ledger.finish({ ...result, executionId });
      assert.deepEqual(ledger.pendingAcceptance('origin').map(job => ({ jobId: job.jobId, ...job.result })), [result]);
    } finally {
      ledger?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }), { seed: 6302, numRuns: 12 });
});
