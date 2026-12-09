import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';
import { createCoderJobThreadHandoff } from '../server/coder-job-thread-handoff.js';
import { createCoderJobExecutor } from '../server/coder-job-executor.js';
import { createCoderJobDispatch } from '../server/coder-job-dispatch.js';
import { createThreadLifecycleService } from '../server/thread-control/thread-lifecycle.js';
import { commitThreadHead, createThreadIntegration } from '../server/thread-control/thread-integration.js';
import { setupThreadRoutes } from '../server/thread-control/thread-routes.js';
import { makeThreadEnv, startCoderThread } from './t007-helpers.js';
import { abortPendingSuccession } from '../server/thread-control/thread-succession.js';

test('repeated Coder scans do not reread an unchanged archive index for pending drains', async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-archive-scan-'));
  const { core, archive } = makeThreadEnv({ baseDir, suffix: 'threads' });
  const ledger = openCoderJobLedger(join(baseDir, 'coder'));
  try {
    const targets = [];
    for (const archived of [true, false]) {
      const { threadId } = await startCoderThread({ core }, `head-${archived}`);
      const binding = { targetThreadId: threadId, runtimeIdentity: `lost-${archived}` };
      ledger.admitExecutionTarget(binding);
      const { jobId } = ledger.submit({ targetThreadId: threadId, recipientThreadId: 'origin', requestKey: `job-${archived}`, instruction: 'work' });
      ledger.claimNext(binding);
      ledger.retireExecutionRuntime({ ...binding, reason: 'execution_runtime_lost' });
      if (archived) await archive.archive(threadId);
      targets.push({ threadId, jobId });
    }
    let archiveReads = 0;
    const readFile = fsp.readFile;
    t.mock.method(fsp, 'readFile', async (file, ...args) => {
      if (file === archive.indexPath) archiveReads++;
      return readFile(file, ...args);
    });
    const errors = [];
    const executor = createCoderJobExecutor({ ledger, core, archive, getRuntime: () => null,
      wakeRuntime: async () => assert.fail('a drain must not wake a replacement runtime'),
      onError: error => errors.push(error) });
    for (let i = 0; i < 4; i++) await executor.scan();
    assert.deepEqual(errors, []);
    for (const { threadId, jobId } of targets) {
      assert.ok(ledger.executionDrain(threadId), 'a scan cannot discard an unconfirmed exit');
      assert.equal(ledger.get(jobId).state, 'uncertain', 'the interrupted job is not replayed');
    }
    assert.ok(archiveReads <= 1, `unchanged archive index was read ${archiveReads} times`);
  } finally {
    ledger.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('a conversation-only Coder can change heads without job IPC', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-conversation-head-'));
  const { core, archive, board } = makeThreadEnv({ baseDir, suffix: 'threads' });
  const ledger = openCoderJobLedger(join(baseDir, 'coder'));
  try {
    const { threadId } = await startCoderThread({ core }, 'first');
    const source = await core.start({ sessionRef: { agentId: 'programming-helper', sessionId: 'origin' } });
    const caller = { agentId: source.agentId, sessionId: source.headSessionId };
    const dispatch = createCoderJobDispatch({ ledger, core, archive, isCurrentRuntime: rt => rt === caller,
      supportsTransport: async () => true, deliver: async () => {} });
    const host = createCoderJobExecutor({ ledger, core, archive,
      getRuntime: () => assert.fail('ordinary succession does not depend on job transport') });
    const begun = await core.beginSessionHandoff({ threadId, fromSessionId: 'first', reason: 'trim' });
    const input = { targetThreadId: threadId, requestKey: 'first-order', instruction: 'fixture work' };
    const { jobId } = await dispatch.submit(caller, input);
    assert.equal(ledger.get(jobId).state, 'queued');
    await commitThreadHead({ core, board, agentId: 'coder', threadId, fromSessionId: 'first', toSessionId: 'second',
      expectedRevision: begun.revision, coderJobHandoff: host });
    assert.equal((await core.getThread(threadId)).headSessionId, 'second');
    assert.equal(ledger.get(jobId).state, 'queued');
    assert.equal(ledger.inspectExecution(threadId), null);
    assert.deepEqual(await dispatch.submit(caller, input), { jobId, duplicate: true });
  } finally {
    ledger.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

for (const barrier of ['archive', 'pause', 'advance-head', 'retire']) {
  test(`a delayed idle receipt cannot claim a job after ${barrier}`, async () => {
    const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-stale-idle-'));
    const { control, core } = makeThreadEnv({ baseDir, suffix: 'threads' });
    const ledger = openCoderJobLedger(join(baseDir, 'coder'));
    const receiving = Promise.withResolvers();
    const release = Promise.withResolvers();
    const old = { sessionId: 'first', id: 'runtime-A' };
    const successor = { sessionId: 'second', id: 'runtime-B' };
    const starts = [];
    let work;
    try {
      const { threadId, headGeneration } = await startCoderThread({ core }, old.sessionId);
      const submit = () => ledger.submit({ targetThreadId: threadId, recipientThreadId: 'origin', requestKey: 'one', instruction: 'work' });
      const { jobId } = submit();
      const host = createCoderJobExecutor({ ledger, core, archive: control.archive,
        getRuntime: sessionId => sessionId === old.sessionId ? old : successor,
        wakeRuntime: async () => assert.fail('head already online'),
        request: async (runtime, msg) => {
          if (msg.operation === 'start') { starts.push(runtime.id); runtime.activeExecutionId = msg.executionId; return { ok: true }; }
          if (runtime === old) { receiving.resolve(); await release.promise; }
          return { ok: true, meta: { runtimeIdentity: runtime.id, idle: !runtime.activeExecutionId, threadId,
            activeExecutionId: runtime.activeExecutionId,
            sessionId: runtime.sessionId, headGeneration: runtime === old ? headGeneration : headGeneration + 1 } };
        },
      });
      work = host.tick(threadId);
      await receiving.promise;
      if (barrier === 'archive') await createThreadLifecycleService({ control }).archiveThread(threadId);
      if (barrier === 'pause') await core.setHold(threadId, true);
      if (barrier === 'retire') host.retireRuntime(old);
      if (barrier === 'advance-head') {
        await core.beginSessionHandoff({ threadId, fromSessionId: old.sessionId, reason: 'trim' });
        await commitThreadHead({ core, board: control.board, agentId: 'coder', threadId,
          fromSessionId: old.sessionId, toSessionId: successor.sessionId, coderJobHandoff: host });
      }
      release.resolve();
      await work;
      assert.deepEqual(starts, [], 'no work was sent to the stale runtime');
      assert.equal(ledger.get(jobId).state, 'queued', 'no durable grant was taken on a stale observation');
      if (barrier === 'pause' || barrier === 'archive') {
        if (barrier === 'pause') await core.setHold(threadId, false);
        else await createThreadLifecycleService({ control }).unarchiveThread(threadId);
        await host.tick(threadId);
        assert.deepEqual(starts, [old.id], 'the same observation seam sends real work once eligible');
        assert.equal(ledger.get(jobId).state, 'running');
      }
      if (barrier === 'advance-head') {
        await host.tick(threadId); // recover the committed seal
        await host.tick(threadId); // grant once to the actual head
        assert.deepEqual(starts, [successor.id]);
        assert.equal(ledger.get(jobId).state, 'running');
      }
    } finally {
      release.resolve();
      await work?.catch(() => {});
      ledger.close();
      rmSync(baseDir, { recursive: true, force: true });
    }
  });
}

test('restarting after an abandoned head change keeps the first job under review and does not replay it', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-abandoned-head-'));
  let env = makeThreadEnv({ baseDir, suffix: 'threads' });
  let ledger = openCoderJobLedger(join(baseDir, 'coder'));
  try {
    const first = await startCoderThread(env, 'first');
    const { threadId } = first;
    const old = { targetThreadId: threadId, runtimeIdentity: 'retired-child' };
    ledger.admitExecutionTarget(old);
    const submit = key => ledger.submit({ targetThreadId: threadId, recipientThreadId: 'origin', requestKey: key, instruction: key }).jobId;
    const jobId = submit('one');
    const nextId = submit('two');
    const { executionId } = ledger.claimNext(old);
    await env.core.beginSessionHandoff({ threadId, fromSessionId: 'first', reason: 'trim' });
    await createCoderJobThreadHandoff({ core: env.core, ledger }).seal({ threadId,
      fromSessionId: 'first', toSessionId: 'second', successorIdentity: 'uncommitted-child', handoffId: 'sealed' });
    await createThreadLifecycleService({ control: env.control }).archiveThread(threadId);
    ledger.close();
    ledger = null;
    env = makeThreadEnv({ baseDir, suffix: 'threads' });
    ledger = openCoderJobLedger(join(baseDir, 'coder'));
    const starts = [];
    const replacement = {};
    const host = createCoderJobExecutor({ ledger, core: env.core, archive: env.archive,
      getRuntime: sessionId => sessionId === 'first' ? replacement : null,
      wakeRuntime: async () => assert.fail('no successor may be woken'),
      request: async (_runtime, msg) => {
        if (msg.operation === 'start') { starts.push(msg.jobId); return { ok: true }; }
        return { ok: true, meta: { runtimeIdentity: 'new-child', idle: true,
          threadId, sessionId: 'first', headGeneration: first.headGeneration } };
      },
    });
    await host.scan();
    // Archiving ended the head change, so its fence has nothing left to guard:
    // the first scan releases it instead of keeping a sealed target on a held thread.
    assert.equal(ledger.inspectExecution(threadId).handoff, null);
    assert.equal(ledger.get(jobId).state, 'uncertain');
    assert.equal((await env.core.getThread(threadId)).headSessionId, 'first');
    await createThreadLifecycleService({ control: env.control }).unarchiveThread(threadId);
    await host.scan();
    await host.scan();
    assert.equal((await env.core.getThread(threadId)).headSessionId, 'first');
    assert.equal(ledger.inspectExecution(threadId).handoff, null);
    assert.equal(ledger.get(jobId).state, 'uncertain');
    assert.equal(ledger.get(nextId).result.outcome, 'canceled', 'archive reconciles jobs that were never claimed');
    assert.equal(ledger.get(jobId).result.outcome, 'interrupted');
    assert.deepEqual(starts, []);
    assert.throws(() => ledger.finish({ jobId, executionId, outcome: 'completed', report: 'late' }), { code: 'execution_not_running' });
    ledger.resolveExecution({ jobId, operatorId: 'operator', outcome: 'failed', report: 'abandoned', evidence: 'confirmed' });
    await host.scan();
    assert.deepEqual(starts, [], 'unarchive and review do not revive canceled work');
  } finally {
    ledger?.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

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
        assert.deepEqual(ledger.pendingAcceptance('origin').map(job => [job.jobId, job.result.outcome]), [[jobId, 'interrupted']]);
        return;
      }
      assert.equal(grant.job.jobId, jobId);
      assert.equal((await adapter.activate(activation)).grant, null);
      assert.throws(() => ledger.finish(result), { code: 'stale_execution' });
      const successorReport = { ...result, executionId: grant.executionId };
      ledger.registerExecutionReport({ ...successor, ...successorReport });
      ledger.finish(successorReport);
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

test('a failed head commit releases its fence at the failure point, so an immediate retry is not refused', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-failed-commit-'));
  const env = makeThreadEnv({ baseDir, suffix: 'threads' });
  const ledger = openCoderJobLedger(join(baseDir, 'coder'));
  const commit = env.core.commitSessionSuccession.bind(env.core);
  const errors = [];
  try {
    const initial = await startCoderThread(env, 'first');
    const { threadId, headGeneration } = initial;
    const targetThreadId = threadId;
    const prior = { targetThreadId: threadId, runtimeIdentity: 'runtime-A' };
    const successor = { targetThreadId: threadId, runtimeIdentity: 'runtime-B' };
    ledger.admitExecutionTarget(prior);
    const jobId = ledger.submit({ targetThreadId, recipientThreadId: 'origin', requestKey: 'one', instruction: 'work' }).jobId;
    const { executionId } = ledger.claimNext(prior);
    ledger.recordExecutionCheckpoint({ ...prior, jobId, executionId, sessionId: 'first',
      generation: headGeneration, checkpoint: 'stopped-checkpoint' });
    const host = createCoderJobExecutor({ ledger, core: env.core, archive: env.archive,
      getRuntime: sessionId => sessionId === 'second' ? successor : null,
      wakeRuntime: async () => assert.fail('nothing to wake'),
      request: async (_runtime, msg) => msg.operation === 'inspect'
        ? { ok: true, meta: { ...successor, idle: true, threadId, sessionId: 'second', headGeneration: headGeneration + 1 } }
        : assert.fail(`no execution may be started: ${msg.operation}`),
      onError: error => errors.push(error),
    });
    const integration = createThreadIntegration({ control: env.control, coderJobHandoff: host, publishThreadEvent: () => {} });
    // The automatic rotation is the path that offers a running grant a resume.
    const succession = { agentId: 'coder', threadId, fromSessionId: 'first', toSessionId: 'second',
      seedContinuation: false, allowJobResume: true };
    assert.equal(ledger.confirmExecutionDrained({ ...prior, executionId }), true);
    await env.core.beginSessionHandoff({ threadId, fromSessionId: 'first', reason: 'trim' });
    let failures = 1;
    env.core.commitSessionSuccession = async (draft) => {
      if (failures-- > 0) throw Object.assign(new Error('store write failed'), { code: 'EIO' });
      return commit(draft);
    };
    const failed = await integration.applySessionSuccession(succession);
    env.core.commitSessionSuccession = commit;
    assert.equal(failed.reason, 'handoff_failed');
    assert.equal((await env.core.getThread(threadId)).headSessionId, 'first');
    // The failure ended the head change: the fence has nothing left to guard and
    // the interrupted grant stays under review instead of being resumed or replayed.
    assert.equal(ledger.inspectExecution(threadId).handoff, null);
    assert.equal(ledger.get(jobId).state, 'uncertain');
    assert.equal(ledger.get(jobId).uncertainty, 'checkpoint_handoff_aborted');

    await env.core.beginSessionHandoff({ threadId, fromSessionId: 'first', reason: 'trim' });
    const retried = await integration.applySessionSuccession(succession);
    assert.equal(retried.applied, true, retried.reason);
    assert.equal((await env.core.getThread(threadId)).headSessionId, 'second');
    assert.equal(ledger.get(jobId).state, 'uncertain', 'the new head does not inherit the interrupted grant');
    // The retry's own fence needs no checkpoint for a job under review and converges on the next scan.
    await host.scan();
    assert.equal(ledger.inspectExecution(threadId).handoff, null);
    assert.equal(ledger.get(jobId).state, 'uncertain');
    assert.deepEqual(errors, []);
  } finally {
    env.core.commitSessionSuccession = commit;
    ledger.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});

test('a coordinator that dies between the thread failure and the fence release is converged by the next scan', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'claw-job-crashed-fence-'));
  const env = makeThreadEnv({ baseDir, suffix: 'threads' });
  const ledger = openCoderJobLedger(join(baseDir, 'coder'));
  try {
    const initial = await startCoderThread(env, 'first');
    const { threadId, headGeneration } = initial;
    const targetThreadId = threadId;
    const prior = { targetThreadId: threadId, runtimeIdentity: 'runtime-A' };
    ledger.admitExecutionTarget(prior);
    const jobId = ledger.submit({ targetThreadId, recipientThreadId: 'origin', requestKey: 'one', instruction: 'work' }).jobId;
    const { executionId } = ledger.claimNext(prior);
    ledger.recordExecutionCheckpoint({ ...prior, jobId, executionId, sessionId: 'first',
      generation: headGeneration, checkpoint: 'stopped-checkpoint' });
    await env.core.beginSessionHandoff({ threadId, fromSessionId: 'first', reason: 'trim' });
    // The coordinator sealed the grant and recorded the thread's failure, then died
    // before it could release the fence it had raised for a head change that never happened.
    await createCoderJobThreadHandoff({ core: env.core, ledger }).seal({ threadId,
      fromSessionId: 'first', toSessionId: 'second', successorIdentity: 'runtime-B', handoffId: 'crashed',
      stoppedCheckpoint: { executionId, checkpoint: 'stopped-checkpoint' } });
    await env.core.failSessionHandoff(threadId, { reason: 'handoff_failed', stage: 'advance_head', error: 'coordinator died' });
    await abortPendingSuccession(env.core, threadId, { stage: 'advance_head', reason: 'handoff_failed', error: 'coordinator died' });
    assert.equal(ledger.inspectExecution(threadId).handoff.handoffId, 'crashed');
    const host = createCoderJobExecutor({ ledger, core: env.core, archive: env.archive,
      getRuntime: () => null,
      wakeRuntime: async () => assert.fail('a failed thread does not wake a runtime'),
      request: async () => assert.fail('nothing to inspect'),
    });
    await host.scan();
    assert.equal(ledger.inspectExecution(threadId).handoff, null);
    assert.equal(ledger.get(jobId).state, 'uncertain');
    assert.equal(ledger.get(jobId).uncertainty, 'checkpoint_handoff_aborted');
    assert.equal((await env.core.getThread(threadId)).headSessionId, 'first');
  } finally {
    ledger.close();
    rmSync(baseDir, { recursive: true, force: true });
  }
});
