import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import fc from 'fast-check';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';

const binding = { recipientThreadId: 'origin', sessionId: 'recipient-session', generation: 1, runtimeIdentity: 'recipient' };
const target = { targetThreadId: 'coder', runtimeIdentity: 'worker' };

test('completion and interruption each publish one immutable result and use the same follow-up', () => {
  fc.assert(fc.property(fc.constantFrom('finish', 'interrupt', 'retire', 'replace', 'handoff'),
    fc.boolean(), fc.boolean(), fc.boolean(), (operation, reopen, reviewBeforeDelivery, dispatchOnly) => {
      const root = mkdtempSync(join(tmpdir(), 'claw-job-outcome-'));
      let ledger = openCoderJobLedger(root);
      try {
        ledger.admitExecutionTarget(target);
        const submit = requestKey => ledger.submit({ ...binding, ...target, requestKey, instruction: 'work', dispatchOnly });
        const { jobId } = submit('first');
        const next = submit('second');
        const { executionId } = ledger.claimNext(target);
        const fact = { jobId, executionId };
        ledger.registerExecutionReport({ ...target, ...fact, outcome: 'completed', report: 'candidate' });
        let current = target;
        if (operation === 'finish') ledger.finish(fact);
        if (operation === 'interrupt') ledger.markExecutionUncertain({ ...fact, reason: 'stopped' });
        if (operation === 'retire') ledger.retireExecutionRuntime({ ...target, reason: 'retired' });
        if (['retire', 'replace', 'handoff'].includes(operation)) {
          current = { ...target, runtimeIdentity: 'successor' };
          if (operation === 'handoff') {
            ledger.sealExecutionHandoff({ ...fact, targetThreadId: 'coder', predecessorIdentity: 'worker',
              successorIdentity: 'successor', handoffId: 'handoff' });
            assert.equal(ledger.activateExecutionHandoff({ handoffId: 'handoff', committedIdentity: 'successor' }).grant, null);
          } else ledger.replaceExecutionRuntime({ targetThreadId: 'coder', predecessorIdentity: ledger.inspectExecution('coder').runtimeIdentity,
            successorIdentity: 'successor', handoffId: 'replace' });
        }
        if (reopen) { ledger.close(); ledger = openCoderJobLedger(root); }
        const interrupted = operation !== 'finish';
        const result = ledger.get(jobId).result;
        assert.equal(result?.outcome, interrupted ? 'interrupted' : 'completed');
        assert.deepEqual(ledger.pendingAcceptance('origin').map(job => job.result), [result]);
        const review = () => ledger.resolveExecution({ jobId, operatorId: 'maintainer', outcome: 'failed', report: 'checked', evidence: 'stopped' });
        if (interrupted) {
          assert.equal(ledger.claimNext(current), null);
          assert.throws(() => ledger.finish(fact));
          if (reviewBeforeDelivery) review();
        }
        ledger.bindRecipient(binding);
        assert.equal(ledger.acceptPendingResults(binding), 1);
        const grant = ledger.claimFollowup(binding);
        assert.equal(grant.job.jobId, jobId);
        assert.deepEqual(grant.job.result, result);
        assert.equal(grant.stopNotice, undefined);
        ledger.settleFollowup(binding, { jobId, grantId: grant.grantId });
        assert.equal(ledger.hasUnsettledThreadJobs('origin'), true, 'the second job is still owed');
        if (interrupted) {
          review();
          assert.equal(ledger.get(jobId).executionReview.outcome, 'failed');
          assert.equal(ledger.claimNext(current), null, 'review does not prove exit');
          assert.equal(ledger.confirmExecutionDrained({ ...target, executionId }), true);
        }
        assert.deepEqual(ledger.get(jobId).result, result);
        assert.equal(ledger.acceptPendingResults(binding), 0);
        assert.equal(ledger.claimFollowup(binding), null);
        assert.equal(ledger.claimNext(current).job.jobId, next.jobId);
      } finally { ledger.close(); rmSync(root, { recursive: true, force: true }); }
    }), { seed: 6308, numRuns: 80 });
});
