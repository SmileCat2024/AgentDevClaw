import path from 'path';
import os from 'os';
import { promises as fs } from 'fs';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';

import {
  AGENTS_ROOT,
  MIRROR_SCRIPT_TIMEOUT_MS,
  SESSION_TRANSFORMATION_TIMEOUT_MS,
  PH_STYLE_WORKSPACE_AGENT_IDS,
  RUNTIME_READY_WAIT_MS,
  USER_DATA_ROOT,
} from '../shared/constants.js';
import { readThreadMembershipSnapshot } from '../shared/thread-membership.js';
import { normalizePathCasing } from '../shared/fs-helpers.js';
import { consumeRecoverySession } from '../shared/open-sessions-tracker.js';
import {
  cleanSessionText,
  containsReplacementChar,
  childProcessEnv,
  sanitizeSessionFragment,
} from '../shared/string-helpers.js';
import {
  readRuntimeSessionRecord,
  readSessionIndex,
  readSessionIndexShared,
  updateSessionIndex,
  getPrebuiltSessionFilePath,
  findPrebuiltSessionRecordShared,
  resolvePrebuiltSessionType,
  findMissingCheckpoints,
  SESSION_TITLE_STATE,
  normalizeSessionTitleState,
  normalizeSessionMetadata,
} from '../shared/session-access.js';
import {
  buildStatus,
  getAgentRuntime,
  getManagedRuntimeKey,
  isChildProcessRunning,
  isManagedRuntimeRunning,
  managedAgents,
  stopAssemblyRuntime,
} from '../shared/agent-access.js';
import { isRuntimeSessionLoaded } from '../shared/runtime-readiness.js';
import { onRuntimeReady } from '../shared/runtime-hooks.js';
import { renderConversationHtml, renderConversationMarkdown } from '../conversation-renderer.js';
import { readWorkspaceState } from './workspace.js';
import { getPhProject } from './ph-projects.js';
import {
  cleanStudioFeatureIds, normalizeTokenUsageShape, extractTokenUsage, extractLastMessagePreview,
} from './session-helpers-pure.js';
import { runInProcessSummary } from '../context-continuity/inprocess-summary.js';
import { createOperationTrace } from '../shared/operation-trace.js';
import { resolveAgentTarget, resolveSessionTarget } from '../shared/operation-target.js';
import {
  bareId,
  resolveForwardHostTarget,
  forwardProtoclawRoute,
  readForwardTargetError,
} from '../shared/remote-forward.js';
import { attachOperationMetadata, readOperationMetadata, buildLocalFailureResponse } from '../shared/operation-contract.js';
import { recordSidebarDiagnosticEvent } from '../shared/sidebar-diagnostics.js';
import { META_VERSION, buildSessionDirectoryEntries } from './session-helpers.js';
import { setupTokenRefreshRoute } from './session-token-refresh.js';
import { buildBranchSnapshot, sessionSnapshotRevision } from './session-branch.js';
import { resolveSessionRuntimeMode, supportsSessionRuntimeMode } from '../shared/coder-runtime-policy.js';
import { getContextHandoffFilePath } from '../context-continuity/handoff-package.js';
import { readHandoffBookkeeping } from '../shared/handoff-payload.js';
import { withSessionOperation } from '../shared/session-operation.js';
import { readWorkspaceResourcePolicies } from './workspace-settings.js';
import { readSessionSnapshotFile, decodeSessionSnapshotRaw } from '../shared/session-file-reader.js';
import { CONTINUITY_PACKAGE_SCHEMA_VERSION, FileSessionStore, exportContinuityStates } from '@agentdevjs/core';
import { getThreadIntegration, isSuccessionGateFailure } from '../thread-control/thread-integration.js';
import { getThreadControl } from '../thread-control/thread-controller.js';
import { createManualHandoffOperations } from '../thread-control/manual-handoff-operations.js';
import { getInternalAuthToken } from '../auth.js';
import {
  createSessionTitleService,
  createDefaultSessionTitleDeps,
  TITLE_SOURCE,
} from '../shared/session-title-service.js';
import { resolveLifecycleTarget, resolveTransformationTarget, isBrowseOnlyMount, isHandoffBarrierActive } from '../thread-control/target-resolution.js';

// server.js lives at project root; this module is at server/routes/session.js
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');

// 标题能力（ADR-0041 决策 3）：生成与直接写入都在 session-title-service，
// 路由只负责身份解析、远程转发与响应封装。延迟到首次使用时构造，避免模块
// 加载期就牵起 session-access 的索引连接。
let _sessionTitleService = null;
function getSessionTitleService() {
  if (_sessionTitleService) return _sessionTitleService;
  _sessionTitleService = createSessionTitleService(createDefaultSessionTitleDeps({
    projectRoot: PROJECT_ROOT,
    mirrorScriptPath: path.join(PROJECT_ROOT, 'scripts', 'run-title-mirror.js'),
    timeoutMs: MIRROR_SCRIPT_TIMEOUT_MS,
    sessionAccess: {
      findPrebuiltSessionRecordShared,
      updateSessionIndex,
      getPrebuiltSessionFilePath,
    },
    childEnv: () => ({
      ...childProcessEnv(),
      PROTOCLAW_INTERNAL_TOKEN: getInternalAuthToken(),
    }),
    resolveAgentDir: (agentId) => requirePrebuiltAgentForRuntimeRef(agentId),
  }));
  return _sessionTitleService;
}

// requirePrebuiltAgentForRuntime 由 setupSessionRoutes 注入（ctx），模块级
// 能力装配经这个引用取用。
let requirePrebuiltAgentForRuntimeRef = null;

/**
 * 分支会话的派生展示字段（ADR-0062 决策 3 主通道）。
 *
 * 分支快照此刻已落盘：解码结果与文件指纹（mtime / size）都是权威值，写入点
 * 直接产出与对账同一套字段，新建记录因此既不缺字段、也不会被判为「文件比
 * 索引新」而重派生一次。只算派生字段，归属 / 标题等由分支逻辑自己维护的
 * 字段不在此列。
 *
 * @param {object} snapshot 已落盘的分支快照
 * @param {{ mtimeMs: number, size: number }} stat 落盘后的文件指纹
 */
function buildDerivedDisplayFields(snapshot, stat) {
  const messages = Array.isArray(snapshot?.runtime?.context?.messages)
    ? snapshot.runtime.context.messages
    : [];
  const savedAt = typeof snapshot?.savedAt === 'number' ? snapshot.savedAt : null;
  return {
    messageCount: messages.length,
    preview: extractLastMessagePreview(messages),
    tokenUsage: extractTokenUsage(snapshot),
    ...(savedAt !== null ? { savedAt } : {}),
    ...(stat ? { fileMtimeMs: stat.mtimeMs, fileSize: stat.size } : {}),
    metaVersion: META_VERSION,
  };
}

// ADR-0011：远程写幂等闸。远程目标 + 无 idempotencyKey → 400 且请求不过隧道；
// 本地路径保持现状不强制（proxy.js:244-250 同族契约）。
function requireRemoteIdempotencyKey(req, res, metadata = {}) {
  if (readOperationMetadata(req).idempotencyKey) return true;
  res.status(400).json({
    ok: false,
    code: 'idempotency_key_required',
    retryable: false,
    operationId: metadata.operationId || null,
    message: 'Remote write operations require an idempotency key (x-idempotency-key)',
    error: 'Remote write operations require an idempotency key (x-idempotency-key)',
  });
  return false;
}

/**
 * Session-scoped routes. Every session file/index mutation must name both the
 * logical Agent and the Session; no page focus or cross-Agent owner scan may
 * repair a missing target.
 *
 * Registers all session-related protoclaw routes.
 *
 * @param {object} app     Express app instance
 * @param {object} express Express module
 * @param {object} ctx     Context with session helpers + agent lifecycle functions
 */
/**
 * read_turn 的 turn 归属判定。插话锚点产生分数 turn（N.5/N.75…，见框架
 * captureInterjectionCheckpoint），消息仍属于其整数轮的会话时间线；按整数
 * 轮取回时必须包含它们。
 */
export function turnBelongsTo(turn, turnFilter) {
  return typeof turn === 'number' && Number.isFinite(turn) && Math.floor(turn) === turnFilter;
}

/**
 * 创建就绪闸门（假成功修复）：等待托管 runtime 记录落定——ready / 进程退出 /
 * 超时，三者先到者。只看 runtime 记录本身，不做 viewer 探测：create 只需要
 * runtime 自身的事实，connected-agent 投影由既有轮询接管。
 *
 * - ok:true — runtime 已 READY 且仍在运行。join 路径 startManagedAgent 返回
 *   前已置 ready（等 session-ready IPC），首轮即过；冷 spawn 由 READY stdout
 *   行异步置位。
 * - ok:false（无 timedOut）— 进程已退出（启动失败：模型解析失败 / 快照损坏
 *   拒绝 READY / 崩溃），ready 永不再来，立即返回而非等满窗口。
 * - timedOut:true — 窗口内未就绪且进程仍活（挂死 / 极慢启动）。
 */
export async function waitForCreatedRuntimeSettled(agentId, sessionId, timeoutMs = RUNTIME_READY_WAIT_MS) {
  const runtime = getAgentRuntime(agentId, sessionId);
  const result = () => {
    // READY is a wake-up signal, not proof that the exact runtime is still current.
    if (getAgentRuntime(agentId, sessionId) !== runtime || !isManagedRuntimeRunning(runtime)) {
      return { ok: false, runtime };
    }
    return isRuntimeSessionLoaded(runtime) ? { ok: true, runtime } : null;
  };
  const settled = result();
  if (settled) return settled;
  if (timeoutMs <= 0) return { ok: false, runtime, timedOut: true };

  const key = getManagedRuntimeKey(agentId, sessionId);
  const child = runtime.process;
  return new Promise((resolve) => {
    const finish = (outcome) => {
      clearTimeout(timer);
      unsubscribe();
      child.removeListener('exit', onExit);
      child.removeListener('error', onExit);
      resolve(outcome);
    };
    const onExit = () => finish({ ok: false, runtime });
    const unsubscribe = onRuntimeReady((readyAgentId, readySessionId) => {
      if (getManagedRuntimeKey(readyAgentId, readySessionId) !== key) return;
      const outcome = result();
      if (outcome) finish(outcome);
    });
    const timer = setTimeout(() => finish(result() || { ok: false, runtime, timedOut: true }), timeoutMs);
    child.once('exit', onExit);
    child.once('error', onExit);
  });
}

export function setupSessionRoutes(app, express, ctx) {
  // 标题能力在首次使用时构造，需要路由注入的 agent 解析器（见上方装配）。
  requirePrebuiltAgentForRuntimeRef = ctx.requirePrebuiltAgentForRuntime;
  const {
    activatePrebuiltSession,
    archivePrebuiltSession: persistSessionArchive,
    buildSessionTrimPreview,
    buildSessionTrimMessagePreview,
    estimatePreambleCharCount,
    compactAndResumeCurrentSession,
    compactAndResumeFromProvidedSummary,
    createCompactedResumeFromHandoff,
    createPrebuiltSession,
    deletePrebuiltSession,
    exportContextHandoffForSession,
    exportProvidedSummaryHandoff,
    findSessionSummary,
    findSessionSummaryPath,
    listPrebuiltSessions,
    requirePrebuiltAgentForRuntime,
    requirePrebuiltSessionRecord,
    resolvePrebuiltSessionOwner,
    searchSessionsContent,
    setSessionHasSummary,
    readSessionSnapshotForContinuity,
    tagPrebuiltSessionTodo,
    requireAgentLight,
    discoverAgents,
    startManagedAgent,
    stopManagedAgent,
    waitForManagedRuntimeReady,
    waitForProcessExit,
    // 创建就绪闸门的等待窗口（缺省 RUNTIME_READY_WAIT_MS，与共享 join 路径
    // 同一水位）；测试可注入短窗以驱动超时路径。
    runtimeReadyWaitMs,
    clearUISurfaces,
    threadRotation,
    threadLifecycle,
    threadSuccession,
    threadDelete,
  } = ctx;

  // Every archive entry point (including branch/compact replacement) owns its
  // runtime retirement on the server; the browser never completes the transaction.
  async function archivePrebuiltSession(agentId, sessionId, archived, options) {
    return withSessionOperation(agentId, sessionId, 'archive', async () => {
      if (archived) await stopManagedAgent(agentId, sessionId);
      return persistSessionArchive(agentId, sessionId, archived, options);
    });
  }

  // T003：统一目标解析的成员归属真相源——经 threadLifecycle.findThreadBySession
  // 绑定框架 WorkThread 的会话链记录（同源：input-gateway / acp），
  // 所有 Session 路由共用同一解析结果，杜绝「按 sessionType 特判」的分叉。
  const _memberLookup = async (agentId, sessionId) => {
    if (typeof threadLifecycle?.findThreadBySession !== 'function') return null;
    return threadLifecycle.findThreadBySession(agentId, sessionId).catch(() => null);
  };

  // T003：统一目标描述符 → 路由响应附加块（请求目标 + 实际生效对象 + 归属），
  // 让调用方不会误以为「Session 成功、Thread 未变化」。
  const _targetShape = (target) => ({
    target: {
      request: target.request,
      actual: target.actual,
      membership: target.membership,
      threadId: target.threadId ?? null,
      headSessionId: target.headSessionId ?? null,
    },
  });

// Local PH manual succession is a short command; the existing Session
// endpoint retains its contract for remote and standalone callers.
const manualHandoffs = createManualHandoffOperations({
  directory: ctx.manualHandoffDirectory || path.join(USER_DATA_ROOT, 'threads'),
  readThread: threadId => (ctx.threadControl || getThreadControl()).core.getThread(threadId),
  admit: async ({ agentId, threadId, expectedHead, operationId, spec }) => {
    const begun = await (ctx.threadIntegration || getThreadIntegration()).beginSessionSuccession({ agentId, sessionId: expectedHead,
      expectedThreadId: threadId, operationId, reason: spec.reason, seedContinuation: false });
    if (!begun.applied) throw Object.assign(new Error(begun.error || begun.code || begun.reason), {
      code: begun.code || begun.reason, status: begun.status || 409,
    });
  },
  release: ({ agentId, expectedHead }, error) => threadSuccession.failSuccession({
    agentId, fromSessionId: expectedHead, reason: 'handoff_journal_write_failed',
    stage: 'manual_admission', error: error.message,
  }),
  execute: async ({ agentId, expectedHead, operationId, spec }, prepareSuccessor) => {
    const trace = createOperationTrace({ operationId, agentId, sessionId: expectedHead, operation: `${spec.reason}_session` });
    let result;
    let commit;
    try {
      await stopManagedAgent(agentId, expectedHead, { operationTrace: trace });
      result = await compactAndResumeCurrentSession({ preferredAgentId: agentId, sessionId: expectedHead,
        policy: spec.policy, appendSummary: spec.appendSummary, startRuntime: true, trace });
      if (!result?.session?.id || result.session.id === expectedHead) {
        throw Object.assign(new Error('The transformation did not produce a new Session'), { code: 'invalid_handoff_successor' });
      }
      prepareSuccessor(result.session.id);
      commit = await threadSuccession.commitSuccession({ agentId, fromSessionId: expectedHead, toSessionId: result.session.id,
        reason: spec.reason, successorReady: result.agent != null, seedContinuation: false });
    } catch (error) {
      await threadSuccession.failSuccession({ agentId, fromSessionId: expectedHead, reason: 'compact_failed',
        stage: error?.code || 'compact_or_successor', error: error?.message || String(error) });
      throw error;
    }
    if (!commit.applied) throw Object.assign(new Error(commit.error || commit.reason), { code: commit.reason });
    let archiveError = null;
    if (spec.archiveOriginal) {
      try { await archivePrebuiltSession(agentId, expectedHead, true, { includeSessions: false }); }
      catch (error) { archiveError = error?.message || String(error); }
    }
    return { operationId, session: result.session, threadSuccession: { applied: true, thread: { revision: commit.thread.revision } },
      archive: { requested: spec.archiveOriginal, succeeded: spec.archiveOriginal ? !archiveError : null, error: archiveError } };
  },
});

const handoffPath = '/protoclaw/threads/:threadId/manual_handoffs/:operationId';
function sendManualHandoffError(res, error) {
  res.status(error.status || 500).json({ ok: false, code: error.code || 'handoff_query_failed', message: error.message });
}
app.post(handoffPath, express.json(), async (req, res) => {
  try {
    const operation = await manualHandoffs.submit(req.params.threadId, req.params.operationId, req.body);
    res.status(operation.state === 'accepted' ? 202 : 200).json({ ok: true, operation });
  } catch (error) { sendManualHandoffError(res, error); }
});
app.get(handoffPath, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try { res.json({ ok: true, operation: await manualHandoffs.read(req.params.threadId, req.params.operationId) }); }
  catch (error) { sendManualHandoffError(res, error); }
});

// Automation trigger from thread-host runtimes (ContextRotationTriggerFeature):
// the event is ephemeral and thread-rotation is its only consumer. Interactive
// fuse state never flows through here — the session control panel reads it via
// runtime IPC (/protoclaw/context_guard_status in agent-lifecycle.js).
app.post('/protoclaw/context_guard_event', express.json(), async (req, res, next) => {
  try {
    const agentId = cleanSessionText(req.body?.agentId);
    const sessionId = cleanSessionText(req.body?.sessionId);
    if (!agentId || !sessionId) {
      res.status(400).json({ error: 'agentId and sessionId are required' });
      return;
    }
    if (threadRotation) {
      // 会话级接续策略（交互守卫自动接续态上报）：有效枚举值透传，无效值忽略。
      const strategy = cleanSessionText(req.body?.strategy);
      // 两个增强开关（会话控制面板按当前策略提供）：只接受布尔值，缺省即关闭。
      void threadRotation.handleContextGuard(
        agentId,
        sessionId,
        strategy === 'adaptive' || strategy === 'trim' || strategy === 'summary' ? strategy : null,
        {
          attachSummary: req.body?.attachSummary === true,
          attachRecentUserInput: req.body?.attachRecentUserInput === true,
        },
      ).catch((error) => {
        console.error('[thread-rotation] context rotation failed:', error.message);
      });
    }
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ═══ Block A (server.js L3386-3774) ═══
app.get('/protoclaw/prebuilt_sessions', async (req, res, next) => {
  const startedAt = Date.now();
  try {
    if (typeof req.query.agentId !== 'string' || !req.query.agentId) {
      res.status(400).json({ error: 'agentId is required' });
      return;
    }
    // ADR-0011：远程命名空间 agentId → 转发远程同名会话列表（裸 id）；本地
    // 身份走下方既有读取路径，行为字节级不动。查询参数（分页/条件刷新）
    // 原样透传，远程同版本服务端按相同参数返回切片。
    try {
      const hostTarget = resolveForwardHostTarget(req.query.agentId);
      if (hostTarget.scope === 'remote') {
        const passthrough = new URLSearchParams({ agentId: bareId(req.query.agentId) });
        for (const key of ['sinceRevision', 'sinceThreadListVersion', 'projectDir', 'projectId', 'sessionId', 'query', 'archived', 'ownership', 'offset', 'limit']) {
          if (typeof req.query[key] === 'string' && req.query[key] !== '') {
            passthrough.set(key, req.query[key]);
          }
        }
        return await forwardProtoclawRoute(
          res,
          hostTarget,
          '/protoclaw/prebuilt_sessions?' + passthrough.toString(),
        );
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }
    const isPhWorkspace = PH_STYLE_WORKSPACE_AGENT_IDS.has(sanitizeSessionFragment(req.query.agentId));
    // PH 列表还依赖线程成员与线程归档；会话索引 revision 单独相同不能短路。
    const sinceRevision = Number(req.query.sinceRevision);
    const conditional = Number.isFinite(sinceRevision) && sinceRevision >= 0;
    const threadSnapshot = conditional && isPhWorkspace ? await readThreadMembershipSnapshot() : null;
    if (conditional && (!isPhWorkspace
      || (threadSnapshot?.version && req.query.sinceThreadListVersion === threadSnapshot.version))) {
      // 只读 revision 与 activeSessionId：共享只读变体不做整份深拷贝。
      const index = await readSessionIndexShared(req.query.agentId);
      if ((Number(index.revision) || 0) === sinceRevision) {
        res.json({
          agentId: req.query.agentId,
          revision: Number(index.revision) || 0,
          unchanged: true,
          sessions: [],
          activeSessionId: index.activeSessionId || null,
        });
        void recordSidebarDiagnosticEvent({
          kind: 'read_perf',
          operation: 'prebuilt_sessions_response',
          phase: 'completed',
          agentId: req.query.agentId,
          durationMs: Date.now() - startedAt,
          result: 'success',
        }, { source: 'server' });
        return;
      }
    }
    // 分页读取（PH 类工作空间）：projectDir 缺省时自解析为工作区当前项目
    // （workspace_state.openDirectory），前端切换项目/滚动加载都经此参数。
    // projectId（ticket 044）是显式项目归属过滤：与 projectDir 互斥，且必须
    // 解析为真实项目（无效格式 400 / 未知项目 404），绝不退回目录语义。
    // 非 PH agent 的会话量小，忽略分页参数保持全量。
    const listOptions = threadSnapshot ? { threadSnapshot } : {};
    if (isPhWorkspace) {
      listOptions.wireTrim = true;
      // ownership=all：显式声明「不限归属」（首页「最近会话」要跨全部目录与项目
      // 取最近若干条）。分页查询在没有目录与项目时本来就是全部范围、按更新
      // 时间倒序，这里只负责跳过下方的目录回填，不另开查询路径；不带该参数时
      // 行为与既有实现完全一致。
      const ownership = typeof req.query.ownership === 'string' ? req.query.ownership.trim() : '';
      if (ownership && ownership !== 'all') {
        return res.status(400).json({ error: `ownership 只支持 all，收到: ${ownership}` });
      }
      const ownershipAll = ownership === 'all';
      let projectDir = typeof req.query.projectDir === 'string' ? req.query.projectDir.trim() : '';
      const requestProjectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
      // sessionId（单会话精确查询）：前端按 id 解析正式归属的权威路径——
      // 切片缓存与项目实体缓存都不是归属事实源。与 projectDir/projectId
      // 互斥（单查不叠加归属过滤）。
      const requestSessionId = typeof req.query.sessionId === 'string' ? req.query.sessionId.trim() : '';
      // ownership=all 与任何显式归属过滤互斥：前者声明「全部范围」，后者要求
      // 限定到某个目录/项目/会话，同时提供即调用方错误（与上方互斥提示同口径）。
      if (ownershipAll && (projectDir || requestProjectId || requestSessionId)) {
        return res.status(400).json({ error: 'ownership=all 与 projectDir/projectId/sessionId 是互斥的归属过滤参数，不能同时提供' });
      }
      if (requestSessionId) {
        if (projectDir || requestProjectId) {
          return res.status(400).json({ error: 'sessionId 与 projectDir/projectId 是互斥的过滤参数，不能同时提供' });
        }
        listOptions.sessionId = requestSessionId;
      } else if (requestProjectId) {
        if (projectDir) {
          return res.status(400).json({ error: 'projectDir 与 projectId 是互斥的归属过滤参数，不能同时提供' });
        }
        try {
          await getPhProject(requestProjectId);
        } catch (error) {
          return res.status(error.statusCode || 400).json({ error: error.message });
        }
        listOptions.sessionProjectId = requestProjectId;
      } else if (!projectDir && !ownershipAll) {
        try {
          const wsState = await readWorkspaceState(req.query.agentId);
          projectDir = String(wsState?.openDirectory || '').trim();
        } catch { /* workspace state read failure falls back to unpaged */ }
      }
      if (projectDir) listOptions.sessionProjectDir = projectDir;
      if (typeof req.query.query === 'string' && req.query.query.trim()) listOptions.sessionQuery = req.query.query.trim();
      if (req.query.archived === 'main' || req.query.archived === 'archived') listOptions.sessionArchived = req.query.archived;
      const offset = Number(req.query.offset);
      if (Number.isFinite(offset) && offset > 0) listOptions.sessionOffset = offset;
      const limit = Number(req.query.limit);
      if (Number.isFinite(limit) && limit > 0) listOptions.sessionLimit = limit;
    }
    const sessions = await listPrebuiltSessions(req.query.agentId, listOptions);
    res.json(sessions);
    void recordSidebarDiagnosticEvent({
      kind: 'read_perf',
      operation: 'prebuilt_sessions_response',
      phase: 'completed',
      agentId: req.query.agentId,
      durationMs: Date.now() - startedAt,
      sessionCount: Array.isArray(sessions.sessions) ? sessions.sessions.length : 0,
      responseBytes: Number(res.getHeader?.('Content-Length')) || 0,
      revision: sessions.revision,
      result: 'success',
    }, { source: 'server' });
  } catch (error) {
    void recordSidebarDiagnosticEvent({
      kind: 'read_perf',
      operation: 'prebuilt_sessions_response',
      phase: 'failed',
      agentId: String(req.query.agentId || '').trim(),
      durationMs: Date.now() - startedAt,
      result: 'failed',
      errorCode: error?.code || 'prebuilt_sessions_failed',
    }, { source: 'server' });
    next(error);
  }
});

app.get('/protoclaw/search_sessions', async (req, res, next) => {
  try {
    const agentId = typeof req.query.agentId === 'string' ? req.query.agentId : '';
    const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const openDirectory = typeof req.query.openDirectory === 'string' ? req.query.openDirectory : '';
    const searchProjectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
    if (!agentId) {
      res.status(400).json({ error: 'agentId is required' });
      return;
    }
    // 归属过滤互斥（ticket 044）：openDirectory 是目录集合过滤（排除项目
    // 会话），projectId 是项目集合过滤——两者同时提供是调用方错误。
    if (openDirectory && searchProjectId) {
      return res.status(400).json({ error: 'openDirectory 与 projectId 是互斥的归属过滤参数，不能同时提供' });
    }
    if (searchProjectId) {
      try {
        await getPhProject(searchProjectId);
      } catch (error) {
        return res.status(error.statusCode || 400).json({ error: error.message });
      }
    }
    // scope（all/main/archived）/ sort（relevance/recency）/ offset / limit
    // —— 分类过滤与分页在服务端完成；远程搜索透传同一参数与结果契约。
    const searchOptions = {
      scope: typeof req.query.scope === 'string' ? req.query.scope : 'all',
      sort: typeof req.query.sort === 'string' ? req.query.sort : 'relevance',
      offset: Number(req.query.offset),
      limit: Number(req.query.limit),
      ...(searchProjectId ? { projectId: searchProjectId } : {}),
    };
    // ADR-0011：远程命名空间身份 → 转发远程同名搜索路由（裸 id + 原始 q /
    // openDirectory / projectId / 范围与分页参数）；本地身份走下方既有索引
    // 扫描路径。
    try {
      const hostTarget = resolveForwardHostTarget(agentId);
      if (hostTarget.scope === 'remote') {
        const params = new URLSearchParams({
          agentId: bareId(agentId),
          q: query,
          ...(openDirectory ? { openDirectory } : {}),
          ...(searchProjectId ? { projectId: searchProjectId } : {}),
        });
        if (searchOptions.scope !== 'all') params.set('scope', searchOptions.scope);
        if (searchOptions.sort !== 'relevance') params.set('sort', searchOptions.sort);
        if (Number.isFinite(searchOptions.offset) && searchOptions.offset > 0) params.set('offset', String(Math.floor(searchOptions.offset)));
        if (Number.isFinite(searchOptions.limit) && searchOptions.limit > 0) params.set('limit', String(Math.floor(searchOptions.limit)));
        return await forwardProtoclawRoute(res, hostTarget, `/protoclaw/search_sessions?${params.toString()}`);
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }
    if (!query) {
      res.json({ query: '', results: [], total: 0, indexed: 0 });
      return;
    }
    const result = await searchSessionsContent(agentId, query, openDirectory, searchOptions);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// 跨 agent 会话目录（session-reference feature 的发现数据面）：聚合全部
// 已发现 prebuilt agent 的 session index 元数据，只读索引不读会话本体。
// 临时 runtime 目录（agent-N-xxx）无 metadata.json，天然不进目录。

app.get('/protoclaw/session_directory', async (req, res, next) => {
  try {
    const agents = await discoverAgents(AGENTS_ROOT);
    const entries = await Promise.all(agents.map(async (agent) => {
      const agentId = sanitizeSessionFragment(agent.id);
      const index = await readSessionIndex(agentId);
      return {
        agentId,
        agentName: cleanSessionText(agent.name) || agentId,
        sessions: index.sessions,
      };
    }));
    const includeArchived = req.query.includeArchived === '1' || req.query.includeArchived === 'true';
    const limit = Number(req.query.limit);
    const offset = Number(req.query.offset);
    const sessions = buildSessionDirectoryEntries(entries, {
      includeArchived,
      from: typeof req.query.from === 'string' ? req.query.from : undefined,
      to: typeof req.query.to === 'string' ? req.query.to : undefined,
      // agentId 过滤（可选）：按工作空间收敛目录，session-reference 的
      // session_list 兜底检索用（如只找 programming-helper 的会话）。值支持
      // 逗号分隔多值（宽容 feature 层的数组形态误传，单值为主路径）。
      agentIds: typeof req.query.agentId === 'string'
        ? req.query.agentId.split(',').map((v) => v.trim()).filter(Boolean)
        : [],
      limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
      offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
      findThread: (await readThreadMembershipSnapshot()).find,
    });
    res.json({
      sessions: Array.from(sessions),
      total: sessions.total ?? sessions.length,
      requestedLimit: sessions.requestedLimit ?? 50,
      maxResults: sessions.maxResults ?? 50,
      limitCapped: sessions.limitCapped ?? false,
    });
  } catch (error) {
    next(error);
  }
});

app.get('/protoclaw/session_record', async (req, res, next) => {
  try {
    const agentId = req.query.agentId;
    const sessionId = req.query.sessionId;
    if (!agentId || !sessionId) {
      res.status(400).json({ error: 'agentId and sessionId are required' });
      return;
    }
    // turn 查询参数：非负整数时只返回该轮消息（session-reference 的 read_turn
    // 按轮取回，免去大体积会话的全量传输）。非法值忽略，保持全量语义。
    const turnParam = req.query.turn;
    const turnFilter = Number(turnParam);
    const applyTurnFilter = turnParam !== undefined && turnParam !== ''
      && Number.isInteger(turnFilter) && turnFilter >= 0;
    // ADR-0011：远程命名空间身份 → 转发远程同名会话记录路由（裸 id）；本地
    // 身份走下方既有文件读取路径，行为字节级不动。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        const params = new URLSearchParams({
          agentId: bareId(agentId),
          sessionId: bareId(sessionId),
        });
        if (applyTurnFilter) params.set('turn', String(turnFilter));
        return await forwardProtoclawRoute(res, hostTarget, `/protoclaw/session_record?${params.toString()}`);
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }
    const sessionPath = getPrebuiltSessionFilePath(agentId, sessionId);
    let raw;
    try {
      raw = await fs.readFile(sessionPath, 'utf8');
    } catch (error) {
      // 会话文件不存在 = 404（消费方如 session-reference 的存在性校验依赖
      // 404 区分「已删除」与「服务故障」；落到全局错误处理会变 500）
      if (error?.code === 'ENOENT') {
        res.status(404).json({ error: `session not found: ${agentId}/${sessionId}` });
        return;
      }
      throw error;
    }
    // 2.2 起统一经解码展开（enrichedMessages 差量 / 思考文本去重），下同
    const parsed = decodeSessionSnapshotRaw(raw);
    const allMessages = Array.isArray(parsed?.runtime?.context?.messages) ? parsed.runtime.context.messages : [];
    // 只读浏览与存活 runtime 的 /messages 必须同形：前端聊天渲染器消费
    // display（diff 等富数据）/ images / thinkingBlocks / source 等字段，
    // 只回 role+content 会让归档与历史记录的卡片、图片、思考块整体消失。
    // 时间锚与 /messages 一致取 enrichedMessages 的平行投影（等长对齐）。
    const enriched = Array.isArray(parsed?.runtime?.context?.enrichedMessages)
      ? parsed.runtime.context.enrichedMessages
      : [];
    const allTimestamps = allMessages.map((_, index) => {
      const ts = enriched[index]?.timestamp;
      return Number.isFinite(ts) ? ts : null;
    });
    const selectedIndexes = applyTurnFilter
      ? allMessages.map((m, index) => (turnBelongsTo(m?.turn, turnFilter) ? index : -1)).filter((index) => index >= 0)
      : allMessages.map((_, index) => index);
    const sessionType = await resolvePrebuiltSessionType(agentId, sessionId);
    const sessionRecord = (await readSessionIndex(agentId)).sessions.find((item) => item.id === sessionId) || null;
    // 线程归属（空串 = 无归属 / 非线程会话）：threads/index.json 反查，与
    // session_directory 的目录标注同源同形（session-reference 的 session_myself
    // 消费）。远程转发路径不经此处，远端响应缺字段由消费方按空串处理。
    const owningThread = (await readThreadMembershipSnapshot()).find(agentId, sessionId);
    res.json({
      sessionId,
      threadId: cleanSessionText(owningThread?.threadId),
      threadTitle: cleanSessionText(owningThread?.title),
      sessionType: sessionType || null,
      archived: sessionRecord?.archived === true,
      projectId: cleanSessionText(sessionRecord?.projectId),
      openDirectory: cleanSessionText(sessionRecord?.openDirectory),
      title: cleanSessionText(sessionRecord?.title) || '',
      goal: parsed.goal || null,
      timestamps: selectedIndexes.map((index) => allTimestamps[index]),
      messages: selectedIndexes.map((index) => {
        const m = allMessages[index] || {};
        return {
          role: m.role,
          turn: Number.isFinite(m.turn) ? m.turn : null,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
          ...(Array.isArray(m.toolCalls) ? { toolCalls: m.toolCalls } : {}),
          ...(typeof m.reasoning === 'string' && m.reasoning ? { reasoning: m.reasoning } : {}),
          ...(m.source ? { source: m.source } : {}),
          ...(m.tag !== undefined ? { tag: m.tag } : {}),
          ...(m.toolCallId ? { toolCallId: m.toolCallId } : {}),
          ...(m.usage ? { usage: m.usage } : {}),
          ...(m.execution ? { execution: m.execution } : {}),
          ...(m.display !== undefined ? { display: m.display } : {}),
          ...(Array.isArray(m.images) && m.images.length > 0 ? { images: m.images } : {}),
          ...(Array.isArray(m.thinkingBlocks) && m.thinkingBlocks.length > 0 ? { thinkingBlocks: m.thinkingBlocks } : {}),
          ...(m.source ? { source: m.source } : {}),
        };
      }),
    });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/render_conversation', express.json(), async (req, res, next) => {
  try {
    const { agentId: resolvedAgentId, sessionId } = resolveSessionTarget(req.body);
    const { lastNCalls, format, includeDetails, returnContent, title } = req.body || {};
    const sessionPath = getPrebuiltSessionFilePath(resolvedAgentId, sessionId);
    const parsed = await readSessionSnapshotFile(sessionPath);
    const messages = Array.isArray(parsed?.runtime?.context?.messages) ? parsed.runtime.context.messages : [];
    if (messages.length === 0) {
      res.status(404).json({ error: 'Session has no messages to render' });
      return;
    }

    const renderOptions = {
      title: typeof title === 'string' && title.trim() ? title.trim() : `对话记录 ${sessionId.slice(-12)}`,
      agentId: resolvedAgentId,
      sessionId,
      lastNCalls: typeof lastNCalls === 'number' && lastNCalls > 0 ? lastNCalls : null,
      // 默认 true：IM 的 export_conversation 工具（不传该参数）保持全量保真不变
      includeDetails: includeDetails !== false,
    };

    // 浏览器保存路线（标题弹窗导出）：返回内容字符串，由前端落盘；不写服务端 temp
    if (returnContent) {
      const wantMd = format === 'md' || format === 'markdown';
      const content = wantMd
        ? renderConversationMarkdown(messages, renderOptions)
        : renderConversationHtml(messages, renderOptions);
      res.json({
        content,
        format: wantMd ? 'md' : 'html',
        messageCount: messages.length,
      });
      return;
    }

    const html = renderConversationHtml(messages, renderOptions);

    // 对话导出属应用侧产物，落用户数据目录 temp（打包后进程 cwd 为只读安装目录，
    // 不可写 cwd/.agentdev/temp）。
    const tempDir = path.join(USER_DATA_ROOT, 'temp');
    await fs.mkdir(tempDir, { recursive: true });
    const filename = `conversation-${sessionId.slice(-12)}-${Date.now()}.html`;
    const filePath = path.join(tempDir, filename);
    await fs.writeFile(filePath, html, 'utf8');

    const stat = await fs.stat(filePath);
    res.json({
      path: filePath,
      filename,
      size: stat.size,
      messageCount: messages.length,
    });
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      res.status(404).json({ error: 'Session file not found' });
    } else {
      next(error);
    }
  }
});

app.get('/protoclaw/session_trim_preview', async (req, res, next) => {
  try {
    const agentId = req.query.agentId;
    const sessionId = req.query.sessionId;
    if (!agentId || !sessionId) {
      res.status(400).json({ error: 'agentId and sessionId are required' });
      return;
    }
    // ADR-0011：远程命名空间身份 → 转发远程同名 trim 预览路由（裸 id，预览
    // 的消息读取与轮次切分全部发生在远程端）；本地身份走下方既有预览路径，
    // 行为字节级不动。GET 只读，无幂等闸。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        const params = new URLSearchParams({
          agentId: bareId(agentId),
          sessionId: bareId(sessionId),
        });
        return await forwardProtoclawRoute(res, hostTarget, `/protoclaw/session_trim_preview?${params.toString()}`);
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }
    const sessionPath = getPrebuiltSessionFilePath(agentId, sessionId);
    const raw = await fs.readFile(sessionPath, 'utf8');
    const parsed = decodeSessionSnapshotRaw(raw);
    const messages = Array.isArray(parsed?.runtime?.context?.messages) ? parsed.runtime.context.messages : [];
    const source = readRuntimeSessionRecord(agentId, sessionId);
    const rounds = buildSessionTrimPreview(messages);
    const messagePreviews = buildSessionTrimMessagePreview(messages);
    const preambleCharCount = estimatePreambleCharCount(messages);
    let totalCharCount = preambleCharCount;
    for (const r of rounds) totalCharCount += r.charCount;
    res.json({
      sessionId,
      sessionTitle: parsed.title || '',
      projectId: cleanSessionText(source?.projectId),
      openDirectory: cleanSessionText(source?.openDirectory),
      snapshotRevision: sessionSnapshotRevision(raw),
      contextLength: null,
      preamblePercent: totalCharCount > 0 ? preambleCharCount / totalCharCount : 0,
      preambleCharCount,
      rounds,
      messages: messagePreviews,
    });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/sessions/branch', express.json(), async (req, res, next) => {
  const requestMetadata = readOperationMetadata(req);
  const trace = createOperationTrace({
    ...requestMetadata,
    operationId: requestMetadata.operationId,
    operation: 'branch_session',
    agentId: req.body?.agentId,
    sessionId: req.body?.sourceSessionId,
  });
  trace.mark('server_received');
  try {
    const agentId = cleanSessionText(req.body?.agentId);
    const sourceSessionId = cleanSessionText(req.body?.sourceSessionId);
    const cutMsgIndexEnd = req.body?.cutMsgIndexEnd;
    const archiveOriginal = req.body?.archiveOriginal === true;

    if (!agentId || !sourceSessionId) {
      res.status(400).json({ error: 'agentId and sourceSessionId are required' });
      return;
    }
    if (typeof cutMsgIndexEnd !== 'number' || !Number.isFinite(cutMsgIndexEnd)) {
      res.status(400).json({ error: 'cutMsgIndexEnd must be a finite number' });
      return;
    }

    // ADR-0011：远程命名空间身份 → 转发远程同名分支路由（裸 id，新会话文件、
    // checkpoint 提取与索引落盘全部发生在远程端；本地身份走下方既有分支路径，
    // 行为字节级不动）。远程写强制幂等键（本地路径保持现状不强制）。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sourceSessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res, trace)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/sessions/branch', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(agentId),
            sourceSessionId: bareId(sourceSessionId),
          },
        });
      }
    } catch (error) {
      attachOperationMetadata(error, requestMetadata);
      trace.mark('failed', { errorCode: error?.code || 'branch_failed' });
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error, requestMetadata));
    }

    const sourcePath = getPrebuiltSessionFilePath(agentId, sourceSessionId);
    const sourceRaw = await fs.readFile(sourcePath, 'utf8');
    const sourceSnapshot = decodeSessionSnapshotRaw(sourceRaw);
    if (req.body.snapshotRevision && req.body.snapshotRevision !== sessionSnapshotRevision(sourceRaw)) {
      return res.status(409).json({ code: 'branch_preview_stale', error: '会话快照已变化，请重新打开分支预览。' });
    }
    const validatedBranch = buildBranchSnapshot(sourceSnapshot, cutMsgIndexEnd, {
      live: isManagedRuntimeRunning(getAgentRuntime(agentId, sourceSessionId)),
    });
    const rawMessages = Array.isArray(sourceSnapshot?.runtime?.context?.messages)
      ? sourceSnapshot.runtime.context.messages
      : [];

    // 分支消息与 runtime 快照取自同一 checkpoint 边界（ADR-0074 D10），
    // 不再按请求切点另算一份切片。
    const branchMessages = Array.isArray(validatedBranch?.runtime?.context?.messages)
      ? validatedBranch.runtime.context.messages
      : [];

    if (branchMessages.length === 0) {
      res.status(400).json({ error: 'No messages to keep after branch cut' });
      return;
    }

    // Determine the maximum user turn in the branch so we can preserve the
    // invariant: user message turn === checkpoint callIndex === _callIndex.
    // Previously callIndex was hardcoded to 0 which broke rollback entirely.
    let maxUserTurn = -1;
    for (const m of branchMessages) {
      if (m.role === 'user' && typeof m.turn === 'number') {
        maxUserTurn = Math.max(maxUserTurn, m.turn);
      }
    }

    // Only keep checkpoints whose callIndex is within the branch range.
    // Checkpoints beyond the cut point reference context that no longer exists.
    const sourceCheckpoints = Array.isArray(sourceSnapshot.rollbackHistory)
      ? sourceSnapshot.rollbackHistory
      : [];
    const branchCheckpoints = sourceCheckpoints.filter(
      cp => typeof cp.callIndex === 'number' && cp.callIndex <= maxUserTurn
    );

    // Read the source session index record early so its metadata (title, etc.)
    // is available when building the branch record. Previously sourceRecord was
    // only assigned inside the updateSessionIndex callback, which ran AFTER the
    // branch record was constructed — so all sourceRecord fields were always null.
    let sourceRecord = null;
    try {
      const sourceIdx = await readSessionIndex(agentId);
      sourceRecord = sourceIdx.sessions.find(s => s.id === sourceSessionId) || null;
    } catch {}

    // Validate checkpoint integrity: warn if user turns lack matching checkpoints.
    const missingCheckpoints = findMissingCheckpoints(branchMessages, branchCheckpoints);
    if (missingCheckpoints.length > 0) {
      const branchUserTurns = branchMessages
        .filter(m => m.role === 'user' && typeof m.turn === 'number')
        .map(m => m.turn);
      console.warn(`[ProtoClaw] Branch from ${sourceSessionId}: user turns [${branchUserTurns.join(',')}] have missing checkpoints for turns [${missingCheckpoints.join(',')}]. Rollback will be unavailable for those turns.`);
    }

    const newSessionId = `session-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const createdAt = new Date().toISOString();
    const branchSnapshot = { ...validatedBranch, sessionId: newSessionId };
    delete branchSnapshot.title;

    // branch continuity 注入（ADR-0034 决策 2 链级当前状态）：从源会话最新快照
    // 采集自声明 continuity 的 Feature 状态（即源会话当前值，非边界历史值），
    // 经注入文件随分支会话传递，runtime 首启导入（origin=branch-import）后删除。
    // server 不解析 continuity 内容（无 feature 白名单、无私有字段读取）。
    const branchContinuity = exportContinuityStates(sourceSnapshot, { mode: 'branch' });
    let branchHandoffPath = '';
    if (branchContinuity.length > 0) {
      branchHandoffPath = getContextHandoffFilePath(USER_DATA_ROOT, agentId, `branch-${newSessionId}`);
      await fs.mkdir(path.dirname(branchHandoffPath), { recursive: true });
      const rawBranchSourceCallIndex = sourceSnapshot?.runtime?.callIndex;
      const branchSourceCallIndex = typeof rawBranchSourceCallIndex === 'number' && Number.isFinite(rawBranchSourceCallIndex)
        ? rawBranchSourceCallIndex
        : undefined;
      await fs.writeFile(branchHandoffPath, `${JSON.stringify({
        schemaVersion: CONTINUITY_PACKAGE_SCHEMA_VERSION,
        content: { seedMessages: [] },
        states: branchContinuity,
        identity: {
          sourceSessionId,
          mode: 'branch',
          ...(branchSourceCallIndex !== undefined ? { sourceCallIndex: branchSourceCallIndex } : {}),
        },
      }, null, 2)}\n`, 'utf8');
    }

    const branchSessionPath = getPrebuiltSessionFilePath(agentId, newSessionId);
    // 分支落盘走框架 FileSessionStore：2.2 编码（enrichedMessages 差量化等）+
    // 紧凑序列化 + 原子写，与 runtime 保存路径同一形状。
    await new FileSessionStore(path.dirname(branchSessionPath)).save(newSessionId, branchSnapshot);
    const branchStat = await fs.stat(branchSessionPath).catch(() => null);

    const sourceTitle = sourceRecord?.title || '';
    // 分支保留「（分支）」前缀（ADR-0041 决策 4），标题来源状态原样继承：
    // 来源是占位则分支仍是占位，来源是用户改名则分支同样受用户接管保护。
    const branchTitle = sourceTitle
      ? `（分支）${sourceTitle}`
      : `（分支）新对话 · ${createdAt.replace(/[TZ]/g, ' ').trim()}`;
    const branchTitleState = normalizeSessionTitleState(sourceRecord?.titleState)
      || SESSION_TITLE_STATE.AUTO;

    const branchRecord = {
      id: newSessionId,
      title: branchTitle,
      titleState: branchTitleState,
      featureName: sourceRecord?.featureName || '',
      agentName: sourceRecord?.agentName || '',
      taskTitle: sourceRecord?.taskTitle || '',
      taskType: sourceRecord?.taskType || '',
      goal: sourceRecord?.goal || '',
      constraints: sourceRecord?.constraints || '',
      expectedOutput: sourceRecord?.expectedOutput || '',
      targetFiles: sourceRecord?.targetFiles || '',
      referenceMaterials: sourceRecord?.referenceMaterials || '',
      formId: sourceRecord?.formId || '',
      openDirectory: await normalizePathCasing(sourceRecord?.openDirectory || ''),
      // 分支继承来源归属（ticket 042）：与 workspaceAgentId 同构，从来源索引
      // 复制，不受当前页面/工作空间选择影响；目录会话来源不带非空 projectId。
      ...(cleanSessionText(sourceRecord?.projectId)
        ? { projectId: cleanSessionText(sourceRecord.projectId) }
        : {}),
      // 工坊项目归属（ADR-0070 Q20）：分支是同一段创作的另一条线，归属随来源；
      // 直属来源不写该键——与 PH projectId 的条件写入同约定，不落空串。
      ...(cleanSessionText(sourceRecord?.workshopProjectId)
        ? { workshopProjectId: cleanSessionText(sourceRecord.workshopProjectId) }
        : {}),
      sessionType: sourceRecord?.sessionType || 'main',
      workspaceAgentId: sourceRecord?.workspaceAgentId || 'main',
      // 分支是独立对话：只继承运行模式与 Studio 绑定，不继承来源会话的接续关系或交接包。
      // 分支响应直接使用此记录，因此这里与索引提交使用同一套字段归一规则。
      metadata: normalizeSessionMetadata({
        runtimeMode: sourceRecord?.metadata?.runtimeMode,
        studioFeatureIds: sourceRecord?.metadata?.studioFeatureIds,
        branchSourceSessionId: sourceSessionId,
        branchCutMsgIndexEnd: cutMsgIndexEnd,
        // 仅指向本分支的注入文件（ADR-0034 §4.1），由首启 runtime 消费后删除。
        handoffPath: branchHandoffPath,
      }),
      // 派生展示字段由写入点同一步产出（ADR-0062 决策 3 主通道）：分支会话
      // 落盘时已知快照内容，无需等待对账即可满足记录契约。
      // 分支是新对话：没有摘要；模型沿用来源会话（分支继承其上下文，运行时
      // 下次保存时按当时的配置改写）。
      hasSummary: false,
      modelName: cleanSessionText(sourceRecord?.modelName),
      contextLength: Number.isFinite(sourceRecord?.contextLength) && sourceRecord.contextLength > 0
        ? sourceRecord.contextLength
        : null,
      compressRatio: Number.isFinite(sourceRecord?.compressRatio) && sourceRecord.compressRatio > 0
        ? sourceRecord.compressRatio
        : 80,
      ...buildDerivedDisplayFields(branchSnapshot, branchStat),
      createdAt,
      updatedAt: createdAt,
    };

    const nextIndex = await updateSessionIndex(agentId, (index) => {
      return {
        activeSessionId: newSessionId,
        sessions: [branchRecord, ...index.sessions.filter((s) => s.id !== newSessionId)],
      };
    });
    trace.mark('index_committed', { revision: nextIndex.revision });

    // 线程宿主（coder）：分支即新线程（不在原线程内分叉）。新会话成为
    // 一条独立线程的 root 与初始 head；非宿主工作空间 no-op，失败不阻断。
    const branchThread = await getThreadIntegration().onSessionCreated(agentId, branchRecord);

    // 服务端归档原会话（如果请求要求）。归档只动索引与记录，必须在响应前
    // 完成——响应契约包含 archive 结果。
    let branchArchived = false;
    let branchArchiveError = '';
    let branchArchiveResult = null;
    if (archiveOriginal) {
      try {
        branchArchiveResult = await archivePrebuiltSession(agentId, sourceSessionId, true, { includeSessions: false });
        branchArchived = true;
      } catch (err) {
        branchArchiveError = err instanceof Error ? err.message : String(err);
        console.error('[branch] failed to archive original session:', err);
      }
    }

    const finalRevision = branchArchiveResult?.revision || nextIndex.revision || 0;
    const deltaUpserts = [branchRecord];
    if (branchArchiveResult?.sessionDelta?.upsert?.[0]) {
      deltaUpserts.push(branchArchiveResult.sessionDelta.upsert[0]);
    }

    // runtime 启动转后台：add-session 在共享进程内要恢复全量上下文（MB 级快照
    // 解析 + 全量 push 到 viewer），真实会话下耗时数秒到数十秒。会话文件与索引
    // 已落盘，响应不应被它闸住——前端经侧栏 operation 占位呈现"启动中"，
    // runtime 就绪后由既有轮询（NavigationCore.waitForRuntimeReady）接管导航。
    const agent = await requirePrebuiltAgentForRuntime(agentId);
    void (async () => {
      try {
        await startManagedAgent(agent, newSessionId, { creationOperationId: trace.operationId });
        trace.mark('target_runtime_started');
        const connected = await waitForManagedRuntimeReady(agent.id, 10000, newSessionId);
        trace.mark(connected ? 'target_runtime_ready' : 'target_runtime_timeout');
      } catch (err) {
        console.error('[branch] background runtime start failed:', err);
        trace.mark('target_runtime_error', { error: err instanceof Error ? err.message : String(err) });
      }
    })();

    res.json({
      protocolVersion: 2,
      operationId: trace.operationId,
      revision: finalRevision,
      ok: true,
      newSessionId,
      branchTitle,
      keptMessages: branchMessages.length,
      totalMessages: rawMessages.length,
      agent: null,
      runtimeStart: 'async',
      threadId: branchThread?.threadId || null,
      sessionDelta: {
        revision: finalRevision,
        activeSessionId: newSessionId,
        upsert: deltaUpserts,
        remove: [],
      },
      archive: {
        requested: archiveOriginal,
        succeeded: archiveOriginal ? branchArchived : null,
        error: branchArchiveError || null,
      },
    });
    trace.mark('response_sent', { revision: finalRevision });

  } catch (error) {
    attachOperationMetadata(error, requestMetadata);
    trace.mark('failed', { errorCode: error?.code || 'branch_failed' });
    next(error);
  }
});

app.get('/protoclaw/session_summary', async (req, res, next) => {
  try {
    const agentId = req.query.agentId;
    const sessionId = req.query.sessionId;
    if (!agentId || !sessionId) {
      res.status(400).json({ error: 'agentId and sessionId are required' });
      return;
    }
    // ADR-0011：远程命名空间身份 → 转发远程同名摘要查询路由（裸 id，摘要的
    // 查找与读取全部发生在远程端）；本地身份走下方既有查询路径，行为字节级
    // 不动。GET 只读，无幂等闸。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        const params = new URLSearchParams({
          agentId: bareId(agentId),
          sessionId: bareId(sessionId),
        });
        return await forwardProtoclawRoute(res, hostTarget, `/protoclaw/session_summary?${params.toString()}`);
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }
    const handoff = await findSessionSummary(agentId, sessionId);
    if (!handoff) {
      res.status(404).json({ error: 'No summary found for this session' });
      return;
    }
    const handoffBookkeeping = readHandoffBookkeeping(handoff);
    res.json({
      sessionId,
      summaryText: handoff.content?.sourceSummary || handoffBookkeeping.summaryArtifact?.summaryText || '',
      sessionTitle: handoffBookkeeping.sessionTitle || '',
      importantFiles: handoff.content?.importantFiles || [],
      importantSkills: handoff.content?.importantSkills || [],
      createdAt: handoffBookkeeping.createdAt || null,
    });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/session_generate_summary', express.json(), async (req, res, next) => {
  try {
    const agentId = cleanSessionText(req.body?.agentId);
    const sessionId = cleanSessionText(req.body?.sessionId);
    if (!agentId || !sessionId) {
      res.status(400).json({ error: 'agentId and sessionId are required' });
      return;
    }
    // ADR-0011：远程命名空间身份 → 转发远程同名摘要生成路由（裸 id，LLM 调用
    // 与 handoff 落盘全部发生在远程端）；本地身份走下方既有生成路径，行为字节
    // 级不动。远程写强制幂等键（本地路径保持现状不强制）。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/session_generate_summary', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(agentId),
            sessionId: bareId(sessionId),
          },
        });
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }
    const force = !!req.body?.force;
    // T003：summary 只能作用于 Thread 当前 head；历史 Session 返回
    // stale_session（附 Thread ID 与当前 head），不静默改写目标。
    const transformTarget = await resolveTransformationTarget({
      agentId, sessionId, memberLookup: _memberLookup,
    });
    if (!transformTarget.ok && transformTarget.code === 'stale_session') {
      // 直接以 409 统一形状返回（不经全局错误处理器——那里会丢弃 target 附加块）。
      res.status(409).json({
        ok: false,
        code: 'stale_session',
        message: transformTarget.message,
        ..._targetShape(transformTarget),
      });
      return;
    }
    const existingSummary = await findSessionSummary(agentId, sessionId);
    if (existingSummary && !force) {
      await setSessionHasSummary(agentId, sessionId, true);
      res.json({ ok: true, alreadyExists: true });
      return;
    }
    if (existingSummary && force) {
      const handoffPath = await findSessionSummaryPath(agentId, sessionId);
      if (handoffPath) await fs.unlink(handoffPath).catch(e => console.warn(e));
      const remainingSummary = await findSessionSummary(agentId, sessionId);
      await setSessionHasSummary(agentId, sessionId, !!remainingSummary);
    }
    const agentRelativeDir = path.join('prebuilt-agents', 'official', agentId);

    console.log(`[generate_summary] in-process summary begin agent=${agentId} session=${sessionId}`);
    const result = await runInProcessSummary({
      agentRelativeDir,
      projectRoot: PROJECT_ROOT,
      agentId,
      sessionId,
      maxAttempts: 1,
      timeoutMs: SESSION_TRANSFORMATION_TIMEOUT_MS,
    });
    if (!result?.summaryText) {
      res.status(500).json({ error: 'In-process summary did not produce a valid summary' });
      return;
    }
    await exportProvidedSummaryHandoff({
      preferredAgentId: agentId,
      sessionId,
      summaryText: result.summaryText,
      importantFiles: result.importantFiles || [],
      importantSkills: result.importantSkills || [],
    });
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ═══ Block B: Token Count Refresh (extracted to session-token-refresh.js) ═══
setupTokenRefreshRoute(app, express);

// ═══ Block C (server.js L4048-4595) ═══
// ── Sessions ──────────────────────────────────────────────────────────────────

  // ── 创建就绪闸门与回滚（假成功修复）───────────────────────────────────
  // 冷 spawn 曾在进程拉起即返回 200：初始会话随后启动失败（模型解析失败、
  // 快照损坏拒绝 READY、进程崩溃）时，用户拿到"已创建但打不开"的死会话且
  // 无任何错误信号。现在 create 在响应前等待 runtime 记录落定；任何失败
  // （含共享进程 add-session 被拒）都整体回滚本次创建的会话并报错——200
  // 保持原语义：会话已创建且 runtime 已就绪。
  async function rollbackCreatedSession(agentId, sessionId) {
    const runtime = getAgentRuntime(agentId, sessionId);
    if (runtime && !runtime.stopped) {
      if (runtime.joinedExistingSharedProcess === true) {
        // 加入既有共享进程的记录：绝不杀共享进程（兄弟会话不受本次失败牵连）。
        // add-session 失败路径 runtime 侧已自清（newSession.remove + 退出
        // sessions 表），此处只收敛本侧记录。
        managedAgents.delete(runtime.key);
      } else if (isChildProcessRunning(runtime.process)) {
        // 冷 spawn 超时残留：杀掉未就绪进程并等待退出，exit 处理器负责
        // 记录收敛（stopped 标记先行，善后走"人为停止"分支）。冷 spawn 记录
        // 也带 processGroupKey（供后续会话共享复用），不能用它区分共享 join。
        runtime.stopped = true;
        runtime.process.kill('SIGTERM');
        await waitForProcessExit(runtime.process);
      }
    }
    // 新建宿主线程后若 runtime 身份采纳失败，线程和 Session 必须一起回滚；
    // 否则留下的 head 会继续接受无法被 fencing runtime 领取的命令。
    const createdThread = await getThreadIntegration()
      .findThreadBySession(agentId, sessionId).catch(() => null);
    if (createdThread && typeof threadDelete?.deleteThread === 'function') {
      try {
        const deleted = await threadDelete.deleteThread(createdThread.threadId, {
          forceWaitMs: 0,
          reason: 'session_creation_rollback',
        });
        if (deleted?.status !== 'complete') {
          console.error(`[create-rollback] new thread cleanup remains retryable (${createdThread.threadId}): ${deleted?.status || 'unknown'}`);
        }
        return;
      } catch (error) {
        console.error('[create-rollback] failed to delete new thread:', error?.message || error);
        return;
      }
    }
    try {
      await deletePrebuiltSession(agentId, sessionId, { includeSessions: false });
    } catch (error) {
      // 回滚失败不吞原始错误：记录现场即可（并发删除等场景下 404 属预期）。
      console.error(`[create-rollback] failed to delete session ${agentId}/${sessionId}:`, error?.message || error);
    }
  }

  app.post('/protoclaw/prebuilt_sessions', express.json(), async (req, res, next) => {
  const requestMetadata = readOperationMetadata(req);
  const trace = createOperationTrace({
    ...requestMetadata,
    operationId: requestMetadata.operationId,
    operation: 'create_session',
    agentId: req.body?.agentId,
  });
  trace.mark('server_received');
  try {
    const { agentId } = resolveAgentTarget(req.body);
    const isLocalRuntimeModeAgent = supportsSessionRuntimeMode(agentId) && resolveForwardHostTarget(agentId).scope !== 'remote';
    const sessionRuntimeMode = isLocalRuntimeModeAgent
      ? await resolveSessionRuntimeMode(agentId, req.body?.runtimeMode, {
        readPolicies: readWorkspaceResourcePolicies,
        allowPolicyDefault: Boolean(req.body?.sourceSessionId),
      })
      : undefined;
    // ADR-0011：远程命名空间身份 → 转发远程同名创建路由（裸 id，远程端启动
    // 自己的 runtime）；本地身份走下方既有创建路径，行为字节级不动。远程写
    // 强制幂等键（本地路径保持现状不强制）。
    try {
      const hostTarget = resolveForwardHostTarget(agentId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res, trace)) return;
        const {
          agentId: _agentId,
          ...createFields
        } = req.body || {};
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/prebuilt_sessions', {
          method: 'POST',
          body: { ...createFields, agentId: bareId(agentId) },
        });
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }
    const agent = await requireAgentLight(agentId);
    // sessionType 限定已知值：main 是用户会话缺省形态。coder 身份已升格为
    // 独立 APP（ADR-0025），不再经 sessionType 寻址，直接以 agentId=coder 创建。
    const requestedSessionType = cleanSessionText(req.body?.sessionType);
    if (requestedSessionType && requestedSessionType !== 'main') {
      res.status(400).json({ error: `unsupported sessionType: ${requestedSessionType}` });
      return;
    }
    // coder 是无人值守 APP，目录绑定错的代价是在错误的项目里施工：禁止裸
    // 创建——缺目录时 createPrebuiltSession 会回退到 workspace state 的最近
    // 目录（随上次目录切换/会话创建漂移，几乎必然绑错）。调度面（coder_shell
    // / claw CLI）必须显式指定已存在的绝对路径；successor 派生路径
    // （sourceSessionId 继承来源身份与目录）不受此闸门约束。
    if (agentId === 'coder' && !req.body?.sourceSessionId) {
      const rawDirectory = typeof req.body?.openDirectory === 'string' ? req.body.openDirectory.trim() : '';
      if (!rawDirectory) {
        res.status(400).json({
          error: 'coder 会话必须显式指定 openDirectory（目标工作目录），不接受目录回退默认'
            + '（缺省时会绑定到 workspace 最近目录，几乎必然绑错项目）。'
            + '调度面请用 coder_shell new-session <agentId> <目录> 或 claw sessions create --agent coder --dir <目录> 显式指定。',
        });
        return;
      }
      if (!path.isAbsolute(rawDirectory)) {
        res.status(400).json({ error: `openDirectory 必须是绝对路径: ${rawDirectory}` });
        return;
      }
      const directoryStat = await fs.stat(rawDirectory).catch(() => null);
      if (!directoryStat?.isDirectory()) {
        res.status(400).json({ error: `openDirectory 不存在或不是目录: ${rawDirectory}` });
        return;
      }
    }
    // 标题随创建写入（线程标题自动跟随 session.title），免去创建后单独 PUT；
    // 拒绝编码损坏的文本（原生 curl 按 ANSI 代码页转码的典型产物）。
    const requestedTitle = cleanSessionText(req.body?.title);
    if (containsReplacementChar(requestedTitle)) {
      res.status(400).json({ error: 'title 含无效编码字符（U+FFFD），通常由控制台代码页转码（如原生 curl）造成；请改用 claw CLI 传参' });
      return;
    }
    const session = await createPrebuiltSession(agent.id, {
      returnSummary: false,
      title: requestedTitle || undefined,
      sessionType: requestedSessionType || undefined,
      workspaceAgentId: req.body.workspaceAgentId,
      sourceSessionId: req.body.sourceSessionId,
      formId: req.body.formId,
      featureName: req.body.featureName,
      agentName: req.body.agentName,
      projectName: req.body.projectName,
      openDirectory: req.body.openDirectory,
      projectId: req.body.projectId,
      // 工坊项目归属（ADR-0070 Q20）：原样透传，接受面与校验（仅
      // creative-workshop、必须为字符串、ID 需在项目表里存在）由
      // createPrebuiltSession 统一决定——路由不复制一套归属规则。
      workshopProjectId: req.body.workshopProjectId,
      studioFeatureIds: req.body.studioFeatureIds,
      targetDir: req.body.targetDir,
      ...(sessionRuntimeMode ? { runtimeMode: sessionRuntimeMode } : {}),
    });
    // createPrebuiltSession 返回已提交的 index revision，避免重复读取全量索引。
    const committedRevision = Number(session.indexRevision) || 0;
    trace.mark('index_committed', { revision: committedRevision });
    let status;
    let createdThread = null;
    try {
      status = await startManagedAgent(agent, session.id, {
        creationOperationId: trace.operationId,
        ...(sessionRuntimeMode ? { runtimeMode: sessionRuntimeMode } : {}),
      });
      trace.mark('target_runtime_started');
      // 假成功修复：等待 runtime 记录落定再响应。冷 spawn 曾在此立即返回，
      // 后续启动失败表现为无错误信号的死会话；共享 join 路径本就同步等待
      // session-ready，此处对两种路径统一收口（rollbackCreatedSession 注释）。
      const settled = await waitForCreatedRuntimeSettled(agent.id, session.id, runtimeReadyWaitMs ?? RUNTIME_READY_WAIT_MS);
      trace.mark(settled.ok
        ? 'target_runtime_ready'
        : (settled.timedOut ? 'target_runtime_timeout' : 'target_runtime_failed'));
      if (!settled.ok) {
        const tail = String(settled.runtime?.process?.getOutputTail?.() || '').trim();
        const reason = settled.timedOut
          ? `runtime ${runtimeReadyWaitMs ?? RUNTIME_READY_WAIT_MS}ms 内未就绪`
          : 'runtime 启动失败（进程已提前退出）';
        throw Object.assign(
          new Error(`${reason}，本次创建已回滚${tail ? `。runtime 输出尾部:\n${tail.slice(-1200)}` : ''}`),
          { statusCode: 502, code: settled.timedOut ? 'runtime_start_timeout' : 'runtime_start_failed' },
        );
      }
      // 就绪后重读状态：viewerAgentId 等字段此刻才完整。
      status = buildStatus(agent.id, session.id);
      // 线程锚定在 runtime 就绪后进行；onSessionCreated 同步采纳线程身份，
      // 失败进入本事务的完整回滚，不向调用方返回一个收不到输入的死线程。
      createdThread = await getThreadIntegration().onSessionCreated(agent.id, session);
    } catch (error) {
      // 索引已为本次请求提交：此后任何失败（add-session 被拒 / runtime 未就绪
      // 或退出）都意味着会话不可用——整体回滚后原样上抛，不给用户留死会话。
      trace.mark('create_rolled_back', { errorCode: error?.code || 'unknown' });
      await rollbackCreatedSession(agent.id, session.id);
      throw error;
    }
    // 线程宿主工作空间（coder）：新会话自动成为一条新线程的初始 head。
    // 线程锚定与 runtime 身份注册均已确认后才返回 threadId。
    res.json({
      protocolVersion: 2,
      operationId: trace.operationId,
      revision: committedRevision,
      // threadId 放在 session 全量对象之前：调用方截断输出（head -c 等）时
      // 调度句柄仍然可见，不需要再从 threads list 反查。
      threadId: createdThread?.threadId || null,
      session,
      sessionDelta: {
        revision: committedRevision,
        activeSessionId: session.id,
        upsert: [session],
        remove: [],
      },
      status,
      targetSessionId: session.id,
      targetStatus: status,
      agent: null,
    });
    trace.mark('response_sent');
  } catch (error) {
    attachOperationMetadata(error, requestMetadata);
    trace.mark('failed', { errorCode: error?.code || 'create_failed' });
    next(error);
  }
});

app.put('/protoclaw/prebuilt_sessions/:sessionId/title', express.json(), async (req, res, next) => {
  try {
    const { agentId, title } = req.body || {};
    const sessionId = req.params.sessionId;

    if (!agentId || typeof agentId !== 'string') {
      return res.status(400).json({ error: 'agentId is required' });
    }
    if (!sessionId || typeof sessionId !== 'string') {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    if (!title || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: 'title is required and must be non-empty' });
    }
    // ADR-0011：远程命名空间身份 → 转发远程同名改名路由（裸 id，远程端做
    // 自己的索引更新）；本地身份走标题能力的直接写入。远程写强制幂等键
    // （本地路径保持现状不强制）。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res)) return;
        return await forwardProtoclawRoute(
          res,
          hostTarget,
          `/protoclaw/prebuilt_sessions/${encodeURIComponent(bareId(sessionId))}/title`,
          {
            method: 'PUT',
            body: { agentId: bareId(agentId), title: title.trim() },
          },
        );
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }

    // 本端点语义是用户手动改名，因此写入来源为用户（titleState=user），
    // 同时也允许覆盖自己——用户改名不受自动生成那层接管保护阻挡。
    const result = await getSessionTitleService().writeSessionTitle({
      agentId,
      sessionId,
      title,
      source: TITLE_SOURCE.USER,
      allowUserOverride: true,
    });

    if (!result.ok) {
      if (result.reason === 'session_not_found') {
        return res.status(404).json({ error: 'Session not found' });
      }
      return res.status(400).json({ error: result.reason });
    }

    const updatedIndex = await readSessionIndex(agentId);
    const updatedSession = updatedIndex.sessions.find((session) => session.id === sessionId) || null;
    res.json({
      protocolVersion: 2,
      ok: true,
      sessionId,
      title: result.title,
      revision: Number(updatedIndex.revision) || 0,
      sessionDelta: {
        revision: Number(updatedIndex.revision) || 0,
        activeSessionId: updatedIndex.activeSessionId,
        upsert: updatedSession ? [updatedSession] : [],
        remove: [],
      },
    });
  } catch (error) {
    next(error);
  }
});


app.post('/protoclaw/prebuilt_sessions/:sessionId/studio_feature_binding', express.json(), async (req, res, next) => {
  try {
    const agentId = cleanSessionText(req.body?.agentId);
    const featureIds = Array.isArray(req.body?.featureIds) ? req.body.featureIds : null;
    const sessionId = cleanSessionText(req.params.sessionId);
    if (!agentId) {
      return res.status(400).json({ error: 'agentId is required' });
    }
    if (!sessionId) {
      return res.status(400).json({ error: 'sessionId is required' });
    }
    const ids = cleanStudioFeatureIds(featureIds);
    if (ids.length === 0) {
      return res.status(400).json({ error: 'featureIds must be a non-empty array of non-empty strings' });
    }
    const updatedIndex = await updateSessionIndex(agentId, (index) => {
      const record = index.sessions.find(s => s.id === sessionId);
      if (!record) {
        throw Object.assign(new Error('Session not found'), { statusCode: 404 });
      }
      const existing = Array.isArray(record.metadata?.studioFeatureIds) ? record.metadata.studioFeatureIds : [];
      // 行是冻结的浅拷贝：改一行必须新建行对象（metadata 同理，不得原地改）。
      return {
        ...index,
        sessions: index.sessions.map((s) => (s.id === sessionId ? {
          ...s,
          metadata: {
            ...(s.metadata || {}),
            studioFeatureIds: cleanStudioFeatureIds([...existing, ...ids]),
          },
          updatedAt: new Date().toISOString(),
        } : s)),
      };
    });
    const updatedSession = updatedIndex.sessions.find(s => s.id === sessionId) || null;
    res.json({
      protocolVersion: 2,
      ok: true,
      sessionId,
      studioFeatureIds: updatedSession?.metadata?.studioFeatureIds || [],
      revision: Number(updatedIndex.revision) || 0,
    });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/generate_session_title', express.json(), async (req, res, next) => {
  try {
    const agentId = cleanSessionText(req.body?.agentId);
    const sessionId = cleanSessionText(req.body?.sessionId);
    if (!agentId || !sessionId) {
      return res.status(400).json({ error: 'agentId and sessionId are required' });
    }
    // ADR-0011：远程命名空间身份 → 转发远程同名 AI 标题路由（裸 id，LLM 调用
    // 与索引更新都发生在远程端，用远程模型配置）；本地身份走下方能力层。
    // 远程写强制幂等键。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/generate_session_title', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(agentId),
            sessionId: bareId(sessionId),
          },
        });
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }

    const ownerAgentId = await resolvePrebuiltSessionOwner(sessionId, agentId);
    if (!ownerAgentId) {
      return res.status(404).json({ error: 'Session not found' });
    }

    // 生成策略来自调用方（ADR-0041 决策 3）：提示词追加规则、模型角色、上下文
    // 范围都在 req.body.params 里，缺省值等于改造前的硬编码行为。
    const result = await getSessionTitleService().generateSessionTitle({
      agentId: ownerAgentId,
      sessionId,
      params: req.body?.params,
      allowUserOverride: req.body?.allowUserOverride === true,
    });

    if (!result.ok) {
      if (result.reason === 'session_not_found') {
        return res.status(404).json({ error: 'Session not found' });
      }
      if (result.reason === 'Session file not yet written to disk') {
        return res.status(404).json({ error: result.reason });
      }
      if (result.reason === 'Agent directory not resolved') {
        return res.status(500).json({ error: result.reason });
      }
      return res.status(500).json({ error: result.reason });
    }

    // 被用户接管挡下时是"主动跳过"而非失败：报 skipped 并回报实际生效标题，
    // 前端不会乐观写入一个没保存的值。
    if (result.skipped) {
      return res.json({
        protocolVersion: 2,
        ok: true,
        skipped: result.skipped,
        sessionId,
        title: result.title,
      });
    }

    const updatedIndex = await readSessionIndex(ownerAgentId);
    const updatedSession = updatedIndex.sessions.find((session) => session.id === sessionId) || null;
    res.json({
      protocolVersion: 2,
      ok: true,
      sessionId,
      title: result.title,
      titleUnchanged: result.changed === false,
      revision: Number(updatedIndex.revision) || 0,
      sessionDelta: {
        revision: Number(updatedIndex.revision) || 0,
        activeSessionId: updatedIndex.activeSessionId,
        upsert: updatedSession ? [updatedSession] : [],
        remove: [],
      },
    });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/generate_recap', express.json(), async (req, res, next) => {
  try {
    const agentId = cleanSessionText(req.body?.agentId);
    const sessionId = cleanSessionText(req.body?.sessionId);
    if (!agentId || !sessionId) {
      return res.status(400).json({ error: 'agentId and sessionId are required' });
    }
    // ADR-0011：远程命名空间身份 → 转发远程同名 AI recap 路由（裸 id，LLM
    // 调用发生在远程端）；本地身份走下方既有 recap mirror 路径，行为字节级
    // 不动。远程写强制幂等键。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/generate_recap', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(agentId),
            sessionId: bareId(sessionId),
          },
        });
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }

    const ownerAgentId = await resolvePrebuiltSessionOwner(sessionId, agentId);
    if (!ownerAgentId) {
      return res.status(404).json({ error: 'Session not found' });
    }

    const agent = await requirePrebuiltAgentForRuntime(ownerAgentId);
    const agentRelativeDir = agent.relativeDir;
    if (!agentRelativeDir) {
      return res.status(500).json({ error: 'Agent directory not resolved' });
    }

    const recapMirrorScript = path.join(PROJECT_ROOT, 'scripts', 'run-recap-mirror.js');
    const resultDir = path.join(os.tmpdir(), `recap-mirror-${Date.now()}-${randomUUID().slice(0, 8)}`);
    const resultPath = path.join(resultDir, 'result.json');
    await fs.mkdir(resultDir, { recursive: true });

    const child = spawn(process.execPath, [recapMirrorScript, agentRelativeDir, ownerAgentId, sessionId, JSON.stringify({ maxAttempts: 1 }), resultPath], {
      cwd: __dirname,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...childProcessEnv(), PROTOCLAW_INTERNAL_TOKEN: getInternalAuthToken() },
    });

    let stderr = '';
    const timeoutMs = MIRROR_SCRIPT_TIMEOUT_MS;
    let timedOut = false;
    let exitCode = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, timeoutMs);

    child.stderr.on('data', (chunk) => {
      const text = String(chunk);
      stderr += text;
      for (const line of text.split('\n')) {
        if (line.trim()) console.log(`[recap-mirror] ${line.trimEnd()}`);
      }
    });

    await new Promise((resolve, reject) => {
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        exitCode = code;
        resolve();
      });
    });

    // 成败以落盘的 result.json 为准，与 generate_session_title 同理：
    // Windows 上退出码非零可能只是退出阶段的 libuv fail-fast，结果文件
    // 已在此之前同步写盘。
    let result;
    try {
      const raw = await fs.readFile(resultPath, 'utf8');
      result = JSON.parse(raw.trim());
    } catch {
      if (timedOut) {
        throw new Error(`Recap generation timed out after ${timeoutMs}ms${stderr.trim() ? `\n${stderr.trim()}` : ''}`);
      }
      throw new Error(stderr.trim() || `run-recap-mirror exited with code ${exitCode}`);
    } finally {
      await fs.rm(resultDir, { recursive: true, force: true }).catch(e => console.warn(e));
    }

    const recap = typeof result?.recap === 'string' ? result.recap.trim() : '';
    if (!recap) {
      return res.status(500).json({ error: 'Recap generation returned empty result' });
    }

    res.json({ ok: true, sessionId, recap });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/context_handoffs/export', express.json(), async (req, res, next) => {
  try {
    const { agentId: preferredAgentId, sessionId } = resolveSessionTarget(req.body);
    const result = await exportContextHandoffForSession(sessionId, preferredAgentId, req.body?.policy || {});
    res.json(result);
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/context_handoffs/compacted_resume', express.json(), async (req, res, next) => {
  try {
    const handoffId = cleanSessionText(req.body?.handoffId);
    const handoffPath = cleanSessionText(req.body?.handoffPath);
    if (!handoffId && !handoffPath) {
      res.status(400).json({ error: 'handoffId or handoffPath is required' });
      return;
    }

    // ADR-0011：远程命名空间身份 → 转发远程同名压缩产物续聊路由（裸 id，
    // handoff 查找、新会话创建与续聊启动全部发生在远程端）；本地身份走下方
    // 既有路径，行为字节级不动。远程写强制幂等键。
    // 注意：handoffPath 是远程端磁盘路径，不能被本地路径解析误用——远程分支
    // 必须在 createCompactedResumeFromHandoff 之前短路。
    try {
      const hostTarget = resolveForwardHostTarget(req.body?.agentId, handoffId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res)) return;
        const forwardedBody = {
          ...(req.body || {}),
          agentId: bareId(req.body?.agentId || ''),
        };
        if (handoffId) forwardedBody.handoffId = bareId(handoffId);
        if (handoffPath) forwardedBody.handoffPath = handoffPath;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/context_handoffs/compacted_resume', {
          method: 'POST',
          body: forwardedBody,
        });
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }

    // A handoff path carries its own source identity. Handoff-id lookup is
    // still explicitly scoped by agentId; page focus is never consulted.
    const preferredAgentId = resolveAgentTarget(req.body).agentId;
    const archiveOriginal = req.body?.archiveOriginal === true;
    const result = await createCompactedResumeFromHandoff({
      preferredAgentId,
      handoffId,
      handoffPath,
      goal: cleanSessionText(req.body?.goal),
      startRuntime: req.body?.startRuntime !== false,
    });

    // 服务端归档原会话
    let didArchive = false;
    let archiveError = '';
    if (archiveOriginal && result?.handoff?.identity?.sourceSessionId) {
      const archiveAgentId = preferredAgentId || result.handoff.bookkeeping?.sourceAgentId;
      if (archiveAgentId) {
        try {
          await archivePrebuiltSession(archiveAgentId, result.handoff.identity.sourceSessionId, true);
          didArchive = true;
        } catch (err) {
          archiveError = err instanceof Error ? err.message : String(err);
          console.error('[compacted_resume] failed to archive original session:', err);
        }
      }
    }

    res.json({
      ...result,
      archive: {
        requested: archiveOriginal,
        succeeded: archiveOriginal ? didArchive : null,
        error: archiveError || null,
      },
    });

  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/context_handoffs/compact_and_resume', express.json(), async (req, res, next) => {
  const target = (() => {
    try {
      return resolveSessionTarget({ agentId: req.body?.agentId, sessionId: req.body?.sessionId });
    } catch (error) {
      return { error };
    }
  })();
  if (target.error) {
    res.status(target.error.status || 400).json({ error: target.error.message, code: target.error.code });
    return;
  }
  const requestMetadata = readOperationMetadata(req);
  const trace = createOperationTrace({
    ...requestMetadata,
    operationId: requestMetadata.operationId,
    operation: req.body?.reason === 'trim' ? 'trim_session' : 'compact_session',
    agentId: req.body?.agentId,
    sessionId: req.body?.sessionId,
  });
  trace.mark('server_received');
  let onClientClosed = null;
  let admittedByThisRequest = false;
  try {
    const { agentId: preferredAgentId, sessionId } = target;

    // ADR-0011：远程命名空间身份 → 转发远程同名压缩续聊路由（裸 id，压缩、
    // 新会话创建与激活全部发生在远程端）；本地身份走下方既有路径，行为字节级
    // 不动。远程写强制幂等键（本地路径保持现状不强制）。
    try {
      const hostTarget = resolveForwardHostTarget(preferredAgentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res, trace)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/context_handoffs/compact_and_resume', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(preferredAgentId),
            sessionId: bareId(sessionId),
          },
        });
      }
    } catch (error) {
      attachOperationMetadata(error, requestMetadata);
      trace.mark('failed', { errorCode: error?.code || 'compact_failed' });
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error, requestMetadata));
    }

    // T003：上下文变换只能作用于 Thread 当前 head。目标是 Thread 历史 Session 时
    // 返回明确的 stale_session 过期目标错误（附 Thread ID 与当前 head），不静默
    // 改写成 head、不启动接力。非 Thread Session（standalone）保持原 Session 语义。
    trace.mark('transformation_target_resolution_started');
    const transformTarget = await resolveTransformationTarget({
      agentId: preferredAgentId,
      sessionId,
      memberLookup: _memberLookup,
    });
    trace.mark('transformation_target_resolution_completed', {
      targetType: transformTarget?.type || '',
      targetCode: transformTarget?.code || '',
    });
    if (!transformTarget.ok && transformTarget.code === 'stale_session') {
      // 直接以 409 统一形状返回（不经全局错误处理器——那里会丢弃 target 附加块）：
      // 调用方拿到 Thread ID 与当前 head，可据此重定向到当前 head 发起变换。
      trace.mark('failed', { errorCode: 'stale_session' });
      res.status(409).json({
        ok: false,
        code: 'stale_session',
        message: transformTarget.message,
        ..._targetShape(transformTarget),
        operationId: trace.operationId,
      });
      return;
    }

    const detached = req.body?.detached !== false;
    const policy = req.body?.policy || {};
    const archiveOriginal = req.body?.archiveOriginal === true;
    const lineageReason = req.body?.reason === 'trim' ? 'trim' : 'summary';
    const appendSummary = req.body?.appendSummary === true;
    const requestAbortController = detached ? null : new AbortController();
    onClientClosed = requestAbortController
      ? () => {
          if (!res.writableEnded) {
            requestAbortController.abort(new Error('Compacted resume request was aborted by the client'));
          }
        }
      : null;
    if (onClientClosed) {
      req.once('aborted', onClientClosed);
      res.once('close', onClientClosed);
    }
    console.log(`[compact_and_resume] requested agent=${preferredAgentId || '(auto)'} session=${sessionId} detached=${detached} archive=${archiveOriginal} reason=${lineageReason} appendSummary=${appendSummary}`);

    // 线程交接意图（线程宿主）：接力期间 inbox 指令保持 pending，不被
    // 投向即将退役的旧 head。公共入口一处标记，detached / 同步分支共用；
    // 提交点（thread-succession）推进 head 时原子清除。非线程宿主 no-op。
    // 挡板写入失败即中断：放行会让交接窗口内的新指令直投即将退役的旧
    // head 并随其退役丢失——显式失败优于静默丢失。
    // seedContinuation=false：手动接续（右键精简/摘要、slash /trim /summary、
    // 精简页提交）不播种接续恢复指令——变换完成、head 推进后停在精简
    // 产物上，不自动启动新一轮；自动接续（context guard → thread-rotation）
    // 才需要恢复指令驱动无人值守续跑。接续期间的 Inbox 暂存投递不受影响。
    trace.mark('thread_succession_gate_started');
    const successionBegun = await getThreadIntegration().beginSessionSuccession({
      agentId: preferredAgentId,
      sessionId,
      reason: lineageReason,
      seedContinuation: false,
      operationId: trace.operationId,
    });
    trace.mark('thread_succession_gate_completed', {
      applied: successionBegun?.applied === true,
      gateReason: successionBegun?.reason || '',
    });
    admittedByThisRequest = successionBegun.applied === true;
    if (isSuccessionGateFailure(successionBegun)) {
      const error = new Error(`Thread handoff gate write failed for session=${sessionId}: ${successionBegun.error || 'unknown error'}`);
      error.code = successionBegun.code || 'thread_handoff_gate_failed';
      error.status = successionBegun.status || 500;
      throw error;
    }

    // K14：线程历史棒次会话不是合法的 compact 源——begin/apply 对非 head
    // 全部静默 no-op，会产生线程无感知的孤儿 successor。入口显式拒绝，
    // 引导切到当前 head。
    trace.mark('thread_head_validation_started');
    const memberThread = await getThreadIntegration().findThreadBySession(preferredAgentId, sessionId);
    trace.mark('thread_head_validation_completed', {
      threadFound: Boolean(memberThread),
      isHead: !memberThread || memberThread.headSessionId === sessionId,
    });
    if (memberThread && memberThread.headSessionId !== sessionId) {
      const error = new Error(`Session ${sessionId} is a historical thread generation; open the current head session to compact`);
      error.code = 'session_not_head';
      error.status = 409;
      throw error;
    }

    // R8：线程域手动接力同样退役旧 head runtime——export 镜像读 session
    // 文件，不先 stop/flush 会基于过期快照生成失真摘要，successor 接线也
    // 不该与旧 runtime 并存。只在挡板立起后执行（纯 session 的手动 compact
    // 不得被动停 runtime）；失败必须阻断，不能读取未确认的源快照。
    if (successionBegun.applied) {
      trace.mark('source_runtime_retirement_started');
      await stopManagedAgent(preferredAgentId, sessionId, { operationTrace: trace });
      trace.mark('source_runtime_retirement_completed');
    }

    if (detached) {
      const jobId = `compact-resume-${Date.now()}-${randomUUID().slice(0, 8)}`;
      setTimeout(() => {
        compactAndResumeCurrentSession({
          preferredAgentId,
          sessionId,
          policy,
          startRuntime: req.body?.startRuntime !== false,
          appendSummary,
          trace,
        }).then(async (result) => {
          trace.mark('resume_completed', {
            targetSessionId: result?.session?.id || '',
            jobId,
          });
          console.log(`[compact_and_resume] job ${jobId} completed for session=${sessionId} newSession=${result?.session?.id || 'unknown'}`);
          // 线程接力（coder 宿主）：共享提交点（thread-succession）——
          // successor READY 且身份一致才推进 head + 投递暂存指令（no-op for
          // others）；未 READY / 身份失败记录阶段与原因，旧 head 保持有效。
          const commit = threadSuccession
            ? await threadSuccession.commitSuccession({
              agentId: preferredAgentId,
              fromSessionId: sessionId,
              toSessionId: result?.session?.id,
              reason: lineageReason,
              successorReady: result?.agent != null,
              // 手动接续免播（与 begin 的 seedContinuation=false 对称，
              // ADR-0047 阶段 2b）：unresolved 不追加通知指令，经 API 面可见
              seedContinuation: false,
            })
            : await getThreadIntegration().applySessionSuccession({
              agentId: preferredAgentId,
              fromSessionId: sessionId,
              toSessionId: result?.session?.id,
              reason: lineageReason,
              seedContinuation: false,
            });
          if (!commit.applied && !['no_thread_for_session', 'thread_not_found', 'invalid_succession'].includes(commit.reason)) {
            console.warn(`[compact_and_resume] job ${jobId} thread succession not committed for session=${sessionId}: ${commit.reason} (${commit.stage || ''})`);
          }
          // R8：推进失败（applied=false + handoff_failed）时线程仍指向原会话，
          // 归档会挖掉线程的 head——跳过归档。
          const successionBlocked = commit?.applied === false
            && commit?.reason === 'handoff_failed';
          // 服务端归档原会话
          if (archiveOriginal && preferredAgentId && !successionBlocked) {
            try {
              await archivePrebuiltSession(preferredAgentId, sessionId, true, { includeSessions: false });
            } catch (err) {
              console.error('[compact_and_resume] failed to archive original session:', err);
            }
          }
        }).catch(async (error) => {
          console.error(`[compact_and_resume] job ${jobId} failed for session=${sessionId}:`, error);
          trace.mark('failed', {
            errorCode: error?.code || 'compact_failed',
            errorMessage: error instanceof Error ? error.message : String(error),
            jobId,
          });
          // T002：detached 生成失败也要收敛线程交接——记录失败阶段（错误
          // code，生成阶段缺省 compact_or_successor）+ 收敛挡板；旧 head
          // 保持有效。共享提交点缺席时走 integration 兜底（K3 守卫下对
          // 未立挡板场景 no-op）。非线程宿主 no-op。
          const failureDetail = error instanceof Error ? error.message : String(error);
          if (threadSuccession && typeof threadSuccession.failSuccession === 'function') {
            threadSuccession.failSuccession({
              agentId: preferredAgentId,
              fromSessionId: sessionId,
              reason: 'compact_failed',
              stage: error?.code || 'compact_or_successor',
              error: failureDetail,
            }).catch((failure) => {
              console.error('[compact_and_resume] failed to persist succession failure:', failure?.message || failure);
            });
          } else {
            await getThreadIntegration().failSessionSuccession({
              agentId: preferredAgentId,
              sessionId,
              reason: 'compact_failed',
              stage: error?.code || 'compact_or_successor',
              error: failureDetail,
            }).catch((failure) => {
              console.error('[compact_and_resume] failed to persist rotation_failed:', failure?.message || failure);
            });
          }
        });
      }, 10);

      res.json({
        protocolVersion: 2,
        operationId: trace.operationId,
        scheduled: true,
        jobId,
        sessionId,
        agentId: preferredAgentId || null,
      });
      trace.mark('response_sent');
      return;
    }

    const result = await compactAndResumeCurrentSession({
      signal: requestAbortController?.signal || null,
      preferredAgentId,
      sessionId,
      policy,
      startRuntime: req.body?.startRuntime !== false,
      appendSummary,
      trace,
    });
    trace.mark('resume_completed', { targetSessionId: result?.session?.id || '' });
    console.log(`[compact_and_resume] completed session=${sessionId} newSession=${result?.session?.id || 'unknown'}`);

    // 线程接力（coder 宿主）：共享提交点（thread-succession）——successor
    // READY 且身份一致才推进 head + 投递暂存指令（no-op for others）；
    // 未 READY / 身份失败记录阶段与原因，旧 head 保持有效。放在响应前：
    // 前端拿到响应即导航到新会话并刷新线程状态，需保证 head 已推进（或
    // 失败已收敛），避免徽标短暂指向旧会话。
    const successionOutcome = threadSuccession
      ? await threadSuccession.commitSuccession({
        agentId: preferredAgentId,
        fromSessionId: sessionId,
        toSessionId: result?.session?.id,
        reason: lineageReason,
        successorReady: result?.agent != null,
        // 手动接续免播（与 begin 的 seedContinuation=false 对称，
        // ADR-0047 阶段 2b）：unresolved 不追加通知指令，经 API 面可见
        seedContinuation: false,
      })
      : await getThreadIntegration().applySessionSuccession({
        agentId: preferredAgentId,
        fromSessionId: sessionId,
        toSessionId: result?.session?.id,
        reason: lineageReason,
        seedContinuation: false,
      });
    // R8：推进失败（applied=false + handoff_failed）时线程仍指向原会话，
    // 归档会挖掉线程的 head——跳过归档并写明原因。
    const successionBlocked = successionOutcome?.applied === false
      && successionOutcome?.reason === 'handoff_failed';

    // 服务端归档原会话
    let didArchive = false;
    let archiveError = '';
    let archiveResult = null;
    if (archiveOriginal && preferredAgentId) {
      if (successionBlocked) {
        archiveError = 'thread succession failed; archive skipped to keep the thread head';
        console.warn(`[compact_and_resume] skipping archive for session=${sessionId}: ${archiveError}`);
      } else {
        try {
          archiveResult = await archivePrebuiltSession(preferredAgentId, sessionId, true, { includeSessions: false });
          didArchive = true;
        } catch (err) {
          archiveError = err instanceof Error ? err.message : String(err);
          console.error('[compact_and_resume] failed to archive original session:', err);
        }
      }
    }

    const finalIndex = preferredAgentId ? await readSessionIndex(preferredAgentId) : null;
    const targetSessionId = cleanSessionText(result?.session?.id);
    const deltaIds = new Set([targetSessionId, archiveOriginal ? sessionId : ''].filter(Boolean));
    const deltaUpserts = Array.isArray(finalIndex?.sessions)
      ? finalIndex.sessions.filter((session) => deltaIds.has(session.id))
      : (result?.session ? [result.session] : []);
    const finalRevision = archiveResult?.revision || finalIndex?.revision || 0;

    res.json({
      protocolVersion: 2,
      operationId: trace.operationId,
      revision: finalRevision,
      ...result,
      threadSuccession: successionOutcome,
      sessionDelta: {
        revision: finalRevision,
        activeSessionId: finalIndex?.activeSessionId || targetSessionId || null,
        upsert: deltaUpserts,
        remove: [],
      },
      archive: {
        requested: archiveOriginal,
        succeeded: archiveOriginal ? didArchive : null,
        error: archiveError || null,
      },
    });
    trace.mark('response_sent', { revision: finalRevision });

  } catch (error) {
    attachOperationMetadata(error, requestMetadata);
    trace.mark('failed', {
      errorCode: error?.code || 'compact_failed',
      errorMessage: error instanceof Error ? error.message : String(error),
    });
    // T002：生成阶段抛错（handoff 导出 / successor 创建失败）且挡板已写入时
    // 收敛交接——记录失败阶段 + 清除挡板，旧 head 保持有效。failSuccession
    // 底层即 integration 的 failSessionSuccession，此处直接走 integration
    // 兜底：K3 守卫对未立挡板场景 no-op；target 在 try 外声明，catch 内
    // 不引用 try 作用域标识。detached 分支的生成失败在各自 catch 内收敛。
    if (admittedByThisRequest) {
      await getThreadIntegration().failSessionSuccession({
        agentId: target.agentId,
        sessionId: target.sessionId,
        reason: 'compact_failed',
        stage: error?.code || 'compact_or_successor',
        error: error instanceof Error ? error.message : String(error),
      }).catch((failure) => {
        console.error('[compact_and_resume] failed to persist rotation_failed:', failure?.message || failure);
      });
    }
    next(error);
  } finally {
    if (onClientClosed) {
      req.off('aborted', onClientClosed);
      res.off('close', onClientClosed);
    }
  }
});

app.post('/protoclaw/prebuilt_sessions/activate', express.json(), async (req, res, next) => {
  const requestMetadata = readOperationMetadata(req);
  const trace = createOperationTrace({
    ...requestMetadata,
    operationId: requestMetadata.operationId,
    operation: 'activate_session',
    agentId: req.body?.agentId,
    sessionId: req.body?.sessionId,
  });
  trace.mark('server_received');
  try {
    const { agentId, sessionId } = resolveSessionTarget(req.body);
    // ADR-0011：远程命名空间身份 → 转发远程同名 activate 路由（裸 id，远程端
    // startManagedAgent 启动 runtime，经 Phase 1.5 投影自动回到本地侧栏）；
    // 本地身份走下方既有激活路径，行为字节级不动。远程写强制幂等键。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res, trace)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/prebuilt_sessions/activate', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(agentId),
            sessionId: bareId(sessionId),
          },
        });
      }
    } catch (error) {
      attachOperationMetadata(error, requestMetadata);
      trace.mark('failed', { errorCode: error?.code || 'activate_failed' });
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error, requestMetadata));
    }
    const agent = await requireAgentLight(agentId);
    // T003：历史 Session 的 activate 只允许浏览 / 挂载视角，不改变 head。
    // 解析目标归属：Thread 成员时附统一目标形状（实际对象 = Thread）；
    // 历史成员标记 browseOnly=true——挂载运行以便只读查看，但绝不推进
    // Thread head（head 只由上下文变换的接力提交点推进，见 thread-succession）。
    const activateTarget = await resolveLifecycleTarget({
      agentId: agent.id,
      sessionId,
      memberLookup: _memberLookup,
    });
    // 接续挡板窗口：head runtime 生命周期由接续流程独占管理，activate
    //（挂载入口）不得给退役中的 head 启动 runtime（与 rotation 竞态）。
    // 拒绝并携带当前 head——前端据此挂线程等待视图，接续完成后接上。
    if (isHandoffBarrierActive(activateTarget)) {
      return res.status(409).json({
        ok: false,
        code: 'thread_handoff_in_progress',
        message: `Thread ${activateTarget.threadId} 正在接续（head 将换到 successor），挂载已拒绝`,
        ..._targetShape(activateTarget),
      });
    }
    const browseOnly = activateTarget.ok && isBrowseOnlyMount(activateTarget);
    const session = await activatePrebuiltSession(agent.id, sessionId, { returnSummary: false });
    // activatePrebuiltSession 透传 commit 后的 index revision（无实际变更时为
    // 当前 revision），免去紧随其后的 readSessionIndex 全量读取。activeSessionId
    // 由 activate 语义确定为 session.id。
    const committedRevision = Number.isFinite(Number(session.indexRevision))
      ? Number(session.indexRevision)
      : Number((await readSessionIndex(agent.id)).revision) || 0;
    trace.mark('index_committed', { revision: committedRevision });
    const status = await startManagedAgent(agent, session.id);
    trace.mark('target_runtime_started');
    consumeRecoverySession(agent.id, session.id);
    res.json({
      protocolVersion: 2,
      operationId: trace.operationId,
      revision: committedRevision,
      session,
      sessionDelta: {
        revision: committedRevision,
        activeSessionId: session.id,
        upsert: [session],
        remove: [],
      },
      status,
      targetSessionId: session.id,
      targetStatus: status,
      agent: null,
      browseOnly: browseOnly || null,
      ..._targetShape(activateTarget),
    });
    trace.mark('response_sent');
  } catch (error) {
    attachOperationMetadata(error, requestMetadata);
    trace.mark('failed', { errorCode: error?.code || 'activate_failed' });
    next(error);
  }
});

// 会话消息只读出口（挡板窗口消费主场景）：activate 挡板（thread_handoff_
// in_progress）期间两代 runtime 都不可用，前端接续等待表面从本端点读取
// 上一棒会话文件的消息（runtime.context.messages 与 viewer /messages 同源
// 同形——框架 Context 的活消息数组，rollback 尾部在独立 tombstones 归档，
// 不在 messages 内），挡板期间可见上一棒完整对话。纯文件读取：不启动
// runtime、不改 head、不写任何状态。
app.get('/protoclaw/prebuilt_sessions/session_messages', async (req, res, next) => {
  try {
    const agentId = cleanSessionText(req.query?.agentId);
    const sessionId = cleanSessionText(req.query?.sessionId);
    if (!agentId || !sessionId) {
      return res.status(400).json({ ok: false, error: 'agentId and sessionId are required' });
    }
    const agent = await requireAgentLight(agentId);
    const snapshot = await readSessionSnapshotForContinuity(agent.id, sessionId);
    const context = snapshot?.runtime?.context;
    const snapshotAvailable = Array.isArray(context?.messages);
    const messages = snapshotAvailable ? context.messages : [];
    const timestamps = messages.map((_, index) => {
      const timestamp = context.enrichedMessages?.[index]?.timestamp;
      return Number.isFinite(timestamp) ? timestamp : null;
    });
    res.json({ ok: true, agentId: agent.id, sessionId, snapshotAvailable, messages, timestamps, messageCount: messages.length });
  } catch (error) {
    next(error);
  }
});

app.post('/protoclaw/prebuilt_sessions/delete', express.json(), async (req, res, next) => {
  const requestMetadata = readOperationMetadata(req);
  const trace = createOperationTrace({
    ...requestMetadata,
    operationId: requestMetadata.operationId,
    operation: 'delete_session',
    agentId: req.body?.agentId,
    sessionId: req.body?.sessionId,
  });
  trace.mark('server_received');
  try {
    const { agentId, sessionId } = resolveSessionTarget(req.body);
    // ADR-0011：远程命名空间身份 → 转发远程同名删除路由（裸 id，远程端做
    // 自己的收口与索引删除）；本地身份走下方既有删除路径，行为字节级不动。
    // 远程写强制幂等键。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res, trace)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/prebuilt_sessions/delete', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(agentId),
            sessionId: bareId(sessionId),
          },
        });
      }
    } catch (error) {
      attachOperationMetadata(error, requestMetadata);
      trace.mark('failed', { errorCode: error?.code || 'delete_failed' });
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error, requestMetadata));
    }
    const agent = await requireAgentLight(agentId);

    let assemblyRuntime = null;
    if (agent.id === 'agent-creator' || agent.id === 'flow-workspace') {
      assemblyRuntime = await stopAssemblyRuntime(sessionId);
    }
    const deletedRecord = await requirePrebuiltSessionRecord(agent.id, sessionId);
    // T005：删除按 Thread 成员关系解析（统一入口，复用 T003 的
    // resolveLifecycleTarget）。Thread 成员（root / historical / head）不能
    // 单独删除 Session——删除的是工作容器本身（级联清理其 Session / handoff /
    // Inbox / 执行记录 / record）；独立 Session（如 main）保持原删除语义。
    const lifecycleTarget = await resolveLifecycleTarget({
      agentId: agent.id,
      sessionId,
      memberLookup: _memberLookup,
    });
    if (lifecycleTarget.ok && lifecycleTarget.actual.type === 'thread') {
      if (!threadDelete || typeof threadDelete.deleteThread !== 'function') {
        trace.mark('failed', { errorCode: 'thread_delete_not_wired' });
        res.status(503).json({
          ok: false,
          code: 'thread_delete_not_wired',
          message: 'Thread delete is not wired on this server; thread members cannot be deleted individually',
          ..._targetShape(lifecycleTarget),
          operationId: trace.operationId,
        });
        return;
      }
      // 历史 Session 发起删除 → 实际对象是所属 Thread（响应以 Thread 为主体，
      // 保留原请求目标，调用方不会误以为「Session 成功、Thread 未变化」）。
      // 部分失败返回结构化残留（cleanup.failures），不伪装成功。
      const deleteResult = await threadDelete.deleteThread(lifecycleTarget.actual.id, {
        reason: 'session_delete_redirect',
      });
      trace.mark('thread_delete_complete', { status: deleteResult.status });
      res.json({
        ok: deleteResult.status === 'complete',
        code: deleteResult.status === 'complete' ? 'thread_deleted' : 'thread_delete_partial',
        deleted: deleteResult.deleted,
        idempotent: deleteResult.idempotent === true,
        threadId: deleteResult.threadId,
        status: deleteResult.status,
        cleanup: deleteResult.cleanup,
        failures: deleteResult.cleanup?.failures || [],
        ..._targetShape(lifecycleTarget),
        deletedSessionId: sessionId,
        operationId: trace.operationId,
      });
      trace.mark('response_sent');
      return;
    }
    // 在删除数据前做 head 守卫；Thread 成员正常已在上方重定向到级联删除。
    await getThreadIntegration().assertSessionDeletable(agent.id, sessionId);
    const deletedRuntime = getAgentRuntime(agent.id, sessionId);
    // A runtime may still own pending writes even after the UI stops showing it.
    // The shared lifecycle contract must confirm retirement before any deletion.
    trace.mark('source_stop_requested');
    const deleted = await withSessionOperation(agent.id, sessionId, 'delete', async () => {
      await stopManagedAgent(agent.id, sessionId);
      return deletePrebuiltSession(agent.id, sessionId, {
        includeSessions: req.body.responseMode !== 'delta',
      });
    });
    if (deletedRuntime?.viewerAgentId && clearUISurfaces) {
      clearUISurfaces(deletedRuntime.viewerAgentId);
    }
    trace.mark('index_committed', { revision: deleted.revision });
    let connected = null;

    const targetSessionId = deleted.wasActiveSession ? (deleted.activeSessionId || null) : null;
    let targetStatus = null;
    let targetStartupError = null;
    if (targetSessionId) {
      try {
        targetStatus = await startManagedAgent(agent, targetSessionId);
      } catch (error) {
        targetStartupError = String(error?.message || error);
      }
    }
    res.json({
      deleted,
      agent: connected,
      assemblyRuntime,
      targetSessionId,
      targetStatus,
      targetStartupError,
      operationId: trace.operationId,
    });
    trace.mark('response_sent');
  } catch (error) {
    trace.mark('failed', { errorCode: error?.code || 'delete_failed' });
    next(error);
  }
});

app.post('/protoclaw/prebuilt_sessions/archive', express.json(), async (req, res, next) => {
  const requestMetadata = readOperationMetadata(req);
  const trace = createOperationTrace({
    ...requestMetadata,
    operationId: requestMetadata.operationId,
    operation: 'archive_session',
    agentId: req.body?.agentId,
    sessionId: req.body?.sessionId,
  });
  trace.mark('server_received');
  try {
    const { agentId, sessionId } = resolveSessionTarget(req.body);
    // ADR-0011：远程命名空间身份 → 转发远程同名归档路由（裸 id，coder 线程
    // 收口等生命周期语义由远程端裁决）；本地身份走下方既有归档路径，行为
    // 字节级不动。远程写强制幂等键。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res, trace)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/prebuilt_sessions/archive', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(agentId),
            sessionId: bareId(sessionId),
          },
        });
      }
    } catch (error) {
      attachOperationMetadata(error, requestMetadata);
      trace.mark('failed', { errorCode: error?.code || 'archive_failed' });
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error, requestMetadata));
    }
    const agent = await requireAgentLight(agentId);
    const sessionRecord = await requirePrebuiltSessionRecord(agent.id, sessionId);
    const archived = req.body.archived !== false;
    // T003：目标按 Thread 成员关系解析（统一入口），不再按 sessionType 特判——
    // Thread 成员（head / 历史）的归档 / 恢复定位所属 Thread 执行 Thread 语义；
    // 独立 Session 保持原语义。响应附统一目标形状，主体为实际生效对象。
    const lifecycleTarget = await resolveLifecycleTarget({
      agentId: agent.id,
      sessionId,
      memberLookup: _memberLookup,
    });
    if (lifecycleTarget.ok && lifecycleTarget.actual.type === 'thread') {
      if (archived) {
        const threadResult = await threadLifecycle.archiveThread(lifecycleTarget.actual.id, { reason: 'session_archive_redirect' });
        res.json({
          ...threadResult,
          ..._targetShape(lifecycleTarget),
          archivedSessionId: sessionId,
          archived: true,
          operationId: trace.operationId,
        });
        trace.mark('response_sent');
        return;
      }
      const threadResult = await threadLifecycle.unarchiveThread(lifecycleTarget.actual.id);
      res.json({
        ...threadResult,
        ..._targetShape(lifecycleTarget),
        archivedSessionId: sessionId,
        archived: false,
        operationId: trace.operationId,
      });
      trace.mark('response_sent');
      return;
    }
    const result = await archivePrebuiltSession(agent.id, sessionId, archived, {
      includeSessions: req.body.responseMode !== 'delta',
    });
    trace.mark('index_committed', { revision: result.revision });
    // 只有归档的是 active 会话才接力启动后继；归档非 active 会话不得
    // 拉起一个用户从未要求运行的 activeSessionId（可能早已停止）。
    const targetSessionId = archived && result.wasActiveSession
      ? (result.activeSessionId || null)
      : null;
    let targetStatus = null;
    let targetStartupError = null;
    if (targetSessionId) {
      try {
        targetStatus = await startManagedAgent(agent, targetSessionId);
      } catch (error) {
        targetStartupError = String(error?.message || error);
      }
    }
    res.json({ ...result, ..._targetShape(lifecycleTarget), targetSessionId, targetStatus, targetStartupError, operationId: trace.operationId });
    trace.mark('response_sent');

  } catch (error) {
    trace.mark('failed', { errorCode: error?.code || 'archive_failed' });
    next(error);
  }
});

app.post('/protoclaw/prebuilt_sessions/todo', express.json(), async (req, res, next) => {
  try {
    const { agentId, sessionId } = resolveSessionTarget(req.body);
    // ADR-0011：远程命名空间身份 → 转发远程同名 todo 设置路由（裸 id）；本地
    // 身份走下方既有索引标记路径，行为字节级不动。远程写强制幂等键（本地
    // 路径保持现状不强制）。
    try {
      const hostTarget = resolveForwardHostTarget(agentId, sessionId);
      if (hostTarget.scope === 'remote') {
        if (!requireRemoteIdempotencyKey(req, res)) return;
        return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/prebuilt_sessions/todo', {
          method: 'POST',
          body: {
            ...(req.body || {}),
            agentId: bareId(agentId),
            sessionId: bareId(sessionId),
          },
        });
      }
    } catch (error) {
      return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
    }
    const agent = await requireAgentLight(agentId);
    const todo = req.body.todo !== false;
    const result = await tagPrebuiltSessionTodo(agent.id, sessionId, todo, {
      includeSessions: req.body.responseMode !== 'delta',
      color: typeof req.body.color === 'string' ? req.body.color : '',
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

// ── Session meta sync: runtime child process pushes fresh metadata after save ──
app.post('/protoclaw/session_meta_sync', express.json(), async (req, res, next) => {
  try {
    const agentId = cleanSessionText(req.body?.agentId);
    const sessionId = cleanSessionText(req.body?.sessionId);
    if (!agentId || !sessionId) {
      res.status(400).json({ error: 'agentId and sessionId are required' });
      return;
    }
    const sessionPath = getPrebuiltSessionFilePath(agentId, sessionId);
    let stat;
    try {
      stat = await fs.stat(sessionPath);
    } catch {
      res.status(404).json({ error: 'session file not found' });
      return;
    }

    const messageCount = typeof req.body.messageCount === 'number' ? req.body.messageCount : 0;
    const preview = cleanSessionText(req.body.preview);
    // tokenUsage 只在全量上报（callFinished 的 metaPayload，带 usage 字段）时刷新。
    // 实时元数据同步（sessionStore.save 包装器：step 保存、用户输入预保存、轮末
    // 保存）的请求体不带该字段，必须保持索引里已有的用量——本路由只合并活动
    // 元数据，与下方 modelPatch 对 modelName / contextLength / compressRatio 的
    // 条件合并同语义。曾经的补零默认值会把轮末写入的用量清零（列表读模型是
    // 纯索引读，被清零的记录不会自愈）。带用量时统一规范化成四键新格式
    // （缺 lastRequestUsage 补 null、数值保留），保证凡写回必为新格式。
    const usagePatch = {};
    if (
      req.body.tokenUsage
      && typeof req.body.tokenUsage === 'object'
      && !Array.isArray(req.body.tokenUsage)
    ) {
      usagePatch.tokenUsage = normalizeTokenUsageShape(req.body.tokenUsage);
    }
    const savedAt = typeof req.body.savedAt === 'number' ? req.body.savedAt : stat.mtimeMs;
    const modelPatch = {};
    const modelName = cleanSessionText(req.body.modelName);
    const contextLength = Number(req.body.contextLength);
    const compressRatio = Number(req.body.compressRatio);
    if (modelName) modelPatch.modelName = modelName;
    if (Number.isFinite(contextLength) && contextLength > 0) modelPatch.contextLength = contextLength;
    if (Number.isFinite(compressRatio) && compressRatio > 0) modelPatch.compressRatio = compressRatio;

    await updateSessionIndex(agentId, (index) => {
      const sessions = index.sessions.map((s) => {
        if (s.id !== sessionId) return s;
        return {
          ...s,
          fileMtimeMs: stat.mtimeMs,
          fileSize: stat.size,
          messageCount,
          preview,
          ...usagePatch,
          ...modelPatch,
          savedAt,
          metaVersion: META_VERSION,
          updatedAt: new Date(savedAt).toISOString(),
        };
      });
      return { ...index, sessions };
    });

    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ── Session record lookup: container runtime reads index via HTTP ──
// ADR-0037 容器修订：容器形态不直连 index.db（WAL 锁跨不过容器边界），
// 索引读写统一走平台（写已有 session_meta_sync，此为读）。本地 runtime
// 仍直连（同内核文件锁有效）。
app.post('/protoclaw/session_record_lookup', express.json(), async (req, res, next) => {
  try {
    const agentId = cleanSessionText(req.body?.agentId);
    const sessionId = cleanSessionText(req.body?.sessionId);
    if (!agentId || !sessionId) {
      res.status(400).json({ error: 'agentId and sessionId are required' });
      return;
    }
    const record = readRuntimeSessionRecord(agentId, sessionId);
    if (!record) {
      res.status(404).json({ error: `Session index record not found: ${sessionId}` });
      return;
    }
    res.json({ ok: true, record });
  } catch (error) {
    next(error);
  }
});
}
