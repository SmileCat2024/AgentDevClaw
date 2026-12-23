/**
 * Succession Orchestrator — 一笔接续的单点编排（ADR-0077）
 *
 * 四个接续入口（手动账本、compact_and_resume 同步分支、其 detached 分支、
 * thread-rotation 自动接续）共用本服务，不再各自拼装下列步骤：
 *
 *   1. 立交接挡板（beginSessionSuccession；已由调用方受理时跳过）
 *   2. 停旧 head runtime（stopManagedAgent，停放参数由调用方给出）
 *   3. 生成接续产物并建 successor（compactAndResumeCurrentSession）
 *   4. 提交点（commitSuccession：READY 门 + 身份门 + 原子换头）
 *   5. 收尾（归档原会话）
 *
 * 失败唯一收口：任一步抛错或提交被拒，统一经 failSuccession 落
 * rotation_failed（阶段取错误 code，缺省 compact_or_successor），按调用方声明
 * 退役旧 runtime，再向调用方透传原始错误。调用方只保留各自的传输层：账本的
 * 受理与持久化、同步路由的响应形状与 sessionDelta、detached 任务的日志、
 * rotate 的线程前置校验与投递、resumeRotation 的 head runtime 唤醒。
 */

import { isSuccessionGateFailure } from './thread-integration.js';

function cleanText(value) {
  return String(value || '').trim();
}

export function createSuccessionOrchestrator({
  sessionApi,
  stopManagedAgent,
  threadIntegration,
  threadSuccession = null,
} = {}) {
  if (!sessionApi || typeof stopManagedAgent !== 'function' || !threadIntegration) {
    throw new Error('createSuccessionOrchestrator requires sessionApi, stopManagedAgent and threadIntegration');
  }

  const commitPoint = threadSuccession && typeof threadSuccession.commitSuccession === 'function'
    ? threadSuccession
    : null;
  const failPoint = threadSuccession && typeof threadSuccession.failSuccession === 'function'
    ? threadSuccession
    : null;

  /** 提交点：线上服务有 threadSuccession 时复用其门禁与在办登记注销；旧装配回退 integration。 */
  async function commitSuccession({ agentId, fromSessionId, toSessionId, reason, successorReady, seedContinuation, allowJobResume }) {
    if (commitPoint) {
      return commitPoint.commitSuccession({
        agentId,
        fromSessionId,
        toSessionId,
        reason,
        successorReady,
        seedContinuation,
        allowJobResume,
      });
    }
    return threadIntegration.applySessionSuccession({
      agentId,
      fromSessionId,
      toSessionId,
      reason,
      seedContinuation,
    });
  }

  /** 失败收敛的唯一实现（编排内部与调用方的前置失败兜底共用）。 */
  async function failSuccession({ agentId, fromSessionId, reason = 'compact_failed', stage = 'compact_or_successor', error = null }) {
    if (failPoint) {
      return failPoint.failSuccession({ agentId, fromSessionId, reason, stage, error });
    }
    return threadIntegration.failSessionSuccession({ agentId, sessionId: fromSessionId, reason, stage, error });
  }

  /**
   * 开立交接挡板。挡板写入本身失败直接抛错（code / status 透传给调用方），
   * 其余 applied=false（无线程 / 无效目标）原样返回——它们是合法 no-op。
   */
  async function beginSuccession({ agentId, sessionId, reason, seedContinuation = false, operationId, expectedThreadId }) {
    const begun = await threadIntegration.beginSessionSuccession({
      agentId,
      sessionId,
      reason: cleanText(reason) || 'manual',
      seedContinuation: seedContinuation === true,
      ...(operationId ? { operationId } : {}),
      ...(expectedThreadId ? { expectedThreadId } : {}),
    });
    if (isSuccessionGateFailure(begun)) {
      throw Object.assign(
        new Error(`Thread handoff gate write failed for session=${sessionId}: ${begun.error || 'unknown error'}`),
        { code: begun.code || 'thread_handoff_gate_failed', status: begun.status || 500 },
      );
    }
    return begun;
  }

  /**
   * 执行一笔接续（第 2–5 步）。
   *
   * @returns {Promise<{
   *   begun: object|null,
   *   result: object,
   *   successorSessionId: string,
   *   commit: object,
   *   successorBlocked: boolean,
   *   archive: { requested: boolean, succeeded: boolean|null, error: string|null },
   * }>}
   */
  async function executeSuccession(options = {}) {
    const agentId = cleanText(options.agentId);
    const sessionId = cleanText(options.sessionId);
    const failReason = options.failReason || 'compact_failed';
    const stageFallback = options.failStageFallback || 'compact_or_successor';
    const invalidSuccessorCode = options.invalidSuccessorCode || 'compact_or_successor';
    if (typeof sessionApi.compactAndResumeCurrentSession !== 'function') {
      // 生成入口是必需依赖：缺失时在真正执行前明确失败（构造期不校验，
      // 部分装配只为查询账本 / 终态重放而建编排实例）。
      throw new Error('succession orchestrator requires sessionApi.compactAndResumeCurrentSession');
    }

    let begun = null;
    let admitted = options.admitted;
    if (admitted === null || admitted === undefined) {
      begun = await beginSuccession({
        agentId,
        sessionId,
        reason: options.lineageReason,
        seedContinuation: options.seedContinuation === true,
        operationId: options.operationId,
        expectedThreadId: options.expectedThreadId,
      });
      admitted = begun?.applied === true;
    }
    const shouldStop = options.stopRuntime === null || options.stopRuntime === undefined
      ? admitted === true
      : options.stopRuntime === true;
    const archiveOriginal = options.archiveOriginal === true;
    if (archiveOriginal && typeof options.archiveSession !== 'function') {
      throw new Error('executeSuccession with archiveOriginal requires an archiveSession dependency');
    }

    try {
      if (shouldStop) {
        options.trace?.mark?.('source_runtime_retirement_started');
        await stopManagedAgent(agentId, sessionId, options.stopOptions || {});
        options.trace?.mark?.('source_runtime_retirement_completed');
      }
      // 生成入参沿用既有形状：未涉及的字段不出现（调用方契约与测试逐项对齐
      // policy / appendSummary / includeRecentUserInput / trace / signal）。
      const handoffParams = {
        preferredAgentId: agentId,
        sessionId,
        policy: options.policy || {},
        startRuntime: options.startRuntime !== false,
        appendSummary: options.appendSummary === true,
        ...(options.includeRecentUserInput !== undefined
          ? { includeRecentUserInput: options.includeRecentUserInput === true }
          : {}),
        ...(options.trace ? { trace: options.trace } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      };
      const result = await sessionApi.compactAndResumeCurrentSession(handoffParams);
      const successorSessionId = cleanText(result?.session?.id);
      if (!successorSessionId || successorSessionId === sessionId) {
        throw Object.assign(
          new Error('The transformation did not produce a new Session'),
          { code: invalidSuccessorCode },
        );
      }
      if (typeof options.prepareSuccessor === 'function') {
        options.prepareSuccessor(successorSessionId);
      }
      const commitReason = typeof options.commitReason === 'function'
        ? options.commitReason(result)
        : (options.commitReason || options.lineageReason || 'manual');
      const commit = await commitSuccession({
        agentId,
        fromSessionId: sessionId,
        toSessionId: successorSessionId,
        reason: commitReason,
        successorReady: result?.agent != null,
        seedContinuation: options.seedContinuation === true,
        allowJobResume: options.allowJobResume === true,
      });
      const successorBlocked = commit?.applied === false && commit?.reason === 'handoff_failed';

      let archive = { requested: archiveOriginal, succeeded: archiveOriginal ? false : null, error: null };
      if (archiveOriginal) {
        if (successorBlocked) {
          // 推进失败时线程仍指向原会话，归档会挖掉线程的 head——跳过归档。
          archive.error = 'thread succession failed; archive skipped to keep the thread head';
        } else {
          try {
            await options.archiveSession(agentId, sessionId, true, { includeSessions: false });
            archive.succeeded = true;
          } catch (error) {
            archive.error = error instanceof Error ? error.message : String(error);
          }
        }
      }

      return { begun, result, successorSessionId, commit, successorBlocked, archive };
    } catch (error) {
      // 失败唯一收口：先退役已过阈值 / 半启动的旧 head runtime，再落失败事实与挡板收敛。
      if (options.retireRuntimeOnFailure === true) {
        if (typeof options.retireRuntime === 'function') {
          await options.retireRuntime(agentId, sessionId);
        } else {
          await stopManagedAgent(agentId, sessionId).catch(() => {});
        }
      }
      if (admitted) {
        await failSuccession({
          agentId,
          fromSessionId: sessionId,
          reason: failReason,
          stage: error?.code || stageFallback,
          error: error instanceof Error ? error.message : String(error),
        }).catch((failure) => {
          console.error('[succession-orchestrator] failed to persist succession failure:', failure?.message || failure);
        });
      }
      throw error;
    }
  }

  return { beginSuccession, executeSuccession, failSuccession };
}
