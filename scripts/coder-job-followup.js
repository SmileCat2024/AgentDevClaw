import { randomUUID } from 'node:crypto';

// A HostedSession reports facts about this grant only. Recovery and acceptance
// belong to the parent ledger. The last hop is the session's own input queue,
// reached by the runtime host without going through any agent feature: the
// queue merges a reminder into a running turn at the next step boundary and
// starts a turn when idle, exactly like every other background wakeup. The
// ledger records that handoff, not the model's reaction.
export function createCoderJobFollowup({ agent, deliver }) {
  const runtimeIdentity = randomUUID();
  let closed = false;
  // grantId → { jobId, state }. A grant lives here while its handoff is in
  // flight and until the host acknowledges the delivered fact, so a lost start
  // reply is answered from this runtime's own record instead of a replay.
  const grants = new Map();

  return Object.freeze({
    inspect({ runtimeIdentity: expectedIdentity, acknowledgedGrantId, probeGrantId } = {}) {
      if (expectedIdentity === runtimeIdentity) grants.delete(acknowledgedGrantId);
      const facts = [...grants].filter(([, grant]) => grant.state !== 'delivering')
        .map(([grantId, grant]) => ({ jobId: grant.jobId, grantId,
          reason: grant.state === 'delivered' ? null : 'session_input_unconfirmed' }));
      return { ok: true, meta: { ...agent.getRuntimeInputIdentity(), runtimeIdentity, facts,
        grant: probeGrantId ? grants.get(probeGrantId)?.state ?? 'unknown' : null } };
    },
    start({ runtimeIdentity: expectedIdentity, threadId, sessionId, generation, jobId, grantId, result, targetThreadId }) {
      const current = agent.getRuntimeInputIdentity();
      if (expectedIdentity !== runtimeIdentity || current.threadId !== threadId || current.sessionId !== sessionId
          || current.headGeneration !== generation) return { ok: false, error: 'wrong_followup_head' };
      // A removed session has no input left for the notice to reach. Like a
      // failed hand-off below, that is the runtime's own positive evidence that
      // nothing was delivered, so the host returns the grant and tries the
      // session's next runtime.
      if (closed) return { ok: false, error: 'followup_notice_not_delivered' };
      // A duplicate start shares the first attempt instead of delivering twice.
      const existing = grants.get(grantId);
      if (existing) return existing.promise;
      const reason = { completed: 'completed', failed: 'execution_failed', canceled: 'execution_cancelled',
        interrupted: 'execution_interrupted' }[result.outcome];
      const summary = result.report.slice(0, 4000);
      const grant = { jobId, state: 'delivering', promise: null };
      grants.set(grantId, grant);
      grant.promise = (async () => {
        await deliver({
          eventId: `coder-job-result-evt-${jobId}`, workIds: [`coder-job:${jobId}`], sessionId,
          text: `[Coder 监视 ${reason}] threadId=${targetThreadId} commandId=${jobId}\n${summary}\n完整回复：result ${targetThreadId}`,
        });
        grant.state = 'delivered';
        return { ok: true };
      })().catch(error => {
        if (error?.notDelivered === true) {
          grants.delete(grantId);
          return { ok: false, error: 'followup_notice_not_delivered' };
        }
        // An unreadable or lost reply cannot say whether Viewer committed.
        grant.state = 'unconfirmed';
        return { ok: false, error: 'followup_notice_unconfirmed' };
      });
      return grant.promise;
    },
    close() { closed = true; },
  });
}
