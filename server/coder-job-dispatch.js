import { appendCommand, createCommandRecord, pruneCommands } from '@agentdevjs/core';
import { ThreadNotFoundError } from './thread-control/thread-store.js';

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
  coder_prior_job_unsettled: '原工单尚未发布结果，暂不能关联它提交重做。',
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

// ADR-0063 2026-12-05 第二批 §1「追加指令」：让 Coder 知道这条输入是对当前
// 工单的补充，而不是一条新的待办。工单尚未开始时由 runtime 另外拼装抬头。
const supplementHeader = jobId => `【追加指令｜工单 ${jobId}】来自派发方的补充要求，与你正在执行的工单属于同一件事，一并完成，不需要单独回复确认。
`;

// 执行中追加指令的线程指令幂等键：由追加指令编号派生。不用请求键——框架给
// 线程指令保留 `reissue-` 前缀（appendCommand 对未豁免的保留前缀抛
// invalid_request），请求键可能正好落在其中；派生键也不会撞上线程上其他指令
// 的键，重试时稳定。
const supplementCommandKey = supplementId => `coder-supplement:${supplementId}`;

// 追加指令入箱后的投递触发由宿主注入：线程指令路由（appendLegacy 的调用点）
// 入箱后走同一个投递消费面（含失败退避与滞留水位告警），本处不另开旁路。
// head runtime 不在时指令保持 pending 等下一个触发点；投递结果不改受理事实。
export function createCoderJobDispatch({ ledger, core, archive, isCurrentRuntime, supportsTransport, deliver,
  isAccepting = () => true }) {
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
      let deliverTarget = null;
      // Reading an existing receipt does not need the original target to be
      // open or even present. The current sender must still own its thread.
      const recoverReceipt = records => {
        assertCaller(records.get(recipientThreadId), caller);
        submitted = ledger.lookupSubmission(input);
      };
      // 执行中追加指令的受理分两步落盘：账本事务先提交，线程指令随后写入。
      // 两步之间中断（或线程写入本身失败）会留下「账本有记录、线程没指令」
      // 的状态，而同键重试本来只返回原回执——这条指令就再也进不了会话。
      // 已有回执时补写一次，正文与来源与首次受理相同，键由追加指令编号派生。
      const backfillSupplement = target => {
        const { supplementId, jobId } = submitted.appended;
        // A receipt retry must not inject a missing supplement into a later job.
        if (ledger.get(jobId)?.state !== 'running') return;
        const key = supplementCommandKey(supplementId);
        const commands = Array.isArray(target.commands) ? target.commands : [];
        // appendCommand 只对 pending / delivered 判重，同键指令已到终态时会
        // 再追加一条；这里按派生键查任意状态，存在即视为无需补写。
        if (commands.some(command => command.idempotencyKey === key)) return;
        // 目标线程已 closed 或处于 deleting 窗口时不可再写入，受理事实保持原样。
        if (target.status === 'closed' || target.deleting) return;
        appendCommand(target, createCommandRecord({ threadId: targetThreadId, kind: 'user_message',
          text: `${supplementHeader(jobId)}${instruction}`, source: 'coder_shell', idempotencyKey: key }));
        pruneCommands(target);
        deliverTarget = targetThreadId;
      };
      await withThreads([recipientThreadId], recoverReceipt);
      // 工单与批次追加的回执不需要碰目标线程，照旧立即返回。
      if (submitted && submitted.appended?.mode !== 'input') return submitted;
      // A fixed lock order also allows the delete guard to order any new
      // admission before or after the durable deleting marker on either thread.
      try {
        await withThreads([recipientThreadId, targetThreadId].sort(), async held => {
          const source = held.get(recipientThreadId);
          const target = held.get(targetThreadId);
          recoverReceipt(held);
          // 回执即受理事实：进入受理校验之前补写可能缺失的线程指令。
          if (submitted) {
            // 工单回执不碰目标线程（此时目标已不可用也照常返回）。
            if (submitted.appended?.mode === 'input') backfillSupplement(target);
            return;
          }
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
          // 追加判定只在「不是显式重新施工」时进行：priorJobId 表示新建工单
          // 并关联原单，永远按新工单受理（ADR-0063 §1「追加指令」）。
          const appended = priorJobId === undefined || priorJobId === null
            ? ledger.appendSupplement(input) : null;
          if (appended) {
            // 执行中的追加指令走线程既有的指令通道：写线程记录，由投递链路
            // 送进会话输入队列。批次追加随工单下发，不写线程指令。
            submitted = appended;
            if (appended.appended.mode === 'input') {
              appendCommand(target, createCommandRecord({
                threadId: targetThreadId, kind: 'user_message',
                text: `${supplementHeader(appended.appended.jobId)}${instruction}`,
                source: 'coder_shell',
                idempotencyKey: supplementCommandKey(appended.appended.supplementId),
              }));
              pruneCommands(target);
              deliverTarget = targetThreadId;
            }
            return;
          }
          submitted = ledger.submit(input);
        });
      } catch (error) {
        // 读取既有回执不要求目标线程仍然可用：目标已不存在时返回原回执。
        // 收件线程消失是另一回事（调用方已不属于任何线程），其余错误也照常
        // 抛出。加锁顺序按 id 排序，故用收件线程是否仍在区分两种情况。
        if (submitted?.appended?.mode !== 'input' || !(error instanceof ThreadNotFoundError)) throw error;
        if (!(await core.getThread(recipientThreadId))) throw error;
      }
      // 投递入口由宿主注入（与 appendLegacy 的调用方同一条消费面）：入箱后
      // 尝试一次投递，head runtime 不在时指令保持 pending 等下一个触发点。
      // 投递结果不改受理事实——指令已持久化。
      if (deliverTarget) await deliver(deliverTarget);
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
