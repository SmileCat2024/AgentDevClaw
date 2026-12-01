// ADR-0063: order two durable stores without treating READY or a Session
// snapshot as proof of a recoverable job. This adapter runs in the host, not
// the Coder process. Only the host may provide an authenticated runtime ID.
function refuse(code) {
  throw Object.assign(new Error(`Coder job handoff: ${code}`), { code, status: 409 });
}

export function createCoderJobThreadHandoff({ core, ledger }) {
  function verify(record, threadId) {
    if (!record || record.threadId !== threadId || record.workspaceId !== 'coder') refuse('invalid_coder_thread');
  }

  return Object.freeze({
    async seal({ threadId, fromSessionId, toSessionId, successorIdentity, handoffId, stoppedCheckpoint }) {
      const record = await core.getThread(threadId);
      verify(record, threadId);
      const active = ledger.inspectExecution(threadId);
      if (!active) refuse('coder_target_not_admitted');
      if (record.hold || record.status === 'closed') refuse('coder_thread_not_active');
      const previous = active.handoff;
      if (previous) {
        if (previous.handoffId !== handoffId || previous.successorIdentity !== successorIdentity
            || previous.headTransition?.fromSessionId !== fromSessionId
            || previous.headTransition?.toSessionId !== toSessionId) refuse('coder_handoff_in_progress');
        return previous;
      }
      if (record.headSessionId !== fromSessionId || !record.pendingSuccession) refuse('coder_head_mismatch');
      const running = active.job?.state === 'running';
      return ledger.sealExecutionHandoff({
        targetThreadId: threadId,
        predecessorIdentity: active.runtimeIdentity,
        successorIdentity,
        handoffId,
        ...(running ? {
          jobId: active.job.jobId,
          executionId: active.executionId,
          // The proof must describe this precise execution, not a checkpoint
          // collected before a different job won the slot.
          checkpoint: stoppedCheckpoint?.executionId === active.executionId ? stoppedCheckpoint.checkpoint ?? null : null,
        } : {}),
        headTransition: { fromSessionId, toSessionId, fromGeneration: core.headGeneration(record) },
      });
    },

    async authorizeHeadCommit({ threadId, fromSessionId, toSessionId, expectedRevision }) {
      const record = await core.getThread(threadId);
      verify(record, threadId);
      const active = ledger.inspectExecution(threadId);
      // No row is not a fence: another caller could admit the first runtime
      // while WorkThread is writing its head. An opted-in thread must have
      // a registered slot and a seal even on its first handoff.
      if (!active) refuse('coder_target_not_admitted');
      if (record.headSessionId !== fromSessionId || record.hold || !record.pendingSuccession) {
        refuse('coder_head_mismatch');
      }
      const intent = active.handoff?.headTransition;
      if (!intent || intent.fromSessionId !== fromSessionId || intent.toSessionId !== toSessionId
          || intent.fromGeneration !== core.headGeneration(record)) refuse('coder_handoff_not_sealed');
      // Authorize only the revision we actually checked. A caller-supplied
      // future revision must not let the CAS succeed against an unread state.
      if (expectedRevision !== undefined && expectedRevision !== record.revision) refuse('revision_conflict');
      return record.revision;
    },

    async activate({ threadId, handoffId, runtimeIdentity }) {
      // Bind the read to one specific transition; a later seal must not be
      // activated using this call's earlier WorkThread observation.
      const pending = ledger.getExecutionHandoff(handoffId);
      if (!pending || pending.targetThreadId !== threadId) refuse('coder_handoff_mismatch');
      const record = await core.getThread(threadId);
      verify(record, threadId);
      if (!pending.headTransition || record.hold || record.status !== 'open' || record.pendingSuccession) {
        refuse('coder_head_not_committed');
      }
      return ledger.activateExecutionHandoff({ handoffId: pending.handoffId, committedIdentity: runtimeIdentity,
        committedHead: { sessionId: record.headSessionId, generation: core.headGeneration(record) } });
    },
  });
}
