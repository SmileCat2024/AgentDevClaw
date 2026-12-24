import path from 'path';
import {
  APP_PORT, VIEWER_PORT, VIEWER_ORIGIN, PROJECT_ROOT,
  SESSION_PERSISTENCE_ACK_TIMEOUT_MS,
} from '../shared/constants.js';
import { readJsonSafe } from '../shared/fs-helpers.js';
import { sanitizeSessionFragment } from '../shared/string-helpers.js';
import {
  listAgentRuntimes, getAgentRuntime, getRuntimeByViewerAgentId, buildStatus, isChildProcessRunning, isManagedRuntimeRunning,
} from '../shared/agent-access.js';
import { readProjectIMWorkspaceConfig } from './im.js';
import { sendIPCtoSession, sendIPCToRuntime } from '../shared/ipc.js';
import { removeOpenSession } from '../shared/open-sessions-tracker.js';
import {
  createConnectedAgentsQuery,
  buildPhProjectScopedSnapshot,
  buildWireSessionsSnapshot,
} from './agent-connected.js';
import { buildChildRuntimeAgent } from './session-helpers-pure.js';
import { PH_STYLE_WORKSPACE_AGENT_IDS } from '../shared/constants.js';
import { createAgentStartupFns } from './agent-startup.js';
import { describeRuntimeReadiness, readRuntimeReadiness } from '../shared/runtime-readiness.js';
import { releaseRuntimeState } from '../runtime-call-envelope.js';
import { viewerFetchUrl } from '../shared/viewer-fetch.js';
import { featureCommunicationStore } from './feature-communication.js';
import { recordSidebarDiagnosticEvent } from '../shared/sidebar-diagnostics.js';
import { resolveRuntimeControlTarget } from '../shared/operation-target.js';
import { bareId, resolveForwardHostTarget, forwardProtoclawRoute, readForwardTargetError } from '../shared/remote-forward.js';
import { buildLocalFailureResponse, readOperationMetadata } from '../shared/operation-contract.js';
import { convergeThreadBoardOnDeliberateStop } from '../thread-control/deliberate-stop-convergence.js';
import { assertSessionNotStarting, getSessionOperation } from '../shared/session-operation.js';
import { blocksPortalRuntimeStart } from './im-config.js';

// ADR-0011：远程写幂等闸。远程目标 + 无 idempotencyKey → 400 且请求不过隧道；
// 本地路径保持现状不强制（session.js 同族契约）。
function requireRemoteIdempotencyKey(req, res, metadata = {}) {
  const requestMetadata = readOperationMetadata(req);
  if (requestMetadata.idempotencyKey) return true;
  res.status(400).json({
    ok: false,
    code: 'idempotency_key_required',
    retryable: false,
    operationId: requestMetadata.operationId || metadata.operationId || null,
    message: 'Remote write operations require an idempotency key (x-idempotency-key)',
    error: 'Remote write operations require an idempotency key (x-idempotency-key)',
  });
  return false;
}

// ── Agent Lifecycle (orchestration layer) ────────────────────────
// This module wires together three concerns:
//   1. Connected-agents query  → agent-connected.js
//   2. Process startup/wait    → agent-startup.js
//   3. Stop + route handlers   → this file
//
// Factory pattern: sessionApi is a mutable reference object that gets
// filled after session-helpers is created, breaking the circular
// dependency (agent-lifecycle → session-helpers → agent-lifecycle).

export function createAgentLifecycleModule(ctx) {
  const {
    sessionApi,
    getAgents, getAgentsLight, enrichAgent, requireAgentLight,
    resolveRuntimeDisplayName,
    readActiveWorkspaceSessionMeta, readWorkspaceSessionMeta,
    readViewerJson, getPendingInputCount, resolveAgentModelPresets,
    serviceLifecycle = null,
    getInflightDeleteSessionIds,
    beforeSessionStop,
  } = ctx;

  const _exitCallbacks = [];

  // ── App info (versions / repos for the sidebar brand card) ────
  // 版本与仓库信息在进程生命周期内不变，读一次后缓存。
  // @agentdevjs/core 的 exports 只暴露 "."，不能 require 其 package.json，用 fs 直读。
  let _appInfoPromise = null;
  function loadAppInfo() {
    if (!_appInfoPromise) {
      _appInfoPromise = (async () => {
        const [clawPkg, corePkg] = await Promise.all([
          readJsonSafe(path.join(PROJECT_ROOT, 'package.json'), {}),
          readJsonSafe(path.join(PROJECT_ROOT, 'node_modules', '@agentdevjs', 'core', 'package.json'), {}),
        ]);
        return {
          name: 'AgentDevClaw',
          version: clawPkg?.version || null,
          framework: {
            name: '@agentdevjs/core',
            version: corePkg?.version || null,
          },
          // ADR-0011 能力矩阵：本版本 Claw 支持被远程透传的完整操作集
          // （写路径 + 会话管理族 + stop/restart 生命周期 + 创建会话）。
          // 旧远程读不到对应字段，握手侧逐位视为不可用。
          capabilities: {
            write: true,
            sessionOps: true,
            workspaceCreate: true,
          },
          repos: {
            app: 'https://github.com/SmileCat2024/AgentDevClaw',
            framework: 'https://github.com/SmileCat2024/AgentDev',
          },
        };
      })();
    }
    return _appInfoPromise;
  }

  // start/restart 响应的 agent 块统一经 child 投影（viewer 原始条目缺身份
  // 字段，裸下发会在前端乐观 upsert 后被侧栏渲染成"外部代理"幽灵条目）。
  async function projectStartedRuntimeAgent(connected, agentId, sessionId) {
    if (!connected) return null;
    const runtime = getAgentRuntime(agentId, sessionId);
    if (!describeRuntimeReadiness(runtime, connected).ready) return null;
    const sessionMeta = sessionId ? await readWorkspaceSessionMeta(agentId, sessionId) : null;
    if (getAgentRuntime(agentId, sessionId) !== runtime || !describeRuntimeReadiness(runtime, connected).ready) return null;
    return buildChildRuntimeAgent(connected, {
      agentId,
      sessionId,
      sessionType: runtime?.sessionType || 'main',
      sessionMeta,
    });
  }

  async function removeHostedSession(runtime, { operationTrace = null } = {}) {
    const sessionId = runtime?.selectedSessionId;
    const child = runtime?.process;
    // 容器 handle（无父子 IPC，ADR-0037 M6）：停止指令经 viewer stop-agent
    //（M3 通道）下发；持久化回执经 handle 的 session-exited 语义事件（M6
    // exited 上报转发，payload 与本地 IPC 同构）；容器进程退出为兜底收敛
    //（与本地 onExit 同构——以已确认的 persistenceConfirmed 为准）。
    if (sessionId && child?.__isContainerRuntime) {
      if (runtime.stopping) return runtime.stoppingPromise || false;
      runtime.stopping = true;
      let resolveRemoval;
      const removalPromise = new Promise((resolve) => { resolveRemoval = resolve; });
      runtime.stoppingPromise = removalPromise;
      let settled = false;
      let ackTimer = null;
      const settle = (removed, retired = true) => {
        if (settled) return;
        settled = true;
        if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
        child.removeListener('session-exited', onSessionEvent);
        child.removeListener('exit', onExit);
        runtime.stopped = retired;
        runtime.persistenceConfirmed = removed;
        runtime.stopping = false;
        runtime.stoppingPromise = null;
        resolveRemoval(removed);
      };
      const onSessionEvent = ({ sessionId: reported, persisted }) => {
        if (reported !== sessionId) return;
        operationTrace?.mark('source_runtime_persistence_acknowledged', {
          persisted: persisted === true,
        });
        releaseRuntimeState(runtime.key);
        featureCommunicationStore.closeSession(runtime.agentId || runtime.id, sessionId);
        removeOpenSession(runtime.agentId, sessionId).catch((error) => console.warn(error));
        settle(persisted === true);
        convergeThreadBoardOnDeliberateStop(runtime.agentId, sessionId)
          .catch(() => { /* 收敛失败不阻断停止善后 */ });
      };
      const onExit = () => settle(runtime.persistenceConfirmed === true);
      child.on('session-exited', onSessionEvent);
      child.once?.('exit', onExit);
      operationTrace?.mark('source_runtime_close_requested');
      // 回执兜底（与本地 IPC 路径同源）：回执永不到达时不得无限挂起。
      ackTimer = setTimeout(() => {
        ackTimer = null;
        if (settled) return;
        operationTrace?.mark('source_runtime_persistence_acknowledgement_timeout', {
          timeoutMs: SESSION_PERSISTENCE_ACK_TIMEOUT_MS,
        });
        console.warn(`[agent-lifecycle] persistence acknowledgement timed out after ${SESSION_PERSISTENCE_ACK_TIMEOUT_MS}ms for ${runtime.agentId || runtime.id}::${sessionId}; treating the retirement as unconfirmed`);
        settle(false);
      }, SESSION_PERSISTENCE_ACK_TIMEOUT_MS);
      ackTimer.unref?.();
      // 下发失败不阻断等待——容器退出事件兜底收敛。
      viewerFetchUrl(
        `${VIEWER_ORIGIN}/api/agents/${encodeURIComponent(runtime.viewerAgentId || '')}/stop`,
        { method: 'POST' },
      ).catch(() => {});
      return removalPromise;
    }
    if (!sessionId || !child || typeof child.send !== 'function' || typeof child.on !== 'function') {
      return false;
    }
    if (runtime.stopping) {
      return runtime.stoppingPromise || false;
    }

    runtime.stopping = true;
    let resolveRemoval;
    const removalPromise = new Promise((resolve) => { resolveRemoval = resolve; });
    runtime.stoppingPromise = removalPromise;
    const clearAcknowledgementListeners = () => {
      child.removeListener?.('message', onMessage);
      child.removeListener?.('exit', onExit);
    };
    let settled = false;
    let ackTimer = null;
    const settleRemoval = (removed, retired = true) => {
      if (settled) return;
      settled = true;
      if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
      clearAcknowledgementListeners();
      runtime.stopped = retired;
      runtime.persistenceConfirmed = removed;
      runtime.stopping = false;
      runtime.stoppingPromise = null;
      resolveRemoval(removed);
    };
    const onMessage = (message) => {
      if (message?.type !== 'session-exited' || message.sessionId !== sessionId) return;
      operationTrace?.mark('source_runtime_persistence_acknowledged', {
        persisted: message.persisted === true,
      });
      // The runtime reports persistence explicitly; callers that require a
      // snapshot barrier must reject an acknowledgement after a save failure.
      const persisted = message.persisted === true;
      releaseRuntimeState(runtime.key);
      // The shared process stays alive for sibling sessions, so the process-exit
      // handler never fires for this session: release its feature channels here.
      featureCommunicationStore.closeSession(runtime.agentId || runtime.id, sessionId);
      removeOpenSession(runtime.agentId, sessionId).catch((error) => console.warn(error));
      settleRemoval(persisted);
      // 人为停止确认（会话已从共享进程移除，事件流终止）→ 所属线程看板
      // 收敛空闲（C1：崩溃路径不经过此处，running 事实留给重启恢复判定）。
      // managed runtime 恒有 agentId；runtime.id 是注册键，混入只会静默 no-op
      convergeThreadBoardOnDeliberateStop(runtime.agentId, sessionId)
        .catch(() => { /* 收敛失败不阻断停止善后 */ });
    };
    // A recent step-save does not prove final persistence. Early acknowledgements
    // are retained by the process-level listener installed at startup.
    const onExit = () => settleRemoval(runtime.persistenceConfirmed === true);
    child.on('message', onMessage);
    child.once?.('exit', onExit);
    try {
      child.send({ type: 'remove-session', sessionId }, (error) => {
        if (error) settleRemoval(false, false);
      });
      operationTrace?.mark('source_runtime_close_requested');
      // 回执兜底：remove-session 已下发但 session-exited 永不到达（IPC 断、
      // 子进程卡在关闭序列）时，此前这里会永久挂起——接续因此停在
      // 「退役旧 head」这一行，既不走成功也不走失败，挡板一直立着
      // （wt-728c0e10：handoff_started 后 44 分钟无 handoff_failed）。
      // 超时按「未确认持久化」收敛：retired=false 保留 runtime 的运行事实
      // （进程可能还活着，标成已停会让后续 spawn 与它并存），由调用方按
      // persisted=false 走失败路径。
      ackTimer = setTimeout(() => {
        ackTimer = null;
        if (settled) return;
        operationTrace?.mark('source_runtime_persistence_acknowledgement_timeout', {
          timeoutMs: SESSION_PERSISTENCE_ACK_TIMEOUT_MS,
        });
        console.warn(`[agent-lifecycle] persistence acknowledgement timed out after ${SESSION_PERSISTENCE_ACK_TIMEOUT_MS}ms for ${runtime.agentId || runtime.id}::${sessionId}; treating the retirement as unconfirmed`);
        settleRemoval(false, false);
      }, SESSION_PERSISTENCE_ACK_TIMEOUT_MS);
      ackTimer.unref?.();
      const persisted = await removalPromise;
      operationTrace?.mark('source_runtime_retirement_settled', { persisted });
      return persisted;
    } catch {
      settleRemoval(false, false);
      return false;
    }
  }

  // ── Connected agents query (delegated to agent-connected.js) ──

  const { getConnectedAgents } = createConnectedAgentsQuery({
    getAgentsLight,
    getInflightDeleteSessionIds,
    readActiveWorkspaceSessionMeta,
    readWorkspaceSessionMeta,
    readViewerJson,
    getPendingInputCount,
    resolveAgentModelPresets,
    // In-process ViewerWorker notification snapshot (ga-slow fix 2026-10-29);
    // absent falls back to per-runtime HTTP self-fetch inside agent-connected.
    getRuntimeNotification: ctx.getRuntimeNotification || null,
  });

  // ── Startup & wait functions (delegated to agent-startup.js) ──

  const {
    waitForProcessExit,
    waitForManagedRuntimeReady,
    waitForAssemblyRuntimeReady,
    startManagedAgent,
    startAssemblyRuntime,
  } = createAgentStartupFns({
    sessionApi,
    requireAgentLight,
    resolveRuntimeDisplayName,
    readViewerJson,
    exitCallbacks: _exitCallbacks,
    onCoderJobDispatch: ctx.onCoderJobDispatch,
    onCoderSessionExit: ctx.onCoderSessionExit,
    manualStop: ctx.manualStop,
    recordStartup: ctx.recordStartup,
  });

  // ── Stop managed agent ────────────────────────────────────────

  async function stopManagedAgent(agentId, sessionId = undefined, { waitForPersistence = false, operationTrace = null, forSuccession = false } = {}) {
    if (sessionId !== undefined) assertSessionNotStarting(agentId, sessionId);
    const runtimes = sessionId === undefined ? listAgentRuntimes(agentId) : [getAgentRuntime(agentId, sessionId)].filter(Boolean);
    if (runtimes.length === 0) {
      if (waitForPersistence && sessionId) {
        throw new Error(`Session runtime is unavailable before persistence confirmation: ${agentId}::${sessionId}`);
      }
      // No runtime found — still clean up the tracker in case the process
      // already exited and was removed from managedAgents
      if (sessionId) {
        removeOpenSession(agentId, sessionId).catch(e => console.warn(e));
      }
      return buildStatus(agentId, sessionId);
    }

    for (const runtime of runtimes) {
      const preparation = beforeSessionStop?.(runtime, { forSuccession });
      if (preparation) await preparation;
      if (!isChildProcessRunning(runtime?.process) || runtime.stopped) {
        if (runtime.persistenceConfirmed === false) {
          throw new Error(`Failed to confirm session persistence before stopping: ${agentId}::${runtime.selectedSessionId}`);
        }
        if (runtime?.stoppingPromise) {
          const persisted = await runtime.stoppingPromise;
          if (!persisted) {
            throw new Error(`Failed to confirm session persistence before stopping: ${agentId}::${runtime.selectedSessionId}`);
          }
        } else if (waitForPersistence && runtime?.selectedSessionId && runtime.persistenceConfirmed !== true) {
          throw new Error(`Session runtime is unavailable before persistence confirmation: ${agentId}::${runtime.selectedSessionId}`);
        }
        // Process already exited — still need to clean up the tracker
        if (runtime?.selectedSessionId) {
          removeOpenSession(agentId, runtime.selectedSessionId).catch(e => console.warn(e));
        }
        continue;
      }

      // Every hosted Session uses the same close-and-save acknowledgement,
      // independent of process placement or which business action requested it.
      if (runtime.selectedSessionId) {
        const persisted = await removeHostedSession(runtime, { operationTrace });
        if (!persisted) {
          throw new Error(`Failed to confirm session persistence before stopping: ${agentId}::${runtime.selectedSessionId}`);
        }
      } else {
        // Assembly runtimes without Session storage only promise process exit.
        runtime.process.kill('SIGTERM');
        await waitForProcessExit(runtime.process);
        if (isChildProcessRunning(runtime.process)) {
          throw new Error(`Failed to confirm runtime exit: ${agentId}`);
        }
        runtime.stopped = true;
      }

      // Hosted Session cleanup is confirmed by session-exited, not by signal delivery.
      if (!runtime.processGroupKey && runtime.selectedSessionId) {
        removeOpenSession(agentId, runtime.selectedSessionId).catch(e => console.warn(e));
      }
    }
    return buildStatus(agentId, sessionId);
  }

  // ── Route handlers ────────────────────────────────────────────

  function setupRoutes(app, express) {
    app.get('/protoclaw/health', (_req, res) => {
      const state = serviceLifecycle?.getState?.() || 'ready';
      const ready = state === 'ready';
      // uptimeSeconds / memoryMb 供首页「系统状态」小组件展示（ADR-0043），只是
      // 进程自身的只读事实，不改变健康契约的判定字段（ok / state）。
      const memory = process.memoryUsage();
      res.status(ready ? 200 : 503).json({
        ok: ready,
        state,
        // pid 仅供诊断端口占用；启动预检不会接管或终止现有实例
        pid: process.pid,
        appPort: APP_PORT,
        viewerPort: VIEWER_PORT,
        uptimeSeconds: Math.floor(process.uptime()),
        memoryMb: {
          rss: Math.round(memory.rss / 1048576),
          heapUsed: Math.round(memory.heapUsed / 1048576),
        },
      });
    });

    app.get('/protoclaw/app_info', async (_req, res) => {
      try {
        res.json({ ok: true, ...(await loadAppInfo()) });
      } catch (error) {
        res.status(500).json({ ok: false, error: error?.message || String(error) });
      }
    });

    app.get('/protoclaw/get_prebuilt_agents', async (_req, res, next) => {
      try {
        const agents = await getAgents();
        // 注意：这里不展开 sidebar 投影身份。本路由的 id 被消费方
        //（dispatch 下拉等）直接用作会话创建的 agentId，投影 id
        //（host:identity）不是合法工作空间；投影只属于 sidebar 数据源
        //（agent-connected 的 get_connected_agents）。
        const entries = await Promise.all(agents.map(async (agent) => ({
          id: agent.id,
          name: agent.name,
          description: agent.description,
          icon: agent.icon,
          category: agent.category,
          kind: agent.kind || 'agent',
          launchMode: agent.launchMode || null,
          processMode: agent.processMode || 'isolated',
          ui: agent.ui || null,
          agents: agent.agents,
          defaultAgentId: agent.defaultAgentId,
          features: agent.features || [],
          workspace: agent.workspace || null,
          // 与 get_connected_agents / agent_detail 同一 wire 投影（PH 当前
          // 项目切片 + 字段裁剪），消费方（dispatch 下拉）不读 sessions 明细。
          workspace_sessions: PH_STYLE_WORKSPACE_AGENT_IDS.has(sanitizeSessionFragment(agent.id))
            ? await buildPhProjectScopedSnapshot(agent.id, agent.workspace_sessions, { getInflightDeleteSessionIds })
            : await buildWireSessionsSnapshot(agent.id, agent.workspace_sessions),
          workspace_data: agent.workspace_data || {},
          workspace_state: agent.workspace_state || { forms: {}, openDirectory: '', updatedAt: null },
          active_workspace_session_id: agent.workspace_sessions?.activeSessionId || null,
          modelPresets: agent.modelPresets || null,
          entry_point: agent.relativeDir,
        })));
        res.json(entries);
      } catch (error) {
        next(error);
      }
    });

    app.get('/protoclaw/get_agents_status', async (_req, res, next) => {
      try {
        const agents = await getAgentsLight();
        res.json(agents.map((agent) => ({
          id: agent.id,
          status: buildStatus(agent.id).status,
          pid: buildStatus(agent.id).pid,
        })));
      } catch (error) {
        next(error);
      }
    });

    app.get('/protoclaw/get_connected_agents', async (req, res, next) => {
      const startedAt = Date.now();
      let agents;
      // 归属显式化：前端浏览目标（项目 / 目录）由调用方携带，服务端据此
      // 产出一致的切片；缺省时保持目录语义（既有行为）。项目与目录互斥，
      // 同时出现视为调用方错误（与 prebuilt_sessions 同口径）。
      const ownershipProjectId = String(req.query.projectId || '').trim();
      const ownershipProjectDir = String(req.query.projectDir || '').trim();
      let ownership = {};
      if (ownershipProjectId && ownershipProjectDir) {
        res.status(400).json({ error: 'projectId 与 projectDir 是互斥的归属过滤参数，不能同时提供' });
        return;
      }
      if (ownershipProjectId) ownership = { projectId: ownershipProjectId };
      else if (ownershipProjectDir) ownership = { projectDir: ownershipProjectDir };
      try {
        agents = await getConnectedAgents(ownership);
      } catch (error) {
        void recordSidebarDiagnosticEvent({
          kind: 'read_perf',
          operation: 'get_connected_agents',
          phase: 'failed',
          durationMs: Date.now() - startedAt,
          result: 'failed',
          errorCode: error?.code || 'connected_agents_failed',
        }, { source: 'server' });
        return next(error);
      }

      // Diagnostic collection is best-effort and runs before committing the
      // response. Keeping it outside the request-error catch ensures an
      // instrumentation failure cannot call next(error) after res.json().
      try {
        void recordSidebarDiagnosticEvent({
          kind: 'read_perf',
          operation: 'get_connected_agents',
          phase: 'completed',
          durationMs: Date.now() - startedAt,
          agentCount: agents.length,
          responseBytes: Number(res.getHeader?.('Content-Length')) || 0,
          result: 'success',
        }, { source: 'server' });
      } catch (error) {
        console.warn('[get_connected_agents] diagnostics failed:', error?.message || error);
      }
      res.json(agents);
    });

    // Targeted runtime readiness query. Unlike get_connected_agents this does
    // not enumerate every prebuilt session, so creating/opening one session
    // does not depend on the size of the entire session history.
    app.get('/protoclaw/runtime_status', async (req, res, next) => {
      try {
        const agentId = String(req.query.agentId || '').trim();
        const sessionId = String(req.query.sessionId || '').trim();
        if (!agentId || !sessionId) {
          res.status(400).json({ error: 'agentId and sessionId are required' });
          return;
        }
        const getRuntime = () => getAgentRuntime(agentId, sessionId);
        let state = await readRuntimeReadiness(getRuntime, readViewerJson);
        // Resolve metadata only for the ready response. It is a separate I/O
        // boundary: a replacement must never inherit the old Viewer observation.
        const meta = state.ready ? await readWorkspaceSessionMeta(agentId, sessionId) : null;
        const current = getRuntime();
        state = describeRuntimeReadiness(current, current === state.runtime ? state.viewerAgent : null);
        const { runtime, viewerAgent, viewerConnected, ready } = state;
        // start holds the exact session lease through preparation before the
        // runtime record exists. Never synthesize readiness or mask an exit.
        const lifecycle = !runtime && getSessionOperation(agentId, sessionId) === 'start'
          ? 'starting' : state.lifecycle;
        const status = buildStatus(agentId, sessionId);
        res.json({
          operationId: String(req.query.operationId || '').trim() || null,
          agentId,
          sessionId,
          lifecycle,
          ready,
          viewerConnected,
          status,
          // 与 start/restart 共用身份投影；就绪探测的条目会直接 upsert 到
          // 前端，独立拼装会遗漏 project_id/open_directory 并覆盖正确归属。
          agent: viewerAgent ? {
            ...buildChildRuntimeAgent(viewerAgent, { agentId, sessionId, sessionMeta: meta }),
            connection_info: viewerAgent.connectionInfo || 'viewer://127.0.0.1:2026',
            pid: viewerAgent.pid || runtime?.process?.pid || null,
            message_count: viewerAgent.messageCount ?? 0,
            created_at: viewerAgent.createdAt ?? runtime?.startedAt ?? null,
            connected: viewerConnected,
          } : null,
        });
      } catch (error) {
        next(error);
      }
    });

    app.get('/protoclaw/agent_detail', async (req, res, next) => {
      const startedAt = Date.now();
      try {
        const agentId = String(req.query.agentId || '').trim();
        if (!agentId) {
          res.status(400).json({ error: 'agentId is required' });
          return;
        }
        // ADR-0011：远程命名空间身份 → 转发远程同名 agent_detail（GET 读路径，
        // 返回远程端自己的 workspace 会话与状态数据）；本地身份走下方既有查表
        // 路径，行为字节级不动。
        try {
          const hostTarget = resolveForwardHostTarget(agentId);
          if (hostTarget.scope === 'remote') {
            return await forwardProtoclawRoute(
              res,
              hostTarget,
              '/protoclaw/agent_detail?agentId=' + encodeURIComponent(bareId(agentId)),
            );
          }
        } catch (error) {
          return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
        }
        const lightAgents = await getAgentsLight();
        const agent = lightAgents.find((item) => item.id === agentId);
        if (!agent) {
          res.status(404).json({ error: `Unknown agent: ${agentId}` });
          return;
        }
        const enriched = await enrichAgent(agent);
        // 归属显式化：与 get_connected_agents 同一口径——调用方可带
        // projectId / projectDir 指定切片归属，缺省仍回退目录语义。
        const detailProjectId = String(req.query.projectId || '').trim();
        const detailProjectDir = String(req.query.projectDir || '').trim();
        if (detailProjectId && detailProjectDir) {
          res.status(400).json({ error: 'projectId 与 projectDir 是互斥的归属过滤参数，不能同时提供' });
          return;
        }
        res.json({
          // workspace_sessions 响应投影与 get_connected_agents 一致：PH 类
          // 按归属回切片，其余 agent 全量走 wire 裁剪。
          workspace_sessions: PH_STYLE_WORKSPACE_AGENT_IDS.has(sanitizeSessionFragment(agentId))
            ? await buildPhProjectScopedSnapshot(agentId, enriched.workspace_sessions, {
              projectId: detailProjectId,
              projectDir: detailProjectDir,
              getInflightDeleteSessionIds,
            })
            : await buildWireSessionsSnapshot(agentId, enriched.workspace_sessions),
          agents: enriched.agents,
          defaultAgentId: enriched.defaultAgentId,
          workspace_data: enriched.workspace_data || {},
          workspace_state: enriched.workspace_state || { forms: {}, openDirectory: '', updatedAt: null },
        });
        void recordSidebarDiagnosticEvent({
          kind: 'read_perf',
          operation: 'agent_detail',
          phase: 'completed',
          agentId,
          durationMs: Date.now() - startedAt,
          sessionCount: Array.isArray(enriched.workspace_sessions?.sessions)
            ? enriched.workspace_sessions.sessions.length
            : 0,
          responseBytes: Number(res.getHeader?.('Content-Length')) || 0,
          result: 'success',
        }, { source: 'server' });
      } catch (error) {
        void recordSidebarDiagnosticEvent({
          kind: 'read_perf',
          operation: 'agent_detail',
          phase: 'failed',
          agentId: String(req.query.agentId || '').trim(),
          durationMs: Date.now() - startedAt,
          result: 'failed',
          errorCode: error?.code || 'agent_detail_failed',
        }, { source: 'server' });
        next(error);
      }
    });

    app.post('/protoclaw/start_agent', express.json(), async (req, res, next) => {
      try {
        const agent = await requireAgentLight(req.body.agentId);
        if (agent.launchMode === 'ui-only') {
          const connectedAgents = await getConnectedAgents();
          const connected = connectedAgents.find((item) => item.id === agent.id) || null;
          res.json({ status: buildStatus(agent.id), agent: connected });
          return;
        }
        // Block qqbot from starting when no operator line holds a carrier.
        // 判定收敛在 blocksPortalRuntimeStart（start / restart 同源，见头注）
        if (blocksPortalRuntimeStart(agent.id, await readProjectIMWorkspaceConfig())) {
          const connectedAgents = await getConnectedAgents();
          const connected = connectedAgents.find((item) => item.id === agent.id) || null;
          res.json({ status: buildStatus(agent.id), agent: connected, warning: '无接线员线路（未选渠道），门户代理不会启动' });
          return;
        }
        const selectedSessionId = req.body.sessionId || null;
        const status = await startManagedAgent(agent, selectedSessionId);
        const connected = await waitForManagedRuntimeReady(agent.id, 10000, selectedSessionId);
        res.json({ status, agent: await projectStartedRuntimeAgent(connected, agent.id, selectedSessionId) });
      } catch (error) {
        next(error);
      }
    });

    app.post('/protoclaw/stop_agent', express.json(), async (req, res, next) => {
      try {
        // ADR-0011：远程命名空间身份 → 转发远程同名 stop 路由（agentId / sessionId
        // 均剥命名空间）。本地身份走下方既有路径，行为字节级不动。
        try {
          const hostTarget = resolveForwardHostTarget(req.body.agentId);
          if (hostTarget.scope === 'remote') {
            const rawSessionId = req.body.sessionId ? String(req.body.sessionId) : null;
            return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/stop_agent', {
              method: 'POST',
              body: {
                agentId: bareId(String(req.body.agentId)),
                sessionId: rawSessionId ? bareId(rawSessionId) : null,
              },
            });
          }
        } catch (error) {
          return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
        }
        const status = await stopManagedAgent(req.body.agentId, req.body.sessionId);
        res.json(status);
      } catch (error) {
        next(error);
      }
    });

    app.post('/protoclaw/restart_agent', express.json(), async (req, res, next) => {
      try {
        // ADR-0011：远程命名空间身份 → 转发远程同名 restart 路由。qqbot 渠道
        // 校验等宿主端逻辑由远程端自己的路由执行。本地身份行为字节级不动。
        try {
          const hostTarget = resolveForwardHostTarget(req.body.agentId);
          if (hostTarget.scope === 'remote') {
            const rawSessionId = req.body.sessionId ? String(req.body.sessionId) : null;
            return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/restart_agent', {
              method: 'POST',
              body: {
                agentId: bareId(String(req.body.agentId)),
                sessionId: rawSessionId ? bareId(rawSessionId) : null,
              },
            });
          }
        } catch (error) {
          return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
        }
        const agent = await requireAgentLight(req.body.agentId);
        // Block qqbot from restarting when no operator line holds a carrier.
        // 与 start_agent 同一判定（此前这里仍判 selectedChannel，该字段归一后
        // 恒空，重启因此恒定只停不起）
        if (blocksPortalRuntimeStart(agent.id, await readProjectIMWorkspaceConfig())) {
          await stopManagedAgent(agent.id, req.body.sessionId || null);
          const connectedAgents = await getConnectedAgents();
          const connected = connectedAgents.find((item) => item.id === agent.id) || null;
          res.json({ status: buildStatus(agent.id), agent: connected, warning: '无接线员线路（未选渠道），门户代理不会启动' });
          return;
        }
        const selectedSessionId = req.body.sessionId || null;
        await stopManagedAgent(agent.id, selectedSessionId);
        const status = await startManagedAgent(agent, selectedSessionId);
        const connected = await waitForManagedRuntimeReady(agent.id, 10000, selectedSessionId);
        res.json({ status, agent: await projectStartedRuntimeAgent(connected, agent.id, selectedSessionId) });
      } catch (error) {
        next(error);
      }
    });

    // ── Session-scoped feature control (request/ack over session IPC) ──
    // The Feature instance lives inside the runtime process; browser panels
    // talk to it through these routes. Every request carries a requestId and
    // waits for a matching result message, so a panel always renders the
    // runtime-confirmed state instead of an optimistic guess.
    function requestSessionRuntimeState(agentId, sessionId, message, resultType) {
      return new Promise((resolve) => {
        const runtime = getAgentRuntime(agentId, sessionId);
        const child = runtime?.process;
        if (!isManagedRuntimeRunning(runtime)
          || typeof child.send !== 'function' || typeof child.on !== 'function') {
          resolve({ ok: false, error: 'session runtime not connected' });
          return;
        }
        const requestId = `${resultType}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        let settled = false;
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.removeListener?.('message', onMessage);
          resolve(result);
        };
        const timer = setTimeout(
          () => finish({ ok: false, error: `${resultType} IPC timeout` }),
          3000,
        );
        // Triple match (type + requestId + sessionId): a shared child process
        // multiplexes sessions, so answers for another session must not leak in.
        const onMessage = (msg) => {
          if (!msg || msg.type !== resultType) return;
          if (msg.requestId !== requestId || msg.sessionId !== sessionId) return;
          // feature-comms-result 回执的业务结果嵌套在 result（feature
          // onHostRequest 的返回值）；顶层 ok/status 兼容旧回执形态。
          const nested = msg.result && typeof msg.result === 'object' ? msg.result : null;
          if (msg.ok === true || nested?.ok === true) {
            finish({ ok: true, status: nested?.status ?? msg.status ?? null });
          } else {
            finish({ ok: false, error: nested?.error || msg.error || `${resultType} request rejected` });
          }
        };
        child.on('message', onMessage);
        let sent = false;
        try {
          sent = child.send({ ...message, requestId, __targetSessionId: sessionId });
        } catch {
          sent = false;
        }
        if (!sent) finish({ ok: false, error: 'failed to deliver session IPC' });
      });
    }

    // force-continuation / context-guard 的本地路径统一走宿主通用
    // feature-comms-request 分支（feature.onHostRequest 请求面）；旧专用
    // IPC 消息类型已随宿主分支退役。远程转发（ADR-0011）保持不动——
    // 转发的是同名 HTTP 路由，远端自行处理本地投递。
    const featureCommsRequest = (featureId, requestType, payload) => ({
      type: 'feature-comms-request', featureId, channelId: 'control', requestType, payload: payload ?? {},
    });

    app.get('/protoclaw/force_continuation_status', async (req, res, next) => {
      try {
        let target;
        try {
          target = resolveRuntimeControlTarget(req.query);
        } catch (error) {
          return res.status(error.status || 400).json({ ok: false, error: error.message, code: error.code });
        }
        const { agentId, runtimeId, sessionId } = target;
        if (!sessionId) {
          return res.status(400).json({ ok: false, error: 'sessionId is required' });
        }
        // ADR-0011：远程命名空间身份 → 转发远程同名状态路由（query 裸 id，
        // 远程端自己走它的 runtime IPC）；本地身份走下方既有 IPC 路径，行为
        // 字节级不动。GET 只读，无幂等闸。
        try {
          const hostTarget = resolveForwardHostTarget(runtimeId, agentId, sessionId);
          if (hostTarget.scope === 'remote') {
            const params = new URLSearchParams({
              agentId: bareId(agentId),
              sessionId: bareId(sessionId),
              ...(runtimeId ? { runtimeId: bareId(runtimeId) } : {}),
            });
            return await forwardProtoclawRoute(res, hostTarget, `/protoclaw/force_continuation_status?${params.toString()}`);
          }
        } catch (error) {
          return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
        }
        const result = await requestSessionRuntimeState(agentId, sessionId,
          featureCommsRequest('force-continuation', 'status'), 'feature-comms-result');
        if (!result.ok) return res.status(503).json({ ok: false, error: result.error });
        res.json({ ok: true, agentId, sessionId, status: result.status });
      } catch (error) {
        next(error);
      }
    });

    app.post('/protoclaw/force_continuation_control', express.json(), async (req, res, next) => {
      try {
        const { triggers, maxConsecutiveContinuations } = req.body || {};
        let target;
        try {
          target = resolveRuntimeControlTarget(req.body);
        } catch (error) {
          return res.status(error.status || 400).json({ ok: false, error: error.message, code: error.code });
        }
        const { agentId, runtimeId, sessionId } = target;
        if (!sessionId) {
          return res.status(400).json({ ok: false, error: 'sessionId is required' });
        }
        // ADR-0011：远程命名空间身份 → 转发远程同名控制路由（裸 id，远程端做
        // 自己的 IPC 与 body 校验）；本地身份走下方既有 IPC 路径，行为字节级
        // 不动。远程写强制幂等键（本地路径保持现状不强制）。
        try {
          const hostTarget = resolveForwardHostTarget(runtimeId, agentId, sessionId);
          if (hostTarget.scope === 'remote') {
            if (!requireRemoteIdempotencyKey(req, res)) return;
            return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/force_continuation_control', {
              method: 'POST',
              body: {
                ...(req.body || {}),
                agentId: bareId(agentId),
                runtimeId: bareId(runtimeId),
                sessionId: bareId(sessionId),
              },
            });
          }
        } catch (error) {
          return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
        }
        if (triggers !== undefined && (typeof triggers !== 'object' || triggers === null || Array.isArray(triggers)
          || Object.entries(triggers).some(([key, value]) => !['outputTruncation', 'apiErrorRetry'].includes(key) || typeof value !== 'boolean'))) {
          return res.status(400).json({ ok: false, error: 'triggers must contain only boolean outputTruncation and apiErrorRetry fields' });
        }
        if (maxConsecutiveContinuations !== undefined
          && (typeof maxConsecutiveContinuations !== 'number' || !Number.isFinite(maxConsecutiveContinuations)
            || Math.floor(maxConsecutiveContinuations) !== maxConsecutiveContinuations
            || maxConsecutiveContinuations < 1 || maxConsecutiveContinuations > 10)) {
          return res.status(400).json({ ok: false, error: 'maxConsecutiveContinuations must be an integer between 1 and 10' });
        }
        // Route to the exact (agentId, sessionId) runtime only — no primary-runtime
        // fallback: a shared process must never toggle another session's feature.
        const result = await requestSessionRuntimeState(agentId, sessionId,
          featureCommsRequest('force-continuation', 'configure', {
            ...(triggers !== undefined ? { triggers } : {}),
            ...(maxConsecutiveContinuations !== undefined ? { maxConsecutiveContinuations } : {}),
          }), 'feature-comms-result');
        if (!result.ok) return res.status(503).json({ ok: false, error: result.error });
        res.json({
          ok: true,
          agentId,
          sessionId,
          status: result.status,
        });
      } catch (error) {
        next(error);
      }
    });

    // ── Context-guard session control (interactive shell fuse) ──
    // Mirrors the force-continuation request/ack pattern: the fuse state lives
    // in the runtime's ContextGuardFeature; the session control panel reads
    // and toggles it through these routes.
    app.get('/protoclaw/context_guard_status', async (req, res, next) => {
      try {
        let target;
        try {
          target = resolveRuntimeControlTarget(req.query);
        } catch (error) {
          return res.status(error.status || 400).json({ ok: false, error: error.message, code: error.code });
        }
        const { agentId, runtimeId, sessionId } = target;
        if (!sessionId) {
          return res.status(400).json({ ok: false, error: 'sessionId is required' });
        }
        // ADR-0011：远程命名空间身份 → 转发远程同名状态路由（query 裸 id，
        // 远程端自己走它的 runtime IPC）；本地身份走下方既有 IPC 路径，行为
        // 字节级不动。GET 只读，无幂等闸。
        try {
          const hostTarget = resolveForwardHostTarget(runtimeId, agentId, sessionId);
          if (hostTarget.scope === 'remote') {
            const params = new URLSearchParams({
              agentId: bareId(agentId),
              sessionId: bareId(sessionId),
              ...(runtimeId ? { runtimeId: bareId(runtimeId) } : {}),
            });
            return await forwardProtoclawRoute(res, hostTarget, `/protoclaw/context_guard_status?${params.toString()}`);
          }
        } catch (error) {
          return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
        }
        const result = await requestSessionRuntimeState(agentId, sessionId,
          featureCommsRequest('context-guard', 'status'), 'feature-comms-result');
        if (!result.ok) return res.status(503).json({ ok: false, error: result.error });
        res.json({ ok: true, agentId, sessionId, status: result.status });
      } catch (error) {
        next(error);
      }
    });

    app.post('/protoclaw/context_guard_control', express.json(), async (req, res, next) => {
      try {
        // 三态控制载荷（ADR-0032 预留条目落地）：mode 三态 + 会话级接续策略。
        // 旧字段 armed 不再接受，前端 badge 已同步换发 {mode, strategy}。
        const { mode, strategy, attachSummary, attachRecentUserInput } = req.body || {};
        if (mode !== undefined && !['off', 'interrupt', 'rotate'].includes(mode)) {
          return res.status(400).json({ ok: false, error: 'mode must be one of off | interrupt | rotate' });
        }
        if (strategy !== undefined && !['adaptive', 'trim', 'summary'].includes(strategy)) {
          return res.status(400).json({ ok: false, error: 'strategy must be one of adaptive | trim | summary' });
        }
        // 两个增强开关按策略各管一档：纯精简 → attachSummary（追加摘要），
        // 纯摘要 → attachRecentUserInput（最近用户输入提醒块）。
        for (const [key, value] of [['attachSummary', attachSummary], ['attachRecentUserInput', attachRecentUserInput]]) {
          if (value !== undefined && typeof value !== 'boolean') {
            return res.status(400).json({ ok: false, error: `${key} must be a boolean` });
          }
        }
        if (mode === undefined && strategy === undefined
          && attachSummary === undefined && attachRecentUserInput === undefined) {
          return res.status(400).json({ ok: false, error: 'mode, strategy or an attach option is required' });
        }
        let target;
        try {
          target = resolveRuntimeControlTarget(req.body);
        } catch (error) {
          return res.status(error.status || 400).json({ ok: false, error: error.message, code: error.code });
        }
        const { agentId, runtimeId, sessionId } = target;
        if (!sessionId) {
          return res.status(400).json({ ok: false, error: 'sessionId is required' });
        }
        // ADR-0011：远程命名空间身份 → 转发远程同名控制路由（裸 id，远程端
        // 做自己的 IPC 与 body 校验）；本地身份走下方既有 IPC 路径，行为字节
        // 级不动。远程写强制幂等键（本地路径保持现状不强制）。
        try {
          const hostTarget = resolveForwardHostTarget(runtimeId, agentId, sessionId);
          if (hostTarget.scope === 'remote') {
            if (!requireRemoteIdempotencyKey(req, res)) return;
            return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/context_guard_control', {
              method: 'POST',
              body: {
                ...(req.body || {}),
                agentId: bareId(agentId),
                runtimeId: bareId(runtimeId),
                sessionId: bareId(sessionId),
              },
            });
          }
        } catch (error) {
          return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
        }
        const result = await requestSessionRuntimeState(agentId, sessionId,
          featureCommsRequest('context-guard', 'set', {
            ...(mode !== undefined ? { mode } : {}),
            ...(strategy !== undefined ? { strategy } : {}),
            ...(attachSummary !== undefined ? { attachSummary } : {}),
            ...(attachRecentUserInput !== undefined ? { attachRecentUserInput } : {}),
          }), 'feature-comms-result');
        if (!result.ok) return res.status(503).json({ ok: false, error: result.error });
        res.json({ ok: true, agentId, sessionId, status: result.status });
      } catch (error) {
        next(error);
      }
    });

    app.post('/protoclaw/todo_control', express.json(), async (req, res, next) => {
      try {
        const { taskId } = req.body || {};
        let target;
        try {
          target = resolveRuntimeControlTarget(req.body);
        } catch (error) {
          return res.status(error.status || 400).json({ error: error.message, code: error.code });
        }
        const { agentId, sessionId, runtimeId } = target;
        // ADR-0011：远程命名空间身份 → 转发远程同名 todo_control 路由（裸 id，
        // 远程端做自己的 IPC 与 body 校验）；本地身份走下方既有 IPC 路径，行为
        // 字节级不动。
        try {
          const hostTarget = resolveForwardHostTarget(runtimeId, agentId, sessionId);
          if (hostTarget.scope === 'remote') {
            return await forwardProtoclawRoute(res, hostTarget, '/protoclaw/todo_control', {
              method: 'POST',
              body: {
                ...(req.body || {}),
                agentId: bareId(agentId),
                runtimeId: bareId(runtimeId),
                sessionId: bareId(sessionId),
              },
            });
          }
        } catch (error) {
          return res.status(readForwardTargetError(error)).json(buildLocalFailureResponse(error));
        }
        if (taskId !== undefined && typeof taskId !== 'string' && taskId !== null) {
          return res.status(400).json({ error: 'taskId must be a string or null' });
        }
        if (taskId === undefined) {
          return res.status(400).json({ error: 'taskId is required' });
        }

        // Priority 1: runtimeId (viewerAgentId) — same id space as the frontend's
        // poll source (GET /api/agents/:id/todo), so the toggle always targets
        // the exact runtime whose snapshot the UI is displaying. Mirrors the
        // tool_state IPC resolution pattern.
        if (runtimeId && typeof runtimeId === 'string') {
          const rt = getRuntimeByViewerAgentId(runtimeId);
          if (isManagedRuntimeRunning(rt)) {
            try {
              if (sendIPCToRuntime(rt, { type: 'todo-control', taskId: taskId || null })) {
                return res.json({ ok: true, agentId, via: 'runtimeId' });
              }
            } catch (err) {
              console.warn(`[todo_control] IPC via runtimeId ${runtimeId} failed: ${err}`);
            }
          }
        }

        // Priority 2: agentId + sessionId exact routing.
        // Do NOT fall back to pickPrimaryAgentRuntime — that would silently
        // deliver the interrupt to a different session (cross-session contamination).
        if (sessionId) {
          if (sendIPCtoSession(agentId, sessionId, { type: 'todo-control', taskId: taskId || null })) {
            return res.json({ ok: true, agentId, via: 'sessionId' });
          }
        }

        res.json({ ok: false });
      } catch (error) {
        next(error);
      }
    });
  }

  return {
    getConnectedAgents, waitForProcessExit,
    waitForManagedRuntimeReady, waitForAssemblyRuntimeReady,
    startManagedAgent, startAssemblyRuntime,
    stopManagedAgent,
    setupRoutes,
    onAgentExit: (cb) => { _exitCallbacks.push(cb); },
  };
}
