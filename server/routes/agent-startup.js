import { appendFileSync, mkdirSync, promises as fs } from 'fs';
import path from 'path';
import {
  RUNTIME_SCRIPT,
  VIEWER_PORT, APP_ORIGIN, PROJECT_ROOT,
  NO_SESSION_TOKEN,
  PROCESS_EXIT_WAIT_MS, RUNTIME_READY_WAIT_MS,
  CALL_EXECUTION_TIMEOUT_MS,
  resolveInstanceUdsPath,
  resolveUserDataDir,
} from '../shared/constants.js';
import {
  sanitizeSessionFragment, cleanSessionText, sanitizeSpawnEnv, childProcessEnv,
  getAssemblyWorkspaceDir, parseListField, log,
} from '../shared/string-helpers.js';
import { resolveRuntimeExecutor, localRuntimeBackend } from '../runtime-executor/index.js';
import { runtimeModeToExecutor, supportsSessionRuntimeMode } from '../shared/coder-runtime-policy.js';
import {
  managedAgents, assemblyRuntimeProcesses,
  getManagedRuntimeKey, listAgentRuntimes,
  getAgentRuntime, getAssemblyRuntime, buildStatus,
  isChildProcessRunning, isManagedRuntimeRunning,
  computeProcessGroupKey, findSharedProcessRuntime, listRuntimesByProcess,
} from '../shared/agent-access.js';
import {
  getPrebuiltSessionFilePath, updateSessionIndex, findPrebuiltSessionRecordShared,
} from '../shared/session-access.js';
import { readSessionSnapshotFile } from '../shared/session-file-reader.js';
import { observeRuntimeStart } from '../shared/system-diagnostics.js';
import { notifyRuntimeReady } from '../shared/runtime-hooks.js';
import { waitForViewerRuntimeReady } from '../shared/runtime-readiness.js';
import { resolveDesktopWorkspace } from '../shared/desktop-workspace.js';
import { WORKSPACE_SESSION_AGENT_IDS } from '../shared/constants.js';
import { getInternalAuthToken } from '../auth.js';
import { convergeThreadBoardOnDeliberateStop } from '../thread-control/deliberate-stop-convergence.js';
import { shouldConvergeThreadAfterRuntimeExit } from '../thread-control/runtime-stop-intent.js';
import {
  PROCESS_MODE_ISOLATED,
  PROCESS_MODE_SHARED_BY_PROJECT,
  PROCESS_MODE_SHARED_GLOBAL,
  GLOBAL_SHARED_AGENT_ID,
} from '../shared/process-mode.js';
import { releaseRuntimeState } from '../runtime-call-envelope.js';
import { withSessionOperation } from '../shared/session-operation.js';
import { getThreadIntegration } from '../thread-control/thread-integration.js';
import { featureCommunicationStore } from './feature-communication.js';
import {
  ensureAssemblyWorkspaceBase, ensureAssemblyWorkspaceDependencies,
} from './assembly-helpers.js';
import { readWorkspaceState, writeWorkspaceState } from './workspace.js';
import { readProjectIMWorkspaceConfig } from './im.js';
import { resolveOperatorHeadSessionId } from './im-operator-thread.js';
import { addOpenSession } from '../shared/open-sessions-tracker.js';
import { resolveSessionRuntimeDirectory } from '../shared/session-project.js';
import { getPhSessionGateInfo, getPhProjectGateInfo } from './ph-projects.js';
import { acquireRuntimeSpawnSlot } from './runtime-quota.js';

export function persistRuntimeDiagnostic({ agentId, sessionId, event, details = '' }) {  const logPath = path.join(resolveUserDataDir(), 'logs', 'runtime.log');
  const header = `${new Date().toISOString()} [${event}] agent=${agentId} session=${sessionId || 'none'}`;
  const line = details ? `${header}\n${details}\n` : `${header}\n`;
  try {
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(logPath, line, 'utf8');
  } catch { /* diagnostics must not affect runtime lifecycle */ }
}

/**
 * Resolve the workspace-cwd env for a managed spawn. programming-helper keeps
 * its strict requirement (session + explicit project directory, no fallback);
 * every other managed agent gets the same env channel whenever a run directory
 * is resolved (ADR-0037 D：cwd 注入通道通用化——容器执行环境把宿主绝对路径映射
 * 为 /workspace 后经同一通道下发，runtime 侧 env 值优先于索引 / state.json
 * 解析）。无目录（无会话 / 目录型 agent 未选目录）不注入，维持 runtime 侧
 * 原解析行为。
 */
export function buildSessionWorkspaceEnv(agentId, sessionId, projectDir) {
  const workspaceCwd = typeof projectDir === 'string' ? projectDir.trim() : '';
  if (sanitizeSessionFragment(agentId) === GLOBAL_SHARED_AGENT_ID) {
    if (!sessionId) return {};
    if (!workspaceCwd) {
      throw new Error('Programming Helper sessions require an explicit session project directory');
    }
    return { PROTOCLAW_SESSION_WORKSPACE_CWD: workspaceCwd };
  }
  return workspaceCwd ? { PROTOCLAW_SESSION_WORKSPACE_CWD: workspaceCwd } : {};
}

export function buildSharedSessionStartMessage({ sessionId, agentName, projectDir, handoffPath, runtime, threadHead }) {
  const workspaceCwd = typeof projectDir === 'string' ? projectDir.trim() : '';
  if (!workspaceCwd) {
    throw new Error('Shared sessions require an explicit session project directory');
  }
  return {
    type: 'add-session',
    sessionId,
    agentName,
    // Never substitute the host process cwd here. The SessionLifecycle must
    // receive the exact directory owned by this logical session.
    workspaceCwd,
    handoffPath: handoffPath || null,
    ...(threadHead ? { threadHead } : {}),
    runtime: {
      sessionType: runtime?.sessionType || null,
      modelPresetRole: runtime?.modelPresetRole || null,
    },
  };
}

export function resolveManagedProcessPlacement(agent, sessionRecord, resolvedProjectDir) {
  const agentId = sanitizeSessionFragment(agent?.id);
  // ticket 042：项目会话的运行目录由调用方先经 resolveSessionRuntimeDirectory
  // 从项目表解析（resolvedProjectDir 传入）；缺省时沿用 openDirectory（目录
  // 会话语义）。processGroupKey 跟随解析后的目录——同路径项目/目录会话按现有
  // 进程模式分组，不因项目配置强制改变进程形态。
  const projectDir = typeof resolvedProjectDir === 'string'
    ? resolvedProjectDir.trim()
    : (typeof sessionRecord?.openDirectory === 'string'
      ? sessionRecord.openDirectory.trim()
      : '');
  const processMode = agent?.processMode || PROCESS_MODE_ISOLATED;

  if (!projectDir) {
    return { processMode, projectDir, processGroupKey: null };
  }
  if (processMode !== PROCESS_MODE_SHARED_BY_PROJECT && processMode !== PROCESS_MODE_SHARED_GLOBAL) {
    return { processMode, projectDir, processGroupKey: null };
  }
  if (processMode === PROCESS_MODE_SHARED_GLOBAL && agentId !== GLOBAL_SHARED_AGENT_ID) {
    return { processMode: PROCESS_MODE_ISOLATED, projectDir, processGroupKey: null };
  }

  return {
    processMode,
    projectDir,
    processGroupKey: computeProcessGroupKey(agentId, projectDir, processMode),
  };
}

// ── Agent Startup ────────────────────────────────────────────────
// Factory that produces all process-spawning and runtime-readiness
// functions. Dependencies are injected to avoid circular imports
// and to share mutable state (exitCallbacks array).

export function createAgentStartupFns(deps) {
  const {
    sessionApi,
    requireAgentLight,
    resolveRuntimeDisplayName,
    readViewerJson,
    exitCallbacks,
    onCoderJobDispatch,
    onCoderSessionExit,
    manualStop,
    recordStartup,
  } = deps;

  async function waitForProcessExit(child, timeoutMs = PROCESS_EXIT_WAIT_MS) {
    if (!isChildProcessRunning(child)) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.removeListener('exit', resolve);
        resolve();
      }, timeoutMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  function waitForManagedRuntimeReady(agentId, timeoutMs = RUNTIME_READY_WAIT_MS, sessionId = undefined) {
    return waitForViewerRuntimeReady(() => getAgentRuntime(agentId, sessionId), readViewerJson, timeoutMs);
  }

  function waitForAssemblyRuntimeReady(sessionId, timeoutMs = RUNTIME_READY_WAIT_MS) {
    return waitForViewerRuntimeReady(() => getAssemblyRuntime(sessionId), readViewerJson, timeoutMs);
  }

  async function startManagedAgent(agent, selectedSessionId = undefined, runtimeOptions = {}) {
    const requestedSessionId = typeof selectedSessionId === 'string' && selectedSessionId
      ? sanitizeSessionFragment(selectedSessionId)
      : (selectedSessionId === null ? null : undefined);
    let preferredSessionId = null;
    if (requestedSessionId === undefined && sanitizeSessionFragment(agent?.id) === 'qqbot') {
      // ADR-0042：接线员线程唯一引用解析（operatorThreadId → head 会话）。
      // 不回退 receptionistSessionId——存量接线员会话不换算线程身份，升级后
      // 首次 conversation/start 建立首代接线员线程。
      preferredSessionId = await resolveOperatorHeadSessionId({
        integration: getThreadIntegration(),
        readConfig: () => readProjectIMWorkspaceConfig(),
      });
    }
    const existing = getAgentRuntime(agent.id, requestedSessionId);
    const resolvedSessionId = requestedSessionId !== undefined
      ? requestedSessionId
      : (preferredSessionId || existing?.selectedSessionId || agent.workspace_sessions?.activeSessionId || null);

    return withSessionOperation(agent.id, resolvedSessionId, 'start', () =>
      startManagedSession(agent, resolvedSessionId, runtimeOptions));
  }

  async function startManagedSession(agent, resolvedSessionId, runtimeOptions) {
    const startTime = performance.now();
    const existing = getAgentRuntime(agent.id, resolvedSessionId);
    const thread = resolvedSessionId
      ? await getThreadIntegration().findThreadBySession(agent.id, resolvedSessionId)
      : null;
    let sessionRuntimeMode = runtimeOptions?.runtimeMode;
    // 会话记录一次读取、全程复用：下方校验 / handoff 注入 / placement 三段
    // 都只需要本会话这一条记录。此前三段各调一次 readSessionIndex——创建/
    // 提交刚让读缓存失效，第一次是全量 DB 载入，后两次还要各付一次全量
    // structuredClone。共享快照返回只读 record（缓存对象的一部分），本函数
    // 内不得改写。
    let sessionRecord = null;
    if (resolvedSessionId) {
      await getThreadIntegration().assertSessionStartable(agent.id, resolvedSessionId);
      sessionRecord = await findPrebuiltSessionRecordShared(agent.id, resolvedSessionId);
      // coder：策略要求固定模式，无记录回退 standard（含改造前的老会话）。
      // programming-helper：未选择的会话不强制（保持 env 实验开关 / 默认本地现状）。
      if (agent.id === 'coder') sessionRuntimeMode ||= sessionRecord?.metadata?.runtimeMode || 'standard';
      else if (sessionRecord?.metadata?.runtimeMode) sessionRuntimeMode ||= sessionRecord.metadata.runtimeMode;
      if (!sessionRecord || sessionRecord.archived) {
        throw Object.assign(new Error(sessionRecord ? 'Restore the archived session before starting it' : 'Session not found'), {
          code: sessionRecord ? 'session_archived' : 'session_not_found', status: sessionRecord ? 409 : 404, statusCode: sessionRecord ? 409 : 404,
        });
      }
    }
    // ticket 046：PH 归属释放窗口（项目改绑 / 会话归属转移）先于一切复用与
    // 启动判定。下方 existing 复用会直接返回按旧归属装配的存活实例；spawn
    // 会按旧索引记录绑旧目录——两者都会在转移落盘后变成幽灵实例，必须在此
    // 提前拒绝（无窗口时空表短路，热路径零成本）。
    const phSessionGate = resolvedSessionId ? getPhSessionGateInfo(resolvedSessionId) : null;
    if (phSessionGate) {
      const error = new Error(phSessionGate.message);
      error.statusCode = 409;
      error.code = phSessionGate.code;
      throw error;
    }

    if (sanitizeSessionFragment(agent?.id) === 'qqbot') {
      const siblings = listAgentRuntimes(agent.id).filter((rt) =>
        isManagedRuntimeRunning(rt)
        && rt !== existing
      );
      for (const rt of siblings) {
        rt.stopped = true;
        rt.process.kill('SIGTERM');
      }
      await Promise.all(siblings.map((rt) => waitForProcessExit(rt.process)));
    }

    if (resolvedSessionId && !runtimeOptions?.extraEnv?.PROTOCLAW_HANDOFF_PATH) {
      try {
        if (sessionRecord?.metadata?.handoffPath) {
          // Only pass handoff env when the session has no persisted messages yet.
          // If the session file already exists and contains messages, the handoff
          // was already consumed on first boot and re-injecting would duplicate
          // seed messages with conflicting turn values.
          //
          // branch 注入包（ADR-0034 §4.1）例外：分支快照创建时本就带边界前的
          // 历史消息，消息数守卫对它恒假；它传递的是 Feature continuity（非
          // seed 消息），runtime 首启导入后自删注入文件，不会重复注入。
          let shouldInjectHandoff = true;
          let handoffIsBranch = false;
          try {
            const rawHandoff = await fs.readFile(sessionRecord.metadata.handoffPath, 'utf8');
            handoffIsBranch = JSON.parse(rawHandoff)?.mode === 'branch';
          } catch {
            // handoff 文件缺失（已消费）或损坏：按非 branch 走消息数守卫——
            // 分支会话有消息则不注入（消费侧 loadRuntimeHandoffFromPath 亦容错）。
          }
          if (!handoffIsBranch) {
            try {
              const sessionPath = getPrebuiltSessionFilePath(agent.id, resolvedSessionId);
              const snapshot = await readSessionSnapshotFile(sessionPath);
              const messages = snapshot?.runtime?.context?.messages;
              if (Array.isArray(messages) && messages.length > 0) {
                shouldInjectHandoff = false;
              }
            } catch {
              // Session file doesn't exist or is unreadable — safe to inject
            }
          }
          if (shouldInjectHandoff) {
            runtimeOptions = {
              ...runtimeOptions,
              extraEnv: {
                ...(runtimeOptions?.extraEnv || {}),
                PROTOCLAW_HANDOFF_PATH: sessionRecord.metadata.handoffPath,
              },
            };
          }
        }
      } catch {}
    }

    if (existing?.stopping) {
      const error = new Error('Session runtime is closing; wait for retirement before starting it again');
      error.code = 'session_closing';
      error.statusCode = 409;
      throw error;
    }
    if (isManagedRuntimeRunning(existing)) {
      if (!resolvedSessionId || existing.selectedSessionId === resolvedSessionId) {
        return buildStatus(agent.id, resolvedSessionId);
      }

      existing.stopped = true;
      existing.process.kill('SIGTERM');
      await waitForProcessExit(existing.process);
    }

    // A stopped shared-session entry can legitimately reference a process that
    // remains alive for sibling sessions. Do not wait for that whole process
    // before re-adding this session.
    if (isChildProcessRunning(existing?.process) && existing.stopped && !existing.processGroupKey) {
      await waitForProcessExit(existing.process);
    }

    const runtimeDisplayName = await resolveRuntimeDisplayName(agent, resolvedSessionId);

    // ── Shared-process decision ──────────────────────────────
    // `shared-by-project` groups sessions by project path; `shared-global`
    // groups programming-helper sessions across projects. Both modes retain
    // the target session's projectDir and pass it as workspaceCwd below.
    let processMode = agent.processMode || PROCESS_MODE_ISOLATED;
    let processGroupKey = null;
    let projectDir = '';
    let sessionRecordType = null;
    // sessionRecord 复用函数开头的共享只读快照，此处不再重读索引。
    // （原实现此处重读失败时静默回退 agent 级默认形态；快照读取失败在上方
    // 校验段就会抛出，语义只收窄了"两次读取间索引恰好变不可读"的瞬态。）
    // ticket 042：项目会话的运行目录以项目表当前记录为权威（改绑后跟随新
    // 目录），openDirectory 只是创建时的目录记录。项目身份无法解析时直接
    // 报错——绝不退回 openDirectory 旧记录或 workspace 当前目录继续运行。
    // 解析放在上面的 try 之外：项目身份失效是确定性错误，不能被索引读取
    // 容错吞掉。
    if (sessionRecord) {
      // ticket 046：归属窗口（改绑 / 转移 / 归档 / 删除）内拒绝按旧表启动，
      // 否则新 runtime 会绑到旧目录、窗口落盘后变成幽灵实例。
      const recordProjectId = cleanSessionText(sessionRecord?.projectId);
      if (recordProjectId) {
        const projectGate = getPhProjectGateInfo(recordProjectId);
        if (projectGate) {
          const error = new Error(projectGate.message);
          error.statusCode = 409;
          error.code = projectGate.code;
          throw error;
        }
      }
      const sessionProjectDir = resolveSessionRuntimeDirectory(sessionRecord, { sessionId: resolvedSessionId });
      sessionRecordType = cleanSessionText(sessionRecord?.sessionType) || null;
      if (agent.id === 'coder') sessionRuntimeMode ||= sessionRecord?.metadata?.runtimeMode || 'standard';
      else if (sessionRecord?.metadata?.runtimeMode) sessionRuntimeMode ||= sessionRecord.metadata.runtimeMode;
      const placementAgent = supportsSessionRuntimeMode(agent.id) && sessionRuntimeMode === 'container'
        ? { ...agent, processMode: PROCESS_MODE_ISOLATED }
        : agent;
      const placement = resolveManagedProcessPlacement(placementAgent, sessionRecord, sessionProjectDir || undefined);
      processMode = placement.processMode;
      projectDir = placement.projectDir;
      processGroupKey = placement.processGroupKey;
    }
    // Runtime startup carries the session record's run-form tag (e.g.
    // 'exploration') for agents that branch on it. When the caller does not
    // pass an explicit type, fall back to the session index record so every
    // path (restart, activate, resume) carries it consistently. The tag is
    // not an identity (ADR-0025).
    if (sessionRecordType && !runtimeOptions?.extraEnv?.PROTOCLAW_SESSION_TYPE) {
      runtimeOptions = {
        ...runtimeOptions,
        extraEnv: {
          ...(runtimeOptions?.extraEnv || {}),
          PROTOCLAW_SESSION_TYPE: sessionRecordType,
        },
      };
    }
    // 两种启动载具共用同一身份来源。历史成员和尚未换入的 successor 均不冒领 head。
    // 代际沿用框架推导（包括 legacy 记录），避免和投递侧的身份口径分叉。
    const threadHead = thread && thread.headSessionId === resolvedSessionId
      ? { threadId: thread.threadId, headGeneration: getThreadIntegration().resolveHeadGeneration(thread) }
      : null;
    if (processGroupKey && resolvedSessionId) {
      const existingShared = findSharedProcessRuntime(processGroupKey);
        if (existingShared) {
          // ── Join existing shared process via IPC ──
          if (existingShared.process?.__isContainerRuntime) {
            // ADR-0037 M6：容器共享进程无父子 IPC 通道，add-session join 不可用
            // （bootstrap spawn 可走容器，但兄弟会话加入是本地 IPC 语义）。显式
            // 报错给出出路，不静默降级。
            throw Object.assign(
              new Error('容器执行形态不支持共享进程加入新会话（add-session 需本地 IPC）。请停止该容器 runtime 后重试，或将该 agent 的执行环境切回 local。'),
              { statusCode: 409, code: 'container_shared_join_unsupported' },
            );
          }
          const trace = observeRuntimeStart(recordStartup, agent.id, 'reuse-process', startTime);
          trace.phase('host-preparation');
          const sharedRuntime = {
            key: getManagedRuntimeKey(agent.id, resolvedSessionId),
            agentId: agent.id,
            id: agent.id,
            process: existingShared.process,
            startedAt: new Date().toISOString(),
            exitCode: null,
            stopped: false,
            viewerAgentId: null,
            selectedSessionId: resolvedSessionId || null,
            ready: false,
            creationOperationId: runtimeOptions?.creationOperationId,
            sessionType: runtimeOptions?.extraEnv?.PROTOCLAW_SESSION_TYPE || null,
            processGroupKey,
            // 加入既有共享进程的记录：创建失败回滚时只收敛本侧记录、绝不杀进程。
            // 冷启动记录同样携带 processGroupKey（供后续共享复用），不能用它判断。
            joinedExistingSharedProcess: true,
          };
          managedAgents.set(sharedRuntime.key, sharedRuntime);

          // Wait for session-ready / session-error IPC reply
          //
          // 会话就绪握手有两条自愈路径（wt-a258c93b 事故修复）：
          // A. 迟到就绪接受：runtime 侧加载慢于宿主等待上限时，请求超时返回
          //    失败，但等待现场保留（LATE_READY_GRACE_MS）。迟到的
          //    session-ready 仍回填托管记录并触发线程补投——否则宿主与
          //    runtime 状态错位（runtime 已加载、宿主无记录）后，线程输入
          //    会永久滞留 pending，重启恢复也撞死锁。
          // B. already-exists 对账：runtime 报 session already exists 说明会话
          //    已在该进程（历史错位或重复加入），经 query-session-identity
          //    拿回身份重建宿主记录，而非将调用方拒之门外。
          const LATE_READY_GRACE_MS = 120_000;
          const finalizeAdopted = (viewerAgentId, note) => {
            if (existingShared.stopped) {
              // 进程已死（共享代表记录被退出处理标记）——回填指向死进程的
              // 记录只会制造假就绪，交给恢复扫描重拉。
              persistRuntimeDiagnostic({
                agentId: agent.id,
                sessionId: resolvedSessionId,
                event: 'shared-session-adopt-skipped',
                details: `reason=shared-process-stopped\n${note}\nruntimePid=${existingShared.process.pid || 'unknown'}`,
              });
              return;
            }
            sharedRuntime.viewerAgentId = viewerAgentId;
            sharedRuntime.ready = true;
            managedAgents.set(sharedRuntime.key, sharedRuntime);
            if (resolvedSessionId) {
              addOpenSession(agent.id, resolvedSessionId).catch(e => console.warn(e));
            }
            trace.phase('shared-session-load');
            trace.finish('ready');
            notifyRuntimeReady(agent.id, resolvedSessionId || null);
            persistRuntimeDiagnostic({
              agentId: agent.id,
              sessionId: resolvedSessionId,
              event: 'shared-session-adopted',
              details: `${note}\nruntimePid=${existingShared.process.pid || 'unknown'}`,
            });
          };
          const readyResult = await new Promise((resolve, reject) => {
            let requestSettled = false; // 请求级结果（HTTP 响应）已定
            let identityQueried = false; // 已发出 already-exists 对账查询
            const teardown = () => {
              clearTimeout(requestTimer);
              clearTimeout(lateTimer);
              existingShared.process.removeListener('message', handler);
            };
            const requestTimer = setTimeout(() => {
              requestSettled = true;
              const error = new Error(`add-session timeout after ${RUNTIME_READY_WAIT_MS}ms`);
              error.code = 'add-session-timeout';
              persistRuntimeDiagnostic({
                agentId: agent.id,
                sessionId: resolvedSessionId,
                event: 'shared-session-timeout',
                details: `${error.message}\nruntimePid=${existingShared.process.pid || 'unknown'}\nruntimeOutputTail:\n${existingShared.process.__runtimeOutputTail || '(no output captured)'}`,
              });
              reject(error); // 请求失败返回，但等待现场保留（迟到就绪仍可回填）
            }, RUNTIME_READY_WAIT_MS);
            // 迟到窗口兜底：宽限期内仍无 runtime 侧响应则彻底放弃等待。
            const lateTimer = setTimeout(() => {
              existingShared.process.removeListener('message', handler);
              managedAgents.delete(sharedRuntime.key);
            }, LATE_READY_GRACE_MS);

            const handler = (msg) => {
              if (!msg || typeof msg !== 'object') return;
              if (msg.sessionId !== resolvedSessionId) return;
              if (msg.type === 'runtime-identity') {
                if (msg.agentId !== agent.id || msg.sessionId !== resolvedSessionId) return;
                const viewerAgentId = cleanSessionText(msg.viewerAgentId);
                if (!viewerAgentId) return;
                sharedRuntime.viewerAgentId = viewerAgentId;
                try {
                  if (manualStop) sharedRuntime.stopBinding = manualStop.bind(sharedRuntime, msg.runtimeInstanceId, threadHead);
                  existingShared.process.send({ ...msg, type: 'runtime-identity-accepted', stopBinding: sharedRuntime.stopBinding });
                } catch (error) {
                  log(agent.id, `Could not bind shared runtime turn control: ${error.message}`, 'error');
                  return;
                }
                if (identityQueried) {
                  // already-exists 对账响应：runtime 侧会话早已就绪，身份回填
                  // 即视为加入成功，不再等待 session-ready。
                  teardown();
                  if (requestSettled) {
                    finalizeAdopted(viewerAgentId, 'adopted-via-identity-query-late');
                  } else {
                    requestSettled = true;
                    resolve({ viewerAgentId, note: 'adopted-via-identity-query' });
                  }
                }
                return;
              }
              if (msg.type === 'session-ready') {
                const viewerAgentId = cleanSessionText(msg.viewerAgentId);
                if (requestSettled) {
                  // 迟到就绪：请求已失败返回，回填记录并触发补投（路径 A）。
                  existingShared.process.removeListener('message', handler);
                  clearTimeout(lateTimer);
                  finalizeAdopted(viewerAgentId, 'late-session-ready');
                  return;
                }
                teardown();
                resolve(msg);
              } else if (msg.type === 'session-error') {
                if (msg.error === 'session already exists') {
                  // 会话已在 runtime 进程内（历史错位或重复加入）：对账而非
                  // 失败（路径 B）。无论请求是否已超时，身份回填都可修复错位
                  // ——超时后 runtime 侧若早已加载完，session-ready 不会再来，
                  // 对账是唯一出路。身份响应由 runtime-identity 分支统一处理。
                  identityQueried = true;
                  persistRuntimeDiagnostic({
                    agentId: agent.id,
                    sessionId: resolvedSessionId,
                    event: 'shared-session-reconcile',
                    details: `reason=session-already-exists\nrequestSettled=${requestSettled}\nruntimePid=${existingShared.process.pid || 'unknown'}`,
                  });
                  existingShared.process.send({
                    type: 'query-session-identity',
                    sessionId: resolvedSessionId,
                  });
                  return;
                }
                if (requestSettled) {
                  // 迟到的失败消息：彻底放弃等待。
                  existingShared.process.removeListener('message', handler);
                  clearTimeout(lateTimer);
                  managedAgents.delete(sharedRuntime.key);
                  return;
                }
                teardown();
                persistRuntimeDiagnostic({
                  agentId: agent.id,
                  sessionId: resolvedSessionId,
                  event: 'shared-session-error',
                  details: `runtimePid=${existingShared.process.pid || 'unknown'}\n${msg.error || 'session-error'}\nruntimeOutputTail:\n${existingShared.process.__runtimeOutputTail || '(no output captured)'}`,
                });
                reject(new Error(msg.error || 'session-error'));
              }
            };
            existingShared.process.on('message', handler);

            existingShared.process.send(buildSharedSessionStartMessage({
              sessionId: resolvedSessionId,
              agentName: runtimeDisplayName,
              projectDir,
              handoffPath: runtimeOptions?.extraEnv?.PROTOCLAW_HANDOFF_PATH,
              threadHead,
              runtime: {
                sessionType: runtimeOptions?.extraEnv?.PROTOCLAW_SESSION_TYPE,
                modelPresetRole: runtimeOptions?.extraEnv?.PROTOCLAW_MODEL_PRESET_ROLE,
              },
            }));
          }).catch(err => {
            trace.phase('shared-session-load');
            trace.finish(err?.code === 'add-session-timeout' ? 'readiness-timeout' : 'failed');
            // 超时（可能迟到）保留托管记录等待回填；确定性失败才清除。
            if (err?.code !== 'add-session-timeout') {
              managedAgents.delete(sharedRuntime.key);
            }
            throw err;
          });

          sharedRuntime.viewerAgentId = readyResult.viewerAgentId;
          sharedRuntime.ready = true;
          trace.phase('shared-session-load');
          trace.finish('ready', readyResult.startupTimings);
          notifyRuntimeReady(agent.id, resolvedSessionId || null);
          if (resolvedSessionId) {
            addOpenSession(agent.id, resolvedSessionId).catch(e => console.warn(e));
          }
          return buildStatus(agent.id, resolvedSessionId);
      }
    }

    const runtimeCwd = agent.id === 'agent-studio' && projectDir
      ? projectDir
      : (WORKSPACE_SESSION_AGENT_IDS.has(agent.id) ? PROJECT_ROOT : resolveDesktopWorkspace());
    // ADR-0037 M4：托管 spawn 经执行后端 seam（实验形态 env 开关选择，本地后端
    // 为默认）。handle 即 ChildProcess（增补语义事件与 output tail），下游托管
    // 记录与生命周期接线不变。
    // 配额限制的是实际新建的 runtime 进程。共享进程 join 已在上方返回，
    // 只有到达此处才需要占用一个 runtime 并发名额。
    const releaseRuntimeSlot = await acquireRuntimeSpawnSlot({
      agentId: agent.id,
      permissions: agent.permissions,
    });
    const forcedExecutor = supportsSessionRuntimeMode(agent.id) ? runtimeModeToExecutor(sessionRuntimeMode) : null;
    const backend = forcedExecutor
      ? resolveRuntimeExecutor({ agentId: agent.id, processMode, env: { CLAW_RUNTIME_EXECUTOR: forcedExecutor } })
      : resolveRuntimeExecutor({ agentId: agent.id, processMode });
    // ADR-0037 容器修订：容器 runtime 不直连 index.db（索引读走平台 HTTP，
    // CLAW_SESSION_INDEX_REMOTE=1 由容器后端注入），WAL 锁跨界互斥问题域
    // 消失——宿主连接无需驱逐，本地与容器会话可并存。
    const trace = observeRuntimeStart(recordStartup, agent.id, 'new-process', startTime);
    trace.phase('host-preparation');
    let child;
    try {
      child = backend.start({
      argv: [RUNTIME_SCRIPT, agent.relativeDir, agent.id, runtimeDisplayName, resolvedSessionId || NO_SESSION_TOKEN],
      cwd: runtimeCwd,
      ipc: true,
      env: sanitizeSpawnEnv({
        ...childProcessEnv(),
        AGENTDEV_DEBUG_TRANSPORT: 'viewer-worker',
        AGENTDEV_VIEWER_PORT: String(VIEWER_PORT),
        AGENTDEV_UDS_PATH: resolveInstanceUdsPath(),
        PROTOCLAW_SERVER_ORIGIN: APP_ORIGIN,
        PROTOCLAW_INTERNAL_TOKEN: getInternalAuthToken(),
        PROTOCLAW_PREBUILT_AGENT_ID: String(agent.id || ''),
        PROTOCLAW_PREBUILT_SESSION_ID: resolvedSessionId || '',
        ...(runtimeOptions?.extraEnv && typeof runtimeOptions.extraEnv === 'object' ? runtimeOptions.extraEnv : {}),
        PROTOCLAW_THREAD_ID: threadHead?.threadId,
        PROTOCLAW_HEAD_GENERATION: threadHead?.headGeneration,
        ...buildSessionWorkspaceEnv(agent.id, resolvedSessionId, projectDir),
      }),
      });
    } catch (error) {
      trace.finish('spawn-failed');
      releaseRuntimeSlot?.();
      throw error;
    }
    trace.phase('spawn-request');

    const runtime = {
      key: getManagedRuntimeKey(agent.id, resolvedSessionId),
      agentId: agent.id,
      id: agent.id,
      process: child,
      startedAt: new Date().toISOString(),
      exitCode: null,
      stopped: false,
      viewerAgentId: null,
      selectedSessionId: resolvedSessionId || null,
      ready: false,
      creationOperationId: runtimeOptions?.creationOperationId,
      sessionType: runtimeOptions?.extraEnv?.PROTOCLAW_SESSION_TYPE || null,
      processGroupKey: processGroupKey || null,
      joinedExistingSharedProcess: false,
    };

    managedAgents.set(runtime.key, runtime);
    if (onCoderJobDispatch && ['programming-helper', 'coder'].includes(agent.id) && typeof child.send === 'function') {
      child.on('message', (message) => {
        if (message?.type === 'coder-job-dispatch-request') void onCoderJobDispatch(child, message);
      });
    }
    releaseRuntimeSlot?.();
    // 语义事件消费面（执行后端翻译；本地 IPC 与容器注册协议 M6 共用同一消费
    // 面，tail 维护与消息翻译见 runtime-executor/local-backend.js）。
    child.on('session-exited', ({ sessionId, persisted, coderExecutionExits }) => {
      const retired = listRuntimesByProcess(child).find(rt => rt.selectedSessionId === sessionId);
      if (retired) {
        if (retired.agentId === 'coder') onCoderSessionExit?.(retired, coderExecutionExits);
        retired.persistenceConfirmed = persisted === true;
        retired.stopped = true;
        manualStop?.retire(retired);
        releaseRuntimeState(retired.key);
        featureCommunicationStore.closeSession(retired.agentId, retired.selectedSessionId);
      }
    });

    child.on('identity', (evt) => {
      if (evt.agentId !== agent.id || evt.sessionId !== (resolvedSessionId || null)) return;

      // The child must publish its session ownership before registering with
      // ViewerWorker. Acknowledge only after the managed runtime record is
      // updated, making this the authoritative identity handoff boundary.
      if (managedAgents.get(runtime.key) !== runtime || runtime.stopped || runtime.stopping) return;
      runtime.viewerAgentId = evt.viewerAgentId;
      trace.phase('runtime-bootstrap-to-identity');
      try {
        if (manualStop && resolvedSessionId) {
          runtime.stopBinding = manualStop.bind(runtime, evt.runtimeInstanceId, threadHead);
        }
        evt.accept(runtime.stopBinding);
      } catch (error) {
        log(agent.id, `Could not bind runtime turn control: ${error.message}`, 'error');
      }
    });

    child.on('output', ({ stream, text }) => {
      if (stream === 'stderr') {
        log(agent.id, text.trim(), 'error');
        return;
      }
      const match = text.match(/Viewer Agent ID:\s*([^\s]+)/);
      if (match) {
        runtime.viewerAgentId = match[1];
      }
      if (text.includes('[ProtoClaw Runtime] READY session=')) {
        trace.phase('runtime-bootstrap-to-ready');
        let timings;
        const payload = /\[ProtoClaw Runtime\] READY session=\S+ timing=(\{[^\r\n]{1,512}\})/.exec(text)?.[1];
        if (payload) {
          try { timings = JSON.parse(payload); } catch { /* Keep the host timings. */ }
        }
        trace.finish('ready', timings);
        runtime.ready = true;
        // Notify runtime-ready hook (for event-driven dispatch schedules)
        notifyRuntimeReady(agent.id, resolvedSessionId || null);
        // Track open session for post-restart recovery
        if (resolvedSessionId) {
          addOpenSession(agent.id, resolvedSessionId).catch(e => console.warn(e));
        }
      }
      log(agent.id, text.trim());
    });

    child.on('exit', (code, signal) => {
      trace.phase('runtime-bootstrap');
      trace.finish('exited-before-ready');
      // Mark ALL runtimes sharing this process as stopped
      const sharedRuntimes = listRuntimesByProcess(child);
      for (const rt of sharedRuntimes) {
        // 只有用户显式停止会话才按 deliberate 收敛；宿主关闭和意外退出
        // 保留未收到轮次结束事件的看板记录，不把进程退出当作任务完成。
        const deliberate = shouldConvergeThreadAfterRuntimeExit(rt);
        rt.exitCode = code;
        rt.signalCode = signal || child.signalCode || null;
        rt.stopped = true;
        manualStop?.retire(rt);
        releaseRuntimeState(rt.key);
        if (rt.selectedSessionId) featureCommunicationStore.closeSession(rt.agentId || agent.id, rt.selectedSessionId);
        if (deliberate && rt.selectedSessionId) {
          // 进程退出确认后收敛：事件流已终止，无迟到事件反转窗口
          convergeThreadBoardOnDeliberateStop(rt.agentId || agent.id, rt.selectedSessionId)
            .catch(() => { /* 收敛失败不阻断 exit 善后 */ });
        }
      }
      const exitSummary = `process exited with code ${code ?? 'null'} signal ${signal || child.signalCode || 'none'}`;
      log(agent.id, exitSummary);
      if (code !== 0 || signal || child.signalCode) {
        persistRuntimeDiagnostic({
          agentId: agent.id,
          sessionId: resolvedSessionId,
          event: 'runtime-process-exit',
          details: `${exitSummary}\npid=${child.pid || 'unknown'}\nruntimeOutputTail:\n${child.__runtimeOutputTail || '(no output captured)'}`,
        });
      }

      // 通知外部回调（如群聊模块需要在 agent 死亡时闭环）
      // Notify for every session that was sharing this process
      for (const rt of sharedRuntimes) {
        for (const cb of exitCallbacks) {
          try {
            cb(rt.agentId || agent.id, rt.selectedSessionId || null, code, rt.key);
          } catch (e) {
            console.error('[agent-startup] exit callback error:', e);
          }
        }
      }
    });

    child.on('error', (error) => {
      trace.finish('spawn-failed');
      persistRuntimeDiagnostic({
        agentId: agent.id,
        sessionId: resolvedSessionId,
        event: 'runtime-process-error',
        details: `pid=${child.pid || 'unknown'}\n${error.stack || error.message}`,
      });
      const current = managedAgents.get(runtime.key);
      if (current) {
        current.exitCode = 1;
        current.stopped = true;
        releaseRuntimeState(current.key);
      }
      log(agent.id, `failed to start: ${error.message}`, 'error');
    });

    return buildStatus(agent.id, resolvedSessionId);
  }

  async function startAssemblyRuntime(sessionId, agentId = 'agent-creator', preActivatedSession = null, preloadedWorkspaceState = null) {
    const _t0 = Date.now();
    console.log(`[PERF] startAssemblyRuntime BEGIN session=${sessionId} agent=${agentId} hasSession=${!!preActivatedSession} hasState=${!!preloadedWorkspaceState}`);
    const agent = await requireAgentLight(agentId || 'agent-creator');
    let session = preActivatedSession || await sessionApi.activatePrebuiltSession(agent.id, sessionId);
    if (!preActivatedSession) {
      console.log(`[PERF] startAssemblyRuntime activatePrebuiltSession (${Date.now() - _t0}ms)`);
    } else {
      console.log(`[PERF] startAssemblyRuntime using pre-activated session (${Date.now() - _t0}ms)`);
    }
    const normalizedSessionId = sanitizeSessionFragment(session.id);
    const existing = getAssemblyRuntime(normalizedSessionId);

    if (isManagedRuntimeRunning(existing)) {
      return existing;
    }

    const workspaceState = preloadedWorkspaceState || await readWorkspaceState(agent.id).catch(() => ({ forms: {}, openDirectory: '', updatedAt: null }));
    if (!preloadedWorkspaceState) {
      console.log(`[PERF] startAssemblyRuntime readWorkspaceState (${Date.now() - _t0}ms)`);
    }
    const assemblyForm = workspaceState?.forms?.['assembly-form'] || {};
    const runtimeDisplayName = cleanSessionText(session.agentName)
      || cleanSessionText(assemblyForm.assembly_name)
      || 'assembled-agent';
    const assemblyWorkspace = cleanSessionText(assemblyForm.env_dir) || getAssemblyWorkspaceDir(runtimeDisplayName);
    const selectedFeatures = parseListField(assemblyForm.selected_features);
    const customWorkdir = cleanSessionText(assemblyForm.workdir);
    const runtimeWorkdir = customWorkdir || assemblyWorkspace;

    if (cleanSessionText(session.openDirectory) !== assemblyWorkspace) {
      // 目录改写只动索引（归属字段，不是派生字段），返回面由索引记录本身组装
      // ——ADR-0062 决策 2：读路径不读会话文件。
      let updatedSession = session;
      await updateSessionIndex(agent.id, (index) => {
        const sessions = index.sessions.map((item) => item.id === session.id
          ? { ...item, openDirectory: assemblyWorkspace, updatedAt: new Date().toISOString() }
          : item);
        updatedSession = sessions.find((item) => item.id === session.id) || session;
        return { ...index, sessions };
      });
      session = updatedSession;
    }

    await ensureAssemblyWorkspaceBase(assemblyWorkspace, runtimeDisplayName);
    console.log(`[PERF] startAssemblyRuntime ensureBase (${Date.now() - _t0}ms)`);
    const installResult = await ensureAssemblyWorkspaceDependencies(assemblyWorkspace, selectedFeatures);
    console.log(`[PERF] startAssemblyRuntime ensureDeps (${Date.now() - _t0}ms) skipped=${installResult.skipped}`);
    if (installResult.installedPackages.length > 0) {
      log(`assembly:${normalizedSessionId}`, `refreshed feature dependencies: ${installResult.installedPackages.join(', ')}`);
    }
    await writeWorkspaceState(agent.id, {
      forms: {
        ...(workspaceState?.forms || {}),
        'assembly-form': {
          ...assemblyForm,
          assembly_name: runtimeDisplayName,
          env_created: '1',
          env_dir: assemblyWorkspace,
          env_configured_name: runtimeDisplayName,
          env_configured_features: selectedFeatures.join('\n'),
          env_status: 'ready',
          env_status_message: selectedFeatures.length > 0
            ? `Runtime dependencies refreshed for ${selectedFeatures.length} feature(s).`
            : 'Runtime dependencies refreshed.',
        },
      },
      openDirectory: assemblyWorkspace,
    });
    console.log(`[PERF] startAssemblyRuntime writeWorkspaceState (${Date.now() - _t0}ms)`);
    const spawnArgs = [
      String(RUNTIME_SCRIPT),
      String(agent.relativeDir || ''),
      String(agent.id || ''),
      String(runtimeDisplayName || ''),
      String(normalizedSessionId || ''),
    ];
    // ADR-0037 M4：assembly 路径经同一 seam 形状，固定本地后端（容器后端不接
    // 通——agent-creator 已隐藏，低价值）。
    const child = localRuntimeBackend.start({
      argv: spawnArgs,
      cwd: PROJECT_ROOT,
      ipc: false,
      env: sanitizeSpawnEnv({
        ...childProcessEnv(),
        AGENTDEV_DEBUG_TRANSPORT: 'viewer-worker',
        AGENTDEV_VIEWER_PORT: String(VIEWER_PORT),
        AGENTDEV_UDS_PATH: resolveInstanceUdsPath(),
        PROTOCLAW_PREBUILT_AGENT_ID: String(agent.id || ''),
        PROTOCLAW_INTERNAL_TOKEN: getInternalAuthToken(),
        PROTOCLAW_PREBUILT_SESSION_ID: normalizedSessionId,
        PROTOCLAW_ASSEMBLY_RUNTIME: '1',
        PROTOCLAW_ASSEMBLY_WORKSPACE: runtimeWorkdir,
      }),
    });

    const runtime = {
      agentId: agent.id,
      sessionId: normalizedSessionId,
      requestedName: runtimeDisplayName,
      workspaceDir: runtimeWorkdir,
      installedPackages: selectedFeatures,
      process: child,
      startedAt: new Date().toISOString(),
      exitCode: null,
      viewerAgentId: null,
      ready: false,
      stopped: false,
    };

    assemblyRuntimeProcesses.set(normalizedSessionId, runtime);
    console.log(`[PERF] startAssemblyRuntime process SPAWNED (${Date.now() - _t0}ms) pid=${child.pid}`);

    child.on('output', ({ stream, text }) => {
      if (stream === 'stderr') {
        log(`assembly:${normalizedSessionId}`, text.trimEnd(), 'error');
        return;
      }
      log(`assembly:${normalizedSessionId}`, text.trimEnd());
      const viewerMatch = text.match(/Viewer Agent ID:\s*(\S+)/);
      if (viewerMatch) {
        runtime.viewerAgentId = viewerMatch[1];
        console.log(`[PERF] startAssemblyRuntime viewerAgentId=${viewerMatch[1]} (${Date.now() - _t0}ms)`);
      }
      if (text.includes('READY session=')) {
        runtime.ready = true;
        console.log(`[PERF] startAssemblyRuntime READY (${Date.now() - _t0}ms)`);
      }
    });

    child.on('exit', (code) => {
      runtime.exitCode = code ?? 0;
      runtime.stopped = true;
      assemblyRuntimeProcesses.delete(normalizedSessionId);
    });

    return runtime;
  }

  return {
    waitForProcessExit,
    waitForManagedRuntimeReady,
    waitForAssemblyRuntimeReady,
    startManagedAgent,
    startAssemblyRuntime,
  };
}
