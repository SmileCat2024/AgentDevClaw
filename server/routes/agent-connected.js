import {
  managedAgents, getManagedRuntimeKey,
  buildStatus,
  isManagedRuntimeRunning,
  listAgentRuntimes,
} from '../shared/agent-access.js';
import { isRuntimeSessionLoaded } from '../shared/runtime-readiness.js';
import {
  sanitizeSessionFragment, cleanSessionText,
} from '../shared/string-helpers.js';
import { PH_STYLE_WORKSPACE_AGENT_IDS } from '../shared/constants.js';
import { readWorkspaceState } from './workspace.js';
import {
  trimSessionRecordForWire,
  buildConversationListRow,
  buildChildRuntimeAgent,
} from './session-helpers-pure.js';
import { querySessionIndexPage, readSessionIndexVersion } from '../shared/session-access.js';
import { createVersionStampedMemo } from '../shared/version-stamped-memo.js';
import { readWorkspaceVisibilityOverrides, readSidebarSessionsVisibilityOverrides } from './workspace-settings.js';
import { getThreadControl } from '../thread-control/thread-controller.js';
import { readThreadMembershipSnapshot } from '../shared/thread-membership.js';
import { readSidebarSnapshot } from './sidebar-snapshot.js';
import { getExternalRuntime } from '../shared/external-runtime-registry.js';
import { performance } from 'node:perf_hooks';

// ── Connected Agents Query ───────────────────────────────────────
// Pure query logic: assembles the full connected-agents list from
// prebuilt agents metadata, ViewerWorker runtime data, and managed
// runtime processes. No side effects, no process spawning.
//
// workspace_sessions 响应投影：PH 类工作空间只内嵌当前项目的首屏切片
// （会话规模可达千级，全量内嵌曾使该 3s poll 响应膨胀至 MB 级）；其余
// agent 全量但走 wire 字段裁剪。服务端内部消费（active 会话解析）在组装
// 前使用完整快照，不受裁剪影响。
//
// 身份模型（ADR-0025）：条目 = APP（工作空间），无并列身份投影。prebuilt
// 条目携带 metadata 声明的 visibility（persistent / on-demand）与 host
// 关联；on-demand 的存在性由服务端合流（作者默认 + 用户覆盖 + 有无存活
// 且绑定 Session 的 managed Runtime）以 sidebarVisible 下发，前端纯消费。
const CONNECTED_PAGE_LIMIT = 60;

// ── 会话切片缓存（wire 投影）─────────────────────────────────────────
// 剖析（2026-12-06）：本函数是整接口的最大单项（readWireSessionPage 占
// inclusive 56%，其中 querySessionIndexPage 占 55%）。命中条件严格按版本，
// 因为它是**产物缓存**而不是原始数据缓存：结果只取决于下面这几份数据。
//
// 版本由四份依赖的版本组成（任一变化即 miss）：
//   1. 会话索引版本 —— 连接代次、revision 和 data_version，覆盖本进程写入
//      与外部连接提交；取版本不装载会话记录。
//   2. 线程成员快照版本 —— 文件 mtime+size（thread-membership 同一份缓存）。
//   3. 归属过滤口径 —— projectId / projectDir / limit，参与 SQL 谓词。
//   4. 删除事务中成员集合 —— excludeSessionIds 参与 SQL 谓词，且不进任何
//      持久判据，只能按内容进键。
//
// 只缓存「摆出一页」（带 limit 的 PH 切片）。全量 wire 投影不缓存：它逐 agent
// 返回所有会话行（coder 371 行、其余千级），常驻内存与命中次数不成比例，
// 且只占剖析里的 0.3%。
const WIRE_PAGE_CACHE_MAX_ENTRIES = 32;
const _wireSessionPageCache = createVersionStampedMemo({ maxEntries: WIRE_PAGE_CACHE_MAX_ENTRIES });

/**
 * 索引分页查询 → wire 会话条目（唯一实现，ADR-0062 决策 3）。
 *
 * 计数与切片都由 SQL 在同一次事务里产出（`querySessionIndexPage`），JS 副本
 * `sliceSessionsForWire` 已删除。线程口径（ADR-0032）：只取 head 或无线程会话，
 * 历史代成员既不进切片也不进计数。
 */
async function readWireSessionPage(agentId, { projectId = '', projectDir = '', limit = 0, getInflightDeleteSessionIds } = {}) {
  // 归属过滤与分页谓词只在 SQL 里存在（ADR-0062 决策 3）：projectId 收窄到
  // 项目集合，projectDir 收窄到目录集合（排除项目会话）；两者都缺省 = 全量。
  const threadSnapshot = await readThreadMembershipSnapshot();
  const excludeSessionIds = getInflightDeleteSessionIds?.(agentId);
  // 线程成员快照的 version 为 null 表示「读盘期间文件正在变」——此时没有可
  // 信的版本权威，一律不缓存（工单第 4 条：找不到廉价版本权威就不跨请求缓存）。
  const cacheable = limit > 0 && threadSnapshot.version != null;
  let version = null;
  if (cacheable) {
    const indexToken = readSessionIndexVersion(agentId);
    version = JSON.stringify([
      agentId,
      indexToken,
      threadSnapshot.version,
      projectId,
      projectDir,
      limit,
      Array.isArray(excludeSessionIds) ? excludeSessionIds : null,
    ]);
    const cached = _wireSessionPageCache.get(agentId, version);
    if (cached !== undefined) return cached;
  }
  const page = await querySessionIndexPage(agentId, {
    ...(projectId ? { projectId } : {}),
    ...(!projectId && projectDir ? { projectDir } : {}),
    ...(limit > 0 ? { limit } : {}),
    threadMembership: threadSnapshot.membersForAgent(agentId),
    excludeSessionIds,
  });
  const result = {
    threadListVersion: threadSnapshot.version,
    sessions: page.slice.map((entry) => trimSessionRecordForWire(buildConversationListRow(agentId, entry))),
    total: page.total,
    mainTotal: page.mainTotal,
    archivedTotal: page.archivedTotal,
  };
  return cacheable ? _wireSessionPageCache.set(agentId, version, result) : result;
}

/** 测试缝：清空会话切片缓存（等价性对照与用例隔离）。 */
export function clearConnectedAgentsCaches() {
  _wireSessionPageCache.clear();
}

/** 测试缝：缓存开关（`false` = 一律 miss，用于关缓存与开缓存的深度等值对照）。 */
export function setConnectedAgentsCacheEnabled(enabled) {
  _wireSessionPageCache.enabled = enabled !== false;
}

export async function buildWireSessionsSnapshot(agentId, workspaceSessions, { getInflightDeleteSessionIds } = {}) {
  if (!PH_STYLE_WORKSPACE_AGENT_IDS.has(sanitizeSessionFragment(agentId))) {
    const sessions = Array.isArray(workspaceSessions?.sessions) ? workspaceSessions.sessions : [];
    return { ...workspaceSessions, sessions: sessions.map(trimSessionRecordForWire) };
  }
  // PH 回退（workspace_state 不可读）：仍带分页元信息（全量已加载），
  // 前端据 sessionTotal 字段存在性判定分页语义，不因缺字段回退混乱。
  const page = await readWireSessionPage(agentId, { getInflightDeleteSessionIds });
  return {
    ...workspaceSessions,
    sessionProjectDir: null,
    sessionTotal: page.total,
    sessionOffset: 0,
    sessionHasMore: false,
    mainTotal: page.mainTotal,
    archivedTotal: page.archivedTotal,
    threadListVersion: page.threadListVersion,
    sessions: page.sessions,
  };
}

// 归属显式化（补 ticket 045 未落实的读侧）：045 要求「选项目后轮询不被覆盖」，
// 但切片此前一律读 workspace_state.openDirectory 做目录切片。浏览目标是本地
// UI 状态（typed target），服务端无从得知——用户浏览项目时轮询仍回目录切片，
// 且目录集合按契约排除项目会话，前端按项目身份过滤后列表归零、徽标却是目录
// 口径，表现为「对话加载不出来」。调用方可显式传 projectId / projectDir；
// 缺省时回退目录语义（既有行为，纯目录用户不变）。
export async function buildPhProjectScopedSnapshot(agentId, workspaceSessions, ownership = {}) {
  const requestedProjectId = String(ownership?.projectId || '').trim();
  let projectDir = String(ownership?.projectDir || '').trim();
  if (!requestedProjectId && !projectDir) {
    try {
      const wsState = await readWorkspaceState(agentId);
      projectDir = String(wsState?.openDirectory || '').trim();
    } catch { /* workspace state unavailable → unpaged trim */ }
  }
  const getInflightDeleteSessionIds = ownership?.getInflightDeleteSessionIds;
  if (!requestedProjectId && !projectDir) return buildWireSessionsSnapshot(agentId, workspaceSessions, { getInflightDeleteSessionIds });
  const page = await readWireSessionPage(agentId, {
    ...(requestedProjectId ? { projectId: requestedProjectId } : { projectDir }),
    getInflightDeleteSessionIds,
    limit: CONNECTED_PAGE_LIMIT,
  });
  return {
    ...workspaceSessions,
    // 切片归属与计数同源：sessionProjectId / sessionProjectDir 必须描述
    // 本切片的实际过滤口径，前端据此判定快照身份、避免跨归属合并。
    sessionProjectDir: requestedProjectId ? null : projectDir,
    sessionProjectId: requestedProjectId || null,
    sessionTotal: page.total,
    sessionOffset: 0,
    sessionHasMore: page.sessions.length < page.total,
    mainTotal: page.mainTotal,
    archivedTotal: page.archivedTotal,
    threadListVersion: page.threadListVersion,
    sessions: page.sessions,
  };
}

export function createConnectedAgentsQuery(deps) {
  const {
    getAgentsLight,
    readActiveWorkspaceSessionMeta,
    getInflightDeleteSessionIds,
    readWorkspaceSessionMeta,
    readViewerJson,
    getPendingInputCount,
    resolveAgentModelPresets,
    // In-process fast path (ga-slow fix 2026-10-29): ViewerWorker runs in the
    // same process; its getNotificationSnapshot is the implementation behind
    // the /notification HTTP handler. Optional — absent falls back to fetch.
    getRuntimeNotification = null,
    // 测试缝：用户覆盖读取器（默认读用户数据根 workspace-settings.json）
    readVisibilityOverrides = readWorkspaceVisibilityOverrides,
    // 测试缝：侧栏会话区覆盖读取器（ADR-0050）
    readSidebarSessionsOverrides = readSidebarSessionsVisibilityOverrides,
    // 测试缝：线程控制面（默认单例）
    resolveThreadControl = getThreadControl,
  } = deps;

  // 存活 Runtime 或 rotating 接续挡板（持久化事务事实）保留 APP 入口；
  // 其余未归档线程资产（open/hold/rotation_failed 等）不代表运行态，
  // 不撑入口（ADR-0025 原始裁决，2026-10-18 回摆撤销资产驱动扩展）。
  async function hasRunningSessions(agentId, sidebarThreads) {
    const hasRuntime = listAgentRuntimes(agentId).some((runtime) => (
      isManagedRuntimeRunning(runtime) && Boolean(runtime.selectedSessionId)
    ));
    if (hasRuntime) return true;

    return sidebarThreads.some(thread => thread.agentId === agentId
      && thread.status === 'rotating' && !thread.archivedAt && !thread.deleting);
  }

  async function getConnectedAgents(ownership = {}) {
    return readSidebarSnapshot(resolveThreadControl(), (sidebarThreads) => (
      projectConnectedAgents(sidebarThreads, ownership)
    ));
  }

  async function projectConnectedAgents(sidebarThreads, ownership = {}) {
    const prebuiltAgents = await getAgentsLight();
    const viewerData = await readViewerJson('/api/agents').catch(() => ({ agents: [] }));
    const runtimeAgents = Array.isArray(viewerData.agents) ? viewerData.agents : [];
    const connectedAgents = await Promise.all(prebuiltAgents.map(async (agent) => {
      const { workspaceSessions, sessionMeta } = await readActiveWorkspaceSessionMeta(agent);
      const visibility = agent.visibility === 'on-demand' ? 'on-demand' : 'persistent';
      return {
        id: agent.id,
        name: agent.name,
        base_name: agent.name,
        description: agent.description,
        kind: agent.kind || 'agent',
        launchMode: agent.launchMode || null,
        // 标题策略归属声明（ADR-0041）：'app' 表示该应用用自己的 Feature
        // 决定触发时机，Web 壳层的旧自动标题触发必须让位，否则同一会话会
        // 被两条链路各起一次名。未声明 = 仍由壳层负责（迁移期状态）。
        titlePolicy: agent.titlePolicy === 'app' ? 'app' : null,
        // 会话操作事实（ADR-0049）：sessionOps 是 metadata 顶层产品事实，
        // 前端会话菜单（ctx-menu-items）与 slash 命令的单一事实源
        // （session-menu-decls.js 的 sessionOpsAllowed）从 allAgents 记录
        // 读取。本投影是侧栏 allAgents 的主源，缺此字段 = 全部 APP 的
        // 会话操作菜单静默消失（历史事故：声明迁移后投影未同步）。
        sessionOps: agent.sessionOps === true,
        processMode: agent.processMode || 'isolated',
        ui: agent.ui || null,
        agents: agent.agents,
        defaultAgentId: agent.defaultAgentId,
        workspace: agent.workspace || null,
        permissions: Array.isArray(agent.permissions) ? agent.permissions : [],
        // 作者默认值（ADR-0030）：通知权限项的 metadata 默认层，设置面板
        // 三态呈现与判定链生效值展示的前端数据源。
        permissionDefaults: agent.permissionDefaults && typeof agent.permissionDefaults === 'object'
          ? agent.permissionDefaults
          : {},
        // APP 级呈现声明（ADR-0025）：visibility 决定侧栏存在性策略，
        // host 是与宿主 APP 的关联绑定（排序相邻 / 宿主首页入口）。
        visibility,
        host: agent.host || null,
        // 侧栏分组声明（通用呈现通道）：作者在 metadata 声明 sidebarGroup
        // （如 'tool'），前端 groupConnectedAgents 优先消费；
        // 缺省时回退宿主跟随与既有归类。
        sidebarGroup: agent.sidebarGroup || null,
        // 侧栏会话区呈现策略（ADR-0050，服务端合流前端纯消费）：作者在
        // metadata 声明 sidebarSessions（visible | hidden），用户覆盖存
        // workspace-settings 的 sidebarSessions 节。sidebarSessionsPolicy 是
        // 生效值（覆盖 ?? 作者默认），sidebarSessionsUserOverride 供菜单三态
        // 呈现（null = 未覆盖，随作者声明）。未声明能力的 APP 不投影两字段
        // ——前端据此不挂右键/⋯ 菜单项（与 sidebarVisible 同构的纯消费契约）。
        ...((agent.sidebarSessions === 'visible' || agent.sidebarSessions === 'hidden') ? await (async () => {
          const overrides = await readSidebarSessionsOverrides();
          const raw = overrides[agent.id];
          const userOverride = raw === 'visible' || raw === 'hidden' ? raw : null;
          return {
            sidebarSessionsPolicy: userOverride || agent.sidebarSessions,
            sidebarSessionsUserOverride: userOverride,
          };
        })() : {}),
        // on-demand 存在性（服务端合流，前端纯消费）：作者声明默认 +
        // 用户覆盖（workspace-settings）合流出 visibilityPolicy；auto =
        // 有存活且绑定 Session 的 Runtime，或 rotating 接续挡板在途时显示。sidebarVisible 是最终判定结果。
        ...(visibility === 'on-demand' ? await (async () => {
          const overrides = await readVisibilityOverrides();
          const visibilityPolicy = overrides[agent.id] === 'always' ? 'always' : 'auto';
          const running = await hasRunningSessions(agent.id, sidebarThreads);
          return {
            visibilityPolicy,
            hasRunningSessions: running,
            sidebarVisible: visibilityPolicy === 'always' || running,
          };
        })() : {}),
        workspace_sessions: PH_STYLE_WORKSPACE_AGENT_IDS.has(sanitizeSessionFragment(agent.id))
          ? await buildPhProjectScopedSnapshot(agent.id, workspaceSessions, { ...ownership, getInflightDeleteSessionIds })
          : await buildWireSessionsSnapshot(agent.id, workspaceSessions),
        // Thread identity and runtime presence share this read transaction.
        // Do not join this with the independently polled thread board in the UI.
        sidebar_threads: await Promise.all(sidebarThreads.filter(thread => thread.agentId === agent.id
          && (thread.status === 'rotating' || listAgentRuntimes(agent.id).some(runtime =>
            isManagedRuntimeRunning(runtime) && (thread.headSessionId === runtime.selectedSessionId
              || thread.sessionIds.includes(runtime.selectedSessionId))))).map(async thread => {
          const meta = await readWorkspaceSessionMeta(thread.agentId, thread.headSessionId);
          return { ...thread, headSessionTitle: meta.active_workspace_session_title || thread.title,
            headProjectId: meta.project_id || '', headProjectDir: meta.open_directory || '',
            headWorkshopProjectId: meta.workshop_project_id || '' };
        })),
        workspace_data: {},
        workspace_state: { forms: {}, openDirectory: '', updatedAt: null },
        active_workspace_session_id: sessionMeta.active_workspace_session_id,
        active_workspace_session_form_id: sessionMeta.active_workspace_session_form_id,
        active_workspace_session_title: sessionMeta.active_workspace_session_title,
        active_workspace_agent_name: sessionMeta.active_workspace_agent_name,
        active_workspace_display_name: sessionMeta.active_workspace_display_name,
        active_workspace_session_dir: sessionMeta.active_workspace_session_dir || '',
        // 归属身份透传（ticket 044）：'' = 目录会话；非空 = 项目归属。
        active_workspace_session_project_id: sessionMeta.active_workspace_session_project_id || '',
        active_workspace_session_workshop_project_id: sessionMeta.active_workspace_session_workshop_project_id || '',
        status: 'stopped',
        source: 'prebuilt',
        parent_id: null,
        connection_info: null,
        pid: agent.status.pid,
        runtime_session_id: agent.status.viewerAgentId,
        message_count: 0,
        pending_input_count: null,
        created_at: null,
        modelPresets: await resolveAgentModelPresets(agent.id, agent.modelPresets),
        connected: false,
      };
    }));
    // Snapshot identity after workspace metadata loading. A runtime may publish
    // its ID while the async APP/session projection above is in flight.
    const managedRuntimes = Array.from(managedAgents.values());
    const managedRuntimeByViewerId = new Map();
    const retiredViewerRuntimeIds = new Set();
    for (const runtime of managedRuntimes) {
      const viewerAgentId = cleanSessionText(runtime?.viewerAgentId);
      if (!viewerAgentId) continue;
      if (!isManagedRuntimeRunning(runtime)) {
        // Viewer disconnect propagation is not the lifetime authority for hosted
        // runtimes. A retired Session must not fall through as a viewer-only child.
        retiredViewerRuntimeIds.add(viewerAgentId);
      } else {
        managedRuntimeByViewerId.set(viewerAgentId, runtime);
      }
    }

    for (const runtimeAgent of runtimeAgents) {
      if (retiredViewerRuntimeIds.has(String(runtimeAgent.id || ''))) continue;
      const managedRuntime = managedRuntimeByViewerId.get(String(runtimeAgent.id || '')) || null;
      if (managedRuntime) {
        const runtimeMeta = await readWorkspaceSessionMeta(managedRuntime.agentId, managedRuntime.selectedSessionId);
        connectedAgents.push({
          id: runtimeAgent.id,
          workspaceAgentId: runtimeMeta.workspaceAgentId || 'main',
          sidebar_entry_id: managedRuntime.agentId,
          name: runtimeMeta.active_workspace_display_name
            || runtimeMeta.active_workspace_agent_name
            || runtimeMeta.active_workspace_session_title
            || runtimeAgent.name,
          description: runtimeAgent.description || '',
          status: runtimeAgent.connected ? 'running' : 'stopped',
          source: 'child',
          parent_id: managedRuntime.agentId,
          active_workspace_session_id: runtimeMeta.active_workspace_session_id,
          active_workspace_session_form_id: runtimeMeta.active_workspace_session_form_id,
          active_workspace_session_title: runtimeMeta.active_workspace_session_title,
          active_workspace_agent_name: runtimeMeta.active_workspace_agent_name,
          active_workspace_display_name: runtimeMeta.active_workspace_display_name,
          open_directory: runtimeMeta.open_directory || '',
          // 归属身份透传（ticket 044）：'' = 目录会话；非空 = 项目归属，
          // 前端侧栏据此把项目会话与同路径目录会话分组隔离。
          project_id: runtimeMeta.project_id || '',
          workshop_project_id: runtimeMeta.workshop_project_id || '',
          source_session_id: runtimeMeta.source_session_id || '',
          connection_info: runtimeAgent.connectionInfo || 'viewer://127.0.0.1:2026',
          pid: runtimeAgent.pid || managedRuntime.process?.pid || null,
          runtime_session_id: runtimeAgent.id,
          message_count: runtimeAgent.messageCount ?? 0,
          pending_input_count: await getPendingInputCount(runtimeAgent.id),
          created_at: runtimeAgent.createdAt ?? managedRuntime.startedAt ?? null,
          connected: runtimeAgent.connected ?? false,
        });
        continue;
      }

      const explicitParentHost = connectedAgents.find((agent) =>
        agent.source === 'prebuilt'
        && sanitizeSessionFragment(agent.id) === sanitizeSessionFragment(runtimeAgent.parentAgentId || ''));
      const isExplicitChildRuntime = !!runtimeAgent.parentAgentId && !!explicitParentHost;

      const workspaceHostParent = connectedAgents.find((agent) =>
        agent.source === 'prebuilt'
        && sanitizeSessionFragment(agent.id) === sanitizeSessionFragment(runtimeAgent.parentAgentId || '')
        && (agent.id === 'agent-creator' || agent.id === 'feature-creator'));
      const isWorkspaceHostRuntime =
        workspaceHostParent
        && (cleanSessionText(runtimeAgent.name) === cleanSessionText(workspaceHostParent.base_name)
          || cleanSessionText(runtimeAgent.name) === cleanSessionText(workspaceHostParent.name));
      if (isWorkspaceHostRuntime) {
        continue;
      }

      const matched = connectedAgents.find((agent) => agent.id === runtimeAgent.id)
        || connectedAgents.find((agent) => agent.source === 'prebuilt' && agent.runtime_session_id === runtimeAgent.id)
        || (!isExplicitChildRuntime
          ? connectedAgents.find((agent) => agent.source === 'prebuilt' && (agent.base_name === runtimeAgent.name || agent.name === runtimeAgent.name))
          : null);
      const exposeAsSeparateAssemblyRuntime = matched
        && matched.source === 'prebuilt'
        && (sanitizeSessionFragment(matched.id) === 'agent-creator' || sanitizeSessionFragment(matched.id) === 'flow-workspace')
        && cleanSessionText(matched.active_workspace_session_form_id) === 'assembly-form';

      if (matched && !exposeAsSeparateAssemblyRuntime) {
        matched.status = runtimeAgent.connected ? 'running' : matched.status;
        matched.connection_info = 'viewer://127.0.0.1:2026';
        matched.runtime_session_id = runtimeAgent.id;
        matched.message_count = runtimeAgent.messageCount ?? 0;
        matched.created_at = runtimeAgent.createdAt ?? null;
        matched.connected = runtimeAgent.connected ?? false;
        matched.pending_input_count = await getPendingInputCount(runtimeAgent.id);
        matched.input_accepted = runtimeAgent.inputAccepted !== false;
        continue;
      }

      if (!runtimeAgent.connected) {
        continue;
      }

      // Viewer-only child runtimes do not carry workspace metadata themselves.
      // Resolve their selected session through the same session index used for
      // managed runtimes, so the sidebar can project the real directory instead
      // of falling back to an internal parent agent id.
      const childWorkspaceMeta = !exposeAsSeparateAssemblyRuntime && runtimeAgent.parentAgentId
        ? await readWorkspaceSessionMeta(runtimeAgent.parentAgentId, runtimeAgent.selectedSessionId)
        : null;
      // 平台注册的外部 runtime（ADR-0037 注册协议）：投影补注册声明带来的
      // 归属字段与停止通道标志；未注册的外部 agent 维持既有呈现不变。
      const externalSource = exposeAsSeparateAssemblyRuntime
        ? 'external'
        : (runtimeAgent.parentAgentId ? 'child' : 'external');
      const externalRecord = externalSource === 'external'
        ? getExternalRuntime(runtimeAgent.id)
        : null;
      connectedAgents.push({
        id: runtimeAgent.id,
        workspaceAgentId: childWorkspaceMeta?.workspaceAgentId || 'main',
        name: runtimeAgent.name,
        description: runtimeAgent.description || '',
        status: runtimeAgent.connected ? 'running' : 'stopped',
        source: externalSource,
        parent_id: exposeAsSeparateAssemblyRuntime ? matched.id : (runtimeAgent.parentAgentId || null),
        sidebar_entry_id: exposeAsSeparateAssemblyRuntime
          ? matched.id
          : (runtimeAgent.parentAgentId || ''),
        active_workspace_session_id: exposeAsSeparateAssemblyRuntime
          ? (matched.active_workspace_session_id || null)
          : (childWorkspaceMeta?.active_workspace_session_id || null),
        active_workspace_session_form_id: exposeAsSeparateAssemblyRuntime
          ? (matched.active_workspace_session_form_id || null)
          : (childWorkspaceMeta?.active_workspace_session_form_id || null),
        active_workspace_session_title: exposeAsSeparateAssemblyRuntime
          ? (matched.active_workspace_session_title || null)
          : (childWorkspaceMeta?.active_workspace_session_title || null),
        active_workspace_agent_name: exposeAsSeparateAssemblyRuntime
          ? (matched.active_workspace_agent_name || null)
          : (childWorkspaceMeta?.active_workspace_agent_name || null),
        active_workspace_display_name: exposeAsSeparateAssemblyRuntime
          ? (matched.active_workspace_display_name || null)
          : (childWorkspaceMeta?.active_workspace_display_name || null),
        open_directory: exposeAsSeparateAssemblyRuntime
          ? ''
          : (childWorkspaceMeta?.open_directory || externalRecord?.projectRoot || ''),
        project_id: exposeAsSeparateAssemblyRuntime
          ? ''
          : (childWorkspaceMeta?.project_id || ''),
        workshop_project_id: exposeAsSeparateAssemblyRuntime
          ? ''
          : (childWorkspaceMeta?.workshop_project_id || ''),
        source_session_id: exposeAsSeparateAssemblyRuntime ? '' : (childWorkspaceMeta?.source_session_id || ''),
        connection_info: runtimeAgent.connectionInfo || 'viewer://127.0.0.1:2026',
        pid: runtimeAgent.pid || null,
        runtime_session_id: runtimeAgent.id,
        message_count: runtimeAgent.messageCount ?? 0,
        pending_input_count: await getPendingInputCount(runtimeAgent.id),
        created_at: runtimeAgent.createdAt ?? null,
        connected: runtimeAgent.connected ?? false,
        input_accepted: runtimeAgent.inputAccepted !== false,
        external_registered: Boolean(externalRecord),
      });
    }

    // Preserve the live session's sidebar identity across a Viewer list/READY
    // race, without presenting the session as connected on host evidence alone.
    const projectedIds = new Set(connectedAgents.filter(agent => agent.source !== 'prebuilt').map(agent => agent.runtime_session_id));
    for (const [viewerId, runtime] of managedRuntimeByViewerId) {
      if (!isRuntimeSessionLoaded(runtime) || projectedIds.has(viewerId)) continue;
      const meta = await readWorkspaceSessionMeta(runtime.agentId, runtime.selectedSessionId);
      connectedAgents.push(buildChildRuntimeAgent({ id: viewerId, connected: false,
        pid: runtime.process?.pid, created_at: runtime.startedAt }, {
        agentId: runtime.agentId, sessionId: runtime.selectedSessionId, sessionMeta: meta,
      }));
    }

    for (const managed of connectedAgents) {
      if (managed.source !== 'prebuilt') continue;
      const status = buildStatus(managed.id);
      if (status.status === 'running') {
        // Primary selection may change while metadata is being read. Switch
        // the complete session identity projection, not just its ID: otherwise
        // the synthetic runtime borrows the previous session's project/title.
        if (status.selectedSessionId && status.selectedSessionId !== managed.active_workspace_session_id) {
          const meta = await readWorkspaceSessionMeta(managed.id, status.selectedSessionId);
          Object.assign(managed, {
            active_workspace_session_id: status.selectedSessionId,
            active_workspace_session_form_id: meta.active_workspace_session_form_id,
            active_workspace_session_title: meta.active_workspace_session_title,
            active_workspace_agent_name: meta.active_workspace_agent_name,
            active_workspace_display_name: meta.active_workspace_display_name,
            active_workspace_session_dir: meta.open_directory || '',
            active_workspace_session_project_id: meta.project_id || '',
            active_workspace_session_workshop_project_id: meta.workshop_project_id || '',
          });
          managed.workspace_sessions = { ...managed.workspace_sessions, activeSessionId: status.selectedSessionId };
        }
        managed.status = 'running';
        managed.pid = status.pid;
        managed.active_workspace_session_id = status.selectedSessionId || managed.active_workspace_session_id;
        if (status.viewerAgentId) {
          managed.runtime_session_id = status.viewerAgentId;
        }
      } else if (managed.source === 'prebuilt') {
        managed.status = 'stopped';
        managed.pid = null;
        managed.runtime_session_id = null;
        managed.message_count = 0;
        managed.pending_input_count = null;
        managed.connected = false;
        managed.callActive = false;
      }
    }

    // 查询每个 connected agent 的 call 状态（从 ViewerWorker notification）
    await Promise.all(connectedAgents
      .filter((agent) => agent.connected && agent.runtime_session_id)
      .map(async (agent) => {
        try {
          const notif = getRuntimeNotification
            ? getRuntimeNotification(agent.runtime_session_id)
            : await readViewerJson(`/api/agents/${encodeURIComponent(agent.runtime_session_id)}/notification`);
          agent.callActive = notif?.callActive === true;
        } catch {
          agent.callActive = false;
        }
      })
    );

    // Metadata and notification reads above yield to lifecycle mutations. Recheck
    // hosted ownership at publication so a close/restart during those reads
    // cannot publish a retired instance. Viewer-only external agents are intact.
    const currentRuntimes = new Set(managedAgents.values());
    // A list read can beat the create/branch HTTP receipt. Correlate by the
    // exact host/session, including Viewer-first and synthetic primary rows.
    for (const agent of connectedAgents) {
      const owner = agent.source === 'prebuilt' ? agent.id : agent.parent_id;
      const session = agent.active_workspace_session_id;
      if (!owner || !session || !agent.runtime_session_id) continue;
      const runtime = managedAgents.get(getManagedRuntimeKey(owner, session));
      if (!runtime?.creationOperationId || (runtime.viewerAgentId && runtime.viewerAgentId !== agent.runtime_session_id)) continue;
      agent.creation_operation_id = runtime.creationOperationId;
      // Viewer registration precedes restore. Do not offer an interactive
      // replacement to the initiating page until that session is usable.
      agent.creation_starting = !runtime.ready || !runtime.viewerAgentId || !agent.connected;
    }
    return connectedAgents.filter((agent) => {
      const runtime = managedRuntimeByViewerId.get(String(agent.runtime_session_id || agent.id || ''));
      if (!runtime || (isManagedRuntimeRunning(runtime) && currentRuntimes.has(runtime))) return true;
      if (agent.source !== 'prebuilt') return false;
      Object.assign(agent, { status: 'stopped', pid: null, runtime_session_id: null,
        connected: false, callActive: false, message_count: 0, pending_input_count: null });
      return true;
    });
  }

  return { getConnectedAgents };
}
