// ADR-0063: only the Coder host grants execution. Runtime inspection reports
// local facts, never authorizes a replay or substitutes for the WorkThread head.
import { randomUUID } from 'node:crypto';
import { requestRuntimeAck } from './shared/ipc.js';
import { createCoderJobThreadHandoff } from './coder-job-thread-handoff.js';

export function createCoderJobExecutor({ ledger, core, archive, getRuntime, wakeRuntime,
  request = requestRuntimeAck, onError = () => {} }) {
  const inflight = new Map();
  const admitted = new WeakMap();
  const retiring = new WeakSet();
  const unresponsive = new WeakMap();
  const handoff = createCoderJobThreadHandoff({ core, ledger });

  async function authorizeHeadCommit(commit) {
    // Queued instructions belong to the thread, not the old head. With no
    // execution slot, there is nothing to fence: the handoff blocks first
    // claim under this same lock, and the revision pins that observation.
    let unowned = false;
    const { record } = await core.store.update(commit.threadId, thread => {
      if (thread.pendingSuccession && thread.headSessionId === commit.fromSessionId
          && !ledger.inspectExecution(commit.threadId)) unowned = true;
      return thread;
    }, { expectedRevision: commit.expectedRevision });
    if (unowned) return record.revision;
    const successor = getRuntime(commit.toSessionId);
    const observed = successor && await control(successor, 'inspect');
    const successorIdentity = observed?.ok && observed.meta?.runtimeIdentity;
    if (!successorIdentity || getRuntime(commit.toSessionId) !== successor) {
      throw Object.assign(new Error('Coder successor runtime unavailable'), { code: 'coder_successor_unavailable', status: 409 });
    }
    const existing = ledger.inspectExecution(commit.threadId);
    if (!existing) {
      // A first claim racing with the handoff must also observe the fence.
      ledger.admitExecutionTarget({ targetThreadId: commit.threadId, runtimeIdentity: `unbound:${randomUUID()}` });
    }
    const thread = await core.getThread(commit.threadId);
    const stoppedCheckpoint = commit.allowJobResume && existing?.job?.state === 'running'
      && !existing.job.cancellationReason && ledger.hasExecutionExitProof({ targetThreadId: commit.threadId,
        runtimeIdentity: existing.runtimeIdentity, executionId: existing.executionId })
      ? ledger.getExecutionCheckpoint(existing.executionId, commit.fromSessionId, core.headGeneration(thread)) : undefined;
    await handoff.seal({ ...commit, successorIdentity, handoffId: existing?.handoff?.handoffId ?? randomUUID(), stoppedCheckpoint });
    return handoff.authorizeHeadCommit(commit);
  }

  async function settleHeadHandoff(thread, pending) {
    const intent = pending.headTransition;
    if (!intent || thread.pendingSuccession) return;
    const head = { sessionId: thread.headSessionId, generation: core.headGeneration(thread) };
    if (head.sessionId === intent.fromSessionId && head.generation === intent.fromGeneration) {
      // The head change this fence was raised for did not happen and none is
      // pending: the original head is the authority again, whatever the
      // thread's status (rotation_failed, archived, closed). Check under the
      // WorkThread write lock: a concurrent begin or commit must not be able
      // to turn an abandoned fence into a live handoff.
      await core.store.update(thread.threadId, (current) => {
        if (!current.pendingSuccession && current.headSessionId === intent.fromSessionId
            && core.headGeneration(current) === intent.fromGeneration) {
          ledger.abandonExecutionHandoff({ handoffId: pending.handoffId, originalHead: head });
        }
        return current;
      });
    } else if (pending.checkpoint === null && head.sessionId === intent.toSessionId && head.generation === intent.fromGeneration + 1) {
      // No continuation grant exists without a checkpoint. Register the
      // committed successor's slot even if its original process is now gone;
      // normal reconciliation can then bind the observed new incarnation.
      await handoff.activate({ threadId: thread.threadId, handoffId: pending.handoffId,
        runtimeIdentity: pending.successorIdentity });
    }
  }

  // A sealed fence outlives neither an abandoned head change nor a crash in
  // the middle of one. Converge it from the durable record on every scan and
  // at the known failure point; eligibility to execute is a separate question.
  async function convergeSealedHandoff(threadId) {
    const pending = ledger.inspectExecution(threadId)?.handoff;
    if (!pending) return;
    const thread = await core.getThread(threadId);
    if (thread) await settleHeadHandoff(thread, pending);
  }

  function retireRuntime(runtime, { forSuccession = false } = {}) {
    if (!runtime) return;
    retiring.add(runtime);
    const binding = admitted.get(runtime);
    if (!binding) return;
    if (forSuccession) return checkpointAndRetire(runtime, binding);
    ledger.retireExecutionRuntime({ ...binding, reason: 'execution_runtime_stopped' });
  }

  function confirmSessionExit(runtime, proofs) {
    retiring.add(runtime);
    const binding = admitted.get(runtime);
    if (!binding || !Array.isArray(proofs)) return;
    for (const proof of proofs) {
      if (proof?.targetThreadId !== binding.targetThreadId || proof.runtimeIdentity !== binding.runtimeIdentity
          || typeof proof.executionId !== 'string' || !proof.executionId) continue;
      try { ledger.confirmExecutionDrained({ ...binding, executionId: proof.executionId }); }
      catch (error) { onError(error, binding.targetThreadId); }
    }
  }

  // Record the volatile conclusion the runtime still holds. Both the steady
  // reconcile and the retirement seam converge facts the same way.
  function settleFact({ targetThreadId, fact, slot }) {
    const saved = ledger.get(fact.jobId);
    if (saved?.targetThreadId !== targetThreadId || !slot) throw new Error('Unexpected Coder execution fact');
    // A host decision or audited resolution may have already revoked this
    // grant. Clear the volatile fact without letting it overwrite that decision.
    if (saved.state === 'running') {
      if (slot.executionId !== fact.executionId) throw new Error('Unexpected Coder execution grant');
      if (fact.kind === 'result') ledger.finish(fact);
      else if (fact.kind === 'canceled') ledger.confirmCancellation(fact);
      else if (fact.kind === 'uncertain') ledger.markExecutionUncertain(fact);
      else throw new Error('Unknown Coder execution fact');
    }
  }

  // A refused checkpoint only proves this job's own turns are not paused. The
  // grant may have finished its report in the gap between the rotation notice
  // and this stop; that conclusion belongs in the ledger before the job is
  // treated as unknown (ADR-0063 2026-12-06 修订). A runtime that cannot be
  // read here leaves the current decision to reconcile, as before.
  async function collectConclusion(runtime, binding) {
    let observation;
    try { observation = await control(runtime, 'inspect'); } catch { return false; }
    const meta = observation?.ok ? observation.meta : null;
    if (!meta?.runtimeIdentity || meta.runtimeIdentity !== binding.runtimeIdentity || !meta.fact) return false;
    settleFact({ targetThreadId: binding.targetThreadId, fact: meta.fact,
      slot: ledger.inspectExecution(binding.targetThreadId) });
    // Acknowledge only once SQLite has committed; repeating the write is idempotent.
    // A lost acknowledgement leaves the fact available to the next inspection.
    await Promise.resolve(control(runtime, 'inspect', { runtimeIdentity: meta.runtimeIdentity,
      acknowledgedExecutionId: meta.fact.executionId })).catch(() => null);
    return true;
  }

  async function checkpointAndRetire(runtime, binding) {
    const { targetThreadId } = binding;
    const thread = await core.getThread(targetThreadId);
    const slot = ledger.inspectExecution(targetThreadId);
    if (thread?.pendingSuccession && !thread.hold && !thread.deleting && slot?.job?.state === 'running'
        && slot.runtimeIdentity === binding.runtimeIdentity && !slot.job.cancellationReason) {
      const sessionId = thread.headSessionId;
      const generation = core.headGeneration(thread);
      const proof = await control(runtime, 'checkpoint', { runtimeIdentity: binding.runtimeIdentity, executionId: slot.executionId });
      let recorded = false;
      if (proof.ok && proof.meta?.checkpoint) {
        await core.store.update(targetThreadId, current => {
          const live = ledger.inspectExecution(targetThreadId);
          if (current.pendingSuccession && !current.hold && !current.deleting && current.headSessionId === sessionId
              && core.headGeneration(current) === generation && getRuntime(sessionId) === runtime
              && live?.runtimeIdentity === binding.runtimeIdentity && live.executionId === slot.executionId
              && live.job?.state === 'running' && !live.job.cancellationReason && !live.handoff) {
            const checkpoint = ledger.getExecutionCheckpoint(slot.executionId, sessionId, generation);
            if (!checkpoint) ledger.recordExecutionCheckpoint({ ...binding, sessionId, generation,
              jobId: slot.job.jobId, executionId: slot.executionId, checkpoint: proof.meta.checkpoint });
            recorded = true;
          }
          return current;
        });
      }
      if (recorded) return;
      // No checkpoint: the job may already have finished inside the old
      // session. Take that conclusion into the ledger first, so a completed
      // job is published instead of being retired as unknown. Retiring then
      // finds no running job and marks nothing uncertain. An unreadable or
      // inconsistent runtime keeps today's outcome — retired as unknown — and
      // is reported like any other reconciliation error.
      await collectConclusion(runtime, binding).catch(error => onError(error, targetThreadId));
    }
    ledger.retireExecutionRuntime({ ...binding, reason: 'execution_runtime_stopped' });
  }

  async function registerReport(runtime, input) {
    const binding = admitted.get(runtime);
    if (!binding || binding.runtimeIdentity !== input?.runtimeIdentity) {
      throw Object.assign(new Error('No current Coder execution binding'), { code: 'stale_execution' });
    }
    const { targetThreadId, runtimeIdentity } = binding;
    await core.store.update(targetThreadId, async current => {
      const archived = await archive.isArchived(targetThreadId);
      if (!isOpen(current) || archived || getRuntime(current.headSessionId) !== runtime || retiring.has(runtime)) {
        throw Object.assign(new Error('Coder execution head is no longer current'), { code: 'stale_execution' });
      }
      ledger.registerExecutionReport({ ...input, targetThreadId, runtimeIdentity });
      return current;
    });
  }

  function control(runtime, operation, fields = {}) {
    return request(runtime, { type: 'coder-job-control-request', operation, ...fields }, 'coder-job-control-result');
  }

  function isOpen(thread) {
    return thread?.workspaceId === 'coder' && thread.status === 'open' && !thread.hold
      && !thread.pendingSuccession && !thread.deleting && Boolean(thread.headSessionId);
  }

  async function eligible(threadId) {
    if (await archive.isArchived(threadId)) return null;
    const thread = await core.getThread(threadId);
    return isOpen(thread) ? thread : null;
  }

  function unknown(slot, reason) {
    if (slot?.job?.state === 'running' && !slot.handoff) {
      ledger.markExecutionUncertain({ jobId: slot.job.jobId, executionId: slot.executionId, reason });
    }
  }

  async function reconcile(threadId) {
    if (!await archive.isArchived(threadId)) await convergeSealedHandoff(threadId);
    const thread = await eligible(threadId);
    let slot = ledger.inspectExecution(threadId);
    if (!thread) {
      // The archive marker can survive a crash before the stop hook runs.
      // It prevents new grants, not reconciliation of the old one.
      await core.store.update(threadId, async current => {
        if (await archive.isArchived(threadId)) {
          ledger.reconcileArchivedTarget(threadId);
        } else if (!current.pendingSuccession && !getRuntime(current.headSessionId)) {
          unknown(ledger.inspectExecution(threadId), 'execution_runtime_lost');
        }
        return current;
      });
      return;
    }
    if (slot?.handoff) {
      const transition = slot.handoff.headTransition;
      if (!slot.handoff.checkpoint || thread.headSessionId !== transition?.toSessionId
          || core.headGeneration(thread) !== transition.fromGeneration + 1) return;
    }
    const sessionId = thread.headSessionId;
    let runtime = getRuntime(sessionId);
    if (!runtime) {
      // The previous process may have performed work before it disappeared.
      // Never wake a new process for that grant, even on the same Session.
      if (slot?.job?.state === 'running' && !slot.handoff) return unknown(slot, 'execution_runtime_lost');
      if (ledger.executionDrain(threadId)) return;
      const wake = await wakeRuntime(sessionId);
      if (!wake?.ok) return { attempted: 0, delivered: 0, reason: 'runtime_not_accepting', runtimeWake: wake };
      runtime = getRuntime(sessionId);
      if (!runtime) return;
    }
    const draining = ledger.executionDrain(threadId);
    const observation = await control(runtime, 'inspect', draining ? { drainExecutionId: draining.executionId,
      drainRuntimeIdentity: draining.runtimeIdentity } : {});
    if (!observation?.ok || !observation.meta?.runtimeIdentity
        || observation.meta.sessionId !== sessionId || observation.meta.threadId !== threadId
        || observation.meta.headGeneration !== core.headGeneration(thread)) {
      const executionId = slot?.job?.state === 'running' && !slot.handoff ? slot.executionId : null;
      if (!executionId) return;
      // A transient missed reply is not enough. Two consecutive bounded
      // inspections for this exact grant revoke it, without asserting stop.
      const previous = unresponsive.get(runtime);
      if (previous !== executionId) {
        unresponsive.set(runtime, executionId);
        return;
      }
      await core.store.update(threadId, current => {
        const active = ledger.inspectExecution(threadId);
        if (current.headSessionId === sessionId && core.headGeneration(current) === core.headGeneration(thread)
            && !current.pendingSuccession && getRuntime(sessionId) === runtime && active?.executionId === executionId) {
          unknown(active, 'execution_runtime_unresponsive');
        }
        return current;
      });
      return;
    }
    unresponsive.delete(runtime);
    const { runtimeIdentity, activeExecutionId, fact } = observation.meta;
    let acknowledgedExecutionId;
    let startReply;
    let startingJob = false;
    // Serialize the final eligibility check with WorkThread's writes. The
    // grant and IPC send are initiated before releasing this lock; waiting for
    // the child inside it would deadlock with the child's own thread events.
    await core.store.update(threadId, async (current) => {
      if (isOpen(current) && !await archive.isArchived(threadId)
          && current.headSessionId === sessionId && core.headGeneration(current) === core.headGeneration(thread)
          && getRuntime(sessionId) === runtime && !retiring.has(runtime)) {
        reconcileObserved(current);
      }
      return current;
    });
    if (acknowledgedExecutionId) await control(runtime, 'inspect', { runtimeIdentity, acknowledgedExecutionId });
    if (startReply) {
      const reply = await startReply;
      if (!reply.ok) onError(new Error(reply.error || 'Coder execution start unconfirmed'), threadId);
      if (startingJob) return { attempted: 1, delivered: reply.ok ? 1 : 0, ...(!reply.ok ? { reason: 'runtime_not_accepting_input' } : {}) };
    }

    function reconcileObserved(current) {
      if (draining && draining.runtimeIdentity === runtimeIdentity && observation.meta.drainedExecutionId === draining.executionId) {
        ledger.confirmExecutionDrained({ targetThreadId: threadId, runtimeIdentity, executionId: draining.executionId });
      }
      slot = ledger.inspectExecution(threadId);
      if (slot?.handoff) {
        const pending = slot.handoff;
        const intent = pending.headTransition;
        const generation = core.headGeneration(current);
        if (!pending.checkpoint || !observation.meta.idle || intent?.toSessionId !== sessionId
            || generation !== intent.fromGeneration + 1) return;
        const { grant } = ledger.activateExecutionHandoff({ handoffId: pending.handoffId,
          committedIdentity: pending.successorIdentity, committedHead: { sessionId, generation }, runtimeIdentity });
        if (grant) startExecution(grant, true);
        return;
      }
      if (slot && slot.runtimeIdentity !== runtimeIdentity) {
        // The same head may have been restarted without changing its Session ID.
        // Rebind the slot, not the work: an interrupted grant stays under review.
        ledger.replaceExecutionRuntime({ targetThreadId: threadId,
          predecessorIdentity: slot.runtimeIdentity, successorIdentity: runtimeIdentity, handoffId: randomUUID() });
        slot = ledger.inspectExecution(threadId);
      }
      if (fact) {
        settleFact({ targetThreadId: threadId, fact, slot });
        // Only acknowledge once SQLite has committed. If the reply is lost the
        // child keeps this fact available; repeating the same write is idempotent.
        acknowledgedExecutionId = fact.executionId;
        return;
      }
      if (slot?.job?.state === 'running') {
        if (activeExecutionId !== slot.executionId) unknown(slot, 'execution_grant_not_observed');
        else if (slot.job.cancellationReason) {
          startReply = control(runtime, 'cancel', { runtimeIdentity,
            jobId: slot.job.jobId, executionId: slot.executionId });
        }
        return;
      }
      if (!observation.meta.idle) return;
      const target = { targetThreadId: threadId, runtimeIdentity };
      if (!slot) ledger.admitExecutionTarget(target);
      admitted.set(runtime, target);
      const grant = ledger.claimNext(target);
      if (!grant) return;
      startExecution(grant, false);

      function startExecution(grant, resume) {
        startingJob = true;
        admitted.set(runtime, { targetThreadId: threadId, runtimeIdentity });
        // 批次追加指令随首轮一起下发（ADR-0063 2026-12-05 第二批）。续跑不带：
        // 续跑以已验证检查点为前提，而检查点只能由已启动的执行产生；执行中
        // 追加的指令是线程指令，按线程指令的恢复语义到达新 head。
        const supplements = resume ? [] : ledger.batchedSupplements(grant.job.jobId);
        // A lost response never gives permission to start this grant again.
        startReply = control(runtime, 'start', {
          runtimeIdentity, threadId, headGeneration: core.headGeneration(current),
          jobId: grant.job.jobId, executionId: grant.executionId, instruction: grant.job.request.instruction,
          ...(supplements.length > 0 ? { supplements } : {}),
          ...(resume ? { resume: true } : {}),
        });
      }
    }
  }

  // Called at the known failure point with the commit that did not land. Only
  // the durable record decides what the fence converges to, so this is the
  // same convergence a scan performs, just without waiting for the next one.
  async function abandonHeadCommit(commit) {
    await convergeSealedHandoff(commit.threadId);
  }

  function tick(threadId) {
    if (inflight.has(threadId)) return inflight.get(threadId);
    const work = Promise.resolve().then(() => reconcile(threadId)).finally(() => inflight.delete(threadId));
    inflight.set(threadId, work);
    return work;
  }

  async function scan() {
    for (const threadId of ledger.executionWorkTargets()) {
      try { await tick(threadId); } catch (error) { onError(error, threadId); }
    }
  }

  return Object.freeze({ tick, scan, retireRuntime, confirmSessionExit, authorizeHeadCommit, abandonHeadCommit, registerReport });
}
