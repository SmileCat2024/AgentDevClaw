/**
 * debug-features-hooks.js — Features 面板 + Reverse Hooks 面板（P4 T2 渲染层批次：classic → ESM）
 *
 * 从 debug-panels.js 拆出。包含：
 *   - renderFeaturesPanel
 *   - renderReverseHooksPanel
 *   - renderFeatureDetailOverlay（独立 portal，挂载于 document.body）
 *
 * 依赖形态：
 *   - 已迁 ESM 直接 import：翻译（t）、转义 / markdown（markdown-utils）、语言
 *     （getCurrentLanguage）、编排状态（currentRuntimeAgentId）、渲染入口状态
 *     （activeFeaturePanel）、inspector 快照（session-view-storage）、Feature 选择
 *     状态（debugPanel.selectedFeatureName，app-core 的 classic let 经宿主成对读写）、
 *     源路径缩短（overview-data）、面板重绘（debug-panel-host）、Feature 详情
 *     选择器（debug-overview）。
 *   - 展示格式化族（getFeatureStatus / getStatusBadgeClass / getFeatureStatusLabel）
 *     与身份解析（getCurrentControlAgentId / getRuntimeId）P4 T1 起具名 import
 *     自 format-utils / identity。
 *   - 仍 classic 的显式 window 晚绑定（行尾注明定义域）：getCurrentAgentRecord /
 *     _scheduleInspectorRefresh（app-main）、window.ClawFW.featureCatalog
 *     （catalog 命名空间）。
 *
 * 时序审计（R4，首屏链已在模块相由 boot.js 触发）：
 *   - 顶层语句只有兼容桥注册（defineKey / claim）与 data-action 注册（含
 *     `toggle` 事件类型的 capture 绑定）——都在 deferred 模块相执行。
 *   - rail 按钮（hooks / inspector）由 syncRailButtons 在首屏渲染时生成并绑定
 *     click → toggleFeaturePanel，首屏渲染本身就在模块相且晚于本模块求值
 *     （boot.js 是最后一个 module 标签），不存在「按钮可点、模块未求值」的窗口。
 *   - localStorage 初值读取（筛选偏好 / 详情页签）在模块求值期读取，与之前
 *     classic 加载期读取同义（同一份持久化数据）。
 *
 * 跨文件消费面与桥键见文件尾。
 */
import { t } from '../i18n.js';
import { escapeHtml, renderMarkdown } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { currentRuntimeAgentId } from './orchestration-state.js';
import { activeFeaturePanel } from './render-entry-state.js';
import { currentHookInspector } from './session-view-storage.js';
import { debugPanel } from './p2-bootstrap-debug-panel.js';
import { shortenSourcePath } from './overview-data.js';
import { renderFeaturePanel } from './debug-panel-host.js';
import { openFeatureDetails, closeFeatureDetails } from './debug-overview.js';
import { getCurrentControlAgentId, getRuntimeId } from './identity.js';
import { getFeatureStatus, getFeatureStatusLabel, getStatusBadgeClass } from './format-utils.js';

// ═══════════════════════════════════════════════════════════════
// Features / Reverse Hooks 面板
// ═══════════════════════════════════════════════════════════════

// 分组展开偏好（跨轮询重渲染保持状态；对齐 _lifecycleOpenPref 模式）。
const _featureGroupOpenPref = new Map();

/**
 * 分组 details ontoggle 回调：用户操作过的组按其偏好恢复。
 */
function featureGroupToggled(typeId, open) {
  _featureGroupOpenPref.set(typeId, open);
}

// 功能类型分组头文案（能力/会话与行为/渠道与交互/系统组件；兜底组独立 key）
function featureGroupLabel(typeId) {
  return t(typeId === '_unmapped' ? 'feature_cat_unmapped' : 'feature_type_' + typeId);
}

// ── 面板头部筛选：来源分页器（全部/默认内置/已安装）+ 能力下拉 ──────

const FEATURE_FILTERS = ['all', 'bundled', 'installed'];
const FEATURE_FILTER_STORAGE_KEY = 'claw_feature_panel_filter';
let _featurePanelFilter = 'all';
try {
  const saved = localStorage.getItem(FEATURE_FILTER_STORAGE_KEY);
  if (FEATURE_FILTERS.includes(saved)) _featurePanelFilter = saved;
} catch (e) { /* localStorage 不可用时保持默认 */ }

// 能力筛选持久化：合法词表由 catalog 响应携带（前端不硬编码词表），
// 存储值过期（词表演进）时经 normalizeCapFilter 归一为 'all'，不会滤成空。
const FEATURE_CAP_STORAGE_KEY = 'claw_feature_panel_cap_filter';
let _featurePanelCapFilter = 'all';
try {
  const saved = localStorage.getItem(FEATURE_CAP_STORAGE_KEY);
  if (typeof saved === 'string' && saved) _featurePanelCapFilter = saved;
} catch (e) { /* 同上 */ }

function _persistPanelFilters() {
  try {
    localStorage.setItem(FEATURE_FILTER_STORAGE_KEY, _featurePanelFilter);
    localStorage.setItem(FEATURE_CAP_STORAGE_KEY, _featurePanelCapFilter);
  } catch (e) { /* 同上 */ }
}

function _refreshPanelAfterFilterChange() {
  // 乐观渲染：筛选是纯本地状态（数据已在 currentHookInspector 内存中），
  // 同步重渲染面板立即生效——经 _scheduleInspectorRefresh 走完整 poll
  // 周期会引入一轮网络往返的迟滞。面板未打开时无需渲染，状态已持久化，
  // 下次打开按新筛选渲染。
  if (activeFeaturePanel === 'hooks') {
    renderFeaturePanel();
  }
}

function setFeaturePanelFilter(filter) {
  if (!FEATURE_FILTERS.includes(filter) || filter === _featurePanelFilter) return;
  _featurePanelFilter = filter;
  _persistPanelFilters();
  _refreshPanelAfterFilterChange();
};

function setFeaturePanelCapFilter(cap) {
  if (typeof cap !== 'string' || !cap || cap === _featurePanelCapFilter) return;
  _featurePanelCapFilter = cap;
  _persistPanelFilters();
  _refreshPanelAfterFilterChange();
};

// ── commands 运行时信号：提供 slash 命令的 feature 名集合 ──────────
// /protoclaw/commands 的 ref 格式为 feature.command（registry 平面寻址），
// 按当前控制目标（agentId + runtimeId）拉取，键随目标变化自动失效。
// 首次到位后触发一帧面板重渲染（与 catalog 首载同模式）；不可用时
// enrichFeatureEntry 对 commands 维度回退 seed 标注。

let _commandFeatures = null;          // Map<string, number> | null（feature → slash 命令数；null = 数据不可用）
let _commandFeaturesKey = null;

function _ensureCommandFeatures() {
  // 两个解析入口都来自 identity 域（P4 T1 起具名 import）
  const agentId = getCurrentControlAgentId();
  const runtimeId = getRuntimeId(currentRuntimeAgentId);
  if (!agentId || !runtimeId) return;
  const key = agentId + '::' + runtimeId;
  if (key === _commandFeaturesKey) return;
  _commandFeaturesKey = key;
  fetch('/protoclaw/commands?agentId=' + encodeURIComponent(agentId)
    + '&runtimeId=' + encodeURIComponent(runtimeId))
    .then(res => (res.ok ? res.json() : null))
    .then(data => {
      if (!data || data.ok !== true) throw new Error('commands unavailable');
      const counts = new Map();
      for (const cmd of (Array.isArray(data.commands) ? data.commands : [])) {
        const ref = typeof cmd.ref === 'string' ? cmd.ref : (typeof cmd.name === 'string' ? cmd.name : '');
        const feature = ref.split('.')[0];
        if (feature) counts.set(feature, (counts.get(feature) || 0) + 1);
      }
      _commandFeatures = counts;
      // 数据就位后修正面板（commands 筛选维度从 seed 回退切换到运行时真值）
      if (activeFeaturePanel === 'hooks') {
        renderFeaturePanel();
      }
    })
    .catch(() => {
      // 失败不缓存：保持 null（seed 回退），下次渲染重试
      if (_commandFeaturesKey === key) _commandFeaturesKey = null;
    });
}

// $mount 装配事实低频拉取（同 catalog 模式）：就位后修正面板来源分类
// （官方选装/用户扩展经 $mount 挂载即"已安装"，与挂载管理页同口径）。
function _ensureMountFacts() {
  const fc = window.ClawFW && window.ClawFW.featureCatalog;
  if (fc) fc.loadMountFacts().catch(err => console.warn('[feature-catalog] mount facts load failed:', err));
}

function _runtimeSignals() {
  const fc = window.ClawFW && window.ClawFW.featureCatalog;
  let mountedNames = null;
  if (fc) {
    // 只对本地装配域 APP（编程小助手 / coder）应用 $mount 装配事实：
    // 远程会话（record 不在 allAgents）的装配声明不在本机 overview 里；
    // 其他宿主不在装配域。挂载事实未就绪时为 null，enrich 回退 seed 静态 group。
    const record = (typeof window.getCurrentAgentRecord === 'function') ? window.getCurrentAgentRecord() : null; // 桥接期：定义于 app-main
    if (record) {
      mountedNames = fc.resolveMountedNames(
        fc.getMountFactsSnapshot(), getCurrentControlAgentId());
    }
  }
  return { commandFeatures: _commandFeatures, mountedNames };
}

/**
 * 来源分页器（usage-info-segment 同款视觉配方，面板小号适配）；
 * 每档按钮附各自计数小字（语义 = "点这一档会看到几个"，随能力筛选联动）。
 * onpointerdown 为主路径：面板 body 随轮询全量 innerHTML 替换，click
 * 序列（mousedown→mouseup→click）跨过替换边界时目标已脱离 DOM、
 * onclick 属性不再执行——历史上表现为"必须双击才能切换"。pointerdown
 * 在按下瞬间同步完成切换，不受替换影响；onclick 保留键盘触发路径，
 * setter 的同值短路保证两路径幂等。
 * @param {{all:number,bundled:number,installed:number}} counts 各档计数
 */
function buildFeatureFilterSegment(counts) {
  const keys = { all: 'feature_filter_all', bundled: 'feature_filter_bundled', installed: 'feature_filter_installed' };
  return '<div class="usage-info-segment feature-src-seg" role="tablist">'
    // 原为 onpointerdown + onclick 双挂求即时反馈；分发器委托模型下每事件
    // 只命中最近 data-action，双挂会双触发，收敛为 click（setter 同值短路，语义不变）。
    + FEATURE_FILTERS.map(f => [
      '<button type="button" role="tab" class="' + (f === _featurePanelFilter ? 'active' : '') + '"'
        + ' data-action="features.setFilter" data-filter="' + f + '">'
        + escapeHtml(t(keys[f]))
        + '<span class="feature-src-n">' + String(counts ? counts[f] : 0) + '</span>'
        + '</button>',
    ].join('')).join('')
    + '</div>';
}

/**
 * 能力下拉（多值包含筛选）：第一项"全部"，后续项由 catalog 响应的
 * capabilities 词表驱动，label 复用详情弹窗的 feature_cap_* 词条
 * （弹窗与下拉措辞一致，用户不会看到两套叫法）。
 * data-claw-select + compact：debug-panel-host 渲染后自动做 ClawSelect
 * 增强（git 仓库/分支下拉同款视觉）；data-claw-no-scroll：选项少，
 * 弹出面板放开 max-height 不出滚动条。
 * catalog 未就绪时返回空串（首帧不渲染，catalog 到位后的刷新帧补上）。
 */
function buildFeatureCapSelect(catalog) {
  const fc = window.ClawFW && window.ClawFW.featureCatalog;
  if (!fc || !catalog || !Array.isArray(catalog.capabilities) || catalog.capabilities.length === 0) return '';
  const current = fc.normalizeCapFilter(_featurePanelCapFilter, catalog);
  const options = ['all'].concat(catalog.capabilities.map(c => (typeof c === 'string' ? c : c.id)));
  return '<select class="feature-cap-select" data-claw-select data-claw-compact="true" data-claw-no-scroll="true"'
    + ' data-action="features.setCapFilter">'
    + options.map(id => '<option value="' + escapeHtml(id) + '"' + (id === current ? ' selected' : '') + '>'
      + escapeHtml(t(id === 'all' ? 'feature_filter_all' : 'feature_cap_' + id)) + '</option>').join('')
    + '</select>';
}

export function renderFeaturesPanel() {
  if (currentHookInspector.features.length === 0) {
    return '<div class="feature-panel-empty"><div class="feature-panel-section"><div class="feature-panel-section-title">' + escapeHtml(t('panel_no_features')) + '</div><div>' + escapeHtml(t('panel_no_feature_data')) + '</div></div></div>';
  }

  // catalog 低频拉取：首帧未就绪时全部落 _unmapped 组，
  // loadFeatureCatalog resolve 后主动触发一帧刷新修正（见 feature-catalog.js）。
  // commands 信号同模式（见 _ensureCommandFeatures）；$mount 装配事实同模式
  // （就位前来源分类回退 seed 静态 group，见 _ensureMountFacts）。
  _ensureCommandFeatures();
  _ensureMountFacts();
  const fc = window.ClawFW && window.ClawFW.featureCatalog;
  if (fc) fc.loadFeatureCatalog().catch(err => console.warn('[feature-catalog] load failed:', err));
  const catalog = fc ? fc.getFeatureCatalogSnapshot() : null;
  const runtime = _runtimeSignals();
  const capFilter = fc ? fc.normalizeCapFilter(_featurePanelCapFilter, catalog) : 'all';
  const srcCounts = fc
    ? fc.countFeaturesBySource(currentHookInspector.features, catalog, capFilter, runtime)
    : { all: currentHookInspector.features.length, bundled: 0, installed: 0 };
  const groups = fc
    ? fc.groupFeaturesByType(currentHookInspector.features, catalog, _featurePanelFilter, capFilter, runtime)
    : [{ id: '_unmapped', features: currentHookInspector.features }];

  const allEnriched = groups.flatMap(g => g.features);
  const selectedFeature = allEnriched.find(feature => feature.name === debugPanel.selectedFeatureName) || null;

  // 单一非兜底组时不渲染组头（组头无信息量）；
  // 出现第二个组或兜底组（seed 缺口信号）时组头自动出现。
  const suppressHeaders = groups.length === 1 && groups[0].id !== '_unmapped';

  const buildFeatureCard = (feature) => {
    const status = getFeatureStatus(feature);
    const displayName = fc ? fc.resolveDisplayName(feature, getCurrentLanguage()) : feature.name;
    // slash 命令数：_commandFeatures 为 null（数据不可用）时省略该项，不显示误导性的 0
    const commandCount = _commandFeatures ? (_commandFeatures.get(feature.name) || 0) : null;
    return [
      '<div class="feature-card" role="button" tabindex="0" data-action="features.openDetails" data-feature-name="' + escapeHtml(feature.name) + '" title="' + escapeHtml(feature.name) + '">',
      '<div class="feature-card-top">',
      '<div class="feature-card-main">',
      '<span class="feature-card-dot"></span>',
      '<div style="min-width:0;">',
      '<div class="feature-card-name">' + escapeHtml(displayName) + '</div>',
      '<div class="feature-card-file">' + escapeHtml(shortenSourcePath(feature.source) || t('feature_source_missing')) + '</div>',
      '</div>',
      '</div>',
      '<div class="' + getStatusBadgeClass(status) + '">' + escapeHtml(getFeatureStatusLabel(status)) + '</div>',
      '</div>',
      '<div class="feature-card-detail">',
      '<span>' + String(feature.hookCount) + ' ' + escapeHtml(t('feature_hooks')) + '</span>',
      '<span>' + String(feature.enabledToolCount) + '/' + String(feature.toolCount) + ' ' + escapeHtml(t('feature_tools')) + '</span>',
      '<span>' + String(feature.skillCount || 0) + ' ' + escapeHtml(t('feature_skills')) + '</span>',
      commandCount !== null ? '<span>' + String(commandCount) + ' ' + escapeHtml(t('feature_commands')) + '</span>' : '',
      feature.description ? '<span>' + escapeHtml(feature.description) + '</span>' : '',
      '</div>',
      '</div>',
    ].join('');
  };

  const buildGroup = (group) => {
    const grid = '<div class="feature-grid">' + group.features.map(buildFeatureCard).join('') + '</div>';
    if (suppressHeaders) return grid;
    // 用户操作过的组按偏好恢复；未操作过的按词表默认折叠态
    const isOpen = _featureGroupOpenPref.has(group.id)
      ? _featureGroupOpenPref.get(group.id)
      : !(fc && fc.typeCollapsedByDefault(group.id, catalog));
    return [
      '<details class="feature-group"' + (isOpen ? ' open' : '')
        + ' data-action="features.groupToggle" data-group-id="' + escapeHtml(group.id) + '">',
      '<summary class="feature-group-bar">',
      '<span class="feature-group-chev" aria-hidden="true"></span>',
      '<span class="feature-group-title">' + escapeHtml(featureGroupLabel(group.id)) + '</span>',
      '<span class="feature-group-count">' + String(group.features.length) + '</span>',
      '</summary>',
      grid,
      '</details>',
    ].join('');
  };

  const groupsHtml = groups.map(buildGroup).join('')
    || '<div class="feature-filter-empty">' + escapeHtml(t(
      capFilter !== 'all' ? 'feature_filter_empty_cap'
        : _featurePanelFilter === 'installed' ? 'feature_filter_empty_installed' : 'feature_filter_empty'
    )) + '</div>';

  // 弹窗通过独立 portal 渲染到 document.body，不嵌入 panel body（避免 transform 降级 fixed）
  renderFeatureDetailOverlay(selectedFeature);

  const standaloneSection = (currentHookInspector.standaloneTools && currentHookInspector.standaloneTools.length > 0)
    ? [
      '<section class="hooks-section">',
      '<div class="hooks-section-header"><div class="hooks-section-title">' + escapeHtml(t('standalone_tools_title')) + '</div><div class="hooks-section-meta">' + String(currentHookInspector.standaloneTools.length) + '</div></div>',
      '<div class="feature-tool-list">' + currentHookInspector.standaloneTools.map(tool => {
        const isSuper = tool.state === 'superseded';
        const actionHtml = isSuper
          ? '<div class="' + getStatusBadgeClass(tool.state || 'enabled') + '">' + escapeHtml(t('feature_tool_superseded')) + '</div>'
          : buildToolToggleHtml('tool', tool.name, tool.state === 'enabled');
        return [
        '<div class="feature-tool-card">',
        '<div class="feature-tool-top">',
        '<div class="feature-tool-name">' + escapeHtml(tool.name) + '</div>',
        '<div class="feature-tool-actions">',
        actionHtml,
        '</div>',
        '</div>',
        '<div class="feature-tool-desc">' + escapeHtml(tool.description || '') + '</div>',
        tool.source ? '<div class="feature-tool-meta"><span class="feature-tool-pill">source: ' + escapeHtml(tool.source) + '</span></div>' : '',
        '</div>',
      ].join('')}).join('') + '</div>',
      '</section>',
    ].join('')
    : '';

  return [
    '<div class="hooks-panel feature-detail-shell">',
    '<section class="hooks-section">',
    '<div class="hooks-section-header feature-panel-head">',
    buildFeatureFilterSegment(srcCounts),
    buildFeatureCapSelect(catalog),
    '</div>',
    groupsHtml,
    '</section>',
    standaloneSection,
    '</div>',
  ].join('');
}

// ═══════════════════════════════════════════════════════════════
// Feature 详情弹窗 — 独立 portal（挂载于 document.body）
// 避免被 feature-panel-body 的 transform 降级为 containing block
// ═══════════════════════════════════════════════════════════════

const FEATURE_DETAIL_PORTAL_ID = 'feature-detail-portal';

const SVG_TOOL_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;opacity:0.6;"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>';
// 二级页返回图标：与 MCP 网关详情页、设置弹窗同一图形（弹窗统一返回/关闭配方）。
const SVG_BACK_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19-7-7 7-7"/><path d="M19 12H5"/></svg>';

// 详情分页空态图标：沿用 .gen-ui-empty-icon 的 18px 内联 SVG 规格，
// currentColor 随图标块着色。三个图形与各自内容对应（工具 / 技能 / 钩子）。
const SVG_EMPTY_TOOLS = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>';
const SVG_EMPTY_SKILLS = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"></path><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"></path></svg>';
const SVG_EMPTY_HOOKS = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3z"></path></svg>';

// Feature 详情页分页器（身份切换时重置；详情轮询重绘时保持）。
const FEATURE_DETAIL_TABS = ['tools', 'skills', 'hooks'];
const FEATURE_DETAIL_TAB_STORAGE_KEY = 'claw_feature_detail_tab';
let _featureDetailTab = 'tools';
try {
  const saved = localStorage.getItem(FEATURE_DETAIL_TAB_STORAGE_KEY);
  if (FEATURE_DETAIL_TABS.includes(saved)) _featureDetailTab = saved;
} catch (e) { /* localStorage 不可用时保持默认 */ }
let _featureDetailTabOwner = null;
const _skillContentCache = new Map();
const _skillContentPending = new Map();

// 技能阅读页：null 表示停在技能列表。切 Feature、切分页、关弹窗时复位。
let _skillView = null;
// 列表与阅读页各有自己的滚动位置，互跳时接管一次恢复。
let _pendingScrollRestore = null;
let _skillListScroll = 0;

// 详情页签切换：唯一入口是 data-action="features.setDetailTab"（分发器注册表），
// 零窗口消费面，随本批收敛为模块私有。
function setFeatureDetailTab(tab, featureName) {
  if (!FEATURE_DETAIL_TABS.includes(tab)) return;
  if (featureName && debugPanel.selectedFeatureName !== featureName) return;
  const owner = featureName || debugPanel.selectedFeatureName;
  if (_featureDetailTab === tab && _featureDetailTabOwner === owner) return;
  _featureDetailTab = tab;
  _featureDetailTabOwner = owner;
  // 离开技能分页时退出阅读页：否则下次回到技能分页会落在上一份文档上。
  _skillView = null;
  try { localStorage.setItem(FEATURE_DETAIL_TAB_STORAGE_KEY, tab); } catch (e) { /* ignore */ }
  const feature = currentHookInspector.features.find(item => item.name === debugPanel.selectedFeatureName) || null;
  if (!feature) return;

  // Keep the tab buttons mounted while switching panels. A full portal innerHTML
  // replacement during pointerdown detaches the pressed button before click fires.
  const portal = document.getElementById(FEATURE_DETAIL_PORTAL_ID);
  const panel = portal?.querySelector('[role="tabpanel"]');
  if (!portal || !panel) return;
  const nextPanel = renderFeatureDetailContent(feature);
  const wrapper = document.createElement('div');
  wrapper.innerHTML = nextPanel;
  panel.replaceWith(wrapper.firstElementChild);
  if (portal) {
    portal.querySelectorAll('[data-feature-detail-tab]').forEach(button => {
      const selected = button.dataset.featureDetailTab === tab;
      if (selected) button.classList.add('active');
      else button.classList.remove('active');
      button.setAttribute('aria-selected', String(selected));
    });
  }
  loadVisibleFeatureSkills(feature);
}

function retryFeatureSkill(featureName, skillName) {
  if (debugPanel.selectedFeatureName !== featureName || _featureDetailTab !== 'skills') return;
  const feature = currentHookInspector.features.find(item => item.name === featureName);
  const skill = feature?.skills?.find(item => item.name === skillName);
  if (!feature || !skill) return;
  const url = resourceUrlForSkill(feature, skill);
  const cacheKey = String(currentRuntimeAgentId || '') + '::' + featureName + '::' + skill.name + '::' + url;
  _skillContentCache.delete(cacheKey);
  _lastDetailSignature = '';
  renderFeatureDetailOverlay(feature);
  ensureSkillContent(featureName, skill, url);
};

/**
 * 打开技能阅读页。文档只在这一页面加载与呈现——列表页只保留名称与描述。
 */
function openFeatureSkill(featureName, skillName) {
  if (debugPanel.selectedFeatureName !== featureName || _featureDetailTab !== 'skills') return;
  const feature = currentHookInspector.features.find(item => item.name === featureName);
  const skill = feature?.skills?.find(item => item.name === skillName);
  if (!feature || !skill) return;
  // 记下列表页的滚动位置，返回时原样还原（列表与阅读页位置互不覆盖）。
  const listScroll = document.getElementById(FEATURE_DETAIL_PORTAL_ID)?.querySelector('.settings-tab-content');
  _skillListScroll = listScroll ? listScroll.scrollTop : 0;
  _skillView = skillName;
  _pendingScrollRestore = 'top';
  _lastDetailSignature = '';
  renderFeatureDetailOverlay(feature);
  ensureSkillContent(featureName, skill, resourceUrlForSkill(feature, skill));
};

/**
 * 从阅读页返回技能列表，并回到离开列表时的滚动位置。
 */
function closeFeatureSkill() {
  if (_skillView === null) return;
  const feature = currentHookInspector.features.find(item => item.name === debugPanel.selectedFeatureName) || null;
  _skillView = null;
  _pendingScrollRestore = 'skillList';
  _lastDetailSignature = '';
  renderFeatureDetailOverlay(feature);
};

function resourceUrlForSkill(feature, skill) {
  if (!skill || typeof skill.path !== 'string' || !Number.isInteger(skill.root)) return '';
  const agentId = currentRuntimeAgentId;
  if (!agentId) return '';
  const path = skill.path.split('/').map(encodeURIComponent).join('/');
  return '/res/' + encodeURIComponent(agentId) + '/' + skill.root + '/' + path;
}

function ensureSkillContent(featureName, skill, url) {
  const cacheKey = String(currentRuntimeAgentId || '') + '::' + featureName + '::' + skill.name + '::' + url;
  if (!url || _skillContentCache.has(cacheKey) || _skillContentPending.has(cacheKey)) return;
  const runtimeId = currentRuntimeAgentId;
  const pending = fetch(url).then(async response => {
    if (!response.ok) {
      const error = new Error('Skill resource unavailable (' + response.status + ')');
      error.status = response.status;
      throw error;
    }
    return response.text();
  }).then(content => {
    _skillContentCache.set(cacheKey, { content });
  }).catch(error => {
    _skillContentCache.set(cacheKey, {
      error: error.message || 'Skill resource unavailable',
      retryable: !(error.status >= 400 && error.status < 500),
    });
  }).finally(() => {
    _skillContentPending.delete(cacheKey);
    if (currentRuntimeAgentId === runtimeId
      && activeFeaturePanel === 'hooks' && debugPanel.selectedFeatureName === featureName) {
      _lastDetailSignature = '';
      const current = currentHookInspector.features.find(item => item.name === featureName) || null;
      renderFeatureDetailOverlay(current);
    }
  });
  _skillContentPending.set(cacheKey, pending);
}

function loadVisibleFeatureSkills(feature) {
  // 技能列表只显示名称与描述，不必预取文档；正文由阅读页按需加载。
  if (_featureDetailTab !== 'skills' || _skillView === null) return;
  if (!feature || !Array.isArray(feature.skills)) return;
  const skill = feature.skills.find(item => item.name === _skillView);
  if (skill) ensureSkillContent(feature.name, skill, resourceUrlForSkill(feature, skill));
}

/**
 * Feature 身份切换时把分页状态复位到"工具"。这是纯状态操作，与渲染分离：
 * 渲染路径与轮询签名都先归一，避免同一次重绘里签名按旧分页算、内容按新分页
 * 出，导致页签高亮与内容区不一致。
 */
function ensureFeatureDetailTabOwner(featureName) {
  if (_featureDetailTabOwner === featureName) return;
  _featureDetailTabOwner = featureName;
  _featureDetailTab = 'tools';
  _skillView = null;
  _skillListScroll = 0;
}

function computeFeatureDetailTabs(feature) {
  const skills = Array.isArray(feature.skills) ? feature.skills : [];
  const hooks = currentHookInspector.hooks.reduce((count, group) =>
    count + (group.entries || []).filter(entry => entry.featureName === feature.name).length, 0);
  return [
    { key: 'tools', label: t('feature_detail_tab_tools'), count: feature.tools?.length || 0 },
    { key: 'skills', label: t('feature_detail_tab_skills'), count: skills.length },
    { key: 'hooks', label: t('feature_detail_tab_hooks'), count: hooks },
  ];
}

function renderFeatureDetailTabBar(feature) {
  ensureFeatureDetailTabOwner(feature.name);
  return '<div class="feature-detail-tabs" role="tablist" aria-label="' + escapeHtml(rhLoc('Feature 详情', 'Feature details')) + '"'
    + ' data-feature-detail-tabs-for="' + escapeHtml(feature.name) + '">'
    + computeFeatureDetailTabs(feature).map(tab => '<button type="button" role="tab" aria-selected="' + (_featureDetailTab === tab.key) + '"'
      + ' class="ph-session-tab' + (_featureDetailTab === tab.key ? ' active' : '') + '"'
      + ' data-feature-detail-tab="' + tab.key + '"'
      + ' data-action="features.setDetailTab" data-tab-key="' + escapeHtml(tab.key) + '" data-feature-name="' + escapeHtml(feature.name) + '"'
      + '>' + escapeHtml(tab.label) + '<span class="ph-tab-count">' + tab.count + '</span></button>').join('')
    + '</div>';
}

/**
 * 原地同步页签条的标签、计数与动作参数，返回 false 表示结构不符需整条重建。
 * 只改文本节点与属性、不替换按钮节点：指针按下到 click 之间按钮一旦脱离
 * DOM，浏览器会取消整串点击事件。
 */
function syncFeatureDetailTabBar(bar, feature) {
  const tabs = computeFeatureDetailTabs(feature);
  const buttons = Array.from(bar.querySelectorAll('[data-feature-detail-tab]'));
  if (buttons.length !== tabs.length) return false;
  bar.setAttribute('data-feature-detail-tabs-for', feature.name);
  for (const tab of tabs) {
    const button = buttons.find(item => item.dataset.featureDetailTab === tab.key);
    if (!button) return false;
    const labelNode = Array.from(button.childNodes).find(node => node.nodeType === 3);
    if (labelNode) labelNode.nodeValue = tab.label;
    const countNode = button.querySelector('.ph-tab-count');
    if (countNode) countNode.textContent = String(tab.count);
    button.dataset.tabKey = tab.key;
    button.dataset.featureName = feature.name;
  }
  return true;
}

function renderFeatureDetailContent(feature) {
  const tab = FEATURE_DETAIL_TABS.includes(_featureDetailTab) ? _featureDetailTab : 'tools';
  if (tab === 'tools') {
    return '<div class="feature-detail-tab-content" role="tabpanel">'
      + (feature.tools?.length
        ? '<div class="gateway-tool-grid">' + feature.tools.map(renderFeatureToolCard).join('') + '</div>'
        : renderFeatureDetailEmpty(SVG_EMPTY_TOOLS, t('feature_detail_no_tools'), t('feature_detail_no_tools_desc')))
      + '</div>';
  }
  if (tab === 'hooks') {
    const entries = currentHookInspector.hooks.flatMap(group => (group.entries || [])
      .filter(entry => entry.featureName === feature.name).map(entry => ({ ...entry, lifecycle: group.lifecycle })));
    // 不复用面板时间线的 .rh-item：它的负外边距会撑破弹窗宽度、.rh-ord 是
    // 15px 圆点装不下生命周期名。详情里改用标签 + 方法名的横向行。
    return '<div class="feature-detail-tab-content" role="tabpanel">'
      + (entries.length ? '<div class="feature-hook-list">' + entries.map(entry =>
        '<div class="feature-hook-item">'
        + '<div class="feature-hook-head">'
        + '<span class="feature-hook-lifecycle" title="' + escapeHtml(rhLifecycleHint(entry.lifecycle)) + '">' + escapeHtml(entry.lifecycle) + '</span>'
        + '<span class="feature-hook-method">' + escapeHtml(entry.methodName) + '()</span>'
        + '<span class="rh-kind k-' + escapeHtml(entry.kind) + '" title="' + escapeHtml(rhKindHint(entry.kind)) + '">' + escapeHtml(entry.kind) + '</span>'
        + '<span class="feature-hook-toggle">' + buildHookToggleHtml(entry.lifecycle, entry.featureName, entry.methodName, entry.enabled !== false) + '</span>'
        + '</div>'
        + (entry.description ? '<div class="feature-hook-desc">' + escapeHtml(entry.description) + '</div>' : '')
        + '</div>').join('') + '</div>'
        : renderFeatureDetailEmpty(SVG_EMPTY_HOOKS, t('feature_detail_no_hooks'), t('feature_detail_no_hooks_desc')))
      + '</div>';
  }

  const skills = Array.isArray(feature.skills) ? feature.skills : [];
  if (!skills.length) {
    return '<div class="feature-detail-tab-content" role="tabpanel">'
      + renderFeatureDetailEmpty(SVG_EMPTY_SKILLS, t('feature_detail_no_skills'), t('feature_detail_no_skills_desc'))
      + '</div>';
  }
  // 停在阅读页时只呈现这一份文档；其余情况回到列表。
  const viewing = _skillView !== null ? skills.find(skill => skill.name === _skillView) : null;
  if (viewing) return renderSkillReader(feature, viewing);
  // 列表只呈现名称与描述，不再挂操作提示行——卡片本身的去向由悬停与箭头表达。
  return '<div class="feature-detail-tab-content feature-skill-list" role="tabpanel">'
    + skills.map(skill => renderSkillCard(feature, skill)).join('') + '</div>';
}

/**
 * 详情分页的空态卡：直接复用「交互页面」空态族（.gen-ui-empty），
 * 项目内会话空态、挂载空态、git 面板与后台任务面板都是这套虚线卡配方。
 */
function renderFeatureDetailEmpty(iconHtml, title, description, extraHtml) {
  return '<div class="gen-ui-empty">'
    + '<div class="gen-ui-empty-icon" aria-hidden="true">' + iconHtml + '</div>'
    + '<div class="gen-ui-empty-title">' + escapeHtml(title) + '</div>'
    + (description ? '<div class="gen-ui-empty-description">' + escapeHtml(description) + '</div>' : '')
    + (extraHtml || '')
    + '</div>';
}

/**
 * 技能卡只显示名称与描述。正文按需在阅读页加载，避免把整份文档铺进列表。
 */
function renderSkillCard(feature, skill) {
  const clickable = Boolean(resourceUrlForSkill(feature, skill));
  const clickAttr = clickable
    ? ' data-action="features.openSkill" data-feature-name="' + escapeHtml(feature.name) + '" data-skill-name="' + escapeHtml(skill.name) + '"'
    : '';
  return '<article class="feature-skill-card' + (clickable ? ' is-clickable' : '') + '"'
    + (clickable ? ' role="button" tabindex="0"' : '')
    + clickAttr + ' title="' + escapeHtml(skill.name) + '">'
    + '<div class="feature-skill-head">'
    + '<div class="feature-skill-name">' + escapeHtml(skill.name) + '</div>'
    + '<div class="feature-skill-description">' + escapeHtml(skill.description || '') + '</div>'
    + '</div>'
    + (clickable
      ? '<span class="feature-skill-open" aria-hidden="true">›</span>'
      // 资源地址不可用时卡片保持不可点，说明文字复用空态卡的描述样式，
      // 不为这一条兜底路径新增独立样式。
      : '<div class="gen-ui-empty-description">' + escapeHtml(t('feature_detail_skill_error')) + '</div>')
    + '</article>';
}

/**
 * 技能阅读页：完整文档在这里呈现。返回按钮沿用弹窗统一的圆形图标配方。
 */
function renderSkillReader(feature, skill) {
  const url = resourceUrlForSkill(feature, skill);
  const cacheKey = String(currentRuntimeAgentId || '') + '::' + feature.name + '::' + skill.name + '::' + url;
  const cached = _skillContentCache.get(cacheKey);
  // 加载与失败同样走空态卡族：旋转环替代图标块，失败时卡内追加重试按钮
  // （与 git 面板 renderEmpty 的 loading / extra 用法一致）。
  let body;
  if (!url || !Number.isInteger(skill.root)) {
    body = renderFeatureDetailEmpty(SVG_EMPTY_SKILLS, t('feature_detail_skill_error'), '');
  } else if (cached?.content !== undefined) {
    body = '<div class="markdown-body feature-skill-markdown">' + renderMarkdown(cached.content) + '</div>';
  } else if (cached?.error) {
    body = renderFeatureDetailEmpty(
      SVG_EMPTY_SKILLS,
      t('feature_detail_skill_error'),
      cached.error,
      cached.retryable
        ? '<div class="feature-detail-empty-actions"><button type="button" class="settings-btn settings-btn-secondary"'
          + ' data-action="features.retrySkill" data-feature-name="' + escapeHtml(feature.name) + '" data-skill-name="' + escapeHtml(skill.name) + '">'
          + escapeHtml(t('feature_detail_retry')) + '</button></div>'
        : '',
    );
  } else {
    body = '<div class="gen-ui-empty">'
      + '<div class="gen-ui-spinner spinner-md" role="status"><span class="gen-ui-spinner-icon"></span></div>'
      + '<div class="gen-ui-empty-title">' + escapeHtml(t('feature_detail_loading_skill')) + '</div>'
      + '</div>';
  }
  return '<div class="feature-detail-tab-content feature-skill-reader" role="tabpanel">'
    + body
    + '</div>';
}

function renderFeatureToolCard(tool) {
  const props = tool.parameters?.properties ? Object.keys(tool.parameters.properties) : [];
  const hasSchema = tool.parameters && Object.keys(tool.parameters).length > 0;
  const toolKey = (debugPanel.selectedFeatureName || '') + ':' + tool.name;
  const isExpanded = _expandedToolNames.has(toolKey);
  const metaPills = [
    tool.renderCall ? '<span class="feature-tool-pill">call/' + escapeHtml(tool.renderCall) + '</span>' : '',
    tool.renderResult ? '<span class="feature-tool-pill">result/' + escapeHtml(tool.renderResult) + '</span>' : '',
  ].filter(Boolean).join('');
  const isSuper = tool.state === 'superseded';
  return '<div class="feature-tool-card"><div class="feature-tool-top"><div class="feature-tool-name">' + SVG_TOOL_ICON + escapeHtml(tool.name)
    + '</div><div class="feature-tool-actions">' + (isSuper ? '<div class="' + getStatusBadgeClass('superseded') + '">' + escapeHtml(t('feature_tool_superseded')) + '</div>' : buildToolToggleHtml('tool', tool.name, tool.state === 'enabled')) + '</div></div>'
    + (tool.description ? '<div class="feature-tool-desc">' + escapeHtml(tool.description) + '</div>' : '')
    + (props.length ? '<div class="gateway-tool-params">' + props.map(prop => '<span class="gateway-tool-tag">' + escapeHtml(prop) + '</span>').join('') + '</div>' : '')
    + (metaPills ? '<div class="feature-tool-meta">' + metaPills + '</div>' : '')
    + (hasSchema ? '<div class="fdetail-schema-toggle" data-action="features.toggleSchema" data-tool-key="' + escapeHtml(toolKey) + '">'
      + (isExpanded ? '▾ ' : '▸ ') + escapeHtml(t(isExpanded ? 'feature_tool_schema_expanded' : 'feature_tool_schema')) + '</div>' : '')
    + (hasSchema && isExpanded ? '<div class="fdetail-schema-block"><pre>' + escapeHtml(JSON.stringify(tool.parameters, null, 2)) + '</pre></div>' : '')
    + '</div>';
}

// 记录已展开 schema 的工具（跨轮询重渲染保持状态）
const _expandedToolNames = new Set();
// 上次渲染签名，避免轮询时无谓的 innerHTML 全量替换导致滚动卡顿
let _lastDetailSignature = '';

function toggleToolSchema(toolKey) {
  if (_expandedToolNames.has(toolKey)) {
    _expandedToolNames.delete(toolKey);
  } else {
    _expandedToolNames.add(toolKey);
  }
  // 签名已变，强制重渲染
  _lastDetailSignature = '';
  const selectedFeature = currentHookInspector.features.find(f => f.name === debugPanel.selectedFeatureName) || null;
  renderFeatureDetailOverlay(selectedFeature);
}


// ═══════════════════════════════════════════════════════════════
// Tool / Feature enable-disable toggle
// ═══════════════════════════════════════════════════════════════

/**
 * 发送 enable/disable IPC 请求到 agent 子进程。
 * checkbox.checked 决定 action — checked=enable, unchecked=disable。
 * 轮询会在下一周期自动刷新 inspector 显示新状态。
 */
async function toggleToolState(scope, name, checkbox) {
  const action = checkbox.checked ? 'enable' : 'disable';
  const body = { agentId: getCurrentControlAgentId(), scope, name, action };
  const runtimeId = getRuntimeId(currentRuntimeAgentId);
  if (runtimeId) body.runtimeId = runtimeId;
  try {
    const resp = await fetch('/protoclaw/agent/tool_state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      console.warn('[toggleToolState] request failed:', resp.status);
      // Revert checkbox on failure
      checkbox.checked = !checkbox.checked;
      return;
    }
    // Trigger inspector refresh — give the agent subprocess a moment to process
    // the IPC message and push the updated snapshot.
    if (window._scheduleInspectorRefresh) window._scheduleInspectorRefresh(300);
  } catch (err) {
    console.error('[toggleToolState] error:', err);
    checkbox.checked = !checkbox.checked;
  }
}

/**
 * 发送 hook enable/disable IPC 请求。
 */
async function toggleHookState(lifecycle, featureName, methodName, checkbox) {
  const action = checkbox.checked ? 'enable' : 'disable';
  const body = { agentId: getCurrentControlAgentId(), scope: 'hook', lifecycle, featureName, methodName, action };
  const runtimeId = getRuntimeId(currentRuntimeAgentId);
  if (runtimeId) body.runtimeId = runtimeId;
  try {
    const resp = await fetch('/protoclaw/agent/tool_state', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!resp.ok) {
      console.warn('[toggleHookState] request failed:', resp.status);
      checkbox.checked = !checkbox.checked;
      return;
    }
    if (window._scheduleInspectorRefresh) window._scheduleInspectorRefresh(300);
  } catch (err) {
    console.error('[toggleHookState] error:', err);
    checkbox.checked = !checkbox.checked;
  }
}

/**
 * 生成 toggle switch HTML。
 * @param scope 'tool' | 'feature'
 * @param name 工具名或 feature 名
 * @paramisChecked boolean — 当前是否启用
 * @returns HTML string（空字符串如果不适用）
 */
function buildToolToggleHtml(scope, name, isChecked) {
  // label 挂 noop 挡板：点 label 文字区不得冒泡命中外层卡片/弹窗的动作
  // （委托模型每事件只命中最近 data-action，挡板即旧 stopPropagation 的等价物）。
  return '<label class="tool-toggle" data-action="features.noop" title="' + escapeHtml(t('feature_toggle_hint')) + '">'
    + '<input type="checkbox" class="tool-toggle-input"'
    + (isChecked ? ' checked' : '')
    + ' data-action="features.toggleTool" data-scope="' + scope + '" data-name="' + escapeHtml(name) + '" />'
    + '<span class="tool-toggle-slider"></span>'
    + '</label>';
}

/**
 * 生成 hook toggle switch HTML。
 * 动作参数经 data-* 属性传递（change 事件走分发器）。
 */
function buildHookToggleHtml(lifecycle, featureName, methodName, isChecked) {
  return '<label class="tool-toggle" data-action="features.noop" title="' + escapeHtml(t('feature_toggle_hint')) + '">'
    + '<input type="checkbox" class="tool-toggle-input"'
    + (isChecked ? ' checked' : '')
    + ' data-action="features.toggleHook" data-lifecycle="' + escapeHtml(lifecycle) + '" data-feature-name="' + escapeHtml(featureName) + '" data-method-name="' + escapeHtml(methodName) + '" />'
    + '<span class="tool-toggle-slider"></span>'
    + '</label>';
}

function ensureFeatureDetailPortal() {
  let el = document.getElementById(FEATURE_DETAIL_PORTAL_ID);
  if (!el) {
    el = document.createElement('div');
    el.id = FEATURE_DETAIL_PORTAL_ID;
    document.body.appendChild(el);
  }
  return el;
}

export function renderFeatureDetailOverlay(feature) {
  const portal = ensureFeatureDetailPortal();

  if (!feature) {
    if (portal.innerHTML) portal.innerHTML = '';
    _lastDetailSignature = '';
    // 弹窗关闭也退到列表：下次打开同一 Feature 不应落在上次读到的那份文档上。
    _skillView = null;
    _pendingScrollRestore = null;
    return;
  }

  // 来源标签 + 能力标签：均由 catalog 响应携带，词表外不展示
  const fc = window.ClawFW && window.ClawFW.featureCatalog;
  const catalog = fc ? fc.getFeatureCatalogSnapshot() : null;
  const provKey = fc && feature.provenance ? fc.provenanceI18nKey(feature.provenance, catalog && catalog.provenances) : null;
  // 能力标签只列页签覆盖不到的形态：tools / skills / policy(钩子) 已在分页器上，
  // 重复一遍是纯噪声；commands / mcp 在弹窗内别处看不到，保留。
  const CAPS_SHOWN_BY_TABS = ['tools', 'skills', 'policy'];
  const capsHtml = (fc && Array.isArray(feature.capabilities) && catalog && Array.isArray(catalog.capabilities))
    ? feature.capabilities
      .filter(cap => !CAPS_SHOWN_BY_TABS.includes(cap))
      .filter(cap => catalog.capabilities.some(c => c.id === cap))
      .map(cap => '<span class="feature-cap-badge">' + escapeHtml(t('feature_cap_' + cap)) + '</span>')
      .join('')
    : '';
  const capsBlock = capsHtml
    ? '<div class="feature-detail-caps">' + capsHtml + '</div>'
    : '';
  const provHtml = provKey
    ? '<span class="feature-prov-badge">' + escapeHtml(t(provKey)) + '</span>'
    : '';

  // 计算签名：快照、当前分页、Skill 正文缓存及 catalog 派生信息变化时更新。
  ensureFeatureDetailTabOwner(feature.name);
  const displayName = (fc && feature.mapped) ? fc.resolveDisplayName(feature, getCurrentLanguage()) : feature.name;
  const featureHookSignature = currentHookInspector.hooks.flatMap(group => (group.entries || [])
    .filter(entry => entry.featureName === feature.name)
    .map(entry => [group.lifecycle, entry.methodName, entry.kind, entry.enabled !== false, entry.description || ''].join(':'))).join('|');
  // Keep tab buttons alive across inspector refreshes. Replacing the button while
  // the pointer is down cancels the browser's click sequence before onclick runs.
  const existingTabBar = portal.querySelector('[role="tablist"][aria-label]');
  const signature = feature.name + '|tab:' + _featureDetailTab
    + '|sv:' + (_skillView === null ? '' : _skillView)
    + '|tools:' + (feature.tools || []).map(t => t.name + ':' + t.state + ':' + (t.enabled ? 1 : 0)).join(',')
    + '|skills:' + JSON.stringify(feature.skills || []) + '|skillCache:' + Array.from(_skillContentCache.entries())
      .filter(([key]) => key.startsWith(String(currentRuntimeAgentId || '') + '::' + feature.name + '::'))
      .map(([key, value]) => key + ':' + (value.content || value.error || '')).join('|')
    + '|hooks:' + featureHookSignature
    + '|exp:' + Array.from(_expandedToolNames).sort().join(',')
    + '|lang:' + getCurrentLanguage()
    + '|dn:' + displayName + '|pv:' + (provKey || '');
  if (signature === _lastDetailSignature && portal.innerHTML) return;
  _lastDetailSignature = signature;

  // 保存滚动位置（settings-tab-content 是滚动容器）。
  // 技能列表与阅读页各有独立位置：跳转时接管一次，轮询重绘仍沿用当前页位置。
  const prevScroll = portal.querySelector('.settings-tab-content');
  const savedScroll = prevScroll ? prevScroll.scrollTop : 0;
  const scrollTarget = _pendingScrollRestore === 'top'
    ? 0
    : _pendingScrollRestore === 'skillList'
      ? _skillListScroll
      : savedScroll;
  if (_pendingScrollRestore === 'top' || _pendingScrollRestore === 'skillList') _pendingScrollRestore = null;

  const showNameId = feature.mapped && displayName !== feature.name;
  // 技能阅读页的返回按钮放在弹窗头部左侧（与 MCP 网关详情页同一先例），
  // 标题同时换成技能名，避免二级页与列表页看起来是同一个视图。
  const readingSkill = _featureDetailTab === 'skills' && _skillView !== null
    ? (feature.skills || []).find(skill => skill.name === _skillView) || null
    : null;
  const headBack = readingSkill
    ? '<button class="feature-detail-close feature-skill-back" type="button" title="' + escapeHtml(t('feature_detail_skill_back')) + '"'
      + ' data-action="features.closeSkill">' + SVG_BACK_ICON + '</button>'
    : '';

  portal.innerHTML = [
    '<div class="feature-detail-overlay" data-action="features.closeDetails">',
    // window 挂 noop 挡板：弹窗内容区的点击不得命中 overlay 的关闭动作
    // （等价于旧内联 stopPropagation 挡板的防误关语义）。
    '<div class="feature-detail-window" data-action="features.noop" style="width:min(100%,600px);height:min(100%,660px);overflow:hidden;display:flex;flex-direction:column;">',
    '<div class="feature-detail-head">',
    '<div class="feature-detail-head-left">',
    headBack,
    '<div>',
    '<div class="feature-detail-title">' + escapeHtml(readingSkill ? readingSkill.name : displayName)
      + (readingSkill ? '' : (showNameId ? ' <span class="feature-detail-id">' + escapeHtml(feature.name) + '</span>' : ''))
      + '</div>',
    '<div class="feature-detail-subtitle">' + escapeHtml(readingSkill ? (readingSkill.description || '') : (feature.description || '')) + '</div>',
    '</div>',
    '</div>',
    '<button class="feature-detail-close" type="button" title="' + escapeHtml(t('panel_close')) + '" data-action="features.closeDetails">×</button>',
    '</div>',
    '<div class="settings-tab-content">',
    // 阅读页隐藏概览块与分页器：二级页只承担这一份文档。
    readingSkill ? '' : [
      '<div class="feature-detail-stats">',
      '<div class="feature-detail-stat"><div class="feature-detail-stat-label">' + escapeHtml(t('feature_hooks')) + '</div><div class="feature-detail-stat-value">' + String(feature.hookCount) + '</div></div>',
      '<div class="feature-detail-stat"><div class="feature-detail-stat-label">' + escapeHtml(t('feature_active_tools')) + '</div><div class="feature-detail-stat-value">' + String(feature.enabledToolCount) + '/' + String(feature.toolCount) + '</div></div>',
      '<div class="feature-detail-stat"><div class="feature-detail-stat-label">' + escapeHtml(t('feature_status_label')) + '</div><div class="feature-detail-stat-value">' + escapeHtml(getFeatureStatusLabel(getFeatureStatus(feature))) + '</div></div>',
      '</div>',
      '<div class="feature-detail-source">' + escapeHtml(shortenSourcePath(feature.source) || t('feature_source_missing')) + provHtml + '</div>',
      capsBlock,
      existingTabBar ? '<div class="feature-detail-tabs-placeholder"></div>' : renderFeatureDetailTabBar(feature),
    ].join(''),
    renderFeatureDetailContent(feature),
    '</div>',
    '</div>',
    '</div>',
  ].join('');

  if (existingTabBar) {
    // 复用只对同一个 Feature 成立：页签的标签、计数与 onclick 都绑定
    // featureName，跨 Feature 复用会让新弹窗沿用上一个 Feature 的页签内容与
    // 回调（onclick 名字对不上，切换会被 setFeatureDetailTab 的归属校验静默
    // 拒绝，表现为"分页器在那儿点了不动"）。切换 Feature 走卡片点击、没有
    // 按下中的页签，整条重建不存在"按下即脱离 DOM"的风险。同一 Feature 的
    // 轮询重绘才走原地同步，保住按钮节点不被打断。
    const sameFeature = existingTabBar.dataset.featureDetailTabsFor === feature.name;
    const placeholder = portal.querySelector('.feature-detail-tabs-placeholder');
    if (placeholder) {
      if (sameFeature && syncFeatureDetailTabBar(existingTabBar, feature)) {
        placeholder.replaceWith(existingTabBar);
      } else {
        const wrapper = document.createElement('div');
        wrapper.innerHTML = renderFeatureDetailTabBar(feature);
        placeholder.replaceWith(wrapper.firstElementChild);
      }
    }
    portal.querySelectorAll('[data-feature-detail-tab]').forEach(button => {
      const selected = button.dataset.featureDetailTab === _featureDetailTab;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-selected', String(selected));
    });
  }

  // 恢复滚动位置
  const newScroll = portal.querySelector('.settings-tab-content');
  if (newScroll) newScroll.scrollTop = scrollTarget;
}

// 生命周期分组的展开偏好（跨轮询重渲染保持状态）。
// 未记录时按内容决定默认态：有挂载 → 展开，零挂载 → 折叠。
const _lifecycleOpenPref = new Map();

/**
 * details ontoggle 回调：无论 open 来自用户点击还是重渲染，
 * 都同步到 Map，下一次渲染按 Map 恢复。
 */
function rhGroupToggled(lifecycle, open) {
  _lifecycleOpenPref.set(lifecycle, open);
}

// 双语短文案（语言状态 owner 是 i18n-environment-state）
function rhLoc(zh, en) {
  return getCurrentLanguage() === 'zh' ? zh : en;
}

// 生命周期槽位速查（措辞对齐框架 DebugHub 的生命周期文档）
const RH_LIFECYCLE_HINTS = {
  AgentInitiate: ['Agent 初始化阶段：agent 首次进入工作状态时触发一次，适合准备长生命周期资源', 'Agent initialization: fires once when the agent enters working state; suited for long-lived setup'],
  AgentDestroy: ['Agent 销毁阶段：agent 生命周期收尾，释放外部资源、停止后台任务', 'Agent destroy: closing stage for releasing resources and stopping background tasks'],
  CallStart: ['Call 开始前：每次用户请求开始时触发，可准备或改写本次调用上下文', 'Before call start: fires on every user request; can prepare or rewrite the call context'],
  CallFinish: ['Call 结束后：一次调用完成后触发，适合记录与清理', 'After call finish: fires when a call completes; suited for logging and cleanup'],
  TurnInterrupted: ['整轮接手：本轮继续权被撤销时触发一次。只保证同步部分先于中止信号完成，返回的 promise 不被等待；用于停止产生新效果（唤醒、新任务）。', "Turn interrupted: fires once when this turn's permission to continue is revoked. Only the synchronous part is guaranteed to finish before the abort signal; the returned promise is not awaited. Use it to stop producing new effects (wakeups, new tasks)."],
  TurnSettled: ['整轮收口：整轮完全退卷后触发一次（在途工具已返回、各执行段 CallFinish 已跑、结局已算定）。在预算内被等待；用于终止归属本轮的进程、释放资源。', "Turn settled: fires once after the whole turn has unwound (in-flight tools returned, every segment's CallFinish run, outcome decided). Awaited within a budget. Use it to terminate processes owned by the turn and release resources."],
  StepStart: ['Step 开始前：模型每个推理步开始时触发', 'Before step start: fires at the beginning of each model reasoning step'],
  StepFinish: ['Step 结束决策点：每个推理步结束后触发，守卫可在此影响后续走向', 'Step finish decision point: guards may influence what happens next'],
  ToolUse: ['工具执行前决策点：工具调用前触发，守卫可否决或改写调用', 'Before tool execution: guards may veto or rewrite tool calls'],
  ToolFinished: ['工具执行后通知点：工具调用完成后触发，适合记录结果', 'After tool finished: fires after a tool call completes; suited for recording results'],
};

// 钩子三原语说明（kind 取值见 AgentDev src/core/types.ts）
const RH_KIND_HINTS = {
  observe: ['observe（观察）：只读取上下文，不改变流程', 'observe: reads context without altering the flow'],
  guard: ['guard（守卫）：可拦截或改写决策，例如否决工具调用', 'guard: may intercept or rewrite decisions, e.g. vetoing tool calls'],
  transform: ['transform（变换）：可改写流经该生命周期阶段的数据', 'transform: rewrites data flowing through this lifecycle stage'],
};

function rhLifecycleHint(lifecycle) {
  const hint = RH_LIFECYCLE_HINTS[lifecycle];
  return hint
    ? rhLoc(hint[0], hint[1])
    : rhLoc('反向钩子生命周期槽位：挂载的处理函数按序号顺序执行', 'Reverse-hook lifecycle slot: attached handlers run in numbered order');
}

function rhKindHint(kind) {
  const hint = RH_KIND_HINTS[kind];
  return hint ? rhLoc(hint[0], hint[1]) : String(kind);
}

/**
 * 反向钩子面板 — 单层分组卡 + 时间线行式条目。
 * 分组卡只承担折叠职责；条目不再嵌套卡片。
 */
export function renderReverseHooksPanel() {
  if (currentHookInspector.hooks.length === 0) {
    return '<div class="feature-panel-empty"><div class="feature-panel-section"><div class="feature-panel-section-title">' + escapeHtml(t('panel_no_hook_data')) + '</div><div>' + escapeHtml(t('panel_no_hook_data_desc')) + '</div></div></div>';
  }

  const lifecycleCards = currentHookInspector.hooks
    .map(group => {
      const entriesHtml = group.entries.map((entry, index) => {
        const subParts = [
          entry.source && entry.source.display ? escapeHtml(shortenSourcePath(entry.source.display)) : '',
          entry.description ? escapeHtml(entry.description) : '',
        ].filter(Boolean).join(' · ');
        // tooltip 携带完整源码路径与描述（rh-sub 中的路径是截短版）
        const methodTip = [
          entry.source && entry.source.display ? entry.source.display : '',
          entry.description || '',
        ].filter(Boolean).join('\n');
        const kindLabel = entry.role ? entry.kind + ' · ' + entry.role : entry.kind;
        return [
          '<div class="rh-item">',
          '<span class="rh-ord">' + String(index + 1) + '</span>',
          '<div class="rh-main">',
          '<div class="rh-row-main">',
          '<span class="rh-method" title="' + escapeHtml(methodTip) + '">' + escapeHtml(entry.methodName) + '()</span>',
          '<span class="rh-toggle">' + buildHookToggleHtml(group.lifecycle, entry.featureName, entry.methodName, entry.enabled !== false) + '</span>',
          '</div>',
          '<div class="rh-row-meta">',
          '<span class="rh-feature" title="' + escapeHtml(rhLoc('提供该处理函数的 Feature', 'Feature providing this handler')) + '">' + escapeHtml(entry.featureName) + '</span>',
          '<span class="rh-kind k-' + escapeHtml(entry.kind) + '" title="' + escapeHtml(rhKindHint(entry.kind)) + '">' + escapeHtml(kindLabel) + '</span>',
          '</div>',
          subParts ? '<div class="rh-sub">' + subParts + '</div>' : '',
          '</div>',
          '</div>',
        ].join('');
      }).join('');

      const isEmpty = group.entries.length === 0;
      // 默认态：有挂载展开，零挂载折叠；用户操作过的分组按其偏好恢复
      const isOpen = _lifecycleOpenPref.has(group.lifecycle)
        ? _lifecycleOpenPref.get(group.lifecycle)
        : !isEmpty;
      return [
        '<details class="rh-group' + (isEmpty ? ' is-empty' : '') + '"' + (isOpen ? ' open' : '')
          + ' data-action="features.rhGroupToggle" data-lifecycle="' + escapeHtml(group.lifecycle) + '">',
        '<summary class="rh-head">',
        '<span class="rh-name" title="' + escapeHtml(rhLifecycleHint(group.lifecycle)) + '">' + escapeHtml(group.lifecycle) + '</span>',
        '<span class="rh-count" title="' + escapeHtml(rhLoc('同一生命周期内按注册顺序执行，序号即执行顺序', 'Handlers run in registration order within a lifecycle')) + '">' + String(group.entries.length) + ' ' + escapeHtml(t('panel_attached')) + '</span>',
        '<span class="rh-chev">▸</span>',
        '</summary>',
        '<div class="rh-chain">',
        entriesHtml || '<div class="rh-empty">' + escapeHtml(t('panel_no_handlers')) + '</div>',
        '</div>',
        '</details>',
      ].join('');
    })
    .join('');

  // 面板标题栏已标注"反向钩子"，正文直接呈现分组列表，不再重复大标题
  return '<div class="hooks-panel"><div class="rh-list">' + lifecycleCards + '</div></div>';
}

// 功能特性 / 反向钩子面板动作（data-action 分发）。openFeatureDetails /
// closeFeatureDetails 是 debug-overview 的命名导出；
// setFeatureDetailTab 零窗口消费面，已收敛为模块私有。
// details 的 toggle 不冒泡，bindEventType 必须走 capture（见分发器注释）。
window.ClawFW.actions.bindEventType('toggle', { capture: true });
window.ClawFW.actions.registerMany({
  'features.noop': () => {},
  'features.setFilter': (el) => setFeaturePanelFilter(el.dataset.filter),
  'features.setCapFilter': (el) => setFeaturePanelCapFilter(el.value),
  'features.groupToggle': (el) => featureGroupToggled(el.dataset.groupId, el.open),
  'features.rhGroupToggle': (el) => rhGroupToggled(el.dataset.lifecycle, el.open),
  'features.openDetails': (el) => openFeatureDetails(el.dataset.featureName),
  'features.setDetailTab': (el) => setFeatureDetailTab(el.dataset.tabKey, el.dataset.featureName),
  'features.openSkill': (el) => openFeatureSkill(el.dataset.featureName, el.dataset.skillName),
  'features.retrySkill': (el) => retryFeatureSkill(el.dataset.featureName, el.dataset.skillName),
  'features.toggleSchema': (el) => toggleToolSchema(el.dataset.toolKey),
  'features.toggleTool': (el) => toggleToolState(el.dataset.scope, el.dataset.name, el),
  'features.toggleHook': (el) => toggleHookState(el.dataset.lifecycle, el.dataset.featureName, el.dataset.methodName, el),
  'features.closeSkill': () => closeFeatureSkill(),
  'features.closeDetails': () => closeFeatureDetails(),
});

// ── 兼容桥（仍有 classic 消费方的入口）────────────────────────────────
// renderFeaturesPanel / renderReverseHooksPanel ← app-ui.js 的 ClawPanels 注册
//   闭包（hooks / inspector 面板 render）。
// 注册相位：模块顶层（deferred ESM 相）。两个 app-ui 消费点都在函数体内，由
// 面板打开时调用；rail 按钮由首屏渲染的 syncRailButtons 生成（与模块同相或更晚）。
// 注销条件：app-ui 的 ClawPanels 注册转 ESM 并改 import。
// renderFeatureDetailOverlay 的唯一消费方是同批 debug-panel-host（已改命名导出
// import），故不上桥；其余入口（setFeaturePanelFilter / setFeaturePanelCapFilter /
// featureGroupToggled / rhGroupToggled / openFeatureSkill / retryFeatureSkill /
// closeFeatureSkill / toggleToolSchema / toggleToolState / toggleHookState /
// setFeatureDetailTab 等）生产消费面只有模板里的 data-action，分发器注册表是
// 唯一入口，保持模块私有。
const bridged = { renderFeaturesPanel, renderReverseHooksPanel };
window.KernelState.defineKey('debug-features-hooks', 'renderFeaturesPanel', renderFeaturesPanel);
window.KernelState.defineKey('debug-features-hooks', 'renderReverseHooksPanel', renderReverseHooksPanel);
window.KernelState.claim('debug-features-hooks', {
  get: (key) => bridged[key],
  set: (key, value) => { bridged[key] = value; },
});
