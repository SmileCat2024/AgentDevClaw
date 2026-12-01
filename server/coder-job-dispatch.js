import { appendCommand, createCommandRecord, pruneCommands } from '@agentdevjs/core';

// Trusted host entry point. The caller supplies the identity of the actual
// requesting runtime, not a recipient selected by tool arguments.
const explanations = {
  coder_caller_not_current: '发起会话不是当前运行实例。请在原调度线程的当前会话重试。',
  coder_recipient_thread_required: '当前会话没有可接管结果的线程。请从编程小助手的普通对话派发。',
  coder_job_admission_paused: '已暂停接收新工单；已受理的工单继续执行和交付。不要改走旧派发。',
  coder_job_transport_unavailable: '当前工单只支持本地调度会话与 standard Coder；本次未受理，不会改运行模式或走旧派发。',
  coder_thread_unavailable: '发起或目标线程暂不可用。请先检查线程是否归档、暂停或正在接续。',
  coder_legacy_dispatch_disabled: '该线程不能通过旧派发接口提交指令；请使用原调度会话的 coder_shell。',
  coder_job_not_found: '当前线程没有这张工单；请核对 jobId 并回到原调度线程。',
  request_conflict: '该请求键已用于不同指令、目标或原单。查询原工单，不要换键重发同一份工作。',
  workthread_not_found: '目标线程不存在，本次未受理。请核对线程 ID，不要重试同一目标。',
  invalid_coder_target: '目标不是 Coder 线程，本次未受理。',
  coder_self_dispatch: '不能向当前线程派发工单，本次未受理。',
  coder_target_needs_review: '目标线程上一次执行已中断，不能确认是否完成，本次未接收新指令。请先查看原线程与已有结果，不要直接重发。',
  coder_prior_job_unsettled: '原工单尚未发布终态。请先核对并结清原工单，不要重复施工。',
  unknown_job: '当前线程没有这张工单；请核对 jobId。',
  cancellation_conflict: '已登记不同的取消请求，不会覆盖。请按原 jobId 查看状态。',
};
function refuse(code, status = 409) {
  throw Object.assign(new Error(explanations[code] || `Coder dispatch: ${code}`), { code, status });
}
const sessionOf = runtime => runtime?.selectedSessionId ?? runtime?.sessionId;

export function createCoderJobDispatchIPC({ dispatch, resolveRuntime, resolveExecutor, registerReport, onError = () => {} }) {
  return async (child, { requestId, sessionId, viewerAgentId, operation, input }) => {
    if (typeof requestId !== 'string' || requestId.length > 128 || typeof sessionId !== 'string' || !sessionId) return;
    let reply;
    try {
      const executionReport = operation === 'registerReport';
      const caller = executionReport ? resolveExecutor?.(sessionId) : resolveRuntime(sessionId);
      if (!caller || caller.process !== child || caller.selectedSessionId !== sessionId
          || !viewerAgentId || caller.viewerAgentId !== viewerAgentId) refuse('coder_caller_not_current', 403);
      const handler = { submit: dispatch.submit, watch: dispatch.watch, list: dispatch.list,
        undelivered: dispatch.undelivered, registerReport };
      if (typeof operation !== 'string' || !Object.hasOwn(handler, operation) || !handler[operation]) {
        refuse('unknown_coder_job_operation', 400);
      }
      reply = { ok: true, value: await handler[operation](caller, input) };
    } catch (error) {
      if (!error?.code) onError(error);
      reply = { ok: false, code: error?.code || 'coder_job_dispatch_failed',
        message: explanations[error?.code] || (error?.status ? error.message : '工单请求未确认。若在派发，请用原请求键和原指令重试。') };
    }
    // A failed response does not roll back anything. Only the original request
    // key is used for recovery, never this transport requestId.
    if (child.connected) {
      try { child.send({ type: 'coder-job-dispatch-response', requestId, __targetSessionId: sessionId, ...reply }, () => {}); }
      catch { /* process disconnected */ }
    }
  };
}

export function createCoderJobDispatch({ ledger, core, archive, isCurrentRuntime, supportsTransport, isAccepting = () => true }) {
  function legacyTarget(thread, transport) {
    return !ledger.ownsExecutionTarget(thread.threadId) && (transport === 'container'
      || (transport === true && thread.commands?.some(command => command.source === 'coder_shell')));
  }
  async function recipientOf(caller) {
    if (!caller?.agentId || !sessionOf(caller) || !isCurrentRuntime(caller)) refuse('coder_caller_not_current', 403);
    const thread = await core.findThreadByHeadSession(caller.agentId, sessionOf(caller));
    if (!thread) refuse('coder_recipient_thread_required');
    return thread;
  }

  function withThreads(ids, action, records = new Map()) {
    if (!ids.length) return action(records);
    const [id, ...rest] = ids;
    return core.store.update(id, async thread => {
      records.set(id, thread);
      await withThreads(rest, action, records);
      return thread;
    });
  }

  function assertCaller(thread, caller) {
    if (thread.agentId !== caller.agentId || thread.headSessionId !== sessionOf(caller) || !isCurrentRuntime(caller)) {
      refuse('coder_caller_not_current', 403);
    }
  }

  async function assertAdmissible(thread, { allowQueueDuringSuccession = false } = {}) {
    const open = thread.status === 'open' && !thread.pendingSuccession;
    const rotating = allowQueueDuringSuccession && thread.status === 'rotating' && thread.pendingSuccession;
    if ((!open && !rotating) || thread.hold || thread.deleting || !thread.headSessionId
        || await archive.isArchived(thread.threadId)) refuse('coder_thread_unavailable');
  }

  return Object.freeze({
    async submit(caller, { targetThreadId, requestKey, instruction, priorJobId, dispatchOnly }) {
      if (typeof targetThreadId !== 'string' || !targetThreadId.trim()) refuse('invalid_target_thread_id', 400);
      const { threadId: recipientThreadId } = await recipientOf(caller);
      if (targetThreadId === recipientThreadId) refuse('coder_self_dispatch');
      const input = { recipientThreadId, targetThreadId, requestKey, instruction, priorJobId, dispatchOnly };
      let submitted;
      let legacy = false;
      // Reading an existing receipt does not need the original target to be
      // open or even present. The current sender must still own its thread.
      const recoverReceipt = records => {
        assertCaller(records.get(recipientThreadId), caller);
        submitted = ledger.lookupSubmission(input);
      };
      await withThreads([recipientThreadId], recoverReceipt);
      if (submitted) return submitted;
      // A fixed lock order also allows the delete guard to order any new
      // admission before or after the durable deleting marker on either thread.
      await withThreads([recipientThreadId, targetThreadId].sort(), async records => {
        const source = records.get(recipientThreadId);
        const target = records.get(targetThreadId);
        recoverReceipt(records);
        if (submitted) return;
        if (target.workspaceId !== 'coder') refuse('invalid_coder_target');
        await assertAdmissible(source);
        await assertAdmissible(target, { allowQueueDuringSuccession: true });
        const supported = await supportsTransport(source, target);
        assertCaller(source, caller);
        // The host chooses the lane before accepting anything. Never fall
        // back after a timeout, pause, conflict or uncertain receipt.
        if (legacyTarget(target, supported)) {
          legacy = true;
          return;
        }
        if (supported !== true) refuse('coder_job_transport_unavailable');
        if (!isAccepting()) refuse('coder_job_admission_paused');
        submitted = ledger.submit(input);
      });
      return legacy ? { legacy: true } : submitted;
    },
    async appendLegacy({ threadId, text, idempotencyKey }) {
      if (typeof text !== 'string' || !text.trim() || text.length > 100000) refuse('invalid_instruction', 400);
      let receipt;
      const { record } = await core.store.update(threadId, async thread => {
        await assertAdmissible(thread, { allowQueueDuringSuccession: true });
        if (thread.workspaceId !== 'coder' || !legacyTarget(thread, await supportsTransport(null, thread))) {
          refuse('coder_legacy_dispatch_disabled');
        }
        receipt = appendCommand(thread, createCommandRecord({ threadId, kind: 'user_message', text,
          source: 'coder_shell', idempotencyKey: String(idempotencyKey ?? '').trim() || undefined }));
        pruneCommands(thread);
        return thread;
      });
      return { ...receipt, threadRevision: record.revision };
    },
    async watch(caller, { targetThreadId, commandId }) {
      const { threadId } = await recipientOf(caller);
      let job;
      await withThreads([threadId], records => {
        assertCaller(records.get(threadId), caller);
        job = ledger.observeDispatch({ recipientThreadId: threadId, targetThreadId, commandId });
      });
      return job ? { commandId: job.jobId, state: job.state, report: job.result?.report }
        : { legacy: !ledger.ownsExecutionTarget(targetThreadId) };
    },
    async cancel(caller, { jobId, reason }) {
      const { threadId } = await recipientOf(caller);
      let job;
      await withThreads([threadId], records => {
        assertCaller(records.get(threadId), caller);
        job = ledger.requestCancellation({ jobId, recipientThreadId: threadId, reason });
      });
      return job;
    },
    async list(caller) {
      const { threadId } = await recipientOf(caller);
      let jobs;
      await withThreads([threadId], records => {
        assertCaller(records.get(threadId), caller);
        jobs = ledger.listForPanel(threadId).filter(job => job.observed);
      });
      return jobs;
    },
    // Pending-work 判定入口（ADR-0019）。与 list 同源同锁，但口径由账本
    // 定义：结果未落地、或已落地但唤醒尚未投递，才算这条会话没做完。
    async undelivered(caller) {
      const { threadId } = await recipientOf(caller);
      let jobs;
      await withThreads([threadId], records => {
        assertCaller(records.get(threadId), caller);
        jobs = ledger.listUndelivered(threadId);
      });
      return jobs;
    },
    async result(caller, jobId) {
      const { threadId } = await recipientOf(caller);
      let job;
      await withThreads([threadId], records => {
        assertCaller(records.get(threadId), caller);
        const found = ledger.get(jobId);
        if (found?.recipientThreadId !== threadId) refuse('coder_job_not_found', 404);
        job = found;
      });
      return job;
    },
  });
}
