import { requestRuntimeAck } from './shared/ipc.js';

// The WorkThread lock orders authorization against its lifecycle writes. The
// ledger keeps the durable receipt, one-shot grant and settlement. IPC only
// carries observations and the already-persisted grant.
// The runtime hands a result to the session's own notice channel, which merges
// it into a running turn or starts one. Delivery therefore never waits for the
// recipient to be idle, and the recipient's turn outcome is not a ledger fact.
const SETTLED_ELSEWHERE = new Set(['stale_recipient', 'recipient_sealed', 'followup_not_running', 'stale_followup']);

export function createCoderJobDelivery({ ledger, core, archive, getRuntime, request = requestRuntimeAck,
  onError = () => {}, onRetry = () => {} }) {
  const inflight = new Map();
  const retiring = new WeakSet();
  const bindings = new WeakMap();
  const retryReported = new Map();
  const control = (runtime, operation, fields = {}, options) => request(runtime,
    { type: 'coder-job-followup-request', operation, ...fields }, 'coder-job-followup-result', options);
  const eligible = thread => thread.status === 'open' && !thread.hold && !thread.deleting
    && !thread.pendingSuccession && Boolean(thread.headSessionId);
  const address = thread => ({ recipientThreadId: thread.threadId, sessionId: thread.headSessionId,
    generation: core.headGeneration(thread) });

  // A start reply is settled under the lock that guards the grant, so a seal,
  // a head change or runtime retirement decides first when they race.
  async function settle(threadId, binding, grant, delivered) {
    await core.store.update(threadId, thread => {
      try {
        if (delivered) ledger.settleFollowup(binding, { jobId: grant.jobId, grantId: grant.grantId, reason: null });
        else ledger.requeueFollowup(binding, grant);
      } catch (error) {
        if (!SETTLED_ELSEWHERE.has(error?.code)) throw error;
      }
      return thread;
    });
  }

  async function reconcile(threadId) {
    let candidate;
    await core.store.update(threadId, async thread => {
      const recipient = address(thread);
      if (!eligible(thread) || await archive.isArchived(threadId)) return thread;
      const runtime = getRuntime(thread.agentId, recipient.sessionId);
      if (!runtime || retiring.has(runtime)) {
        ledger.bindRecipient({ ...recipient, runtimeIdentity: null }, { reopenSealedHead: true });
      } else {
        candidate = { recipient, runtime, agentId: thread.agentId };
        // After an aborted handoff the original head becomes eligible again.
        // Reopen admission, never the already-revoked processing grant.
        ledger.bindRecipient(recipient, { reopenSealedHead: true });
      }
      // Busy or absent runtimes never prevent durable acceptance.
      ledger.acceptPendingResults(recipient);
      return thread;
    });
    if (!candidate) return;
    const { runtime, recipient, agentId } = candidate;
    // A grant still running after a lost start reply is probed by identity.
    const probed = ledger.inspectFollowup(threadId);
    const observed = await control(runtime, 'inspect', probed ? { probeGrantId: probed.grantId } : {});
    const meta = observed?.ok && observed.meta;
    if (!meta?.runtimeIdentity || meta.sessionId !== recipient.sessionId || meta.threadId !== threadId
        || meta.headGeneration !== recipient.generation || !Array.isArray(meta.facts)) return;
    const binding = { ...recipient, runtimeIdentity: meta.runtimeIdentity };
    const facts = meta.facts;
    const acknowledgement = [];
    let grant;
    let startReply;
    await core.store.update(threadId, async thread => {
      if (!eligible(thread) || await archive.isArchived(threadId)
          || thread.headSessionId !== recipient.sessionId || core.headGeneration(thread) !== recipient.generation
          || getRuntime(agentId, recipient.sessionId) !== runtime || retiring.has(runtime)) return thread;
      ledger.bindRecipient(binding);
      bindings.set(runtime, binding);
      let active = ledger.inspectFollowup(threadId);
      for (const fact of facts) {
        // Only the current grant is settled from a fact. Older facts were
        // already decided by a seal, a retirement or an audited resolution.
        if (active?.grantId === fact.grantId && active.jobId === fact.jobId) {
          ledger.settleFollowup(binding, fact);
          active = ledger.inspectFollowup(threadId);
        }
        acknowledgement.push(fact.grantId);
      }
      // The same runtime reporting no record of its own grant is positive
      // evidence that nothing reached the session input.
      if (active && probed?.grantId === active.grantId && meta.grant === 'unknown') {
        ledger.requeueFollowup(binding, active);
        active = null;
      }
      if (!active) {
        const claimed = ledger.claimFollowup(binding);
        if (claimed) {
          grant = { grantId: claimed.grantId, jobId: claimed.job.jobId };
          // Initiated under the lock, awaited outside it: the child may emit
          // thread events that the host processes under this same lock.
          startReply = control(runtime, 'start', { ...binding, threadId, grantId: grant.grantId,
            jobId: grant.jobId, targetThreadId: claimed.job.targetThreadId, result: claimed.job.result,
            ...(claimed.stopNotice ? { stopNotice: true } : {}) }, { timeoutMs: 10_000 });
        }
      }
      return thread;
    });
    for (const grantId of acknowledgement) {
      await control(runtime, 'inspect', { runtimeIdentity: meta.runtimeIdentity, acknowledgedGrantId: grantId });
    }
    if (!grant) return;
    const reply = await startReply;
    if (reply?.ok) {
      retryReported.delete(threadId);
      await settle(threadId, binding, grant, true);
    } else if (reply?.error === 'followup_notice_not_delivered') {
      await settle(threadId, binding, grant, false);
      // One report per job while the channel stays unavailable.
      if (retryReported.get(threadId) !== grant.jobId) {
        retryReported.set(threadId, grant.jobId);
        onRetry(threadId, grant.jobId);
      }
    } else onError(new Error(reply?.error || 'Coder followup start unconfirmed'), threadId);
  }

  function tick(threadId) {
    if (inflight.has(threadId)) return inflight.get(threadId);
    const work = reconcile(threadId).finally(() => inflight.delete(threadId));
    inflight.set(threadId, work);
    return work;
  }

  return Object.freeze({
    tick,
    async sealRecipientHead({ threadId, fromSessionId, expectedRevision }) {
      const { record } = await core.store.update(threadId, thread => {
        if (thread.headSessionId !== fromSessionId || !thread.pendingSuccession || thread.hold || thread.deleting) {
          throw Object.assign(new Error('Cannot seal Coder delivery for an obsolete head'), { code: 'head_mismatch', status: 409 });
        }
        if (ledger.ownsRecipient(threadId)) ledger.sealRecipient(address(thread));
        return thread;
      }, { expectedRevision });
      return record.revision;
    },
    retireRuntime(runtime) {
      if (!runtime) return;
      retiring.add(runtime);
      const binding = bindings.get(runtime);
      if (binding) ledger.retireRecipientRuntime(binding);
    },
    async scan() {
      for (const threadId of ledger.deliveryWorkRecipients()) {
        try { await tick(threadId); } catch (error) { onError(error, threadId); }
      }
    },
  });
}
