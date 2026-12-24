/**
 * workspace-settings.js — 工作空间设置面板（用户 工作空间集 的呈现策略与资源策略）
 *
 * 概念定位：工作空间是用户资产（可安装任意工作空间集，未来甚至可不装
 * 智能编码空间），本面板随用户工作空间集走，不是随 Claw 的系统设置。
 * 面板列出声明为 on-demand（附属程序）的工作空间，逐条配置：
 *   - 侧栏显示策略：自动（作者默认，有存活且绑定会话的 Runtime 才显示）/
 *     始终显示（常驻侧栏，入口消失后的找回路径）
 *   - runtime 并发上限（ADR-0027）：同时存活的 runtime 子进程数上限；
 *     留空 = 不限制（缺省）。已存活超上限不追溯击杀，随归档/接续收敛。
 * 常规工作空间（persistent）始终显示，不上策略项。
 * 真相源在服务端（workspace-settings.json），保存走 PUT，前端刷新 wire
 * 后侧栏即时生效。
 *
 * 依赖（全部为 ESM 直接 import）：getCurrentLanguage（i18n 状态域）、allAgents
 *   （agent-store 状态域）、escapeHtml（markdown-utils 域）、loadAgents
 *   （agent-snapshot-loader 域）、enhanceAll（claw-select 域）。仅
 *   renderAgentList 仍是 classic 顶层函数，经 window 晚绑定；
 *   openWorkspaceSettings 经 KernelState 桥服务 classic app-ui 设置菜单。
 * 控件动作：模板声明 data-action="wsSettings.*"，处理器在文件尾部集中注册
 * （action-dispatcher.js）。
 */
import { getCurrentLanguage } from './i18n-environment-state.js';
import { allAgents } from './agent-store-state.js';
import { escapeHtml } from './markdown-utils.js';
import { loadAgents } from './agent-snapshot-loader-host.js';
import { enhanceAll } from './claw-select.js';


// 面板开合状态：本模块唯一 owner（原 window.ClawFW.workspaceSettingsOpen 的散装位）
let workspaceSettingsOpen = false;

function ensureWorkspaceSettingsHost() {
  let host = document.getElementById('general-workspace-container');
  if (host) return host;
  host = document.getElementById('workspace-settings-overlay-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'workspace-settings-overlay-host';
    document.body.appendChild(host);
  }
  return host;
}

export function openWorkspaceSettings() {
  workspaceSettingsOpen = true;
  renderWorkspaceSettingsOverlay();
  loadWorkspaceSettingsPanel();
}

function closeWorkspaceSettings() {
  workspaceSettingsOpen = false;
  const host = document.getElementById('workspace-settings-overlay-host');
  if (host) host.innerHTML = '';
  if (document.getElementById('general-workspace-container')) window.ClawFW.actions.invoke('generalSettings.close');
}

function renderWorkspaceSettingsOverlay() {
  const host = ensureWorkspaceSettingsHost();
  if (!workspaceSettingsOpen) {
    host.innerHTML = '';
    return;
  }
  const isZh = getCurrentLanguage() === 'zh';
  if (host.id === 'general-workspace-container') {
    host.innerHTML = '<div id="workspace-settings-container" class="settings-tab-content"></div>';
    return;
  }
  host.innerHTML = [
    '<div class="feature-detail-overlay">',
    '<div class="feature-detail-window" style="width:min(100%,520px);max-height:min(100%,80vh);">',
    '<div class="feature-detail-head">',
    '<div>',
    '<div class="feature-detail-title">' + (isZh ? '工作空间' : 'Workspaces') + '</div>',
    '<div class="feature-detail-subtitle">' + (isZh ? '附属工作空间的显示与资源策略' : 'Visibility & resource policies for on-demand workspaces') + '</div>',
    '</div>',
    '<button class="feature-detail-close" type="button" title="' + (isZh ? '关闭' : 'Close') + '" data-action="wsSettings.close">×</button>',
    '</div>',
    '<div id="workspace-settings-container" class="settings-tab-content"></div>',
    '</div>',
    '</div>',
  ].join('');
}

async function loadWorkspaceSettingsPanel() {
  const container = document.getElementById('workspace-settings-container');
  if (!container) return;
  const isZh = getCurrentLanguage() === 'zh';
  container.innerHTML = '<div class="proxy-info-text">' + (isZh ? '加载中...' : 'Loading...') + '</div>';

  const onDemandWorkspaces = (Array.isArray(allAgents) ? allAgents : [])
    .filter((agent) => agent?.source === 'prebuilt' && agent?.visibility === 'on-demand');
  if (onDemandWorkspaces.length === 0) {
    container.innerHTML = '<div class="proxy-info-text">'
      + (isZh ? '没有附属工作空间。' : 'No on-demand workspaces installed.')
      + '</div>';
    return;
  }

  let overrides = {};
  let resourcePolicies = {};
  let liveRuntimes = {};
  try {
    const res = await fetch('/protoclaw/workspace_settings');
    if (res.ok) {
      const data = await res.json();
      overrides = data?.workspaceVisibility && typeof data.workspaceVisibility === 'object'
        ? data.workspaceVisibility : {};
      resourcePolicies = data?.resourcePolicy && typeof data.resourcePolicy === 'object'
        ? data.resourcePolicy : {};
      liveRuntimes = data?.liveRuntimes && typeof data.liveRuntimes === 'object'
        ? data.liveRuntimes : {};
    }
  } catch { /* 读取失败按无覆盖（作者默认）渲染 */ }

  const rows = onDemandWorkspaces.map((agent) => {
    const policy = overrides[agent.id] === 'always' ? 'always' : 'auto';
    const canConfigureThreadQuota = Array.isArray(agent.permissions)
      && agent.permissions.includes('maxLiveThreads');
    const quotaLimit = resourcePolicies[agent.id]?.maxLiveThreads;
    const quotaValue = Number.isInteger(quotaLimit) && quotaLimit > 0 ? String(quotaLimit) : '';
    const liveCount = Number.isInteger(liveRuntimes[agent.id]) ? liveRuntimes[agent.id] : 0;
    // 存量运行的可视化（ADR-0027 §5）：配额低于当前 runtime 数时如实提示，
    // 已有 runtime 不会被强杀；后续新 runtime 按当前上限判定。
    const overLimit = quotaValue !== '' && liveCount > quotaLimit;
    return [
      '<div class="proxy-toggle-row" style="align-items:center;flex-wrap:wrap;gap:8px;">',
      '<div class="proxy-toggle-label">',
      '<div>' + escapeHtml(agent.name || agent.id) + '</div>',
      '<div style="font-size:12px;color:var(--text-secondary);">' + escapeHtml(agent.description || agent.id) + '</div>',
      '</div>',
      '<select class="settings-input" data-claw-select style="min-width:140px;" data-action="wsSettings.visibilityChange" data-event="change" data-agent-id="' + escapeHtml(agent.id) + '">',
      '<option value="auto"' + (policy === 'auto' ? ' selected' : '') + '>' + (isZh ? '仅运行时显示' : 'While running') + '</option>',
      '<option value="always"' + (policy === 'always' ? ' selected' : '') + '>' + (isZh ? '始终显示' : 'Always visible') + '</option>',
      '</select>',
      '</div>',
      canConfigureThreadQuota ? [
        '<div class="proxy-toggle-row" style="align-items:center;flex-wrap:wrap;gap:8px;">',
        '<div class="proxy-toggle-label">',
        '<div>' + (isZh ? '线程并发上限' : 'Thread concurrency limit') + '</div>',
        '<div style="font-size:12px;color:' + (overLimit ? 'var(--status-warning, #d29922)' : 'var(--text-secondary)') + ';">'
          + (isZh
            ? (overLimit
              ? '当前 ' + liveCount + ' 个运行中 runtime，已超上限 ' + quotaLimit + '——已有运行不追溯'
              : '当前 ' + liveCount + ' 个运行中 runtime · 留空不限制')
            : (overLimit
              ? liveCount + ' running runtimes, over limit ' + quotaLimit + ' — existing runs are not interrupted'
              : liveCount + ' running runtimes · empty for unlimited'))
          + '</div>',
        '</div>',
        '<input type="number" min="1" step="1" class="settings-input" style="min-width:110px;" placeholder="' + (isZh ? '不限制' : 'Unlimited') + '" value="' + quotaValue + '" data-action="wsSettings.quotaChange" data-event="change" data-agent-id="' + escapeHtml(agent.id) + '">',
        '</div>',
      ].join('') : '',
    ].join('');
  }).join('<div style="height:6px;"></div>');

  container.innerHTML = [
    '<div class="proxy-info-text">',
    isZh
      ? '附属工作空间默认有会话运行时才出现在侧栏；并发上限限制该工作空间同时运行的 runtime 数量（超限时仅拒绝拉起新的 runtime；加入已有 runtime 的线程不新增名额）。'
      : 'On-demand workspaces appear in the sidebar only while they have running sessions. The concurrency limit caps simultaneously running runtime processes — only a new runtime spawn is rejected at the limit; threads joining an existing runtime do not consume another slot.',
    '</div>',
    rows,
    renderNotificationAuditSection(isZh, resourcePolicies),
    '<div id="workspace-settings-status"></div>',
  ].join('');

  enhanceAll(container);
}

// ── 通知权限只读审计（ADR-0030）──────────────────────────────────────
// 编辑位置在各 APP 的设置页（editingSurface，ADR-0027「编辑位置迁就业务
// 语义，知情权不迁就」），全局面板只保留知情权：逐 workspace 展示声明的
// 通知权限项与当前生效模式（判定链 = 用户覆盖 > 作者默认 > off；历史
// 布尔值就地归一 true→auto / false→off；完成通知焦点子键未逐项覆盖时
// 回落存量单键值——语义与 server 判定链 / 设置页回落一致）。
// 无编辑控件；maxLiveThreads 现有编辑能力不动。
const NOTIFICATION_AUDIT_ITEMS = [
  { permissionId: 'notifications.finish.focused', labelZh: '完成·当前对话', labelEn: 'Finish · viewing chat', focusFallback: 'notifications.finish' },
  { permissionId: 'notifications.finish.elsewhere', labelZh: '完成·其他内容', labelEn: 'Finish · elsewhere', focusFallback: 'notifications.finish' },
  { permissionId: 'notifications.finish.background', labelZh: '完成·后台', labelEn: 'Finish · background', focusFallback: 'notifications.finish' },
  { permissionId: 'notifications.finish', labelZh: '完成通知', labelEn: 'Finished runs' },
  { permissionId: 'notifications.input', labelZh: '输入请求', labelEn: 'Input requests' },
  { permissionId: 'notifications.reminder', labelZh: '提醒', labelEn: 'Reminders' },
];

// 审计区模式文案（与设置页选项同词汇；en 用短标签）
const _wsNotifyModeText = (mode, isZh) => ({
  off: isZh ? '关' : 'off',
  auto: isZh ? '自动收起' : 'auto-dismiss',
  persistent: isZh ? '持久提醒' : 'persistent',
}[mode] || (isZh ? '关' : 'off'));

/** 历史布尔 → 模式归一（判定链与 server 同语义）。 */
function _wsNormalizeNotifyMode(value) {
  if (value === true) return 'auto';
  if (value === false) return 'off';
  return ['off', 'auto', 'persistent'].includes(value) ? value : null;
}

function renderNotificationAuditSection(isZh, resourcePolicies) {
  const agents = (Array.isArray(allAgents) ? allAgents : [])
    .filter((agent) => agent?.source === 'prebuilt'
      && Array.isArray(agent.permissions)
      && agent.permissions.some((id) => String(id).indexOf('notifications.') === 0));
  if (agents.length === 0) return '';
  const rows = agents.map((agent) => {
    const defaults = agent.permissionDefaults && typeof agent.permissionDefaults === 'object'
      ? agent.permissionDefaults : {};
    const cells = NOTIFICATION_AUDIT_ITEMS
      .filter((item) => agent.permissions.includes(item.permissionId))
      .map((item) => {
        const userPolicy = resourcePolicies[agent.id] || {};
        let userValue = _wsNormalizeNotifyMode(userPolicy[item.permissionId]);
        // 焦点子键未逐项覆盖且不存在任何同组子键覆盖时，回落存量单键值
        // （旧值复制三键；回落条件与 server 判定链一致——组内任一子键有
        // 覆盖即整组按子键独立判定。声明了子键的 agent 不会再声明单键）
        if (item.focusFallback && !userValue) {
          const siblingOverridden = NOTIFICATION_AUDIT_ITEMS.some((other) => other.focusFallback === item.focusFallback
            && other.permissionId !== item.permissionId
            && _wsNormalizeNotifyMode(userPolicy[other.permissionId]) !== null);
          if (!siblingOverridden) {
            const legacy = _wsNormalizeNotifyMode(userPolicy[item.focusFallback]);
            if (legacy) userValue = legacy;
          }
        }
        const authorDefault = _wsNormalizeNotifyMode(defaults[item.permissionId]);
        const effective = userValue || authorDefault || 'off';
        const valueText = _wsNotifyModeText(effective, isZh);
        const sourceText = userValue
          ? (isZh ? '自定义' : 'custom')
          : (isZh ? '默认' : 'default');
        return '<span style="font-size:12px;color:var(--text-secondary);">'
          + (isZh ? item.labelZh : item.labelEn) + '：' + valueText + '（' + sourceText + '）</span>';
      })
      .join('<span style="margin:0 8px;color:var(--border-color);">·</span>');
    return [
      '<div class="proxy-toggle-row" style="align-items:center;">',
      '<div class="proxy-toggle-label"><div>' + escapeHtml(agent.name || agent.id) + '</div></div>',
      '<div>' + cells + '</div>',
      '</div>',
    ].join('');
  }).join('<div style="height:6px;"></div>');
  return [
    '<div class="proxy-info-text" style="margin-top:12px;">',
    isZh
      ? '通知权限（只读）：编辑入口在各工作空间自己的设置页（设置 → 通知）。'
      : 'Notification permissions (read-only): edit them in each workspace\'s own settings page (Settings → Notifications).',
    '</div>',
    rows,
  ].join('');
}

async function onWorkspaceVisibilityChange(agentId, policy) {
  const isZh = getCurrentLanguage() === 'zh';
  const statusEl = document.getElementById('workspace-settings-status');
  const setStatus = (text) => {
    if (statusEl) statusEl.innerHTML = '<div class="proxy-status-row proxy-status-loading"><span class="proxy-status-text">' + escapeHtml(text) + '</span></div>';
  };
  setStatus(isZh ? '正在保存...' : 'Saving...');
  try {
    const res = await fetch('/protoclaw/workspace_settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId, policy }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data?.error || ('HTTP ' + res.status));
    }
    // 刷新 wire（服务端合流的 sidebarVisible 随之更新），侧栏即时生效。
    await loadAgents();
    window.renderAgentList(); // 桥接期：classic sidebar-render（列表渲染域收敛后改 import）
    setStatus(isZh ? '已保存' : 'Saved');
  } catch (error) {
    console.error('[workspace-settings] save failed:', error);
    setStatus((isZh ? '保存失败：' : 'Save failed: ') + (error?.message || error));
  }
}

// ADR-0027 修订一配额保存：空 = 清除（不限制），正整数 = 上限；其他值就地
// 报错不提交。配额不影响侧栏显示（不刷新 wire），只影响后续建线判定。
export async function onWorkspaceQuotaChange(agentId, rawValue) {
  const isZh = getCurrentLanguage() === 'zh';
  const statusEl = document.getElementById('workspace-settings-status');
  const setStatus = (text) => {
    if (statusEl) statusEl.innerHTML = '<div class="proxy-status-row proxy-status-loading"><span class="proxy-status-text">' + escapeHtml(text) + '</span></div>';
  };
  const trimmed = String(rawValue || '').trim();
  let maxLiveThreads = null;
  if (trimmed !== '') {
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      setStatus(isZh ? '并发上限须为正整数（留空 = 不限制），未保存。' : 'Concurrency limit must be a positive integer (empty = unlimited); not saved.');
      return;
    }
    maxLiveThreads = parsed;
  }
  setStatus(isZh ? '正在保存...' : 'Saving...');
  try {
    const res = await fetch('/protoclaw/workspace_settings/resource_policy', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId, permissionId: 'maxLiveThreads', value: maxLiveThreads }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data?.error || ('HTTP ' + res.status));
    }
    setStatus(isZh ? '已保存' : 'Saved');
    await loadWorkspaceSettingsPanel();
  } catch (error) {
    console.error('[workspace-settings] quota save failed:', error);
    setStatus((isZh ? '保存失败：' : 'Save failed: ') + (error?.message || error));
  }
}

// ── 兼容面 ──────────────────────────────────────────────────
// openWorkspaceSettings：面板入口，app-ui.js 设置菜单显式经 window 调用
// （桥接期 KernelState，domain: workspace-settings）；该菜单迁移到 import 后注销。
const bridgeState = { openWorkspaceSettings };
window.KernelState.defineKey('workspace-settings', 'openWorkspaceSettings', bridgeState.openWorkspaceSettings);
window.KernelState.claim('workspace-settings', {
  get: (key) => bridgeState[key],
  set: (key, value) => { bridgeState[key] = value; },
});

// ── 动作注册（data-action="wsSettings.*"）────────────────────
// 模板内联事件收编：面板控件声明 data-action，处理器集中在此经
// action-dispatcher 委托分发。
window.ClawFW.actions.registerMany({
  'wsSettings.close': () => closeWorkspaceSettings(),
  'wsSettings.visibilityChange': (el) => onWorkspaceVisibilityChange(el.dataset.agentId, el.value),
  'wsSettings.quotaChange': (el) => onWorkspaceQuotaChange(el.dataset.agentId, el.value),
});
