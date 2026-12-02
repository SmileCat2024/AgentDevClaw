import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCoderJobLedger } from '../server/coder-job-ledger.js';
import { createCoderJobDelivery } from '../server/coder-job-delivery.js';
import { createCoderJobFollowup } from '../scripts/coder-job-followup.js';
import { commitThreadHead } from '../server/thread-control/thread-integration.js';
import { createThreadLifecycleService } from '../server/thread-control/thread-lifecycle.js';
import { createThreadDeleteService } from '../server/thread-control/thread-delete.js';
import { makeThreadEnv } from './t007-helpers.js';

async function fixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'claw-coder-delivery-'));
  const dir = join(root, 'coder');
  const writer = openCoderJobLedger(dir);
  const reader = openCoderJobLedger(dir);
  const { core, archive, control, board } = makeThreadEnv({ baseDir: root, suffix: 'threads' });
  const runtimes = new Map();
  const starts = [];
  const errors = [];
  const retries = [];
  let inspectHook = async () => {};
  let startHook;
  let loseStartReply = false;
  let dropStart = false;
  const makeHost = (ledger = writer) => createCoderJobDelivery({ ledger, core, archive,
    getRuntime: (_agentId, sessionId) => runtimes.get(sessionId),
    onError: error => errors.push(error),
    onRetry: (threadId, jobId) => retries.push([threadId, jobId]),
    request: async (child, msg) => {
      if (msg.operation === 'start') {
        assert.equal(reader.get(msg.jobId).delivery, 'followup_running', 'runtime sees a durable authorization');
        assert.deepEqual(msg.result, reader.get(msg.jobId).result);
        if (startHook) await startHook(child, msg);
        // Lost in transit: the runtime never saw the start.
        if (dropStart) { dropStart = false; return { ok: false, error: 'start transport lost' }; }
        const reply = child.receiver ? await child.receiver.start(msg)
          : (starts.push({ child: child.id, jobId: msg.jobId, grantId: msg.grantId }),
            child.facts.push({ jobId: msg.jobId, grantId: msg.grantId, reason: null }), { ok: true });
        // Handled by the runtime, but the host never heard the reply.
        if (loseStartReply) { loseStartReply = false; return { ok: false, error: 'start transport lost' }; }
        return reply;
      }
      if (child.receiver) return child.receiver.inspect(msg);
      child.facts = child.facts.filter(fact => fact.grantId !== msg.acknowledgedGrantId);
      // idle is reported like a runtime mid-turn would: it must never gate a start.
      const meta = { threadId: child.threadId, sessionId: child.sessionId, headGeneration: child.generation,
        runtimeIdentity: child.id, idle: false, facts: child.facts, grant: child.grants[msg.probeGrantId] ?? 'unknown' };
      await inspectHook(child, msg);
      return { ok: true, meta };
    },
  });
  const startThread = sessionId => core.start({ sessionRef: { agentId: 'programming-helper', sessionId } });
  function attach(thread, suffix = '') {
    const child = { id: `${thread.headSessionId}-${suffix}`, threadId: thread.threadId,
      sessionId: thread.headSessionId, generation: core.headGeneration(thread), facts: [], grants: {} };
    runtimes.set(child.sessionId, child);
    return child;
  }
  function publish(threadId, n) {
    const { jobId } = writer.submit({ recipientThreadId: threadId, requestKey: `request-${n}`,
      targetThreadId: 'coder-target', instruction: 'fixture' });
    writer.cancelQueued({ jobId, recipientThreadId: threadId, report: `report-${n}` });
    return jobId;
  }
  try {
    await run({ writer, reader, dir, core, board, control, runtimes, starts, errors, retries, makeHost, startThread, attach, publish,
      onInspect(hook) { inspectHook = hook; }, onStart(hook) { startHook = hook; },
      loseNextStart() { dropStart = true; }, loseNextReply() { loseStartReply = true; } });
  } finally {
    reader.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function receiverFor(child, origin, deliver) {
  child.receiver = createCoderJobFollowup({ deliver, agent: {
    getRuntimeInputIdentity: () => ({ threadId: origin.threadId, sessionId: child.sessionId, headGeneration: child.generation }),
  } });
  return child.receiver;
}

test('interruption is discovered as a result and notified once to the original thread', () => fixture(async env => {
  const origin = await env.startThread('origin');
  env.attach(await env.startThread('branch'));
  const child = env.attach(origin);
  const target = { targetThreadId: 'coder-target', runtimeIdentity: 'worker' };
  env.writer.admitExecutionTarget(target);
  const { jobId } = env.writer.submit({ ...target, recipientThreadId: origin.threadId, requestKey: 'lost', instruction: 'work' });
  const { executionId } = env.writer.claimNext(target);
  env.writer.markExecutionUncertain({ jobId, executionId, reason: 'worker_lost' });
  await env.makeHost().scan();
  assert.deepEqual(env.starts.map(item => [item.child, item.jobId]), [[child.id, jobId]]);
  const restarted = env.makeHost();
  await restarted.scan();
  await restarted.scan();
  assert.equal(env.starts.length, 1);
  assert.equal(env.reader.get(jobId).state, 'uncertain');
  assert.equal(env.reader.get(jobId).delivery, 'followup_processed');
  assert.equal(env.reader.get(jobId).result.outcome, 'interrupted');
  assert.deepEqual(env.errors, []);
}));

test('results reach a recipient that is mid-turn through its notice channel, in order, one grant at a time', () => fixture(async env => {
  const origin = await env.startThread('origin');
  const branch = await env.startThread('branch');
  env.attach(branch);
  const host = env.makeHost();
  const first = env.publish(origin.threadId, 1);
  await host.scan();
  // Offline: the result is accepted durably and nothing is attempted.
  assert.equal(env.reader.get(first).delivery, 'pending_followup');
  assert.deepEqual(env.starts, []);
  const child = env.attach(origin);
  const delivered = [];
  receiverFor(child, origin, async (event) => { delivered.push(event); });
  await host.scan();
  await host.scan();
  assert.deepEqual(delivered.map(event => event.workIds), [[`coder-job:${first}`]]);
  assert.equal(env.reader.get(first).delivery, 'followup_processed');
  assert.deepEqual(env.reader.pendingFollowups(branch.threadId), [], 'another thread is never a recipient');
  // A second result published while the recipient is still processing the first
  // one is handed to the same channel on the next scan instead of being held.
  const second = env.publish(origin.threadId, 2);
  await host.scan();
  await host.scan();
  assert.deepEqual(delivered.map(event => event.workIds), [[`coder-job:${first}`], [`coder-job:${second}`]]);
  assert.deepEqual([first, second].map(id => env.reader.get(id).delivery), ['followup_processed', 'followup_processed']);
  assert.match(delivered[1].text, /^\[Coder 监视 execution_cancelled\] threadId=coder-target commandId=\S+\nreport-2\n完整回复：result coder-target$/);
  assert.equal(delivered[1].sessionId, child.sessionId);
  assert.deepEqual(env.errors, []);
}));

test('a notice channel outage returns the grant instead of reviewing the result, and recovers on a later scan', () => fixture(async env => {
  const origin = await env.startThread('origin');
  const jobId = env.publish(origin.threadId, 1);
  const child = env.attach(origin);
  let attempts = 0;
  receiverFor(child, origin, async () => {
    attempts++;
    if (attempts <= 2) throw Object.assign(new Error('viewer rejected before enqueue'), { notDelivered: true });
  });
  const host = env.makeHost();
  await host.scan();
  assert.equal(attempts, 1);
  assert.equal(env.reader.get(jobId).delivery, 'pending_followup', 'an explicit non-delivery is not an ambiguous outcome');
  await host.scan();
  assert.equal(attempts, 2);
  assert.deepEqual(env.retries, [[origin.threadId, jobId]], 'the outage is reported once per job while it persists');
  await host.scan();
  assert.equal(attempts, 3);
  assert.equal(env.reader.get(jobId).delivery, 'followup_processed');
  assert.deepEqual(env.retries, [[origin.threadId, jobId]]);
  assert.equal(env.reader.get(jobId).result.report, 'report-1');
  assert.deepEqual(env.errors, []);
}));

test('an ambiguous Viewer reply is not proof of non-delivery and does not replay or block later results', () => fixture(async env => {
  const origin = await env.startThread('origin');
  const first = env.publish(origin.threadId, 1);
  const second = env.publish(origin.threadId, 2);
  const child = env.attach(origin);
  const accepted = [];
  receiverFor(child, origin, async event => {
    accepted.push(event.workIds[0]);
    if (accepted.length === 1) throw new Error('Viewer enqueued the notice but the reply was lost');
  });
  const host = env.makeHost();
  await host.scan();
  await host.scan();
  await host.scan();
  assert.equal(env.reader.get(first).delivery, 'followup_uncertain');
  assert.equal(env.reader.get(second).delivery, 'followup_processed');
  assert.deepEqual(accepted, [`coder-job:${first}`, `coder-job:${second}`]);
}));

test('a lost start reply is resolved from the runtime record: a delivered fact settles, an unknown grant is retried', () => fixture(async env => {
  const origin = await env.startThread('origin');
  const first = env.publish(origin.threadId, 1);
  const second = env.publish(origin.threadId, 2);
  const child = env.attach(origin);
  const delivered = [];
  receiverFor(child, origin, async (event) => { delivered.push(event.workIds[0]); });
  const count = (jobId) => delivered.filter(workId => workId === `coder-job:${jobId}`).length;
  const host = env.makeHost();
  // The handoff happened but the host never heard the reply.
  env.loseNextReply();
  await host.scan();
  assert.equal(env.reader.get(first).delivery, 'followup_running');
  assert.equal(count(first), 1);
  await host.scan();
  assert.equal(env.reader.get(first).delivery, 'followup_processed', 'the runtime fact proves the handoff');
  // The start never reached the runtime: the same runtime identity has no record of the grant.
  const third = env.publish(origin.threadId, 3);
  env.loseNextStart();
  await host.scan();
  assert.equal(env.reader.get(third).delivery, 'followup_running');
  assert.equal(count(third), 0);
  await host.scan();
  assert.equal(env.reader.get(third).delivery, 'followup_processed');
  assert.equal(env.reader.get(second).delivery, 'followup_processed');
  assert.deepEqual([first, second, third].map(count), [1, 1, 1], 'each result is handed over exactly once');
  // Each lost reply is reported; neither loss reviews the result or replays a delivery.
  assert.deepEqual(env.errors.map(error => error.message), ['start transport lost', 'start transport lost']);
}));

test('an ambiguous start stays under review after reopening the host, and does not block later results', () => fixture(async env => {
  const origin = await env.startThread('origin');
  const first = env.publish(origin.threadId, 1);
  const child = env.attach(origin, 'old');
  env.loseNextStart();
  await env.makeHost().scan();
  const oldGrant = env.reader.inspectFollowup(origin.threadId);
  assert.ok(oldGrant);
  assert.deepEqual(env.starts, []);
  const next = env.publish(origin.threadId, 2);
  env.runtimes.delete(child.sessionId);
  const reopened = openCoderJobLedger(env.dir);
  try {
    const host = env.makeHost(reopened);
    await host.scan();
    const uncertain = env.reader.get(first);
    assert.equal(uncertain.delivery, 'followup_uncertain');
    assert.equal(uncertain.followupReason, 'recipient_changed');
    assert.equal(env.reader.get(next).delivery, 'pending_followup');
    env.attach(origin, 'new');
    await host.scan();
    await host.scan();
    assert.deepEqual(env.starts.map(x => x.jobId), [next]);
    assert.throws(() => reopened.settleFollowup({ recipientThreadId: origin.threadId, sessionId: child.sessionId,
      generation: child.generation, runtimeIdentity: child.id }, oldGrant), { code: 'stale_recipient' });
    assert.equal(env.reader.get(first).result.report, 'report-1');
    const review = { jobId: first, operatorId: 'operator', evidence: 'Verified no recipient action remains.' };
    assert.equal(env.reader.hasUnsettledThreadJobs(origin.threadId), true);
    assert.throws(() => reopened.resolveFollowup({ ...review, jobId: next }), { code: 'followup_not_uncertain' });
    const settled = reopened.resolveFollowup(review);
    assert.equal(settled.delivery, 'followup_reviewed');
    assert.equal(settled.followupReason, uncertain.followupReason);
    assert.deepEqual(settled.followupReview, { operatorId: review.operatorId, evidence: review.evidence });
    assert.deepEqual(env.reader.get(first), settled);
    assert.deepEqual(reopened.resolveFollowup(review), settled);
    assert.throws(() => reopened.resolveFollowup({ ...review, evidence: 'changed' }), { code: 'followup_review_conflict' });
    assert.equal(env.reader.hasUnsettledThreadJobs(origin.threadId), false);
    assert.deepEqual(env.starts.map(x => x.jobId), [next]);
    assert.equal(env.reader.get(first).result.report, 'report-1');
  } finally { reopened.close(); }
}));

test('a delivered fact observed across a head commit cannot finish the sealed predecessor grant', () => fixture(async env => {
  const origin = await env.startThread('origin');
  const first = env.publish(origin.threadId, 1);
  const child = env.attach(origin);
  const host = env.makeHost();
  // Delivered, but the start reply was lost: the grant is still running and the
  // runtime keeps the delivered fact until the host acknowledges it.
  env.loseNextReply();
  await host.scan();
  const grant = env.reader.inspectFollowup(origin.threadId);
  assert.ok(grant);
  assert.deepEqual(child.facts.map(fact => fact.grantId), [grant.grantId]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  env.onInspect(async () => { entered.resolve(); await release.promise; });
  const scan = host.scan();
  try {
    await entered.promise;
    const begun = await env.core.beginSessionHandoff({ threadId: origin.threadId, fromSessionId: child.sessionId, reason: 'trim' });
    const { record } = await commitThreadHead({ core: env.core, board: env.board, agentId: origin.agentId,
      threadId: origin.threadId, fromSessionId: child.sessionId, toSessionId: 'successor',
      expectedRevision: begun.revision, endKind: 'trim', coderJobHandoff: {
        async sealRecipientHead(commit) {
          const revision = await host.sealRecipientHead(commit);
          // The seal must stop both writes through an independent connection
          // before the WorkThread change is visible, not just after it.
          const old = { recipientThreadId: origin.threadId, sessionId: child.sessionId, generation: child.generation };
          assert.throws(() => env.reader.acceptPendingResults(old), { code: 'recipient_sealed' });
          assert.throws(() => env.reader.bindRecipient(old), { code: 'recipient_sealed' });
          return revision;
        },
      } });
    assert.equal((await env.core.getThread(origin.threadId)).headSessionId, 'successor');
    assert.equal(env.reader.get(first).delivery, 'followup_uncertain');
    env.attach(record ?? await env.core.getThread(origin.threadId));
  } finally { release.resolve(); await scan; }
  await host.scan();
  assert.deepEqual(env.starts.map(x => x.jobId), [first]);
  assert.equal(env.reader.get(first).delivery, 'followup_uncertain', 'the successor is not handed the predecessor\'s result');
  assert.equal(env.reader.get(first).result.report, 'report-1');
  // Only the deliberately lost reply is reported.
  assert.deepEqual(env.errors.map(error => error.message), ['start transport lost']);
}));

test('deleting a recipient with unprocessed results refuses before stopping or removing its sessions', () => fixture(async env => {
  const origin = await env.startThread('origin');
  const jobId = env.publish(origin.threadId, 1);
  const host = env.makeHost();
  await host.scan();
  const cleanup = [];
  const deletion = createThreadDeleteService({ control: env.control,
    assertDeletable: ({ threadId }) => {
      if (env.reader.hasUnsettledThreadJobs(threadId)) throw Object.assign(new Error('unsettled'), { code: 'unsettled' });
    },
    stopSession: async (_agentId, sessionId) => { cleanup.push(sessionId); },
  });
  await assert.rejects(deletion.deleteThread(origin.threadId), { code: 'unsettled' });
  assert.deepEqual(cleanup, []);
  assert.equal((await env.core.getThread(origin.threadId)).headSessionId, 'origin');
  assert.equal(env.reader.get(jobId).delivery, 'pending_followup');
  env.attach(origin);
  await host.scan();
  await host.scan();
  assert.equal((await deletion.deleteThread(origin.threadId)).deleted, true);
  assert.deepEqual(cleanup, ['origin']);
  assert.equal(env.reader.get(jobId).result.report, 'report-1');
}));

test('archived work does not block discovery for other threads and survives restoration', () => fixture(async env => {
  const a = await env.startThread('archived');
  const b = await env.startThread('live');
  const lifecycle = createThreadLifecycleService({ control: env.control });
  await lifecycle.archiveThread(a.threadId);
  const blocked = env.publish(a.threadId, 0);
  const live = Array.from({ length: 65 }, (_, i) => env.publish(b.threadId, i));
  const host = env.makeHost();
  await host.scan();
  assert.equal(env.reader.get(blocked).delivery, 'pending_acceptance');
  assert.deepEqual(env.reader.pendingFollowups(b.threadId).map(job => job.jobId), live);
  await lifecycle.unarchiveThread(a.threadId);
  await host.scan();
  assert.equal(env.reader.get(blocked).delivery, 'pending_followup');
  assert.deepEqual(env.starts, []);
  assert.deepEqual(env.errors, []);
}));
