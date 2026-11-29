/**
 * app-ui.js — 工作空间主视图渲染域（P4 活跃域 classic 清零的最后一件）。
 *
 * 迁 ESM 的时序结论（R1–R4 + S 审计，见 P4 计划实施记录）：
 *   - classic 侧对本文件对外符号的触达点全部在函数体 / 默认参数 / 宿主闭包内，
 *     没有解析相（装载期）调用；因此不存在「classic 加载期读它的状态」的顺序
 *     依赖（R1 零触线）。
 *   - 本文件顶层语句都是注册 / 监听 / 查询类（ClawHost primitive 注册、scroll /
 *     resize 监听、面板注册、actions 注册、DOM 查询），从「加载序」推迟到
 *     「模块求值相」等价：DOM 与 classic 宿主工厂由先行脚本建好，deferred 模块
 *     求值早于 DOMContentLoaded，更早于 boot.js 的首屏渲染。
 *   - 唯一的装载期消费方是 workspace-surface-host（导航宿主装配）：它与本文件
 *     互为静态环的一端（app-ui → assembly-actions / workspace-blocks → 本模块），
 *     因此改为**首调惰性**经桥键 createWorkspaceSurfaceHost 取宿主工厂——求值期
 *     零解引用，导航只发生在模块相之后（见该文件头注）。
 *
 * 状态归属（不搬移、不双存储）：
 *   - 渲染槽位 / 单元模式偏好 → render-entry-state（具名 import + setter）
 *   - 身份、选中、只读、展开项目 → agent-store-state；运行时身份 →
 *     orchestration-state；消息列表 → session-view-storage
 *   - 面板宽度 → panel-layout-state
 *   - classic 仍持有的三处（workspaceSurfaceModePreferences /
 *     workspaceSurfaceScrollCache / _workGroupEventsWired）经 app-core 的
 *     createP2BootstrapAppUiStateHost() 最小 host seam 取用
 *   - 其余外来能力：已 ESM 的目标一律具名 import；仍是 classic 的目标
 *     （app-core 的单元 / 导航 / 空态 helper、app-main 的身份解析、悬置域）
 *     经显式 window.X 晚绑定，行尾注释标注定义域。
 *
 * 对外符号仍按桥接期口径发布（domain `app-ui`，见文件末尾）：classic 消费方与
 * 仍走 window 晚绑定的 ESM 消费方语义不变。
 */
import { t } from './i18n.js';
import { escapeHtml } from './modules/markdown-utils.js';
import { getCurrentLanguage } from './modules/i18n-environment-state.js';
import { allAgents, expandedProjectIds, focusedAgentId, readOnlyMode,
  setFocusedAgentId, setReadOnlyMode } from './modules/agent-store-state.js';
import { currentRuntimeAgentId, setCurrentRuntimeAgentId } from './modules/orchestration-state.js';
import { currentMessages } from './modules/session-view-storage.js';
import {
  activeFeaturePanel,
  currentWorkspaceTab,
  lastRenderedWorkspaceHtml,
  lastRenderedWorkspaceScrollKey,
  setActiveFeaturePanel,
  setCurrentProjectDocsetOpen,
  setCurrentProjectDocsetPage,
  setCurrentProjectRequirementEdit,
  setCurrentWorkspaceArtifactDetail,
  setCurrentWorkspaceDocsetDetail,
  setCurrentWorkspaceTab,
  setLastRenderedChatSig,
  setLastRenderedWorkspaceHtml,
  setLastRenderedWorkspaceScrollKey,
  setShouldAnimateWorkspaceSurface,
  setWorkspaceSurfaceScrollSaveRaf,
  shouldAnimateWorkspaceSurface,
  unitModePreferences,
  workspaceSurfaceScrollSaveRaf,
} from './modules/render-entry-state.js';
import { getFeaturePanelWidth, setFeaturePanelWidth } from './modules/panel-layout-state.js';
import { applySessionViewPatch, readCurrentSessionViewState } from './modules/session-view-state.js';
import { beginChatLoadingSession, clearChatLoadingSession } from './modules/chat-loading-host.js';
import { notifyInputSurfaceChanged } from './modules/input-render.js';
import { updateChatProcessToggle } from './modules/input-helpers.js';
import { updateChatContextBar } from './modules/chat-context-bar.js';
import { updateProjectDocsetChrome } from './modules/workspace-docset.js';
import { render, renderChatEmptyState } from './modules/chat-renderer.js';
import {
  applyChatViewportAnchor,
  captureChatViewportAnchor,
  resumeChatViewportObservers,
  runWithSuppressedChatViewportObservers,
  scheduleFollowLatestSettlePass,
  setFollowLatest,
  setPendingChatViewportAnchor,
  getRememberedChatViewportAnchorForContext,
  rememberChatViewportAnchorForContext,
  suppressChatViewportObservers,
  ensureChatViewportObservers,
  cancelChatScrollSettlement,
  updateAssemblySideRailPosition,
  updateFollowLatestButton,
} from './modules/chat-viewport.js';
import { freezeProcessWindowing, unfreezeProcessWindowing } from './modules/lazy-tool-content.js';
import { syncProjectBarPinned, beginProjectBarSettle, endProjectBarSettle } from './modules/chat-scroll.js';
import { domRefs } from './modules/p2-bootstrap-dom.js';
import { callActivity } from './modules/p2-bootstrap-call-activity.js';
import { assemblyUi } from './modules/p2-bootstrap-assembly.js';
import { phSessionUi } from './modules/p2-bootstrap-ph-session.js';
import { debugPanel } from './modules/p2-bootstrap-debug-panel.js';
import {
  ASSEMBLY_BUNDLE_FEATURES,
  ASSEMBLY_PRESET_FEATURES,
  buildAssemblyGeneratedPrompt,
  getAssemblyFeatureLabel,
  getAssemblyPresetDescription,
  getAssemblyPresetLabel,
  getAssemblyPromptValue,
  getAssemblyStageLabel,
  getFeatureRepositoryData,
  getFeatureTypeLabel,
  getRepoLocaleText,
  parseWorkspaceListField,
  renderAssemblyWorkbenchBlock,
  renderFeatureRepositoryBlock,
  renderFlowEditorBlock,
  renderWorkspaceActionGroup,
  renderWorkspaceForm,
  renderWorkspaceHero,
  renderWorkspaceLauncherGrid,
  renderWorkspaceStatusGrid,
  shouldRenderBlock,
} from './modules/workspace-blocks.js';
import {
  getAssemblyDisplayName,
  getAssemblyEditorMode,
  getAssemblyEnvironmentState,
  getAssemblyEnvironmentStatusLabel,
  getAssemblyEnvironmentStatusTone,
  getAssemblySavedConfigSummary,
  getAssemblySessionStatus,
  getWorkspaceFormDraft,
  isAssemblySession,
  isAssemblySessionRunning,
  normalizeAssemblyDraft,
  renderAssemblyStatusChip,
} from './modules/assembly-data.js';
import { getSavedAssemblyConfigs } from './modules/assembly-actions.js';
import { getWorkspaceSessions } from './modules/session-ui.js';
import { canEnterWorkspaceChat, getAgentWorkspaceState } from './modules/project-data.js';
import { renderWorkspaceSessionList } from './modules/session-list-render.js';
import { adoptPhHomeRenderRecord, takePhHomeProjectionRecord } from './modules/ph-home-projection-record.js';
import { tryPhHomeVolatileUpdate } from './modules/ph-home-live-update.js';
import { renderProjectDocsetBlock, renderWorkspaceArtifactsBlock } from './modules/p2-w2-10-workspace-docset.js';
import {
  isPhTopicDetailOpenFor,
  renderOpenPhTopicDetailPage,
  closePhTopicDetail,
  mountPhTopicDetailPage,
} from './modules/ph-topic-detail.js';
import { renderAgentList } from './modules/sidebar-render.js';
import {
  fwRerender,
  renderFWConfirmDialog,
  renderFWCreateDialog,
  renderFWFeatureImportDialog,
  renderFWPromptDialog,
  renderFWSwitchProjectDialog,
} from './modules/fw-config-panel.js';
import { renderFWFeatureSettings } from './modules/feature-config.js';
import { ensureClawModelPresets, getClawModelPresets } from './modules/model-preset-cache.js';
import { formatWorkspaceDate } from './modules/time-format-host.js';
import { saveCurrentRuntimeToCache } from './modules/runtime-view-cache-host.js';
import { getEmptyTodoPlan, renderPlanPanel } from './modules/todo-plan.js';
import { getEmptyOverviewSnapshot } from './modules/overview-data.js';
import { domainForAgent, ensure as ensureLazyDomain, isLoaded as isLazyDomainLoaded } from './modules/lazy-domains.js';
import { renderMonitorPanel, renderStructurePanel } from './modules/debug-overview.js';
import { renderFeaturesPanel, renderReverseHooksPanel } from './modules/debug-features-hooks.js';
import { loadLogs, renderLogsPanel } from './modules/debug-logs.js';
import { loadMcpInfo, renderMcpPanel } from './modules/debug-mcp.js';
import { renderPreflightPanel } from './modules/debug-preflight.js';
import { renderFeaturePanel, syncRailButtons } from './modules/debug-panel-host.js';
import { filesSceneCapability } from './modules/files-scenes.js';
import { openSettings, renderSettingsOverlay } from './modules/model-settings.js';
import { openProxySettings } from './modules/proxy-overlay.js';
import { openRemoteClawSettings } from './modules/remote-claw-settings.js';
import { openRemoteConnectionsManager } from './modules/remote-connections.js';
import { openUsageInfo } from './modules/usage-info-overlay.js';
import { openMcpGateway } from './modules/mcp-gateway-ui.js';

// classic 仍持有的 app-ui 残余状态（app-core 的最小 host seam；app-core 是先行
// 脚本，模块相求值时工厂已就绪，与 p2-bootstrap-* 适配模块同型）。
const appUiState = window.createP2BootstrapAppUiStateHost();

export function createWorkspaceSurfaceHost() {
  return {
    bumpNavigationGuard: () => window.bumpNavigationGuard(),
    closeReadOnlySession: () => { if (typeof window.closeReadOnlySession === 'function') window.closeReadOnlySession(); },
    hasDetail: (id) => window.AgentLoaderHost.loadedAgentDetailIds.has(id),
    loadDetail: (id) => window.loadAgentDetail(id),
    findAgent: (id) => allAgents.find((item) => item.id === id) || null,
    currentAgent: () => window.getCurrentAgentRecord(),
    preferenceKey: (agent) => getUnitPreferenceKey(agent),
    tabs: (agent) => getUnitTabs(agent),
    surfacePreference: (key) => appUiState.workspaceSurfaceModePreferences[key],
    defaultMode: (agent) => getDefaultUnitMode(agent),
    ui: (agent) => window.getCurrentUnitUi(agent),
    focusedAgentId: () => focusedAgentId,
    runtimeId: () => currentRuntimeAgentId,
    contextKey: (id) => window.getRuntimeContextKey(id),
    saveScroll: () => saveCurrentWorkspaceSurfaceScroll(),
    readOnlyMode: () => readOnlyMode,
    saveCache: (id, key) => saveCurrentRuntimeToCache(id, key),
    bindWorkspace: (agentId, tab, previousAgentId, previousRuntimeId) => {
      setFocusedAgentId(agentId || null);
      applySessionViewPatch({ identity: { agentId: agentId || '', sessionId: '' } });
      if (previousRuntimeId) callActivity._recentlyFinishedRuntimes.delete(previousRuntimeId);
      setCurrentRuntimeAgentId(null);
      setReadOnlyMode(false);
      setCurrentWorkspaceArtifactDetail(null);
      setCurrentWorkspaceDocsetDetail(null);
      setCurrentProjectDocsetOpen(false);
      setCurrentProjectRequirementEdit(null);
      setCurrentProjectDocsetPage('requirement');
      setCurrentWorkspaceTab(tab);
      setShouldAnimateWorkspaceSurface(previousAgentId !== agentId);
    },
    setFollowLatest: (value) => setFollowLatest(value),
    resetRuntimeState: (options) => resetRuntimeBackedSurfaceState(options),
    beginPending: (...args) => window.beginPendingSessionNavigation(...args),
    setTab: (tab) => { setCurrentWorkspaceTab(tab); },
    beginLoading: () => beginChatLoadingSession(),
    clearPending: () => window.clearPendingSessionNavigation(),
    renderAgents: () => renderAgentList(),
    render: () => renderCurrentMainView(),
    renderPanel: () => renderFeaturePanel(),
    refreshPanels: (agent) => refreshVisibleWorkspacePanelData(agent),
  };
}

export function upsertConnectedAgent(agent) {
  if (!agent?.id) return null;
  const index = allAgents.findIndex((item) => item.id === agent.id);
  const nextAgent = index >= 0
    ? { ...allAgents[index], ...agent }
    : { ...agent };
  if (index >= 0) {
    allAgents[index] = nextAgent;
  } else {
    allAgents.push(nextAgent);
  }
  return nextAgent;
}

export function getUnitPreferenceKey(agent = window.getCurrentAgentRecord()) {
  if (!agent) return null;
  return agent.source === 'prebuilt' ? agent.id : (agent.id || null);
}

function getPreferredUnitMode(agent = window.getCurrentAgentRecord()) {
  const key = getUnitPreferenceKey(agent);
  return key ? (unitModePreferences[key] || null) : null;
}

export function setPreferredUnitMode(mode, agent = window.getCurrentAgentRecord()) {
  if (mode !== 'chat' && currentWorkspaceTab === 'chat'
      && typeof rememberChatViewportAnchorForContext === 'function') {
    rememberChatViewportAnchorForContext();
  }
  if (mode === 'chat' && currentWorkspaceTab !== 'chat'
      && typeof setPendingChatViewportAnchor === 'function'
      && typeof getRememberedChatViewportAnchorForContext === 'function') {
    setPendingChatViewportAnchor(getRememberedChatViewportAnchorForContext());
  }
  const key = getUnitPreferenceKey(agent);
  if (!key) {
    setCurrentWorkspaceTab(mode);
    return;
  }
  unitModePreferences[key] = mode;
  if (mode && mode !== 'chat' && !window.isTablessHostSurface(agent)) {
    appUiState.workspaceSurfaceModePreferences[key] = mode;
  }
  setCurrentWorkspaceTab(mode);
  // 数据加载挂导航事件而非渲染（渲染规范 §1）：单元模式切换后，对当前
  // 模式下可见的自刷新面板发起后台重取（面板缓存先显 SWR，取回自行 repaint）。
  if (mode && mode !== 'chat') {
    refreshVisibleWorkspacePanelData(agent);
  }
}

/** 自刷新面板分发表：block.type → 后台重取入口。
 *  插件块的刷新器由插件在 loadPlugin 时经 ClawHost 注册；宿主基础块的
 *  自刷新入口在此登记。 */
export function refreshVisibleWorkspacePanelData(agent = window.getCurrentAgentRecord()) {
  const ui = window.getCurrentUnitUi(agent);
  const blocks = Array.isArray(ui?.home?.blocks) ? ui.home.blocks : [];
  for (const block of blocks) {
    if (!shouldRenderBlock(block)) continue;
    window.ClawHost.blocks.refresh(block?.type);
  }
}

export function getPassiveWorkspaceSurfaceMode(agent = window.getCurrentAgentRecord()) {
  const ui = window.getCurrentUnitUi(agent);
  const tabs = getUnitTabs(agent);
  const nonChatTabs = tabs.filter((tab) => tab.id !== 'chat');
  if (ui?.entry && ui.entry !== 'chat' && nonChatTabs.some((tab) => tab.id === ui.entry)) {
    return ui.entry;
  }
  return nonChatTabs[0]?.id || 'home';
}

export function getDefaultUnitMode(agent = window.getCurrentAgentRecord()) {
  const ui = window.getCurrentUnitUi(agent);
  if (!ui) return 'chat';
  if (window.isTablessHostSurface(agent)) {
    if (readOnlyMode || currentRuntimeAgentId) {
      return 'chat';
    }
    return getPassiveWorkspaceSurfaceMode(agent);
  }
  const canEnterChat = canEnterWorkspaceChat(agent);
  const tabs = getUnitTabs(agent);
  const fallbackTab = tabs[0]?.id || 'home';
  const preferred = getPreferredUnitMode(agent);
  if (preferred) {
    if (preferred === 'chat') {
      if (canEnterChat) {
        return 'chat';
      }
      return fallbackTab === 'chat' && !canEnterChat ? 'home' : fallbackTab;
    }
    if (tabs.some((tab) => tab.id === preferred)) {
      return preferred;
    }
  }
  if (currentMessages.length > 0 && ui.entry !== 'home' && canEnterChat) {
    return 'chat';
  }
  if (ui.entry === 'chat' && canEnterChat) {
    return 'chat';
  }
  if (tabs.some((tab) => tab.id === ui.entry)) {
    return ui.entry;
  }
  return fallbackTab;
}

export function ensureUnitMode(agent = window.getCurrentAgentRecord()) {
  const ui = window.getCurrentUnitUi(agent);
  if (!ui) {
    setCurrentWorkspaceTab(null);
    return null;
  }

  if (window.isTablessHostSurface(agent)) {
    setCurrentWorkspaceTab((readOnlyMode || currentRuntimeAgentId || window.hasPendingSessionNavigation(agent))
      ? 'chat'
      : getPassiveWorkspaceSurfaceMode(agent));
    return currentWorkspaceTab;
  }

  if (!currentWorkspaceTab) {
    setCurrentWorkspaceTab(getDefaultUnitMode(agent));
  }

  if (currentWorkspaceTab === 'chat' && !canEnterWorkspaceChat(agent)) {
    setCurrentWorkspaceTab(getPassiveWorkspaceSurfaceMode(agent));
  }

  return currentWorkspaceTab;
}

export function getUnitTabs(agent = window.getCurrentAgentRecord()) {
  const ui = window.getCurrentUnitUi(agent);
  const tabs = Array.isArray(ui?.tabs) ? ui.tabs : [];
  return tabs
    .map((tab) => typeof tab === 'string' ? { id: tab, label: tab } : tab)
    .filter((tab) => tab && tab.id);
}

function getUnitTabLabel(tab) {
  if (tab?.id === 'home') return window.localizeWorkspaceValue(tab?.label, t('workspace_tab_welcome'));
  if (tab?.id === 'chat') return window.localizeWorkspaceValue(tab?.label, t('workspace_tab_chat'));
  return window.localizeWorkspaceValue(tab?.label, String(tab?.id || ''));
}

function getWorkspaceSurfaceScrollKey(agent = window.getCurrentAgentRecord(), mode = currentWorkspaceTab) {
  const key = getUnitPreferenceKey(agent);
  if (!key) return '';
  const safeMode = mode || getPassiveWorkspaceSurfaceMode(agent) || 'home';
  const workspaceState = getAgentWorkspaceState(agent);
  const forms = typeof getWorkspaceFormDraft === 'function'
    ? getWorkspaceFormDraft(agent)
    : (workspaceState?.forms || {});
  const startupForm = forms?.['startup-form'] || workspaceState?.forms?.['startup-form'] || {};
  const assemblyForm = forms?.['assembly-form'] || workspaceState?.forms?.['assembly-form'] || {};
  const scopeParts = [
    workspaceState?.openDirectory,
    startupForm.openDirectory,
    startupForm.open_directory,
    startupForm.target_dir,
    startupForm.feature_name,
    startupForm.agent_name,
    assemblyForm.editing_config_id,
    assemblyForm.assembly_name,
    assemblyForm.env_dir,
  ].map((value) => String(value || '').trim()).filter(Boolean);
  const scope = scopeParts.join('|').replace(/\\/g, '/').toLowerCase();
  // 二级页（主题详情）与首页是两个滚动面，滚动位置各记各的：进出二级页时首页的
  // 滚动位置不被覆盖——二级页撑满内容区、外层不滚，记进去的只会是 0。
  return [key, safeMode, scope].join('|') + (isPhTopicDetailOpenFor(agent) ? '|topic-detail' : '');
}

export function saveCurrentWorkspaceSurfaceScroll() {
  const agent = window.getCurrentAgentRecord();
  if (!agent || !shouldRenderWorkspaceSurface(agent)) return;
  if (!domRefs.container || !domRefs.container.querySelector('.workspace-surface')) return;
  const key = getWorkspaceSurfaceScrollKey(agent);
  if (!key) return;
  appUiState.workspaceSurfaceScrollCache.set(key, domRefs.container.scrollTop || 0);
  setLastRenderedWorkspaceScrollKey(key);
}

domRefs.container.addEventListener('scroll', () => {
  if (workspaceSurfaceScrollSaveRaf || !shouldRenderWorkspaceSurface()
    || !domRefs.container.querySelector('.workspace-surface')) return;
  setWorkspaceSurfaceScrollSaveRaf(requestAnimationFrame(() => {
    setWorkspaceSurfaceScrollSaveRaf(0);
    saveCurrentWorkspaceSurfaceScroll();
  }));
}, { passive: true });

/**
 * Merge two workspace_sessions objects at the property level, ensuring
 * contextLength / compressRatio are always preserved from whichever source
 * has a valid value. Without this, `||` can pick the runtime child's light
 * snapshot (which lacks contextLength) over the host's rich data, causing
 * the context bar to flash defaults on every loadAgents cycle.
 */
function _mergeWorkspaceSessions(primary, fallback) {
  if (!primary) return fallback || null;
  if (!fallback) return primary;
  let cl = Number.isFinite(primary.contextLength) && primary.contextLength > 0
    ? primary.contextLength
    : (Number.isFinite(fallback.contextLength) && fallback.contextLength > 0 ? fallback.contextLength : null);
  let cr = Number.isFinite(primary.compressRatio) && primary.compressRatio > 0
    ? primary.compressRatio
    : (Number.isFinite(fallback.compressRatio) && fallback.compressRatio > 0 ? fallback.compressRatio : null);
  return {
    ...fallback,
    ...primary,
    // Ensure model info survives even when the primary source lacks it
    ...(cl != null ? { contextLength: cl } : {}),
    ...(cr != null ? { compressRatio: cr } : {}),
  };
}

export function getRuntimeAwareAgentRecord() {
  let hostRecord = typeof window.getCurrentAgentRecord === 'function' ? window.getCurrentAgentRecord() : null;
  if (typeof window.getCurrentRuntimeRecord === 'function') {
    const runtimeRecord = window.getCurrentRuntimeRecord();
    if (runtimeRecord) {
      const runtimeHasWorkspaceState = !!(
        runtimeRecord.workspace_sessions
        || runtimeRecord.active_workspace_session_id
        || runtimeRecord.active_workspace_session_title
        || runtimeRecord.active_workspace_display_name
      );
      if (runtimeHasWorkspaceState || !hostRecord) {
        // Runtime child records have active_workspace_session_id etc. but never
        // workspace_sessions.sessions (that only comes from the host record via
        // GET /protoclaw/prebuilt_sessions). Always merge in host's sessions so
        // context bar can find activeSession and read correct contextLength.
        //
        // Also carry modelPresets from host — runtime child records don't have
        // it, but getConnectedAgents populates it on the prebuilt host record
        // via resolveAgentModelPresets() on every refresh.
        const hostExtras = {
          ...(!runtimeRecord.modelPresets && hostRecord?.modelPresets
            ? { modelPresets: hostRecord.modelPresets }
            : {}),
        };
        if (hostRecord && hostRecord.workspace_sessions) {
          const mergedWorkspaceSessions = _mergeWorkspaceSessions(runtimeRecord.workspace_sessions, hostRecord.workspace_sessions);
          const runtimeSessionId = runtimeRecord.active_workspace_session_id || null;
          return {
            ...runtimeRecord,
            ...hostExtras,
            // The session list belongs to the host, but the selected chat view
            // belongs to the concrete runtime. A host snapshot may still point
            // at another concurrently running session, so never let its
            // activeSessionId override the runtime identity.
            workspace_sessions: runtimeSessionId
              ? { ...mergedWorkspaceSessions, activeSessionId: runtimeSessionId }
              : mergedWorkspaceSessions,
          };
        }
        return { ...runtimeRecord, ...hostExtras };
      }
      return {
        ...runtimeRecord,
        ...(!runtimeRecord.modelPresets && hostRecord?.modelPresets
          ? { modelPresets: hostRecord.modelPresets }
          : {}),
        workspace_sessions: _mergeWorkspaceSessions(hostRecord.workspace_sessions, runtimeRecord.workspace_sessions),
        active_workspace_session_id: hostRecord.active_workspace_session_id || runtimeRecord.active_workspace_session_id,
        active_workspace_session_title: hostRecord.active_workspace_session_title || runtimeRecord.active_workspace_session_title,
        active_workspace_display_name: hostRecord.active_workspace_display_name || runtimeRecord.active_workspace_display_name,
      };
    }
  }
  return hostRecord;
}

export function getRuntimeAwareAgentName() {
  const agent = getRuntimeAwareAgentRecord();
  if (!agent) return t('active_none');
  return agent.active_workspace_display_name
    || agent.active_workspace_agent_name
    || agent.active_workspace_session_title
    || agent.name
    || t('active_none');
}

// 域 C (updateChatContextBar + CCB popup + Title popup) -> modules/chat-context-bar.js

// 域 D (ensurePhSettingsHost, renderPhSettingsOverlay) -> modules/ph-settings.js

// 域 E 纯函数 (isAssemblySession ~ buildAutoSavedAssemblyConfigs) -> modules/assembly-data.js
// 域 E 状态管理 (getWorkspaceFormDraft ~ resetWorkspaceFormDraft) -> modules/assembly-data.js
// 域 E 异步操作 (persistWorkspaceState) -> modules/assembly-data.js

// ── QQBot Config Data -> modules/im-ui.js ──

// ── IM Workspace Data -> modules/im-ui.js ──

export function shouldRenderWorkspaceSurface(agent = window.getCurrentAgentRecord()) {
  const ui = window.getCurrentUnitUi(agent);
  if (!ui) {
    return false;
  }

  if (window.isTablessHostSurface(agent)) {
    return !(readOnlyMode || currentRuntimeAgentId || window.hasPendingSessionNavigation(agent));
  }

  const mode = ensureUnitMode(agent);
  return mode && mode !== 'chat';
}

export function isChatSurfaceActive(agent = window.getCurrentAgentRecord()) {
  const ui = window.getCurrentUnitUi(agent);
  if (!ui) return true;
  if (window.isTablessHostSurface(agent)) {
    return !!(readOnlyMode || currentRuntimeAgentId || window.hasPendingSessionNavigation(agent));
  }
  return ensureUnitMode(agent) === 'chat';
}

// ── Workspace Block Rendering → modules/workspace-blocks.js ──

// ── IM Rendering Helpers -> modules/im-ui.js ──

// ── IM Main Rendering -> modules/im-ui.js ──

// ── Schedule Console -> modules/dispatch-ui.js ──────────────────────
// isDispatchConfigEditor, DISPATCH_WORKSPACE_IDS, renderDispatchConfigEditor,
// renderDispatchDetailModal, renderDispatchModal -> modules/dispatch-ui.js

// --- FW Config Panel functions extracted to modules/fw-config-panel.js ---
//     window.ClawFW, drift dialog, renderProjectListBlock, fwRerender,
//     slash picker, feature import, project/create/confirm/prompt dialogs


function groupAssemblyRunsByProject(agent, configs, runs) {
  const groups = new Map();
  configs.forEach(config => {
    groups.set(config.id, {
      id: config.id,
      name: config.name || config.id,
      goal: config.goal || getAssemblyPresetLabel(config.preset) || '',
      features: config.features || [],
      runs: [],
      updatedAt: config.updatedAt || '',
    });
  });
  runs.forEach(run => {
    const key = String(run.agentName || run.assemblyName || run.title || 'unknown').trim() || 'unknown';
    if (!groups.has(key)) {
      groups.set(key, {
        id: key,
        name: key === 'unknown' ? (getCurrentLanguage() === 'zh' ? '未归档运行' : 'Unsorted Runs') : key,
        goal: '',
        features: [],
        runs: [],
        updatedAt: run.updatedAt || run.createdAt || '',
      });
    }
    groups.get(key).runs.push(run);
  });
  return [...groups.values()]
    .filter(group => group.runs.length > 0)
    .sort((left, right) => String(right.runs[0]?.updatedAt || right.updatedAt || '').localeCompare(String(left.runs[0]?.updatedAt || left.updatedAt || '')));
}

export function renderFWList(agent, block, formId) {
  const configs = getSavedAssemblyConfigs(agent).slice(0, 20);
  const runs = getWorkspaceSessions(agent)
    .filter(s => String(s?.formId || '') === 'assembly-form');

  let html = '<div class="fw">';
  html += '<div class="fw-banner"><div>';
  html += '<div class="fw-banner-title">' + escapeHtml(getCurrentLanguage() === 'zh' ? 'Agent 工作空间' : 'Agent Workspace') + '</div>';
  html += '<div class="fw-banner-desc">' + escapeHtml(getCurrentLanguage() === 'zh' ? '创建 Agent 项目、配置能力、编排工作流、启动测试。' : 'Create Agent projects, configure capabilities, orchestrate workflows, and launch tests.') + '</div>';
  html += '</div>';
  html += '<button class="fw-btn" data-action="fw.createNewAgent">' + escapeHtml(getCurrentLanguage() === 'zh' ? '新建 Agent' : 'New Agent') + '</button>';
  html += '</div>';

  if (configs.length) {
    html += '<div class="fw-section"><h3>' + escapeHtml(getCurrentLanguage() === 'zh' ? '项目' : 'Projects') + '</h3>';
    html += '<div class="fw-grid">';
    configs.forEach(item => {
      const summary = getAssemblySavedConfigSummary(agent, item);
      const running = summary.runningCount > 0;
      html += '<div class="fw-card' + (running ? ' fw-live' : '') + '" data-prebuilt-project-agent-id="' + escapeHtml(agent.id) + '" data-prebuilt-project-id="' + escapeHtml(item.id) + '" data-action="fw.openProjectDetail" data-agent-id="' + escapeHtml(item.id) + '">';
      html += '<div class="fw-card-name">' + escapeHtml(item.name) + '</div>';
      html += '<div class="fw-card-desc">' + escapeHtml(item.goal || getAssemblyPresetLabel(item.preset) || '-') + '</div>';
      html += '<div class="fw-card-meta"><span>' + item.features.length + (getCurrentLanguage() === 'zh' ? ' Feature' : ' Features') + '</span>';
      if (running) html += '<span class="fw-green">' + escapeHtml(getCurrentLanguage() === 'zh' ? '运行中' : 'Running') + '</span>';
      html += '</div>';
      html += '<div class="fw-card-act">';
      html += '<button class="fw-btn fw-btn-primary" data-action="fw.launchConfig" data-agent-id="' + escapeHtml(item.id) + '">' + escapeHtml(getCurrentLanguage() === 'zh' ? '启动' : 'Launch') + '</button>';
      html += '<button class="fw-btn" data-action="fw.openProjectDetail" data-agent-id="' + escapeHtml(item.id) + '">' + escapeHtml(getCurrentLanguage() === 'zh' ? '编辑' : 'Edit') + '</button>';
      html += '</div></div>';
    });
    html += '</div></div>';
  } else {
    html += '<div class="fw-section"><h3>' + escapeHtml(getCurrentLanguage() === 'zh' ? '项目' : 'Projects') + '</h3><div class="fw-empty"><div>' + escapeHtml(getCurrentLanguage() === 'zh' ? '还没有项目' : 'No projects yet') + '</div>';
    html += '<button class="fw-btn" data-action="fw.createNewAgent">' + escapeHtml(getCurrentLanguage() === 'zh' ? '创建第一个' : 'Create first') + '</button></div></div>';
  }

  if (runs.length) {
    const runGroups = groupAssemblyRunsByProject(agent, configs, runs);
    html += '<div class="fw-section"><h3>' + escapeHtml(getCurrentLanguage() === 'zh' ? '对话记录' : 'Conversations') + '</h3><div class="fw-run-list">';
    runGroups.forEach((group, gi) => {
      const runningCount = group.runs.filter(item => isAssemblySessionRunning(agent, item)).length;
      html += '<details class="fw-run-project' + (gi % 2 === 1 ? ' fw-run-alt' : '') + '" open>';
      html += '<summary><div class="fw-run-head"><div><div class="fw-run-title">' + escapeHtml(group.name) + '</div>';
      html += '<div class="fw-run-meta">' + escapeHtml([runningCount ? (getCurrentLanguage() === 'zh' ? runningCount + ' 个运行中' : runningCount + ' running') : '', group.goal, group.features.length ? group.features.length + ' Feature' : ''].filter(Boolean).join(' · ')) + '</div></div>';
      html += '<span class="fw-run-count">' + escapeHtml(String(group.runs.length)) + '</span></div></summary>';
      html += '<div class="fw-run-body">';
      group.runs.forEach(item => {
        const running = isAssemblySessionRunning(agent, item);
        html += '<div class="fw-run-item" data-prebuilt-session-agent-id="' + escapeHtml(agent.id) + '" data-prebuilt-session-id="' + escapeHtml(item.id) + '" data-ctx-role="session" data-ctx-ns="' + escapeHtml(agent.id) + '" data-ctx-id="' + escapeHtml(item.id) + '" data-ctx-variant="' + escapeHtml(isAssemblySession(item) ? 'assembly' : 'default') + '">';
        html += '<div><div class="fw-run-item-title">' + escapeHtml(item.title || item.agentName || item.id) + '</div>';
        html += '<div class="fw-run-item-meta">' + escapeHtml([running ? (getCurrentLanguage() === 'zh' ? '运行中' : 'Running') : (getCurrentLanguage() === 'zh' ? '已停止' : 'Stopped'), formatWorkspaceDate(item.updatedAt || item.createdAt), item.openDirectory || ''].filter(Boolean).join(' · ')) + '</div></div>';
        html += '<div class="fw-card-act">';
        html += '<button class="fw-btn fw-btn-primary" data-action="fw.resumeRun" data-agent-id="' + escapeHtml(item.id) + '">' + escapeHtml(getCurrentLanguage() === 'zh' ? '继续' : 'Continue') + '</button>';
        if (running) html += '<button class="fw-btn" data-action="assembly.stopRuntime" data-agent-id="' + escapeHtml(item.id) + '">' + escapeHtml(getCurrentLanguage() === 'zh' ? '停止' : 'Stop') + '</button>';
        html += '</div></div>';
      });
      html += '</div></details>';
    });
    html += '</div></div>';
  }

  html += '</div>';
  html += renderFWCreateDialog();
  html += renderFWConfirmDialog();
  return html;
}

export function renderFWDetail(agent, block, formId, st) {
  // 模型预置懒加载统一走 owner 模块（model-preset-cache.js）
  ensureClawModelPresets().then(function() { fwRerender(); });
  const draft = normalizeAssemblyDraft(getWorkspaceFormDraft(agent)?.[formId] || {});
  const name = String(draft.assembly_name || '').trim();
  const section = st.section || 'features';
  const isOrchestrate = section === 'orchestrate';
  const isConfig = section === 'config';

  let html = '<div class="fw' + (isOrchestrate ? ' fw-detail-orchestrate' : ' fw-detail') + '">';

  html += '<div class="fw-detail-head">';
  html += '<div class="fw-detail-nav">';
  html += '<button class="fw-btn fw-btn-ghost fw-back-btn" title="' + escapeHtml(getCurrentLanguage() === 'zh' ? '返回项目列表' : 'Back to projects') + '" data-action="fw.backToList">&lt;</button>';
  html += '<button class="fw-btn fw-project-switch" type="button" data-action="fw.openProjectPicker">' + escapeHtml(getCurrentLanguage() === 'zh' ? '切换项目' : 'Switch Project') + '</button>';
  html += '</div>';
  html += '<div class="fw-detail-toggle">';
  html += '<button class="fw-toggle' + (section === 'features' ? ' active' : '') + '" data-action="fw.switchSection" data-section="features">' + escapeHtml(getCurrentLanguage() === 'zh' ? '通用设置' : 'General') + '</button>';
  html += '<button class="fw-toggle' + (isConfig ? ' active' : '') + '" data-action="fw.switchSection" data-section="config">' + escapeHtml(getCurrentLanguage() === 'zh' ? '能力配置' : 'Features') + '</button>';
  html += '<button class="fw-toggle' + (isOrchestrate ? ' active' : '') + '" data-action="fw.switchSection" data-section="orchestrate">' + escapeHtml(getCurrentLanguage() === 'zh' ? '协作蓝图' : 'Blueprint') + '</button>';
  html += '</div>';
  html += '<div class="fw-detail-actions">';
  const _launchBusy = ['creating', 'installing', 'starting'].includes(String(draft.env_status || ''));
  const _launchLabel = _launchBusy
    ? (getCurrentLanguage() === 'zh' ? '启动中...' : 'Launching...')
    : (getCurrentLanguage() === 'zh' ? '启动' : 'Launch');
  html += '<button class="fw-btn fw-btn-primary' + (_launchBusy ? ' fw-btn-busy' : '') + '"' + (_launchBusy ? ' disabled' : '') + ' data-action="assembly.launch">' + escapeHtml(_launchLabel) + '</button>';
  html += '</div>';
  html += '</div>';

  html += '<div class="fw-detail-body">';
  html += '<div class="fw-detail-pane fw-pane-features"' + (section !== 'features' ? ' hidden' : '') + '>';
  html += renderFWFeatures(agent, block, formId, draft);
  html += '</div>';
  html += '<div class="fw-detail-pane fw-pane-config"' + (!isConfig ? ' hidden' : '') + '>';
  html += renderFWConfigPane(agent, block, formId, draft);
  html += '</div>';
  html += '<div class="fw-detail-pane fw-pane-orchestrate"' + (!isOrchestrate ? ' hidden' : '') + '>';
  html += renderFWOrchestrate(agent, block);
  html += '</div>';
  html += '</div>';

  html += '</div>';
  html += renderFWSwitchProjectDialog(agent, name);
  html += renderFWCreateDialog();
  html += renderFWPromptDialog(agent, formId, draft);
  html += renderFWFeatureImportDialog();
  return html;
}

export function renderFWFeatures(agent, block, formId, draft) {
  const repository = getFeatureRepositoryData(agent, block);
  const packages = Array.isArray(repository?.packages) ? repository.packages : [];
  const selected = parseWorkspaceListField(draft.selected_features);
  const selectedSet = new Set(selected);
  const sourceFilter = String(draft.feature_source_filter || 'all');
  const searchValue = window.fwGetFeatureQuery() == null ? String(draft.feature_query || '') : String(window.fwGetFeatureQuery() || '');
  const searchQuery = searchValue.trim().toLowerCase();
  const env = getAssemblyEnvironmentState(draft);
  const sourcePackages = packages
    .filter((pkg) => {
      const token = pkg.packageName || pkg.name || pkg.id || '';
      const shortName = (pkg.name || token).replace(/^@agentdevjs\//, '');
      const enabled = selectedSet.has(token) || selectedSet.has(shortName) || selectedSet.has(pkg.id || '');
      if (sourceFilter === 'mounted') return enabled;
      if (sourceFilter === 'official') return pkg.source === 'official';
      if (sourceFilter === 'custom') return pkg.source === 'custom';
      return true;
    });
  const getFeatureSearchText = (pkg) => [
    pkg?.name,
    pkg?.id,
    pkg?.packageName,
    pkg?.description,
    ...(Array.isArray(pkg?.featureTypes) ? pkg.featureTypes : []),
    ...(Array.isArray(pkg?.tags) ? pkg.tags : []),
  ].join(' ');
  const visiblePackages = sourcePackages.filter((pkg) => !searchQuery || getFeatureSearchText(pkg).toLowerCase().includes(searchQuery));
  const officialCount = packages.filter(pkg => pkg.source === 'official').length;
  const customCount = packages.filter(pkg => pkg.source === 'custom').length;

  let html = '<div class="fw-cols">';
  html += '<div class="fw-left">';
  html += '<div class="fw-group-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '基本信息' : 'General') + '</div>';
  html += '<div class="fw-field"><label>' + escapeHtml(getCurrentLanguage() === 'zh' ? '标识' : 'ID') + '</label>';
  if (draft.env_created === '1') {
    html += '<input class="fw-input" value="' + escapeHtml(draft.assembly_name || '') + '" readonly>';
  } else {
    html += '<input class="fw-input" value="' + escapeHtml(draft.assembly_name || '') + '" placeholder="my-agent" data-action="assembly.draftField" data-event="input focusout" data-form-id="' + escapeHtml(formId) + '" data-field="assembly_name">';
  }
  html += '</div>';
  html += '<div class="fw-field"><label>' + escapeHtml(getCurrentLanguage() === 'zh' ? '名称' : 'Name') + '</label>';
  html += '<input class="fw-input" value="' + escapeHtml(draft.display_name || '') + '" placeholder="' + escapeHtml(draft.assembly_name || 'My Agent') + '" data-action="assembly.draftField" data-event="input focusout" data-form-id="' + escapeHtml(formId) + '" data-field="display_name">';
  html += '</div>';
  html += '<div class="fw-field"><label>' + escapeHtml(getCurrentLanguage() === 'zh' ? '目标' : 'Goal') + '</label>';
  html += '<textarea class="fw-textarea" placeholder="' + escapeHtml(getCurrentLanguage() === 'zh' ? '这个 Agent 帮用户做什么？' : 'What does this Agent do?') + '" data-action="assembly.draftField" data-event="input focusout" data-form-id="' + escapeHtml(formId) + '" data-field="goal">' + escapeHtml(draft.goal || '') + '</textarea></div>';
  html += '<div class="fw-field"><label>' + escapeHtml(getCurrentLanguage() === 'zh' ? 'LLM 预设' : 'LLM Preset') + '</label>';
  const _modelPresets = getClawModelPresets();
  html += '<select class="flow-editor-select" data-action="assembly.draftField" data-event="change focusout" data-form-id="' + escapeHtml(formId) + '" data-field="model_preset">';
  html += '<option value="">' + escapeHtml(getCurrentLanguage() === 'zh' ? '使用全局默认模型' : 'Use global default model') + '</option>';
  _modelPresets.forEach(function(p) {
    html += '<option value="' + escapeHtml(p.name || '') + '"' + (draft.model_preset === p.name ? ' selected' : '') + '>' + escapeHtml(p.name + ' (' + (p.model || '—') + ')') + '</option>';
  });
  html += '</select></div>';
  html += '<div class="fw-field"><label>' + escapeHtml(getCurrentLanguage() === 'zh' ? '工作目录' : 'Workdir') + '</label>';
  html += '<div style="display:flex;gap:8px;align-items:center;">';
  html += '<input class="fw-input" style="flex:1;" value="' + escapeHtml(draft.workdir || '') + '" placeholder="' + escapeHtml(getCurrentLanguage() === 'zh' ? '留空沿用运行环境目录' : 'Use environment directory by default') + '" data-action="assembly.draftField" data-event="input focusout" data-form-id="' + escapeHtml(formId) + '" data-field="workdir">';
  html += '<button class="fw-btn fw-btn-subtle" type="button" data-action="assembly.chooseDirectory" data-form-id="' + escapeHtml(formId) + '" data-field="workdir">' + escapeHtml(getCurrentLanguage() === 'zh' ? '选择' : 'Browse') + '</button>';
  html += '</div></div>';
  html += '<button class="fw-prompt-card" type="button" data-action="fw.openPromptEditor">';
  html += '<span class="fw-prompt-title">' + escapeHtml(getCurrentLanguage() === 'zh' ? '系统提示词' : 'System Prompt') + '</span>';
  html += '<span class="fw-prompt-preview">' + escapeHtml(draft.custom_system_prompt || (getCurrentLanguage() === 'zh' ? '使用自动生成的系统提示词。点击打开大编辑器。' : 'Use the generated system prompt. Click to open the large editor.')) + '</span>';
  html += '</button>';
  html += '<div class="fw-group-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '运行环境' : 'Environment') + '</div>';
  html += '<div class="fw-env">';
  html += '<div class="fw-env-head"><span class="fw-dot" style="background:' + escapeHtml(getAssemblyEnvironmentStatusTone(env.status)) + '"></span><span class="fw-env-status">' + escapeHtml(getAssemblyEnvironmentStatusLabel(env.status)) + '</span></div>';
  if (env.status === 'ready') {
    if (env.directory) html += '<div class="fw-env-dir"><code>' + escapeHtml(env.directory) + '</code></div>';
    html += '<div class="fw-env-note">' + escapeHtml(getCurrentLanguage() === 'zh' ? '环境已就绪，可直接启动。' : 'Environment ready. You can launch directly.') + '</div>';
    html += '<div class="fw-env-actions"><button class="fw-btn fw-btn-subtle" data-action="assembly.ensureEnv" data-rerender="300">' + escapeHtml(getCurrentLanguage() === 'zh' ? '重建环境' : 'Rebuild') + '</button></div>';
  } else if (env.status === 'missing' || env.status === 'missing-name') {
    html += '<div class="fw-env-note">' + escapeHtml(env.status === 'missing-name'
      ? (getCurrentLanguage() === 'zh' ? '填写标识后创建运行环境。' : 'Set an ID first, then create the environment.')
      : (getCurrentLanguage() === 'zh' ? '尚未创建运行环境，首次启动前需要准备。' : 'No runtime environment yet. Create one before launch.')) + '</div>';
    html += '<div class="fw-env-actions"><button class="fw-btn fw-btn-primary" data-action="assembly.ensureEnv" data-rerender="300"' + (env.status === 'missing-name' ? ' disabled' : '') + '>' + escapeHtml(getCurrentLanguage() === 'zh' ? '创建环境' : 'Create') + '</button></div>';
  } else if (env.status === 'stale') {
    if (env.directory) html += '<div class="fw-env-dir"><code>' + escapeHtml(env.directory) + '</code></div>';
    html += '<div class="fw-env-note">' + escapeHtml(env.message || (getCurrentLanguage() === 'zh' ? '能力配置已变更，需要更新环境。' : 'Capabilities changed. Update the environment to match.')) + '</div>';
    html += '<div class="fw-env-actions"><button class="fw-btn fw-btn-accent" data-action="assembly.ensureEnv" data-rerender="300">' + escapeHtml(getCurrentLanguage() === 'zh' ? '更新环境' : 'Update') + '</button></div>';
  } else {
    if (env.directory) html += '<div class="fw-env-dir"><code>' + escapeHtml(env.directory) + '</code></div>';
    if (env.message) html += '<div class="fw-env-note">' + escapeHtml(env.message) + '</div>';
  }
  html += '</div>';
  html += '</div>';

  html += '<div class="fw-right">';
  html += '<div class="fw-feat-toolbar">';
  html += '<div class="fw-feat-tabs">';
  [
    ['all', getCurrentLanguage() === 'zh' ? '全部' : 'All', packages.length],
    ['mounted', getCurrentLanguage() === 'zh' ? '已挂载' : 'Mounted', selected.length],
    ['official', getCurrentLanguage() === 'zh' ? '官方' : 'Official', officialCount],
    ['custom', getCurrentLanguage() === 'zh' ? '自定义' : 'Custom', customCount],
  ].forEach(tab => {
    html += '<button class="fw-feat-tab' + (sourceFilter === tab[0] ? ' active' : '') + '" type="button" data-action="fw.setFeatureFilter" data-form-id="' + escapeHtml(formId) + '" data-filter="' + escapeHtml(tab[0]) + '">' + escapeHtml(tab[1] + ' ' + tab[2]) + '</button>';
  });
  html += '</div>';
  html += '<input class="fw-feat-search" value="' + escapeHtml(searchValue) + '" placeholder="' + escapeHtml(getCurrentLanguage() === 'zh' ? '搜索 Feature' : 'Search Features') + '" data-action="fw.featureSearch" data-event="input focusout" data-form-id="' + escapeHtml(formId) + '">';
  html += '<button class="fw-btn" type="button" data-action="fw.openFeatureImport" data-form-id="' + escapeHtml(formId) + '">' + escapeHtml(getCurrentLanguage() === 'zh' ? '上传 tgz' : 'Upload tgz') + '</button>';
  html += '</div>';
  html += '<div class="fw-feat-head" data-fw-feature-count data-total="' + escapeHtml(String(sourcePackages.length)) + '" data-mounted="' + escapeHtml(String(selected.length)) + '">' + escapeHtml((getCurrentLanguage() === 'zh' ? '当前显示 ' : 'Showing ') + visiblePackages.length + ' / ' + sourcePackages.length + (getCurrentLanguage() === 'zh' ? `，已挂载 ${selected.length}` : `, mounted ${selected.length}`)) + '</div>';
  html += '<div class="fw-feat-list">';
  if (!packages.length) {
    html += '<div style="padding:20px;color:var(--text-secondary);font-size:13px;">' + escapeHtml(getCurrentLanguage() === 'zh' ? '插件仓库加载中...' : 'Loading plugins...') + '</div>';
  } else if (!sourcePackages.length) {
    html += '<div style="padding:20px;color:var(--text-secondary);font-size:13px;">' + escapeHtml(getCurrentLanguage() === 'zh' ? '没有匹配的 Feature。' : 'No matching Features.') + '</div>';
  } else {
    sourcePackages.forEach(pkg => {
      const token = pkg.packageName || pkg.name || pkg.id || '';
      const shortName = (pkg.name || token).replace(/^@agentdevjs\//, '');
      const enabled = selectedSet.has(token) || selectedSet.has(shortName) || selectedSet.has(pkg.id || '');
      const featureTypes = Array.isArray(pkg.featureTypes) ? pkg.featureTypes : [];
      const searchText = getFeatureSearchText(pkg);
      const matched = !searchQuery || searchText.toLowerCase().includes(searchQuery);
      html += '<div class="fw-feat' + (enabled ? ' on' : '') + '" data-fw-feature-search="' + escapeHtml(searchText) + '" data-action="fw.toggleFeature" data-form-id="' + escapeHtml(formId) + '" data-token="' + escapeHtml(token) + '"' + (matched ? '' : ' hidden') + '>';
      html += '<div class="fw-feat-top"><div class="fw-feat-name">' + escapeHtml(shortName) + '</div>';
      html += '<span class="fw-feat-badge mount">' + escapeHtml(enabled ? (getCurrentLanguage() === 'zh' ? '已挂载' : 'Mounted') : (getCurrentLanguage() === 'zh' ? '未挂载' : 'Off')) + '</span></div>';
      html += '<div class="fw-feat-desc">' + escapeHtml(pkg.description || (getCurrentLanguage() === 'zh' ? '暂无说明。' : 'No description.')) + '</div>';
      html += '<div class="fw-feat-meta">';
      html += '<span class="fw-feat-badge">' + escapeHtml(pkg.source === 'official' ? (getCurrentLanguage() === 'zh' ? '官方' : 'Official') : (getCurrentLanguage() === 'zh' ? '自定义' : 'Custom')) + '</span>';
      if (pkg.latestVersion || pkg.version) html += '<span class="fw-feat-badge">v' + escapeHtml(pkg.latestVersion || pkg.version) + '</span>';
      featureTypes.slice(0, 2).forEach(type => { html += '<span class="fw-feat-badge">' + escapeHtml(getFeatureTypeLabel(type)) + '</span>'; });
      html += '</div></div>';
    });
    html += '<div data-fw-feature-empty style="padding:20px;color:var(--text-secondary);font-size:13px;"' + (visiblePackages.length ? ' hidden' : '') + '>' + escapeHtml(getCurrentLanguage() === 'zh' ? '没有匹配的 Feature。' : 'No matching Features.') + '</div>';
  }
  html += '</div></div></div>';
  return html;
}

function renderFWConfigPane(agent, block, formId, draft) {
  const repository = getFeatureRepositoryData(agent, block);
  const packages = Array.isArray(repository?.packages) ? repository.packages : [];
  let html = '<div class="fw-config-pane">';
  html += '<div class="fw-config-hero">';
  html += '<span class="fw-config-hero-title">' + escapeHtml(getCurrentLanguage() === 'zh' ? 'Feature 配置' : 'Feature Config') + '</span>';
  html += '<span class="fw-config-hero-note">' + escapeHtml(getCurrentLanguage() === 'zh'
    ? '静态参数，流程节点中的 Mode 只负责切换运行时状态'
    : 'Static params. Flow modes only switch runtime state') + '</span>';
  html += '</div>';
  html += renderFWFeatureSettings(agent, draft, packages);
  html += '</div>';
  return html;
}

function renderFWOrchestrate(agent, block) {
  // 编排视图是 flow-editor.js（classic，按需装载）的唯一活跃消费面；未就绪先渲染
  // fallback 标题，装载落定后重渲染补上图形区。
  if (!isLazyDomainLoaded('flow')) {
    ensureLazyDomain('flow').then((ok) => {
      if (ok && window.getCurrentAgentRecord()?.id === agent?.id) renderCurrentMainView();
    });
  }
  const flowBlock = { id: 'flow-editor', type: 'flow-editor', title: { zh: '编排', en: 'Graph' } };
  return renderFlowEditorBlock(agent, flowBlock);
}

function renderFlowWorkspaceProjectHero(agent, options = {}) {
  const draft = normalizeAssemblyDraft(getWorkspaceFormDraft(agent)?.['assembly-form'] || {});
  const name = String(draft.assembly_name || '').trim();
  const projectName = getAssemblyDisplayName(draft) || (getCurrentLanguage() === 'zh' ? '未命名 Agent 项目' : 'Untitled Agent Project');
  const features = parseWorkspaceListField(draft.selected_features);
  const envState = getAssemblyEnvironmentState(draft);
  const sessions = getWorkspaceSessions(agent).filter((session) => String(session?.formId || '') === 'assembly-form');
  const runningCount = sessions.filter((session) => isAssemblySessionRunning(agent, session)).length;
  const graphBinding = name
    ? `${currentLanguage === 'zh' ? '编排图绑定' : 'Graph'}: ~/.agentdev/AgentDevClaw/flows/${name}/agent-flow-graph.json`
    : (getCurrentLanguage() === 'zh' ? '先命名 Agent 后，编排图会绑定到该项目。' : 'Name the Agent first; the graph will bind to that project.');
  const active = options.active || '';
  return [
    '<section class="flow-project-hero">',
    '<div class="flow-project-hero-main">',
    '<div class="assembly-workbench-kicker">' + escapeHtml(getCurrentLanguage() === 'zh' ? '当前 Agent 项目' : 'Current Agent Project') + '</div>',
    '<div class="flow-project-title">' + escapeHtml(projectName) + '</div>',
    '<div class="flow-project-subtitle">' + escapeHtml(graphBinding) + '</div>',
    '<div class="assembly-card-meta">',
    renderAssemblyStatusChip(name ? (getCurrentLanguage() === 'zh' ? '已绑定项目' : 'Project Bound') : (getCurrentLanguage() === 'zh' ? '待命名' : 'Needs Name'), name ? 'var(--success-color)' : 'var(--warning-color)'),
    renderAssemblyStatusChip(getCurrentLanguage() === 'zh' ? `${features.length} 个 Feature` : `${features.length} Features`, 'var(--text-secondary)'),
    renderAssemblyStatusChip(getAssemblyEnvironmentStatusLabel(envState.status), getAssemblyEnvironmentStatusTone(envState.status)),
    renderAssemblyStatusChip(getCurrentLanguage() === 'zh' ? `${runningCount} 个运行中` : `${runningCount} Running`, runningCount > 0 ? 'var(--success-color)' : 'var(--text-secondary)'),
    '</div>',
    '</div>',
    '<div class="flow-project-actions">',
    '<button class="workspace-action' + (active === 'projects' ? ' secondary' : '') + '" type="button" data-action="wsAction.showTab" data-tab="projects">' + escapeHtml(getCurrentLanguage() === 'zh' ? '项目总览' : 'Overview') + '</button>',
    '<button class="workspace-action' + (active === 'assemble' ? ' secondary' : '') + '" type="button" data-action="wsAction.showTab" data-tab="assemble">' + escapeHtml(getCurrentLanguage() === 'zh' ? '能力配置' : 'Features') + '</button>',
    '<button class="workspace-action' + (active === 'orchestrate' ? ' secondary' : '') + '" type="button" data-action="wsAction.showTab" data-tab="orchestrate">' + escapeHtml(getCurrentLanguage() === 'zh' ? '协作蓝图' : 'Blueprint') + '</button>',
    '<button class="workspace-action" type="button" data-action="assembly.launch">' + escapeHtml(getCurrentLanguage() === 'zh' ? '快速运行测试' : 'Quick Test Run') + '</button>',
    '</div>',
    '</section>',
  ].join('');
}

function renderAssemblyLibraryBlock(agent, block) {
  const title = window.localizeWorkspaceValue(block.title, getCurrentLanguage() === 'zh' ? 'Agent 项目' : 'Agent Projects');
  const desc = window.localizeWorkspaceValue(block.description, '');
  const savedConfigs = getSavedAssemblyConfigs(agent).slice(0, 12);
  const recentRuns = getWorkspaceSessions(agent)
    .filter((session) => String(session?.formId || '') === 'assembly-form')
    .slice(0, 12);
  const draft = normalizeAssemblyDraft(getWorkspaceFormDraft(agent)?.['assembly-form'] || {});
  const activeSessionId = agent?.active_workspace_session_id || agent?.workspace_sessions?.activeSessionId || null;
  const savedConfigHtml = savedConfigs.length > 0
    ? savedConfigs.map((item) => {
        const summary = getAssemblySavedConfigSummary(agent, item);
        return '<div class=”workspace-history-item”><div class=”workspace-history-main”><div class=”assembly-card-head”><div class=”assembly-card-copy”><div class=”workspace-history-title”>' + escapeHtml(item.name) + '</div><div class=”assembly-card-meta”>'
          + renderAssemblyStatusChip(getCurrentLanguage() === 'zh' ? `${item.features.length} 个 Feature` : `${item.features.length} Features`, 'var(--text-secondary)')
          + renderAssemblyStatusChip(summary.runningCount > 0
            ? (getCurrentLanguage() === 'zh' ? `${summary.runningCount} 个运行中实例` : `${summary.runningCount} Running`)
            : (getCurrentLanguage() === 'zh' ? '当前无运行实例' : 'No Running Instance'),
          summary.runningCount > 0 ? 'var(--success-color)' : 'var(--text-secondary)')
          + '</div></div></div><div class=”workspace-history-preview”>' + escapeHtml(item.goal || getAssemblyPresetLabel(item.preset)) + '</div><div class=”workspace-history-meta”>' + escapeHtml([
            item.updatedAt ? new Date(item.updatedAt).toLocaleString() : '',
            summary.sessionCount > 0
              ? (getCurrentLanguage() === 'zh' ? `共 ${summary.sessionCount} 次实例记录` : `${summary.sessionCount} instance record(s)`)
              : (getCurrentLanguage() === 'zh' ? '尚未启动过实例' : 'No instances launched yet'),
          ].filter(Boolean).join(' · ')) + '</div></div><div class=”workspace-actions stacked”><button class=”workspace-action” type=”button” onclick=”window.loadSavedAssemblyConfig(&quot;' + escapeHtml(item.id) + '&quot;)”>' + escapeHtml(getRepoLocaleText('编辑配置', 'Edit Setup')) + '</button><button class=”workspace-action secondary” type=”button” onclick=”window.launchAssemblyConfig(&quot;' + escapeHtml(item.id) + '&quot;)”>' + escapeHtml(getRepoLocaleText('启动实例', 'Launch Instance')) + '</button><button class=”workspace-action secondary” type=”button” onclick=”window.deleteSavedAssemblyConfig(&quot;' + escapeHtml(item.id) + '&quot;)”>' + escapeHtml(getRepoLocaleText('删除', 'Delete')) + '</button></div></div>';
      }).join('')
    : '<div class=”assembly-empty-note”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '还没有 Agent 项目。点击”新建 Agent 项目”，命名后就会绑定一张编排图。' : 'No Agent projects yet. Create one, name it, and a graph will bind to it.') + '</div>';
  const recentRunHtml = recentRuns.length > 0
    ? recentRuns.map((item) => {
        const status = getAssemblySessionStatus(agent, item);
        const running = isAssemblySessionRunning(agent, item);
        const isCurrent = activeSessionId && item.id === activeSessionId;
        return '<div class="workspace-history-item" data-prebuilt-session-agent-id="' + escapeHtml(agent.id) + '" data-prebuilt-session-id="' + escapeHtml(item.id) + '" data-ctx-role="session" data-ctx-ns="' + escapeHtml(agent.id) + '" data-ctx-id="' + escapeHtml(item.id) + '" data-ctx-variant="' + escapeHtml(isAssemblySession(item) ? 'assembly' : 'default') + '"><div class="workspace-history-main"><div class="assembly-card-head"><div class="assembly-card-copy"><div class="workspace-history-title">' + escapeHtml(item.agentName || item.title || item.id) + (isCurrent ? ' <span class="workspace-history-active">' + escapeHtml(getCurrentLanguage() === 'zh' ? '当前' : 'Current') + '</span>' : '') + '</div><div class="assembly-card-meta">'
          + renderAssemblyStatusChip(status.label, status.tone)
          + renderAssemblyStatusChip(getCurrentLanguage() === 'zh' ? '运行实例' : 'Runtime Instance', 'var(--text-secondary)')
          + '</div></div></div><div class=”workspace-history-preview”>' + escapeHtml(item.preview || item.goal || item.agentName || '') + '</div><div class=”workspace-history-meta”>' + escapeHtml([item.createdAt ? new Date(item.createdAt).toLocaleString() : '', item.openDirectory || ''].filter(Boolean).join(' · ')) + '</div></div><div class=”workspace-actions stacked”><button class=”workspace-action” type=”button” onclick=”window.launchSavedAssemblyRun(&quot;' + escapeHtml(item.id) + '&quot;)”>' + escapeHtml(getRepoLocaleText('继续聊天', 'Continue Chat')) + '</button><button class=”workspace-action secondary” type=”button” onclick=”window.loadAssemblySessionIntoDraft(&quot;' + escapeHtml(item.id) + '&quot;)”>' + escapeHtml(getRepoLocaleText('回到编辑', 'Back To Editor')) + '</button>' + (running ? '<button class=”workspace-action secondary” type=”button” onclick=”window.stopAssemblySessionRuntime(&quot;' + escapeHtml(item.id) + '&quot;)”>' + escapeHtml(getRepoLocaleText('关闭实例', 'Stop Instance')) + '</button>' : '') + '<button class=”workspace-action secondary” type=”button” onclick=”window.deleteAssemblySessionRecord(&quot;' + escapeHtml(item.id) + '&quot;)”>' + escapeHtml(getRepoLocaleText('删除记录', 'Delete Record')) + '</button></div></div>';
      }).join('')
    : '<div class=”assembly-empty-note”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '还没有启动过测试实例。' : 'No test runtime instances launched yet.') + '</div>';

  return [
    '<div class=”assembly-flow”>',
    renderFlowWorkspaceProjectHero(agent, { active: 'my-chatbots' }),
    '<section class=”assembly-intro compact”>',
    '<div class=”workspace-section-title”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '项目管理与快速测试' : 'Project Management And Quick Testing') + '</div>',
    '<div class=”assembly-workbench-note”>' + escapeHtml(desc || (getCurrentLanguage() === 'zh'
      ? '这里先回答三个问题：正在编辑谁、它绑定哪张编排图、有没有可运行实例。配置、编排图和运行时都围绕当前 Agent 项目展开。'
      : 'This view answers three things first: who you are editing, which graph is bound, and whether a runtime exists. Setup, graph, and runtime all revolve around the current Agent project.')) + '</div>',
    '<div class=”assembly-history-actions”>',
    '<button class=”workspace-action” type=”button” onclick=”window.resetAssemblyDraft()”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '新建 Agent 项目' : 'New Agent Project') + '</button>',
    '<button class=”workspace-action secondary” type=”button” onclick=”window.runWorkspaceAction(JSON.stringify({type: \'show_workspace_tab\', tab: \'assembly\'}))”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '配置能力' : 'Configure Capabilities') + '</button>',
    '<button class=”workspace-action secondary” type=”button” onclick=”window.runWorkspaceAction(JSON.stringify({type: \'show_workspace_tab\', tab: \'flows\'}))”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '打开编排图' : 'Open Graph') + '</button>',
    '</div>',
    '</section>',
    '<section class=”assembly-library-stack”>',
    '<div class=”assembly-history-card assembly-library-card”><div class=”assembly-card-title”>' + escapeHtml(getCurrentLanguage() === 'zh' ? 'Agent 项目配置' : 'Agent Project Setups') + '</div><div class=”assembly-card-body”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '每个配置代表一个 Agent 项目：身份、Feature、环境和唯一编排图都围绕它组织。' : 'Each setup is an Agent project: identity, Features, environment, and the unique graph are organized around it.') + '</div>' + savedConfigHtml + '</div>',
    '<div class=”assembly-history-card assembly-library-card”><div class=”assembly-card-title”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '运行中的测试实例 / 最近会话' : 'Running Test Instances / Recent Sessions') + '</div><div class=”assembly-card-body”>' + escapeHtml(getCurrentLanguage() === 'zh' ? '这些实例会按对应 Agent 项目读取 Feature 配置和绑定编排图。' : 'These instances load the corresponding Agent project Feature setup and bound graph.') + '</div>' + recentRunHtml + '</div>',
    '</section>',
    '</div>',
  ].join('');
}

function renderAssemblyStageHeader(formId, activeStage, stageKey, index, summary) {
  return [
    '<button class="assembly-stage-header" type="button" data-action="assembly.toggleStage" data-form-id="' + escapeHtml(formId) + '" data-stage="' + escapeHtml(stageKey) + '">',
    '<span class="assembly-stage-number">' + escapeHtml(String(index)) + '</span>',
    '<span><div class="assembly-stage-title">' + escapeHtml(getAssemblyStageLabel(stageKey)) + '</div><div class="assembly-stage-summary">' + escapeHtml(summary) + '</div></span>',
    '<span class="assembly-stage-indicator">' + escapeHtml(activeStage === stageKey ? (getCurrentLanguage() === 'zh' ? '当前阶段' : 'Current Step') : (getCurrentLanguage() === 'zh' ? '展开' : 'Expand')) + '</span>',
    '</button>',
  ].join('');
}

function renderAssemblyFeatureCards(featuredPackages, selectedFeatures, formId, searchQuery, packages) {
  if (featuredPackages.length === 0) {
    return '<div class="assembly-empty-note">' + escapeHtml(searchQuery
      ? getRepoLocaleText('没有匹配当前搜索的 Feature。', 'No features matched the current search.')
      : getRepoLocaleText('插件仓库暂时为空。', 'The plugin repository is currently empty.')) + '</div>';
  }

  return featuredPackages.map((item) => {
    const packageToken = item.id || item.packageName || item.name || '';
    const enabled = selectedFeatures.includes(packageToken) || selectedFeatures.includes(item.packageName || '');
    return [
      '<article class="assembly-feature-card' + (enabled ? ' active' : '') + '" data-action="assembly.toggleFeature" data-form-id="' + escapeHtml(formId) + '" data-token="' + escapeHtml(packageToken) + '">',
      '<div class="assembly-feature-head">',
      '<div>',
      '<div class="assembly-feature-title">' + escapeHtml(item.name || item.id || getAssemblyFeatureLabel(packageToken, packages)) + '</div>',
      '<div class="assembly-feature-subtitle">' + escapeHtml(item.packageName || item.id || '') + '</div>',
      '</div>',
      '<div class="workspace-repo-badges">',
      '<span class="workspace-repo-badge ready">v' + escapeHtml(item.latestVersion || '-') + '</span>',
      item.source === 'official'
        ? '<span class="workspace-repo-badge ready">' + escapeHtml(getRepoLocaleText('官方', 'Official')) + '</span>'
        : '<span class="workspace-repo-badge" style="background:var(--surface);color:var(--text-secondary);">' + escapeHtml(getRepoLocaleText('自定义', 'Custom')) + '</span>',
      enabled ? '<span class="workspace-repo-badge ready">' + escapeHtml(getRepoLocaleText('已启用', 'Enabled')) + '</span>' : '',
      '</div>',
      '</div>',
      item.description ? '<div class="workspace-repo-desc">' + escapeHtml(item.description) + '</div>' : '',
      '<div class="assembly-pill-row">' + (Array.isArray(item.featureTypes) ? item.featureTypes.map((tag) => '<span class="workspace-tag">' + escapeHtml(getFeatureTypeLabel(tag)) + '</span>').join('') : '') + '</div>',
      '<div class="workspace-repo-actions">',
      '<button class="workspace-action' + (enabled ? ' secondary' : '') + '" type="button" data-action="assembly.toggleFeature" data-form-id="' + escapeHtml(formId) + '" data-token="' + escapeHtml(packageToken) + '">' + escapeHtml(enabled ? getRepoLocaleText('停用', 'Disable') : getRepoLocaleText('启用', 'Enable')) + '</button>',
      '<button class="workspace-action secondary" type="button" data-action="assembly.openPackageDetails" data-package-id="' + escapeHtml(item.id || packageToken) + '">' + escapeHtml(getRepoLocaleText('详情', 'Details')) + '</button>',
      '</div>',
      '</article>',
    ].join('');
  }).join('');
}

export function renderAssemblyWorkbenchStageFlow(agent, block) {
  const title = window.localizeWorkspaceValue(block.title, getCurrentLanguage() === 'zh' ? 'Agent 装配台' : 'Agent Assembly Workbench');
  const desc = window.localizeWorkspaceValue(block.description, '');
  const repository = getFeatureRepositoryData(agent, block);
  const packages = Array.isArray(repository?.packages) ? repository.packages : [];
  const formId = String(block?.assemblySelection?.formId || 'assembly-form');
  const draft = getWorkspaceFormDraft(agent)?.[formId] || {};
  const selectedFeatures = parseWorkspaceListField(draft.selected_features);
  const selectedToolkits = parseWorkspaceListField(draft.recommended_toolkits);
  const preset = String(draft.preset || 'general-chatbot');
  const stage = draft.assembly_stage == null ? 'goal' : String(draft.assembly_stage);
  const searchQuery = String(draft.feature_query || '').trim().toLowerCase();
  const sourceFilter = String(draft.feature_source_filter || 'all');
  const bundleFilter = String(draft.bundle_filter || '');
  const officialCount = packages.filter((item) => item.source === 'official').length;
  const customCount = packages.filter((item) => item.source === 'custom').length;
  const savedConfigs = getSavedAssemblyConfigs(agent).slice(0, 6);
  const featuredPackages = packages
    .filter((item) => {
      if (sourceFilter === 'official') return item.source === 'official';
      if (sourceFilter === 'custom') return item.source === 'custom';
      if (sourceFilter === 'preset') {
        const presetFeatures = ASSEMBLY_PRESET_FEATURES[preset] || [];
        return presetFeatures.some((ref) => {
          const refNorm = ref.toLowerCase().replace(/-feature$/, '');
          const id = (item.id || '').toLowerCase();
          const pn = (item.packageName || '').toLowerCase();
          return id.includes(refNorm) || pn.includes(refNorm);
        });
      }
      if (sourceFilter === 'bundle') {
        if (!bundleFilter) return true;
        const bundleFeatures = ASSEMBLY_BUNDLE_FEATURES[bundleFilter] || [];
        return bundleFeatures.some((ref) => {
          const refNorm = ref.toLowerCase().replace(/-feature$/, '');
          const id = (item.id || '').toLowerCase();
          const pn = (item.packageName || '').toLowerCase();
          return id.includes(refNorm) || pn.includes(refNorm);
        });
      }
      return true;
    })
    .filter((item) => {
      if (!searchQuery || sourceFilter === 'preset' || sourceFilter === 'bundle') return true;
      const haystack = [
        item?.name,
        item?.id,
        item?.packageName,
        item?.description,
        ...(Array.isArray(item?.featureTypes) ? item.featureTypes : []),
        ...(Array.isArray(item?.tags) ? item.tags : []),
      ].join(' ').toLowerCase();
      return haystack.includes(searchQuery);
    })
    .slice(0, 18);
  const recentRuns = getWorkspaceSessions(agent)
    .filter((session) => String(session?.formId || '') === 'assembly-form')
    .slice(0, 6);
  const generatedPrompt = buildAssemblyGeneratedPrompt(draft, packages);
  const effectivePrompt = getAssemblyPromptValue(draft, packages);
  const assemblyName = getAssemblyDisplayName(draft) || (getCurrentLanguage() === 'zh' ? '未命名 Agent' : 'Untitled Agent');
  const goalSummary = String(draft.goal || '').trim();
  const selectedFeatureChips = selectedFeatures.length > 0
    ? selectedFeatures.map((item) => '<span class="workspace-tag">' + escapeHtml(getAssemblyFeatureLabel(item, packages)) + '</span>').join('')
    : '<span class="workspace-tag">' + escapeHtml(getCurrentLanguage() === 'zh' ? '还没有启用 Feature' : 'No features enabled yet') + '</span>';
  const selectedToolkitChips = selectedToolkits.length > 0
    ? selectedToolkits.map((item) => '<span class="workspace-tag">' + escapeHtml(item) + '</span>').join('')
    : '<span class="workspace-tag">' + escapeHtml(getCurrentLanguage() === 'zh' ? '还没有选择套件' : 'No bundles selected yet') + '</span>';
  const savedSetupExists = !!getSavedAssemblyConfigs(agent).find((item) => item.id === assemblyName);
  const editorMode = getAssemblyEditorMode(draft, savedSetupExists);
  const goalStageSummary = [
    assemblyName,
    goalSummary || (getCurrentLanguage() === 'zh' ? '还没有写主要目标' : 'No goal yet'),
  ].filter(Boolean).join(' | ');
  const capabilityStageSummary = [
    getAssemblyPresetLabel(preset),
    getCurrentLanguage() === 'zh' ? `${selectedFeatures.length} 个 Feature 已启用` : `${selectedFeatures.length} features enabled`,
    selectedToolkits.length > 0 ? (getCurrentLanguage() === 'zh' ? `${selectedToolkits.length} 个套件` : `${selectedToolkits.length} bundles`) : '',
  ].filter(Boolean).join(' | ');
  const reviewStageSummary = getCurrentLanguage() === 'zh'
    ? '核对当前配置，然后启动'
    : 'Review the current setup, then launch';
  const envState = getAssemblyEnvironmentState(draft);
  const envAssemblyName = envState.assemblyName;
  const envDir = envState.directory;
  const envStatus = envState.status;
  const envStatusLabel = getAssemblyEnvironmentStatusLabel(envStatus);
  const envStatusTone = getAssemblyEnvironmentStatusTone(envStatus);
  const envStatusMessage = envState.message
    || (envStatus === 'stale'
      ? (getCurrentLanguage() === 'zh'
        ? '当前名称与上次配置的环境不一致，需要重新配置环境目录。'
        : 'The current name no longer matches the configured environment. Reconfigure the environment directory.')
      : '');
  const envDirPreview = [
    envDir + '/',
    '  .agentdev/',
    '    audit/',
    '    plugins/',
    '    tts/',
    '  CLAUDE.md',
  ].join('\n');
  const environmentStageSummary = getCurrentLanguage() === 'zh'
    ? (envDir ? `${envStatusLabel}: ${envDir}` : '需要先填写 Agent 名称')
    : (envDir ? `${envStatusLabel}: ${envDir}` : 'Agent name required');
  const runningInstancesForDraft = recentRuns.filter((session) => (
    String(session?.agentName || '').trim() === String(draft.assembly_name || '').trim()
    && isAssemblySessionRunning(agent, session)
  )).length;
  const switcherValue = editorMode === 'editing-saved' ? assemblyName : '__new__';
  const switcherOptions = [
    '<option value="__new__"' + (switcherValue === '__new__' ? ' selected' : '') + '>' + escapeHtml(getCurrentLanguage() === 'zh' ? '新建配置' : 'New Setup') + '</option>',
    ...savedConfigs.map((item) => '<option value="' + escapeHtml(item.id) + '"' + (switcherValue === item.id ? ' selected' : '') + '>' + escapeHtml(item.name) + '</option>'),
  ].join('');
  const targetListHtml = [
    '<button class="assembly-target-item' + (editorMode !== 'editing-saved' ? ' active' : '') + '" type="button" data-action="assembly.switchEditingTarget" data-target-id="__new__">',
    '<span class="assembly-target-item-title">' + escapeHtml(getCurrentLanguage() === 'zh' ? '新建配置' : 'New Setup') + '</span>',
    '<span class="assembly-target-item-meta">' + escapeHtml(getCurrentLanguage() === 'zh' ? '开始一个新的 chatbot 配置。' : 'Start a fresh chatbot setup.') + '</span>',
    '</button>',
    ...savedConfigs.map((item) => (
      '<button class="assembly-target-item' + (switcherValue === item.id ? ' active' : '') + '" type="button" data-action="assembly.switchEditingTarget" data-target-id="' + escapeHtml(item.id) + '">' +
      '<span class="assembly-target-item-title">' + escapeHtml(item.name) + '</span>' +
      '<span class="assembly-target-item-meta">' + escapeHtml(item.goal || getAssemblyPresetLabel(item.preset)) + '</span>' +
      '</button>'
    )),
  ].join('');
  const stageListHtml = [
    { key: 'goal', title: getCurrentLanguage() === 'zh' ? '目标' : 'Goal', meta: goalStageSummary || (getCurrentLanguage() === 'zh' ? '明确这个 chatbot 要解决什么问题。' : 'Define what this chatbot should do.') },
    { key: 'capabilities', title: getCurrentLanguage() === 'zh' ? '能力' : 'Capabilities', meta: capabilityStageSummary },
    { key: 'environment', title: getCurrentLanguage() === 'zh' ? '环境' : 'Environment', meta: environmentStageSummary },
    { key: 'review', title: getCurrentLanguage() === 'zh' ? '启动' : 'Launch', meta: reviewStageSummary },
  ].map((item, index) => (
    '<button class="assembly-target-item' + (stage === item.key ? ' active' : '') + '" type="button" data-action="assembly.jumpStage" data-stage="' + escapeHtml(item.key) + '">' +
    '<span class="assembly-target-item-title">' + escapeHtml(`${index + 1}. ${item.title}`) + '</span>' +
    '<span class="assembly-target-item-meta">' + escapeHtml(item.meta) + '</span>' +
    '</button>'
  )).join('');
  const presetCards = [
    'general-chatbot',
    'tool-operator',
    'workflow-assistant',
  ].map((item) => [
    '<div class="assembly-preset-card' + (preset === item ? ' active' : '') + '" data-action="assembly.applyPreset" data-form-id="' + escapeHtml(formId) + '" data-preset="' + escapeHtml(item) + '">',
    '<div class="assembly-card-title">' + escapeHtml(getAssemblyPresetLabel(item)) + '</div>',
    '<div class="assembly-card-body">' + escapeHtml(getAssemblyPresetDescription(item)) + '</div>',
    '<button class="workspace-action' + (preset === item ? ' secondary' : '') + '" type="button" data-action="assembly.applyPreset" data-form-id="' + escapeHtml(formId) + '" data-preset="' + escapeHtml(item) + '">' + escapeHtml(preset === item ? getRepoLocaleText('当前预设', 'Current Preset') : getRepoLocaleText('切换到此预设', 'Use This Preset')) + '</button>',
    '</div>',
  ].join('')).join('');

  const bundleCards = [
    {
      key: 'web-retrieval',
      title: getCurrentLanguage() === 'zh' ? '联网检索套件' : 'Web Retrieval',
      body: getCurrentLanguage() === 'zh' ? 'websearch + visual + audit' : 'websearch + visual + audit',
    },
    {
      key: 'memory-copilot',
      title: getCurrentLanguage() === 'zh' ? '记忆陪跑套件' : 'Memory Copilot',
      body: getCurrentLanguage() === 'zh' ? 'memory + audit' : 'memory + audit',
    },
    {
      key: 'dev-operator',
      title: getCurrentLanguage() === 'zh' ? '开发执行套件' : 'Dev Operator',
      body: getCurrentLanguage() === 'zh' ? 'shell + lsp + websearch' : 'shell + lsp + websearch',
    },
  ].map((item) => [
    '<div class="assembly-bundle-card' + (bundleFilter === item.key ? ' active' : '') + '" data-action="assembly.setBundleFilter" data-form-id="' + escapeHtml(formId) + '" data-filter="' + escapeHtml(item.key) + '">',
    '<div class="assembly-card-title">' + escapeHtml(item.title) + '</div>',
    '<div class="assembly-card-body">' + escapeHtml(item.body) + '</div>',
    '<button class="workspace-action' + (bundleFilter === item.key ? '' : ' secondary') + '" type="button" data-action="assembly.setBundleFilter" data-form-id="' + escapeHtml(formId) + '" data-filter="' + escapeHtml(item.key) + '">' + escapeHtml(bundleFilter === item.key ? getRepoLocaleText('显示全部', 'Show All') : getRepoLocaleText('筛选', 'Filter')) + '</button>',
    '</div>',
  ].join('')).join('');

  const featureCards = renderAssemblyFeatureCards(featuredPackages, selectedFeatures, formId, searchQuery, packages);

  return [
    '<div class="assembly-flow">',
    renderFlowWorkspaceProjectHero(agent, { active: 'assemble' }),
    '<section class="assembly-intro compact">',
    '<div class="workspace-section-title">' + escapeHtml(getCurrentLanguage() === 'zh' ? '组装当前 Agent 项目' : 'Assemble Current Agent Project') + '</div>',
    '<div class="assembly-workbench-note">' + escapeHtml(getCurrentLanguage() === 'zh'
      ? '配置 Agent 身份、选择 Feature 能力、准备运行环境，然后启动测试。编排图与项目一对一绑定。'
      : 'Configure Agent identity, select Feature capabilities, prepare runtime environment, then test. The graph is one-to-one bound to the project.') + '</div>',
    '</section>',
    '<aside class="assembly-side-rail"><section class="assembly-quick-dock"><div class="assembly-quick-dock-main"><div class="assembly-quick-dock-copy"><div class="assembly-quick-dock-title">' + escapeHtml(editorMode === 'editing-saved'
      ? (getCurrentLanguage() === 'zh' ? `编辑中：${assemblyName || '未命名配置'}` : `Editing: ${assemblyName || 'Untitled Setup'}`)
      : (getCurrentLanguage() === 'zh' ? `新建中：${assemblyName || '未命名 Agent'}` : `New: ${assemblyName || 'Untitled Agent'}`)) + '</div><div class="assembly-quick-dock-meta">' + escapeHtml([
        editorMode === 'editing-saved'
          ? (getCurrentLanguage() === 'zh' ? '自动保存中' : 'Auto-saved')
          : (getCurrentLanguage() === 'zh' ? '新建配置' : 'New Setup'),
        `${currentLanguage === 'zh' ? '步骤' : 'Step'} ${stage === 'goal' ? '1' : stage === 'capabilities' ? '2' : stage === 'environment' ? '3' : '4'}`,
        envStatusLabel,
      ].filter(Boolean).join(' · ')) + '</div></div><div class="assembly-quick-dock-actions"><button class="assembly-quick-dock-action" type="button" data-action="assembly.launch">' + escapeHtml(getCurrentLanguage() === 'zh' ? '启动' : 'Launch') + '</button><button class="assembly-quick-dock-action" type="button" data-action="assembly.toggleControlPanel">' + escapeHtml(assemblyUi.assemblyControlPanelOpen ? (getCurrentLanguage() === 'zh' ? '收起' : 'Close') : (getCurrentLanguage() === 'zh' ? '更多' : 'More')) + '</button></div></div></section>',
    assemblyUi.assemblyControlPanelOpen ? '<section class="assembly-floating-panel"><div class="assembly-floating-head"><div><div class="assembly-floating-title">' + escapeHtml(editorMode === 'editing-saved'
      ? (getCurrentLanguage() === 'zh' ? `正在编辑 ${assemblyName || '未命名配置'}` : `Editing ${assemblyName || 'Untitled Setup'}`)
      : (getCurrentLanguage() === 'zh' ? `新建 ${assemblyName || '未命名 Agent'}` : `New ${assemblyName || 'Untitled Agent'}`)) + '</div><div class="assembly-floating-subtitle">' + escapeHtml(getCurrentLanguage() === 'zh'
      ? '切换当前编辑对象，常用动作也放在这里。'
      : 'Switch the current editing target here, with the most common actions close by.') + '</div></div><button class="workspace-action secondary" type="button" data-action="assembly.toggleControlPanel">' + escapeHtml(getCurrentLanguage() === 'zh' ? '关闭' : 'Close') + '</button></div><section class="assembly-editor-panel"><div class="assembly-editor-panel-title">' + escapeHtml(getCurrentLanguage() === 'zh' ? '步骤导航' : 'Step Navigation') + '</div><div class="assembly-target-list">' + stageListHtml + '</div></section><section class="assembly-editor-panel"><div class="assembly-editor-panel-title">' + escapeHtml(getCurrentLanguage() === 'zh' ? '编辑目标' : 'Editing Target') + '</div><div class="assembly-target-list">' + targetListHtml + '</div></section><div class="assembly-floating-actions"><button class="workspace-action" type="button" data-action="assembly.launch">' + escapeHtml(getCurrentLanguage() === 'zh' ? '启动实例' : 'Launch Instance') + '</button></div></section>' : '',
    '</aside>',
    '<section class="assembly-stage' + (stage === 'goal' ? ' active' : '') + '">',
    renderAssemblyStageHeader(formId, stage, 'goal', 1, goalStageSummary),
    stage === 'goal' ? [
      '<div class="assembly-stage-body">',
      '<div class="assembly-form-grid">',
      '<label class="assembly-inline-field"><span class="assembly-inline-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '目标 Agent 名称' : 'Target Agent Name') + '</span><input class="assembly-inline-input" data-assembly-field="assembly_name" type="text" value="' + escapeHtml(String(draft.assembly_name || '')) + '" placeholder="' + escapeHtml(getCurrentLanguage() === 'zh' ? '例如 support-chatbot' : 'For example support-chatbot') + '" data-action="assembly.draftField" data-event="input focusout" data-form-id="' + escapeHtml(formId) + '" data-field="assembly_name"></label>',
      '<label class="assembly-inline-field full"><span class="assembly-inline-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '主要目标' : 'Goal') + '</span><textarea class="assembly-inline-textarea" data-assembly-field="goal" data-action="assembly.draftField" data-event="input focusout" data-form-id="' + escapeHtml(formId) + '" data-field="goal">' + escapeHtml(String(draft.goal || '')) + '</textarea></label>',
      '</div>',
      '<details class="assembly-prompt-panel"' + (String(draft.advanced_prompt_open || '') === '1' ? ' open' : '') + ' data-action="assembly.promptPanelToggle" data-event="toggle" data-form-id="' + escapeHtml(formId) + '">',
      '<summary class="assembly-card-title">' + escapeHtml(getCurrentLanguage() === 'zh' ? '高级：自定义系统提示词' : 'Advanced: Custom System Prompt') + '</summary>',
      '<div class="assembly-workbench-note">' + escapeHtml(getCurrentLanguage() === 'zh' ? '默认会根据目标、预设和已启用 Feature 自动生成系统提示词。只有你想强行微调行为时才需要覆盖。' : 'By default the system prompt is generated from the goal, preset, and enabled features. Override it only when you need to force behavior.') + '</div>',
      '<label class="assembly-inline-field"><span class="assembly-inline-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '自动生成版本' : 'Generated Prompt') + '</span><div class="assembly-generated-prompt">' + escapeHtml(generatedPrompt) + '</div></label>',
      '<label class="assembly-inline-field"><span class="assembly-inline-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '自定义覆盖内容（可留空）' : 'Custom Override (Optional)') + '</span><textarea class="assembly-inline-textarea" data-assembly-field="custom_system_prompt" data-action="assembly.draftField" data-event="input focusout" data-form-id="' + escapeHtml(formId) + '" data-field="custom_system_prompt">' + escapeHtml(String(draft.custom_system_prompt || '')) + '</textarea></label>',
      '</details>',
      '<div class="assembly-stage-actions"><button class="workspace-action" type="button" data-action="assembly.setStage" data-form-id="' + escapeHtml(formId) + '" data-stage="capabilities">' + escapeHtml(getCurrentLanguage() === 'zh' ? '下一步：选择能力' : 'Next: Choose Capabilities') + '</button></div>',
      '</div>',
    ].join('') : '',
    '</section>',
    '<section class="assembly-stage' + (stage === 'capabilities' ? ' active' : '') + '">',
    renderAssemblyStageHeader(formId, stage, 'capabilities', 2, capabilityStageSummary),
    stage === 'capabilities' ? [
      '<div class="assembly-stage-body">',
      '<div class="assembly-source-tabs">',
      '<button class="assembly-source-tab' + (sourceFilter === 'all' ? ' active' : '') + '" type="button" data-action="assembly.setSourceFilter" data-form-id="' + escapeHtml(formId) + '" data-source="all">' + escapeHtml(getCurrentLanguage() === 'zh' ? '全部' : 'All') + '</button>',
      '<button class="assembly-source-tab' + (sourceFilter === 'preset' ? ' active' : '') + '" type="button" data-action="assembly.setSourceFilter" data-form-id="' + escapeHtml(formId) + '" data-source="preset">' + escapeHtml(getCurrentLanguage() === 'zh' ? '预设' : 'Preset') + '</button>',
      '<button class="assembly-source-tab' + (sourceFilter === 'bundle' ? ' active' : '') + '" type="button" data-action="assembly.setSourceFilter" data-form-id="' + escapeHtml(formId) + '" data-source="bundle">' + escapeHtml(getCurrentLanguage() === 'zh' ? '套件' : 'Bundle') + '</button>',
      '<button class="assembly-source-tab' + (sourceFilter === 'official' ? ' active' : '') + '" type="button" data-action="assembly.setSourceFilter" data-form-id="' + escapeHtml(formId) + '" data-source="official">' + escapeHtml(getCurrentLanguage() === 'zh' ? '官方' : 'Official') + '</button>',
      '<button class="assembly-source-tab' + (sourceFilter === 'custom' ? ' active' : '') + '" type="button" data-action="assembly.setSourceFilter" data-form-id="' + escapeHtml(formId) + '" data-source="custom">' + escapeHtml(getCurrentLanguage() === 'zh' ? '自定义' : 'Custom') + '</button>',
      '</div>',
      sourceFilter === 'preset' ? [
        '<div class="assembly-workbench-grid">' + presetCards + '</div>',
        '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '预设包含的 Feature（点击可取消）' : 'Preset Features (click to deselect)') + '</div><div class="assembly-summary-row">' + selectedFeatureChips + '</div></div>',
        '<div class="assembly-feature-grid">' + featureCards + '</div>',
      ].join('') : '',
      sourceFilter === 'bundle' ? [
        '<div class="assembly-workbench-grid">' + bundleCards + '</div>',
        '<div class="assembly-feature-grid">' + featureCards + '</div>',
      ].join('') : '',
      sourceFilter !== 'preset' && sourceFilter !== 'bundle' ? [
        '<div class="assembly-capability-topbar">',
        '<input class="assembly-search-input" style="flex:1 1 280px;min-height:40px;" type="text" value="' + escapeHtml(String(draft.feature_query || '')) + '" placeholder="' + escapeHtml(getCurrentLanguage() === 'zh' ? '按名称、说明或标签搜索' : 'Search by name, description or tags') + '" data-action="assembly.draftField" data-event="input keydown focusout" data-form-id="' + escapeHtml(formId) + '" data-field="feature_query">',
        '<button class="workspace-action secondary" type="button" data-action="assembly.launch">' + escapeHtml(getCurrentLanguage() === 'zh' ? '快速启动' : 'Quick Launch') + '</button>',
        '</div>',
        '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '当前已启用 Feature' : 'Enabled Features') + '</div><div class="assembly-summary-row">' + selectedFeatureChips + '</div></div>',
        '<div class="assembly-feature-grid">' + featureCards + '</div>',
      ].join('') : '',
      '<div class="assembly-stage-actions"><button class="workspace-action secondary" type="button" data-action="assembly.setStage" data-form-id="' + escapeHtml(formId) + '" data-stage="goal">' + escapeHtml(getCurrentLanguage() === 'zh' ? '返回：修改目标' : 'Back: Edit Goal') + '</button><button class="workspace-action" type="button" data-action="assembly.setStage" data-form-id="' + escapeHtml(formId) + '" data-stage="environment">' + escapeHtml(getCurrentLanguage() === 'zh' ? '下一步：环境准备' : 'Next: Environment Setup') + '</button></div>',
      '</div>',
    ].join('') : '',
    '</section>',
    '<section class="assembly-stage' + (stage === 'environment' ? ' active' : '') + '">',
    renderAssemblyStageHeader(formId, stage, 'environment', 3, environmentStageSummary),
    stage === 'environment' ? [
      '<div class="assembly-stage-body">',
      '<div class="assembly-summary-card">',
      '<div class="assembly-workbench-kicker">' + escapeHtml(getCurrentLanguage() === 'zh' ? 'Agent 独立工作环境' : 'Agent Workspace') + '</div>',
      '<div class="assembly-workbench-note">' + escapeHtml(getCurrentLanguage() === 'zh'
        ? '每个 Agent 项目拥有独立的工作目录，用于存放记忆、审计日志、配置文件等运行时数据。'
        : 'Each chatbot has its own workspace directory for memory, audit logs, config files, and other runtime data.') + '</div>',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '当前状态' : 'Current Status') + '</div><div class="assembly-summary-copy"><span class="workspace-tag" style="border-color:' + escapeHtml(envStatusTone) + ';color:' + escapeHtml(envStatusTone) + ';">' + escapeHtml(envStatusLabel) + '</span></div></div>',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '环境目录' : 'Environment Directory') + '</div><div class="assembly-summary-copy"><code>' + escapeHtml(envDir || (getCurrentLanguage() === 'zh' ? '未设置' : 'Not set')) + '</code></div></div>',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '将创建的目录结构' : 'Directory Structure') + '</div><div class="assembly-summary-copy"><pre style="margin:0;white-space:pre-wrap;font-size:13px;line-height:1.5;">' + escapeHtml(envDir ? envDirPreview : (getCurrentLanguage() === 'zh' ? '请先在第一步填写 Agent 名称' : 'Please set an agent name in step 1')) + '</pre></div></div>',
      envStatusMessage ? '<div class="assembly-summary-block"><div class="assembly-summary-copy" style="color:' + escapeHtml(envStatusTone) + ';">' + escapeHtml(envStatusMessage) + '</div></div>' : '',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '启动时会发生什么' : 'What Happens On Launch') + '</div><div class="assembly-summary-copy">' + escapeHtml(getCurrentLanguage() === 'zh'
        ? '1. 先检查并准备用户目录环境。 2. 然后在该目录执行 npm install，安装 agentdev 和你选中的 Features。 3. 最后启动 chatbot runtime。'
        : '1. Prepare the user environment directory. 2. Run npm install there for agentdev and the selected features. 3. Launch the chatbot runtime.') + '</div></div>',
      '<div class="assembly-summary-actions">',
      '<button class="workspace-action" type="button" data-action="assembly.createEnvironment">' + escapeHtml(envState.isReady ? (getCurrentLanguage() === 'zh' ? '重新配置环境' : 'Reconfigure Environment') : (getCurrentLanguage() === 'zh' ? '创建环境' : 'Create Environment')) + '</button>',
      '</div>',
      '</div>',
      '<div class="assembly-stage-actions">',
      '<button class="workspace-action secondary" type="button" data-action="assembly.setStage" data-form-id="' + escapeHtml(formId) + '" data-stage="capabilities">' + escapeHtml(getCurrentLanguage() === 'zh' ? '返回：修改能力' : 'Back: Edit Capabilities') + '</button>',
      '<button class="workspace-action" type="button" data-action="assembly.setStage" data-form-id="' + escapeHtml(formId) + '" data-stage="review">' + escapeHtml(getCurrentLanguage() === 'zh' ? '下一步：确认与启动' : 'Next: Review And Launch') + '</button>',
      '</div>',
      '</div>',
    ].join('') : '',
    '</section>',
    '<section class="assembly-stage' + (stage === 'review' ? ' active' : '') + '">',
    renderAssemblyStageHeader(formId, stage, 'review', 4, reviewStageSummary),
    stage === 'review' ? [
      '<div class="assembly-stage-body">',
      '<div class="assembly-summary-card">',
      '<div class="assembly-workbench-kicker">' + escapeHtml(getCurrentLanguage() === 'zh' ? '你即将启动的 Agent' : 'The Agent You Are About To Launch') + '</div>',
      '<div class="assembly-summary-title">' + escapeHtml(assemblyName) + '</div>',
      '<div class="assembly-summary-copy">' + escapeHtml(goalSummary || (getCurrentLanguage() === 'zh' ? '还没有填写主要目标，建议至少补一句这个 Agent 要解决什么问题。' : 'No primary goal yet. Add at least one sentence describing what this agent should solve.')) + '</div>',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '预设' : 'Preset') + '</div><div class="assembly-summary-copy">' + escapeHtml(getAssemblyPresetLabel(preset)) + ' · ' + escapeHtml(getAssemblyPresetDescription(preset)) + '</div></div>',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '套件' : 'Bundles') + '</div><div class="assembly-summary-row">' + selectedToolkitChips + '</div></div>',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '已启用 Feature' : 'Enabled Features') + '</div><div class="assembly-summary-row">' + selectedFeatureChips + '</div></div>',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '环境状态' : 'Environment Status') + '</div><div class="assembly-summary-copy"><span class="workspace-tag" style="border-color:' + escapeHtml(envStatusTone) + ';color:' + escapeHtml(envStatusTone) + ';">' + escapeHtml(envStatusLabel) + '</span>' + (envDir ? ' <code>' + escapeHtml(envDir) + '</code>' : '') + '</div></div>',
      envStatusMessage ? '<div class="assembly-summary-block"><div class="assembly-summary-copy" style="color:' + escapeHtml(envStatusTone) + ';">' + escapeHtml(envStatusMessage) + '</div></div>' : '',
      '<div class="assembly-summary-block"><div class="assembly-summary-label">' + escapeHtml(getCurrentLanguage() === 'zh' ? '最终系统提示词' : 'Effective System Prompt') + '</div><div class="assembly-generated-prompt">' + escapeHtml(effectivePrompt) + '</div></div>',
      '<div class="assembly-summary-actions">',
      '<button class="workspace-action" type="button" data-action="assembly.launch">' + escapeHtml(getCurrentLanguage() === 'zh' ? '启动测试 Agent' : 'Launch Test Agent') + '</button>',
      '<button class="workspace-action secondary" type="button" data-action="assembly.setStage" data-form-id="' + escapeHtml(formId) + '" data-stage="environment">' + escapeHtml(getCurrentLanguage() === 'zh' ? '返回：环境准备' : 'Back: Environment') + '</button>',
      '<button class="workspace-action secondary" type="button" data-action="wsAction.showTab" data-tab="projects">' + escapeHtml(getCurrentLanguage() === 'zh' ? '查看项目总览' : 'View Project') + '</button>',
      '<button class="workspace-action secondary" type="button" data-action="wsAction.showTab" data-tab="project">' + escapeHtml(getCurrentLanguage() === 'zh' ? '升级到项目开发' : 'Promote To Project') + '</button>',
      '</div>',
      '</div>',
      '</div>',
    ].join('') : '',
    '</section>',
    '</div>',
  ].join('');
}

function renderWorkGroupChatBlock(agent, block) {
  if (!window.WorkGroupUI) return '';
  _ensureWorkGroupEventDelegation();
  if (window.WorkGroupUI.init && !window._workGroupInitialized) {
    window._workGroupInitialized = true;
    window.WorkGroupUI.init();
  }
  return window.WorkGroupUI.render();
}

function _ensureWorkGroupEventDelegation() {
  if (appUiState._workGroupEventsWired) return;
  appUiState._workGroupEventsWired = true;
  domRefs.container.addEventListener('click', (e) => {
    if (window.WorkGroupUI && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerClick(e);
    }
  });
  domRefs.container.addEventListener('input', (e) => {
    if (window.WorkGroupUI && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerInput(e);
    }
  });
  domRefs.container.addEventListener('change', (e) => {
    if (window.WorkGroupUI && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerChange(e);
    }
  });
  domRefs.container.addEventListener('keydown', (e) => {
    if (window.WorkGroupUI && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerKeyDown(e);
    }
  });
  domRefs.container.addEventListener('contextmenu', (e) => {
    if (window.WorkGroupUI && window.WorkGroupUI.onContainerContextMenu && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerContextMenu(e);
    }
  });
  // 拖拽事件：从 Files 面板拖文件到输入区
  domRefs.container.addEventListener('dragover', (e) => {
    if (window.WorkGroupUI && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerDragOver(e);
    }
  });
  domRefs.container.addEventListener('dragleave', (e) => {
    if (window.WorkGroupUI && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerDragLeave(e);
    }
  });
  domRefs.container.addEventListener('drop', (e) => {
    if (window.WorkGroupUI && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerDrop(e);
    }
  });
  domRefs.container.addEventListener('mouseover', (e) => {
    if (window.WorkGroupUI && window.WorkGroupUI.onContainerMouseOver && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerMouseOver(e);
    }
  });
  domRefs.container.addEventListener('mouseout', (e) => {
    if (window.WorkGroupUI && window.WorkGroupUI.onContainerMouseOut && e.target.closest('.wg-app')) {
      window.WorkGroupUI.onContainerMouseOut(e);
    }
  });
}

export function renderWorkspaceBlock(agent, block) {
  if (!shouldRenderBlock(block)) return '';
  return window.ClawHost.blocks.render(agent, block);
}

// ── 宿主基础组件的 block 渲染器注册 ─────────────────────────────────
// 分层：这些是系统提供的通用 block，常驻可用、插件不可覆盖。
// APP 自定义 block（coder-threads / memo-* / work-group-chat 等）由各自
// 插件模块在自己的装载时机经 ClawHost.blocks.register 注册，随卸载移除。
window.ClawHost.blocks.registerPrimitive('hero', (agent, block) => renderWorkspaceHero(agent, block));
window.ClawHost.blocks.registerPrimitive('launcher-grid', (agent, block) => renderWorkspaceLauncherGrid(agent, block));
window.ClawHost.blocks.registerPrimitive('action-group', (agent, block) => renderWorkspaceActionGroup(block));
window.ClawHost.blocks.registerPrimitive('session-list', (agent, block) => renderWorkspaceSessionList(agent, block));
window.ClawHost.blocks.registerPrimitive('form', (agent, block) => renderWorkspaceForm(agent, block));
window.ClawHost.blocks.registerPrimitive('status-grid', (agent, block) => renderWorkspaceStatusGrid(agent, block));
window.ClawHost.blocks.registerPrimitive('app-chat-input', () => '');
window.ClawHost.blocks.registerPrimitive('assembly-library', (agent, block) => renderAssemblyLibraryBlock(agent, block));
window.ClawHost.blocks.registerPrimitive('assembly-workbench', (agent, block) => renderAssemblyWorkbenchBlock(agent, block));
window.ClawHost.blocks.registerPrimitive('project-list', (agent, block) => window.renderProjectListBlock(agent, block));
window.ClawHost.blocks.registerPrimitive('feature-repository', (agent, block) => renderFeatureRepositoryBlock(agent, block));
window.ClawHost.blocks.registerPrimitive('workspace-artifacts', (agent, block) => renderWorkspaceArtifactsBlock(agent, block));
window.ClawHost.blocks.registerPrimitive('project-docset', (agent, block) => renderProjectDocsetBlock(agent, block));
window.ClawHost.blocks.registerPrimitive('config-editor', (agent, block) => (
  window.isIMWorkspaceConfigEditor(block) ? window.renderIMWorkspaceConfigEditor(block)
    : window.isDispatchConfigEditor(block) ? window.renderDispatchConfigEditor(block) : ''
));
window.ClawHost.blocks.registerPrimitive('flow-editor', (agent, block) => renderFlowEditorBlock(agent, block));
window.ClawHost.blocks.registerPrimitive('work-group-chat', (agent, block) => renderWorkGroupChatBlock(agent, block));

export function renderWorkspaceSurface(agent = window.getCurrentAgentRecord()) {
  // Home agent — render the new Dashboard instead of legacy blocks
  if (agent?.id === 'home' && typeof window.renderHomeDashboard === 'function') {
    return window.renderHomeDashboard();
  }

  // 工作空间二级页（主题详情）：打开时替换整个首页——横幅、项目栏、会话分页都
  // 不渲染。它不需要首页的 blocks，所以排在懒装载与插件逻辑之前。
  const subPageHtml = renderOpenPhTopicDetailPage();
  if (subPageHtml) {
    // 动画标志是「渲染前取用、渲染后清零」的一次性标记：二级页同样消费掉，
    // 否则会留到下一次首页渲染时才意外播放。
    setShouldAnimateWorkspaceSurface(false);
    return '<div class="workspace-surface">' + subPageHtml + '</div>';
  }

  const ui = window.getCurrentUnitUi(agent);
  if (!agent || !ui) {
    return window.getEmptyStateHtml();
  }

  // 悬置域脚本按需装载（work-group / IM / 编排）：首屏不再装载它们，第一次要渲染
  // 该界面时才注入。未就绪先给空占位（这些界面的 classic 脚本会在渲染中裸取全局，
  // 例如 config-editor block 直接调 window.isIMWorkspaceConfigEditor），装载落定后重渲染。
  const lazyDomain = domainForAgent(agent.id);
  if (lazyDomain && !isLazyDomainLoaded(lazyDomain)) {
    ensureLazyDomain(lazyDomain).then((ok) => {
      if (ok && window.getCurrentAgentRecord()?.id === agent.id) renderCurrentMainView();
    });
    return '';
  }

  // APP 前端界面按需装载：清单里有该 agent 且尚未装载时，先起装载并在完成
  // 后重渲染。装载失败显示显式错误态而非静默空白（见 renderBlockError）。
  const plugin = window.resolveAgentPlugin?.(agent.id);
  if (plugin && !window.ClawHost.isPluginLoaded(plugin.id)) {
    ensureAgentPlugin(plugin);
  }

  const blocks = Array.isArray(ui.home?.blocks) ? ui.home.blocks : [];
  const content = blocks.map((block) => renderWorkspaceBlock(agent, block)).filter(Boolean).join('');
  const hasAssemblyWorkbench = blocks.some((block) => block?.type === 'assembly-workbench');
  const animateClass = shouldAnimateWorkspaceSurface && !hasAssemblyWorkbench ? ' animate-in' : '';
  setShouldAnimateWorkspaceSurface(false);

  return '<div class="workspace-surface' + animateClass + '">' + content + '</div>';
}

// ── APP 插件装载 ────────────────────────────────────────────────────
// 装载状态由 ClawHost 持有（插件生命周期是宿主职责）；这里只负责触发，
// 并在装载落定后重渲染当前视图，把占位或错误态换成真实内容。
window.ClawHost.setPluginResolver((agent) => window.resolveAgentPlugin?.(agent?.id)?.id || null);
window.ClawHost.onPluginLoadSettled(() => {
  if (typeof renderCurrentMainView === 'function') renderCurrentMainView();
});

function ensureAgentPlugin(plugin) {
  window.ClawHost.ensurePlugin(plugin.id, plugin.url);
}

function isEditingWorkspaceForm() {
  const active = document.activeElement;
  if (!(active instanceof Element)) {
    return false;
  }
  return Boolean(active.closest('.workspace-form') || active.closest('.project-docset-requirement-form'));
}

/** 快记输入框（app-chat-input block）挂主内容列底部槽位（#app-chat-input-slot，
 *  与对话视图 composer 同层）：不参与 surface 内容流，位置不随内容高度变化
 *  （历史问题：dock 在 surface 内底部对齐，点开便签内容长高后输入框被推下移）。
 *  按配置签名比对（agent + 端点 + 语言），语义不变不动 DOM——轮询重渲染期间
 *  正在输入的 textarea 不被重建（草稿本身经 render 内嵌缓存还原，无需签名）。 */
export function syncAppChatInputSlot(agent) {
  const slot = document.getElementById('app-chat-input-slot');
  if (!slot) return;
  let key = '';
  let block = null;
  if (agent && shouldRenderWorkspaceSurface(agent)) {
    const ui = window.getCurrentUnitUi(agent);
    const blocks = Array.isArray(ui?.home?.blocks) ? ui.home.blocks : [];
    block = blocks.find((b) => b?.type === 'app-chat-input' && shouldRenderBlock(b)) || null;
    if (block) {
      key = [agent.id, block.resolveEndpoint, block.ensureEndpoint, getCurrentLanguage()].join('|');
    }
  }
  if (slot.dataset.mountKey !== key) {
    slot.dataset.mountKey = key;
    slot.innerHTML = block ? (window.AppChatInput?.render?.(agent, block) || '') : '';
  }
  slot.classList.toggle('hidden', !block);
}

// ── 工作空间表面挂载后恢复（唯一入口）──
// 表面 HTML 写入容器即整块重建：滚动位置、悬浮条 pinned、项目展开态、分页
// 选中、分页哨兵等「只存在于 DOM 上」的视图状态全部丢失。所有恢复动作收拢
// 在这里，由写 HTML 的那一处调用一次；渲染函数本身保持纯投影，DOM 派生态
// 的恢复只有一个答案。pinned 是派生态，由 chat-scroll 的 syncProjectBarPinned
// 按几何幂等重算（恢复同一 scrollTop 不派发 scroll 事件，不能只靠监听）。
// R1 挂载即定型（工单 002）：恢复入口开启定型窗口，并在 innerHTML 替换后的
// 同一同步任务里先按「恢复后的滚动位置」做一次 pinned 同步——此刻 visibility
// 仍 hidden、首个绘制帧未发生，条第一次应用 class 就落在定型形态，无「未吸
// 顶 → 吸顶」跳变，也不播放放大过渡（窗口内 class 应用不带动画，见
// chat-scroll.js）；两个 rAF 兜底同步仍在窗口内完成，窗口在末轮同步后关闭。
function restoreWorkspaceSurfaceAfterMount(agent, workspaceScrollKey, savedWsScrollTop, prevScrollBehavior) {
  beginProjectBarSettle();
  try {
    domRefs.container.scrollTop = savedWsScrollTop;
    syncProjectBarPinned();
    expandedProjectIds.forEach((pid) => {
      const card = domRefs.container.querySelector(`.feature-project-card[data-prebuilt-project-id="${CSS.escape(pid)}"]`);
      if (card) {
        const details = card.querySelector('details.feature-project-disclosure');
        if (details) details.open = true;
      }
    });
    // 记忆回放与用户点击共享同一呈现函数（active class + tab 副作用，
    // 含 topics 懒加载）；点击链路额外写记忆，回放不写。
    Object.entries(phSessionUi.savedPhTabState).forEach(([group, tab]) => {
      const tg = domRefs.container.querySelector(`.ph-session-tabs[data-tab-group="${CSS.escape(group)}"]`);
      if (tg && typeof window.applyPhSessionTabDom === 'function') window.applyPhSessionTabDom(tg, tab);
    });
    requestAnimationFrame(() => {
      domRefs.container.scrollTop = savedWsScrollTop;
      syncProjectBarPinned();
      domRefs.container.style.visibility = '';
      domRefs.container.style.scrollBehavior = prevScrollBehavior;
      // 工作空间二级页（主题详情）挂载后置逻辑：关系图按图区实际宽度定稿、
      // 刚打开时焦点落到页标题。页面不在时是空操作。
      mountPhTopicDetailPage();
      requestAnimationFrame(() => {
        if (lastRenderedWorkspaceScrollKey === workspaceScrollKey && shouldRenderWorkspaceSurface(agent)) {
          domRefs.container.scrollTop = savedWsScrollTop;
          syncProjectBarPinned();
        }
        endProjectBarSettle();
      });
    });
  } catch (error) {
    endProjectBarSettle();
    throw error;
  }
  // 会话列表分页哨兵随 innerHTML 替换失效：重挂滚动自动加载观察器
  if (typeof window.phSetupLoadMoreAutoScroll === 'function') {
    window.phSetupLoadMoreAutoScroll();
  }
}

export function renderCurrentMainView(viewState = readCurrentSessionViewState()) {
  // 只读浏览指示器与主视图同频刷新：视图切走（读档目标失效）自然消失。
  if (typeof window.updateReadOnlySessionIndicator === 'function') {
    window.updateReadOnlySessionIndicator();
  }
  const agent = window.getCurrentAgentRecord();
  // ── rail 按钮按注册表同步（面板注册/摘除/语言切换后自愈）──
  if (typeof syncRailButtons === 'function') syncRailButtons();
  // 主视图渲染是工作空间身份变化的单点时机（进会话/切空间/回首页都经过这里）：
  // rail-customize 在此感知身份切换并重拉该空间的呈现配置。没有这一步，
  // 首页拉取的配置会跨空间沿用（历史缺陷：身份回退主空间掩盖了重拉缺失）。
  if (typeof window.applyRailConfig === 'function') window.applyRailConfig();
  // ── 根据表面类型控制 rail button 可见性 ──
  const isWorkGroup = !!(agent && agent.id === 'work-group');
  const inChat = isChatSurfaceActive(agent);
  const availablePanelIds = new Set(window.ClawPanels.getAvailable({
    agentId: agent?.id || null,
    surface: isWorkGroup ? 'workspace' : (inChat ? 'chat' : 'workspace'),
  }).map((panel) => panel.id));
  let activePanelBecameUnavailable = false;
  document.querySelectorAll('.rail-button[data-panel]').forEach(btn => {
    const panelId = btn.dataset.panel;
    if (!panelId) return; // 工具按钮（语言/主题/设置）始终显示
    const available = availablePanelIds.has(panelId);
    btn.style.display = available ? '' : 'none';
    if (!available && activeFeaturePanel === panelId) {
      setActiveFeaturePanel(null);
      activePanelBecameUnavailable = true;
    }
  });
  if (activePanelBecameUnavailable && typeof renderFeaturePanel === 'function') {
    renderFeaturePanel();
  }
  // ── 布局恢复触发（ADR-0060 决策 4/6）：主视图渲染是面板可用性重算的单点
  // 时机（进会话/切空间/回首页都经过这里）。恢复编排（含提前装载懒面板）在
  // panel-layout-store；布局晚于面板声明、声明晚于布局两个方向的时序都在
  // store 内消化，这里只把身份与可用面板集合交给它。
  if (typeof window.ClawFW?.panelLayoutRecheck === 'function') {
    window.ClawFW.panelLayoutRecheck({ agentId: agent?.id || null, availablePanelIds });
  }
  // 离开 group chat workspace 时清理状态（面板可见性已由注册表适用性处理）
  if (!isWorkGroup) {
    if (window._wgActive && typeof window.WorkGroupUI?.deactivate === 'function') {
      window.WorkGroupUI.deactivate();
      window._wgActive = false;
    }
    // 清空资源/文档面板缓存
    if (typeof window.resetResourcesViewerState === 'function') {
      window.resetResourcesViewerState();
    }
  } else {
    // 重新进入 group chat workspace 时恢复轮询
    if (!window._wgActive && window.WorkGroupUI) {
      window._wgActive = true;
      if (typeof window.WorkGroupUI.startPolling === 'function') {
        window.WorkGroupUI.startPolling();
      }
    } else {
      window._wgActive = true;
    }
  }
  ensureChatViewportObservers();
  renderWorkspaceTabs(agent);
  // 结构性时机（主视图渲染）：保留显式调用，但必须走唯一声明入口（工单 037）。
  notifyInputSurfaceChanged(viewState.inputRequests);
  syncAppChatInputSlot(agent); // 全路径（含各早退分支）统一维护快记输入框槽位
  const onWorkspaceSurface = shouldRenderWorkspaceSurface(agent);
  // 工作空间二级页（主题详情）只属于打开它的那个工作空间首页：主视图切到对话或
  // 别的空间，二级页随之关闭——回到首页看到的是首页本身，而不是上次的二级页。
  if (!onWorkspaceSurface || !isPhTopicDetailOpenFor(agent)) closePhTopicDetail({ rerender: false });
  if (onWorkspaceSurface) {
    cancelChatScrollSettlement();
    // Capture before renderWorkspaceSurface consumes and resets it
    const isNewWorkspaceSurface = shouldAnimateWorkspaceSurface;
    const newHtml = renderWorkspaceSurface(agent);
    // Also force re-render if the container is not currently showing workspace content
    // (e.g. returning from chat mode where workspace HTML was cached but DOM shows messages).
    const containerIsWorkspace = !!domRefs.container.querySelector('.workspace-surface');
    if (lastRenderedWorkspaceHtml !== newHtml || !containerIsWorkspace) {
      if (isEditingWorkspaceForm()) {
        // 表单编辑保护：容器内容不变，本轮投影记录作废（快照保持描述现状）。
        takePhHomeProjectionRecord();
        updateProjectDocsetChrome(agent);
        updateFollowLatestButton();
        return;
      }
      // ── 就地更新裁决点（工单 002 R2）──所有能触发首页重绘的路径（轮询、
      // 后台对话落盘、加载更多、语言切换……）都经过这里。仅易变字段变化时
      // 只替换对应会话卡的易变节点并把渲染缓存推进到新 HTML，容器不整页
      // 重建；搜索态单独变化时零写入采纳（容器已由 DOM 局部更新链同步，
      // 工单 003）；结构变化（R3）或裁决不成立回退下方整页重建路径。
      if (!(containerIsWorkspace && tryPhHomeVolatileUpdate(agent, newHtml, domRefs.container))) {
        domRefs.container.querySelectorAll('details.feature-project-disclosure[open]').forEach((el) => {
          const card = el.closest('.feature-project-card');
          if (card?.dataset?.prebuiltProjectId) {
            expandedProjectIds.add(card.dataset.prebuiltProjectId);
          }
        });
        domRefs.container.querySelectorAll('.ph-session-tabs[data-tab-group]').forEach((tg) => {
          const activeBtn = tg.querySelector('.ph-session-tab.active');
          if (activeBtn?.dataset?.phTab) {
            phSessionUi.savedPhTabState[tg.dataset.tabGroup] = activeBtn.dataset.phTab;
          }
        });
        const workspaceScrollKey = getWorkspaceSurfaceScrollKey(agent);
        const isSameWorkspaceScrollSurface =
          containerIsWorkspace
          && workspaceScrollKey
          && lastRenderedWorkspaceScrollKey === workspaceScrollKey
          && !isNewWorkspaceSurface;
        if (containerIsWorkspace && lastRenderedWorkspaceScrollKey && !isSameWorkspaceScrollSurface) {
          appUiState.workspaceSurfaceScrollCache.set(lastRenderedWorkspaceScrollKey, domRefs.container.scrollTop || 0);
        }
        const savedWsScrollTop = isSameWorkspaceScrollSurface
          ? domRefs.container.scrollTop
          : (workspaceScrollKey ? (appUiState.workspaceSurfaceScrollCache.get(workspaceScrollKey) || 0) : 0);
        const prevScrollBehavior = domRefs.container.style.scrollBehavior;
        runWithSuppressedChatViewportObservers(() => {
          domRefs.container.style.scrollBehavior = 'auto';
          domRefs.container.style.visibility = 'hidden';
          domRefs.container.innerHTML = newHtml;
        }, 220);
        setLastRenderedWorkspaceHtml(newHtml);
        setLastRenderedWorkspaceScrollKey(workspaceScrollKey);
        // 采纳本轮投影记录为会话快照（工单 002）：新容器与本轮投影一一对应，
        // 就地更新裁决从此描述容器现状。
        adoptPhHomeRenderRecord();
        restoreWorkspaceSurfaceAfterMount(agent, workspaceScrollKey, savedWsScrollTop, prevScrollBehavior);
      }
    }
    updateProjectDocsetChrome(agent);
    updateChatContextBar(viewState);
    if (typeof updateChatProcessToggle === 'function') {
      updateChatProcessToggle();
    }
    updateFollowLatestButton();
    requestAnimationFrame(updateAssemblySideRailPosition);
    return;
  }

  // Keep lastRenderedWorkspaceHtml intact so returning from chat to workspace
  // can skip re-render if workspace data hasn't changed.
  if (viewState.messages.length === 0) {
    renderChatEmptyState();
    updateProjectDocsetChrome(agent);
    updateChatContextBar(viewState);
    if (typeof updateChatProcessToggle === 'function') {
      updateChatProcessToggle();
    }
    updateFollowLatestButton();
    return;
  }

  render(viewState.messages);
  updateChatContextBar(viewState);
  updateProjectDocsetChrome(agent);
  if (typeof updateChatProcessToggle === 'function') {
    updateChatProcessToggle();
  }
  requestAnimationFrame(updateAssemblySideRailPosition);
}

// --- chat-viewport functions extracted to modules/chat-viewport.js ---
//     updateAssemblySideRailPosition

export function resetRuntimeBackedSurfaceState(options = {}) {
  // patch 写入即声明（工单 037）：inputRequests 清空自动触发输入面渲染。
  applySessionViewPatch({
    messages: [],
    inputRequests: [],
    hookInspector: { lifecycleOrder: [], features: [], hooks: [] },
    overview: getEmptyOverviewSnapshot(),
    todoPlan: getEmptyTodoPlan(),
  });
  window.setCurrentLogs([]);
  // 传 null（而非 {}）：updateNotificationStatus 只对 falsy 入参清空
  // _lastCallFinishTime，空对象会让上一个会话的"X 秒前"胶囊残留。
  window.updateNotificationStatus(null);
  // keepWorkspaceRenderCache：selectWorkspaceSurface 用。工作空间表面 HTML 是
  // agent + 浏览 scope + 数据的纯投影，去重条件（HTML 相同且容器已是工作空间
  // 表面）天然精确——同目标重入 HTML 相同被拦截（0 次原样重建），跨目标切换
  // HTML 必然不同自然放行。无条件清缓存只会制造一次逐字节相同的整块重建。
  if (!options?.keepWorkspaceRenderCache) setLastRenderedWorkspaceHtml('');
  setLastRenderedChatSig('');
  clearChatLoadingSession();
  setCurrentWorkspaceArtifactDetail(null);
  setCurrentWorkspaceDocsetDetail(null);
  setCurrentProjectDocsetOpen(false);
  setCurrentProjectRequirementEdit(null);
  setCurrentProjectDocsetPage('requirement');
  window.resetUserCollapseStateForContext();
  updateProjectDocsetChrome(window.getCurrentAgentRecord());
}

function renderWorkspaceTabs(agent = window.getCurrentAgentRecord()) {
  if (!domRefs.workspaceTabsBar) return;
  if (window.isTablessHostSurface(agent)) {
    domRefs.workspaceTabsBar.classList.add('hidden');
    domRefs.workspaceTabsBar.innerHTML = '';
    return;
  }
  const tabs = getUnitTabs(agent);
  if (tabs.length <= 1) {
    domRefs.workspaceTabsBar.classList.add('hidden');
    domRefs.workspaceTabsBar.innerHTML = '';
    return;
  }

  const activeMode = ensureUnitMode(agent) || 'home';
  const canOpenChat = canEnterWorkspaceChat(agent);
  domRefs.workspaceTabsBar.classList.remove('hidden');
  domRefs.workspaceTabsBar.innerHTML = tabs.map((tab) => (
    '<button class="workspace-tab' + (tab.id === activeMode ? ' active' : '') + '" type="button" data-workspace-action="' + escapeHtml(JSON.stringify(
      tab.action || (tab.id === 'chat'
        ? { type: 'show_chat' }
        : (tab.id === 'home'
          ? { type: 'show_home' }
          : { type: 'show_workspace_tab', tab: tab.id }))
    )) + '" data-action="wsBlocks.workspaceAction"' + (tab.id === 'chat' && !canOpenChat ? ' disabled' : '') + '>' +
    escapeHtml(getUnitTabLabel(tab)) +
    '</button>'
  )).join('');
}

// --- chat-viewport functions extracted to modules/chat-viewport.js ---
//     getToggleButtonLabel, isNearBottom, updateFollowLatestButton, markManualScrollIntent,
//     getChatViewportMetrics, getChatViewportBottomTop, setChatViewportTop,
//     lockChatViewportToBottomNow, suppressChatViewportObservers, resumeChatViewportObservers,
//     shouldIgnoreChatViewportObserverEvent, runWithSuppressedChatViewportObservers,
//     cancelFollowLatestAnimation, startFollowLatestAnimation, ensureChatViewportObservers,
//     interruptFollowLatest, registerManualScrollIntent, hasRecentManualScrollIntent,
//     beginFollowLatestCooldown, isFollowLatestCooldownActive,
//     beginFollowLatestEntryWindow, isFollowLatestEntryWindowActive,
//     cancelChatScrollSettlement, notifyChatViewportMutation

// 域 E env 操作 + onclick handlers (captureAssemblyFieldFocus ~ window.toggleAssemblyStage) -> modules/assembly-data.js

// --- chat-viewport functions extracted to modules/chat-viewport.js ---
//     scrollToLatest, setFollowLatest, scheduleFollowLatestSettlePass,
//     requestFollowLatest, scheduleScrollToLatest, scheduleScrollToLatestWithVersion

// --- overview-data functions extracted to modules/overview-data.js ---
//     shortenSourcePath, FULL_HOOK_LIFECYCLE_ORDER, getHookInspectorSignature,
//     getEmptyOverviewSnapshot, normalizeRuntimeSnapshot, normalizeOverviewSnapshot,
//     getOverviewSignature, normalizeHookInspector, setCurrentHookInspector,
//     setCurrentOverviewSnapshot, setCurrentLogs

// --- Todo Plan functions extracted to modules/todo-plan.js ---
//     getEmptyTodoPlan, normalizeTodoPlan, setCurrentTodoPlan,
//     updatePlanBadge, renderPlanTask, renderPlanPanel, sendTodoControl


// ── Feature Panels 注册 ──────────────────────────────────────────
// 唯一注册表是 ClawPanels（claw-host）；渲染寻址（debug-panel-host 的
// renderFeaturePanel）与可见性过滤（renderCurrentMainView）都从它读，
// 不维护平行清单。中央注册块与 resources-viewer 经此包装器注册。

export function registerFeaturePanel(panelId, panel) {
  return window.ClawPanels.register(panelId, panel);
}

let _filesPanelMountId = 0;
const _filesPanelMounts = new WeakMap();
registerFeaturePanel('files', {
  when: { agentIds: ['programming-helper'], surfaces: ['chat'] },
  // ADR-0059：对话级、可固定——被固定的对话各留一个实例（接续不重挂），
  // 当前对话跟随（面板内部页签见 files-scenes.js）
  binding: { level: 'conversation', pin: true },
  opens: ['file'],
  onNavigate(host, request) { _filesPanelMounts.get(host)?.navigate(request); },
  title: () => '文件',
  label: { zh: '文件', en: 'Files' },
  description: { zh: '浏览当前会话工作目录', en: 'Browse the current session directory' },
  icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path></svg>',
  order: 5,
  scenes: filesSceneCapability,
  mountBody(host, context = {}) {
    let active = true;
    let sceneContext = context;
    let unmountReact = null;
    const token = ++_filesPanelMountId;
    host.dataset.filesMountToken = String(token);
    host.classList.add('wf-full-bleed');
    host.innerHTML = '<div style="display:flex;width:100%;height:100%;align-items:center;justify-content:center"><span class="chat-loading-spinner" role="status" aria-label="正在加载文件面板"></span></div>';
    const panelUrl = window.__PROTOCLAW_APP_URL__?.('/src/react-panels-dist/workspace-files/index.js') || '/src/react-panels-dist/workspace-files/index.js';
    import(panelUrl).then(module => {
      if (!active || host.dataset.filesMountToken !== String(token)) return;
      unmountReact = module.mount(host, sceneContext);
    }).catch(error => {
      if (!active || host.dataset.filesMountToken !== String(token)) return;
      console.error('[panel:files] load failed', error);
      host.innerHTML = '<div class="wf-empty wf-error">文件面板加载失败，请刷新页面重试</div>';
    });
    _filesPanelMounts.set(host, {
      activate: (nextContext) => {
        if (!active) return;
        sceneContext = nextContext;
        host.dispatchEvent(new CustomEvent('claw:files-scene-context', { detail: sceneContext }));
      },
      navigate: (request) => { if (active) host.dispatchEvent(new CustomEvent('claw:files-navigate', { detail: request })); },
      unmount: () => {
        active = false;
        unmountReact?.();
        unmountReact = null;
        delete host.dataset.filesMountToken;
        host.classList.remove('wf-full-bleed');
        _filesPanelMounts.delete(host);
        _filesPanelMountId += 1;
      },
    });
  },
  onContextUpdate(host, context) {
    _filesPanelMounts.get(host)?.activate(context);
  },
  unmountBody(host) { _filesPanelMounts.get(host)?.unmount(); },
});

registerFeaturePanel('workspace', {
  when: { surfaces: ['chat'] },
  title: () => t('panel_structure'),
  label: { zh: '文件结构', en: 'Structure' },
  description: { zh: '项目文件树', en: 'Project file tree' },
  render: () => renderStructurePanel(),
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <rect x="3" y="4" width="18" height="16" rx="2"></rect> <path d="M9 4v16"></path> </svg>',
  });
registerFeaturePanel('plan', {
  when: { surfaces: ['chat'] },
  title: () => t('panel_plan'),
  label: { zh: '计划', en: 'Plan' },
  description: { zh: '任务与计划列表', en: 'Tasks and plan list' },
  render: () => renderPlanPanel(),
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <path d="M8 6h13"></path> <path d="M8 12h13"></path> <path d="M8 18h13"></path> <path d="m3 6 1 1 2-2"></path> <path d="m3 12 1 1 2-2"></path> <path d="m3 18 1 1 2-2"></path> </svg>',
    order: 10,
    badge: true,
  });
registerFeaturePanel('monitor', {
  when: { surfaces: ['chat'] },
  title: () => t('panel_monitor'),
  label: { zh: '监控', en: 'Monitor' },
  description: { zh: '运行状态监控', en: 'Runtime status monitor' },
  render: () => renderMonitorPanel(),
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <path d="M4 19h16"></path> <path d="M7 16V9"></path> <path d="M12 16V5"></path> <path d="M17 16v-4"></path> </svg>',
  });
registerFeaturePanel('hooks', {
  when: { surfaces: ['chat'] },
  title: () => t('panel_features'),
  label: { zh: '功能', en: 'Features' },
  description: { zh: 'Feature 功能面板', en: 'Feature panel' },
  render: () => renderFeaturesPanel(),
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <path d="M8 7a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z"></path> <path d="M22 7a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z"></path> <path d="M15 17a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z"></path> <path d="M8 7h8"></path> <path d="M11 10v4"></path> </svg>',
    order: 60,
  });
registerFeaturePanel('inspector', {
  when: { surfaces: ['chat'] },
  title: () => t('panel_reverse_hooks'),
  label: { zh: '反向钩子', en: 'Reverse Hooks' },
  description: { zh: 'Hook 检查器', en: 'Hook inspector' },
  render: () => renderReverseHooksPanel(),
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <circle cx="11" cy="11" r="6"></circle> <path d="m20 20-3.5-3.5"></path> </svg>',
    order: 70,
  });
registerFeaturePanel('logs', {
  when: { surfaces: ['chat'] },
  title: () => t('panel_logs'),
  label: { zh: '日志', en: 'Logs' },
  description: { zh: '运行日志', en: 'Runtime logs' },
  render: () => renderLogsPanel(),
  // 打开即拉取日志（生命周期经注册表元数据分发，ADR-0044 P2）
  onOpen: () => { loadLogs(true).catch((error) => console.error('Failed to load logs:', error)); },
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <path d="M4 19h16"></path> <path d="M7 15h3"></path> <path d="M7 11h10"></path> <path d="M7 7h7"></path> </svg>',
    order: 80,
  });
registerFeaturePanel('preflight', {
  when: { surfaces: ['chat'] },
  title: () => '装配预检',
  label: { zh: '装配预检', en: 'Preflight' },
  render: () => renderPreflightPanel(),
});
registerFeaturePanel('mcp', {
  when: { surfaces: ['chat'] },
  title: () => t('panel_mcp'),
  label: { zh: 'MCP', en: 'MCP' },
  description: { zh: 'MCP 服务端', en: 'MCP servers' },
  render: () => renderMcpPanel(),
  // 打开即拉取 MCP 状态
  onOpen: () => { loadMcpInfo(true).catch((error) => console.error('Failed to load MCP info:', error)); },
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <rect x="3" y="5" width="18" height="14" rx="3"></rect> <path d="M7 12h4"></path> <path d="M13 12h4"></path> <path d="M12 9v6"></path> </svg>',
  });
registerFeaturePanel('settings', {
  title: () => '群聊设置',
  when: { agentIds: ['work-group'] },
  label: { zh: '群聊设置', en: 'Group Settings' },
  render: () => window._wgGetSettingsHtml ? window._wgGetSettingsHtml() : '<div class="feature-panel-empty"><div>加载中...</div></div>',
  // 首次打开加载异步数据；_wgSettingsInit 由 wg 模块后加载定义，保持晚绑定
  onOpen: () => { if (typeof window._wgSettingsInit === 'function') window._wgSettingsInit(); },
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <circle cx="12" cy="12" r="3"></circle> <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path> </svg>',
  });
  registerFeaturePanel('threads', {
    title: () => '工作线程',
    when: { agentIds: ['work-group'] },
    label: { zh: '工作线程', en: 'Work Threads' },
    // 全幅面板（容器无留白契约）：线程看板自带边距设计，不吃内容层 padding
    fullBleed: true,
    render: () => window._wgGetThreadsHtml ? window._wgGetThreadsHtml() : '<div class="feature-panel-empty"><div>加载中...</div></div>',
    // 首次打开拉取数据；_wgThreadsInit 由 wg 模块后加载定义，保持晚绑定
    onOpen: () => { if (typeof window._wgThreadsInit === 'function') window._wgThreadsInit(); },
    icon: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"> <path d="M3 3v18h18"></path> <rect x="7" y="6" width="3" height="3" rx="0.5"></rect> <rect x="7" y="13" width="3" height="3" rx="0.5"></rect> <path d="M8.5 9v4"></path> <rect x="14" y="4" width="3" height="3" rx="0.5"></rect> <rect x="14" y="15" width="3" height="3" rx="0.5"></rect> <path d="M15.5 7v8"></path> </svg>',
  });

// Sidebar Toggle + narrow-width drawer backdrop
let _sidebarBackdrop = null;
function _ensureSidebarBackdrop() {
  if (_sidebarBackdrop) return _sidebarBackdrop;
  _sidebarBackdrop = document.createElement('div');
  _sidebarBackdrop.className = 'sidebar-backdrop';
  _sidebarBackdrop.addEventListener('click', () => {
    domRefs.sidebar.classList.add('collapsed');
    _updateSidebarBackdrop();
  });
  document.body.insertBefore(_sidebarBackdrop, document.querySelector('.main-content'));
  return _sidebarBackdrop;
}
export function _isNarrowScreen() { return window.innerWidth <= 860; }
function _updateSidebarBackdrop() {
  if (!_sidebarBackdrop) return;
  const show = _isNarrowScreen() && !domRefs.sidebar.classList.contains('collapsed');
  _sidebarBackdrop.classList.toggle('visible', show);
}
domRefs.sidebarToggle.addEventListener('click', () => {
  domRefs.sidebar.classList.toggle('collapsed');
  if (_isNarrowScreen()) {
    _ensureSidebarBackdrop();
    _updateSidebarBackdrop();
  }
  // 展开左栏可能挤压中央区：与 resize 链路同一级联，代价由右栏承担
  // （keepSidebarOpen 避免刚展开的左栏被级联第 1 步立即收回）
  if (!domRefs.sidebar.classList.contains('collapsed')) {
    ensureCentralMinWidth({ keepSidebarOpen: true });
  }
});
let _centralAdaptRaf = 0;
// 抽屉模式（≤860px，含 DPI/缩放导致的 CSS 视口收窄）下 sidebar 是浮层，
// 残留的展开态会盖住中央区——遮挡与中央区最小宽度同级，是第一优先级。
// 宽→窄跨入瞬间自动收起；窄屏内用户主动点汉堡展开不受 resize 干扰。
let _lastNarrowScreen = _isNarrowScreen();
if (_lastNarrowScreen && !domRefs.sidebar.classList.contains('collapsed')) {
  domRefs.sidebar.classList.add('collapsed');
}
window.addEventListener('resize', () => {
  const narrow = _isNarrowScreen();
  if (!narrow) {
    // Wide screen: hide backdrop, ensure sidebar visible
    if (_sidebarBackdrop) _sidebarBackdrop.classList.remove('visible');
  } else {
    if (!_lastNarrowScreen && !domRefs.sidebar.classList.contains('collapsed')) {
      domRefs.sidebar.classList.add('collapsed');
    }
    _updateSidebarBackdrop();
  }
  _lastNarrowScreen = narrow;
  // 中央区宽度级联适配（rAF 节流）。窗口 resize 的逐帧 reflow 漂移不锚定
  // （见 ensureCentralMinWidth 注释）；仅在级联动作实际发生时锚定一次。
  if (!_centralAdaptRaf) {
    _centralAdaptRaf = requestAnimationFrame(() => {
      _centralAdaptRaf = 0;
      ensureCentralMinWidth();
    });
  }
});

/* ── 中央区宽度级联适配 ──
   布局：sidebar(--sidebar-width) + resizer(4) + main-content(flex:1)
        + feature-panel(--feature-panel-width) + rail(56)。
   三栏全程 flex 平铺（panel ≤1100px 浮层断点已移除，避免中央区被面板
   盖住）；≤860px 时 sidebar 转抽屉不占布局宽度。空间不足时级联顺序：
   1) 优先收起左栏（复用 sidebar.collapsed 链路）
   2) 仍不足 → 右栏自动收窄（复用 --feature-panel-width 链路，下限与
      手动拖动一致），并同步 featurePanelWidth 全局变量
   3) 仍不足 → 收起右栏（复用 activeFeaturePanel=null + renderFeaturePanel）
   面板/侧栏宽度均无 transition，动作为同步突变；触发处负责滚动锚定。 */
export const CENTRAL_MIN_WIDTH = 480;
const SIDEBAR_MIN_WIDTH = 200;
export const SIDEBAR_MAX_WIDTH = 480;

export function _getSidebarOccupiedWidth() {
  if (domRefs.sidebar.classList.contains('collapsed')) return 0;
  if (_isNarrowScreen()) return 0;
  const w = parseInt(document.documentElement.style.getPropertyValue('--sidebar-width'), 10) || 280;
  return w + 4; // + sidebar-resizer
}

export function _getPanelOccupiedWidth() {
  if (!domRefs.featurePanel.classList.contains('open')) return 0;
  return getFeaturePanelWidth();
}

function _centralAvailableWidth() {
  return window.innerWidth - _getSidebarOccupiedWidth() - _getPanelOccupiedWidth() - 56;
}

/** 中央区保底 CENTRAL_MIN_WIDTH 前提下的分割条拖动上限：手动加宽任一侧栏
 *  都不允许把中央区挤到下限以下——与 resize 级联 _cascadeCentralWidth 同一
 *  约束，布局合法态只有一种定义（窗口突变与手动拖动闭环）。
 *  60 = sidebar-resizer(4) + rail(56)。 */
export function _sidebarDragCeiling() {
  if (_isNarrowScreen()) return SIDEBAR_MAX_WIDTH; // 抽屉模式左栏不占布局宽度
  return window.innerWidth - _getPanelOccupiedWidth() - 60 - CENTRAL_MIN_WIDTH;
}

export function _panelDragCeiling() {
  return window.innerWidth - _getSidebarOccupiedWidth() - 56 - CENTRAL_MIN_WIDTH;
}

/** 纯适配动作（不做滚动锚定），供 resize 包装与 panel 打开链路共用。
 *  keepSidebarOpen：左栏刚被用户主动展开时置真——此时收起左栏等于展开
 *  无效，级联跳过第 1 步，空间代价由右栏承担（收窄到下限、再收起）。
 *  @returns {boolean} 是否实际发生了级联动作（收侧栏/收窄面板/收面板） */
export function _cascadeCentralWidth({ keepSidebarOpen = false } = {}) {
  let changed = false;
  let central = _centralAvailableWidth();
  if (central >= CENTRAL_MIN_WIDTH) return changed;

  // 1) 收起左栏
  if (central < CENTRAL_MIN_WIDTH
      && !keepSidebarOpen
      && !domRefs.sidebar.classList.contains('collapsed') && !_isNarrowScreen()) {
    domRefs.sidebar.classList.add('collapsed');
    _updateSidebarBackdrop();
    changed = true;
    central = _centralAvailableWidth();
  }

  // 2) 右栏自动收窄（下限与手动拖动一致）
  if (central < CENTRAL_MIN_WIDTH && _getPanelOccupiedWidth() > 0) {
    const minWidth = window.innerWidth <= 1100 ? 300 : 400;
    const nextWidth = Math.max(minWidth, getFeaturePanelWidth() - (CENTRAL_MIN_WIDTH - central));
    if (nextWidth !== getFeaturePanelWidth()) {
      setFeaturePanelWidth(nextWidth);
      domRefs.featurePanel.style.setProperty('--feature-panel-width', nextWidth + 'px');
      changed = true;
    }
    central = _centralAvailableWidth();
  }

  // 3) 收起右栏（极窄窗口 + 右栏已到下限时可达）
  if (central < CENTRAL_MIN_WIDTH && domRefs.featurePanel.classList.contains('open')) {
    setActiveFeaturePanel(null);
    renderFeaturePanel();
    changed = true;
  }
  return changed;
}

/**
 * 中央区宽度适配 + 滚动锚定。
 * 仅在级联动作实际发生（大幅宽度突变）时锚定一次校正阅读位置；窗口
 * resize 引起的逐帧 reflow 漂移不做锚定——跨 rAF 的锚定写入每帧产生
 * 一帧相位差，是窗口缩到内容列实际收缩后的抖动来源（分割条拖动同理，
 * 见 featurePanelResizer）。reflow 漂移由自然行为保持：scrollTop 不变，
 * 视口顶部内容钉住。
 */
function ensureCentralMinWidth(opts) {
  if (_centralAvailableWidth() >= CENTRAL_MIN_WIDTH) return;

  // 宽度突变前捕获滚动位置；配合 applyChatViewportAnchor 保持阅读位置
  const anchor = (typeof captureChatViewportAnchor === 'function')
    ? captureChatViewportAnchor() : null;
  let suppressApplied = false;
  if (anchor && typeof suppressChatViewportObservers === 'function') {
    suppressChatViewportObservers(500);
    suppressApplied = true;
  }

  const cascadeChanged = _cascadeCentralWidth(opts);

  if (!cascadeChanged) {
    if (suppressApplied && typeof resumeChatViewportObservers === 'function') {
      resumeChatViewportObservers();
    }
    return;
  }
  if (!anchor) return;
  requestAnimationFrame(() => {
    if (typeof applyChatViewportAnchor === 'function') applyChatViewportAnchor(anchor);
    if (suppressApplied && typeof resumeChatViewportObservers === 'function') {
      resumeChatViewportObservers();
    }
    if (anchor.mode === 'follow' && typeof scheduleFollowLatestSettlePass === 'function') {
      scheduleFollowLatestSettlePass();
    }
  });
}

// Sidebar Resize
(function initSidebarResizer() {
  // 收回区硬下限：保证"松开以收起面板"提示单行显示，不被挤压换行（与右侧面板一致）
  const SIDEBAR_COLLAPSE_FLOOR = 180;
  const STORAGE_KEY = 'agentdev-sidebar-width';

  // Restore saved width
  try {
    const saved = parseInt(localStorage.getItem(STORAGE_KEY));
    if (saved >= SIDEBAR_MIN_WIDTH && saved <= SIDEBAR_MAX_WIDTH) {
      document.documentElement.style.setProperty('--sidebar-width', saved + 'px');
    }
  } catch (_) { /* ignore */ }

  domRefs.sidebarResizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    domRefs.sidebarResizer.classList.add('dragging');
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';

    // 收回区提示文案随当前语言刷新（提示仅在拖拽期间可见）
    if (domRefs.sidebarCollapseHint) {
      domRefs.sidebarCollapseHint.querySelector('.sidebar-collapse-hint-title').textContent = t('panel_collapse_hint_title');
    }

    // 记录拖拽开始时的正常宽度：松手收起后恢复，避免重新展开时宽度异常
    let lastStableWidth = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH,
      parseInt(getComputedStyle(domRefs.sidebar).width) || 280));
    let shouldCollapse = false;
    let inCollapseZone = false;

    const handleMouseMove = (ev) => {
      const enterThreshold = SIDEBAR_MIN_WIDTH - 60;
      const exitThreshold = SIDEBAR_MIN_WIDTH - 10;

      // Hysteresis: 用不同阈值进出收回区，避免边界抖动（与右侧面板机制一致）
      if (!inCollapseZone && ev.clientX < enterThreshold) {
        inCollapseZone = true;
      } else if (inCollapseZone && ev.clientX > exitThreshold) {
        inCollapseZone = false;
      }

      if (inCollapseZone) {
        shouldCollapse = true;
        domRefs.sidebar.classList.add('drag-collapsing');
        document.documentElement.style.setProperty('--sidebar-width',
          Math.max(ev.clientX, SIDEBAR_COLLAPSE_FLOOR) + 'px');
      } else {
        shouldCollapse = false;
        domRefs.sidebar.classList.remove('drag-collapsing');
        // 上限同时受 SIDEBAR_MAX_WIDTH 与中央区最小宽度约束：左栏加宽
        // 不可把中央区挤到 480px 以下（与 resize 级联同一约束）
        const w = Math.max(SIDEBAR_MIN_WIDTH,
          Math.min(SIDEBAR_MAX_WIDTH, ev.clientX, _sidebarDragCeiling()));
        lastStableWidth = w;
        document.documentElement.style.setProperty('--sidebar-width', w + 'px');
      }
    };

    const handleMouseUp = () => {
      domRefs.sidebarResizer.classList.remove('dragging');
      domRefs.sidebar.classList.remove('drag-collapsing');
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      if (shouldCollapse) {
        domRefs.sidebar.classList.add('collapsed');
        _updateSidebarBackdrop();
      }
      // 无论是否收起，宽度都回到最后一个正常值并持久化（收起时恢复，未收起时保持当前值）
      document.documentElement.style.setProperty('--sidebar-width', lastStableWidth + 'px');
      try { localStorage.setItem(STORAGE_KEY, lastStableWidth + 'px'); } catch (_) { /* ignore */ }
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('mouseup', handleMouseUp);
    };

    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('mouseup', handleMouseUp);
  });
})();

// [Phase 2d-1] Markdown / 数学公式渲染 → modules/markdown-utils.js

// [Phase 2f-2] renderFeaturePanel / toggleFeaturePanel → modules/debug-panels.js

let _logSearchRenderTimer = 0;
export function updateLogFilter(key, value) {
  debugPanel.logFilters[key] = value;
  if (key === 'search') {
    // 搜索输入防抖：避免每个键程触发整列表重渲染
    clearTimeout(_logSearchRenderTimer);
    _logSearchRenderTimer = setTimeout(() => {
      _logSearchRenderTimer = 0;
      renderFeaturePanel();
    }, 180);
    return;
  }
  renderFeaturePanel();
}

// [工作项 D] 装配预检面板定义在 modules/debug-preflight.js（P2 已转 ESM）：
// renderPreflightPanel 经 KernelState 桥服务上面的面板注册闭包；loadPreflight
// 为零消费模块私有实现（预检取数由面板渲染路径自身触发），此处不发布、不转调。

// Domain P (context-menu functions) → modules/context-menu.js

// 面板按钮由 debug-panel-host 的 syncRailButtons 生成并在创建时绑定 click
// （ADR-0044 P2b）；此处不再集中绑定。

// 主题 / 语言两个静态按钮的 click 监听已随 theme-lang 迁进
// modules/i18n-environment-state.js，由 boot.js 在首屏渲染后经
// bindStaticToggleButtons() 绑定（早期窗口 = 无监听、点击无效果）。

// Settings flyout menu — click gear to toggle, click item to act + close
const settingsFlyout = document.getElementById('settings-flyout-menu');

domRefs.settingsToggle.addEventListener('click', (e) => {
  e.stopPropagation();
  settingsFlyout.classList.toggle('open');
});

document.getElementById('settings-flyout-config').addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  // 桥接期：定义于 auth-client（访问保护设置面）。不具名 import——该模块求值期
  // 要求 action 分发器与桥存储就位，静态边会把装载期副作用铺进主视图域整张图。
  if (typeof window.closeAuthSettings === 'function') window.closeAuthSettings();
  window.ClawFW.settingsTab = 'overview';
  if (window.ClawFW.settingsOpen) {
    renderSettingsOverlay();
  } else {
    openSettings();
  }
});

document.getElementById('settings-flyout-auth')?.addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (typeof window.closeSettings === 'function' && window.ClawFW?.settingsOpen) window.closeSettings();
  if (typeof window.openAuthSettings === 'function') {
    window.openAuthSettings();
  }
});

document.getElementById('settings-flyout-plugins')?.addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (typeof window.clawOpenPluginManager === 'function') {
    window.clawOpenPluginManager();
  }
});

document.getElementById('settings-flyout-workspace')?.addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (typeof window.closeSettings === 'function' && window.ClawFW?.settingsOpen) window.closeSettings();
  if (typeof window.openWorkspaceSettings === 'function') {
    window.openWorkspaceSettings();
  }
});

document.getElementById('settings-flyout-proxy')?.addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (typeof openProxySettings === 'function') {
    openProxySettings();
  }
});

document.getElementById('settings-flyout-remote')?.addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (typeof openRemoteClawSettings === 'function') {
    openRemoteClawSettings();
  }
});

document.getElementById('settings-flyout-remote-servers')?.addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (typeof openRemoteConnectionsManager === 'function') {
    openRemoteConnectionsManager();
  }
});

document.getElementById('settings-flyout-usage').addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (typeof openUsageInfo === 'function') {
    openUsageInfo();
  }
});

document.getElementById('settings-flyout-mcp-gateway')?.addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (typeof openMcpGateway === 'function') {
    openMcpGateway();
  }
});

document.getElementById('settings-flyout-exit').addEventListener('click', () => {
  settingsFlyout.classList.remove('open');
  if (!confirm(getCurrentLanguage() === 'zh' ? '确定要退出程序吗？' : 'Are you sure you want to quit?')) return;
  fetch('/protoclaw/shutdown', { method: 'POST' }).catch(e => console.warn(e));
});

domRefs.featurePanelResizer.addEventListener('mousedown', (event) => {
  if (!domRefs.featurePanel.classList.contains('open')) return;

  event.preventDefault();

  // 收回区提示文案随当前语言刷新（提示仅在拖拽期间可见）
  if (domRefs.featurePanelCollapseHint) {
    domRefs.featurePanelCollapseHint.querySelector('.feature-panel-collapse-hint-title').textContent = t('panel_collapse_hint_title');
  }

  // ── 拖动期间滚动位置策略 ──
  // 拖动中不做每帧行级锚定：锚定只能钉住单行，锚定行上方行高逐帧变化时
  // scrollTop 每帧跳 ±一行高，视口其余内容随之换血——这是残余闪抖的来源。
  // 业界做法（VS Code 拖分割条）：拖动期间不写 scrollTop，视口顶部内容
  // 自然钉住，reflow 以平滑阶梯式进行；松手时一次性锚定校正阅读位置。
  // 拖动期间抑制 viewport observers（settlement 的 preserveTop 会被动写
  // scrollTop）；冻结 tool windowing（suppress 管不到它的 scroll 监听链）：
  // reveal 补偿 / settle 折叠会再写 scrollTop，形成抖动循环。
  if (typeof freezeProcessWindowing === 'function') freezeProcessWindowing();
  const _anchor = (typeof captureChatViewportAnchor === 'function')
    ? captureChatViewportAnchor() : null;
  // reflow 漂移不触发 scroll 事件（scrollTop 未被写入），因此拖动中任何
  // scroll 事件都意味着用户主动滚动（wheel/触摸板），松手时放弃锚定校正。
  let _userScrolledDuringDrag = false;
  const _markUserScroll = () => { _userScrolledDuringDrag = true; };
  domRefs.container.addEventListener('scroll', _markUserScroll, { passive: true });
  let _suppressApplied = false;
  if (_anchor && typeof suppressChatViewportObservers === 'function') {
    suppressChatViewportObservers(120000);
    _suppressApplied = true;
  }

  let shouldCollapse = false;
  let inCollapseZone = false;
  let _pendingClientX = null;
  let _dragRaf = 0;

  const _dragFrame = () => {
    _dragRaf = 0;
    if (_pendingClientX == null) return;
    const clientX = _pendingClientX;
    _pendingClientX = null;

    // 1) 宽度 + collapse 判定（写样式，标记 layout dirty）
    const nextWidth = window.innerWidth - clientX - 56;
    const minWidth = window.innerWidth <= 1100 ? 300 : 400;
    const enterThreshold = minWidth - 60;
    const exitThreshold = minWidth - 10;

    // Hysteresis: 用不同阈值进出收回区，避免边界抖动
    if (!inCollapseZone && nextWidth < enterThreshold) {
      inCollapseZone = true;
    } else if (inCollapseZone && nextWidth > exitThreshold) {
      inCollapseZone = false;
    }

    if (inCollapseZone) {
      shouldCollapse = true;
      domRefs.featurePanel.classList.add('drag-collapsing');
      // 硬下限：保证收回区提示文案单行显示，不被挤压换行
      domRefs.featurePanel.style.setProperty('--feature-panel-width', Math.max(nextWidth, 180) + 'px');
    } else {
      shouldCollapse = false;
      domRefs.featurePanel.classList.remove('drag-collapsing');
      // 上限同时受 750 与中央区最小宽度约束：右栏加宽不可把中央区挤到
      // 480px 以下（与 resize 级联同一约束，见 CENTRAL_MIN_WIDTH）
      const ceiling = window.innerWidth - _getSidebarOccupiedWidth() - 56 - CENTRAL_MIN_WIDTH;
      setFeaturePanelWidth(Math.max(minWidth, Math.min(750, nextWidth, ceiling)));
      domRefs.featurePanel.style.setProperty('--feature-panel-width', getFeaturePanelWidth() + 'px');
    }

    // 不做每帧滚动补偿（见 mousedown 注释）：保持 scrollTop 不变，视口
    // 顶部内容自然钉住，阅读位置的校正推迟到松手时一次完成。
  };

  const handleMouseMove = (moveEvent) => {
    // 只记录目标位置，实际改动统一交给 rAF，避免与读位置产生相位差
    _pendingClientX = moveEvent.clientX;
    if (!_dragRaf) _dragRaf = requestAnimationFrame(_dragFrame);
  };

  const handleMouseUp = () => {
    window.removeEventListener('mousemove', handleMouseMove);
    window.removeEventListener('mouseup', handleMouseUp);
    domRefs.container.removeEventListener('scroll', _markUserScroll);
    if (_dragRaf) { cancelAnimationFrame(_dragRaf); _dragRaf = 0; }
    domRefs.featurePanel.classList.remove('drag-collapsing');
    if (shouldCollapse) {
      setActiveFeaturePanel(null);
      renderFeaturePanel();
    }

    // 收尾统一在下一帧：宽度突变（含收回面板）先在本帧落定，下一帧一次
    // 性锚定阅读位置（用户拖动期间主动滚动过则放弃校正），再做 windowing
    // settle 与 observer 恢复——settle 的 fresh window 以最终位置为基准。
    requestAnimationFrame(() => {
      if (_anchor && !_userScrolledDuringDrag &&
          typeof applyChatViewportAnchor === 'function') {
        applyChatViewportAnchor(_anchor);
      }
      if (typeof unfreezeProcessWindowing === 'function') unfreezeProcessWindowing();
      if (_suppressApplied && typeof resumeChatViewportObservers === 'function') {
        resumeChatViewportObservers();
      }
      if (_anchor && _anchor.mode === 'follow' &&
          typeof scheduleFollowLatestSettlePass === 'function') {
        scheduleFollowLatestSettlePass();
      }
    });
  };

  window.addEventListener('mousemove', handleMouseMove);
  window.addEventListener('mouseup', handleMouseUp);
});

/* ── 面板宽度变化时切换 .narrow class，驱动 feature-grid 列数 ──
   判定量用 body 的 border-box 宽度：body 的 min-width 即
   --feature-panel-width，gBCR 宽度等于面板宽度，与拖拽下限（400 /
   窄屏 300）、默认 460、上限 750 同量纲可比。不能用 contentRect——
   它会被滚动条出现/消失挤压 ~17px，同一面板宽度下列数随内容多少
   翻转。阈值 450：默认 460 保持两列，面板收到 450 以下（覆盖整个
   拖拽下限区间）切单列。原阈值 380 在 contentRect 量纲下低于桌面
   拖拽下限 400，单列形态在稳定态不可达，只在濒临收起时一闪而过。 */
const _fpNarrowObserver = new ResizeObserver(() => {
  domRefs.featurePanelBody.classList.toggle('narrow',
    domRefs.featurePanelBody.getBoundingClientRect().width < 450);
});
_fpNarrowObserver.observe(domRefs.featurePanelBody);

/* ══════════════════════════════════════
   Generic ctx-menu system
   ══════════════════════════════════════ */

let _ctxTarget = null;

function escapeHtmlCtx(s) {
  const d = document.createElement('div');
  d.textContent = String(s);
  return d.innerHTML;
}

function renderCtxItems(items) {
  return items.map((item, i) => {
    if (item.type === 'separator') return '<div class="ctx-menu-sep"></div>';
    if (item.submenu) {
      const actionAttrs = item.action
        ? ' data-ctx-action="' + escapeHtmlCtx(item.action) + '" role="menuitem" tabindex="0"'
          + ' aria-haspopup="true" aria-expanded="false"'
        : '';
      return '<div class="ctx-menu-item has-submenu"' + actionAttrs + '>'
        + escapeHtmlCtx(item.label)
        + '<span class="ctx-menu-arrow">›</span>'
        + '<div class="ctx-sub">' + renderCtxItems(item.submenu) + '</div>'
        + '</div>';
    }
    const cls = ['ctx-menu-item'];
    if (item.danger) cls.push('danger');
    if (item.disabled) cls.push('disabled');
    return '<button class="' + cls.join(' ') + '" type="button" data-ctx-action="' + escapeHtmlCtx(item.action) + '">'
      + escapeHtmlCtx(item.label)
      + '</button>';
  }).join('');
}

export function showCtxMenu(x, y, items, target) {
  _ctxTarget = target;
  window._ctxTarget = target;
  domRefs.ctxMenu.innerHTML = renderCtxItems(items);
  domRefs.ctxMenu.classList.add('open');
  domRefs.ctxMenu.style.left = '0px';
  domRefs.ctxMenu.style.top = '0px';
  const rect = domRefs.ctxMenu.getBoundingClientRect();
  const margin = 8;
  const maxLeft = window.innerWidth - rect.width - margin;
  const maxTop = window.innerHeight - rect.height - margin;
  domRefs.ctxMenu.style.left = Math.max(margin, Math.min(x, maxLeft)) + 'px';
  domRefs.ctxMenu.style.top = Math.max(margin, Math.min(y, maxTop)) + 'px';

  // Flip submenus to the left when there's not enough space on the right
  const submenuWidth = 160;
  const placedRect = domRefs.ctxMenu.getBoundingClientRect();
  if (placedRect.right + submenuWidth > window.innerWidth - margin) {
    domRefs.ctxMenu.classList.add('flip-submenu');
  } else {
    domRefs.ctxMenu.classList.remove('flip-submenu');
  }
}

export function closeCtxMenu() {
  domRefs.ctxMenu.classList.remove('open');
  domRefs.ctxMenu.classList.remove('flip-submenu');
  domRefs.ctxMenu.innerHTML = '';
  _ctxTarget = null;
  window._ctxTarget = null;
}


// ── 内联事件收编（Phase C）：app-ui 模板的动作注册 ──────────────────────────
// 本文件是模板层，动作函数的定义域在 fw-config-panel.js（fw.* 簇，函数本体随
// fw-config-panel 批次收敛）与 assembly-actions.js / assembly-data.js /
// workspace-blocks.js / debug-overview.js（assembly.* 簇）。handler 一律经
// window 转调，不改变定义域归属。
// 草稿字段的 blur 提交（commitAssemblyDraftField 触发全量重渲染）走
// focusout 委托 + data-event 显式声明（协议守卫防未声明元素误触发，
// 与批 7 repoSearch 同型）；details 的 toggle 不冒泡，走 capture 委托。

window.ClawFW.actions.bindEventType('toggle', { capture: true });

window.ClawFW.actions.registerMany({
  'fw.switchSection': (el) => window.fwSwitchSection(el.dataset.section),
  'fw.openPromptEditor': () => window.fwOpenPromptEditor(),
  'fw.openProjectPicker': () => window.fwOpenProjectPicker(),
  'fw.backToList': () => window.fwBackToList(),
  'fw.createNewAgent': () => window.fwCreateNewAgent(),
  'fw.toggleFeature': (el) => window.fwToggleFeature(el.dataset.formId, el.dataset.token),
  'fw.setFeatureFilter': (el) => window.fwSetFeatureFilter(el.dataset.formId, el.dataset.filter),
  'fw.openFeatureImport': (el) => window.fwOpenFeatureImport(el.dataset.formId),
  'fw.openProjectDetail': (el) => window.fwOpenProjectDetail(el.dataset.agentId),
  'fw.resumeRun': (el) => window.fwResumeRun(el.dataset.agentId, el),
  'fw.launchConfig': (el) => window.fwLaunchConfig(el.dataset.agentId, el),
  'fw.featureSearch': (el, ev) => {
    if (ev.type === 'focusout') { window.fwCommitFeatureQuery(el.dataset.formId, el.value); return; }
    window.fwSetFeatureQuery(el.dataset.formId, el.value);
  },
  'assembly.draftField': (el, ev) => {
    const formId = el.dataset.formId;
    const field = el.dataset.field;
    if (ev.type === 'focusout') { window.commitAssemblyDraftField(formId, field, el.value); return; }
    if (ev.type === 'keydown') {
      if (ev.key === 'Enter') { ev.preventDefault(); window.commitAssemblyDraftField(formId, field, el.value); }
      return;
    }
    window.updateAssemblyDraftField(formId, field, el.value);
    if (ev.type === 'change') window.commitAssemblyDraftField(formId, field, el.value);
  },
  'assembly.setSourceFilter': (el) => window.commitAssemblyDraftField(el.dataset.formId, 'feature_source_filter', el.dataset.source),
  'assembly.promptPanelToggle': (el) => window.updateWorkspaceFormDraft(el.dataset.formId, 'advanced_prompt_open', el.open ? '1' : '0'),
  'assembly.chooseDirectory': (el) => window.chooseWorkspaceDirectory(el.dataset.formId, el.dataset.field),
  'assembly.toggleControlPanel': () => window.toggleAssemblyControlPanel(),
  'assembly.createEnvironment': () => window.createAssemblyEnvironment(),
  'assembly.toggleFeature': (el) => window.toggleWorkspaceSelection(el.dataset.formId, 'selected_features', el.dataset.token),
  'assembly.toggleStage': (el) => window.toggleAssemblyStage(el.dataset.formId, el.dataset.stage),
  'assembly.switchEditingTarget': (el) => window.switchAssemblyEditingTarget(el.dataset.targetId),
  'assembly.stopRuntime': (el) => {
    window.stopAssemblySessionRuntime(el.dataset.agentId);
    setTimeout(fwRerender, 200);
  },
  'assembly.setBundleFilter': (el) => window.setBundleFilter(el.dataset.formId, el.dataset.filter),
  'assembly.jumpStage': (el) => window.jumpAssemblyStage(el.dataset.stage),
  'assembly.applyPreset': (el) => window.applyAssemblyPreset(el.dataset.formId, el.dataset.preset),
  'assembly.launch': () => window.launchAssemblyInstance(),
  'assembly.ensureEnv': (el) => {
    window.createAssemblyEnvironment();
    setTimeout(fwRerender, Number(el.dataset.rerender) || 300);
  },
  'wsAction.showTab': (el) => window.runWorkspaceAction(JSON.stringify({ type: 'show_workspace_tab', tab: el.dataset.tab })),
  'assembly.setStage': (el) => window.updateWorkspaceFormDraft(el.dataset.formId, 'assembly_stage', el.dataset.stage),
  'assembly.openPackageDetails': (el) => window.openRepositoryPackageDetails(el.dataset.packageId),
});


// ── 桥接期兼容面（domain `app-ui`）─────────────────────────────────────
// 本文件迁 ESM 后，classic 消费方（app-main / app-core / claw-host / 悬置域
// wg-* · im-* · dispatch-* · home-dashboard · resources-viewer）与被仍 classic 的
// 文件晚绑定的 ESM 消费方（63 个文件的 renderCurrentMainView 等）都经这些桥键
// 取用；workspace-surface-host（导航宿主装配）在首调时经
// createWorkspaceSurfaceHost 键取用（静态环，见该文件头注）。
//
// 逐键消费面（grep public/ 核过）：
//   renderCurrentMainView              ← app-main / app-core / claw-host / 63 文件（classic + window）
//   resetRuntimeBackedSurfaceState     ← app-core / app-main（classic）+ agent-data-loader / workspace-actions
//   shouldRenderWorkspaceSurface       ← app-main（classic）+ chat-* / input-helpers / workspace-docset
//   isChatSurfaceActive                ← app-main（classic）+ chat-renderer / chat-viewport / 输入面
//   setPreferredUnitMode               ← app-main / claw-host（classic）+ 会话切换 / 装配动作
//   saveCurrentWorkspaceSurfaceScroll  ← app-main（classic）+ workspace-actions / session-readonly-view
//   getRuntimeAwareAgentRecord / Name  ← input-model-switcher 裸调、chat-context-bar / debug-overview（window）
//   upsertConnectedAgent               ← session-dialogs / session-mutation / trim-page / workspace-actions
//   refreshVisibleWorkspacePanelData   ← workspace-blocks + memo 插件
//   ensureUnitMode                     ← workspace-docset
//   renderWorkspaceSurface             ← ph-project-actions
//   syncAppChatInputSlot               ← app-chat-input / workspace-blocks
//   renderAssemblyWorkbenchStageFlow   ← workspace-blocks
//   renderFWList / renderFWDetail / renderFWFeatures ← fw-config-panel / model-preset-cache
//   renderWorkspaceBlock               ← 测试唯一消费（不上桥，命名导出）
//   registerFeaturePanel               ← debug-* 面板 + p2 面板批次入口 + resources-viewer（classic）
//   updateLogFilter                    ← app-core（classic）+ debug-logs
//   showCtxMenu / closeCtxMenu         ← ctx-menu-handlers / ph-session-list / sidebar-render / chat-scroll
//   _cascadeCentralWidth               ← debug-panel-host
//   createWorkspaceSurfaceHost         ← workspace-surface-host（首调惰性；静态环见该文件头注）
//
// 注销条件：上列消费方全部迁完并改具名 import 后，删除本段与逐键 defineKey、
// 下调 .kernel-bridge-baseline.json（同上列清单一一对应）。
const bridgeApi = {
  createWorkspaceSurfaceHost,
  renderCurrentMainView,
  resetRuntimeBackedSurfaceState,
  shouldRenderWorkspaceSurface,
  isChatSurfaceActive,
  setPreferredUnitMode,
  saveCurrentWorkspaceSurfaceScroll,
  getRuntimeAwareAgentRecord,
  getRuntimeAwareAgentName,
  upsertConnectedAgent,
  refreshVisibleWorkspacePanelData,
  ensureUnitMode,
  renderWorkspaceSurface,
  syncAppChatInputSlot,
  renderAssemblyWorkbenchStageFlow,
  renderFWList,
  renderFWDetail,
  renderFWFeatures,
  registerFeaturePanel,
  updateLogFilter,
  showCtxMenu,
  closeCtxMenu,
  _cascadeCentralWidth,
};
for (const [key, value] of Object.entries(bridgeApi)) {
  window.KernelState.defineKey('app-ui', key, value);
}
window.KernelState.claim('app-ui', {
  get: (key) => bridgeApi[key],
  set: (key, value) => { bridgeApi[key] = value; },
});
