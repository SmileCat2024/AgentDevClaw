// Runtime half of ADR-0063. The parent grants execution and owns the
// ledger. This object holds one volatile grant and never restarts it.
import { randomUUID } from 'node:crypto';

export function createCoderJobExecution({ agent, arbiter, registerReport, persist, hasLiveBackground = () => true }) {
  const runtimeIdentity = randomUUID();
  let active = null;
  let pendingFact = null;
  let closed = false;
  let pause;
  const seen = new Set();
  function conclude(grant, kind, fields) {
    if (active !== grant || closed) return;
    active = null;
    pendingFact = { jobId: grant.jobId, executionId: grant.executionId, kind, ...fields };
  }

  return Object.freeze({
    inspect({ runtimeIdentity: expectedIdentity, acknowledgedExecutionId } = {}) {
      if (expectedIdentity === runtimeIdentity && pendingFact?.executionId === acknowledgedExecutionId) pendingFact = null;
      const { threadId, headGeneration, sessionId } = agent.getRuntimeInputIdentity();
      return { ok: true, meta: {
        runtimeIdentity, threadId, headGeneration, sessionId,
        activeExecutionId: active?.executionId ?? null,
        idle: !closed && !active && !pendingFact && arbiter.getStatus().status === 'idle',
        fact: pendingFact,
      } };
    },
    async checkpoint({ runtimeIdentity: expectedIdentity, executionId }) {
      const grant = active;
      if (closed || expectedIdentity !== runtimeIdentity || grant?.executionId !== executionId || grant.canceling) {
        return { ok: false, error: 'coder_job_wrong_execution' };
      }
      // Do not interrupt an arbitrary in-flight tool to manufacture evidence.
      // The rotation trigger has already drained the current step; wait for
      // its arbiter envelope to settle before assessing the snapshot.
      if (!pause) {
        pause = (async () => {
          if (arbiter.getStatus().activeEnvelopeId === executionId) await arbiter.waitForCompletion(executionId);
          if (active !== grant || (!grant.pausedForRotation && !grant.waitingForWakeup)
              || arbiter.getStatus().status !== 'idle' || hasLiveBackground()
              || agent.collectPendingWakeups().length) return { ok: false, error: 'coder_job_not_quiescent' };
          await arbiter.close('Coder checkpoint');
          if (closed || hasLiveBackground() || agent.collectPendingWakeups().length) {
            return { ok: false, error: 'coder_job_not_quiescent' };
          }
          await persist();
          return { ok: true, meta: { checkpoint: randomUUID() } };
        })();
      }
      return pause;
    },
    start({ runtimeIdentity: expectedIdentity, threadId, headGeneration, jobId, executionId, instruction, resume }) {
      const identity = agent.getRuntimeInputIdentity();
      if (expectedIdentity !== runtimeIdentity || identity.threadId !== threadId
          || identity.headGeneration !== headGeneration || !identity.sessionId) {
        return { ok: false, error: 'coder_job_wrong_head' };
      }
      if (typeof jobId !== 'string' || !jobId || typeof executionId !== 'string' || !executionId
          || typeof instruction !== 'string' || !instruction.trim()) {
        return { ok: false, error: 'coder_job_invalid_grant' };
      }
      if (closed || active || pendingFact || seen.has(executionId) || arbiter.getStatus().status !== 'idle') {
        return { ok: false, error: 'coder_job_execution_unavailable' };
      }
      const grant = { jobId, executionId };
      seen.add(executionId);
      active = grant;
      try {
        arbiter.enqueue({
          id: executionId, source: 'coder-job', sourceRef: jobId, deferOnDenied: false,
          text: resume
            ? `继续此前的任务。根据接续上下文和已有产物完成剩余事项，不要重复已完成的操作。\n\n原指令：${instruction}`
            : instruction,
        });
      } catch (error) {
        active = null;
        return { ok: false, error: String(error?.message || error) };
      }
      return { ok: true };
    },

    // Registered on this session's arbiter, not on the projected thread board.
    // An explicit report is the only source of result content. A turn boundary
    // determines whether it can be published, not whether the job succeeded.
    cancel({ runtimeIdentity: expectedIdentity, executionId, jobId }) {
      const grant = active;
      if (closed || expectedIdentity !== runtimeIdentity || grant?.executionId !== executionId || grant.jobId !== jobId) {
        return { ok: false, error: 'coder_job_wrong_execution' };
      }
      if (!grant.canceling) {
        grant.canceling = true;
        // Interrupt the owned arbiter envelope, never an unrelated turn.
        if (arbiter.getStatus().activeEnvelopeId === executionId) {
          arbiter.interruptActive('coder job cancellation requested', { clearQueue: false });
          agent.interrupt('coder-job-cancel');
        } else if (arbiter.getStatus().status !== 'idle') {
          grant.canceling = false;
          return { ok: false, error: 'coder_job_waiting_for_owned_turn' };
        }
      }
      if (arbiter.getStatus().status === 'idle') {
        if (hasLiveBackground()) return { ok: true, meta: { status: 'waiting_for_background' } };
        conclude(grant, 'canceled');
      }
      return { ok: true };
    },

    async onCallFinished(envelope) {
      const grant = active;
      if (!grant || closed) return;
      if (grant.finishing) return;
      const taskIds = envelope.metadata?.shell?.taskIds;
      const waking = envelope.source === 'shell' && envelope.kind === 'reminder' && Array.isArray(taskIds)
        && taskIds.some(id => grant.shellWakeups?.has(id));
      const owned = envelope.id === grant.executionId || waking;
      if (!owned) return;
      if (grant.canceling) {
        if (!hasLiveBackground()) conclude(grant, 'canceled');
        return;
      }
      if ((envelope.interruptedBy ?? envelope.outcome?.interruptedBy) === 'context_rotation') {
        grant.pausedForRotation = true;
        return;
      }
      if (grant.pausedForRotation) return;
      if (envelope.status !== 'completed') {
        conclude(grant, 'uncertain', { reason: 'job_turn_did_not_complete' });
        return;
      }
      const pending = envelope.outcome?.pendingWakeups ?? [];
      if (pending.length || hasLiveBackground()) {
        grant.waitingForWakeup = true;
        grant.shellWakeups = new Set(pending.filter(work => work.source === 'shell').map(work => work.id));
        return;
      }
      // Capture the final response from the authorized execution, not from
      // the thread's latest chat message (which may belong to another turn).
      const report = typeof envelope.result === 'string' && envelope.result.trim()
        ? envelope.result : '本次执行已结束，但 Coder 没有留下最终回复。';
      grant.finishing = true;
      try { await registerReport({ runtimeIdentity, jobId: grant.jobId, executionId: grant.executionId, outcome: 'completed', report }); }
      catch { return conclude(grant, 'uncertain', { reason: 'job_report_not_persisted' }); }
      return conclude(grant, 'result');
    },

    onUserInterrupt({ active: hasActiveTurn }) {
      const grant = active;
      // A suspended grant has no current envelope to emit callFinished. The
      // stop ends the grant, not the Shell work. An unrelated active turn
      // must still be interrupted independently of the grant.
      if (!hasActiveTurn && grant?.waitingForWakeup && !grant.pausedForRotation && !grant.finishing) {
        conclude(grant, 'uncertain', { reason: 'job_stopped_while_suspended' });
      }
    },

    // A closed session is not a stopped OS job. Revoke local admission before
    // quiescing; never manufacture a checkpoint from session persistence.
    close() { closed = true; },
  });
}
