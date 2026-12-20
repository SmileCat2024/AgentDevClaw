/**
 * Thread Lifecycle — 线程用户生命周期编排。
 *
 * WorkThread 保存连续性锚点，Board 保存执行观测；本模块负责把用户的
 * archive / unarchive 意图串成跨层事务。Session 数据不删除，归档只关闭
 * 关联 runtime 并停止后续执行。
 *
 * T004 归档 = 取消性生命周期操作（ADR-001 §6 / work-thread-design §2.2）：
 *   archive requested
 *     → 写归档标记（routes / input-gateway 拒绝新 send）
 *     → 宿主输入账本封存并取消尚未确认消费的线程指令
 *     → seal 线程记录（投影账本结果；未入账的旧 pending 同时取消）：
 *         hold 置位（阻塞 deliver / 自动补投）
 *         已确认消费的指令和没有消费证据的旧 delivered 不做取消
 *         收敛 pendingSuccession 挡板（与 compact/rotation 并发的冲突
 *         响应：归档后 relay 不得继续提交消费旧 Inbox，提交点的
 *         thread_archived 预检是第二道门）
 *     → 停止成员 session runtime（graceful：remove-session / SIGTERM →
 *       agent dispose 收敛，不 SIGKILL；由框架 quiesce 中断并等待当前调用收敛）
 *     → 收尾 Board
 *     → 写 cleanup 结果（complete / partial 如实区分）
 *
 * 恢复（unarchive）只恢复 Thread 与当前 head 的可调度资格（清归档标记
 * + 解除 hold + 重开看板）：不复活已取消的 command，不创建 successor，
 * 不启动 runtime。
 */

import { randomUUID } from 'node:crypto';
import { publishThreadEvent as publishThreadEventDefault } from '../routes/sse-events.js';
import { withSessionOperations } from '../shared/session-operation.js';

const LIFECYCLE_EVENT_CAP = 200;

function cleanId(value) {
  return String(value || '').trim();
}

function lifecycleError(message, code, status = 409) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

function pushLifecycleEvent(record, event) {
  record.lifecycleEvents = Array.isArray(record.lifecycleEvents) ? record.lifecycleEvents : [];
  record.lifecycleEvents.push(event);
  if (record.lifecycleEvents.length > LIFECYCLE_EVENT_CAP) {
    record.lifecycleEvents.splice(0, record.lifecycleEvents.length - LIFECYCLE_EVENT_CAP);
  }
  record.lastLifecycleEvent = event;
}

export function createThreadLifecycleService({
  control,
  stopSession = null,
  onArchive = null,
  publishThreadEvent = publishThreadEventDefault,
} = {}) {
  const { core, board, archive, commandJournal } = control || {};
  const transitions = new Map();
  if (!core || !board || !archive) {
    throw new Error('createThreadLifecycleService requires thread control');
  }

  async function findThreadBySession(agentId, sessionId) {
    // T001：成员归属事实统一取自框架 WorkThread.findThreadBySession
    // （sessionChain 链记录），与 integration / input-gateway 同源。
    const normalizedAgentId = cleanId(agentId);
    const normalizedSessionId = cleanId(sessionId);
    if (!normalizedAgentId || !normalizedSessionId) return null;
    return core.findThreadBySession(normalizedAgentId, normalizedSessionId);
  }

  // A second lifecycle operation must not remove the mark or reopen the
  // mailbox while archive is still retiring runtimes and writing cleanup.
  async function transition(threadId, run) {
    const id = cleanId(threadId);
    const next = (transitions.get(id) || Promise.resolve()).catch(() => {}).then(() => run(id));
    transitions.set(id, next);
    try { return await next; }
    finally { if (transitions.get(id) === next) transitions.delete(id); }
  }

  // 框架与账本各记一本账：框架的 reconcileCommandJournal 只做「账本 → 线程
  // 记录」，反方向（记录裁决 → 账本）只有这里。终态含取消与作废（failed，
  // 如接续失败后前提不成立的恢复指令）：账本按入箱顺序放行领取，一条记录
  // 已终态、账本仍 pending 且从未提供的指令会永久占住队头。已确认消费的
  // 取消项以消费证据为准回写 delivered。
  function isSettled(command) {
    return command.status === 'cancelled' || command.status === 'failed';
  }

  function reconcileSettled(draft) {
    if (!commandJournal) return;
    const settled = (draft.commands || []).filter(isSettled);
    const consumed = new Set(commandJournal.reconcileSettled(draft.threadId, settled));
    for (const command of settled) {
      if (command.status !== 'cancelled' || !consumed.has(command.commandId)) continue;
      command.status = 'delivered';
      command.lastReason = null;
    }
  }

  // 投递后对账入口：框架在投递循环里作废指令后，把终态落到账本。多数调用
  // 账本行早已是终态，只有需要回写记录（消费证据）时才写线程记录。
  async function reconcileSettledCommands(threadId) {
    if (!commandJournal) return false;
    const id = cleanId(threadId);
    if (!id) return false;
    const thread = await core.getThread(id);
    const settled = (thread?.commands || []).filter(isSettled);
    if (settled.length === 0) return false;
    const consumed = new Set(commandJournal.reconcileSettled(id, settled));
    if (!settled.some(command => command.status === 'cancelled' && consumed.has(command.commandId))) return true;
    await core.store.update(id, draft => { reconcileSettled(draft); return draft; });
    return true;
  }

  function archiveThread(threadId, { reason = 'user_archive' } = {}) {
    return transition(threadId, id => runArchive(id, reason));
  }

  async function runArchive(normalizedThreadId, reason) {
    // Mark the archive intent under the same lock as Inbox and Coder job
    // admission. A crash after the mark is recovered using the same decision.
    // SQLite orders the cut against in-flight receipt confirmation; the
    // WorkThread write only projects that ruling and handles legacy rows.
    let commandsCancelled = 0;
    let handoffConverged = false;
    const inflightCommandIds = [];
    let archiveEntry;
    const thread = await core.getThread(normalizedThreadId);
    if (!thread) throw lifecycleError('Thread not found', 'thread_not_found', 404);
    const { record: sealed } = await core.store.update(normalizedThreadId, async (draft) => {
      // Keep the mark-before-hold crash semantics, but order both against
      // Coder job admission, which checks eligibility under this same lock.
      if (draft.status === 'closed') throw lifecycleError('Thread is closed', 'thread_closed');
      if (draft.deleting) throw lifecycleError('Thread is being deleted', 'thread_deleting');
      const prior = (await archive.list())[normalizedThreadId];
      const decision = prior?.decision ?? { id: randomUUID(), reason, at: Date.now() };
      const { at: now } = decision;
      reason = decision.reason;
      archiveEntry = await archive.archive(normalizedThreadId, {
        decision, cleanup: { status: 'running', startedAt: now, reason, failures: [] },
      });
      const cancellations = new Map(commandJournal?.sealArchive(normalizedThreadId, decision)
        .map(command => [command.commandId, command]));
      onArchive?.(draft);
      const previousSeal = draft.lifecycleEvents?.findLast(event => event.archiveId === decision.id);
      draft.hold = true;
      if (draft.pendingSuccession) {
        draft.pendingSuccession = null;
        if (draft.status === 'rotating') draft.status = 'open';
        handoffConverged = true;
        pushLifecycleEvent(draft, {
          type: 'handoff_aborted',
          status: draft.status,
          at: now,
          stage: 'archived',
          reason: 'archived',
        });
      }
      commandsCancelled = cancellations.size;
      for (const command of draft.commands || []) {
        const id = command.commandId;
        const cancellation = cancellations.get(id);
        cancellations.delete(id);
        const state = cancellation ? 'cancelled' : commandJournal?.state(normalizedThreadId, id);
        if (state === 'consumed') {
          // Delivery writeback can lag behind a committed consumption receipt.
          command.status = 'delivered';
          inflightCommandIds.push(id);
        } else if (cancellation) {
          command.status = 'cancelled';
          command.lastReason = cancellation.lastReason;
          command.updatedAt = cancellation.updatedAt;
        } else if (state === 'cancelled') {
          if (command.status !== 'cancelled') {
            command.status = 'cancelled';
            command.lastReason = 'cancelled_by_interrupt';
            command.updatedAt = now;
          }
        } else if (!state && command.status === 'pending') {
          command.status = 'cancelled';
          command.lastReason = reason;
          command.updatedAt = now;
          commandsCancelled += 1;
        } else if (command.status === 'in_flight' || command.status === 'delivered') {
          // A legacy delivery without a journal receipt is not evidence of
          // non-consumption. Preserve it (and any unresolved record).
          inflightCommandIds.push(id);
        }
      }
      // The ledger can have admitted a command just before a WorkThread write
      // was lost. Include that cancellation even if there was no projection.
      draft.commands.push(...cancellations.values());
      if (previousSeal) {
        commandsCancelled = previousSeal.commandsCancelled;
        handoffConverged ||= previousSeal.handoffConverged === true;
      } else {
        pushLifecycleEvent(draft, {
          type: 'archived', archiveId: decision.id, status: draft.status, at: now, reason, commandsCancelled, handoffConverged,
        });
      }
      return draft;
    });

    // 成员集合取 seal 后的最新记录（而非入口处的快照）：归档期间
    // 并发的 head 推进/成员变化同样纳入 runtime 停止范围。
    const sessionIds = Array.from(new Set([
      ...(Array.isArray(sealed.sessionChain) ? sealed.sessionChain.map((entry) => entry?.sessionId) : []),
      sealed.rootSessionId,
      sealed.headSessionId,
    ].map(cleanId).filter(Boolean)));
    const cleanup = {
      status: 'complete',
      startedAt: archiveEntry.cleanup?.startedAt || Date.now(),
      completedAt: null,
      reason,
      headSessionId: sealed.headSessionId || null,
      commandsCancelled,
      // 已开始的调用由宿主 quiesce 收敛，保留实际中断/结束事件；
      // 不把已经投递的 command 伪装成尚未开始的取消项。
      inflightDrain: { count: inflightCommandIds.length, commandIds: inflightCommandIds },
      handoffConverged,
      sessions: [],
      failures: [],
    };

    return withSessionOperations(thread.agentId, sessionIds, 'thread-archive', async () => {
    for (const sessionId of sessionIds) {
      try {
        if (typeof stopSession !== 'function') {
          cleanup.sessions.push({ sessionId, status: 'not_requested' });
          continue;
        }
        const result = await stopSession(thread.agentId, sessionId);
        const status = result?.status === 'running' ? 'requested' : (result?.status || 'stopped');
        cleanup.sessions.push({ sessionId, status });
      } catch (error) {
        const message = String(error?.message || error);
        cleanup.sessions.push({ sessionId, status: 'failed', error: message });
        cleanup.failures.push({ stage: 'stop_runtime', sessionId, error: message });
      }
    }

    if (typeof board.closeBoard === 'function') {
      try {
        await board.closeBoard(normalizedThreadId, { reason });
      } catch (error) {
        cleanup.failures.push({ stage: 'close_board', error: String(error?.message || error) });
      }
    }

    cleanup.completedAt = Date.now();
    cleanup.status = cleanup.failures.length > 0 ? 'partial' : 'complete';
    await archive.archive(normalizedThreadId, { cleanup });
    // 归档事务落定（标记 + seal + 清理结果均已落盘）后发布事实事件：
    // complete / partial 都是权威落定状态，如实携带；无订阅者时 no-op。
    publishThreadEvent(normalizedThreadId, {
      kind: 'thread.archived',
      agentId: thread.agentId,
      headSessionId: sealed.headSessionId || null,
      archivedAt: archiveEntry.archivedAt,
      cleanupStatus: cleanup.status,
    });
    return { threadId: normalizedThreadId, archivedAt: archiveEntry.archivedAt, cleanup };
    });
  }

  function unarchiveThread(threadId) {
    return transition(threadId, runUnarchive);
  }

  async function runUnarchive(normalizedThreadId) {
    const thread = await core.getThread(normalizedThreadId);
    if (!thread) throw lifecycleError('Thread not found', 'thread_not_found', 404);
    const entry = (await archive.list())[normalizedThreadId];
    if (thread.status !== 'closed' && entry?.cleanup?.status === 'running') {
      await runArchive(normalizedThreadId, entry.cleanup.reason);
    }
    await core.store.update(normalizedThreadId, draft => {
      if (draft.status !== 'closed') {
        reconcileSettled(draft);
        draft.hold = false;
      }
      return draft;
    });
    // 重开看板：closeBoard 把看板置为 closed 终态，框架 board 没有
    // reopen 转换（closed 无出边）；恢复可调度资格需要看板回到 idle，
    // 经 setStatus 显式播种（仅改看板域，不反写锚点状态）。看板不存在
    // 时不创建（避免副作用）。取消归档不启动 runtime；对账也不重新排入旧指令。
    const boardState = await board.getState(normalizedThreadId).catch(() => null);
    if (boardState?.status === 'closed' && typeof board.setStatus === 'function') {
      await board.setStatus(normalizedThreadId, 'idle').catch(() => {});
    }
    // If interrupted after removing the mark, startup releases the orphan
    // fence. Until then no new input can enter the archived mailbox.
    await archive.unarchive(normalizedThreadId);
    commandJournal?.releaseArchive(normalizedThreadId);
    return { threadId: normalizedThreadId, archivedAt: null, runtimeStarted: false };
  }

  async function reconcileArchivesOnStartup() {
    if (!commandJournal) return;
    const entries = await archive.list();
    const pending = new Set(commandJournal.threadsWithPendingCommands());
    for (const threadId of commandJournal.archivedThreads()) {
      if (!entries[threadId]) commandJournal.releaseArchive(threadId);
    }
    for (const [threadId, entry] of Object.entries(entries)) {
      if (entry.cleanup?.status !== 'running' && (entry.decision || !pending.has(threadId))) continue;
      const thread = await core.getThread(threadId);
      if (thread && thread.status !== 'closed' && !thread.deleting) {
        await archiveThread(threadId, { reason: entry.cleanup?.reason });
      }
    }
    // 记录已裁决终态、账本仍 pending 的指令会占住按序领取的队头（旧版本
    // 只同步 cancelled，漏了作废的 failed；记录落盘与账本写入之间崩溃也会
    // 留下这种分裂）。按指令 ID 精确对账，不动队里其余输入。
    for (const threadId of pending) {
      if (entries[threadId]) continue;
      await reconcileSettledCommands(threadId);
    }
  }

  /**
   * 手动停止已在线程账本取消指令后，把 WorkThread 记录的 pending/delivered
   * 镜像立即收口为 cancelled（停止路由在返回回执前调用）。framework 的
   * reconcileCommandJournal 只会在下一次线程写操作时惰性对账，前端气泡
   * 等不了那一次写。非 thread: scope 与空列表直接 no-op。
   */
  async function cancelCommandsForStop(scope, commandIds) {
    if (typeof scope !== 'string' || !scope.startsWith('thread:')) return 0;
    const threadId = cleanId(scope.slice('thread:'.length));
    if (!threadId || !Array.isArray(commandIds)) return 0;
    let cancelled = 0;
    for (const commandId of new Set(commandIds.map(cleanId).filter(Boolean))) {
      try {
        const command = await core.cancelCommand(threadId, commandId);
        if (command?.status === 'cancelled') cancelled += 1;
      } catch (error) {
        console.warn(`[thread-lifecycle] failed to cancel stopped command ${commandId} on ${threadId}:`, error?.message || error);
      }
    }
    return cancelled;
  }

  return { findThreadBySession, archiveThread, unarchiveThread, reconcileSettledCommands, reconcileArchivesOnStartup, cancelCommandsForStop };
}
