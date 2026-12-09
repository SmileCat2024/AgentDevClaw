/**
 * workspace-surface-mode.js — 聊天 / 工作空间表面判定与单元模式（tab）解析。
 *
 * 表面查询不是纯读：没有活动对话占据界面时，带标签页的工作空间可能会经
 * ensureUnitMode 同步补齐默认标签，或在无法进入聊天时把标签校正到工作空间页。
 * 渲染和导航依赖这次同步校正。主动切换模式（保存或恢复阅读位置、刷新面板）
 * 由 app-ui 的 setPreferredUnitMode 负责。
 * 本模块不依赖页面外壳、项目加载器或会话列表渲染。
 */
// 装载序是语义：app-core 的跨域 defineKey 必须早于各状态 owner 的 claim（认领时
// 吸收注册初值）；反序会让 defineKey 在已认领的域上运行期覆写模块状态。生产由
// index.html 的 module 标签序表达，这里由 import 顺序表达。
import {
  getCurrentUnitUi,
  hasPendingSessionNavigation,
  isTablessHostSurface,
  isUiOnlyUnit,
} from '../app-core.js';
import { readConversationVisit } from './conversation-visit.js';
import { currentMessages } from './session-view-storage.js';
import { currentRuntimeAgentId } from './orchestration-state.js';
import { allAgents, focusedAgentId, readOnlyMode } from './agent-store-state.js';
import { currentWorkspaceTab, setCurrentWorkspaceTab, unitModePreferences } from './render-entry-state.js';
import { normalizeAgentIdentity } from './identity.js';

/**
 * 宿主记录：`focusedAgentId` 在 `allAgents` 里的那一条。
 *
 * 与 app-main 的 `getCurrentHostAgentRecord` 同一实现（app-main 的桥键改为
 * 转发本导出，不再另存一份）；`getCurrentAgentRecord` 是它在 app-main 里的别名，
 * 旧消费方仍经 app-main 的桥键取用，本模块的默认参数直接读这一份。
 */
export function getCurrentHostAgentRecord() {
  const hostId = normalizeAgentIdentity(focusedAgentId);
  if (!hostId) return null;
  return allAgents.find((agent) => normalizeAgentIdentity(agent?.id) === hostId) || null;
}

export const getCurrentAgentRecord = getCurrentHostAgentRecord;

export function getUnitPreferenceKey(agent = getCurrentAgentRecord()) {
  if (!agent) return null;
  return agent.source === 'prebuilt' ? agent.id : (agent.id || null);
}

function getPreferredUnitMode(agent = getCurrentAgentRecord()) {
  const key = getUnitPreferenceKey(agent);
  return key ? (unitModePreferences[key] || null) : null;
}

export function getUnitTabs(agent = getCurrentAgentRecord()) {
  const ui = getCurrentUnitUi(agent);
  const tabs = Array.isArray(ui?.tabs) ? ui.tabs : [];
  return tabs
    .map((tab) => typeof tab === 'string' ? { id: tab, label: tab } : tab)
    .filter((tab) => tab && tab.id);
}

export function getPassiveWorkspaceSurfaceMode(agent = getCurrentAgentRecord()) {
  const ui = getCurrentUnitUi(agent);
  const tabs = getUnitTabs(agent);
  const nonChatTabs = tabs.filter((tab) => tab.id !== 'chat');
  if (ui?.entry && ui.entry !== 'chat' && nonChatTabs.some((tab) => tab.id === ui.entry)) {
    return ui.entry;
  }
  return nonChatTabs[0]?.id || 'home';
}

/**
 * `agent.workspace_sessions.sessions` 的数组读取（session-ui.getWorkspaceSessions
 * 的数据口径）。聊天门控只需要「有没有会话」，随门控一起下沉，避免本模块把
 * session-ui（C1 成员）的整条依赖图拉进来。
 */
function getWorkspaceSessionList(agent) {
  return Array.isArray(agent?.workspace_sessions?.sessions) ? agent.workspace_sessions.sessions : [];
}

/**
 * 是否可进入该单元的聊天表面。
 *
 * 新建 / 待提交的会话在 runtime 连上之前就是合法聊天目标（`hasPendingSessionNavigation`），
 * 否则按会话列表判定；UI-only 单元没有聊天面。语义原样搬自 project-data。
 */
export function canEnterWorkspaceChat(agent = getCurrentAgentRecord()) {
  const ui = getCurrentUnitUi(agent);
  if (!ui) return true;
  if (isUiOnlyUnit(agent)) return false;
  if (hasPendingSessionNavigation(agent)) return true;
  return getWorkspaceSessionList(agent).length > 0;
}

export function getDefaultUnitMode(agent = getCurrentAgentRecord()) {
  const ui = getCurrentUnitUi(agent);
  if (!ui) return 'chat';
  if (isTablessHostSurface(agent)) {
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

/**
 * 当前单元模式（tab），必要时**写回** `currentWorkspaceTab`。
 * 返回值就是校正后的 tab；ui 缺席时返回 null 并把 tab 置 null。
 */
export function ensureUnitMode(agent = getCurrentAgentRecord()) {
  const ui = getCurrentUnitUi(agent);
  if (!ui) {
    setCurrentWorkspaceTab(null);
    return null;
  }

  if (isTablessHostSurface(agent)) {
    setCurrentWorkspaceTab(isChatSurfaceActive(agent)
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

/** 已打开的对话只属于它自己的单元：别人的对话不占据本单元的聊天表面。 */
function ownsConversationSurface(agent) {
  const visit = readConversationVisit();
  return !!visit && (!agent || agent.id === visit.agentId);
}

export function shouldRenderWorkspaceSurface(agent = getCurrentAgentRecord()) {
  if (ownsConversationSurface(agent)) return false;
  const ui = getCurrentUnitUi(agent);
  if (!ui) {
    return false;
  }

  if (isTablessHostSurface(agent)) {
    return !isChatSurfaceActive(agent);
  }

  const mode = ensureUnitMode(agent);
  return mode && mode !== 'chat';
}

export function isChatSurfaceActive(agent = getCurrentAgentRecord()) {
  if (ownsConversationSurface(agent)) return true;
  const ui = getCurrentUnitUi(agent);
  if (!ui) return true;
  if (isTablessHostSurface(agent)) {
    return !!(readOnlyMode || currentRuntimeAgentId || hasPendingSessionNavigation(agent));
  }
  return ensureUnitMode(agent) === 'chat';
}
