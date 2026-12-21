/**
 * workspace-actions.js — 工作区操作分发
 * 从 app-main.js 拆出（S+A3）
 * 拆出日期：2026-07-13
 *
 * 包含 runWorkspaceAction 巨型函数（原 app-main.js L1193–L1810），
 * 处理所有 workspace action.type 分支：
 *   会话操作: open_latest_session, open_session, create_session,
 *             delete_session, unarchive_session, view_session_record
 *   精简/摘要: compacted_resume_session, compact_session_menu,
 *             open_summary, generate_summary
 *   工作区操作: navigate_unit, prime_workspace_form,
 *              apply_workspace_bundle, launch_assembly_instance
 *   制品/文档预览: open_artifact_preview, close_artifact_preview,
 *                 open_project_docset_preview, close_project_docset_preview
 *   视图切换: show_chat, resume_session, show_home,
 *            show_workspace_tab, show_block
 *   APP 对话事务: start_app_conversation（ADR-0024，端点由 APP block action 声明）
 *   APP 设置面板: open_app_settings（settings 键经 ClawFW.appSettingsPanels 查表，
 *                  注册未就绪时等插件装载落定——跨工作空间入口用）
 *
 * ESM 化（P2 长尾批次 · workspace-actions 域，原位转换，行为零变化）：
 *   - 跨文件能力一律显式 import：状态 owner（i18n-environment / agent-store /
 *     orchestration / render-entry）、会话与侧栏事实（project-data / session-ui /
 *     sidebar-operations / session-mutation）、装配工作台（assembly-data /
 *     assembly-actions / fw-config-panel）、已迁宿主能力（chat-loading /
 *     runtime-switch / runtime-view-cache / agent-snapshot-loader /
 *     workspace-entry / compact-resume）、已迁呈现入口（session-readonly-view /
 *     trim-page / debug-summary-upload / ph-search-locate / session-list-render /
 *     ctx-menu-items）与通知（toast-notify）。
 *   - 状态读走 live binding、写走 owner setter（setReadOnlyMode /
 *     setCurrentWorkspaceTab / setLastRenderedWorkspaceHtml /
 *     setShouldAnimateWorkspaceSurface / setCurrentWorkspaceArtifactDetail /
 *     setCurrentWorkspaceDocsetDetail）。会话切换在飞标志沿用既有窄接口
 *     `sessionSwitch.prebuiltSessionSwitchInFlight`（p2-bootstrap-session-switch），
 *     不新增桥。幂等键复用 input-actions 的 `newIdempotencyKey` 导出（与
 *     app-main 的 classic 顶层同名实现逐字相同，本文件不再持有副本）。
 *   - 仍为 classic 首屏/编排实现的能力经 window 显式晚绑定（不保留 ESM 裸标识符
 *     续命——那是门禁看不见的债务）。定义域与收敛时点：
 *       app-core（导航编排域）：bumpNavigationGuard / invoke /
 *         normalizeAgentIdentity / getRuntimeId / getRuntimeContextKey /
 *         setViewerSessionBinding / begin|update|clear|hasPendingSessionNavigation
 *       app-main（轮询与切换域，classic）：getCurrentAgentRecord /
 *         applyOptimisticWorkspaceSession / markSessionLoading /
 *         clearSessionLoading / markActionLoading
 *       app-ui（渲染入口域）：renderCurrentMainView / setPreferredUnitMode /
 *         upsertConnectedAgent / resetRuntimeBackedSurfaceState /
 *         saveCurrentWorkspaceSurfaceScroll
 *       i18n：t；chat-viewport：beginFollowLatestCooldown /
 *         beginFollowLatestEntryWindow；session-view-state：applySessionViewPatch；
 *         input-composer：_storeVisibleSessionInputDraft；
 *         remote-connections：isRemoteNamespaceAgentId / splitRemoteNamespaceId
 *       thread-store（R4：刷新引擎仍 classic）：refreshThreads /
 *         isThreadHostAgentId；交互入口（openConversationTarget /
 *         openThreadDuringHandoff / registerSessionActivateTarget）已迁
 *         thread-store-domain，具名 import
 *       im-ui / im-actions（悬置域）：getIMWorkspaceDraft /
 *         ensureIMWorkspaceLoaded / saveIMWorkspaceConfig
 *       平台与宿主命名空间：window.confirm / alert / fetch /
 *         ClawFW.workspaceAgents（插件宿主缝）/
 *         ClawFW.appSettingsPanels（APP 设置面板注册表）/
 *         ClawFW.actions（插件动作注册表）/ RemoteConnections.*（远程目录、
 *         命名空间投影与就绪轮询）。
 *
 * 兼容桥（KernelState，domain `workspace-actions`）：唯一桥键 runWorkspaceAction。
 *   消费方按形态分两类（「仍 classic」不等于「未迁 ESM」——桥键对两者同样生效）：
 *   仍 classic（真 window 调用）：app-main（capture 点击委托与
 *     runWorkspaceActionFromEvent）、app-ui、desktop-open、claw-host（插件宿主
 *     API）、thread-store；
 *   已 ESM 但经 window 晚绑定（可改 import 后撤桥）：session-list-render、
 *     workspace-blocks、p2-w2-10-workspace-docset、ctx-menu-handlers /
 *     ctx-menu-items、session-ui、app-chat-input、assembly-actions、
 *     runtime-mode-menu、ph-thread-history、slash-commands、plugins/memo/overview。
 *   注销条件：两类消费方全部改 import 后删除 defineKey 并下调桥债基线。
 *   `_activateRemoteHistorySession` / `_createRemoteWorkspaceSession` /
 *   `_waitForRemoteRuntimeForSession` 为模块私有（全仓无外部消费，不上桥）。
 *
 * 时序审计（配方第二节，本批复核）：R1 无触线（顶层只有 import、私有状态、
 *   函数声明与桥注册，无调用 / DOM 查询 / 监听注册）；R2 无触线（app-main boot
 *   与主 SSE 等待 `__clawAuthReady`，认证初始化在 DOMContentLoaded，静态非 async
 *   module 求值先于该事件，本入口在 boot / 交互时相才被调用）；R4 等价（模块
 *   求值相无此前置依赖：静态 `data-workspace-action` 元素为 0，元素全部由 boot
 *   之后的渲染产出；桌面壳 early eval 由 desktop-open 的
 *   `typeof window.handlePrebuiltAgentClick === 'function'` 闸挡住，该函数本身来自
 *   ESM 图 workspace-entry-host，闸后 await 恢复时整图已求值）；S 已核查（无
 *   'use strict' 依赖、无顶层 this、无未声明标识符赋值）。
 *
 * 分发器动作引用（data-action="wsBlocks.workspaceAction"，handler 在
 *   modules/workspace-blocks.js，按 dataset.workspaceAction 分发到本文件函数）
 */

import { allAgents, setReadOnlyMode } from './agent-store-state.js';
import { currentRuntimeAgentId, _navigationGuardEpoch } from './orchestration-state.js';
import { selectEditableConversation } from './conversation-visit.js';
import {
  currentWorkspaceArtifactDetail,
  currentWorkspaceDocsetDetail,
  setCurrentWorkspaceArtifactDetail,
  setCurrentWorkspaceDocsetDetail,
  setCurrentWorkspaceTab,
  setLastRenderedWorkspaceHtml,
  setShouldAnimateWorkspaceSurface,
} from './render-entry-state.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { sessionSwitch } from './p2-bootstrap-session-switch.js';
import {
  applyManagedPrebuiltAgent,
  getAgentCreatorProjects,
  getFeatureCreatorProjects,
  getPathLeaf,
  hasWorkspaceSessions,
  updateAgentRecord,
} from './project-data.js';
import { getWorkspaceSessionById, getWorkspaceSessions } from './session-ui.js';
import {
  applySessionMutationDelta,
  applySidebarMutationDeltaWithDiagnostics,
  beginSidebarOperation,
  finishSidebarOperation,
  getSidebarOperation,
  isConversationExitPending,
  markPendingRuntimeStop,
  releasePendingRuntimeStop,
  updateSidebarOperation,
} from './sidebar-operations.js';
import {
  markSessionArchivedForMutation,
  navigateToSessionMutationTarget,
  reconcileArchivedSourceRuntime,
} from './session-mutation.js';
import {
  getWorkspaceFormDraft,
  isAssemblySession,
  isAssemblySessionRunning,
  normalizeWorkspaceStartupDraft,
  saveWorkspaceFormDraft,
} from './assembly-data.js';
import { applyWorkspaceBundle, launchAssemblyInstance } from './assembly-actions.js';
import { maybeWarnAssemblySessionDrift } from './fw-config-panel.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { requestSwitch, switchAgent } from './runtime-switch-host.js';
import { beginConversationCreation } from './conversation-creation.js';
import { beginChatLoadingSession, clearChatLoadingSession } from './chat-loading-host.js';
import { clearAgentRuntimeCache, saveCurrentRuntimeToCache } from './runtime-view-cache-host.js';
import { handlePrebuiltAgentClick, openPrebuiltWorkspaceSession } from './workspace-entry-host.js';
import { createCompactedResumeSession } from './compact-resume-host.js';
import { openReadOnlySession } from './session-readonly-view.js';
import { openTrimPage } from './trim-page.js';
import { openFeatureUploadDialog, openSummaryPopup } from './debug-summary-upload.js';
import { phSearchLocateAfterOpen, phSearchLocatePrepare } from './ph-search-locate.js';
import { phConversationArchived } from './session-list-render.js';
import { ctxArchiveSession } from './ctx-menu-items.js';
import { exitDisplayedConversation } from './conversation-exit.js';
import { ClawToast } from './toast-notify.js';
import { newIdempotencyKey } from './input-actions.js';
import {
  openThreadDuringHandoff,
  openConversationTarget,
  registerSessionActivateTarget,
} from './thread-store-domain.js';
import { getHostSelectedSessionId, getRuntimeBoundSessionId, getRuntimeContextKey, getRuntimeId, hostSessionSelectionPatch, normalizeAgentIdentity, setViewerSessionBinding } from './identity.js';
import { invoke } from './transport.js';

// ── APP 对话事务入口防重入（ADR-0024）────────────────────────────────────
// start_app_conversation 的服务端事务含 runtime ready 等待（20s 级），前端
// in-flight 守卫挡双击（服务端另有业务状态串行锁，双保险）。模块私有。
let _appConversationActionInFlight = false;

// Studio 新建对话的目录选择：宿主 agent 无显式目录时先开选择器（取消即不建
// 无目录会话）。模块私有——验证经公开 runWorkspaceAction 与选择器 IO 驱动。
async function resolveStudioSessionDirectory(agent, action) {
  if (agent?.id !== 'agent-studio' || action.type !== 'create_session'
    || String(action.openDirectory || '').trim()) return action;
  try {
    // invoke 来自 transport 域（P4 T1 起具名 import）。
    const selected = await invoke('select_directory');
    const directory = String(selected?.path || selected?.paths?.[0] || '').trim();
    return directory ? { ...action, openDirectory: directory } : null;
  } catch (error) {
    window.alert((getCurrentLanguage() === 'zh' ? '选择工作目录失败：' : 'Failed to select working directory: ') + (error?.message || error));
    return null;
  }
}

// ── APP 设置面板就绪等待 ───────────────────────────────────────────────
// 面板由 APP 插件 mount 时注册进 window.ClawFW.appSettingsPanels，而插件
// 装载是渲染路径的异步幂等操作（claw-host ensurePlugin）。首页 hero 按钮
// 在已装载的插件内触发，注册必已就绪；跨工作空间入口（侧栏右键菜单，先
// switchAgent 再调用）在切换落定后立即调用时，插件可能仍在装载——等
// 装载落定通知（mount 先于落定通知执行）后查表，超时（装载失败 / APP
// 未注册面板）明确报错，不静默吞。模块私有——验证经公开 runWorkspaceAction。
const APP_SETTINGS_PANEL_READY_TIMEOUT_MS = 4000;

async function openAppSettingsPanelWhenReady(key) {
  const lookup = () => window.ClawFW?.appSettingsPanels?.[key];
  const openPanel = (panel) => {
    if (panel && typeof panel.open === 'function') { panel.open(); return true; }
    return false;
  };
  if (openPanel(lookup())) return;
  await new Promise((resolve) => {
    let cancelSettle = null;
    let timer = null;
    const finish = () => {
      if (cancelSettle) cancelSettle();
      clearTimeout(timer);
      resolve();
    };
    cancelSettle = window.ClawHost?.onPluginLoadSettled?.(() => {
      if (lookup()) finish();
    });
    // 订阅后复查：落定发生在订阅之前（含订阅间隙）的窗口由此关掉
    if (lookup()) { finish(); return; }
    timer = setTimeout(finish, APP_SETTINGS_PANEL_READY_TIMEOUT_MS);
  });
  if (!openPanel(lookup())) {
    console.error('[workspace-actions] no settings panel registered for:', key);
    ClawToast.show({
      id: 'app-settings-' + key,
      status: 'error',
      title: getCurrentLanguage() === 'zh' ? '设置面板打开失败' : 'Failed to open settings panel',
      description: getCurrentLanguage() === 'zh'
        ? '该应用的设置面板未能就绪（插件装载失败或未注册）'
        : 'The app settings panel is unavailable (plugin failed to load or not registered)',
    });
  }
}

export async function runWorkspaceAction(rawAction, triggerButton = undefined) {
  // 桥接期：bumpNavigationGuard 定义于 app-core（导航编排域收敛时改 import）。
  window.bumpNavigationGuard();
  let action = rawAction || {};
  if (typeof rawAction === 'string') {
    try {
      action = JSON.parse(rawAction);
    } catch {
      action = {};
    }
  }

  // 搜索结果进入（action 携带 messageIndex）：导航开始前捕获搜索面身份与
  // 滚动位置——此刻 .ph-session-tabs dataset 与列表 scrollTop 仍在 DOM。
  if (action.type === 'open_session') {
    phSearchLocatePrepare(action);
  }

  if (action.type === 'open_session' && window.isRemoteNamespaceAgentId(action.sessionId)) {
    // 远程历史会话激活（R2-01，ADR-0012 决策 2）：与本地同一动作入口，
    // 身份来自列表项数据层（host 级命名空间 id + 命名空间 sessionId），
    // activate 经服务端命名空间分支转发到远程。
    // 宿主解析优先显式 action.agentId（搜索结果可召回未进目录历史页的
    // 条目，目录查找会落空）；显式宿主必须与 sessionId 同连接，跨连接
    // 寻址不采用，回退目录查找。
    let hostNsId = '';
    const explicitAgentId = String(action.agentId || '').trim();
    const sessionSplit = typeof window.splitRemoteNamespaceId === 'function'
      ? window.splitRemoteNamespaceId(action.sessionId)
      : null;
    if (explicitAgentId && window.isRemoteNamespaceAgentId(explicitAgentId) && sessionSplit) {
      const agentSplit = window.splitRemoteNamespaceId(explicitAgentId);
      if (agentSplit && agentSplit.connectionId === sessionSplit.connectionId) {
        hostNsId = explicitAgentId;
      }
    }
    if (!hostNsId) {
      hostNsId = typeof window.RemoteConnections?.getEntryHostNamespaceId === 'function'
        ? (window.RemoteConnections.getEntryHostNamespaceId(action.sessionId) || '')
        : '';
    }
    if (!hostNsId) {
      // 目录未含该会话（连接断开/条目消失）：显式失败，不猜测宿主。
      window.alert(getCurrentLanguage() === 'zh'
        ? '远程连接不可用，无法打开该会话'
        : 'Remote connection is unavailable for this session');
      return;
    }
    await _activateRemoteHistorySession(hostNsId, action.sessionId, triggerButton, action);
    return;
  }

  if (action.type === 'create_session'
    && typeof window.isRemoteNamespaceAgentId === 'function'
    && window.isRemoteNamespaceAgentId(action.agentId)) {
    // 远程目录新建会话（R2-03，ADR-0012）：action 来自 remoteOnly 项目视图，
    // 本地 allAgents 无宿主记录——agentId 即数据层携带的宿主级命名空间 id，
    // 创建经服务端命名空间分支转发到远程宿主（远程分支强制幂等闸）。
    await _createRemoteWorkspaceSession(action.agentId, action, triggerButton);
    return;
  }

  const activeAgent = window.getCurrentAgentRecord();
  action = await resolveStudioSessionDirectory(activeAgent, action);
  if (!action) return;
  if (typeof window.saveCurrentWorkspaceSurfaceScroll === 'function') {
    window.saveCurrentWorkspaceSurfaceScroll();
  }

  // ── APP 设置面板入口（注册表查表，公共代码不按 APP ID 分支）──────────
  // 首页 block action 只声明通用 type + settings 键；面板实现由各 APP 的
  // 前端模块经 window.ClawFW.appSettingsPanels 注册（如 memo 插件），
  // 可拔插约束与 start_app_conversation 的端点声明同构。跨工作空间入口
  // 经 openAppSettingsPanelWhenReady 等插件装载就绪（hero 路径零等待直通）。
  if (action.type === 'open_app_settings') {
    const key = String(action.settings || '').trim();
    await openAppSettingsPanelWhenReady(key);
    return;
  }

  // ── APP 对话事务入口（ADR-0024 决策 1/2 + 首开入口）────────────────────
  // APP 型工作空间首页的「开始/新建对话」：block action 只声明宿主端点（公共
  // 代码不按 APP ID 分支，可拔插约束），服务端事务负责「恢复活动线程 head 或
  // 新建会话+线程+runtime」（并发防重在业务状态权威写入处），前端拿 threadId
  // 以线程锚进入对话（openConversationTarget：接力窗口挂等待表面、正常路径
  // 绑 runtime 导航——发送竞态全部在服务端收敛）。
  if (action.type === 'start_app_conversation') {
    const endpoint = String(action.endpoint || '').trim();
    if (!endpoint.startsWith('/protoclaw/')) {
      window.alert(getCurrentLanguage() === 'zh'
        ? '对话入口配置非法（缺少服务端端点）'
        : 'Conversation action is misconfigured (missing server endpoint)');
      return;
    }
    if (_appConversationActionInFlight) return;
    _appConversationActionInFlight = true;
    if (triggerButton) window.markActionLoading(triggerButton);
    const actionNavEpoch = _navigationGuardEpoch;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      const result = await response.json().catch(() => null);
      if (!response.ok || !result?.ok || !result?.threadId) {
        throw new Error(result?.message || result?.code || `HTTP ${response.status}`);
      }
      if (actionNavEpoch !== _navigationGuardEpoch) return; // 并发导航已接管
      // 线程事实与 agent 投影先行刷新：openConversationTarget 从 allAgents
      // 解析 runtime 绑定（child 条目按 parent_id + head session 匹配），
      // 新建会话的条目此刻往往尚未被轮询拉到——不刷新会走 open_session
      // 兜底并因投影滞后在校验处误报 navigation_failed（业务实际已成功）。
      if (typeof window.refreshThreads === 'function') {
        await window.refreshThreads(true).catch(() => {});
      }
      await loadAgents().catch(() => {});
      if (actionNavEpoch !== _navigationGuardEpoch) return;
      const opened = await openConversationTarget({
        agentId: String(result.thread?.agentId || activeAgent?.id || '').trim(),
        threadId: result.threadId,
      });
      if (!opened?.ok) {
        throw new Error(opened?.reason || 'navigation_failed');
      }
    } catch (error) {
      window.alert((getCurrentLanguage() === 'zh' ? '对话启动失败：' : 'Failed to start conversation: ')
        + (error?.message || error));
    } finally {
      _appConversationActionInFlight = false;
      if (triggerButton) triggerButton.classList.remove('action-loading');
    }
    return;
  }

  const hasSessions = hasWorkspaceSessions(activeAgent);
  const shouldMarkLoading = !!(
    activeAgent?.id
    && (
      action.type === 'show_chat'
      || action.type === 'resume_session'
      || action.type === 'open_session'
      || action.type === 'open_latest_session'
      || action.type === 'create_session'
      || action.type === 'create_session_from_session'
    )
  );
  if (action.type === 'open_latest_session') {
    if (activeAgent?.id === 'feature-creator') {
      const projects = getFeatureCreatorProjects(activeAgent);
      const latestProject = projects[0] || null;
      if (!latestProject) {
        return;
      }
      action = latestProject.latestSessionId
        ? { type: 'open_session', sessionId: latestProject.latestSessionId }
        : {
            type: 'create_session',
            featureName: latestProject.featureName || '',
            openDirectory: latestProject.openDirectory || '',
            targetDir: latestProject.targetDir || '',
          };
    } else if (activeAgent?.id === 'agent-creator') {
      const projects = getAgentCreatorProjects(activeAgent);
      const latestProject = projects[0] || null;
      if (!latestProject) {
        return;
      }
      action = latestProject.latestSessionId
        ? { type: 'open_session', sessionId: latestProject.latestSessionId }
        : {
            type: 'create_session',
            agentName: latestProject.agentName || '',
            openDirectory: latestProject.openDirectory || '',
            targetDir: latestProject.targetDir || '',
          };
    } else {
      const sessions = getWorkspaceSessions(activeAgent);
      if (sessions.length > 0) {
        action = { type: 'open_session', sessionId: sessions[0].id };
      } else {
        return;
      }
    }
  }

  if (action.type === 'navigate_unit' && action.targetAgentId) {
    await handlePrebuiltAgentClick(action.targetAgentId);
    return;
  }

  if (action.type === 'prime_workspace_form') {
    const formId = String(action.formId || '');
    const values = action.values && typeof action.values === 'object' ? action.values : {};
    if (activeAgent?.id) {
      const draft = getWorkspaceFormDraft(activeAgent);
      draft[formId] = normalizeWorkspaceStartupDraft(activeAgent, {
        ...(draft[formId] || {}),
        ...values,
      });
      saveWorkspaceFormDraft(activeAgent.id, draft);
    }
    window.setPreferredUnitMode(action.target ? `block:${String(action.target)}` : `block:${formId}`, activeAgent);
    window.renderCurrentMainView();
    return;
  }

  if (action.type === 'open_feature_upload') {
    openFeatureUploadDialog();
    return;
  }

  if (action.type === 'open_artifact_preview') {
    setCurrentWorkspaceArtifactDetail({
      agentId: activeAgent?.id || '',
      blockId: String(action.blockId || ''),
      artifactId: String(action.artifactId || ''),
    });
    window.renderCurrentMainView();
    return;
  }

  if (action.type === 'close_artifact_preview') {
    if (currentWorkspaceArtifactDetail && currentWorkspaceArtifactDetail.agentId === (activeAgent?.id || '') && currentWorkspaceArtifactDetail.blockId === String(action.blockId || '')) {
      setCurrentWorkspaceArtifactDetail(null);
    }
    window.renderCurrentMainView();
    return;
  }

  if (action.type === 'open_project_docset_preview') {
    setCurrentWorkspaceDocsetDetail({
      agentId: activeAgent?.id || '',
      blockId: String(action.blockId || ''),
      section: String(action.section || ''),
      itemId: String(action.itemId || ''),
    });
    window.renderCurrentMainView();
    return;
  }

  if (action.type === 'close_project_docset_preview') {
    if (currentWorkspaceDocsetDetail && currentWorkspaceDocsetDetail.agentId === (activeAgent?.id || '') && currentWorkspaceDocsetDetail.blockId === String(action.blockId || '')) {
      setCurrentWorkspaceDocsetDetail(null);
    }
    window.renderCurrentMainView();
    return;
  }

  if (action.type === 'apply_workspace_bundle') {
    await applyWorkspaceBundle(action.formId || 'assembly-form', action.bundle || {});
    return;
  }

  if (action.type === 'launch_assembly_instance') {
    await launchAssemblyInstance();
    return;
  }

  if (action.type === 'compacted_resume_session') {
    if (!activeAgent?.id || !action.sessionId) return;
    const confirmed = window.confirm(window.t('workspace_compacted_resume_confirm'));
    if (!confirmed) {
      return;
    }

    const _navGuard = _navigationGuardEpoch;
    const isZh = getCurrentLanguage() === 'zh';
    const toastId = 'compact-resume-' + action.sessionId;
    const sourceSession = getWorkspaceSessionById(activeAgent, action.sessionId);
    let compactSessionCommitted = false;
    const compactOperation = beginSidebarOperation({
      type: 'create',
      kind: 'summary',
      phase: 'generating',
      agentId: activeAgent.id,
      sourceSessionId: action.sessionId,
      sourceRuntimeId: currentRuntimeAgentId || '',
      projectId: sourceSession?.projectId || '',
      workshopProjectId: sourceSession?.workshopProjectId || '',
      projectDir: sourceSession?.openDirectory || '',
      projectName: getPathLeaf(sourceSession?.openDirectory || ''),
      title: sourceSession?.title || '',
    });
    ClawToast.show({
      id: toastId,
      title: isZh ? '正在创建轻量继续会话...' : 'Creating compacted resume session...',
      status: 'loading',
    });
    try {
      const result = await createCompactedResumeSession(activeAgent.id, action.sessionId, 'summarized-nine-section', null, null, null, {
        operationId: compactOperation.operationId,
      });
      applySidebarMutationDeltaWithDiagnostics(compactOperation.operationId, activeAgent.id, result);
      const targetSessionId = String(result?.session?.id || '').trim();
      compactSessionCommitted = Boolean(targetSessionId);
      if (result?.threadSuccession?.applied === true) {
        finishSidebarOperation(compactOperation.operationId, 'settled');
        ClawToast.update(toastId, { status: 'success', title: isZh ? '接续完成' : 'Handoff completed' });
        return;
      }
      updateSidebarOperation(compactOperation.operationId, {
        phase: 'target-starting',
        targetSessionId,
        title: result?.session?.title || compactOperation.title,
        serverRevision: result?.revision ?? null,
      });
      // The server has already committed the session and performed the bounded
      // runtime startup observation. Do not block the UI on a second readiness
      // poll; a missing immediate runtime is a delayed startup, not a failure.
      // 远程目标（R2-02）：响应中的 agent 是远程端 runtime 形态（裸 id），不进
      // 入本地 allAgents——切换走远程目录轮询（与 R2-01 activate 同链路）。
      const _isRemoteSession = typeof window.isRemoteNamespaceAgentId === 'function' && window.isRemoteNamespaceAgentId(action.sessionId);
      const readyAgent = (_isRemoteSession ? null : result?.agent) || null;
      const targetStopped = false;
      const managedReadyAgent = readyAgent ? (window.upsertConnectedAgent(readyAgent) || readyAgent) : null;
      const nextRuntimeId = managedReadyAgent ? (getRuntimeId(managedReadyAgent) || null) : null;
      if (nextRuntimeId) {
        updateSidebarOperation(compactOperation.operationId, { phase: 'target-ready', targetRuntimeId: nextRuntimeId });
        if (_navGuard === _navigationGuardEpoch) {
          window.setPreferredUnitMode('chat', managedReadyAgent);
          beginChatLoadingSession();
          await requestSwitch(nextRuntimeId, 'compact-resume');
        }
        finishSidebarOperation(compactOperation.operationId, 'settled');
      } else if (_isRemoteSession && targetSessionId && _navGuard === _navigationGuardEpoch) {
        // 远程轻量继续：等待远程目录投影带出新 runtime 后按命名空间引用切换；
        // 目录未及时出现时留给 catalog 轮询自然带出，不伪装失败。
        const remoteRuntimeRef = await window.RemoteConnections?.waitForRuntimeForSession?.(targetSessionId, 50);
        if (remoteRuntimeRef && _navGuard === _navigationGuardEpoch) {
          await switchAgent(remoteRuntimeRef);
        } else {
          void loadAgents();
          if (typeof window.renderCurrentMainView === 'function') window.renderCurrentMainView();
        }
        finishSidebarOperation(compactOperation.operationId, 'settled');
      } else {
        // The session commit succeeded; readiness observation is deliberately
        // non-blocking and must not leave a synthetic sidebar operation behind.
        if (!targetStopped) finishSidebarOperation(compactOperation.operationId, 'settled');
        setLastRenderedWorkspaceHtml('');
        window.renderCurrentMainView();
      }
      loadAgents().catch(e => console.warn(e));
      ClawToast.update(toastId, {
        status: 'success',
        title: isZh ? '轻量继续会话已创建' : 'Compacted resume session created',
      });
    } catch (error) {
      console.error('Failed to compact-resume session:', error);
      if (!compactSessionCommitted) {
        finishSidebarOperation(compactOperation.operationId, 'failed', { errorCode: 'compact_resume_failed' });
        ClawToast.update(toastId, {
          status: 'error',
          title: isZh ? '轻量继续失败' : 'Compacted resume failed',
          description: (error && error.message ? error.message : String(error)),
        });
      } else {
        finishSidebarOperation(compactOperation.operationId, 'settled');
        ClawToast.update(toastId, {
          status: 'success',
          title: isZh ? '轻量继续会话已创建' : 'Compacted resume session created',
        });
      }
      clearChatLoadingSession();
    }
    return;
  }

  if (action.type === 'compact_session_menu') {
    // Target agent may differ from the currently active one when triggered
    // from another agent's sidebar runtime ctx-menu — prefer explicit agentId.
    // 远程宿主命名空间 id 不在 allAgents：以最小 agent 形状承载流程，
    // 网络层由 createCompactedResumeSession 的远程分支收敛转发目标。
    const _csRemoteHostId = (action.agentId && typeof window.isRemoteNamespaceAgentId === 'function' && window.isRemoteNamespaceAgentId(action.agentId))
      ? action.agentId
      : '';
    const _csAgent = _csRemoteHostId
      ? { id: _csRemoteHostId }
      : ((action.agentId && allAgents.find((a) => a.id === action.agentId)) || activeAgent);
    if (!_csAgent?.id || !action.sessionId) return;
    const compactType = action.compactType || 'summary';

    if (compactType === 'trim') {
      openTrimPage(_csAgent.id, action.sessionId);
      return;
    }

    // trim_all：全量精简、不生成摘要（slash /trim 入口；确认已在入口完成）
    const isTrimAll = compactType === 'trim_all';
    const strategy = isTrimAll ? '' : 'summarized-nine-section';
    const _csPolicy = isTrimAll ? { preservedTurns: [], preservedMsgRanges: [] } : null;
    const _csIsZh2 = getCurrentLanguage() === 'zh';
    if (!isTrimAll) {
      // 线程会话（ADR-0032）：摘要是同一对话内的上下文接力——不说「创建新
      // 会话」，历史自动存档。索引未就绪时保守回落 Session 语义文案。
      const _csOnThread = typeof window.isThreadHostAgentId === 'function'
        && window.isThreadHostAgentId(_csAgent.id, action.sessionId);
      const confirmMsg = _csOnThread
        ? (_csIsZh2 ? '确定要总结当前对话历史并继续本对话？\n\n总结前的记录自动存档。' : 'Summarize this conversation and continue here?\n\nPre-summary history is archived automatically.')
        : (action.archiveOriginal
          ? (_csIsZh2 ? '确定要总结当前会话历史并创建新会话？\n\n原会话将被自动归档。' : 'Summarize session history and create a new session?\n\nThe original session will be archived.')
          : window.t('workspace_compact_summary_confirm'));
      if (!window.confirm(confirmMsg)) {
        return;
      }
    }

    window.markSessionLoading(_csAgent.id, action.sessionId);
    const _csNavGuard = _navigationGuardEpoch;
    const _csOldRuntimeId = currentRuntimeAgentId;
    const _csIsZh = getCurrentLanguage() === 'zh';
    const _csToastId = 'compact-summary-' + action.sessionId;
    let _csArchiveRollback = null;
    let _csSessionCommitted = false;
    if (action.archiveOriginal) {
      _csArchiveRollback = markSessionArchivedForMutation(_csAgent.id, action.sessionId, 'summary');
    }
    const _csSourceSession = getWorkspaceSessionById(_csAgent, action.sessionId);
    const _csOperation = _csArchiveRollback?.operationId
      ? getSidebarOperation(_csArchiveRollback.operationId)
      : beginSidebarOperation({
          type: 'create',
          kind: isTrimAll ? 'trim' : 'summary',
          phase: 'generating',
          agentId: _csAgent.id,
          sourceSessionId: action.sessionId,
          sourceRuntimeId: _csOldRuntimeId || '',
          projectId: _csSourceSession?.projectId || '',
          workshopProjectId: _csSourceSession?.workshopProjectId || '',
          projectDir: _csSourceSession?.openDirectory || '',
          projectName: getPathLeaf(_csSourceSession?.openDirectory || ''),
          title: _csSourceSession?.title || '',
        });
    ClawToast.show({
      id: _csToastId,
      title: _csIsZh ? (isTrimAll ? '正在精简会话...' : '正在总结会话历史...') : (isTrimAll ? 'Trimming session...' : 'Summarizing session history...'),
      status: 'loading',
    });
    const _csDoneTitle = _csIsZh ? (isTrimAll ? '精简完成' : '会话总结完成') : (isTrimAll ? 'Trim completed' : 'Session summary completed');
    const _csFailTitle = _csIsZh ? (isTrimAll ? '精简失败' : '总结失败') : (isTrimAll ? 'Trim failed' : 'Summary failed');
    try {
      const _csOptions = {
        archiveOriginal: action.archiveOriginal,
        operationId: _csOperation?.operationId || '',
      };
      if (isTrimAll) {
        _csOptions.appendSummary = false;
        _csOptions.reason = 'trim';
      }
      const result = await createCompactedResumeSession(_csAgent.id, action.sessionId, strategy, null, null, _csPolicy, _csOptions);
      applySidebarMutationDeltaWithDiagnostics(_csOperation?.operationId, _csAgent.id, result);
      const archiveSucceeded = !action.archiveOriginal || result?.archive?.succeeded === true;
      if (!archiveSucceeded && _csArchiveRollback) {
        _csArchiveRollback();
        _csArchiveRollback = null;
      }
      const _csIsRemote = typeof window.isRemoteNamespaceAgentId === 'function' && window.isRemoteNamespaceAgentId(action.sessionId);
      // 归档已提交：源 runtime 处置与新会话导航解耦，立即发起（内部含侧栏条目
      // 的乐观退场）。停靠在导航之后会让老条目等新会话页面完全加载完才开始关闭。
      if (action.archiveOriginal && archiveSucceeded && !_csIsRemote) {
        reconcileArchivedSourceRuntime(_csAgent.id, action.sessionId, _csOldRuntimeId);
      }
      if (result?.liveRuntime && result?.switched) {
        // Live-runtime shortcut path: session switch was already handled
        // inside createCompactedResumeSession — skip normal agent/runtime logic
        loadAgents().catch(e => console.warn(e));
        window.clearSessionLoading(_csAgent.id);
        ClawToast.update(_csToastId, {
          status: 'success',
          title: _csDoneTitle,
        });
        _csArchiveRollback = null;
        return;
      }
      const targetSessionId = String(result?.session?.id || '').trim();
      _csSessionCommitted = Boolean(targetSessionId);
      updateSidebarOperation(_csOperation?.operationId, {
        phase: 'target-starting',
        targetSessionId,
        title: result?.session?.title || _csOperation?.title || '',
        serverRevision: result?.revision ?? null,
      });
      // Re-read the selected thread independently of the sidebar after commit.
      if (result?.threadSuccession?.applied === true) {
        finishSidebarOperation(_csOperation?.operationId, 'settled');
        window.clearSessionLoading(_csAgent.id);
        ClawToast.update(_csToastId, {
          status: 'success',
          title: _csDoneTitle,
        });
        if (action.archiveOriginal && !archiveSucceeded) {
          ClawToast.update(_csToastId, {
            status: 'error',
            title: _csIsZh ? '精简完成，但原会话归档失败' : 'Trim completed, but archiving the original failed',
            description: result?.archive?.error || '',
          });
        }
        await window.refreshThreads(true).catch(() => {});
        loadAgents().catch(e => console.warn(e));
        _csArchiveRollback = null;
        return;
      }
      // The response is authoritative for the committed session. Runtime
      // readiness may arrive after this response; never block or downgrade the
      // completed summary merely because it is not present yet.
      // 远程目标（R2-02）：响应中的 agent 是远程端 runtime 形态（裸 id），不进
      // 入本地 allAgents——切换走远程目录轮询（与 R2-01 activate 同链路）。
      const _csReadyAgent = (_csIsRemote ? null : result?.agent) || null;
      const _csTargetStopped = false;
      const _csConnectedTarget = _csReadyAgent ? (window.upsertConnectedAgent(_csReadyAgent) || _csReadyAgent) : null;
      const nextRuntimeId = _csConnectedTarget ? (getRuntimeId(_csConnectedTarget) || null) : null;
      if (action.archiveOriginal && archiveSucceeded) {
        // The successor and archive were committed by the server. Completing
        // source-runtime disposal later must not turn this summary into a
        // degraded session operation.
        finishSidebarOperation(_csOperation?.operationId, 'settled');
      } else if (nextRuntimeId) {
        updateSidebarOperation(_csOperation?.operationId, { phase: 'target-ready', targetRuntimeId: nextRuntimeId });
      } else if (_csTargetStopped) {
        updateSidebarOperation(_csOperation?.operationId, { phase: 'degraded', errorCode: 'target_runtime_stopped' });
      } else {
        finishSidebarOperation(_csOperation?.operationId, 'settled');
      }
      if (_csNavGuard !== _navigationGuardEpoch) {
        ClawToast.update(_csToastId, {
          status: 'success',
          title: _csDoneTitle,
        });
        if (!action.archiveOriginal && nextRuntimeId) finishSidebarOperation(_csOperation?.operationId, 'settled');
        _csArchiveRollback = null;
        return;
      }
      if (nextRuntimeId) {
        window.setPreferredUnitMode('chat', _csAgent);
        beginChatLoadingSession();
        await requestSwitch(nextRuntimeId, 'compact-summary');
        if (!action.archiveOriginal) finishSidebarOperation(_csOperation?.operationId, 'settled');
      } else if (_csIsRemote && targetSessionId && _csNavGuard === _navigationGuardEpoch) {
        // 远程总结/精简：等待远程目录投影带出新 runtime 后按命名空间引用切换；
        // 目录未及时出现时留给 catalog 轮询自然带出，不伪装失败。
        const _csRemoteRuntimeRef = await window.RemoteConnections?.waitForRuntimeForSession?.(targetSessionId, 50);
        if (_csRemoteRuntimeRef && _csNavGuard === _navigationGuardEpoch) {
          await switchAgent(_csRemoteRuntimeRef);
          if (!action.archiveOriginal) finishSidebarOperation(_csOperation?.operationId, 'settled');
        } else {
          setLastRenderedWorkspaceHtml('');
          window.renderCurrentMainView();
        }
      } else {
        setLastRenderedWorkspaceHtml('');
        window.renderCurrentMainView();
      }
      ClawToast.update(_csToastId, {
        status: 'success',
        title: _csDoneTitle,
      });
      loadAgents().catch(e => console.warn(e));
      if (action.archiveOriginal && !archiveSucceeded) {
        ClawToast.update(_csToastId, {
          status: 'error',
          title: _csIsZh ? '新会话已创建，但原会话归档失败' : 'New session created, but archive failed',
          description: result?.archive?.error || '',
        });
      }
      _csArchiveRollback = null;
    } catch (error) {
      console.error('Failed to compact session:', error);
      if (!_csSessionCommitted) {
        if (_csArchiveRollback) {
          _csArchiveRollback();
          _csArchiveRollback = null;
        } else if (_csOperation?.operationId) {
          finishSidebarOperation(_csOperation.operationId, 'failed', { errorCode: 'summary_failed' });
        }
        ClawToast.update(_csToastId, {
          status: 'error',
          title: error?.code === 'handoff_check_paused'
            ? (_csIsZh ? '接续结果尚未确认' : 'Handoff outcome not confirmed') : _csFailTitle,
          description: (error?.message || String(error)),
        });
      } else {
        finishSidebarOperation(_csOperation?.operationId, 'settled');
        _csArchiveRollback = null;
        ClawToast.update(_csToastId, {
          status: 'success',
          title: _csDoneTitle,
        });
      }
      window.clearSessionLoading(_csAgent.id);
      clearChatLoadingSession();
    }
    return;
  }

  if (action.type === 'view_session_record') {
    if (!action.agentId || !action.sessionId) return;
    // 只读浏览唯一实现（归档对话 / 线程历史存档）：
    // 读会话自身记录渲染、不启动也不绑定 runtime，视图冻结在该 Session。
    await openReadOnlySession({
      agentId: String(action.agentId),
      sessionId: String(action.sessionId),
      threadId: action.threadId,
      title: action.title,
      archived: action.archived === true,
    });
    return;
  }

  if (action.type === 'open_summary') {
    if (!action.agentId || !action.sessionId) return;
    openSummaryPopup(action.agentId, action.sessionId);
    return;
  }

  if (action.type === 'generate_summary') {
    if (!action.agentId || !action.sessionId) return;
    openSummaryPopup(action.agentId, action.sessionId);
    return;
  }

  if (action.type === 'delete_session') {
    // 远程会话（sessionId 命名空间化）：确认后经远程转发删除并刷新远程
    // catalog；不进入本地会话记录手术（远程会话不在 allAgents）。
    const _delIsRemote = typeof window.isRemoteNamespaceAgentId === 'function' && window.isRemoteNamespaceAgentId(action.sessionId);
    if (_delIsRemote) {
      if (!action.sessionId) return;
      const _delHostNs = window.RemoteConnections?.getHostNamespaceIdForSession?.(action.sessionId, '');
      if (!_delHostNs) return;
      const _delConfirm = window.confirm(window.t('workspace_session_delete_confirm').replace('{{id}}', action.sessionId));
      if (!_delConfirm) return;
      const _delToastId = 'remote-delete-' + action.sessionId;
      try {
        const response = await fetch('/protoclaw/prebuilt_sessions/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
          body: JSON.stringify({ agentId: _delHostNs, sessionId: action.sessionId, responseMode: 'delta' }),
        });
        if (!response.ok) {
          throw new Error(await response.text().catch(() => 'delete session failed'));
        }
        ClawToast.show({ id: _delToastId, title: getCurrentLanguage() === 'zh' ? '会话已删除' : 'Session deleted', status: 'success' });
        window.RemoteConnections?.refresh?.();
      } catch (e) {
        ClawToast.show({ id: _delToastId, title: (getCurrentLanguage() === 'zh' ? '删除失败：' : 'Delete failed: ') + (e?.message || e), status: 'error' });
      }
      return;
    }
    if (!activeAgent?.id || !action.sessionId) return;
    const targetAgent = allAgents.find((item) => item.id === activeAgent.id) || null;
    const currentSessions = getWorkspaceSessions(targetAgent);
    const deletedSession = currentSessions.find((session) => session?.id === action.sessionId) || null;
    // 确认文案优先用会话标题：裸 session id（session-1793106357101-55ff00）对
    // 用户没有辨识意义。找不到会话记录（竞态/列表滞后）时回退 id。
    const sessionTitle = deletedSession?.title || action.sessionId;
    const confirmMsg = window.t('workspace_session_delete_confirm').replace('{{id}}', sessionTitle);
    const confirmed = window.confirm(confirmMsg);
    if (!confirmed) {
      return;
    }

    const deletedWasActive = action.sessionId === (getHostSelectedSessionId(targetAgent));
    const runtimeAgent = allAgents.find((item) => (
      item?.source !== 'prebuilt'
      && String(item?.parent_id || '') === String(activeAgent.id)
      && getRuntimeBoundSessionId(item) === String(action.sessionId)
    )) || null;
    const affectedRuntimeId = runtimeAgent?.runtime_session_id
      || runtimeAgent?.runtimeSessionId
      || runtimeAgent?.id
      || (deletedWasActive ? (targetAgent?.runtime_session_id || targetAgent?.runtimeSessionId || null) : null);
    const deleteOperation = beginSidebarOperation({
      type: 'delete',
      kind: 'delete',
      phase: 'committing',
      agentId: activeAgent.id,
      sourceSessionId: action.sessionId,
      sourceRuntimeId: affectedRuntimeId || '',
      projectDir: deletedSession?.openDirectory || '',
      projectName: deletedSession?.openDirectory ? getPathLeaf(deletedSession.openDirectory) : '',
      title: deletedSession?.title || action.sessionId,
    });
    // Deletion removes the authoritative Session/Thread before every Viewer
    // snapshot has dropped its child entry. Suppress this exact runtime until a
    // fresh snapshot confirms retirement; otherwise the stale child reappears
    // as an ungrouped row named after its Session id.
    if (affectedRuntimeId) {
      markPendingRuntimeStop(activeAgent.id, action.sessionId, affectedRuntimeId);
    }

    if (deletedWasActive) {
      applyManagedPrebuiltAgent(activeAgent.id, null);
    }
    const remainingSessions = currentSessions.filter((s) => s.id !== action.sessionId);
    const nextActiveId = remainingSessions.length > 0
      ? (deletedWasActive ? remainingSessions[0].id : getHostSelectedSessionId(targetAgent))
      : null;
    updateAgentRecord(activeAgent.id, hostSessionSelectionPatch({
      ...targetAgent?.workspace_sessions, sessions: remainingSessions,
    }, nextActiveId));

    // 删除与左栏摘除同一时点退场：正在查看被删对话就立刻回工作空间首页，
    // 不等删除事务（停 runtime、清快照）回执。否则主视图停在已删除对话上，
    // 其 runtime 404 只会反复触发 fast poll。
    const deletedThreadId = (typeof window.getThreadForSession === 'function'
      ? window.getThreadForSession(activeAgent.id, action.sessionId)?.threadId : '') || '';
    const exitEpoch = exitDisplayedConversation({
      agentId: activeAgent.id,
      sessionId: action.sessionId,
      threadId: deletedThreadId,
      runtimeId: affectedRuntimeId || '',
    }, activeAgent.id);

    // ADR-0042：IM 工作空间不再有「门户会话列表」——接线员是一个线程，
    // 门户消息进入该线程的 head 会话，会话级删除只可能从通用入口（侧栏 /
    // 线程视图）发生，因此这里不再有 IM 专属的 DOM 精修分支。
    //
    // 保留的清理：若删除的正是升级前遗留的接线员会话，顺手清掉
    // receptionistSessionId。该字段只供升级迁移读取，残留会让每次换代都
    // 重复尝试归档一个已不存在的会话（best-effort 失败会一直重试）。
    const staleImDraft = typeof window.getIMWorkspaceDraft === 'function' ? window.getIMWorkspaceDraft() : null;
    if (staleImDraft?.workspaceConfig
      && String(staleImDraft.workspaceConfig.receptionistSessionId) === String(action.sessionId)) {
      staleImDraft.workspaceConfig.receptionistSessionId = '';
      if (typeof window.saveIMWorkspaceConfig === 'function') {
        window.saveIMWorkspaceConfig().catch((e) => console.warn('IM legacy reference cleanup failed:', e));
      }
    }
    setShouldAnimateWorkspaceSurface(false);
    window.renderCurrentMainView();

    try {
      const response = await fetch('/protoclaw/prebuilt_sessions/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
        body: JSON.stringify({
          agentId: activeAgent.id,
          sessionId: action.sessionId,
          responseMode: 'delta',
          operationId: deleteOperation.operationId,
        }),
      });
      if (!response.ok) {
        throw new Error(await response.text().catch(() => 'delete session failed'));
      }
      const result = await response.json();
      if (result?.ok === false || result?.status === 'partial') {
        throw new Error(result?.code || 'delete_incomplete');
      }
      applySessionMutationDelta(activeAgent.id, result);
      // T006 / T005：Session 删除入口返回实际对象是 Thread（target shape，
      // 响应带 threadId + cleanup 级联清理事实）时，UI 刷新 Thread 而不是
      // 只刷新 Session——线程视图（coder 入口）立即反映删除/成员归并。
      if (result?.threadId || result?.target?.actual?.type === 'thread') {
        if (typeof window.refreshThreads === 'function') window.refreshThreads(true).catch(() => {});
      }
      if (result?.deleted?.sessions) {
        updateAgentRecord(activeAgent.id, {
          ...hostSessionSelectionPatch(result.deleted.sessions, result.deleted.activeSessionId),
        });
      }
      if (result?.agent) {
        applyManagedPrebuiltAgent(activeAgent.id, result.agent);
      }
      finishSidebarOperation(deleteOperation.operationId, 'settled', {
        serverRevision: result?.deleted?.revision ?? result?.revision ?? null,
      });
      if (affectedRuntimeId) clearAgentRuntimeCache(affectedRuntimeId);
      const targetSessionId = String(result?.targetSessionId || '').trim();
      if (targetSessionId) {
        await navigateToSessionMutationTarget(activeAgent.id, result, affectedRuntimeId,
          exitEpoch !== null ? { exitedAtEpoch: exitEpoch } : undefined);
      }
      // IM 工作空间删除会话后仍需刷新 IM 草稿（归一化后的形状），其余走
      // Agent 列表刷新。判定按「当前是否正在编辑 IM 配置」，不再依赖已退役
      // 的门户会话列表字段。
      if (typeof window.getIMWorkspaceDraft === 'function' && activeAgent.id === 'qqbot') {
        window.ensureIMWorkspaceLoaded(true).catch(e => console.warn(e));
      } else {
        loadAgents().catch(e => console.warn(e));
      }
    } catch (error) {
      console.error('Failed to delete session:', error);
      if (affectedRuntimeId) {
        releasePendingRuntimeStop(affectedRuntimeId, activeAgent.id, action.sessionId);
      }
      updateAgentRecord(activeAgent.id, hostSessionSelectionPatch({
        ...targetAgent?.workspace_sessions, sessions: currentSessions,
      }, getHostSelectedSessionId(targetAgent)));
      finishSidebarOperation(deleteOperation.operationId, 'failed', { errorCode: 'delete_failed' });
      // 失败回滚后 IM 草稿需要重新对齐服务端事实
      if (typeof window.getIMWorkspaceDraft === 'function' && activeAgent.id === 'qqbot') {
        window.ensureIMWorkspaceLoaded(true).catch(e => console.warn(e));
      }
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
      window.alert((getCurrentLanguage() === 'zh' ? '删除会话失败：' : 'Failed to delete session: ') + (error?.message || error));
    }
    return;
  }

  if (action.type === 'unarchive_session') {
    if (!activeAgent?.id || !action.sessionId) return;
    // Delegate to ctxArchiveSession which handles optimistic update + API + re-render
    ctxArchiveSession({ ns: activeAgent.id, id: action.sessionId });
    return;
  }

  // Studio 详情开关：宿主不直接持有插件实现，按统一动作名转交给已装载的
  // 插件（未装载时静默跳过，与「功能不可用」同义）。
  if (action.type === 'open_studio_feature' && action.featureId) {
    window.ClawFW.actions.invoke('agent-studio.openFeatureById', null, null, action.featureId);
    return;
  }

  if (action.type === 'close_studio_feature') {
    window.ClawFW.actions.invoke('agent-studio.closeFeature', null, null);
    return;
  }


  if ((action.type === 'show_chat' || action.type === 'resume_session') && !hasSessions) {
    return;
  }

  // ── 归档对话：只读浏览，不启动 runtime ────────────────────────────────
  // 归档禁止的是「重新启动运行」（归档事务要求停运行、确认最终保存，避免新
  // 写入者覆盖快照），不是「查看内容」。打开动作因此改走只读读档路径：
  // 服务端 activate 对 archived 会话返回 session_archived，直接送到启动入口
  // 必然报错。判定与列表分区同源（phConversationArchived：线程 lifeState
  // 优先，无线程会话读 archived 标志），避免列表显示已归档而这里仍按可运行
  // 打开。执行位置必须在受管会话分支之前——那里会真正调 activate。
  if (action.type === 'open_session' && activeAgent?.id && action.sessionId
    && (action.archived ?? phConversationArchived(activeAgent.id,
      getWorkspaceSessionById(activeAgent, action.sessionId)))) {
    await openReadOnlySession({
      agentId: activeAgent.id,
      sessionId: action.sessionId,
      title: getWorkspaceSessionById(activeAgent, action.sessionId)?.title || '',
      archived: true,
    });
    return;
  }

  const needsManagedSession =
    activeAgent?.source === 'prebuilt'
    && (
      action.type === 'create_session'
      || action.type === 'create_session_from_session'
      || action.type === 'open_session'
    );

  if (needsManagedSession) {
    // 正在归档 / 删除的对话不再接受打开：主视图与列表已按退场意图摘除该
    // 对话（sidebar-operations.isConversationExitPending），迟到的点击不得
    // 重新拉起正在退役的 runtime。
    if (action.type === 'open_session' && action.sessionId) {
      const exitingThreadId = (typeof window.getThreadForSession === 'function'
        ? window.getThreadForSession(activeAgent.id, action.sessionId)?.threadId : '') || '';
      if (isConversationExitPending(activeAgent.id, {
        sessionId: action.sessionId,
        threadId: exitingThreadId,
      })) {
        return;
      }
    }
    const selectionEpoch = _navigationGuardEpoch;
    action = await window.ClawFW.workspaceAgents.selectForNewSession(activeAgent, action);
    if (!action || selectionEpoch !== _navigationGuardEpoch) return;
    // A session becomes the user's navigation target as soon as the operation
    // starts. Its runtime may still be absent, so keep the target intent
    // separate from currentRuntimeAgentId and render the chat loading surface
    // immediately instead of leaving the workspace home visible. Do not replace
    // an already-mounted runtime view until the server identifies the target;
    // that path still needs the existing same-runtime switch safeguards.
    const showPendingChatSurface = !currentRuntimeAgentId;
    if (showPendingChatSurface) {
      window.beginPendingSessionNavigation(activeAgent.id, action.sessionId || '', 'committing');
      window.resetRuntimeBackedSurfaceState();
      setCurrentWorkspaceTab('chat');
      beginChatLoadingSession();
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
    }
    else {
      window.beginPendingSessionNavigation(activeAgent.id, action.sessionId || '', 'committing');
    }
    if (action.type === 'open_session' && action.sessionId) {
      window.markSessionLoading(activeAgent.id, action.sessionId);
    }
    if (triggerButton) window.markActionLoading(triggerButton);
    // Declared outside try so the catch block can still settle the operation.
    let sidebarOperation = null;
    const managedNavigationEpoch = _navigationGuardEpoch;
    try {
      sessionSwitch.prebuiltSessionSwitchInFlight = true;
      const sessionAction = action.type === 'open_session'
        ? { type: 'open_session', sessionId: action.sessionId }
        : {
            type: action.type,
            sessionId: action.sessionId,
            formId: action.formId,
            workspaceAgentId: action.workspaceAgentId,
            featureName: action.featureName,
            agentName: action.agentName,
            projectName: action.projectName,
            openDirectory: action.openDirectory,
            // 项目目标的新对话显式携带稳定 projectId（045）；目录目标为空
            projectId: String(action.projectId || '').trim() || undefined,
            workshopProjectId: String(action.workshopProjectId || '').trim() || undefined,
            // 入口选择的运行模式（右键菜单）：standard / container；缺省不携带
            runtimeMode: action.runtimeMode,
            targetDir: action.targetDir,
      };
      const runSessionOpen = async () => {
        const _navGuard = managedNavigationEpoch;
        if (_navGuard !== _navigationGuardEpoch) return;
        const previousRuntimeId = normalizeAgentIdentity(activeAgent.runtime_session_id || activeAgent.runtimeSessionId || currentRuntimeAgentId);
        const sourceSessionId = String(getHostSelectedSessionId(activeAgent) || '').trim();
        const knownTargetSession = sessionAction.type === 'open_session'
          ? getWorkspaceSessionById(activeAgent, sessionAction.sessionId)
          : null;
        const sourceSession = sourceSessionId ? getWorkspaceSessionById(activeAgent, sourceSessionId) : null;
        // Assembly launch opens a workbench, not a chat (ADR-0014).
        const assembly = activeAgent.id === 'agent-creator' && action.type === 'create_session' && action.formId === 'assembly-form';
        const creating = sessionAction.type !== 'open_session' && !assembly;
        const origin = creating && sessionAction.sessionId ? getWorkspaceSessionById(activeAgent, sessionAction.sessionId) : null;
        const creation = creating ? beginConversationCreation({
          agentId: activeAgent.id, kind: 'create', sourceSessionId: sessionAction.sessionId || '',
          projectId: origin?.projectId || sessionAction.projectId || '',
          workshopProjectId: origin?.workshopProjectId || sessionAction.workshopProjectId || '',
          openDirectory: origin?.openDirectory || sessionAction.openDirectory || '',
          title: action.agentName || action.featureName || '',
        }) : null;
        sidebarOperation = creation || beginSidebarOperation({
          type: sessionAction.type === 'open_session' ? 'activate' : 'create',
          kind: sessionAction.type === 'open_session' ? 'open' : 'create',
          phase: 'committing',
          agentId: activeAgent.id,
          sourceSessionId,
          sourceRuntimeId: previousRuntimeId || '',
          targetSessionId: knownTargetSession?.id || '',
          // 项目新对话的乐观身份来自动作携带的显式 projectId（045）；
          // 打开/接续类从已知会话记录取归属（045/044）。
          projectId: knownTargetSession?.projectId || sourceSession?.projectId || String(action.projectId || '').trim(),
          workshopProjectId: knownTargetSession?.workshopProjectId || sourceSession?.workshopProjectId
            || sessionAction.workshopProjectId || '',
          projectDir: knownTargetSession?.openDirectory || action.openDirectory || sourceSession?.openDirectory || '',
          projectName: getPathLeaf(knownTargetSession?.openDirectory || action.openDirectory || sourceSession?.openDirectory || ''),
          title: knownTargetSession?.title || action.agentName || action.featureName || '',
        });
        sessionAction.operationId = sidebarOperation.operationId;
        window._storeVisibleSessionInputDraft();
        // Cache handoff is only meaningful for a runtime the user is actually
        // leaving. The host record's runtime_session_id can point at a sibling
        // session's live runtime while the user sits on the workspace home;
        // saving the (already-cleared) view state there would clobber that
        // runtime's valid cache with an empty snapshot.
        const departingRuntimeId = normalizeAgentIdentity(currentRuntimeAgentId);
        if (departingRuntimeId) {
          saveCurrentRuntimeToCache(departingRuntimeId, getRuntimeContextKey(departingRuntimeId, activeAgent));
        }
        const result = await openPrebuiltWorkspaceSession(activeAgent.id, sessionAction);
        if (creation) {
          // The editor may open on the receipt, independently of sidebar handover.
          void creation.commit(result, ({ sessionId, threadId }) => {
            registerSessionActivateTarget(result);
            window.refreshThreads?.(true).catch(() => {});
            if (result.session) window.applyOptimisticWorkspaceSession(activeAgent.id, result.session);
            window.updatePendingSessionNavigation(sessionId, 'starting-runtime');
            if (!currentRuntimeAgentId) {
              if (selectEditableConversation({ agentId: activeAgent.id, sessionId, threadId })) {
                window.applySessionViewPatch({ identity: { agentId: activeAgent.id, sessionId }, connected: false });
              }
              setLastRenderedWorkspaceHtml('');
              window.renderCurrentMainView();
            }
          });
          return;
        }
        applySessionMutationDelta(activeAgent.id, result);
        if (_navGuard !== _navigationGuardEpoch) {
          finishSidebarOperation(sidebarOperation.operationId, 'settled');
          return;
        }
        // T006 / T003：activate 响应按 Thread 成员关系解析目标（target shape）。
        // 历史成员返回 browseOnly=true——挂载只读、绝不推进 head；登记只读
        // 事实（顶栏「只读 · 前往当前 head」+ 输入守卫）并强制 readOnlyMode，
        // 历史会话不显示写入入口；实际生效对象是 Thread 时刷新 Thread 而不是
        // 只刷 Session。
        const _activateBrowseOnly = result?.browseOnly === true;
        registerSessionActivateTarget(result);
        if (_activateBrowseOnly) {
          setReadOnlyMode(true);
          // 工单 037：手动 reset 退役——readOnlyMode 已入渲染签名，
          // 后续 loadAgentData / 主视图渲染按签名差异展示只读面。
        }
        // 线程宿主（coder）：新会话在服务端已建线程，刷新使徽标立即可见
        if (typeof window.refreshThreads === 'function') {
          window.refreshThreads(true).catch(() => {});
        }
        const optimisticAgent = result?.session
          ? (window.applyOptimisticWorkspaceSession(activeAgent.id, result.session) || activeAgent)
          : activeAgent;
        const targetSessionId = String(result?.session?.id || sessionAction.sessionId || '').trim();
        const threadId = String(result?.target?.threadId ?? result?.threadId ?? '').trim();
        const selectTarget = () => selectEditableConversation({ agentId: activeAgent.id, sessionId: targetSessionId,
          threadId, readOnly: _activateBrowseOnly });
        if (!currentRuntimeAgentId && selectTarget()) {
          window.applySessionViewPatch({ identity: { agentId: activeAgent.id, sessionId: targetSessionId }, connected: false });
        }
        window.updatePendingSessionNavigation(targetSessionId, 'starting-runtime');
        updateSidebarOperation(sidebarOperation.operationId, {
          phase: 'target-starting',
          targetSessionId,
          projectDir: result?.session?.openDirectory || sidebarOperation.projectDir,
          projectName: getPathLeaf(result?.session?.openDirectory || sidebarOperation.projectDir),
          title: result?.session?.title || sidebarOperation.title,
          serverRevision: result?.revision ?? null,
        });
        // Render right away without waiting for the runtime to start: an
        // editable conversation (ADR-0064) opens its chat page from the visit
        // created above; otherwise the workspace surface shows the new session
        // in the list.
        // Guard: skip render if user already navigated to a different surface.
        if (!currentRuntimeAgentId && _navGuard === _navigationGuardEpoch) {
          setLastRenderedWorkspaceHtml('');
          window.renderCurrentMainView();
        }
        const isAssemblyLaunch = assembly;
        const nextAgent = result?.agent ? (window.upsertConnectedAgent(result.agent) || result.agent) : null;
        // 用户主动打开/创建会话：立即冻结 viewer 绑定。同 runtime 的会话
        // 切换不经过 switchAgent；若不在此绑定，乐观更新与服务器确认之间
        // contextKey 会沿 allAgents 的 activeSessionId 出现瞬时漂移。
        if (targetSessionId) {
          const bindRuntimeId = String(
            nextAgent?.runtime_session_id || nextAgent?.runtimeSessionId || previousRuntimeId || '',
          ).trim();
          if (bindRuntimeId) {
            if (bindRuntimeId === currentRuntimeAgentId) selectTarget();
            setViewerSessionBinding(bindRuntimeId, targetSessionId);
            const ownerAgentId = String(nextAgent?.parent_id || activeAgent?.id || '').trim();
            if (ownerAgentId && (ownerAgentId !== 'programming-helper' || bindRuntimeId === currentRuntimeAgentId)) {
              window.applySessionViewPatch({ identity: { agentId: ownerAgentId, sessionId: targetSessionId } });
              // 身份切换会清空 sessionMeta，而同 runtime 内切会话不经过 switchAgent /
              // loadAgentData：按已缓存的 detail 同步回来（同步生效，先于下方渲染），
              // Markdown 相对路径图片按其中的 openDirectory 解析。
              window.loadAgentDetail?.(activeAgent.id);
            }
          }
        }
        if (isAssemblyLaunch) {
          finishSidebarOperation(sidebarOperation.operationId, 'settled');
          if (_navGuard !== _navigationGuardEpoch) return;
          window.setPreferredUnitMode('assembly', activeAgent);
          loadAgents().catch((error) => console.error('Failed to refresh agents after assembly launch:', error));
          window.renderCurrentMainView();
          return;
        }
        if (nextAgent?.runtime_session_id || nextAgent?.runtimeSessionId) {
          const nextRuntimeId = nextAgent.runtime_session_id || nextAgent.runtimeSessionId || nextAgent.id;
          updateSidebarOperation(sidebarOperation.operationId, {
            phase: 'target-ready',
            targetRuntimeId: nextRuntimeId,
          });
          if (_navGuard !== _navigationGuardEpoch) {
            finishSidebarOperation(sidebarOperation.operationId, 'settled');
            return;
          }
          window.setPreferredUnitMode('chat', nextAgent);
          let switchSettled = true;
          if (nextRuntimeId === currentRuntimeAgentId) {
            window.clearPendingSessionNavigation();
            clearChatLoadingSession();
            window.beginFollowLatestEntryWindow();
            window.renderCurrentMainView();
          } else {
            switchSettled = (await requestSwitch(nextRuntimeId, 'session-open', { threadId }))?.switched === true;
          }
          if (managedNavigationEpoch === _navigationGuardEpoch) {
            window.clearPendingSessionNavigation();
            clearChatLoadingSession();
          }
          finishSidebarOperation(sidebarOperation.operationId, 'settled');
          // 搜索结果进入（action 携带 messageIndex）：导航落定后定位到命中
          // 消息。正常列表进入不带该字段，行为不变。sessionAction 在上方被
          // 重建为仅含 sessionId（不向服务端传定位字段），messageIndex 从
          // 原始 action 读取。switchAgent 落定会推进导航代次（旧 epoch 比
          // 较恒否），守卫改用 switched 结果 + 当前 runtime 即目标的双重
          // 落定判据；定位模块内部另有 runtime+session 身份锚。
          if (switchSettled
            && currentRuntimeAgentId === nextRuntimeId
            && Number.isInteger(Number(action.messageIndex))) {
            phSearchLocateAfterOpen(action);
          }
          loadAgents().catch((error) => console.error('Failed to refresh agents after opening prebuilt session:', error));
          return;
        }
        // The session is committed and its startup has been requested. Keep the
        // operation settled, but continue the user-initiated navigation as soon
        // as the exact target runtime appears instead of leaving the workspace
        // surface selected indefinitely. The operation stays pending until
        // that navigation settles: its placeholder entry is the only sidebar
        // presentation of the target until the runtime echoes back in a
        // snapshot, and the aggregation layer hands over to the child entry
        // in place once it does.
        const settleManagedOperation = () => finishSidebarOperation(sidebarOperation.operationId, 'settled');
        if (targetSessionId && _navGuard === _navigationGuardEpoch) {
          // The sourceRuntime guard in navigateToSessionMutationTarget asserts
          // "the user is still viewing this runtime". For create/open the user
          // often starts from the workspace home (currentRuntimeAgentId empty);
          // previousRuntimeId comes from the host record and can point at ANY
          // live runtime of this host (a sibling session's), which made the
          // guard reject every navigation whenever another session was running.
          // Pass the runtime the user is actually viewing — empty from the
          // home surface skips the guard; the nav-guard epoch still protects
          // the "user navigated away meanwhile" case.
          const navigationSourceRuntimeId = normalizeAgentIdentity(currentRuntimeAgentId);
          void navigateToSessionMutationTarget(activeAgent.id, {
            targetSessionId,
            operationId: sidebarOperation.operationId,
          }, navigationSourceRuntimeId, { threadId, continueVisit: true }).then((navigated) => {
            // Settle unconditionally: the operation is a data-mutation state,
            // not a view state. Leaving it pending after a failed startup (or
            // after the user navigated away) would pin a stale placeholder.
            settleManagedOperation();
            // A committed session can outlive a failed runtime startup, but a
            // failed navigation must not leave the chat spinner or tabless
            // workspace in an unusable intermediate state. Do not touch the
            // view after a newer user navigation has taken ownership.
            // 搜索结果进入·runtime 延迟就绪路径：导航落定后同样定位（navigated
            // = 内部 requestSwitch 已执行；定位模块自带 runtime+session 身份
            // 锚，用户已切走会自行放弃。epoch 已被 switchAgent 推进，下方旧
            // 代次比较恒否，定位必须在其 return 之前）。
            if (navigated
              && Number.isInteger(Number(action.messageIndex))) {
              phSearchLocateAfterOpen(action);
            }
            if (_navGuard !== _navigationGuardEpoch) return;
            window.clearPendingSessionNavigation();
            clearChatLoadingSession();
            window.renderCurrentMainView();
            if (!navigated) {
              console.warn('Session committed but its runtime did not become ready:', targetSessionId);
            }
          }).catch((error) => {
            settleManagedOperation();
            console.warn('Session navigation failed after commit:', error);
            if (_navGuard === _navigationGuardEpoch) {
              window.clearPendingSessionNavigation();
              clearChatLoadingSession();
              window.renderCurrentMainView();
            }
          });
        } else {
          settleManagedOperation();
        }
        loadAgents().catch((error) => console.error('Failed to refresh agents after starting prebuilt runtime:', error));
      };
      const targetSession = sessionAction.type === 'open_session'
        ? getWorkspaceSessionById(activeAgent, sessionAction.sessionId)
        : null;
      const needsAssemblyDriftWarning = !!(
        targetSession
        && isAssemblySession(targetSession)
        && !isAssemblySessionRunning(activeAgent, targetSession)
        && (activeAgent?.id === 'flow-workspace' || activeAgent?.id === 'agent-creator')
      );
      if (needsAssemblyDriftWarning) {
        await maybeWarnAssemblySessionDrift(activeAgent, sessionAction.sessionId, runSessionOpen);
      } else {
        await runSessionOpen();
      }
    } catch (error) {
      if (managedNavigationEpoch !== _navigationGuardEpoch) {
        if (sidebarOperation) finishSidebarOperation(sidebarOperation.operationId, 'superseded');
        return;
      }
      // 接续挡板 409（activate 竞态：点击时挡板已立但 threads wire 尚未
      // 刷新）：不是失败——转入线程等待表面（挂上一棒消息 + 接力指示），
      // 由 head-advanced 重绑接管。服务端 409 响应设计即为此（携带目标
      // thread 与 head 会话）。
      //
      // 处理顺序有讲究：
      //   1. 先结算本次侧栏操作。409 是「目标已在本线程接续中」的权威
      //      事实，本次 activate 不会再成立，占位必须收口——滞留的
      //      operation 会一直渲染成「正在启动新会话…」。
      //   2. 再直接进等待表面（enterThreadAwaitSurface），不再经
      //      openConversationTarget。后者会先读本地线程缓存判挡板，
      //      挡板判定与请求构成一条可自我循环的路径（点一次 → 409 →
      //      再发起 → 再 409），一次点击就能堆出大量占位。服务端 409
      //      已是结论，前端不需要再试一次来确认。
      if (error?.handoff?.threadId) {
        if (sidebarOperation?.operationId) {
          finishSidebarOperation(sidebarOperation.operationId, 'settled');
        }
        try {
          if (activeAgent.id !== 'programming-helper') {
            await window.refreshThreads?.(true).catch(() => {});
          }
          if (managedNavigationEpoch !== _navigationGuardEpoch) return;
          await openThreadDuringHandoff({
            agentId: activeAgent.id,
            threadId: error.handoff.threadId,
            sessionId: error.handoff.sessionId,
          });
          return;
        } catch (fallbackError) {
          console.error('[workspace-actions] await surface fallback failed:', fallbackError);
        }
      }
      console.error('Failed to open prebuilt session:', error);
      if (managedNavigationEpoch === _navigationGuardEpoch) {
        window.clearPendingSessionNavigation();
      }
      if (sidebarOperation?.operationId) {
        finishSidebarOperation(sidebarOperation.operationId, 'failed', { errorCode: 'session_open_failed' });
      }
      window.alert(`Session failed: ${error && error.message ? error.message : error}`);
      return;
    } finally {
      sessionSwitch.prebuiltSessionSwitchInFlight = false;
      // Keep the target chat surface mounted while a newly committed session is
      // still waiting for its runtime. The pending navigation is cleared by
      // switchAgent on successful runtime binding (or by a newer user
      // navigation); clearing it here would flash the workspace welcome state
      // between session commit and runtime readiness.
      if (shouldMarkLoading
        && managedNavigationEpoch === _navigationGuardEpoch
        && !window.hasPendingSessionNavigation(activeAgent)) {
        clearChatLoadingSession();
        window.renderCurrentMainView();
      }
      if (shouldMarkLoading) window.clearSessionLoading(activeAgent.id);
      else if (triggerButton) triggerButton.classList.remove('action-loading');
    }
  }

  if (action.type === 'show_chat' || action.type === 'resume_session') {
    window.beginFollowLatestCooldown();
    window.beginFollowLatestEntryWindow();
    window.setPreferredUnitMode('chat', activeAgent);
  } else if (action.type === 'show_home') {
    window.setPreferredUnitMode('home', activeAgent);
  } else if (action.type === 'show_workspace_tab' && action.tab) {
    window.setPreferredUnitMode(String(action.tab), activeAgent);
  } else if (action.type === 'show_block' && action.target) {
    window.setPreferredUnitMode(`block:${action.target}`, activeAgent);
  }
  window.renderCurrentMainView();
}


// ── Remote history session activation (R2-01, ADR-0012 决策 2) ──────────────
// 点击远程历史会话 = 与本地完全相同的激活语义（activate → 目标宿主启动
// runtime），无确认层、无远程特判 UI。激活后远程 catalog 出现运行中 runtime，
// Phase 1.5 统一投影自动带出（零新代码）；此处轮询目录条目出现后切换焦点。
// 断线/远程不可达按 ADR-0011 三分类由 operation 契约显式呈现。
async function _activateRemoteHistorySession(hostNsId, sessionId, triggerButton, locateAction) {
  if (triggerButton) window.markActionLoading(triggerButton);
  // 导航代次守卫锚点：等待 runtime 期间用户切走（epoch 前进）则放弃，
  // 不把用户抢回目标会话。
  const navEpoch = _navigationGuardEpoch;
  try {
    const response = await fetch('/protoclaw/prebuilt_sessions/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
      body: JSON.stringify({
        agentId: hostNsId,
        sessionId,
        responseMode: 'delta',
      }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      // 契约失败形态（三分类）显式呈现，不静默排队、不伪装成功。
      throw new Error(result?.message || result?.error || (await response.text().catch(() => `HTTP ${response.status}`)));
    }
    ClawToast.show({
      id: `remote-activate-${result?.session?.id || sessionId}`,
      status: 'success',
      title: getCurrentLanguage() === 'zh' ? '远程会话已启动' : 'Remote session started',
      description: result?.session?.title || '',
    });
    // 远程 runtime 经 Phase 1.5 投影自动进入侧栏；等待目录条目出现后切换。
    const runtimeRef = await _waitForRemoteRuntimeForSession(sessionId, 50);
    if (navEpoch !== _navigationGuardEpoch) return;
    if (runtimeRef) {
      await switchAgent(runtimeRef);
      // 搜索结果进入（locateAction 携带 messageIndex）：导航落定后定位到
      // 命中消息。switchAgent 内部推进导航代次，此处不可再用入口 epoch
      // 比较；定位模块自带 runtime+session 身份锚，用户已切走会自行放弃。
      if (locateAction
        && Number.isInteger(Number(locateAction.messageIndex))) {
        phSearchLocateAfterOpen(locateAction);
      }
    } else {
      // 会话已在远程激活；runtime 就绪有延迟时留给 catalog 轮询自然带出。
      void loadAgents();
      if (typeof window.renderCurrentMainView === 'function') window.renderCurrentMainView();
    }
  } catch (error) {
    window.alert(`Session failed: ${error && error.message ? error.message : error}`);
  } finally {
    if (triggerButton) triggerButton.classList.remove('action-loading');
  }
}

// ── Remote workspace session creation (R2-03, ADR-0012 决策 2) ──────────────
// remoteOnly 项目视图的"新对话"：本地无宿主 agent 记录，创建请求携带宿主级
// 命名空间 id，经服务端命名空间分支转发到远程宿主（远程端启动 runtime）。
// 响应中的裸会话 id 经 namespaceMutationResult 命名空间化（宿主 id 自带
// connectionId，可直接作为归一化基准），随后与 R2-01 activate 同链路：轮询
// 远程目录条目出现后切换焦点。断线/失败按 ADR-0011 三分类显式呈现，无静默重试。
async function _createRemoteWorkspaceSession(hostNsId, action, triggerButton) {
  if (triggerButton) window.markActionLoading(triggerButton);
  const openDirectory = String(action.openDirectory || '').trim();
  let sidebarOperation = null;
  try {
    if (!hostNsId || !openDirectory) {
      // 无目录身份无法在远程定位创建目标：显式失败，不猜测。
      throw new Error(getCurrentLanguage() === 'zh'
        ? '缺少创建会话所需的项目目录'
        : 'Missing project directory for session creation');
    }
    const selectionEpoch = _navigationGuardEpoch;
    const detailResponse = await fetch('/protoclaw/agent_detail?agentId=' + encodeURIComponent(hostNsId));
    const detail = await detailResponse.json();
    if (!detailResponse.ok) throw new Error(detail?.error || 'Unable to load workspace Agents');
    if (selectionEpoch !== _navigationGuardEpoch) return;
    action = await window.ClawFW.workspaceAgents.selectForNewSession(detail, action);
    if (!action || selectionEpoch !== _navigationGuardEpoch) return;
    sidebarOperation = beginSidebarOperation({
      type: 'create',
      kind: 'create',
      phase: 'committing',
      agentId: hostNsId,
      sourceSessionId: '',
      sourceRuntimeId: '',
      projectDir: openDirectory,
      projectName: getPathLeaf(openDirectory),
      title: action.agentName || action.featureName || '',
    });
    const response = await fetch('/protoclaw/prebuilt_sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-idempotency-key': newIdempotencyKey() },
      body: JSON.stringify({
        agentId: hostNsId,
        workspaceAgentId: action.workspaceAgentId,
        openDirectory,
        responseMode: 'delta',
        operationId: sidebarOperation.operationId,
      }),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok) {
      // 契约失败形态（三分类）显式呈现，不静默排队、不伪装成功。
      throw new Error(result?.message || result?.error || (await response.text().catch(() => `HTTP ${response.status}`)));
    }
    const namespaced = typeof window.RemoteConnections?.namespaceMutationResult === 'function'
      ? window.RemoteConnections.namespaceMutationResult(hostNsId, result)
      : result;
    const targetSessionId = String(
      namespaced?.session?.id || namespaced?.targetSessionId || namespaced?.newSessionId || '',
    ).trim();
    updateSidebarOperation(sidebarOperation.operationId, {
      phase: 'target-starting',
      targetSessionId,
      projectDir: namespaced?.session?.openDirectory || openDirectory,
      projectName: getPathLeaf(namespaced?.session?.openDirectory || openDirectory),
      title: namespaced?.session?.title || sidebarOperation.title,
      serverRevision: namespaced?.revision ?? null,
    });
    ClawToast.show({
      id: `remote-create-${targetSessionId || sidebarOperation.operationId}`,
      status: 'success',
      title: getCurrentLanguage() === 'zh' ? '远程会话已创建' : 'Remote session created',
      description: namespaced?.session?.title || '',
    });
    if (typeof window.refreshThreads === 'function') {
      window.refreshThreads(true).catch(() => {});
    }
    // 远程 runtime 经 Phase 1.5 统一投影自动进入侧栏；轮询目录条目出现后切换，
    // 未及时出现时留给 catalog 轮询自然带出，不伪装失败。
    const runtimeRef = targetSessionId
      ? await _waitForRemoteRuntimeForSession(targetSessionId, 50)
      : null;
    if (runtimeRef) {
      updateSidebarOperation(sidebarOperation.operationId, { phase: 'target-ready', targetRuntimeId: runtimeRef });
      await requestSwitch(runtimeRef, 'remote-session-create');
    } else {
      void loadAgents();
    }
    finishSidebarOperation(sidebarOperation.operationId, 'settled');
  } catch (error) {
    console.error('Failed to create remote session:', error);
    if (sidebarOperation?.operationId) {
      finishSidebarOperation(sidebarOperation.operationId, 'failed', { errorCode: 'session_create_failed' });
    }
    window.alert(`Session failed: ${error && error.message ? error.message : error}`);
  } finally {
    if (triggerButton) triggerButton.classList.remove('action-loading');
  }
}

// 轮询远程目录直到目标会话的 runtime 出现（远程 activate 启动 runtime 的
// 就绪观察）。目录身份：entry.sessionId 命名空间化匹配目标会话。
// R2-02 起逻辑收敛到 RemoteConnections.waitForRuntimeForSession。
async function _waitForRemoteRuntimeForSession(namespacedSessionId, attempts = 50) {
  if (typeof window.RemoteConnections?.waitForRuntimeForSession === 'function') {
    return window.RemoteConnections.waitForRuntimeForSession(namespacedSessionId, attempts);
  }
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (typeof window.RemoteConnections?.resolveRuntimeRef === 'function') {
      const runtimeRef = window.RemoteConnections.resolveRuntimeRef(namespacedSessionId);
      if (runtimeRef) return runtimeRef;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return null;
}
// ── 桥接期兼容面（kernel-state 访问器桥）────────────────────────────────────
// 唯一桥键 runWorkspaceAction：仍 classic 的消费方在调用时点经 window 取用
// （app-main 的 capture 点击委托与 runWorkspaceActionFromEvent、desktop-open、
// claw-host 插件宿主 API、thread-store、im-actions、ctx-menu-handlers /
// ctx-menu-items、session-list-render、workspace-blocks、
// p2-w2-10-workspace-docset、session-ui、app-chat-input、assembly-actions、
// runtime-mode-menu、ph-thread-history、slash-commands 与悬置域）。
// 注销条件：上列消费方全部改 import
// 后删除对应 defineKey 并下调桥债基线。
// 注册相位：模块求值相——R1/R2/R4 审计已证 classic 相无触达点（静态
// data-workspace-action 元素为 0，元素全部由 boot 之后的渲染产出；桌面壳
// early eval 先经 desktop-open 的 handlePrebuiltAgentClick 闸）。
const actionApi = { runWorkspaceAction };
window.KernelState.defineKey('workspace-actions', 'runWorkspaceAction', runWorkspaceAction);
window.KernelState.claim('workspace-actions', {
  get: (key) => actionApi[key],
  set: (key, value) => { actionApi[key] = value; },
});
