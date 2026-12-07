// Runtime half of ADR-0063. The parent grants execution and owns the
// ledger. This object holds one volatile grant and never restarts it.
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

export function createCoderJobExecution({ agent, arbiter, registerReport, persist, hasLiveBackground = () => false,
  tracksProcesses = () => false }) {
  const turnScope = new AsyncLocalStorage();
  const runtimeIdentity = randomUUID();
  let active = null;
  let pendingFact = null;
  let closed = false;
  let pause;
  // Settles when the in-flight result write lands; a checkpoint request that
  // arrives mid-write waits for it instead of answering too early.
  let finishingWrite = Promise.resolve();
  const seen = new Set();
  const ownedTurns = new Map();
  const runningScopes = new Set();
  const processes = new Map();
  const stopOwnedProcesses = executionId => {
    for (const child of processes.get(executionId) ?? []) child.stop();
  };

  function processesExited(executionId) {
    const owned = processes.get(executionId);
    if (owned && [...owned].some(child => !child.hasExited())) return false;
    processes.delete(executionId);
    return true;
  }

  async function waitForOwnedExit(executionIds) {
    const deadline = Date.now() + 2_500;
    while (executionIds.some(id => !processesExited(id))) {
      // Expiration limits close latency; it never counts as exit evidence.
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return true;
  }

  function canRelease(executionId) {
    return typeof executionId === 'string' && tracksProcesses() && active?.executionId !== executionId && !runningScopes.has(executionId)
      && ![...ownedTurns.values()].some(grant => grant.executionId === executionId) && processesExited(executionId);
  }
  // The context guard can trip while an unrelated ordinary turn is what is
  // running, so a job waiting for its background work never learns about the
  // rotation from its own turns. The arbiter's interrupt notice carries the
  // cause: from that moment this session only winds down, and a wakeup that
  // lands in the gap before the host retires it is discarded with the session
  // (ADR-0063 2026-12-06 补充修订). The successor redoes the work.
  let rotationPending = false;
  arbiter.on?.('interrupted', ({ cause } = {}) => {
    if (cause === 'context_rotation') rotationPending = true;
  });
  function conclude(grant, kind, fields) {
    if (active !== grant || closed) return;
    // Do not keep handles for commands that have already exited.
    processesExited(grant.executionId);
    active = null;
    pendingFact = { jobId: grant.jobId, executionId: grant.executionId, kind, ...fields };
  }

  function enqueueOwned(grant, turn) {
    grant.turns.add(turn.id);
    ownedTurns.set(turn.id, grant);
    try {
      // 工单轮与普通轮一样在步骤边界消费会话输入（ADR-0063 2026-12-05 第二
      // 批）。报告来源隔离不依赖它：结果只取自有轮次的最后一条回复，
      // 步骤边界并入的输入既不新开轮次，也不获得结果发布权。
      const entry = arbiter.enqueue({ ...turn, deferOnDenied: false });
      // clearQueued resolves the envelope without emitting callFinished. Never
      // leave a job waiting forever on a wakeup the arbiter removed.
      if (entry && typeof arbiter.waitForCompletion === 'function') {
        void arbiter.waitForCompletion(turn.id).then((settled) => {
          ownedTurns.delete(turn.id);
          // A rotation sweep discards the wakeup along with the old session;
          // the successor redoes the work, so this is not a lost admission.
          if (settled?.interruptedBy === 'context_rotation') {
            grant.turns.delete(turn.id);
            return;
          }
          if (grant.turns.delete(turn.id)) conclude(grant, 'uncertain', { reason: 'job_turn_not_admitted' });
        });
      }
    } catch (error) {
      ownedTurns.delete(turn.id);
      grant.turns.delete(turn.id);
      throw error;
    }
  }

  // 批次追加指令的首轮拼装：与上面的指令属于同一张工单，不单独回复确认。
  function batchedText(supplements) {
    const items = supplements.map((entry, index) => `${index + 1}. ${entry.instruction}`).join('\n');
    return `追加指令（与上面的指令属于同一张工单，一并完成，不需要单独回复确认）：\n${items}`;
  }

  return Object.freeze({
    // Always shadow any inherited scope (the queue can be kicked by a Shell
    // callback). A late tool callback cannot borrow a different active turn.
    async runInTurn(envelope, run) {
      const grant = ownedTurns.get(envelope.id) ?? null;
      if (grant && (closed || grant !== active || grant.canceling || grant.pausedForRotation)) {
        throw new Error('Coder job turn authorization is no longer active');
      }
      const scope = { grant, open: true };
      if (grant) runningScopes.add(grant.executionId);
      try { return await turnScope.run(scope, run); }
      finally {
        scope.open = false;
        if (grant) runningScopes.delete(grant.executionId);
      }
    },
    getWorkScope() {
      const scope = turnScope.getStore();
      return !closed && scope?.open && scope.grant === active ? active?.executionId : undefined;
    },
    deliverWakeup({ eventId, workScope, text, workIds, ownerTurnIds }) {
      const grant = active;
      // A rotation in progress ends this session's admission for the job: the
      // wakeup is refused the same way one that finds the job already paused
      // would be.
      if (closed || !grant || grant.executionId !== workScope || grant.finishing || grant.pausedForRotation
          || rotationPending) {
        throw new Error('Shell wakeup does not belong to a current Coder execution');
      }
      // A cancellation is already responsible for this work. Absorb its
      // notices without allowing another turn to start under the grant.
      if (grant.canceling) return;
      // Dedicated arbiter entry, never a busy-time interjection in Viewer.
      enqueueOwned(grant, { id: randomUUID(), source: 'shell', sourceRef: eventId,
        text, kind: 'reminder', retainOnInterrupt: true,
        // 归属轮次（ADR-0066）：该轮继续权已撤销时，提醒在准入前被拒绝。
        ...(Array.isArray(ownerTurnIds) && ownerTurnIds.length > 0 ? { ownerTurnIds } : {}),
        ...(workIds?.length ? { metadata: { shell: { taskId: workIds.at(-1), taskIds: workIds } } } : {}) });
    },
    // An acknowledged outcome can disappear from memory before the Shell
    // processes actually exit. Keep the grant identity separate from it.
    getProcessTracker() {
      const scope = turnScope.getStore();
      if (!scope?.grant) return undefined;
      if (closed || !scope.open || scope.grant !== active || active.canceling) {
        throw new Error('Coder job process authorization is no longer active');
      }
      const { executionId } = scope.grant;
      return child => {
        let owned = processes.get(executionId);
        if (!owned) processes.set(executionId, owned = new Set());
        for (const previous of owned) if (previous.hasExited()) owned.delete(previous);
        owned.add(child);
      };
    },
    inspect({ runtimeIdentity: expectedIdentity, acknowledgedExecutionId, drainExecutionId, drainRuntimeIdentity } = {}) {
      if (expectedIdentity === runtimeIdentity && pendingFact?.executionId === acknowledgedExecutionId) pendingFact = null;
      if (drainRuntimeIdentity === runtimeIdentity && typeof drainExecutionId === 'string' && active?.executionId === drainExecutionId) {
        const grant = active;
        active = null; // The host has already published the interruption.
        if (grant.turns.has(arbiter.getStatus().activeEnvelopeId)) {
          arbiter.interruptActive('Coder job execution revoked', { clearQueue: false, cause: 'coder-job-cancel' });
        }
        stopOwnedProcesses(drainExecutionId);
      }
      if (drainRuntimeIdentity === runtimeIdentity && typeof drainExecutionId === 'string') {
        // A start that never arrived is also retired: a late start must not
        // run after this runtime has issued the exit proof.
        seen.add(drainExecutionId);
      }
      const { threadId, headGeneration, sessionId } = agent.getRuntimeInputIdentity();
      // An interruption can be published while its process tree winds down.
      // For other results keep the execution visible until the tree has exited.
      const settling = pendingFact && pendingFact.kind !== 'uncertain' && tracksProcesses()
        && !processesExited(pendingFact.executionId);
      return { ok: true, meta: {
        runtimeIdentity, threadId, headGeneration, sessionId,
        activeExecutionId: active?.executionId ?? (settling ? pendingFact.executionId : null),
        idle: !closed && !active && !pendingFact && arbiter.getStatus().status === 'idle',
        fact: settling ? null : pendingFact,
        ...(drainRuntimeIdentity === runtimeIdentity && canRelease(drainExecutionId)
          ? { drainedExecutionId: drainExecutionId } : {}),
      } };
    },
    async checkpoint({ runtimeIdentity: expectedIdentity, executionId }) {
      const grant = active;
      if (closed || expectedIdentity !== runtimeIdentity || grant?.executionId !== executionId || grant.canceling) {
        return { ok: false, error: 'coder_job_wrong_execution' };
      }
      // The checkpoint proves one thing only: this job's own turns have
      // stopped. Anything else the session was doing — live background work,
      // queued wakeups, ordinary turns — goes away with the old session and
      // is redone by the successor, so it is not a reason to refuse
      // (ADR-0063 2026-12-06 修订).
      //
      // Do not interrupt an arbitrary in-flight tool to manufacture evidence.
      // The rotation trigger has already drained the current step; wait for
      // its arbiter envelope to settle before answering.
      if (!pause) {
        pause = (async () => {
          const runningTurn = arbiter.getStatus().activeEnvelopeId;
          if (grant.turns.has(runningTurn)) await arbiter.waitForCompletion(runningTurn);
          // A grant that is finishing its report has no checkpoint to give:
          // wait for the write to land, then let the host collect the result.
          if (grant.finishing) await finishingWrite;
          if (active !== grant || grant.turns.size || (!grant.pausedForRotation && !grant.waitingForWakeup)) {
            return { ok: false, error: 'coder_job_turns_not_stopped' };
          }
          // Revoke this process's admission before saving, so a queued turn
          // cannot slip in between the snapshot and the successor.
          await arbiter.close('Coder checkpoint');
          if (closed) return { ok: false, error: 'coder_job_turns_not_stopped' };
          await persist();
          return { ok: true, meta: { checkpoint: randomUUID() } };
        })();
      }
      return pause;
    },
    start({ runtimeIdentity: expectedIdentity, threadId, headGeneration, jobId, executionId, instruction, resume, supplements = [] }) {
      const identity = agent.getRuntimeInputIdentity();
      if (expectedIdentity !== runtimeIdentity || identity.threadId !== threadId
          || identity.headGeneration !== headGeneration || !identity.sessionId) {
        return { ok: false, error: 'coder_job_wrong_head' };
      }
      if (typeof jobId !== 'string' || !jobId || typeof executionId !== 'string' || !executionId
          || typeof instruction !== 'string' || !instruction.trim()) {
        return { ok: false, error: 'coder_job_invalid_grant' };
      }
      // 批次追加指令（工单尚未开始时受理的）：形状不对按非法授权拒绝，不猜测。
      if (!Array.isArray(supplements) || supplements.some(entry => !entry
          || typeof entry.supplementId !== 'string' || !entry.supplementId
          || typeof entry.instruction !== 'string' || !entry.instruction.trim())) {
        return { ok: false, error: 'coder_job_invalid_grant' };
      }
      if (closed || active || pendingFact || seen.has(executionId) || arbiter.getStatus().status !== 'idle') {
        return { ok: false, error: 'coder_job_execution_unavailable' };
      }
      const grant = { jobId, executionId, turns: new Set() };
      seen.add(executionId);
      active = grant;
      try {
        enqueueOwned(grant, {
          id: executionId, source: 'coder-job', sourceRef: jobId,
          text: resume
            ? `继续此前的任务。根据接续上下文和已有产物完成剩余事项，不要重复已完成的操作。`
              + `上一个会话启动的后台命令已经随会话停止，需要的结果请重新运行取得。\n\n原指令：${instruction}`
            : supplements.length === 0 ? instruction : `${instruction}\n\n${batchedText(supplements)}`,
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
        // Interrupt an owned turn only. Queued owned turns will fail admission.
        if (grant.turns.has(arbiter.getStatus().activeEnvelopeId)) {
          arbiter.interruptActive('coder job cancellation requested', { clearQueue: false, cause: 'coder-job-cancel' });
          // The turn authority is already revoked; this keeps the observable
          // contract CallOutcome.interruptedBy === 'coder-job-cancel'.
          agent.interrupt('coder-job-cancel');
        }
      }
      if (!grant.turns.size) {
        if (hasLiveBackground(executionId)) return { ok: true, meta: { status: 'waiting_for_background' } };
        conclude(grant, 'canceled');
      }
      return { ok: true };
    },

    async onCallFinished(envelope) {
      // Drop the ownership record before any early return: a reminder refused
      // for its revoked owner turn can settle after its job already ended, and
      // the guards below would otherwise never remove the entry.
      ownedTurns.delete(envelope.id);
      const grant = active;
      if (!grant || closed || !grant.turns.delete(envelope.id) || grant.finishing) return;
      if (grant.canceling) {
        if (!grant.turns.size && !hasLiveBackground(grant.executionId)) conclude(grant, 'canceled');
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
      const pending = agent.collectPendingWakeups?.() ?? envelope.outcome?.pendingWakeups ?? [];
      if (grant.turns.size || pending.some(work => work.source === 'shell' && work.workScope === grant.executionId)
          || hasLiveBackground(grant.executionId)) {
        grant.waitingForWakeup = true;
        return;
      }
      // Capture the final response from the authorized execution, not from
      // the thread's latest chat message (which may belong to another turn).
      const report = typeof envelope.result === 'string' && envelope.result.trim()
        ? envelope.result : '本次执行已结束，但 Coder 没有留下最终回复。';
      grant.finishing = true;
      // A synchronous throw from the sink must fail the same way as a rejected
      // write, so the sink is always entered as a promise body.
      const write = (async () => registerReport({ runtimeIdentity, jobId: grant.jobId,
        executionId: grant.executionId, outcome: 'completed', report }))();
      finishingWrite = write.catch(() => {});
      try { await write; }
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
    close() {
      closed = true;
      active = null;
      for (const executionId of processes.keys()) stopOwnedProcesses(executionId);
    },
    // Call only after closing the arbiter. A failed or incomplete teardown
    // leaves the host fence in place, independently of snapshot persistence.
    async drainedOnClose() {
      const { threadId: targetThreadId } = agent.getRuntimeInputIdentity();
      const candidates = [...seen];
      if (!tracksProcesses()) return [];
      await waitForOwnedExit(candidates);
      return candidates.filter(canRelease).map(executionId => ({ targetThreadId, runtimeIdentity, executionId }));
    },
  });
}
