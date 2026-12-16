import path from 'path';
import { promises as fs } from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

import { USER_DATA_ROOT } from '../shared/constants.js';
import {
  sanitizeSessionFragment, cleanSessionText, normalizeClientAgentId,
} from '../shared/string-helpers.js';
import {
  getPrebuiltSessionFilePath,
  updateSessionIndex,
} from '../shared/session-access.js';
import {
  readHandoffPackage,
  exportHistoryOnlyHandoffPackage,
  resolveTrimToolBatchPolicy,
  writeTrimWithSummaryHandoffPackage,
} from '../context-continuity/handoff-package.js';
import {
  exportSummarizedHandoffPackage,
  writeSummarizedHandoffPackage,
} from '../context-continuity/summarized-handoff.js';
import { runTrimTranscriptWithSummary } from '../context-continuity/trim-appended-summary.js';
import { runAdaptiveRotationHandoff } from '../context-continuity/adaptive-rotation.js';
import { applyContinuityToolPolicy } from '../context-continuity/feature-continuity.js';
import { buildChildRuntimeAgent, sessionRecordToWorkspaceMeta } from './session-helpers-pure.js';

export function createSessionHandoffHelpers(deps) {
  const {
    startManagedAgent,
    waitForManagedRuntimeReady,
    resolvePrebuiltSessionOwner,
    requirePrebuiltSessionRecord,
    requirePrebuiltAgentForRuntime,
    createPrebuiltSession,
    readSessionSnapshotForContinuity,
    setSessionHasSummary,
  } = deps;

  async function exportContextHandoffForSession(sessionId, preferredAgentId = '', policy = {}, options = {}) {
    const ownerAgentId = await resolvePrebuiltSessionOwner(sessionId, preferredAgentId);
    if (!ownerAgentId) {
      const error = new Error(`Unknown prebuilt session: ${sessionId}`);
      error.statusCode = 404;
      throw error;
    }

    const record = await requirePrebuiltSessionRecord(ownerAgentId, sessionId);
    // 存在性检查走 stat：只判文件在不在，不把会话快照读入并 JSON.parse
    // （MB 级文件，真实数据下每秒级成本）。
    const sessionPath = getPrebuiltSessionFilePath(ownerAgentId, sessionId);
    try {
      await fs.stat(sessionPath);
    } catch {
      const error = new Error(`Session snapshot not found for handoff export: ${sessionId}`);
      error.statusCode = 409;
      throw error;
    }
    const normalizedStrategy = typeof policy?.strategy === 'string' ? policy.strategy.trim() : '';
    const appendSummary = !!options.appendSummary;
    if (normalizedStrategy === 'summarized-nine-section') {
      const agent = await requirePrebuiltAgentForRuntime(ownerAgentId);
      const sourceSessionSnapshot = await readSessionSnapshotForContinuity(ownerAgentId, sessionId);
      const result = await exportSummarizedHandoffPackage({
        userDataRoot: USER_DATA_ROOT,
        agentId: ownerAgentId,
        sessionId,
        sourceRecord: record,
        policy,
        agentRelativeDir: agent.relativeDir,
        projectRoot: PROJECT_ROOT,
        sourceSessionSnapshot,
        signal: options.signal || null,
        timeoutMs: options.timeoutMs,
        // 纯摘要档可选增强：用户最近输入以 appendix 提醒块随包下发（runtime 侧
        // 经 HandoffSeedFeature 的 appendix 通道注入，不改 seed 骨架）。
        includeRecentUserInput: options.includeRecentUserInput === true,
      });
      await setSessionHasSummary(ownerAgentId, sessionId, true);
      return result;
    }
    // 自适应接续（coder 三选一策略之一，设计定案 2026-10-18）：试探 trim 定档
    // 后复用下方既有产物路径，编排与口径见 adaptive-rotation.js。
    if (normalizedStrategy === 'adaptive') {
      const agent = await requirePrebuiltAgentForRuntime(ownerAgentId);
      const sessionSnapshot = await readSessionSnapshotForContinuity(ownerAgentId, sessionId);
      const result = await runAdaptiveRotationHandoff({
        userDataRoot: USER_DATA_ROOT,
        agentId: ownerAgentId,
        sessionId,
        sessionPath,
        sourceRecord: record,
        sessionSnapshot,
        agentRelativeDir: agent.relativeDir,
        projectRoot: PROJECT_ROOT,
        policy,
        signal: options.signal || null,
        timeoutMs: options.timeoutMs,
      });
      await setSessionHasSummary(ownerAgentId, sessionId, true);
      return result;
    }
    // Trim + appended summary: 组合语义（裁剪 + 摘要追加到 seed 尾部）的
    // 权威实现是框架 TrimTranscriptWithSummaryTransformation；Claw 只做
    // 装配（快照、模型预设、continuity 装饰）与 handoff JSON v1 落盘。
    if (appendSummary) {
      const agent = await requirePrebuiltAgentForRuntime(ownerAgentId);
      const sessionSnapshot = await readSessionSnapshotForContinuity(ownerAgentId, sessionId);
      const seed = await runTrimTranscriptWithSummary({
        agentRelativeDir: agent.relativeDir,
        agentId: ownerAgentId,
        sessionId,
        projectRoot: PROJECT_ROOT,
        sourceSessionSnapshot: sessionSnapshot,
        // 批次数在这里就换算成框架的调用数预算：组合变换只认
        // keepRecentToolCalls，不认识 Claw 侧的 keepRecentToolBatches。
        policy: applyContinuityToolPolicy(resolveTrimToolBatchPolicy(
          policy,
          sessionSnapshot?.runtime?.context?.messages ?? [],
        )),
        signal: options.signal || null,
        timeoutMs: options.timeoutMs,
      });
      const result = await writeTrimWithSummaryHandoffPackage({
        userDataRoot: USER_DATA_ROOT,
        agentId: ownerAgentId,
        sessionId,
        sessionPath,
        sourceRecord: record,
        sessionSnapshot,
        seed,
      });
      const summaryChars = seed?.content?.sourceSummary?.length ?? 0;
      console.log(`[trim_with_summary] combined handoff written (${summaryChars} chars summary) for session=${sessionId}`);
      await setSessionHasSummary(ownerAgentId, sessionId, true);
      return result;
    }

    const result = await exportHistoryOnlyHandoffPackage({
      userDataRoot: USER_DATA_ROOT,
      agentId: ownerAgentId,
      sessionId,
      sessionPath,
      sourceRecord: record,
      policy,
    });

    await setSessionHasSummary(ownerAgentId, sessionId, true);
    return result;
  }

  async function createCompactedResumeFromHandoff({
    preferredAgentId = '',
    handoffId = '',
    handoffPath = '',
    goal = '',
    startRuntime = true,
    trace = null,
    adaptiveTier = null,
  }) {
    const normalizedAgentId = normalizeClientAgentId(preferredAgentId);
    if (!handoffPath && (!normalizedAgentId || !handoffId)) {
      const error = new Error('agentId is required when resuming from handoffId');
      error.statusCode = 400;
      throw error;
    }
    const { handoff, handoffPath: resolvedHandoffPath } = await readHandoffPackage({
      userDataRoot: USER_DATA_ROOT,
      agentId: normalizedAgentId || cleanSessionText(preferredAgentId),
      handoffId,
      handoffPath,
    });
    trace?.mark('handoff_loaded');
    const bookkeeping = handoff?.bookkeeping && typeof handoff.bookkeeping === 'object' ? handoff.bookkeeping : {};
    const sourceRecord = bookkeeping.sourceRecord && typeof bookkeeping.sourceRecord === 'object'
      ? bookkeeping.sourceRecord
      : {};
    const sourceAgentId = cleanSessionText(bookkeeping.sourceAgentId);
    const sourceSessionId = cleanSessionText(handoff?.identity?.sourceSessionId);

    if (!sourceAgentId || !sourceSessionId) {
      const error = new Error('Invalid handoff package: sourceAgentId/sourceSessionId is required');
      error.statusCode = 400;
      // T002：接力材料校验失败的稳定错误 code（与 readHandoffPackage 同源）
      error.code = 'handoff_invalid';
      throw error;
    }

    if (normalizedAgentId && normalizedAgentId !== sanitizeSessionFragment(sourceAgentId)) {
      const error = new Error('Phase-1 compacted resume only supports resuming within the source agent');
      error.statusCode = 400;
      throw error;
    }

    const agent = await requirePrebuiltAgentForRuntime(sourceAgentId);
    if (!bookkeeping.stats?.synthetic) {
      await requirePrebuiltSessionRecord(agent.id, sourceSessionId);
    }

    // 接续创建的新 Session 继承来源标题，不附加任何前缀（ADR-0041 决策 4）：
    // 接续只是更换承载内容的 Session，不代表用户换了正在处理的事项，对话名称
    // 不应因此改变。标题来源状态由 createPrebuiltSession 按来源继承。
    const sourceTitle = cleanSessionText(sourceRecord?.title);

    const session = await createPrebuiltSession(agent.id, {
      sourceSessionId,
      // 新 handoff 自带身份；createPrebuiltSession 仍会从 sourceSessionId
      // 回读旧 handoff 对应的 Session，兼容没有该字段的历史 handoff。
      sessionType: cleanSessionText(sourceRecord?.sessionType) || undefined,
      goal: goal || undefined,
      title: sourceTitle || undefined,
      metadata: {
        resumeMode: 'compacted',
        sourceAgentId,
        sourceSessionId,
        handoffId: cleanSessionText(handoff?.identity?.packageId) || cleanSessionText(handoffId),
        handoffPath: resolvedHandoffPath,
        handoffCreatedAt: cleanSessionText(bookkeeping.createdAt),
        handoffMode: cleanSessionText(handoff?.identity?.mode),
        handoffSummaryKind: cleanSessionText(bookkeeping.summaryShape),
      },
    });
    trace?.mark('target_session_created', { targetSessionId: session.id });

    let status = null;
    let connected = null;
    if (startRuntime) {
      trace?.mark('target_runtime_start_requested', { targetSessionId: session.id });
      status = await startManagedAgent(agent, session.id, {
        extraEnv: {
          PROTOCLAW_HANDOFF_PATH: resolvedHandoffPath,
        },
      });
      trace?.mark('target_runtime_started', { targetSessionId: session.id });
      connected = await waitForManagedRuntimeReady(agent.id, 10000, session.id);
      trace?.mark(connected ? 'target_runtime_ready' : 'target_runtime_timeout', {
        targetSessionId: session.id,
        readiness: connected ? 'ready' : 'starting',
      });
    }

    return {
      handoff,
      handoffPath: resolvedHandoffPath,
      session,
      status,
      // viewer 原始条目必须经 child 投影下发（前端乐观 upsert 依赖
      // source / parent_id / runtime_session_id 等身份字段，裸条目会被
      // 侧栏判为孤儿渲染成"外部代理"幽灵），见 buildChildRuntimeAgent。
      agent: connected
        ? buildChildRuntimeAgent(connected, {
          agentId: agent.id,
          sessionId: session.id,
          sessionType: session.sessionType,
          sessionMeta: sessionRecordToWorkspaceMeta(session),
        })
        : null,
      // adaptive 档的试探定档结果（{ tier, ratio }）；其他档为 null。
      // endKind 要记实际档位，故由产物入口一路透传给接力编排。
      ...(adaptiveTier ? { adaptive: adaptiveTier } : {}),
    };
  }

  async function compactAndResumeCurrentSession({
    preferredAgentId = '',
    sessionId = '',
    policy = {},
    startRuntime = true,
    appendSummary = false,
    includeRecentUserInput = false,
    trace = null,
    signal = null,
  }) {
    trace?.mark('handoff_export_started');
    const exportResult = await exportContextHandoffForSession(sessionId, preferredAgentId, policy, {
      appendSummary,
      includeRecentUserInput,
      signal,
    });
    trace?.mark('handoff_exported');
    const handoffPath = cleanSessionText(exportResult?.handoffPath);
    const handoffId = cleanSessionText(exportResult?.handoff?.identity?.packageId);
    // adaptive 档的试探定档结果（tier / ratio）随产物带给接力编排：sessionChain
    // 的 endKind 要记实际档位，审计才能区分 adaptive 究竟走了哪条路径
    // （trim-summary / summary），见 createCompactedResumeFromHandoff 的
    // adaptiveTier 参数。
    return createCompactedResumeFromHandoff({
      preferredAgentId,
      handoffId,
      handoffPath,
      startRuntime,
      trace,
      adaptiveTier: exportResult?.adaptive || null,
    });
  }

  async function compactAndResumeFromProvidedSummary({
    preferredAgentId = '',
    sessionId = '',
    summaryText = '',
    rawResponse = '',
    importantFiles = [],
    importantSkills = [],
    sessionTitle = '',
    fileRanges = {},
    policy = {},
    startRuntime = true,
  }) {
    const ownerAgentId = await resolvePrebuiltSessionOwner(sessionId, preferredAgentId);
    if (!ownerAgentId) {
      const error = new Error(`Unknown prebuilt session: ${sessionId}`);
      error.statusCode = 404;
      throw error;
    }

    const record = await requirePrebuiltSessionRecord(ownerAgentId, sessionId);
    const sourceSessionSnapshot = await readSessionSnapshotForContinuity(ownerAgentId, sessionId);
    const handoffResult = await writeSummarizedHandoffPackage({
      userDataRoot: USER_DATA_ROOT,
      agentId: ownerAgentId,
      sessionId,
      sourceRecord: record,
      policy,
      summaryText,
      rawResponse,
      importantFiles,
      importantSkills,
      sessionTitle,
      fileRanges,
      sourceSessionSnapshot,
    });
    await setSessionHasSummary(ownerAgentId, sessionId, true);

    return createCompactedResumeFromHandoff({
      preferredAgentId: ownerAgentId,
      handoffId: cleanSessionText(handoffResult?.handoff?.identity?.packageId),
      handoffPath: cleanSessionText(handoffResult?.handoffPath),
      startRuntime,
    });
  }

  async function exportProvidedSummaryHandoff({
    preferredAgentId = '',
    sessionId = '',
    summaryText = '',
    rawResponse = '',
    importantFiles = [],
    importantSkills = [],
    sessionTitle = '',
    fileRanges = {},
    policy = {},
    sessionTimestamp = null,
    gitMeta = null,
  }) {
    const ownerAgentId = await resolvePrebuiltSessionOwner(sessionId, preferredAgentId);
    if (!ownerAgentId) {
      const error = new Error(`Unknown prebuilt session: ${sessionId}`);
      error.statusCode = 404;
      throw error;
    }

    const record = await requirePrebuiltSessionRecord(ownerAgentId, sessionId);
    const sourceSessionSnapshot = await readSessionSnapshotForContinuity(ownerAgentId, sessionId);
    const result = await writeSummarizedHandoffPackage({
      userDataRoot: USER_DATA_ROOT,
      agentId: ownerAgentId,
      sessionId,
      sourceRecord: record,
      policy,
      summaryText,
      rawResponse,
      importantFiles,
      importantSkills,
      sessionTitle,
      fileRanges,
      sessionTimestamp,
      gitMeta,
      sourceSessionSnapshot,
    });
    await setSessionHasSummary(ownerAgentId, sessionId, true);
    return result;
  }

  return {
    exportContextHandoffForSession,
    createCompactedResumeFromHandoff,
    compactAndResumeCurrentSession,
    compactAndResumeFromProvidedSummary,
    exportProvidedSummaryHandoff,
  };
}
