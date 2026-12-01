import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';
import { createCoderJobThreadHandoff } from '../server/coder-job-thread-handoff.js';
import { commitThreadHead, createThreadIntegration } from '../server/thread-control/thread-integration.js';
import { setupThreadRoutes } from '../server/thread-control/thread-routes.js';
import { makeThreadEnv, startCoderThread } from './t007-helpers.js';

// Run the host adapter against both real stores. The driver supplies the
// runtime identity and stand-in checkpoint; it does not model process shutdown.
for (const [cut, proof] of [
  ['after-seal', 'current'],
  ['after-head-commit', 'current'],
  ['after-head-commit', 'absent'],
  ['after-head-commit', 'stale'],
  ['after-other-head-commit', 'current'],
]) {
  const verified = proof === 'current';
  test(`WorkThread/SQLite reopen ${cut}: ${proof} checkpoint`, async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-and-thread-'));
    let threads = makeThreadEnv({ baseDir, suffix: 'threads' });
    let ledger = openCoderJobLedger(join(baseDir, 'coder'));
    try {
      const initial = await startCoderThread(threads, 'first');
      const targetThreadId = initial.threadId;
      const previous = { targetThreadId, runtimeIdentity: 'first:runtime-A' };
      const successor = { targetThreadId, runtimeIdentity: 'second:runtime-B' };
      ledger.admitExecutionTarget(previous);
      const { jobId } = ledger.submit({ recipientThreadId: 'origin', requestKey: 'one', targetThreadId, instruction: 'job' });
      const next = ledger.submit({ recipientThreadId: 'origin', requestKey: 'two', targetThreadId, instruction: 'next job' });
      const { executionId } = ledger.claimNext(previous);
      const result = { jobId, executionId, outcome: 'completed', report: 'report' };
      const begun = await threads.core.beginSessionHandoff({ threadId: targetThreadId, fromSessionId: 'first',
        reason: 'trim', seedContinuation: false });
      const handoffArgs = { threadId: targetThreadId, fromSessionId: 'first', toSessionId: 'second',
        handoffId: 'persistent-handoff', successorIdentity: successor.runtimeIdentity,
        stoppedCheckpoint: proof === 'absent' ? null : {
          executionId: verified ? executionId : 'retired-execution', checkpoint: 'stopped-checkpoint',
        } };
      const guardedCommit = (toSessionId, { guarded = true } = {}) => commitThreadHead({
        core: threads.core, board: threads.board, agentId: 'coder', threadId: targetThreadId,
        fromSessionId: 'first', toSessionId, expectedRevision: begun.revision, endKind: 'trim',
        ...(guarded ? { coderJobHandoff: createCoderJobThreadHandoff({ core: threads.core, ledger }) } : {}),
      });
      await assert.rejects(guardedCommit('second'), { code: 'coder_handoff_not_sealed' });
      assert.equal((await threads.core.getThread(targetThreadId)).headSessionId, 'first');
      assert.equal((await threads.core.getThread(targetThreadId)).revision, begun.revision);
      await createCoderJobThreadHandoff({ core: threads.core, ledger }).seal(handoffArgs);
      await assert.rejects(guardedCommit('other'), { code: 'coder_handoff_not_sealed' });
      assert.equal((await threads.core.getThread(targetThreadId)).headSessionId, 'first');
      const otherHead = cut === 'after-other-head-commit';
      const committedSession = otherHead ? 'other' : 'second';
      // The unguarded variant simulates a competing writer that bypassed the
      // seam. Recovery still must not grant against the wrong head.
      const commitHead = () => guardedCommit(committedSession, { guarded: !otherHead });
      if (cut !== 'after-seal') await commitHead();
      ledger.close();
      ledger = null;
      threads = makeThreadEnv({ baseDir, suffix: 'threads' });
      ledger = openCoderJobLedger(join(baseDir, 'coder'));

      const beforeResume = await threads.core.getThread(targetThreadId);
      assert.equal(beforeResume.headSessionId, cut === 'after-seal' ? 'first' : committedSession);
      assert.equal(ledger.inspectExecution(targetThreadId).handoff.handoffId, 'persistent-handoff');
      assert.throws(() => ledger.finish(result), { code: verified ? 'execution_sealed' : 'execution_not_running' });
      assert.equal(ledger.claimNext(previous), null);
      assert.throws(() => ledger.claimNext(successor), { code: 'stale_target' });
      const adapter = createCoderJobThreadHandoff({ core: threads.core, ledger });
      const activation = { threadId: targetThreadId, handoffId: 'persistent-handoff', runtimeIdentity: successor.runtimeIdentity };
      if (beforeResume.headSessionId === 'first') {
        await assert.rejects(adapter.activate(activation), { code: 'coder_head_not_committed' });
        await commitHead();
      }
      const committed = await threads.core.getThread(targetThreadId);
      if (otherHead) {
        assert.equal(committed.headSessionId, 'other');
        await assert.rejects(adapter.activate(activation), { code: 'handoff_head_mismatch' });
        assert.equal(ledger.inspectExecution(targetThreadId).handoff.phase, 'sealed');
        assert.equal(ledger.get(next.jobId).state, 'queued');
        assert.deepEqual(ledger.pendingAcceptance('origin'), []);
        return;
      }
      assert.equal(committed.headSessionId, 'second');
      assert.equal(committed.headGeneration, initial.headGeneration + 1);
      await assert.rejects(adapter.activate({ ...activation, runtimeIdentity: previous.runtimeIdentity }), { code: 'handoff_identity_mismatch' });
      const { grant } = await adapter.activate(activation);
      if (!verified) {
        assert.equal(grant, null);
        assert.equal(ledger.get(jobId).state, 'uncertain');
        assert.equal(ledger.claimNext(successor), null);
        assert.equal(ledger.get(next.jobId).state, 'queued');
        assert.deepEqual(ledger.pendingAcceptance('origin'), []);
        return;
      }
      assert.equal(grant.job.jobId, jobId);
      assert.equal((await adapter.activate(activation)).grant, null);
      assert.throws(() => ledger.finish(result), { code: 'stale_execution' });
      ledger.finish({ ...result, executionId: grant.executionId });
      assert.throws(() => ledger.claimNext(previous), { code: 'stale_target' });
      assert.equal(ledger.claimNext(successor).job.jobId, next.jobId);
      assert.deepEqual(ledger.pendingAcceptance('origin').map(job => job.jobId), [jobId]);
    } finally {
      ledger?.close();
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
}

test('the guarded head commit cannot authorize first admission or an unread revision', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-commit-race-'));
  const { core, board } = makeThreadEnv({ baseDir, suffix: 'threads' });
  const ledger = openCoderJobLedger(join(baseDir, 'coder'));
  try {
    const { threadId } = await startCoderThread({ core }, 'first');
    const begun = await core.beginSessionHandoff({ threadId, fromSessionId: 'first', reason: 'manual' });
    const adapter = createCoderJobThreadHandoff({ core, ledger });
    const args = { core, board, agentId: 'coder', threadId, fromSessionId: 'first', toSessionId: 'second' };
    await assert.rejects(commitThreadHead({ ...args, coderJobHandoff: adapter }), { code: 'coder_target_not_admitted' });
    assert.equal((await core.getThread(threadId)).revision, begun.revision);

    ledger.admitExecutionTarget({ targetThreadId: threadId, runtimeIdentity: 'runtime-A' });
    await adapter.seal({ threadId, fromSessionId: 'first', toSessionId: 'second', handoffId: 'handoff', successorIdentity: 'runtime-B' });
    await assert.rejects(commitThreadHead({ ...args, coderJobHandoff: adapter, expectedRevision: begun.revision + 1 }),
      { code: 'revision_conflict' });

    // Interleave a real thread write after the adapter's authorization, but
    // before the real commit checks the revision. The seal cannot be consumed.
    const pauseAfterAuthorization = {
      async authorizeHeadCommit(input) {
        const revision = await adapter.authorizeHeadCommit(input);
        await core.setHold(threadId, true);
        await core.setHold(threadId, false);
        return revision;
      },
    };
    await assert.rejects(commitThreadHead({ ...args, coderJobHandoff: pauseAfterAuthorization }), { code: 'revision_conflict' });
    assert.equal((await core.getThread(threadId)).headSessionId, 'first');
    assert.equal(ledger.inspectExecution(threadId).handoff.phase, 'sealed');
    const committed = await commitThreadHead({ ...args, coderJobHandoff: adapter });
    assert.equal(committed.record.headSessionId, 'second');
  } finally {
    ledger.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

for (const cut of ['after-seal', 'after-head-commit']) {
  test(`a killed coordinator leaves the execution fenced ${cut}`, { timeout: 2000 }, async ({ signal }) => {
    const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-handoff-crash-'));
    let ledger;
    let child;
    let exited;
    try {
      const initial = makeThreadEnv({ baseDir, suffix: 'threads' });
      const { threadId } = await startCoderThread(initial, 'first');
      const prior = { targetThreadId: threadId, runtimeIdentity: 'old-runtime' };
      const successor = { targetThreadId: threadId, runtimeIdentity: 'next-runtime' };
      ledger = openCoderJobLedger(join(baseDir, 'coder'));
      ledger.admitExecutionTarget(prior);
      const request = { recipientThreadId: 'origin', targetThreadId: threadId, instruction: 'job' };
      const { jobId } = ledger.submit({ ...request, requestKey: 'one' });
      const next = ledger.submit({ ...request, requestKey: 'two' });
      const { executionId } = ledger.claimNext(prior);
      ledger.close();
      ledger = null;

      const worker = fileURLToPath(new URL('./helpers/coder-job-handoff-process.mjs', import.meta.url));
      child = fork(worker, [baseDir, threadId, cut], { execArgv: [], signal, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      exited = once(child, 'exit');
      exited.catch(() => {});
      const response = await Promise.race([
        once(child, 'message').then(([value]) => value),
        exited.then(([code, signal]) => { throw new Error(`coordinator exited before its cut: ${code}/${signal}`); }),
      ]);
      assert.deepEqual(response, { cut });
      assert.equal(child.kill('SIGKILL'), true);
      assert.equal((await exited)[1], 'SIGKILL');

      const { core, board } = makeThreadEnv({ baseDir, suffix: 'threads' });
      ledger = openCoderJobLedger(join(baseDir, 'coder'));
      const adapter = createCoderJobThreadHandoff({ core, ledger });
      const activation = { threadId, handoffId: 'crash-handoff', runtimeIdentity: successor.runtimeIdentity };
      assert.equal(ledger.inspectExecution(threadId).handoff.handoffId, activation.handoffId);
      assert.equal(ledger.get(jobId).state, 'uncertain');
      assert.equal(ledger.claimNext(prior), null);
      assert.throws(() => ledger.finish({ jobId, executionId, outcome: 'completed', report: 'stale' }), { code: 'execution_not_running' });
      assert.throws(() => ledger.claimNext(successor), { code: 'stale_target' });
      const alreadyCommitted = cut === 'after-head-commit';
      assert.equal((await core.getThread(threadId)).headSessionId, alreadyCommitted ? 'second' : 'first');
      if (!alreadyCommitted) {
        await assert.rejects(adapter.activate(activation), { code: 'coder_head_not_committed' });
        await commitThreadHead({ core, board, agentId: 'coder', threadId, fromSessionId: 'first',
          toSessionId: 'second', coderJobHandoff: adapter });
      }
      assert.equal((await adapter.activate(activation)).grant, null);
      assert.throws(() => ledger.claimNext(prior), { code: 'stale_target' });
      assert.equal(ledger.claimNext(successor), null);
      assert.equal(ledger.get(next.jobId).state, 'queued');
    } finally {
      child?.kill();
      if (exited) await exited.catch(() => {});
      ledger?.close();
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
}

for (const entry of ['integration', 'route']) {
  test(`${entry}: a Coder job's WorkThread cannot advance without a durable seal`, async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-commit-'));
    const threads = makeThreadEnv({ baseDir, suffix: 'threads' });
    const ledger = openCoderJobLedger(join(baseDir, 'coder'));
    try {
      const { threadId } = await startCoderThread(threads, 'first');
      const previous = { targetThreadId: threadId, runtimeIdentity: 'runtime-A' };
      ledger.admitExecutionTarget(previous);
      const { jobId } = ledger.submit({ recipientThreadId: 'origin', requestKey: 'one', targetThreadId: threadId, instruction: 'job' });
      const { executionId } = ledger.claimNext(previous);
      const coderJobHandoff = createCoderJobThreadHandoff({ core: threads.core, ledger });
      const handoff = { threadId, fromSessionId: 'first', toSessionId: 'second', handoffId: 'handoff',
        successorIdentity: 'runtime-B', stoppedCheckpoint: { executionId, checkpoint: 'stopped' } };
      const begin = () => threads.core.beginSessionHandoff({ threadId, fromSessionId: 'first', reason: 'manual' });
      let commit;
      let sealOnReady = false;
      if (entry === 'integration') {
        const integration = createThreadIntegration({ control: threads.control, coderJobHandoff, publishThreadEvent: () => {} });
        commit = async (seal) => {
          await begin();
          if (seal) await coderJobHandoff.seal(handoff);
          const result = await integration.applySessionSuccession({ agentId: 'coder', ...handoff, seedContinuation: false });
          return result.applied ? 'committed' : result.stage;
        };
      } else {
        let handler;
        const app = { get() {}, post(path, ...handlers) {
          if (path === '/protoclaw/threads/:threadId/head') handler = handlers.at(-1);
        } };
        setupThreadRoutes(app, { json: () => () => {} }, { control: threads.control, coderJobHandoff,
          ensureHeadRuntime: async () => {
            if (sealOnReady) await coderJobHandoff.seal(handoff);
            return { ok: true };
          }, publishThreadEvent: () => {} });
        commit = async (seal) => {
          sealOnReady = seal;
          const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
          await handler({ params: { threadId }, body: { fromSessionId: 'first', toSessionId: 'second' } }, res);
          if (res.body.ok) return 'committed';
          assert.equal(res.statusCode, 409);
          return res.body.code;
        };
      }
      assert.equal(await commit(), 'coder_handoff_not_sealed');
      assert.equal((await threads.core.getThread(threadId)).headSessionId, 'first');
      assert.equal(ledger.inspectExecution(threadId).executionId, executionId);
      assert.equal(await commit(true), 'committed');
      assert.equal((await threads.core.getThread(threadId)).headSessionId, 'second');
      const activation = await coderJobHandoff.activate({ threadId, handoffId: handoff.handoffId, runtimeIdentity: 'runtime-B' });
      assert.equal(activation.grant.job.jobId, jobId);
      assert.throws(() => ledger.finish({ jobId, executionId, outcome: 'completed', report: 'late' }), { code: 'stale_execution' });
    } finally {
      ledger.close();
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
}
