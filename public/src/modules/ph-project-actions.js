/**
 * ph-project-actions.js — PH 项目操作 / Model Config
 * 从 app-main.js 拆出（Phase A-4）
 * 拆出日期：2026-07-03
 *
 * ESM 化：P2 W2-8（2026-11-17）。原位转换，动作语义与 DOM/请求顺序零变化。
 *
 * 依赖（ESM，装载顺序由 import 图确定）:
 *   - project-data：项目 / 目录视图查询、浏览目标读写、workspace state 与记录写入口
 *   - ph-settings：renderPhSettingsOverlay / _closePhFeatureEditor / phSettingsAgentId 写入口
 *   - ph-session-list：phSearchResetState / setPhSurfaceViewProjectId（surface 远程视图覆盖）
 *   - ph-session-move：phSessionMoveReset（互需对方入口，静态环已存在；两侧只在
 *     函数体内引用对方绑定，顶层无环内读取）
 *   - claw-select：enhance（模型槽 effort 下拉的增强）；input-model-switcher：getThinkingEffortOptions
 *   - model-preset-cache：getClawModelPresets / setClawModelPresets
 *   - sidebar-operations：mergeWorkspaceSessionSnapshots
 *   - render-entry-state：setLastRenderedWorkspaceHtml（渲染缓存失效）
 *   - toast-notify：ClawToast；dir-config-dialog：phOpenProjectConfig / phOpenDirConfig
 *   - i18n-environment-state：实时语言；markdown-utils：escapeHtml
 *   - p2-bootstrap-ph-session：phSessionUi.phSearchQuery / phSessionUi._phSearchTimer（owner 仍是 app-core）
 *
 * 仍 classic（调用时点显式 window 晚绑定，各域收敛时改 import）:
 *   - app-main / app-ui：getCurrentAgentRecord / renderCurrentMainView / renderWorkspaceSurface
 *   - app-core：invoke / getLogicalAgentId / isPhStyleWorkspaceAgent
 *   - ph-settings 域状态：ClawFW._coderModelPresets（owner 返修中，收敛后改 import）
 *
 * 时序（R1/R2/R4，逐条审计见批次报告）：首屏同步链 applyTheme/applyLanguage →
 * renderCurrentMainView 在 allAgents 为空时早退，classic 相零触达本模块
 * （实测探针）；顶层语句只有 window 键赋值与 document/window 监听注册，
 * 监听到达时点由用户交互决定（模块执行相之后），无加载期语义。
 */

import { escapeHtml } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { getClawModelPresets, setClawModelPresets } from './model-preset-cache.js';
import { markSidebarAuthoritativeMutation, mergeWorkspaceSessionSnapshots } from './sidebar-operations.js';
import { _navigationGuardEpoch } from './orchestration-state.js';
import { setLastRenderedWorkspaceHtml } from './render-entry-state.js';
import { adoptPhHomeRenderRecord } from './ph-home-projection-record.js';
import { ClawToast } from './toast-notify.js';
import { phSessionUi } from './p2-bootstrap-ph-session.js';
import { phOpenDirConfig, phOpenProjectConfig } from './dir-config-dialog.js';
import {
  ensurePhProjectEntitiesLoaded,
  phProjectEntities,
  getPhBrowsingTarget,
  setPhBrowsingTarget,
  clearPhBrowsingTarget,
  getProgrammingHelperProjects,
  getPhDirectoryNavigationList,
  phDirIdOf,
  getPhCurrentDirectoryContext,
  getPhSessionOwnershipParams,
  getPathLeaf,
  isPhManagedDirectory,
  phFetchSessionsWithOwnership,
  updateAgentWorkspaceState,
  updateAgentRecord,
} from './project-data.js';
import { getPhSurfaceViewProjectId, phSearchResetState, setPhSurfaceViewProjectId } from './ph-session-list.js';
import { enhance as enhanceClawSelect } from './claw-select.js';
import { getThinkingEffortOptions } from './input-model-switcher.js';
import { phSessionMoveReset } from './ph-session-move.js';
import {
  renderPhSettingsOverlay,
  _closePhFeatureEditor,
  _phResetFeaturePageState,
  getPhSettingsAgentId,
  setPhSettingsAgentId,
} from './ph-settings.js';
import { getLogicalAgentId, hostSessionSelectionPatch } from './identity.js';
import { invoke } from './transport.js';
import { attachScrollFade, syncScrollFade } from './scroll-fade.js';

export const phOpenSettings = async ({ initialTab } = {}) => {
  const agent = window.getCurrentAgentRecord();
  if (!agent) return;
  let presets = getClawModelPresets();
  setPhSettingsAgentId(typeof getLogicalAgentId === 'function' ? getLogicalAgentId(agent) : agent.id);
  // 先渲染（已有缓存或空态），模型预置属补数据——点击到弹窗出现不等网络
  renderPhSettingsOverlay(agent, presets, { initialTab });
  const stillOpen = () => Boolean(document.getElementById('ph-settings-host')?.querySelector('.feature-detail-overlay'));
  if (!presets.length) {
    try {
      const resp = await fetch('/protoclaw/model_config');
      const data = await resp.json();
      presets = setClawModelPresets(Array.isArray(data?.presets) ? data.presets : []);
    } catch (e) {
      console.error('Failed to load presets:', e);
    }
    if (presets.length && stillOpen()) renderPhSettingsOverlay(agent, presets);
  }
  // coder APP 的模型配置存 agent-configs/coder.json（agentId=coder 寻址），
  // 与主 APP 分开拉取；面板渲染与保存共用这份缓存。
  if (getPhSettingsAgentId() === 'programming-helper'
    && !(window.ClawFW && window.ClawFW._coderModelPresets)) {
    try {
      const resp = await fetch('/protoclaw/agent_model_presets?agentId=coder');
      const data = await resp.ok ? await resp.json() : null;
      if (window.ClawFW) {
        window.ClawFW._coderModelPresets = (data && data.modelPresets) || {};
      }
      if (stillOpen()) renderPhSettingsOverlay(agent, presets);
    } catch (e) {
      console.error('Failed to load coder presets:', e);
    }
  }
};

export const phCloseSettings = () => {
  // Feature 设置二级页持有共享配置编辑器实例，关闭弹窗时一并释放；
  // 身份落点与页内细节态全部重置——只记忆一级分页（模型配置/运行环境/Feature 设置等）
  _closePhFeatureEditor();
  _phResetFeaturePageState();
  const host = document.getElementById('ph-settings-host');
  if (host) host.innerHTML = '';
};

export const phModelSlotChanged = (select) => {
  if (!select) return;
  const effortSelect = document.querySelector('#ph-settings-host .ph-mc-effort[data-preset-role="' + select.dataset.presetRole + '"][data-slot="' + select.dataset.slot + '"]');
  if (effortSelect) {
    const preset = getClawModelPresets().find(function(item) { return item.name === select.value; });
    const options = preset && getThinkingEffortOptions(preset.provider || preset.protocol) || [];
    const selectedEffort = preset?.thinkingEffort || '';
    effortSelect.innerHTML = '<option value="">' + (getCurrentLanguage() === 'zh' ? '默认' : 'Default') + '</option>'
      + options.map(function(effort) {
        return '<option value="' + escapeHtml(effort) + '"' + (effort === selectedEffort ? ' selected' : '') + '>' + escapeHtml(effort) + '</option>';
      }).join('');
    effortSelect.value = selectedEffort;
    effortSelect.disabled = !preset || options.length === 0;
    enhanceClawSelect(effortSelect);
  }
  phAutoSaveModelConfig();
};

export const phAutoSaveModelConfig = async () => {
  const agentId = getPhSettingsAgentId();
  if (!agentId) return;
  const selects = document.querySelectorAll('#ph-settings-host .ph-mc-select');
  const effortSelects = document.querySelectorAll('#ph-settings-host .ph-mc-effort');
  const modelPresets = { default: null, system: null };

  // 收集所有模型和思考强度槽位值。
  const collected = {};
  selects.forEach(function(sel) {
    const role = sel.dataset.presetRole;
    const slot = sel.dataset.slot;
    if (!role) return;
    if (!collected[role]) collected[role] = {};
    collected[role][slot || 'primary'] = sel.value || null;
  });
  effortSelects.forEach(function(sel) {
    const role = sel.dataset.presetRole;
    const slot = sel.dataset.slot;
    if (!role || !slot) return;
    if (!collected[role]) collected[role] = {};
    if (!collected[role].thinkingEffort) collected[role].thinkingEffort = {};
    collected[role].thinkingEffort[slot] = sel.value || null;
  });

  // 每个角色保存模型槽位及其独立思考强度。
  for (const role of Object.keys(modelPresets)) {
    const data = collected[role] || {};
    const primary = data.primary || null;
    const secondary = data.secondary || null;
    const thinkingEffort = data.thinkingEffort || {};
    if (role === 'default') {
      modelPresets[role] = primary || secondary || thinkingEffort.primary || thinkingEffort.secondary
        ? { primary, secondary, thinkingEffort }
        : null;
    } else {
      modelPresets[role] = primary || thinkingEffort.primary
        ? { primary, thinkingEffort: { primary: thinkingEffort.primary || null } }
        : null;
    }
  }

  // coder 行单独保存到 agent-configs/coder.json 的 default 角色（coder APP
  // 运行时按 agentId=coder 读取该文件）；面板无 coder 行时跳过
  const hasCoderRow = Object.prototype.hasOwnProperty.call(collected, 'coder');

  try {
    const resp = await fetch('/protoclaw/agent_model_presets', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId, modelPresets }),
    });
    const result = await resp.json();
    if (result.ok) {
      const agent = window.getCurrentAgentRecord();
      if (agent) agent.modelPresets = modelPresets;
      try {
        // 元数据刷新不能改写列表归属：按当前浏览目标取切片，并走合并语义
        // （保留已加载的深层分页段）。此前不带归属直接整体覆盖，会把项目
        // 列表换成目录切片。
        const fresh = await phFetchSessionsWithOwnership(agent || { id: agentId });
        if (fresh && fresh.unchanged !== true) {
          const merged = mergeWorkspaceSessionSnapshots(agent?.workspace_sessions || {}, fresh, agentId);
          updateAgentRecord(agentId, hostSessionSelectionPatch(merged, merged.activeSessionId));
        }
      } catch (e) { /* ignore refresh error */ }
    }
    if (hasCoderRow) {
      const coderPreset = collected.coder.primary || null;
      const coderConfig = coderPreset || collected.coder.thinkingEffort?.primary
        ? { primary: coderPreset, thinkingEffort: { primary: collected.coder.thinkingEffort?.primary || null } }
        : null;
      const coderResp = await fetch('/protoclaw/agent_model_presets', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: 'coder', modelPresets: { default: coderConfig } }),
      });
      const coderResult = await coderResp.json();
      if (coderResult.ok && window.ClawFW) {
        window.ClawFW._coderModelPresets = { default: coderConfig };
      }
    }
    // 刷新覆层以更新 info 文本
    const presets = getClawModelPresets();
    const agent = window.getCurrentAgentRecord();
    if (agent) renderPhSettingsOverlay(agent, presets);
    window.renderCurrentMainView();
  } catch (e) {
    console.error('Failed to save model preset:', e);
  }
};

export const phOpenProject = async () => {
  const currentAgent = window.getCurrentAgentRecord();
  if (!currentAgent || !window.isPhStyleWorkspaceAgent(currentAgent)) {
    console.error('Not in a PH-style workspace');
    return;
  }

  const isCurrent = beginPhNavigation(currentAgent.id);
  try {
    const result = await invoke('select_directory');
    if (!isCurrent()) return;
    const chosenPath = Array.isArray(result?.paths) ? String(result.paths[0] || '').trim() : (typeof result?.path === 'string' ? result.path.trim() : '');
    if (!chosenPath) {
      return;
    }
    await phOpenProjectDirectory(chosenPath);
  } catch (error) {
    if (!isCurrent()) return;
    console.error('Failed to open project:', error);
    window.alert((getCurrentLanguage() === 'zh' ? '打开目录失败：' : 'Failed to open directory: ') + (error?.message || error));
    setLastRenderedWorkspaceHtml('');
    window.renderCurrentMainView();
  }
};

// Existing targets are navigation, not workspace mutations. Only opening a
// previously unregistered directory needs a server-side catalog operation.
let phNavigationIntent = 0;
let phSessionPageRequest = 0;

function beginPhNavigation(agentId) {
  window.bumpNavigationGuard?.();
  const intent = ++phNavigationIntent;
  const epoch = _navigationGuardEpoch;
  return () => intent === phNavigationIntent && epoch === _navigationGuardEpoch
    && window.getCurrentAgentRecord()?.id === agentId;
}

function resetPhNavigationControls() {
  document.querySelectorAll('.ph-project-dropdown.open').forEach((item) => item.classList.remove('open'));
  _phCloseDirectorySubmenus();
  _phCloseRowMenu();
  phSessionMoveReset();
  phSessionUi.phSearchQuery = '';
  if (phSessionUi._phSearchTimer) { clearTimeout(phSessionUi._phSearchTimer); phSessionUi._phSearchTimer = null; }
  phSearchResetState();
}

function enterPhTarget(agent, target) {
  setPhSurfaceViewProjectId(null);
  setPhBrowsingTarget(agent.id, target);
  markSidebarAuthoritativeMutation(); // Invalidate in-flight catalog snapshots for the old slice.
  resetPhNavigationControls();
  window.renderCurrentMainView();
  return phLoadProjectSessions(target.type === 'project'
    ? { projectId: target.id } : { projectDir: target.openDirectory });
}

export const phOpenProjectDirectory = async (chosenPath) => {
  const agent = window.getCurrentAgentRecord();
  if (!agent || !window.isPhStyleWorkspaceAgent(agent) || !chosenPath) return;
  const isCurrent = beginPhNavigation(agent.id);
  try {
    const response = await fetch('/protoclaw/ph_project/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id, openDirectory: chosenPath }),
    });
    const result = await response.json();
    if (!response.ok || !result?.openDirectory) throw new Error(result?.error || 'Failed to register directory');
    if (!isCurrent()) return;
    updateAgentWorkspaceState(agent.id, result.state);
    return enterPhTarget(agent, {
      type: 'dir', id: phDirIdOf(result.openDirectory), openDirectory: result.openDirectory,
    });
  } catch (error) {
    if (isCurrent()) window.alert((getCurrentLanguage() === 'zh' ? '打开目录失败：' : 'Failed to open directory: ') + (error?.message || error));
  }
};

export const phSwitchProject = async (projectId, sidebarDirectory = '') => {
  const agent = window.getCurrentAgentRecord();
  if (!agent || !window.isPhStyleWorkspaceAgent(agent)) return;
  const isCurrent = beginPhNavigation(agent.id);
  // Close immediately, including when resolving a target requires a read.
  document.querySelectorAll('.ph-project-dropdown.open').forEach((item) => item.classList.remove('open'));
  _phCloseDirectorySubmenus();
  _phCloseRowMenu();

  if (String(projectId || '').startsWith('prj_')) {
    if (!phProjectEntities.loaded) await ensurePhProjectEntitiesLoaded();
    if (!isCurrent()) return;
    const project = phProjectEntities.projects.find((p) => p.id === projectId && !p.archived);
    if (project) return enterPhTarget(agent, { type: 'project', id: projectId });
  } else {
    const bucket = getProgrammingHelperProjects(agent).find((p) => p.id === projectId);
    if (bucket?.remoteOnly && !sidebarDirectory) {
      // A remote history bucket is a temporary view, not a local directory.
      setPhSurfaceViewProjectId(projectId);
      markSidebarAuthoritativeMutation();
      resetPhNavigationControls();
      window.renderCurrentMainView();
      return;
    }
    const directory = getPhDirectoryNavigationList(agent).find((d) => d.id === projectId);
    // A live local sidebar group can refer to a directory outside the loaded slice.
    const openDirectory = sidebarDirectory && phDirIdOf(sidebarDirectory) === projectId
      ? sidebarDirectory : directory?.openDirectory;
    if (openDirectory) return enterPhTarget(agent, { type: 'dir', id: projectId, openDirectory });
  }
  window.alert((getCurrentLanguage() === 'zh' ? '目录或项目不存在：' : 'Directory or project not found: ') + projectId);
};

// ── 会话列表分页加载（项目切片）────────────────────────────────────
// 服务端按 projectDir 过滤返回切片（B 方案：列表传输按需分页）。此处
// 负责两个动作：phLoadProjectSessions —— 项目切换/打开后替换首屏；
// phLoadMoreSessions —— 列表尾部“加载更多”，追加下一段（merge
// 按 sessionOffset>0 走追加语义，不做 membership 清理）。
// 滚动自动加载：phSetupLoadMoreAutoScroll 用 IntersectionObserver
// 观察加载哨兵（load-more wrapper），进入视口即触发下一段；workspace
// surface 每次 innerHTML 全量替换后由 app-ui.js 重挂。按钮保留为显式
// fallback（IntersectionObserver 不可用时仍可点击）。

async function phFetchSessionsPage(agentId, { projectDir = '', projectId = '', offset = 0, limit = 60 } = {}) {
  const params = new URLSearchParams({
    agentId,
    offset: String(offset),
    limit: String(limit),
  });
  // 归属过滤二选一（服务端互斥校验，ticket 044）：项目目标按 projectId，
  // 目录目标按 projectDir；两者都缺 = 全量（不应出现在 PH surface 路径）。
  if (projectId) params.set('projectId', projectId);
  else if (projectDir) params.set('projectDir', projectDir);
  const response = await fetch('/protoclaw/prebuilt_sessions?' + params.toString());
  if (!response.ok) throw new Error('session page request failed: ' + response.status);
  return await response.json();
}

/** 当前浏览目标的归属过滤参数（typed target → 请求参数）。 */
function _phBrowsingOwnershipParams(agent) {
  // 归属参数只有一个出处（project-data 的 getPhSessionOwnershipParams）：
  // 分页加载、轮询、详情刷新必须用同一口径，否则同一批请求会落在不同归属
  // 的切片上，列表在两次刷新之间来回被替换。
  return getPhSessionOwnershipParams(agent);
}

function samePhOwnership(a, b) {
  if (a.projectId || b.projectId) return a.projectId === b.projectId;
  return phDirIdOf(a.projectDir) === phDirIdOf(b.projectDir);
}

export async function phLoadProjectSessions(target) {
  const agent = window.getCurrentAgentRecord();
  if (!agent || typeof window.isPhStyleWorkspaceAgent !== 'function' || !window.isPhStyleWorkspaceAgent(agent)) return false;
  // 兼容旧签名（目录字符串）；对象形态携带 projectId 或 projectDir
  const ownership = typeof target === 'string'
    ? { projectDir: target }
    : { projectId: String(target?.projectId || '').trim(), projectDir: String(target?.projectDir || '').trim() };
  if (!(ownership.projectId || ownership.projectDir) || getPhSurfaceViewProjectId()
    || !samePhOwnership(ownership, _phBrowsingOwnershipParams(agent))) return false;
  const request = ++phSessionPageRequest;
  const epoch = _navigationGuardEpoch;
  const isCurrent = () => request === phSessionPageRequest && epoch === _navigationGuardEpoch
    && window.getCurrentAgentRecord()?.id === agent.id
    && !getPhSurfaceViewProjectId()
    && samePhOwnership(ownership, _phBrowsingOwnershipParams(window.getCurrentAgentRecord()));
  try {
    const fresh = await phFetchSessionsPage(agent.id, { ...ownership, offset: 0, limit: 60 });
    if (!isCurrent()) return false;
    // unchanged 短路响应不带切片内容，不能据此替换 membership
    if (fresh && fresh.unchanged !== true) {
      // 项目/目录切换 = membership 全量替换：不保留旧归属的乐观条目与已加载段
      updateAgentRecord(agent.id, {
        ...hostSessionSelectionPatch(fresh, fresh?.activeSessionId),
      });
    }
    // 不清渲染缓存：membership 换新时 HTML 自然不同、去重自然放行；未变时
    // 由 renderCurrentMainView 的内容去重拦截原样重建（左栏再进首页的多余
    // 整块重建即来源于这里的无条件失效）。
    window.renderCurrentMainView();
    return true;
  } catch (error) {
    console.error('Failed to load project sessions:', error);
    return false;
  }
}

let _phLoadingMoreSessions = false;

// ── 加载更多的原地落地：只同步会话列表区，不重建 workspace surface ──
// surface 的 innerHTML 全量替换会连带销毁重建 banner 里的目录切换下拉
// （open 状态丢失）、目录子菜单浮窗锚点与搜索输入框——用户悬停目录行
// 滚动列表触发自动加载时，浮窗先收起、hover 事件向新 DOM 重放后再被
// 重新定位打开，表现为"收起重放、大小跳变"。加载更多是纯列表增量，
// 只同步 tab 计数徽标与列表面板；面板 HTML 经 renderWorkspaceSurface
// 重新生成后抽取（与全量渲染同一函数产出，逐字节一致），并把签名缓存
// 同步为该 HTML——否则下一轮轮询签名不匹配会再次全量替换，浮窗仍跳变。
// 结构不匹配（视图已切走 / 焦点漂移）时返回 false，调用方回退全量渲染。
function _phSyncSessionPanelsInPlace() {
  const liveTabsList = document.querySelectorAll('.ph-session-tabs[data-tab-group]');
  if (liveTabsList.length === 0) return false;
  if (typeof window.renderWorkspaceSurface !== 'function') return false;
  let newHtml;
  try {
    newHtml = window.renderWorkspaceSurface(window.getCurrentAgentRecord());
  } catch {
    return false;
  }
  const tpl = document.createElement('template');
  tpl.innerHTML = newHtml;
  const freshTabsList = Array.from(tpl.content.querySelectorAll('.ph-session-tabs[data-tab-group]'));
  let synced = 0;
  for (const liveTabs of liveTabsList) {
    const freshTabs = freshTabsList.find((el) => el.dataset.tabGroup === liveTabs.dataset.tabGroup);
    if (!freshTabs) continue;
    // 计数徽标在按钮内部；active 态在按钮元素自身，不被 innerHTML 替换触碰
    for (const liveTab of liveTabs.querySelectorAll('.ph-session-tab')) {
      const freshTab = Array.from(freshTabs.querySelectorAll('.ph-session-tab'))
        .find((el) => el.dataset.phTab === liveTab.dataset.phTab);
      if (freshTab) liveTab.innerHTML = freshTab.innerHTML;
    }
    // 会话列表面板（我的对话 / 已归档）只换内容、保留面板元素：面板的
    // active 态落在元素自身，而模板按默认页签渲染——若整体替换
    // .ph-session-tab-panels，新面板全部退回「我的对话」选中态，页签按钮却
    // 仍是用户选的那一项（停在主题页签时滚动加载完成，内容区就错位成
    // 「我的对话」）。主题面板由 ph-session-list 的加载链路维护，这里不改写：
    // 改写会换掉全部卡片，鼠标下方的卡片丢失 :hover。
    const livePanels = liveTabs.querySelector('.ph-session-tab-panels');
    const freshPanels = freshTabs.querySelector('.ph-session-tab-panels');
    if (livePanels && freshPanels) {
      // 两个面板都必须对上：少同步一个却推进缓存，缓存就替容器说了谎。
      let replaced = 0;
      for (const panelName of ['main', 'archived']) {
        const selector = '.ph-session-tab-panel[data-ph-panel="' + panelName + '"]';
        const livePanel = livePanels.querySelector(selector);
        const freshPanel = freshPanels.querySelector(selector);
        if (!livePanel || !freshPanel) continue;
        livePanel.innerHTML = freshPanel.innerHTML;
        replaced += 1;
      }
      if (replaced === 2) synced += 1;
    }
  }
  if (synced === 0) return false;
  setLastRenderedWorkspaceHtml(newHtml);
  // 采纳本轮投影记录为会话快照（工单 002）：上面的 renderWorkspaceSurface
  // 已发布新记录，容器列表区与此一致——快照不采纳会让下一次就地更新裁决
  // 因「缺上轮记录」退化为整页重建。
  adoptPhHomeRenderRecord();
  // 哨兵节点随面板替换重建：重挂滚动自动加载观察器（与全量渲染路径一致）
  phSetupLoadMoreAutoScroll();
  return true;
}

export const phLoadMoreSessions = async () => {
  if (_phLoadingMoreSessions) return;
  const agent = window.getCurrentAgentRecord();
  if (!agent || typeof window.isPhStyleWorkspaceAgent !== 'function' || !window.isPhStyleWorkspaceAgent(agent)) return;
  const ws = agent.workspace_sessions;
  const ownership = _phBrowsingOwnershipParams(agent);
  if (getPhSurfaceViewProjectId() || !samePhOwnership(ownership, {
    projectId: ws?.sessionProjectId || '', projectDir: ws?.sessionProjectDir || '',
  })) return;
  const epoch = _navigationGuardEpoch;
  const request = phSessionPageRequest;
  const loadedCount = Array.isArray(ws?.sessions) ? ws.sessions.length : 0;
  const total = Number(ws?.sessionTotal);
  if (Number.isFinite(total) && loadedCount >= total) return;
  _phLoadingMoreSessions = true;
  const loadBtns = document.querySelectorAll('.ph-load-more-btn');
  const isZh = getCurrentLanguage() === 'zh';
  loadBtns.forEach((btn) => {
    btn.disabled = true;
    btn.textContent = isZh ? '加载中…' : 'Loading…';
  });
  try {
    // 加载更多沿用当前浏览目标的归属过滤（项目切片 / 目录切片，045）
    const fresh = await phFetchSessionsPage(agent.id, {
      ...ownership,
      offset: loadedCount,
      limit: 60,
    });
    const current = window.getCurrentAgentRecord();
    if (epoch !== _navigationGuardEpoch || request !== phSessionPageRequest || current?.id !== agent.id
      || getPhSurfaceViewProjectId() || !samePhOwnership(ownership, _phBrowsingOwnershipParams(current))) return;
    if (fresh && fresh.unchanged !== true) {
      const merged = mergeWorkspaceSessionSnapshots(current.workspace_sessions, fresh, agent.id);
      updateAgentRecord(agent.id, { workspace_sessions: merged });
      // 原地同步列表区：surface 骨架（目录切换下拉 / 子菜单浮窗 / 搜索
      // 输入态）不重建；同步失败回退既有全量渲染路径。
      if (!_phSyncSessionPanelsInPlace()) {
        setLastRenderedWorkspaceHtml('');
        window.renderCurrentMainView();
      }
    }
  } catch (error) {
    console.error('Failed to load more sessions:', error);
  } finally {
    _phLoadingMoreSessions = false;
  }
};

let _phLoadMoreObserver = null;

export const phSetupLoadMoreAutoScroll = () => {
  if (typeof IntersectionObserver === 'undefined') return;
  if (_phLoadMoreObserver) {
    _phLoadMoreObserver.disconnect();
    _phLoadMoreObserver = null;
  }
  const sentinels = document.querySelectorAll('.ph-session-tab-panel .ph-load-more-wrap');
  if (sentinels.length === 0) return;
  _phLoadMoreObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      phLoadMoreSessions();
      break;
    }
  }, { rootMargin: '160px 0px' });
  sentinels.forEach((el) => _phLoadMoreObserver.observe(el));
};

// 触发器 aria-expanded 同步（open class → 属性），toggle/外点/Escape 后调用。
// 触发器形态不统一（目录大字块 / 归属胶囊 / + 按钮），统一以
// button[aria-haspopup] 定位。
function _phSyncDropdownAria() {
  document.querySelectorAll('.ph-project-dropdown').forEach((dropdown) => {
    const trigger = dropdown.querySelector('button[aria-haspopup]');
    if (trigger && typeof trigger.setAttribute === 'function') {
      trigger.setAttribute('aria-expanded', dropdown.classList.contains('open') ? 'true' : 'false');
    }
  });
}

// 双选择器并存（左目录 / 右归属）：点一个 trigger 收起另一个下拉，避免两个
// 菜单同开。旧单下拉行为按 closest 兼容。触发器为 button（键盘可达）。
export const phToggleProjectDropdown = (event) => {
  event.stopPropagation();
  event.preventDefault();
  const target = event.target || event.currentTarget;
  const dropdown = (target && typeof target.closest === 'function')
    ? target.closest('.ph-project-dropdown')
    : document.querySelector('.ph-project-dropdown');
  if (!dropdown) return;
  _phCloseDirectorySubmenus();
  document.querySelectorAll('.ph-project-dropdown.open').forEach((item) => {
    if (item !== dropdown) item.classList.remove('open');
  });
  dropdown.classList.toggle('open');
  _phSyncDropdownAria();
};

// Close dropdown on outside click（多下拉：任一 open 且不含点击目标即收起）。
// 项目行的「…」菜单挂在页面级浮层，点它算「菜单外」，所以先排除菜单与其按钮。
document.addEventListener('click', (e) => {
  if (!e.target.closest('#ph-wb-row-menu') && !e.target.closest('[data-wb-more]')) _phCloseRowMenu();
  let changed = false;
  document.querySelectorAll('.ph-project-dropdown.open').forEach((dropdown) => {
    if (!dropdown.contains(e.target)) {
      dropdown.classList.remove('open');
      changed = true;
    }
  });
  if (changed) _phSyncDropdownAria();
  _phCloseDirectorySubmenus();
});

// Escape 关闭打开的下拉（键盘操作沿既有弹窗的 Escape 语义；子菜单的
// Escape 由专属 keydown 先行处理并 stopPropagation）
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  let changed = false;
  document.querySelectorAll('.ph-project-dropdown.open').forEach((dropdown) => {
    dropdown.classList.remove('open');
    changed = true;
  });
  if (changed) _phSyncDropdownAria();
  _phCloseDirectorySubmenus();
});

// 目录树子菜单：同一时刻只展开一个目录；点击菜单外关闭，Escape 关闭并归焦触发器。
function _phCloseDirectorySubmenus() {
  // 先隐藏再复位：顺序颠倒会让仍带 .open 的面板在样式清空的瞬间以
  // 无定位状态在 (0,0) 闪现一帧（关闭闪烁的历史 bug）。
  document.querySelectorAll('.ph-dir-subprojects.open').forEach((menu) => menu.classList.remove('open'));
  document.querySelectorAll('.ph-dir-nav-group.is-submenu-open').forEach((group) => group.classList.remove('is-submenu-open'));
  document.querySelectorAll('.ph-dir-item[aria-expanded="true"]').forEach((item) => item.setAttribute('aria-expanded', 'false'));
  document.querySelectorAll('.ph-dir-subprojects[data-floating="true"]').forEach((menu) => {
    menu.removeAttribute('data-floating');
    menu.style.removeProperty('position');
    menu.style.removeProperty('left');
    menu.style.removeProperty('top');
    menu.style.removeProperty('width');
    menu.style.removeProperty('max-width');
    menu.style.removeProperty('max-height');
    menu.style.removeProperty('height');
    menu.style.removeProperty('border-radius');
    const dirId = menu.getAttribute('data-subprojects-for') || '';
    const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(dirId) : dirId;
    const group = document.querySelector('.ph-dir-nav-group .ph-dir-item[data-dir-id="' + safeId + '"]')?.closest('.ph-dir-nav-group');
    if (group) {
      group.appendChild(menu);
    } else {
      // 锚点目录行已随重渲染消失：浮动副本是孤儿，直接删除
      // （新渲染的菜单内自带新的子菜单节点，旧节点无保留价值）。
      menu.remove();
    }
  });
}

let _phSubmenuCloseTimer = null;
const phOpenDirectorySubmenu = (group) => {
  if (!group) return;
  // 不变量：子菜单只依附在「打开状态」的宿主菜单上。重渲染后浏览器会向
  // 光标下的新元素重放 mouseenter/focusin，此时宿主可能已关闭（矩形全零，
  // 兜底坐标会算出屏幕左上角）——历史 bug：切换项目后面板在 (0,0) 闪现。
  const hostMenu = document.querySelector('.ph-dir-selector.ph-project-dropdown.open .ph-project-dropdown-menu');
  if (!hostMenu) return;
  if (_phSubmenuCloseTimer) clearTimeout(_phSubmenuCloseTimer);
  const dirItem = group.querySelector('.ph-dir-item');
  const dirId = dirItem?.getAttribute('data-dir-id') || '';
  const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(dirId) : dirId;
  const sub = document.querySelector('.ph-dir-subprojects[data-subprojects-for="' + safeId + '"]');
  if (!sub) return;
  document.querySelectorAll('.ph-dir-subprojects.open').forEach((item) => {
    if (item !== sub) item.classList.remove('open');
  });
  document.querySelectorAll('.ph-dir-nav-group.is-submenu-open').forEach((item) => {
    if (item !== group) {
      item.classList.remove('is-submenu-open');
      item.querySelector('.ph-dir-item')?.setAttribute('aria-expanded', 'false');
    }
  });
  group.classList.add('is-submenu-open');
  const menuRect = hostMenu.getBoundingClientRect();
  // 贴右侧需要真的放得下一个可读的子面板，所以按「菜单右边还剩多少」判断，
  // 不按视口宽度：内容区被侧栏 / 右栏挤窄时菜单本身已经占满，视口再宽也没地方
  // （按视口判断会把子面板挤成只剩图标的一条）。放不下就在这个目录行正下方
  // 就地展开——悬停展开时指针从目录行直接走进它的项目列表，不经过别的目录行。
  // 浮窗与菜单之间留缝隙（与全局菜单配方 --menu-flyout-gap 一致）。
  const sideGap = 4;
  const sideRoom = window.innerWidth - menuRect.right - sideGap - 8;
  const side = sideRoom >= 180;
  sub.setAttribute('data-mode', side ? 'side' : 'inline');
  if (side) {
    sub.dataset.floating = 'true';
    if (sub.parentElement !== document.body) document.body.appendChild(sub);
    sub.style.position = 'fixed';
    // 面板宽度与原型一致（紧凑的单行项目列表）；视口放不下时收窄
    const panelWidth = Math.min(208, sideRoom);
    sub.style.width = panelWidth + 'px';
    sub.style.maxWidth = (window.innerWidth - 24) + 'px';
    // 独立圆角浮窗：顶部与宿主菜单对齐，高度与宿主菜单等高（悬停不同目录行时
    // 面板不上下跳，指针从目录行横移进面板也不会先穿过一片空白而丢失指向）。
    // 项目多时在面板内部滚动，宿主菜单自己也在目录多时内部滚动，两侧同步受控。
    sub.style.left = Math.min(menuRect.right + sideGap, Math.max(8, window.innerWidth - panelWidth - 8)) + 'px';
    sub.style.top = menuRect.top + 'px';
    sub.style.height = menuRect.height + 'px';
    sub.style.maxHeight = menuRect.height + 'px';
  } else {
    // 就地展开：挂进目录行所在的组、紧贴行下方，随行列表一起滚动；
    // 清掉上一次作为浮层留下的内联定位，形态交给样式表
    if (sub.parentElement !== group) group.appendChild(sub);
    ['position', 'left', 'top', 'width', 'max-width', 'max-height', 'height', 'border-radius'].forEach((prop) => sub.style.removeProperty(prop));
  }
  sub.classList.add('open');
  dirItem?.setAttribute('aria-expanded', 'true');
}

const phScheduleDirectorySubmenuClose = () => {
  if (_phSubmenuCloseTimer) clearTimeout(_phSubmenuCloseTimer);
  _phSubmenuCloseTimer = setTimeout(() => {
    const hovered = document.querySelector('.ph-dir-nav-group:hover, .ph-dir-subprojects:hover');
    const focused = document.activeElement?.closest?.('.ph-dir-nav-group, .ph-dir-subprojects');
    if (!hovered && !focused) _phCloseDirectorySubmenus();
  }, 160);
}

document.addEventListener('pointerover', (e) => {
  if (e.target?.closest?.('.ph-dir-subprojects')) {
    if (_phSubmenuCloseTimer) clearTimeout(_phSubmenuCloseTimer);
    return;
  }
  const group = e.target?.closest?.('.ph-dir-nav-group');
  if (group) {
    phOpenDirectorySubmenu(group);
    return;
  }
  // 悬停进入目录菜单的非目录行区域（如「打开目录…」入口、留白）：
  // 当前面板失去指向，按既有关闭节奏收起。
  if (e.target?.closest?.('.ph-dir-selector .ph-project-dropdown-menu')) {
    phScheduleDirectorySubmenuClose();
  }
});
document.addEventListener('focusin', (e) => {
  // 子菜单面板渲染在菜单外（浮动化后独立数组），不在组内——
  // 不能用 group.querySelector 探测，phOpenDirectorySubmenu 自会按
  // data-subprojects-for 解析，找不到时安全返回。
  const group = e.target?.closest?.('.ph-dir-nav-group');
  if (group) phOpenDirectorySubmenu(group);
});
document.addEventListener('pointerout', (e) => {
  if (e.target?.closest?.('.ph-dir-nav-group, .ph-dir-subprojects')) phScheduleDirectorySubmenuClose();
});

document.addEventListener('click', (e) => {
  if (e.target?.closest?.('.ph-dir-nav-group, .ph-dir-subprojects')) return;
  _phCloseDirectorySubmenus();
});

window.addEventListener('resize', () => { _phCloseDirectorySubmenus(); _phCloseRowMenu(); });

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!document.querySelector('.ph-dir-subprojects.open')) return;
  e.stopPropagation();
  e.preventDefault();
  _phCloseDirectorySubmenus();
  document.querySelector('.ph-dir-selector > .ph-wb-trigger')?.focus?.();
}, true);

// ── 项目下拉的行内「…」菜单：就地管理该项目 ─────────────────────────────
// 菜单挂页面级浮层（fixed，按「…」位置定位：优先贴在面板右侧，放不下翻到
// 左侧；下方放不下向上收）。项目设置直达设置弹窗；重命名开小弹窗；更改
// 目录 / 删除打开编辑项目弹窗并直接落到该项目的对应视图（复用那里的全部
// 逻辑）；归档直接执行并给带「撤销」的提示。默认项目只有项目设置。
let _phRowMenuAnchor = null;
function _phCloseRowMenu() {
  document.getElementById('ph-wb-row-menu')?.remove();
  if (_phRowMenuAnchor?.isConnected) {
    _phRowMenuAnchor.setAttribute('aria-expanded', 'false');
    _phRowMenuAnchor.classList.remove('is-menu-open');
  }
  _phRowMenuAnchor = null;
}
function _phOpenRowMenu(btn) {
  _phCloseRowMenu();
  const projectId = btn.getAttribute('data-project-id') || '';
  const dirPath = btn.getAttribute('data-dir-path') || '';
  const name = btn.getAttribute('data-project-name') || '';
  const isZh = getCurrentLanguage() === 'zh';
  const item = (act, label, icon, danger) => '<button type="button" class="ph-wb-menu-item' + (danger ? ' is-danger' : '') + '" role="menuitem" data-wb="' + act + '"'
    + (projectId ? ' data-id="' + escapeHtml(projectId) + '"' : '') + (dirPath ? ' data-dir="' + escapeHtml(dirPath) + '"' : '') + '>'
    + icon + '<span>' + label + '</span></button>';
  const sep = '<div class="ph-wb-menu-sep" role="separator"></div>';
  const items = projectId
    ? [item('config', isZh ? '项目设置' : 'Project settings', _PH_PJ_ICON.gear),
      item('rename', isZh ? '重命名' : 'Rename', _PH_PJ_ICON.pencil),
      item('move', isZh ? '更改目录…' : 'Change directory…', _PH_PJ_ICON.folderMove),
      sep,
      item('archive', isZh ? '归档' : 'Archive', _PH_PJ_ICON.archive),
      item('delete', isZh ? '删除…' : 'Delete…', _PH_PJ_ICON.trash, true)]
    : [item('config', isZh ? '项目设置' : 'Project settings', _PH_PJ_ICON.gear)];
  const menu = document.createElement('div');
  menu.id = 'ph-wb-row-menu';
  menu.className = 'ph-wb-row-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', (isZh ? '更多操作：' : 'More actions: ') + name);
  menu.innerHTML = items.join('');
  document.body.appendChild(menu);
  btn.setAttribute('aria-expanded', 'true');
  btn.classList.add('is-menu-open');
  _phRowMenuAnchor = btn;
  const rect = btn.getBoundingClientRect();
  const panel = btn.closest('.ph-project-dropdown-menu')?.getBoundingClientRect() || rect;
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  let left = panel.right + 6;
  if (left + width > window.innerWidth - 8) left = panel.left - 6 - width;
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
  let top = rect.top - 6;
  if (top + height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - 8 - height);
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  menu.querySelector('button')?.focus({ preventScroll: true });
}
// 「…」与菜单项都在捕获阶段处理：点击目标对下拉而言是「菜单外」，先于
// 冒泡阶段的外点收起处理，菜单项的动作才不会被外点逻辑打断。
document.addEventListener('click', (e) => {
  const more = e.target.closest('[data-wb-more]');
  if (more) {
    e.stopPropagation();
    if (more.getAttribute('aria-expanded') === 'true') { _phCloseRowMenu(); more.focus({ preventScroll: true }); }
    else _phOpenRowMenu(more);
    return;
  }
  const item = e.target.closest('#ph-wb-row-menu [data-wb]');
  if (!item) return;
  e.stopPropagation();
  const act = item.getAttribute('data-wb');
  const projectId = item.getAttribute('data-id') || '';
  const dirPath = item.getAttribute('data-dir') || '';
  _phCloseRowMenu();
  document.querySelectorAll('.ph-project-dropdown.open').forEach((el) => el.classList.remove('open'));
  _phSyncDropdownAria();
  _phCloseDirectorySubmenus();
  if (act === 'config') { if (projectId) phOpenProjectConfig(projectId); else if (dirPath) phOpenDirConfig(dirPath); return; }
  if (!projectId) return;
  if (act === 'rename') { _phOpenRenameProjectDialog(projectId); return; }
  if (act === 'move') { phOpenManageProjectsDialog({ focus: { scene: 'move', projectId } }); return; }
  if (act === 'delete') { phOpenManageProjectsDialog({ focus: { scene: 'delete', projectId } }); return; }
  if (act === 'archive') phProjectSetArchived(projectId, true);
}, true);
// Escape：先退行菜单并把焦点还给它所属的「…」，再轮到下拉 / 子菜单
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || !_phRowMenuAnchor) return;
  e.stopPropagation();
  e.preventDefault();
  const anchor = _phRowMenuAnchor;
  _phCloseRowMenu();
  anchor?.focus?.({ preventScroll: true });
}, true);
// 菜单是固定定位的浮层，锚点（「…」）一动就对不上：任何滚动都收起
document.addEventListener('scroll', () => _phCloseRowMenu(), true);

// 重命名小弹窗（行菜单入口；编辑项目弹窗里的行内重命名走同一套请求）
function _phOpenRenameProjectDialog(projectId) {
  const currentAgent = window.getCurrentAgentRecord();
  const project = (phProjectEntities.projects || []).find((p) => p.id === projectId);
  if (!currentAgent || !project) return;
  const isZh = getCurrentLanguage() === 'zh';
  const dirPath = String(project.openDirectory || '');
  const dirId = dirPath ? phDirIdOf(dirPath) : '';
  const host = _phPjHost('ph-rename-project-host');
  const overlay = document.createElement('div');
  overlay.className = 'feature-detail-overlay';
  host.appendChild(overlay);
  const previousFocus = document.activeElement;
  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKeydown);
    if (previousFocus && previousFocus.isConnected) previousFocus.focus();
  };
  const save = async () => {
    const input = overlay.querySelector('#ph-rename-input');
    const submit = overlay.querySelector('#ph-rename-submit');
    const errorBox = overlay.querySelector('#ph-rename-error');
    const name = String(input?.value || '').trim();
    if (!name || name === project.name) { close(); return; }
    if ((phProjectEntities.projects || []).some((p) => p.id !== projectId && p.name === name && p.openDirectory && phDirIdOf(p.openDirectory) === dirId)) {
      errorBox.textContent = isZh ? '当前目录已有同名项目' : 'A project with this name already exists in this directory';
      return;
    }
    submit.disabled = true;
    try {
      const renamed = await phProjectRename(projectId, name);
      close();
      _phPjToast((isZh ? '已重命名为「' : 'Renamed to "') + renamed.name + (isZh ? '」' : '"'), { id: 'rename' });
    } catch (error) {
      submit.disabled = false;
      errorBox.textContent = (isZh ? '重命名失败：' : 'Could not rename: ') + String(error?.message || error);
    }
  };
  overlay.innerHTML = '<div class="feature-detail-window ph-pj-window ph-rename-window" role="dialog" aria-modal="true" aria-labelledby="ph-rename-title">'
    + '<div class="feature-detail-head"><div class="feature-detail-head-left"><div>'
    + '<div class="feature-detail-title" id="ph-rename-title">' + (isZh ? '重命名项目' : 'Rename project') + '</div>'
    + (dirPath ? _phPjDirlineHtml(dirPath) : '') + '</div></div>'
    + '<button type="button" class="feature-detail-close" data-rn="close" aria-label="' + (isZh ? '关闭' : 'Close') + '">' + _PH_PJ_ICON.close + '</button></div>'
    + '<div class="settings-section"><div class="settings-field"><label for="ph-rename-input">' + (isZh ? '项目名称' : 'Project name') + '</label>'
    + '<input type="text" id="ph-rename-input" class="settings-input" value="' + escapeHtml(project.name) + '" autocomplete="off" maxlength="90"></div>'
    + '<div id="ph-rename-error" class="ph-pj-slot ph-pj-hint ph-pj-error" role="alert"></div></div>'
    + '<div class="settings-actions ph-pj-actions"><button type="button" class="settings-btn settings-btn-secondary" data-rn="cancel">' + (isZh ? '取消' : 'Cancel') + '</button>'
    + '<button type="button" class="settings-btn settings-btn-primary" id="ph-rename-submit" data-rn="save">' + (isZh ? '保存' : 'Save') + '</button></div>'
    + '</div>';
  overlay.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-rn]');
    if (!btn) return;
    if (btn.getAttribute('data-rn') === 'save') save();
    else close();
  });
  const onKeydown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); return; }
    if (event.key === 'Enter' && event.target?.id === 'ph-rename-input') { event.preventDefault(); save(); }
  };
  document.addEventListener('keydown', onKeydown);
  const input = overlay.querySelector('#ph-rename-input');
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}

// Open-in-folder 按钮经事件委托接线（目录在 data-open-dir 属性上）。
// 必须用捕获阶段：按钮嵌在下拉项内部，下拉项的内联 onclick 负责切换项目，
// 只有捕获阶段先执行 stopPropagation，才能避免点"打开"时误触发项目切换。
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.ph-dropdown-open-folder');
  if (!btn) return;
  e.stopPropagation();
  phOpenInExplorer(btn.getAttribute('data-open-dir') || '');
}, true);

// 归属菜单行内「设置」齿轮（data 属性路由：project-config → 该项目的项目
// 设置；dir-config → 默认项目的目录层设置）。与「打开文件夹」同因必须捕获
// 阶段——按钮嵌在下拉项内，捕获先 stopPropagation 才能不误触发项目切换。
// 设置是打开弹窗的独立动作：先收起菜单与子菜单，再打开弹窗。
document.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-project-config], [data-dir-config]');
  if (!btn) return;
  e.stopPropagation();
  document.querySelectorAll('.ph-project-dropdown.open').forEach((item) => item.classList.remove('open'));
  _phCloseDirectorySubmenus();
  const projectId = btn.getAttribute('data-project-config');
  if (projectId) {
    phOpenProjectConfig(projectId);
    return;
  }
  const dir = btn.getAttribute('data-dir-config');
  if (dir) phOpenDirConfig(dir);
}, true);

export const phOpenInExplorer = async (dirPath) => {
  if (!dirPath) return;
  try {
    const res = await fetch('/protoclaw/ph_project/open_in_explorer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: dirPath }),
    });
    if (!res.ok) {
      const payload = await res.json().catch(() => null);
      console.error('Open in explorer failed:', payload?.error || ('HTTP ' + res.status), dirPath);
    }
  } catch (e) {
    console.error('Failed to open in explorer:', e);
  }
};

/**
 * 切换主代理的主模型和备选模型
 * 点击操作条上的模型名称时触发
 */
// ── 新建 / 编辑项目弹窗（ticket 045 / 046）──────────────────────────
// 两个弹窗共用 feature-detail 弹窗壳与 settings 表单配方，增量样式类前缀：
// ph-pj-*（共用）/ ph-np-*（新建）/ ph-ep-*（编辑项目），配方在 components.css
// 「PH 新建 / 编辑项目弹窗」。图标用 SVG 线稿，关闭钮不用 × 字符。
// 弹窗里的列表滚动区带 data-scroll-fade：边缘渐隐由 scroll-fade.js 按滚动状态
// 开关（配方见 layout.css「滚动渐隐」），弹窗壳本身不画遮罩。
const _phPjSvg = (inner, size, strokeWidth) => '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="' + (strokeWidth || 1.8) + '" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + inner + '</svg>';
const _PH_PJ_FOLDER_PATH = '<path d="M3 7.5A1.5 1.5 0 0 1 4.5 6H10l2 2h7.5A1.5 1.5 0 0 1 21 9.5v8a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5z"/>';
const _PH_PJ_ICON = {
  close: _phPjSvg('<path d="m18 6-12 12M6 6l12 12"/>', 16, 2),
  back: _phPjSvg('<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>', 16, 2),
  folder: (size, strokeWidth) => _phPjSvg(_PH_PJ_FOLDER_PATH + '<path d="M3.5 10h17"/>', size, strokeWidth),
  more: '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>',
  pencil: _phPjSvg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>', 16),
  folderMove: _phPjSvg(_PH_PJ_FOLDER_PATH + '<path d="M9 14.5h6"/><path d="M13 12.5l2 2-2 2"/>', 16),
  gear: _phPjSvg('<circle cx="12" cy="12" r="3"/><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/>', 16),
  archive: _phPjSvg('<rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8"/><path d="M10 12h4"/>', 16),
  restore: _phPjSvg('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>', 16),
  trash: _phPjSvg('<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>', 16),
  check: _phPjSvg('<path d="M5 12l5 5 9-10"/>', 16, 2),
  alert: _phPjSvg('<circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/>', 14),
  box: _phPjSvg('<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M4 9h16"/>', 14),
  chevron: _phPjSvg('<path d="m9 6 6 6-6 6"/>', 14, 2),
  folderPlus: _phPjSvg(_PH_PJ_FOLDER_PATH + '<path d="M12 11v5M9.5 13.5h5"/>', 28, 1.6),
};

/** 弹窗宿主（复用同 id 的容器；每次打开先清空）。 */
function _phPjHost(hostId) {
  let host = document.getElementById(hostId);
  if (!host) {
    host = document.createElement('div');
    host.id = hostId;
    document.body.appendChild(host);
  }
  host.innerHTML = '';
  return host;
}

function _phPjInitial(name) {
  return escapeHtml((String(name || '').trim()[0] || '?').toUpperCase());
}

/** 标题下的目录行：目录名 + 路径，说明「这是哪个目录的事」。 */
function _phPjDirlineHtml(dirPath) {
  return '<div class="feature-detail-subtitle ph-pj-dirline">' + _PH_PJ_ICON.folder(14)
    + '<span class="ph-pj-dir-name">' + escapeHtml(getPathLeaf(dirPath) || dirPath) + '</span>'
    + '<span class="ph-pj-dir-path" title="' + escapeHtml(dirPath) + '">' + escapeHtml(dirPath) + '</span></div>';
}

/** 目录卡：头像 + 目录名 + 路径。 */
function _phPjLocationHtml(dirPath) {
  return '<div class="ph-pj-location"><div class="ph-pj-dir-avatar">' + _PH_PJ_ICON.folder(18) + '</div>'
    + '<div class="ph-pj-location-info"><div class="ph-pj-location-name">' + escapeHtml(getPathLeaf(dirPath) || dirPath) + '</div>'
    + '<div class="ph-pj-location-path" title="' + escapeHtml(dirPath) + '">' + escapeHtml(dirPath) + '</div></div></div>';
}

async function _phPjJson(url, body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.ok) {
    throw new Error(payload?.error || ('HTTP ' + response.status));
  }
  return payload;
}

const _phPjIsBusyError = (error) => /busy/i.test(String(error?.message || ''));

// ── 新建项目（ticket 045）──────────────────────────────────────────
// 名称必填，目录固定为当前目录：在哪个目录里点「+」，项目就建在哪个目录
// （目录决定位置）。同目录已有同名项目时拦在输入框下，不等到提交才报错。
// 创建项目本身不创建会话；成功后进入该项目视图（空项目可见）。取消 / 关闭
// 无副作用。没有当前目录、远程目录、或当前目录是数据目录下的托管路径时
// 不提供新建（新项目会落到别处），入口层同样门控，这里兜底。
export const phOpenNewProjectDialog = ({ onClosed } = {}) => {
  const currentAgent = window.getCurrentAgentRecord();
  if (!currentAgent || !window.isPhStyleWorkspaceAgent(currentAgent)) return;
  const isZh = getCurrentLanguage() === 'zh';
  const dirContext = getPhCurrentDirectoryContext(currentAgent);
  const dirPath = String(dirContext?.openDirectory || '').trim();
  if (!dirPath || getPhBrowsingTarget(currentAgent)?.remote) return;
  const managedHere = isPhManagedDirectory(dirPath);
  if (managedHere) return;

  // 从编辑弹窗点「新建项目」进来：取消 / 关闭回到编辑弹窗；创建成功则直接进入项目
  let returnToEdit = typeof onClosed === 'function';
  const dirNames = new Set((phProjectEntities.projects || [])
    .filter((p) => p.openDirectory && phDirIdOf(p.openDirectory) === dirContext.dirId)
    .map((p) => p.name));

  const host = _phPjHost('ph-new-project-host');
  const overlay = document.createElement('div');
  overlay.className = 'feature-detail-overlay';
  overlay.innerHTML = [
    '<form class="feature-detail-window ph-pj-window" role="dialog" aria-modal="true" aria-labelledby="ph-np-title" novalidate>',
    '<div class="feature-detail-head">',
    '<div class="feature-detail-head-left"><div>',
    '<div class="feature-detail-title" id="ph-np-title">' + (isZh ? '新建项目' : 'New project') + '</div>',
    _phPjDirlineHtml(dirPath),
    '</div></div>',
    '<button type="button" class="feature-detail-close" data-np="close" aria-label="' + (isZh ? '关闭' : 'Close') + '">' + _PH_PJ_ICON.close + '</button>',
    '</div>',
    '<div class="settings-section">',
    '<div class="settings-field">',
    '<label for="ph-np-name">' + (isZh ? '名称' : 'Name') + '</label>',
    '<div class="ph-np-name-combo">',
    '<span class="ph-np-avatar is-empty" id="ph-np-avatar" aria-hidden="true">' + _PH_PJ_ICON.box + '</span>',
    '<input type="text" id="ph-np-name" class="ph-np-name-input" autocomplete="off" maxlength="80" placeholder="' + (isZh ? '例如：官网改版' : 'e.g. Website redesign') + '" />',
    '</div>',
    '<div class="ph-pj-slot ph-pj-hint" id="ph-np-slot"></div>',
    '</div>',
    '</div>',
    '<div class="settings-actions ph-pj-actions">',
    '<button type="button" class="settings-btn settings-btn-secondary" data-np="close">' + (isZh ? '取消' : 'Cancel') + '</button>',
    '<button type="submit" class="settings-btn settings-btn-primary" id="ph-np-submit" disabled>' + (isZh ? '创建项目' : 'Create project') + '</button>',
    '</div>',
    '</form>',
  ].join('');
  host.appendChild(overlay);

  const input = overlay.querySelector('#ph-np-name');
  const avatarEl = overlay.querySelector('#ph-np-avatar');
  const slotEl = overlay.querySelector('#ph-np-slot');
  const submitBtn = overlay.querySelector('#ph-np-submit');
  const previousFocus = document.activeElement;
  const submitLabel = isZh ? '创建项目' : 'Create project';
  let creating = false;
  let errorText = '';

  const close = () => {
    overlay.remove();
    document.removeEventListener('keydown', onKeydown);
    if (previousFocus && previousFocus.isConnected) previousFocus.focus();
    if (returnToEdit) onClosed();
  };
  const onKeydown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
  };
  document.addEventListener('keydown', onKeydown);
  overlay.querySelectorAll('[data-np="close"]').forEach((btn) => btn.addEventListener('click', close));

  // 只更新头像 / 提示 / 按钮，不重建输入框（保持焦点与光标）
  const sync = () => {
    const name = String(input.value || '').trim();
    const conflict = name.length > 0 && dirNames.has(name);
    avatarEl.classList.toggle('is-empty', !name);
    avatarEl.innerHTML = name ? _phPjInitial(name) : _PH_PJ_ICON.box;
    slotEl.className = 'ph-pj-slot ph-pj-hint' + (conflict ? ' is-conflict' : '') + (errorText ? ' ph-pj-error' : '');
    slotEl.innerHTML = errorText
      ? escapeHtml(errorText)
      : conflict
        ? _PH_PJ_ICON.alert + '<span>' + (isZh ? '这个目录下已有同名项目，换一个名称。' : 'A project with this name already exists here. Pick another name.') + '</span>'
        : '';
    submitBtn.disabled = creating || !name || conflict;
  };
  input.addEventListener('input', () => { errorText = ''; sync(); });
  sync();
  input.focus();

  overlay.querySelector('form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = String(input.value || '').trim();
    if (creating || !name || dirNames.has(name)) return;
    creating = true;
    errorText = '';
    submitBtn.disabled = true;
    submitBtn.textContent = isZh ? '正在创建…' : 'Creating…';
    const isCurrent = beginPhNavigation(currentAgent.id);
    try {
      const payload = await _phPjJson('/protoclaw/ph_project/project_create', {
        agentId: currentAgent.id,
        name,
        workDirectory: dirPath,
      });
      // 创建即显式进入该项目：刷新实体缓存 → typed target → 项目会话切片。
      // 目标项目隐含其绑定目录，两个选择器随之同步。
      await ensurePhProjectEntitiesLoaded(true);
      returnToEdit = false;
      close();
      if (isCurrent()) await enterPhTarget(currentAgent, { type: 'project', id: payload.project.id });
      // 提示放在导航之后：「进入新项目」是主效果，通知出问题不能把它挡在后面
      if (ClawToast?.show) {
        ClawToast.show({ id: 'ph-project-created', title: (isZh ? '已创建项目「' : 'Project created: ') + name + (isZh ? '」' : ''), status: 'success', autoDismiss: 3000 });
      }
    } catch (error) {
      creating = false;
      submitBtn.textContent = submitLabel;
      const raw = String(error?.message || error);
      errorText = /directory|ENOENT|not exist|exist/i.test(raw)
        ? (isZh ? '创建失败，当前目录无法访问。' : 'Could not create the project: the current directory is not accessible.')
        : (isZh ? '创建失败：' : 'Could not create the project: ') + raw;
      sync();
    }
  });
};

export const phToggleModelSlot = async () => {
  const currentAgent = window.getCurrentAgentRecord();
  if (!currentAgent || !window.isPhStyleWorkspaceAgent(currentAgent)) {
    return;
  }
  
  const modelPresets = currentAgent.modelPresets || {};
  const defaultPreset = modelPresets.default || {};
  const primaryModel = typeof defaultPreset === 'string' ? defaultPreset : (defaultPreset.primary || '');
  const secondaryModel = typeof defaultPreset === 'string' ? '' : (defaultPreset.secondary || '');
  
  // 如果没有备选模型，打开配置面板
  if (!secondaryModel) {
    phOpenSettings({ initialTab: 'model' });
    return;
  }
  
  const isZh = getCurrentLanguage() === 'zh';
  const toastId = 'model-switch';
  
  // 显示切换中提示
  ClawToast.show({
    id: toastId,
    title: isZh ? '正在切换模型...' : 'Switching model...',
    status: 'loading',
    closable: false,
  });
  
  // 主备模型互换后，两个槽位都加载新模型预设的思考强度。
  const presets = getClawModelPresets();
  const presetEffort = (name) => presets.find(function(preset) { return preset.name === name; })?.thinkingEffort || null;
  const newDefaultPreset = {
    primary: secondaryModel || null,
    secondary: primaryModel || null,
    thinkingEffort: {
      primary: presetEffort(secondaryModel),
      secondary: presetEffort(primaryModel),
    },
  };
  
  const newModelPresets = {
    ...modelPresets,
    default: newDefaultPreset,
  };
  
  try {
    const resp = await fetch('/protoclaw/agent_model_presets', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: currentAgent.id,
        modelPresets: newModelPresets
      }),
    });
    const result = await resp.json();
    if (result.ok) {
      currentAgent.modelPresets = newModelPresets;
      // 刷新UI
      window.renderCurrentMainView();
      
      // 显示切换成功提示
      ClawToast.update(toastId, {
        status: 'success',
        title: isZh ? '模型已切换' : 'Model switched',
        description: secondaryModel,
        autoDismiss: 3000,
      });
    } else {
      throw new Error(result.error || 'Unknown error');
    }
  } catch (e) {
    console.error('Failed to toggle model slot:', e);
    ClawToast.update(toastId, {
      status: 'error',
      title: isZh ? '切换失败' : 'Switch failed',
      description: e?.message || String(e),
    });
  }
};

/**
 * 设置进程模式（共享 / 独立）
 * 从设置窗运行环境页的本地运行设置分页调用
 */
export const phSetProcessMode = async (processMode) => {
  const agent = window.getCurrentAgentRecord();
  if (!agent || !window.isPhStyleWorkspaceAgent(agent)) return;
  try {
    const response = await fetch('/protoclaw/agent_process_mode', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: getLogicalAgentId(agent), processMode }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      throw new Error(result.error || 'Failed to save process mode');
    }
    agent.processMode = result.processMode;
    const presets = getClawModelPresets();
    renderPhSettingsOverlay(agent, presets);
    window.renderCurrentMainView();
  } catch (error) {
    console.error('Failed to save process mode:', error);
    window.alert((getCurrentLanguage() === 'zh' ? '保存进程模式失败：' : 'Failed to save process mode: ') + (error?.message || error));
  }
};

// ── 项目归档 / 重命名（行菜单与编辑项目弹窗共用）────────────────────────
// 请求 → 刷新实体缓存 → 视图收口 → 提示。调用方只管自己的界面刷新（onDone），
// 不各写一套请求。
function _phPjToast(title, extra) {
  if (!ClawToast?.show) return;
  ClawToast.show({ id: 'ph-project-' + (extra?.id || Date.now()), title, status: 'success', autoDismiss: 3000, ...(extra || {}) });
}
function _phPjToastError(title) {
  if (!ClawToast?.show) return;
  ClawToast.show({ id: 'ph-project-error', title, status: 'error' });
}

export async function phProjectSetArchived(projectId, archived, { onDone } = {}) {
  const currentAgent = window.getCurrentAgentRecord();
  const isZh = getCurrentLanguage() === 'zh';
  const project = (phProjectEntities.projects || []).find((p) => p.id === projectId);
  if (!currentAgent || !project) return false;
  // 浏览目标是否会被作废，要在刷新实体缓存之前判断
  const target = getPhBrowsingTarget(currentAgent);
  const browsingInvalidated = Boolean(archived) && target?.type === 'project' && String(target.id || '') === projectId;
  try {
    await _phPjJson('/protoclaw/ph_project/project_archive', { agentId: currentAgent.id, projectId, archived });
    await ensurePhProjectEntitiesLoaded(true);
    onDone?.();
    if (archived) {
      // 撤销后这条提示就没有可撤销的事了，立即收掉
      _phPjToast((isZh ? '已归档「' : 'Archived "') + project.name + (isZh ? '」' : '"'), {
        id: 'archive',
        autoDismiss: 6000,
        action: {
          label: isZh ? '撤销' : 'Undo',
          onClick: () => {
            ClawToast.dismiss('ph-project-archive');
            phProjectSetArchived(projectId, false, { onDone });
          },
        },
      });
    } else {
      _phPjToast((isZh ? '已恢复「' : 'Restored "') + project.name + (isZh ? '」' : '"'), { id: 'restore' });
    }
    await _phManageRefreshViews(projectId, { browsingInvalidated });
    return true;
  } catch (error) {
    _phPjToastError((archived ? (isZh ? '归档失败：' : 'Archive failed: ') : (isZh ? '恢复失败：' : 'Restore failed: ')) + String(error?.message || error));
    return false;
  }
}

export async function phProjectRename(projectId, name) {
  const currentAgent = window.getCurrentAgentRecord();
  const project = (phProjectEntities.projects || []).find((p) => p.id === projectId);
  if (!currentAgent || !project) throw new Error(getCurrentLanguage() === 'zh' ? '项目不存在' : 'Project not found');
  const payload = await _phPjJson('/protoclaw/ph_project/project_rename', { agentId: currentAgent.id, projectId, name });
  project.name = payload.project.name;
  project.updatedAt = payload.project.updatedAt;
  await ensurePhProjectEntitiesLoaded(true);
  await _phManageRefreshViews(projectId);
  return project;
}

// ── 编辑项目（ticket 046：重命名 / 更改目录 / 项目配置 / 归档 / 删除）──────
// 只列当前目录下的项目（项目不跨目录）。归档可恢复，直接执行并给带「撤销」
// 的提示；删除默认只删项目，对话移到「默认项目」（目录会话），勾选后才连
// 对话一起删并要输入名称确认。二级视图（删除 / 更改目录）在同一弹窗内切换，
// 正文区高度沿用列表场景量得的值，弹窗不随视图切换跳变。
// options.focus：从下拉的行菜单直接打开时，落到某个项目的二级视图；
// options.showArchived：打开时展开已归档分组。
export const phOpenManageProjectsDialog = async (options = {}) => {
  const currentAgent = window.getCurrentAgentRecord();
  if (!currentAgent || !window.isPhStyleWorkspaceAgent(currentAgent)) return;
  const isZh = getCurrentLanguage() === 'zh';
  const dirPath = String(getPhCurrentDirectoryContext(currentAgent)?.openDirectory || '').trim();
  if (!dirPath) return;
  const dirId = phDirIdOf(dirPath);

  const state = {
    scene: 'list',      // list | delete | move
    menuFor: '',        // 展开更多菜单的项目；'__rename__' = 行内重命名
    focusId: '',        // 二级视图（删除 / 更改目录）作用的项目
    moveDir: '',        // 更改目录视图中已选的新目录
    wipe: false,        // 删除视图：是否连对话一起删
    deleteManagedDir: false,
    showArchived: false,
    listBodyH: 0,       // 列表场景量得的正文区高度，二级视图沿用
    bodyScroll: 0,      // 重绘前的列表滚动位置
    scrollToEnd: false, // 重绘后滚到底（展开已归档时）
    error: '',          // 二级视图里的失败提示
    preview: null,      // 删除影响预览（服务端；决定托管目录选项是否出现）
  };
  const focus = options.focus && (options.focus.scene === 'move' || options.focus.scene === 'delete') && options.focus.projectId
    ? options.focus : null;
  if (focus) { state.scene = focus.scene; state.focusId = focus.projectId; }
  if (options.showArchived) { state.showArchived = true; state.scrollToEnd = true; }

  const host = _phPjHost('ph-manage-projects-host');
  const overlay = document.createElement('div');
  overlay.className = 'feature-detail-overlay';
  host.appendChild(overlay);
  // 「…」菜单挂页面级浮层（fixed 定位，不占列表滚动区，z-index 高于弹窗遮罩）
  let portal = document.getElementById('ph-project-menu-portal');
  if (!portal) {
    portal = document.createElement('div');
    portal.id = 'ph-project-menu-portal';
    document.body.appendChild(portal);
  }
  const previousFocus = document.activeElement;
  // 列表滚动区的渐隐监听随每次重绘重挂，旧容器被替换前先摘掉
  let detachFade = () => {};

  const all = () => phProjectEntities.projects || [];
  const inDir = () => all().filter((p) => p.openDirectory && phDirIdOf(p.openDirectory) === dirId);
  const projectById = (id) => all().find((p) => p.id === id) || null;
  const focusProject = () => projectById(state.focusId);
  const currentProjectId = () => {
    const target = getPhBrowsingTarget(currentAgent);
    return target?.type === 'project' ? String(target.id || '') : '';
  };
  // 名称排序：拉丁字母 / 数字开头的在前，中文按拼音
  const latinFirst = (name) => (/^[a-z0-9]/i.test(name) ? 0 : 1);
  const byName = (a, b) => latinFirst(a.name) - latinFirst(b.name)
    || String(a.name).localeCompare(String(b.name), 'zh-Hans-CN');
  // 进行中的项目：当前项目置顶，其余按名称（项目多时找得到、位置稳定）
  const sortedActive = () => {
    const list = inDir().filter((p) => !p.archived).sort(byName);
    const index = list.findIndex((p) => p.id === currentProjectId());
    return index > 0 ? [list[index], ...list.slice(0, index), ...list.slice(index + 1)] : list;
  };
  const archivedInDir = () => inDir().filter((p) => p.archived).sort(byName);
  const countText = (n) => (isZh ? n + ' 个对话' : n + (n === 1 ? ' conversation' : ' conversations'));
  const sessionText = (p) => (p.sessionCount == null ? '' : p.sessionCount > 0 ? countText(p.sessionCount) : (isZh ? '还没有对话' : 'No conversations yet'));

  const toast = _phPjToast;
  const toastError = _phPjToastError;

  // ── 模板 ──────────────────────────────────────────────────────────
  const rowHtml = (p) => {
    const renaming = state.menuFor === '__rename__' && state.focusId === p.id;
    const isCurrent = p.id === currentProjectId() && !p.archived;
    const flags = (isCurrent ? '<span class="ph-ep-flag is-current">' + (isZh ? '当前' : 'Current') + '</span>' : '')
      + (p.archived ? '<span class="ph-ep-flag">' + (isZh ? '已归档' : 'Archived') + '</span>' : '');
    const info = renaming
      ? '<div class="ph-ep-row-info is-editing"><input class="ph-ep-rename-input" id="ph-ep-rename-input" value="' + escapeHtml(p.name) + '" autocomplete="off" aria-label="' + (isZh ? '项目名称' : 'Project name') + '"></div>'
      : '<div class="ph-ep-row-info"><div class="ph-ep-row-name"><span class="ph-ep-row-name-text" title="' + escapeHtml(p.name) + '">' + escapeHtml(p.name) + '</span>' + flags + '</div>'
        + (sessionText(p) ? '<div class="ph-ep-row-meta">' + sessionText(p) + '</div>' : '') + '</div>';
    const tail = renaming
      ? '<div class="ph-ep-row-tail">'
        + '<button type="button" class="ph-ep-icon-btn" data-ep="rename-save" data-id="' + escapeHtml(p.id) + '" aria-label="' + (isZh ? '保存名称' : 'Save name') + '" title="' + (isZh ? '保存（Enter）' : 'Save (Enter)') + '">' + _PH_PJ_ICON.check + '</button>'
        + '<button type="button" class="ph-ep-icon-btn" data-ep="rename-cancel" aria-label="' + (isZh ? '取消重命名' : 'Cancel renaming') + '" title="' + (isZh ? '取消（Esc）' : 'Cancel (Esc)') + '">' + _PH_PJ_ICON.close + '</button></div>'
      : '<div class="ph-ep-row-tail"><div class="ph-ep-menu-anchor">'
        + '<button type="button" class="ph-ep-icon-btn' + (state.menuFor === p.id ? ' is-menu-open' : '') + '" data-ep="more" data-id="' + escapeHtml(p.id) + '" aria-label="' + (isZh ? '更多操作' : 'More actions') + '" aria-haspopup="menu" aria-expanded="' + (state.menuFor === p.id ? 'true' : 'false') + '">' + _PH_PJ_ICON.more + '</button></div></div>';
    return '<div class="ph-ep-row' + (p.archived ? ' is-archived' : '') + '">'
      + '<div class="ph-project-dropdown-avatar">' + _phPjInitial(p.name) + '</div>' + info + tail + '</div>';
  };

  const menuHtml = (p) => {
    const item = (act, label, icon, danger) => '<button type="button" class="ph-ep-menu-item' + (danger ? ' is-danger' : '') + '" role="menuitem" data-ep="' + act + '" data-id="' + escapeHtml(p.id) + '">' + icon + '<span>' + label + '</span></button>';
    const sep = '<div class="ph-ep-menu-sep" role="separator"></div>';
    const items = p.archived
      ? [item('menu-restore', isZh ? '恢复' : 'Restore', _PH_PJ_ICON.restore), sep, item('menu-delete', isZh ? '删除…' : 'Delete…', _PH_PJ_ICON.trash, true)]
      : [item('menu-rename', isZh ? '重命名' : 'Rename', _PH_PJ_ICON.pencil),
        item('menu-move', isZh ? '更改目录…' : 'Change directory…', _PH_PJ_ICON.folderMove),
        item('menu-config', isZh ? '项目配置…' : 'Project settings…', _PH_PJ_ICON.gear),
        sep,
        item('menu-archive', isZh ? '归档' : 'Archive', _PH_PJ_ICON.archive),
        item('menu-delete', isZh ? '删除…' : 'Delete…', _PH_PJ_ICON.trash, true)];
    return '<div class="ph-ep-menu" role="menu">' + items.join('') + '</div>';
  };

  // 删除视图：默认只删项目，对话移到「默认项目」；勾选后才连对话一起删（要输入名称确认）
  const deleteViewHtml = (p) => {
    const n = state.preview ? (Array.isArray(state.preview.sessions) ? state.preview.sessions.length : 0) : (p.sessionCount || 0);
    const managed = state.preview?.managedDirectory || null;
    const rows = [];
    if (n > 0) {
      rows.push(state.wipe
        ? '<div class="ph-ep-impact-row is-remove">' + _PH_PJ_ICON.trash + '<span><strong>' + countText(n) + '</strong>' + (isZh ? '和它们的记录' : ' and their history') + '</span></div>'
        : '<div class="ph-ep-impact-row is-keep">' + _PH_PJ_ICON.check + '<span><strong>' + countText(n) + '</strong>' + (isZh ? '会移到「默认项目」，记录保留' : ' move to the default project; history is kept') + '</span></div>');
    }
    rows.push('<div class="ph-ep-impact-row is-remove">' + _PH_PJ_ICON.trash + '<span>' + (isZh ? '项目设置' : 'Project settings') + '</span></div>');
    rows.push('<div class="ph-ep-impact-row is-keep">' + _PH_PJ_ICON.check + '<span>' + (isZh ? '目录里的文件不受影响' : 'Files in the directory are not touched') + '</span></div>');
    let html = '<div class="settings-section"><div class="ph-ep-impact">' + rows.join('') + '</div>';
    if (n > 0) {
      html += '<div class="settings-checkbox"><input type="checkbox" id="ph-ep-del-wipe"' + (state.wipe ? ' checked' : '') + '>'
        + '<label for="ph-ep-del-wipe">' + (isZh ? '同时删除这 ' + n + ' 个对话' : 'Also delete these ' + n + ' conversations') + '</label></div>';
      if (state.wipe) {
        html += '<div class="settings-field"><label for="ph-ep-del-confirm">' + (isZh ? '输入 <strong>' : 'Type <strong>') + escapeHtml(p.name) + (isZh ? '</strong> 确认删除对话' : '</strong> to confirm deleting the conversations') + '</label>'
          + '<input type="text" id="ph-ep-del-confirm" class="settings-input" autocomplete="off" placeholder="' + escapeHtml(p.name) + '"></div>';
        // 托管目录（数据目录下由服务端分配的项目目录）：连对话一起删、且没有别的
        // 引用时才提供一并删除；外部目录绝不删，不出现这个选项
        if (managed?.deletable) {
          html += '<div class="settings-checkbox"><input type="checkbox" id="ph-ep-del-dir"' + (state.deleteManagedDir ? ' checked' : '') + '>'
            + '<label for="ph-ep-del-dir">' + (isZh ? '同时删除项目的工作目录（数据目录下的托管目录）' : 'Also delete the project working directory (managed, under the data directory)') + '</label></div>';
        }
      }
    }
    return html + (state.error ? '<div class="ph-pj-slot ph-pj-hint ph-pj-error">' + escapeHtml(state.error) + '</div>' : '') + '</div>';
  };

  const moveViewHtml = (p) => [
    '<div class="settings-section">',
    '<div class="settings-field"><label>' + (isZh ? '当前目录' : 'Current directory') + '</label>' + _phPjLocationHtml(p.openDirectory || dirPath) + '</div>',
    '<div class="settings-field"><label for="ph-ep-move-dir">' + (isZh ? '新目录' : 'New directory') + '</label>',
    '<div class="ph-pj-dir-row">',
    '<input type="text" id="ph-ep-move-dir" class="settings-input" readonly placeholder="' + (isZh ? '还没有选择目录' : 'No directory selected yet') + '" value="' + escapeHtml(state.moveDir) + '">',
    '<button type="button" class="settings-btn settings-btn-secondary" data-ep="move-pick">' + (isZh ? '选择目录…' : 'Choose directory…') + '</button>',
    '</div></div>',
    '<div class="ph-pj-hint">' + (isZh ? '更改后，这个项目的对话会在新目录里运行。有对话正在执行时，要等它结束才能更改。' : 'Conversations of this project will run in the new directory. Wait for running conversations to finish before changing it.') + '</div>',
    (state.error ? '<div class="ph-pj-slot ph-pj-hint ph-pj-error">' + escapeHtml(state.error) + '</div>' : ''),
    '</div>',
  ].join('');

  const listHtml = () => {
    if (!phProjectEntities.loaded) {
      return '<div class="ph-ep-body"><div class="ph-pj-hint">' + (isZh ? '加载中…' : 'Loading…') + '</div></div>';
    }
    const projects = inDir();
    if (!projects.length) {
      // 空目录：中间有「新建项目」、右上有关闭，底部不放按钮
      return '<div class="ph-ep-body"><div class="ph-ep-empty"><div class="ph-ep-empty-icon">' + _PH_PJ_ICON.folderPlus + '</div>'
        + '<div class="ph-ep-empty-title">' + (isZh ? '这个目录下还没有项目' : 'No projects in this directory yet') + '</div>'
        + '<button type="button" class="settings-btn settings-btn-primary" data-ep="new">' + (isZh ? '新建项目' : 'New project') + '</button></div></div>';
    }
    const archived = archivedInDir();
    let rows = sortedActive().map(rowHtml).join('');
    if (archived.length) {
      rows += '<button type="button" class="ph-ep-group' + (state.showArchived ? ' is-open' : '') + '" data-ep="toggle-archived" aria-expanded="' + (state.showArchived ? 'true' : 'false') + '">'
        + _PH_PJ_ICON.chevron + '<span>' + (isZh ? '已归档' : 'Archived') + '</span><span class="ph-ep-group-count">' + archived.length + '</span></button>';
      if (state.showArchived) rows += archived.map(rowHtml).join('');
    }
    return '<div class="ph-ep-body" data-scroll-fade><div class="ph-ep-rows">' + rows + '</div></div>';
  };

  const dialogHtml = () => {
    let p = focusProject();
    if ((state.scene === 'delete' || state.scene === 'move') && !p) { state.scene = 'list'; state.menuFor = ''; }
    const scene = state.scene;
    if (scene === 'list') p = null;
    const hasProjects = phProjectEntities.loaded && inDir().length > 0;
    let back = '';
    let title = isZh ? '编辑项目' : 'Edit projects';
    let subtitle = _phPjDirlineHtml(dirPath);
    let body = listHtml();
    let split = hasProjects;
    // 列表场景底部：左「新建项目」右「完成」；空目录不放按钮
    let actions = hasProjects
      ? '<button type="button" class="settings-btn settings-btn-secondary" data-ep="new">' + (isZh ? '新建项目' : 'New project') + '</button>'
        + '<button type="button" class="settings-btn settings-btn-primary" data-ep="close">' + (isZh ? '完成' : 'Done') + '</button>'
      : '';
    const backBtn = '<button type="button" class="feature-detail-close ph-ep-back" data-ep="back" aria-label="' + (isZh ? '返回' : 'Back') + '">' + _PH_PJ_ICON.back + '</button>';
    if (scene === 'delete' && p) {
      const wipe = state.wipe && ((state.preview?.sessions?.length) || p.sessionCount || 0) > 0;
      back = backBtn;
      title = isZh ? '删除项目' : 'Delete project';
      subtitle = '<div class="feature-detail-subtitle">' + (wipe
        ? (isZh ? '「<strong>' : '<strong>') + escapeHtml(p.name) + (isZh ? '</strong>」和它的对话删除后无法恢复。' : '</strong> and its conversations will be permanently deleted.')
        : (isZh ? '「<strong>' : '<strong>') + escapeHtml(p.name) + (isZh ? '</strong>」将被删除。' : '</strong> will be deleted.')) + '</div>';
      body = '<div class="ph-ep-body is-sub">' + deleteViewHtml(p) + '</div>';
      split = false;
      actions = '<button type="button" class="settings-btn settings-btn-secondary" data-ep="back">' + (isZh ? '取消' : 'Cancel') + '</button>'
        + '<button type="button" class="settings-btn settings-btn-danger" id="ph-ep-del-submit" data-ep="del-submit"' + (wipe ? ' disabled' : '') + '>'
        + (wipe ? (isZh ? '删除项目和对话' : 'Delete project and conversations') : (isZh ? '删除项目' : 'Delete project')) + '</button>';
    } else if (scene === 'move' && p) {
      back = backBtn;
      title = isZh ? '更改目录' : 'Change directory';
      subtitle = '<div class="feature-detail-subtitle">' + (isZh ? '把「<strong>' : 'Move <strong>') + escapeHtml(p.name) + (isZh ? '</strong>」移到另一个目录。' : '</strong> to another directory.') + '</div>';
      body = '<div class="ph-ep-body is-sub">' + moveViewHtml(p) + '</div>';
      split = false;
      actions = '<button type="button" class="settings-btn settings-btn-secondary" data-ep="back">' + (isZh ? '取消' : 'Cancel') + '</button>'
        + '<button type="button" class="settings-btn settings-btn-primary" id="ph-ep-move-submit" data-ep="move-submit"' + (state.moveDir ? '' : ' disabled') + '>' + (isZh ? '确认更改' : 'Change directory') + '</button>';
    }
    return '<div class="feature-detail-window ph-pj-window" role="dialog" aria-modal="true" aria-labelledby="ph-ep-title">'
      + '<div class="feature-detail-head"><div class="feature-detail-head-left">' + back
      + '<div><div class="feature-detail-title" id="ph-ep-title">' + title + '</div>' + subtitle + '</div></div>'
      + '<button type="button" class="feature-detail-close" data-ep="close" aria-label="' + (isZh ? '关闭' : 'Close') + '">' + _PH_PJ_ICON.close + '</button></div>'
      + body
      + (actions ? '<div class="settings-actions ph-pj-actions' + (split ? ' split' : '') + '">' + actions + '</div>' : '')
      + '</div>';
  };

  // 「…」菜单按按钮位置定位：优先留在弹窗范围内，下方放不下就向上展开
  const placeMenu = () => {
    const anchor = overlay.querySelector('[data-ep="more"][aria-expanded="true"]');
    const p = anchor ? projectById(state.menuFor) : null;
    if (!anchor || !p) return;
    portal.innerHTML = menuHtml(p);
    const menu = portal.firstElementChild;
    const rect = anchor.getBoundingClientRect();
    const win = overlay.querySelector('.ph-pj-window').getBoundingClientRect();
    const limit = Math.min(win.bottom, window.innerHeight);
    let top = rect.bottom + 4;
    if (top + menu.offsetHeight > limit - 8) top = rect.top - 4 - menu.offsetHeight;
    let left = rect.right - menu.offsetWidth;
    if (left < win.left + 8) left = win.left + 8;
    if (left < 8) left = 8;
    menu.style.top = top + 'px';
    menu.style.left = left + 'px';
  };

  // ── 渲染与接线 ────────────────────────────────────────────────────
  const wire = () => {
    const bodyEl = overlay.querySelector('.ph-ep-body');
    if (state.scene === 'list') {
      // 列表场景：首次按内容量定高（CSS 夹在 200–440px），之后保持不变
      if (!state.listBodyH) state.listBodyH = bodyEl.offsetHeight;
      bodyEl.style.height = state.listBodyH + 'px';
      if (state.scrollToEnd) { bodyEl.scrollTop = bodyEl.scrollHeight; state.scrollToEnd = false; }
      else if (state.bodyScroll) bodyEl.scrollTop = state.bodyScroll;
      state.bodyScroll = bodyEl.scrollTop;
      // 边缘渐隐按滚动状态开关（程序设置滚动位置不保证派发 scroll 事件，这里同步量一次）
      detachFade = attachScrollFade(bodyEl);
      syncScrollFade(bodyEl);
      // 列表一滚动菜单就收起（浮层不跟着行走）；恢复滚动位置本身也触发一次
      // scroll，按位置判断把它排除掉
      bodyEl.addEventListener('scroll', () => {
        if (!state.menuFor || Math.abs(bodyEl.scrollTop - state.bodyScroll) < 1) return;
        state.bodyScroll = bodyEl.scrollTop;
        state.menuFor = '';
        render();
      }, { passive: true });
      const renameInput = overlay.querySelector('#ph-ep-rename-input');
      const saveBtn = overlay.querySelector('[data-ep="rename-save"]');
      if (renameInput && saveBtn) {
        const sync = () => {
          const name = String(renameInput.value || '').trim();
          const clash = inDir().some((p) => p.id !== state.focusId && p.name === name);
          saveBtn.disabled = !name || clash;
        };
        renameInput.addEventListener('input', sync);
        sync();
        renameInput.focus();
        renameInput.setSelectionRange(renameInput.value.length, renameInput.value.length);
      }
      placeMenu();
    } else if (state.listBodyH) {
      // 二级视图：不比列表场景矮（弹窗不跳变）；内容确实放不下时才长高
      bodyEl.style.minHeight = state.listBodyH + 'px';
    }
    const confirmInput = overlay.querySelector('#ph-ep-del-confirm');
    const delSubmit = overlay.querySelector('#ph-ep-del-submit');
    if (confirmInput && delSubmit) {
      confirmInput.addEventListener('input', () => {
        delSubmit.disabled = String(confirmInput.value || '').trim() !== focusProject()?.name;
      });
      confirmInput.focus();
    }
    const wipeBox = overlay.querySelector('#ph-ep-del-wipe');
    if (wipeBox) {
      wipeBox.addEventListener('change', () => {
        state.wipe = wipeBox.checked;
        state.error = '';
        render();
        if (!state.wipe) overlay.querySelector('#ph-ep-del-wipe')?.focus();
      });
    }
    const dirBox = overlay.querySelector('#ph-ep-del-dir');
    if (dirBox) dirBox.addEventListener('change', () => { state.deleteManagedDir = dirBox.checked; });
  };

  const render = () => {
    portal.innerHTML = '';
    // 菜单（含重命名态）只属于项目列表视图
    if (state.scene !== 'list') state.menuFor = '';
    detachFade();
    overlay.innerHTML = dialogHtml();
    wire();
  };

  // 删除影响预览：只决定托管目录选项是否出现，拿不到就不显示该项
  const loadPreview = async (projectId) => {
    try {
      const response = await fetch('/protoclaw/ph_project/project_delete_preview?agentId=' + encodeURIComponent(currentAgent.id) + '&projectId=' + encodeURIComponent(projectId));
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.ok) throw new Error(payload?.error || ('HTTP ' + response.status));
      if (state.scene === 'delete' && state.focusId === projectId) {
        state.preview = payload;
        render();
      }
    } catch { /* 预览失败不影响删除本身 */ }
  };

  const backToList = () => {
    state.scene = 'list';
    state.menuFor = '';
    state.moveDir = '';
    state.wipe = false;
    state.deleteManagedDir = false;
    state.error = '';
    state.preview = null;
    render();
  };

  const close = () => {
    detachFade();
    overlay.remove();
    portal.innerHTML = '';
    document.removeEventListener('keydown', onKeydown);
    document.removeEventListener('click', onDocumentClick);
    window.removeEventListener('resize', onResize);
    if (previousFocus && previousFocus.isConnected) previousFocus.focus();
  };
  const onResize = () => { if (state.menuFor && state.menuFor !== '__rename__') render(); };
  const onKeydown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      // Esc 逐级退出：二级视图 → 菜单 / 重命名 → 关闭
      if (state.scene !== 'list') { backToList(); return; }
      if (state.menuFor) { state.menuFor = ''; render(); return; }
      close();
    } else if (event.key === 'Enter' && event.target?.id === 'ph-ep-rename-input') {
      event.preventDefault();
      const saveBtn = overlay.querySelector('[data-ep="rename-save"]');
      if (saveBtn && !saveBtn.disabled) saveBtn.click();
    }
  };
  const onDocumentClick = (event) => {
    const btn = event.target.closest('[data-ep]');
    // 点在菜单外：先收起菜单；点到的若是弹窗内按钮，收起后继续处理它
    if (state.menuFor && state.menuFor !== '__rename__'
      && !event.target.closest('.ph-ep-menu-anchor') && !event.target.closest('.ph-ep-menu')) {
      state.menuFor = '';
      render();
      if (!btn || !host.contains(btn)) return;
    }
    if (!btn || (!host.contains(btn) && !portal.contains(btn))) return;
    handleAction(String(btn.getAttribute('data-ep') || ''), btn.getAttribute('data-id') || '', btn);
  };

  const handleAction = async (action, id, btn) => {
    // 二级视图的确认按钮（删除 / 更改目录）不带 data-id：按当前打开的项目解析
    const projectId = id || state.focusId;
    const project = projectById(projectId);
    switch (action) {
      case 'close': close(); return;
      case 'back': backToList(); return;
      case 'new': {
        close();
        phOpenNewProjectDialog({ onClosed: () => phOpenManageProjectsDialog() });
        return;
      }
      case 'more':
        state.menuFor = state.menuFor === id ? '' : id;
        render();
        return;
      case 'toggle-archived':
        // 展开时滚到底，让露出来的已归档项目进入视野
        state.showArchived = !state.showArchived;
        state.scrollToEnd = state.showArchived;
        render();
        return;
      case 'menu-rename':
        state.menuFor = '__rename__';
        state.focusId = id;
        render();
        return;
      case 'rename-cancel':
        state.menuFor = '';
        render();
        return;
      case 'menu-config':
        close();
        phOpenProjectConfig(id);
        return;
      case 'menu-move':
        state.scene = 'move';
        state.focusId = id;
        state.moveDir = '';
        state.menuFor = '';
        state.error = '';
        render();
        return;
      case 'move-pick':
        try {
          const result = await invoke('select_directory');
          const chosen = Array.isArray(result?.paths) ? String(result.paths[0] || '').trim() : (typeof result?.path === 'string' ? result.path.trim() : '');
          if (chosen && state.scene === 'move') { state.moveDir = chosen; state.error = ''; render(); }
        } catch { /* 用户取消选择器：无副作用 */ }
        return;
      default:
        break;
    }
    if (!project) return;

    if (action === 'rename-save') {
      const renameInput = overlay.querySelector('#ph-ep-rename-input');
      const name = String(renameInput?.value || '').trim();
      if (!name || name === project.name) { state.menuFor = ''; render(); return; }
      btn.disabled = true;
      try {
        const renamed = await phProjectRename(id, name);
        state.menuFor = '';
        render();
        toast((isZh ? '已重命名为「' : 'Renamed to "') + renamed.name + (isZh ? '」' : '"'), { id: 'rename' });
      } catch (error) {
        toastError((isZh ? '重命名失败：' : 'Rename failed: ') + String(error?.message || error));
        render();
      }
      return;
    }
    if (action === 'move-submit') {
      if (!state.moveDir) return;
      btn.disabled = true;
      try {
        await _phPjJson('/protoclaw/ph_project/project_rebind', { agentId: currentAgent.id, projectId, workDirectory: state.moveDir });
        await ensurePhProjectEntitiesLoaded(true);
        // 项目离开了当前目录：回到列表重新量高
        state.scene = 'list';
        state.listBodyH = 0;
        state.moveDir = '';
        state.error = '';
        render();
        toast((isZh ? '已更改目录，「' : 'Directory changed; "') + project.name + (isZh ? '」已移出当前目录' : '" left this directory'), { id: 'move' });
        await _phManageRefreshViews(projectId);
      } catch (error) {
        state.error = _phPjIsBusyError(error)
          ? (isZh ? '有对话正在执行，等它结束才能更改目录。' : 'A conversation is running. Wait for it to finish before changing the directory.')
          : (isZh ? '更改失败：' : 'Could not change the directory: ') + String(error?.message || error);
        render();
      }
      return;
    }
    if (action === 'menu-archive' || action === 'menu-restore') {
      state.menuFor = '';
      render();
      await phProjectSetArchived(id, action === 'menu-archive', {
        // 「撤销」走同一个共用函数；弹窗还开着就按新数据重画列表
        onDone: () => { if (overlay.isConnected) render(); },
      });
      return;
    }
    if (action === 'menu-delete') {
      state.scene = 'delete';
      state.focusId = id;
      state.menuFor = '';
      state.wipe = false;
      state.deleteManagedDir = false;
      state.error = '';
      state.preview = null;
      render();
      loadPreview(id);
      return;
    }
    if (action === 'del-submit') {
      const wipe = state.wipe;
      if (wipe && String(overlay.querySelector('#ph-ep-del-confirm')?.value || '').trim() !== project.name) return;
      const browsingInvalidated = currentProjectId() === projectId;
      btn.disabled = true;
      btn.textContent = isZh ? '正在删除…' : 'Deleting…';
      try {
        const payload = await _phPjJson('/protoclaw/ph_project/project_delete', {
          agentId: currentAgent.id,
          projectId,
          // 默认只删项目，对话移到「默认项目」；勾选后才连对话一起删
          keepSessions: !wipe,
          deleteManagedDirectory: wipe && state.deleteManagedDir,
        });
        await ensurePhProjectEntitiesLoaded(true);
        const count = Array.isArray(payload?.keptSessions) && payload.keptSessions.length > 0
          ? payload.keptSessions.length
          : (state.preview?.sessions?.length || project.sessionCount || 0);
        state.scene = 'list';
        state.listBodyH = 0;
        state.wipe = false;
        state.deleteManagedDir = false;
        state.error = '';
        state.preview = null;
        render();
        // 提示条只有一行（约 20 个汉字的宽度），只报结果本身；「目录里的文件不受影响」
        // 已在删除视图里说明，这里不重复，工作目录真被删了才提。
        toast(wipe
          ? (isZh ? '已删除「' : 'Deleted "') + project.name + (isZh ? '」和它的 ' + count + ' 个对话' : '" and its ' + count + ' conversations')
            + (payload?.managedDirectory?.deleted ? (isZh ? '，含工作目录' : ', incl. the working directory') : '')
          : (isZh ? '已删除「' : 'Deleted "') + project.name + (isZh ? '」' : '"')
            + (count > 0 ? (isZh ? '，' + count + ' 个对话已移到默认项目' : '; ' + count + ' conversations moved to the default project') : ''), { id: 'delete' });
        await _phManageRefreshViews(projectId, { browsingInvalidated });
      } catch (error) {
        state.error = _phPjIsBusyError(error)
          ? (isZh ? '有对话正在执行，等它结束再删除。' : 'A conversation is running. Wait for it to finish before deleting.')
          : (isZh ? '删除失败：' : 'Could not delete: ') + String(error?.message || error);
        render();
      }
    }
  };

  document.addEventListener('keydown', onKeydown);
  document.addEventListener('click', onDocumentClick);
  window.addEventListener('resize', onResize);
  render();
  // 从下拉的行菜单直接落到删除视图：影响预览要在这里拉一次
  if (state.scene === 'delete' && state.focusId) loadPreview(state.focusId);
  // 每次打开都强制刷新项目列表：对话数随新建 / 删除对话变化，别处也可能增删了
  // 项目，不刷新的话重新打开看到的还是旧数据。仍停在列表、没打开菜单时按新数据
  // 重量一次高度（行数可能变了）。
  await ensurePhProjectEntitiesLoaded(true);
  if (overlay.isConnected && state.scene === 'list' && !state.menuFor) {
    state.listBodyH = 0;
    render();
  }
};

// 项目增删改后的视图收口：受导航守卫约束；正在浏览被归档 / 删除的项目时，
// 浏览目标已作废，清掉后按目录事实重拉切片，否则只让工作空间缓存失效。
async function _phManageRefreshViews(affectedProjectId, { browsingInvalidated = false } = {}) {
  const epoch = _navigationGuardEpoch;
  await ensurePhProjectEntitiesLoaded(true);
  if (epoch !== _navigationGuardEpoch) return;
  const agent = window.getCurrentAgentRecord();
  if (!agent) {
    setLastRenderedWorkspaceHtml('');
    window.renderCurrentMainView();
    return;
  }
  if (browsingInvalidated) {
    clearPhBrowsingTarget(agent.id);
    const target = getPhBrowsingTarget(agent);
    const loaded = await phLoadProjectSessions(target?.type === 'project'
      ? { projectId: target.id }
      : { projectDir: target?.openDirectory || '' });
    if (!loaded) {
      setLastRenderedWorkspaceHtml('');
      window.renderCurrentMainView();
    }
    return;
  }
  if (affectedProjectId) {
    const target = getPhBrowsingTarget(agent);
    if (target?.type === 'project' && target.id === affectedProjectId) {
      // 当前正浏览该项目：会话切片刷新（改绑后实例已安全失效，列表按新目录事实重拉）
      const loaded = await phLoadProjectSessions({ projectId: affectedProjectId });
      if (!loaded) {
        setLastRenderedWorkspaceHtml('');
        window.renderCurrentMainView();
      }
      return;
    }
  }
  setLastRenderedWorkspaceHtml('');
  window.renderCurrentMainView();
}

// —— 桥接期兼容面（kernel-state 访问器桥，domain: ph-project-actions）——
// 保留原因：动作入口仍由 classic 消费方在调用时点取用。逐键消费面：
//   phOpenProjectDirectory    ← classic desktop-open
//   phSwitchProject           ← classic sidebar-render
//   phLoadProjectSessions     ← classic sidebar-render（重进工作空间按浏览切片拉取）
//   phSetupLoadMoreAutoScroll ← classic app-ui（workspace surface 全量替换后重挂哨兵）
// 无桥（唯一消费在本批内或仅模板注册块自用）：phOpenDirectorySubmenu / phScheduleDirectorySubmenuClose /
//   phOpenInExplorer / phFetchSessionsPage（模块私有）。
// 已改 direct import（不再经 window）：session-list-render 的会话列表动作块
//   （phOpenSettings / phOpenProject / phLoadMoreSessions / phToggleProjectDropdown /
//   phOpenNewProjectDialog / phToggleModelSlot / phOpenManageProjectsDialog）、
//   ph-settings 的四个动作处理器，对应 defineKey 已注销。
// 说明：ph-project-actions ⇄ ph-settings 的静态环已存在（本模块 import ph-settings，
//   ph-settings import 本模块的四个动作入口），两侧只在函数体/动作回调内引用对方，
//   顶层无环内绑定读取。
const bridgeApi = {
  phOpenProjectDirectory,
  phSwitchProject,
  phLoadProjectSessions,
  phSetupLoadMoreAutoScroll,
};
window.KernelState.defineKey('ph-project-actions', 'phOpenProjectDirectory', phOpenProjectDirectory);
window.KernelState.defineKey('ph-project-actions', 'phSwitchProject', phSwitchProject);
window.KernelState.defineKey('ph-project-actions', 'phLoadProjectSessions', phLoadProjectSessions);
window.KernelState.defineKey('ph-project-actions', 'phSetupLoadMoreAutoScroll', phSetupLoadMoreAutoScroll);
window.KernelState.claim('ph-project-actions', {
  get: (key) => bridgeApi[key],
  set: (key, value) => { bridgeApi[key] = value; },
});
