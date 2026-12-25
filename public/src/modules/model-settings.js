/**
 * model-settings.js — 文本模型预设管理 + 设置覆盖层主编排（从 settings-overlay.js 拆分）
 *
 * 包含：overlay host 管理、模型设置覆盖层主渲染、文本模型预设增删改、API Key 可视性切换。
 *
 * ESM 化（P2 消费方批次 7）：命名导出 + 显式 import。跨模块依赖全部走 import：
 *   转义 / 语言：markdown-utils（escapeHtml）、i18n-environment-state（getCurrentLanguage）
 *   下拉增强：claw-select（enhanceAll）
 *   模型 / 语音缓存：model-preset-cache、speech-config-cache
 *   语音设置渲染：speech-settings；OAuth 流程：oauth-flow
 * 两个子面板在增删改/登录后需要本面板重渲染，反向依赖经 configure*Host 注入的
 * 宿主面（静态依赖方向只有 model-settings → 子面板，避免模块环；宿主面只带
 * 子面板实际调用的成员）。
 * 已迁 ESM 的依赖直接 import：侧栏会话快照合并（mergeWorkspaceSessionSnapshots ←
 *   sidebar-operations）、会话切片重取（phFetchSessionsWithOwnership ← project-data，
 *   单向依赖，project-data 无路径回本模块，不新增环）。
 * 仍为 classic 的键（getCurrentAgentRecord / getLogicalAgentId /
 *   updateChatContextBar）经显式 window.* 晚绑定，随编排域批次收敛。
 * 设置态 settingsData / settingsEditing / codexConnectionView 归本模块私有，OAuth
 *   子面板经宿主面 getter 读取；语音预设编辑态归 speech-settings（命名导出读写）。
 *   settingsOpen / settingsTab 仍留 ClawFW（classic app-ui 读写）。
 * openSettings / closeSettings / renderSettingsOverlay 三个键供 classic 消费方
 * （app-ui / chat-renderer / 首页桌面壳经 window 取用）经 KernelState 受控桥访问。
 */

import { escapeHtml } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import { enhanceAll } from './claw-select.js';
import { setClawModelPresets } from './model-preset-cache.js';
import { DEFAULT_COMPRESS_RATIO, DEFAULT_CONTEXT_LENGTH } from './model-defaults.js';
// project-data 无反向依赖（不回指本模块），静态 import 不新增环。
import { phFetchSessionsWithOwnership } from './project-data.js';
// 已迁 ESM 的侧栏会话快照合并（owner：sidebar-operations，P2 W2-6）
import { mergeWorkspaceSessionSnapshots } from './sidebar-operations.js';
import {
  getClawSpeechModelConfig,
  getClawSpeechPresets,
  setClawSpeechModelConfig,
  setClawSpeechPresets,
} from './speech-config-cache.js';
import {
  addSpeechPreset,
  cancelSpeechPresetEdit,
  configureSpeechSettingsHost,
  getSpeechEditing,
  renderSpeechModelSection,
  saveSpeechPreset,
  setSpeechEditing,
  speechApiTypeLabel,
} from './speech-settings.js';
import {
  checkOAuthProxy,
  configureOAuthFlowHost,
  fetchOpenCodeModels,
  invalidateCodexAccounts,
  onOpenCodeModelSelect,
  onOpenCodeTierChange,
  onProtocolChange,
  refreshCodexAccounts,
  refreshOAuthStatus,
  renderCodexAccountsList,
  renderOAuthLoginArea,
  resolveOpenCodeProtocolClient,
  startOAuthLogin,
  stopOAuthPolling,
} from './oauth-flow.js';
import { getLogicalAgentId } from './identity.js';

function ensureSettingsHost() {
  let host = document.getElementById('settings-overlay-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'settings-overlay-host';
    document.body.appendChild(host);
  }
  return host;
}

// 设置覆盖层的会话级状态（唯一持有方）：
//   settingsData      最近一次 GET /protoclaw/model_config 的载荷（config / presets / connections）
//   settingsEditing   文本预设编辑索引（null = 未编辑）
//   codexConnectionView Codex 账号配置页开关
//   codexLoginTarget  账号配置页内的登录子页目标（null = 账号列表页；
//                     { providerName, displayName } = 登录子页，providerName
//                     空 = 添加新账号（服务端生成槽位），非空 = 该槽位重新登录）
//   前者只被 OAuth 子面板读取（经下方 configureOAuthFlowHost 的宿主面 getter），
//   不再借宿 window.ClawFW；settingsOpen / settingsTab 仍留在 ClawFW，因为
//   classic app-ui 读写它们（P3 收敛）。
let settingsData = null;
let settingsEditing = null;
let codexConnectionView = false;
let codexLoginTarget = null;

// 目录页的会话级状态（零外部消费方：只有本模块的渲染、多选与行索引动作使用）：
//   modelCatalogs          provider → { models, loaded, loading, error }，惰性建表
//   modelCatalogSelection  多选勾选集合（modelId → true），惰性建表
//   modelCatalogMulti      多选模式开关
//   modelCatalogAvailable  当前 provider 页「可添加」行的 modelId 序列（行索引寻址）
let modelCatalogs = null;
let modelCatalogSelection = null;
let modelCatalogMulti = false;
let modelCatalogAvailable = [];
const REMOTE_TAB = 'claw-remote';
const MODEL_TABS = ['overview', 'custom', 'codex', 'opencode', REMOTE_TAB, 'speech'];
const RELAY_SETTINGS = '/protoclaw/model_relay';
let relaySettings = null;
let relayBusy = false;
let relayError = '';
// 模型共享是远端连接页下的配置子页（与 Codex 账号管理同构），不在主列表铺卡片；
// relayKeyVisible 记住远端 API Key 的明文状态，跨重渲染保持；relayCommitTimer 是
// “输入完自动连接”的防抖句柄。visibleSharingKeys 是共享 Key 列表里当前明文显示的
// Key id 集合（按行各自切换，跨重渲染保持）。
let relaySharingView = false;
let relayKeyVisible = false;
let relayCommitTimer = null;
let visibleSharingKeys = new Set();

const remoteFormat = (model) => model.protocol === 'anthropic' || model.provider === 'anthropic' ? 'Anthropic Messages'
  : model.responsesProfile === 'codex' ? 'Codex Responses'
    : model.apiSurface === 'responses' ? 'OpenAI Responses' : 'OpenAI Chat Completions';

async function openSettings() {
  window.ClawFW.settingsOpen = true;
  if (!MODEL_TABS.includes(window.ClawFW.settingsTab)) window.ClawFW.settingsTab = 'overview';
  settingsEditing = null;
  codexConnectionView = false;
  codexLoginTarget = null;
  relaySharingView = false;
  relayKeyVisible = false;
  visibleSharingKeys = new Set();
  settingsData = null;
  setClawSpeechModelConfig(null);
  setClawSpeechPresets([]);
  renderSettingsOverlay();
  try {
    const [modelResp, speechResp] = await Promise.all([
      fetch('/protoclaw/model_config'),
      fetch('/protoclaw/speech_model_config'),
    ]);
    const data = await modelResp.json();
    const connectionsResp = await fetch('/protoclaw/model_connections');
    if (connectionsResp.ok) data.connections = await connectionsResp.json();
    settingsData = data;
    setClawModelPresets(Array.isArray(data?.presets) ? data.presets : []);
    try {
      const speechData = await speechResp.json();
      setClawSpeechModelConfig(speechData?.speechModel || null);
      setClawSpeechPresets(Array.isArray(speechData?.speechPresets) ? speechData.speechPresets : []);
    } catch (e) { /* speech config may not exist yet */ }
    renderSettingsOverlay();
    if (window.ClawFW.settingsTab === 'codex') {
      refreshOAuthStatus();
      refreshModelCatalog('codex');
    }
    if (window.ClawFW.settingsTab === 'opencode') refreshModelCatalog('opencode');
    if (window.ClawFW.settingsTab === REMOTE_TAB) loadRelaySettings();
  } catch (error) {
    console.error('Failed to load model config:', error);
  }
}

function closeSettings() {
  stopOAuthPolling();
  // 输入中的 API Key 立即落盘（DOM 拆除前同步捕获值），不随面板关闭丢弃
  flushOpenCodeKeySave();
  window.ClawFW.settingsOpen = false;
  settingsEditing = null;
  codexConnectionView = false;
  codexLoginTarget = null;
  settingsData = null;
  relaySettings = null;
  relayError = '';
  relaySharingView = false;
  relayKeyVisible = false;
  visibleSharingKeys = new Set();
  if (relayCommitTimer) { clearTimeout(relayCommitTimer); relayCommitTimer = null; }
  if (modelCatalogs) delete modelCatalogs[REMOTE_TAB];
  setSpeechEditing(null);
  setClawSpeechPresets([]);
  const host = document.getElementById('settings-overlay-host');
  if (host) host.innerHTML = '';
}

function canonicalProviderOptions(value) {
  const canonicalize = (input) => {
    if (Array.isArray(input)) return input.map(canonicalize);
    if (input && typeof input === 'object') {
      return Object.fromEntries(Object.keys(input).sort().map((key) => [key, canonicalize(input[key])]));
    }
    return input;
  };
  return JSON.stringify(canonicalize(value || {}));
}

function modelConfigMatchesPreset(modelConfig, preset) {
  if (modelConfig.model !== preset.model || modelConfig.provider !== preset.provider || modelConfig.baseUrl !== preset.baseUrl) return false;
  return canonicalProviderOptions(modelConfig.providerOptions) === canonicalProviderOptions(preset.providerOptions);
}

function isCodexPreset(preset) {
  return preset?.catalogProvider === 'codex' || preset?.authType === 'oauth-codex';
}

function selectedCodexTier(preset) {
  const tier = preset?.providerOptions?.service_tier;
  return tier === 'fast' ? 'priority' : (typeof tier === 'string' ? tier : '');
}

function getCodexServiceTiers(preset, catalogModel) {
  const tiers = Array.isArray(catalogModel?.serviceTiers)
    ? catalogModel.serviceTiers.filter((tier) => tier && tier.id)
    : Array.isArray(preset?.serviceTiers) ? preset.serviceTiers.filter((tier) => tier && tier.id) : [];
  const legacyFast = (catalogModel?.additionalSpeedTiers || preset?.additionalSpeedTiers || []).includes('fast');
  if (legacyFast && !tiers.some((tier) => tier.id === 'priority')) {
    tiers.push({ id: 'priority', name: 'Fast', description: '' });
  }
  return tiers;
}


function presetSourceLabel(preset) {
  if (!preset) return '—';
  if (preset.catalogProvider === REMOTE_TAB) return '远程Claw';
  if (preset.catalogProvider === 'codex' || preset.authType === 'oauth-codex') return 'Codex';
  if (preset.catalogProvider === 'opencode' || ['OpenCode Zen', 'OpenCode Go'].includes(preset.providerName)) return 'OpenCode';
  return preset.provider || 'Custom';
}

// 空态设计：对齐右侧面板 feature-panel-empty 的「标题 + 说明」形态
function renderCatalogEmptyState(title, detail) {
  return '<div class="settings-catalog-empty"><strong>' + escapeHtml(title) + '</strong>'
    + (detail ? '<span>' + escapeHtml(detail) + '</span>' : '') + '</div>';
}

function renderActiveModelBanner(isZh, name, detail) {
  return '<div class="settings-section"><div class="settings-active-banner"><div class="settings-active-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 1 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 1-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 1-.33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 1-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 1 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0 .33 1.82V9a1.65 1.65 0 0 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></div><div class="settings-active-info"><div class="settings-active-label">' + (isZh ? '当前选中' : 'CURRENTLY SELECTED') + '</div><div class="settings-active-name">' + escapeHtml(name) + '</div><div class="settings-active-detail">' + escapeHtml(detail) + '</div></div><span class="settings-active-badge">' + (isZh ? '生效中' : 'Active') + '</span></div></div>';
}

function renderOverviewContent(presets, dm, isZh) {
  const navIcons = {
    custom: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>',
    codex: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    opencode: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m16 18 6-6-6-6"/><path d="m8 6-6 6 6 6"/></svg>',
    speech: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>',
  };
  // 排序与文案：订阅型供应商在前（开箱即用），自定义兜底在后；文案面向用户收益而非工程动作
  const navItems = [
    { key: 'codex', title: isZh ? '使用 Codex 模型' : 'Use Codex models', desc: isZh ? '连接 OpenAI 账户，使用 Codex 订阅支持的模型' : 'Sign in with your OpenAI account and use the models in your Codex plan' },
    { key: 'opencode', title: isZh ? '使用 OpenCode 模型' : 'Use OpenCode models', desc: isZh ? '配置 OpenCode API Key，选择全球多家精选AI模型' : 'Add an OpenCode API key and pick from curated models worldwide' },
    { key: 'custom', title: isZh ? '添加自定义模型' : 'Add a custom model', desc: isZh ? '支持 OpenAI Chat Completions、Responses 和 Anthropic Messages API' : 'Works with OpenAI Chat Completions, Responses and Anthropic Messages APIs' },
    { key: 'speech', title: isZh ? '配置语音输入' : 'Set up voice input', desc: isZh ? '选择语音识别ASR模型，将语音转换为文字' : 'Pick an ASR model to turn speech into text' },
  ];
  const cards = presets.map((p, idx) => {
    const isActive = modelConfigMatchesPreset(dm, p);
    return [
      '<div class="settings-preset-card' + (isActive ? ' active' : '') + '" data-action="modelSettings.applyPreset" data-args="[' + idx + ']">',
      '<div class="settings-preset-dot"></div>',
      '<div class="settings-preset-info">',
      '<div class="settings-preset-name">' + escapeHtml(p.name || p.model || ('Preset ' + (idx + 1))) + '</div>',
      '<div class="settings-preset-detail">' + escapeHtml(presetSourceLabel(p) + ' · ' + (p.model || '—'))
        + (p.vision ? ' <span class="preset-tag preset-tag-vision">' + (isZh ? '视觉' : 'Vision') + '</span>' : '')
        + (p.authType === 'oauth-codex' ? ' <span class="preset-tag preset-tag-oauth">OAuth</span>' : '')
        + (p.providerName === 'OpenCode Zen' || p.providerName === 'OpenCode Go' ? ' <span class="preset-tag preset-tag-opencode">' + (p.providerName === 'OpenCode Go' ? 'Go' : 'OpenCode') + '</span>' : '')
        + '</div>',
      '</div>',
      '<div class="settings-preset-actions">',
      '<button class="settings-icon-btn star-btn' + (p.starred ? ' starred' : '') + '" type="button" title="' + (isZh ? (p.starred ? '取消星标' : '设为星标') : (p.starred ? 'Unstar' : 'Star')) + '" data-action="modelSettings.toggleStar" data-args="[' + idx + ']">',
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="' + (p.starred ? 'currentColor' : 'none') + '" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
      '</button>',
      '<button class="settings-icon-btn" type="button" title="' + (isZh ? '编辑' : 'Edit') + '" data-action="modelSettings.editPreset" data-args="[' + idx + ']">',
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>',
      '</button>',
      '<button class="settings-icon-btn danger" type="button" title="' + (isZh ? '删除' : 'Delete') + '" data-action="modelSettings.deletePreset" data-args="[' + idx + ']">',
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>',
      '</button>',
      '</div>',
      '</div>',
    ].join('');
  }).join('');
  return '<div class="settings-section"><div class="settings-section-title">' + (isZh ? '快速配置' : 'Quick setup') + '</div>'
      + '<div class="settings-overview-nav">' + navItems.map((item) =>
        '<button type="button" class="settings-overview-nav-item" data-action="modelSettings.switchTab" data-tab="' + escapeHtml(item.key) + '">'
        + '<span class="settings-overview-nav-icon">' + navIcons[item.key] + '</span>'
        + '<span><span class="settings-overview-nav-title">' + item.title + '</span><div class="settings-overview-nav-desc">' + item.desc + '</div></span>'
        + '</button>').join('') + '</div></div>'
    + '<div class="settings-section"><div class="settings-section-title">' + (isZh ? '模型列表' : 'Models') + '<span class="settings-section-hint">' + (isZh ? '点击卡片将其设为当前选择' : 'Click a card to make it the current selection') + '</span></div>'
      + (cards
        ? '<div class="settings-presets-grid">' + cards + '</div>'
        : renderCatalogEmptyState(isZh ? '暂无模型' : 'No models yet', isZh ? '从上方快速配置中选择一类开始添加' : 'Pick a category in Quick setup above to add one')) + '</div>';
}

// ── 通知设置（ADR-0030 editingSurface）已迁往智能编码空间 APP 设置面板
// （ph-settings.js 的「通知」页签：宿主集中承接自身与 coder）。
// 全局模型配置面板不承载工作空间策略。

function renderModelCatalogSettingsOverlay(host, data) {
  const isZh = getCurrentLanguage() === 'zh';
  const tab = window.ClawFW.settingsTab || 'overview';
  const presets = Array.isArray(data.presets) ? data.presets : [];
  const connections = data.connections || { opencode: { hasApiKey: false, tier: 'zen' } };
  const catalog = modelCatalogs?.[tab] || { models: [], loaded: false, loading: false, error: '' };
  const labels = { overview: isZh ? '总览' : 'Overview', custom: isZh ? '自定义模型' : 'Custom', codex: 'Codex', opencode: 'OpenCode', [REMOTE_TAB]: isZh ? '远程Claw' : 'Remote Claw', speech: isZh ? '语音识别' : 'Speech' };
  // 侧栏分组：核心四项直排，「其他」之下放语音识别
  const tabButton = (key) =>
    '<button class="ph-settings-tab' + (tab === key ? ' active' : '') + '" type="button" data-action="modelSettings.switchTab" data-tab="' + escapeHtml(key) + '">'
    + '<span class="ph-settings-tab-label">' + labels[key] + '</span></button>';
  const nav = ['overview', 'codex', 'opencode', REMOTE_TAB, 'custom'].map(tabButton).join('')
    + '<div class="ph-settings-tab-group">' + (isZh ? '其他' : 'Other') + '</div>'
    + tabButton('speech');
  const dm = data.config?.defaultModel || {};
  const speechConfig = getClawSpeechModelConfig() || {};
  const speechPreset = getClawSpeechPresets().find((preset) => preset.baseUrl === speechConfig.baseUrl && preset.apiKey === speechConfig.apiKey && preset.model === speechConfig.model && (preset.apiType || 'chat') === (speechConfig.apiType || 'chat'));
  const editing = Number.isInteger(settingsEditing) ? settingsEditing : null;
  const speechEditing = tab === 'speech' && getSpeechEditing() != null ? getSpeechEditing() : null;

  let content = '';
  if (tab === 'overview') {
    content = renderOverviewContent(presets, dm, isZh);
  } else if (tab === 'speech') {
    const banner = speechPreset ? renderActiveModelBanner(isZh, speechPreset.name || speechPreset.model, speechApiTypeLabel(speechPreset.apiType) + ' · ' + (speechPreset.model || '—')) : '';
    const speechParts = renderSpeechModelSection(isZh);
    content = banner + speechParts.content;
  } else if (tab === 'custom') {
    const customPresets = presets.map((p, idx) => ({ p, idx })).filter(({ p }) => !p.catalogProvider && p.authType !== 'oauth-codex' && !['OpenCode Zen', 'OpenCode Go'].includes(p.providerName));
    content = '<div class="settings-section"><div class="settings-section-title">' + (isZh ? '自定义模型' : 'Custom models') + '</div>'
      + (customPresets.length
        ? '<div class="settings-presets-grid">' + customPresets.map(({ p, idx }) => modelCatalogPresetCard(p, idx, isZh, false, modelConfigMatchesPreset(dm, p))).join('') + '</div>'
        : renderCatalogEmptyState(isZh ? '尚无自定义模型' : 'No custom models', isZh ? '点击右下角「添加模型」，接入任意 OpenAI 兼容端点' : 'Hit "Add model" in the corner to connect any OpenAI-compatible endpoint'))
      + '</div>';
  } else {
    const isCodex = tab === 'codex';
    const isRemote = tab === REMOTE_TAB;
    const selected = modelCatalogSelection || {};
    const multi = modelCatalogMulti === true;
    const providerPresets = presets.map((p, idx) => ({ p, idx })).filter(({ p }) => p.catalogProvider === tab || (isCodex && p.authType === 'oauth-codex') || (tab === 'opencode' && ['OpenCode Zen', 'OpenCode Go'].includes(p.providerName)));
    const addedIds = new Set(providerPresets.filter(({ p }) => !isRemote || p.remoteOrigin === relaySettings?.remote?.origin)
      .map(({ p }) => isRemote ? (p.remoteModelId || p.model) : p.model));
    const available = catalog.models.filter((model) => !addedIds.has(model.id));
    const statusHtml = catalog.error
      ? '<div class="settings-catalog-status error">' + escapeHtml(catalog.error) + '</div>'
      : catalog.loading ? '<div class="settings-catalog-status">' + (isZh ? '正在刷新模型目录…' : 'Refreshing model catalog…') + '</div>'
      : catalog.loaded ? '<div class="settings-catalog-status">' + (isZh ? '目录已更新' : 'Catalog refreshed') + '</div>' : '';
    let connectionArea;
    if (isCodex) {
      // Codex 连接：列表页只保留入口卡片，账号管理（多账号登录/切换/登出）进入专门配置页
      const cardIntro = '<div><div class="settings-connection-title">OpenAI OAuth</div><div class="settings-connection-description">' + (isZh ? '通过 OpenAI 账户连接 Codex 模型目录，支持多账号切换' : 'Connect OpenAI accounts to discover Codex models; multiple accounts supported') + '</div></div>';
      if (codexConnectionView && codexLoginTarget) {
        // 登录子页（添加账号 / 重新登录共用）：banner 只承载标题与说明；登录
        // 方式选择与状态面板是下方独立区块——登录过程信息不堆进 banner 卡片
        const isRelogin = !!codexLoginTarget.providerName;
        const loginTitle = isRelogin
          ? (isZh ? '重新登录 · ' : 'Re-login · ') + escapeHtml(codexLoginTarget.displayName || codexLoginTarget.providerName)
          : (isZh ? '添加账号' : 'Add account');
        connectionArea = '<div class="settings-section settings-connection-card settings-codex-auth">'
          + '<div class="settings-connection-row"><div>'
          + '<div class="settings-connection-title">' + loginTitle + '</div>'
          + '<div class="settings-connection-description">' + (isRelogin
            ? (isZh ? '重新授权将刷新该账号的凭证，账号名称与设置保持不变' : 'Re-authorize to refresh this account\'s credentials; its name and settings stay unchanged')
            : (isZh ? '使用 OpenAI 账户授权登录，登录后可在账号列表中切换' : 'Sign in with an OpenAI account, then switch between accounts in the list')) + '</div>'
          + '</div></div></div>'
          + '<div class="settings-section"><div class="settings-section-title">' + (isZh ? '登录方式' : 'Login method') + '</div>'
          + '<div class="codex-login-mode-row">'
          + '<select class="settings-input" id="codex-login-mode" data-claw-select data-claw-compact="true">'
          + '<option value="browser" selected>' + (isZh ? '浏览器授权（推荐）' : 'Browser authorization (recommended)') + '</option>'
          + '<option value="device">' + (isZh ? '设备码' : 'Device code') + '</option>'
          + '</select>'
          + '<button class="settings-btn settings-btn-primary" type="button" data-action="modelSettings.startCodexLogin">' + (isZh ? '开始登录' : 'Start login') + '</button>'
          + '</div>'
          + '<div class="settings-codex-login-hint">' + (isZh
            ? '浏览器授权：在本机打开系统默认浏览器完成授权。设备码：在任意设备的浏览器打开链接并输入代码完成授权。'
            : 'Browser: opens the system default browser on this machine. Device code: open the link in a browser on any device and enter the code.') + '</div>'
          + '</div>'
          + '<div class="settings-section"><div class="settings-section-title">' + (isZh ? '登录状态' : 'Login status') + '</div>'
          + '<div id="oauth-status-display" class="oauth-status-text settings-codex-auth-status">' + (isZh ? '尚未开始。选择登录方式后点击「开始登录」。' : 'Not started yet — pick a method and hit "Start login".') + '</div></div>';
      } else if (codexConnectionView) {
        // 账号列表页：banner 只保留重要操作（添加账号入口进登录子页）；
        // 账号项目作为独立区块列在下方，不塞进 banner 卡片（卡片套卡片）
        connectionArea = '<div class="settings-section settings-connection-card settings-codex-auth">'
          + '<div class="settings-connection-row">' + cardIntro
          + '<div class="oauth-action-row"><button class="settings-btn settings-btn-secondary" type="button" data-action="modelSettings.openCodexAddAccount">' + (isZh ? '添加账号' : 'Add account') + '</button></div></div></div>'
          + '<div class="settings-section"><div class="codex-accounts-titlebar">'
          + '<div class="settings-section-title">' + (isZh ? '账号' : 'Accounts') + '<span class="settings-section-hint">' + (isZh ? '切换全局生效' : 'switching applies globally') + '</span></div>'
          + '<button class="settings-icon-btn" type="button" title="' + (isZh ? '刷新账号与用量' : 'Refresh accounts and usage') + '" aria-label="' + (isZh ? '刷新账号与用量' : 'Refresh accounts and usage') + '" data-action="modelSettings.refreshCodexAccounts">'
          + '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M3 21v-5h5"/></svg></button>'
          + '</div>'
          + '<div id="codex-accounts-list" class="oauth-accounts-list"></div></div>';
      } else {
        connectionArea = '<div class="settings-section settings-connection-card settings-connection-entry" role="button" tabindex="0" data-action="modelSettings.openCodexConnections">'
          + '<div class="settings-connection-row">' + cardIntro
          + '<button class="settings-btn settings-btn-secondary" type="button" data-action="modelSettings.openCodexConnections">' + (isZh ? '管理账号' : 'Manage Accounts') + '</button>'
          + '</div></div>';
      }
    } else if (isRemote) {
      connectionArea = relaySharingView ? renderRelaySharing(isZh) : renderRelayConnection(isZh);
    } else {
      // OpenCode 连接：标题与 API Key 输入同行，输入即自动保存；不做状态徽章提升，保存失败反馈走目录状态区
      connectionArea = '<div class="settings-section settings-connection-card"><div class="settings-connection-row"><div><div class="settings-connection-title">OpenCode</div><div class="settings-connection-description">' + (isZh ? '配置 API Key 连接以发现可用模型，输入后自动保存' : 'Configure an API key to discover models; it saves as you type') + '</div></div><div class="settings-field settings-connection-inline"><label>API Key</label><div class="settings-key-field"><input class="settings-input" id="settings-opencode-key" type="password" autocomplete="new-password" value="' + escapeHtml(connections.opencode?.apiKey || '') + '" placeholder="' + (connections.opencode?.hasApiKey ? (isZh ? '已保存，留空保持不变' : 'Saved; leave blank to keep') : 'sk-…') + '" data-action="modelSettings.openCodeKeyField"><button class="settings-key-visibility" type="button" aria-label="' + (isZh ? '显示或隐藏 API Key' : 'Show or hide API key') + '" title="' + (isZh ? '显示或隐藏' : 'Show or hide') + '" data-action="modelSettings.toggleOpenCodeKeyVisibility"><svg id="opencode-eye-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg><svg id="opencode-eye-off-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:none;"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg></button></div></div></div></div>';
    }
    const addedGrid = providerPresets.length
      ? '<div class="settings-presets-grid">' + providerPresets.map(({ p, idx }) => modelCatalogPresetCard(p, idx, isZh,
        (isRemote && relaySettings?.remote?.origin && p.remoteOrigin !== relaySettings.remote.origin)
          || (catalog.loaded && !catalog.models.some((m) => m.id === (isRemote ? (p.remoteModelId || p.model) : p.model))), modelConfigMatchesPreset(dm, p))).join('') + '</div>'
      : renderCatalogEmptyState(isZh ? '尚未添加模型' : 'No models added', isZh ? '从下方可添加列表中选择模型加入' : 'Pick models from the available list below');
    // 可添加行索引寻址（inline onclick 传索引而非模型 id，避免注入与转义问题）
    modelCatalogAvailable = available.map((m) => m.id);
    const selectedCount = available.filter((m) => selected[m.id]).length;
    const modelInfoSpan = (m) => '<span class="settings-catalog-info"><strong>' + escapeHtml(m.displayName || m.id) + '</strong>' + (isRemote ? ' <span class="preset-tag">' + remoteFormat(m) + '</span>' : '') + '</span>';
    const availableHtml = available.length ? '<div class="settings-catalog-list">' + available.map((m, i) => multi
      ? '<label class="settings-catalog-model"><input type="checkbox" value="' + escapeHtml(m.id) + '" data-action="modelSettings.catalogModelSelection" ' + (selected[m.id] ? 'checked' : '') + '>' + modelInfoSpan(m) + '</label>'
      : '<div class="settings-catalog-model" data-action="modelSettings.addCatalogModel" data-provider="' + escapeHtml(tab) + '" data-row="' + i + '">' + modelInfoSpan(m) + '<span class="settings-catalog-add"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg></span></div>'
    ).join('') + '</div>'
      : renderCatalogEmptyState(
          catalog.loading ? (isZh ? '正在刷新模型目录…' : 'Refreshing catalog…') : catalog.loaded ? (isZh ? '没有可添加的模型' : 'Nothing to add') : (isZh ? '目录尚未加载' : 'Catalog not loaded'),
          catalog.loading ? '' : catalog.loaded ? (isZh ? '目录中的模型均已添加' : 'All catalog models are already added') : (isZh ? '点击上方刷新获取可添加的模型' : 'Use Refresh above to discover models'));
    const tierSelect = '<select class="settings-input settings-catalog-tier" id="settings-opencode-tier" data-claw-select data-claw-compact="true" data-action="modelSettings.onOpenCodeServiceChange"><option value="zen"' + (connections.opencode?.tier !== 'go' ? ' selected' : '') + '>Zen</option><option value="go"' + (connections.opencode?.tier === 'go' ? ' selected' : '') + '>Go</option></select>';
    const toolbarActions = (tab === 'opencode' ? tierSelect : '')
      + '<button class="settings-btn settings-btn-secondary" type="button" data-action="modelSettings.toggleCatalogMultiSelect">' + (multi ? (isZh ? '退出多选' : 'Exit multi-select') : (isZh ? '多选' : 'Multi-select')) + '</button>'
      + (multi ? '<button class="settings-btn settings-btn-primary" type="button" id="settings-catalog-add-selected" data-action="modelSettings.addSelectedCatalogModels" data-provider="' + escapeHtml(tab) + '">' + (isZh ? '添加所选' + (selectedCount ? '（' + selectedCount + '）' : '') : 'Add selected' + (selectedCount ? ' (' + selectedCount + ')' : '')) + '</button>' : '')
      + '<button class="settings-btn settings-btn-secondary" type="button" data-action="modelSettings.refreshCatalog" data-provider="' + escapeHtml(tab) + '">' + (isZh ? '刷新' : 'Refresh') + '</button>';
    // 间距节奏由 .settings-catalog-page 统一控制：区块间 16px，标题到内容 12px。
    // 子页（Codex 账号 / 模型共享）只承载配置，不铺已添加与目录列表。
    const isSubPage = (isCodex && codexConnectionView) || (isRemote && relaySharingView);
    content = connectionArea
      + (isSubPage ? '' : '<div class="settings-section"><div class="settings-section-title">' + (isZh ? '已添加' : 'Added') + '</div>' + addedGrid + '</div>'
        + '<div class="settings-section"><div class="settings-catalog-toolbar"><div class="settings-section-title">' + (isZh ? '可添加' : 'Available') + '</div><div class="settings-catalog-status">' + statusHtml + '</div><div class="settings-actions">' + toolbarActions + '</div></div>' + availableHtml + '</div>');
  }

  const body = editing !== null ? renderSettingsEditForm(editing, presets, isZh) : content;
  let footer = '';
  if (editing !== null) {
    footer = '<div class="settings-footer"><div class="settings-actions"><button class="settings-btn settings-btn-secondary" type="button" data-action="modelSettings.cancelEdit">' + (isZh ? '取消' : 'Cancel') + '</button><button class="settings-btn settings-btn-primary" type="button" data-action="modelSettings.savePreset" data-args="[' + editing + ']">' + (isZh ? '保存' : 'Save') + '</button></div></div>';
  } else if (tab === 'speech' && speechEditing !== null) {
    footer = '<div class="settings-footer"><div class="settings-actions"><button class="settings-btn settings-btn-secondary" type="button" data-action="modelSettings.cancelSpeechEdit">' + (isZh ? '取消' : 'Cancel') + '</button><button class="settings-btn settings-btn-primary" type="button" data-edit="' + speechEditing + '" data-action="modelSettings.saveSpeechPreset">' + (isZh ? '保存' : 'Save') + '</button></div></div>';
  }
  // 右下角悬浮按钮：自定义模型页「添加模型」、语音识别页「配置模型」（编辑态由 settings-footer 接管，互斥不叠加）
  const fabAction = tab === 'custom' ? { action: 'modelSettings.addPreset', label: isZh ? '添加模型' : 'Add model' }
    : tab === 'speech' ? { action: 'modelSettings.addSpeechPreset', label: isZh ? '配置模型' : 'Configure model' } : null;
  const fab = editing === null && speechEditing === null && fabAction
    ? '<button class="settings-fab" type="button" data-action="' + fabAction.action + '"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 5v14"/><path d="M5 12h14"/></svg>' + fabAction.label + '</button>'
    : '';
  // 连接卡片输入状态跨渲染保留：自动保存/目录刷新等重渲染不打断正在输入的 API Key
  const remoteDraft = ['claw-relay-origin', 'claw-relay-remote-key'].flatMap((id) => {
    const input = document.getElementById(id);
    return input?.dataset.dirty ? [{ id, value: input.value, focused: document.activeElement === input,
      start: input.selectionStart, end: input.selectionEnd }] : [];
  });
  const opencodeKeyEl = document.getElementById('settings-opencode-key');
  const opencodeKeySnapshot = opencodeKeyEl ? {
    value: opencodeKeyEl.value,
    visible: opencodeKeyEl.type === 'text',
    focused: document.activeElement === opencodeKeyEl,
    selStart: opencodeKeyEl.selectionStart,
    selEnd: opencodeKeyEl.selectionEnd,
  } : null;
  // 配置子页：head 左侧返回按钮（项目既有形态：feature-detail-close + 左箭头，同 ph-settings / feature-store）；
  // 登录子页返回账号列表页，账号列表页返回 Codex 主视图（动作按当前层级分发）
  const isCodexAuthPage = tab === 'codex' && codexConnectionView;
  const isRelaySharingPage = tab === REMOTE_TAB && relaySharingView;
  const codexAuthHeadTitle = !isCodexAuthPage ? '' : codexLoginTarget
    ? (codexLoginTarget.providerName ? (isZh ? '模型设置 · 重新登录' : 'Model settings · Re-login') : (isZh ? '模型设置 · 添加账号' : 'Model settings · Add account'))
    : (isZh ? '模型设置 · Codex 账号' : 'Model settings · Codex Accounts');
  const codexBackAction = codexLoginTarget ? 'modelSettings.backFromCodexLoginPage' : 'modelSettings.closeCodexConnections';
  const subPageTitle = isCodexAuthPage ? codexAuthHeadTitle
    : isRelaySharingPage ? (isZh ? '模型设置 · 模型共享' : 'Model settings · Model sharing') : '';
  const subPageSubtitle = isCodexAuthPage
    ? (isZh ? '连接 OpenAI 账户以使用 Codex 模型' : 'Connect your OpenAI account to use Codex models')
    : (isZh ? '让其他设备使用本机配置的模型' : 'Let other devices use models configured on this Claw');
  const subPageBackAction = isCodexAuthPage ? codexBackAction : 'modelSettings.closeRelaySharing';
  const headLeftHtml = isCodexAuthPage || isRelaySharingPage
    ? '<div style="display:flex;align-items:center;gap:4px;">'
      + '<button class="feature-detail-close" type="button" title="' + (isZh ? '返回' : 'Back') + '" data-action="' + subPageBackAction + '" style="margin-right:8px;font-size:16px;"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 19-7-7 7-7"></path><path d="M19 12H5"></path></svg></button>'
      + '<div><div class="feature-detail-title">' + subPageTitle + '</div><div class="feature-detail-subtitle">' + subPageSubtitle + '</div></div></div>'
    : '<div><div class="feature-detail-title">' + (isZh ? '模型设置' : 'Model settings') + '</div><div class="feature-detail-subtitle">' + (isZh ? '管理模型连接与模型' : 'Manage model connections and models') + '</div></div>';
  host.innerHTML = '<div class="feature-detail-overlay"><div class="feature-detail-window ph-settings-window">'
    + '<div class="feature-detail-head">' + headLeftHtml + '<button class="feature-detail-close" type="button" data-action="modelSettings.close">×</button></div>'
    + '<div class="ph-settings-layout"><div class="ph-settings-sidebar">' + nav + '</div><div class="ph-settings-content settings-catalog-page' + (tab === 'codex' || tab === 'opencode' ? ' settings-scroll-quiet' : '') + '">' + body + '</div></div>'
    + footer
    + fab
    + '</div></div>';
  for (const { id, value, focused, start, end } of remoteDraft) {
    const input = document.getElementById(id);
    if (!input) continue;
    input.value = value;
    input.dataset.dirty = 'true';
    if (focused) {
      input.focus();
      if (start !== null) input.setSelectionRange(start, end);
    }
  }
  // 远端 API Key 的明文状态跨重渲染保持（与 OpenCode 的 key 快照同理）。
  if (relayKeyVisible) {
    const relayKeyInput = document.getElementById('claw-relay-remote-key');
    if (relayKeyInput) {
      relayKeyInput.type = 'text';
      const eyeOn = document.getElementById('relay-eye-icon');
      const eyeOff = document.getElementById('relay-eye-off-icon');
      if (eyeOn) eyeOn.style.display = 'none';
      if (eyeOff) eyeOff.style.display = 'block';
    }
  }
  // API Key 失焦即落盘：blur 不冒泡且委托 focusout 会与 innerHTML 替换的
  // 移除时序冲突（重入渲染抛 NotFoundError），故用元素级监听。元素随每次
  // innerHTML 重建，监听随之消亡，无累积。
  const keyInput = document.getElementById('settings-opencode-key');
  if (keyInput) keyInput.addEventListener('blur', () => { flushOpenCodeKeySave(); });
  if (opencodeKeySnapshot) {
    const restoredKey = document.getElementById('settings-opencode-key');
    if (restoredKey) {
      restoredKey.value = opencodeKeySnapshot.value;
      if (opencodeKeySnapshot.visible) {
        restoredKey.type = 'text';
        const eyeOn = document.getElementById('opencode-eye-icon');
        const eyeOff = document.getElementById('opencode-eye-off-icon');
        if (eyeOn) eyeOn.style.display = 'none';
        if (eyeOff) eyeOff.style.display = 'block';
      }
      if (opencodeKeySnapshot.focused) {
        restoredKey.focus();
        try { restoredKey.setSelectionRange(opencodeKeySnapshot.selStart, opencodeKeySnapshot.selEnd); } catch (e) { /* type=password may reject on some browsers */ }
      }
    }
  }
  // 编辑表单：先填充思考强度选项，再交给 ClawSelect 增强原生下拉
  // （注意：populateThinkingEffortOptions 是模块级 const，不挂 window——
  //  d9783e39 收敛导出时这里曾残留 window. 前缀调用，守卫静默失败导致
  //  下拉空壳、保存把 thinkingEffort 写成 null。必须裸标识符调用。）
  if (editing !== null) populateThinkingEffortOptions();
  enhanceAll(host);
  if (editing !== null) {
    const protocolSelect = document.getElementById('settings-preset-provider');
    const baseUrlInput = document.getElementById('settings-preset-baseurl');
    if (protocolSelect && baseUrlInput) {
      protocolSelect.addEventListener('change', syncBaseEndpointBadge);
      baseUrlInput.addEventListener('input', syncBaseEndpointBadge);
      document.getElementById('settings-preset-model')?.addEventListener('input', syncBaseEndpointBadge);
      syncBaseEndpointBadge();
    }
    if (presets[editing]?.authType === 'oauth-codex') refreshOAuthStatus();
  }
  // 账号页统一回填：本函数整体重建 DOM，#codex-accounts-list 随之变为空容器；
  // 目录刷新（refreshModelCatalog 前后各一次）、保存配置等任何路径触发的重渲染
  // 都必须重新拉取账号列表，否则列表悬空（表现为账号"莫名消失"）。登录子页
  // 无列表容器，不发起请求
  if (codexConnectionView && !codexLoginTarget && tab === 'codex') {
    renderCodexAccountsList();
  }
}

const RELAY_EYE_ICON = '<svg id="relay-eye-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
const RELAY_EYE_OFF_ICON = '<svg id="relay-eye-off-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:none;"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

// 远端连接卡：API Key 与 OpenCode 卡同构（同一套 key 框与可见性按钮），
// 输入防抖后自动保存连接并加载目录，不设显式加载按钮。
function renderRelayConnection(isZh) {
  const label = (zh, en) => isZh ? zh : en;
  const { remote = {} } = relaySettings || {};
  const keyPlaceholder = !relaySettings ? label('正在加载…', 'Loading…') : 'claw_…';
  return '<div class="settings-section settings-connection-card">'
    + '<div class="settings-connection-row"><div>'
    + '<div class="settings-connection-title">' + label('远程Claw模型', 'Remote Claw models') + '</div>'
    + '<div class="settings-connection-description">' + label('输入服务地址与API Key，获取由远程Advclaw共享的模型', 'Enter the service address and API key to load models shared by a remote Advclaw') + '</div>'
    + '</div>'
    + '<button class="settings-btn settings-btn-secondary" type="button" data-action="modelSettings.openRelaySharing">' + label('配置模型共享', 'Model sharing') + '</button>'
    + '</div>'
    + '<div class="settings-row">'
    + '<div class="settings-field"><label for="claw-relay-origin">' + label('远端工作台地址', 'Remote workbench address') + '</label>'
    + '<input class="settings-input" id="claw-relay-origin" type="url" placeholder="https://claw.example.com" value="' + escapeHtml(remote.origin || '') + '" data-action="modelSettings.relayFieldChanged" data-event="input"></div>'
    + '<div class="settings-field settings-connection-inline"><label for="claw-relay-remote-key">' + label('API Key', 'API Key') + '</label>'
    + '<div class="settings-key-field"><input class="settings-input" id="claw-relay-remote-key" type="password" autocomplete="new-password" value="' + escapeHtml(remote.apiKey || '') + '" placeholder="' + keyPlaceholder + '" data-action="modelSettings.relayFieldChanged" data-event="input">'
    + '<button class="settings-key-visibility" type="button" aria-label="' + label('显示或隐藏 API Key', 'Show or hide API key') + '" title="' + label('显示或隐藏', 'Show or hide') + '" data-action="modelSettings.toggleRelayKeyVisibility">' + RELAY_EYE_ICON + RELAY_EYE_OFF_ICON + '</button></div></div>'
    + '</div>'
    + (relayError ? '<div class="settings-catalog-status error" role="alert">' + escapeHtml(relayError) + '</div>' : '')
    + '</div>';
}

// 模型共享配置子页：由远端连接卡的「配置模型共享」进入，形态与 Codex 账号管理一致。
// Key 是一个列表：每台设备或每位使用者单独一把，各自命名、各自删除；不提供「重置」，
// 泄露或换设备时删除旧 Key 再添加新 Key。
function renderRelaySharing(isZh) {
  const label = (zh, en) => isZh ? zh : en;
  const { sharing = {}, authEnabled } = relaySettings || {};
  const disabled = relayBusy ? ' disabled' : '';
  const button = (action, title, extra = '') => '<button type="button" class="settings-btn settings-btn-secondary" data-action="modelSettings.' + action + '"' + disabled + extra + '>' + title + '</button>';
  if (!relaySettings) {
    return '<div class="settings-section"><div class="settings-section-title">' + label('模型共享', 'Model sharing') + '</div>'
      + '<div class="settings-catalog-status">' + label('正在加载…', 'Loading…') + '</div></div>';
  }
  if (!authEnabled) {
    return '<div class="settings-section settings-connection-card">'
      + '<div class="settings-connection-title">' + label('模型共享', 'Model sharing') + '</div>'
      + '<div class="settings-connection-description">' + label('共享需要先开启工作台访问保护并登录；仅连接远端 Claw 不需要。', 'Sharing requires workbench access protection and signing in. Connecting to a remote Claw does not.') + '</div></div>';
  }
  const keys = sharing.keys || [];
  return '<div class="settings-section settings-connection-card">'
    + '<div class="settings-connection-title">' + label('共享本机模型', 'Share models from this Claw') + '</div>'
    + '<div class="settings-connection-description">' + label('开启后，持有 Key 的设备可以调用本机所有受支持的模型。给每台设备或每位使用者单独发一把 Key，不再使用时删除即可。', 'Devices with a key can call all supported models configured on this Claw. Create one key per device or person and delete it when it is no longer needed.') + '</div>'
    + '<div class="oauth-action-row">' + button('toggleRelaySharing', sharing.enabled ? label('关闭共享', 'Stop sharing') : label('开启共享', 'Start sharing'))
    + button('copyRelayAddress', label('复制工作台地址', 'Copy workbench address')) + '</div>'
    + (relayError ? '<div class="settings-catalog-status error" role="alert">' + escapeHtml(relayError) + '</div>' : '')
    + '<div class="settings-divider"></div>'
    + '<div class="proxy-toggle-row">'
    + '<label class="proxy-toggle-label" for="settings-relay-media-hosting">'
    + '<div>' + label('图片托管', 'Image hosting') + '</div>'
    + '<div class="settings-connection-description">' + label('允许其他设备先把图片传送到本机，由本机在调用模型时一并发送，图片较多的对话也能顺畅进行。图片按共享 Key 分开保存、自动清理，仅持有该 Key 的设备可访问。', 'Let other devices upload images ahead of a model call so conversations with many images keep working. Images are stored per shared key, expire automatically, and are only accessible with that key.') + '</div>'
    + (!sharing.enabled ? '<div class="settings-catalog-status">' + label('共享开启后，图片托管才会生效。', 'Image hosting starts working once sharing is on.') + '</div>' : '')
    + '</label>'
    + '<label class="proxy-switch">'
    + '<input type="checkbox" id="settings-relay-media-hosting"' + (sharing.mediaHosting ? ' checked' : '') + disabled + ' data-action="modelSettings.toggleRelayMediaHosting" data-event="change">'
    + '<span class="proxy-switch-slider"></span>'
    + '</label>'
    + '</div>'
    + '</div>'
    + '<div class="settings-section"><div class="settings-catalog-toolbar"><div class="settings-section-title">API Keys</div>'
    + button('addSharingKey', label('添加 Key', 'Add key')) + '</div>'
    + (keys.length && !sharing.enabled ? '<div class="settings-catalog-status">' + label('共享已关闭，以下 Key 暂时不可用。', 'Sharing is off, so these keys are inactive.') + '</div>' : '')
    + (keys.length
      ? '<div class="oauth-accounts-list sharing-key-list">' + keys.map((entry) => sharingKeyRowHtml(entry, isZh, disabled)).join('') + '</div>'
      : renderCatalogEmptyState(label('尚无 API Key', 'No API keys yet'),
          label('点击「添加 Key」创建，再把工作台地址和 Key 填到另一台设备的「远程Claw模型」里', 'Use "Add key", then enter the workbench address and key under Remote Claw models on the other device')))
    + '</div>';
}

const SHARING_KEY_MASK = '•'.repeat(32);

// Key 行复用 settings-preset-card 配方（与 Codex 账号行同一容器 .oauth-accounts-list）。
// 行本身没有整卡动作，操作全部走行内按钮（.sharing-key-list 让它们常显，不靠悬停）；
// Key 默认掩码，明文状态按行记在 visibleSharingKeys，重渲染时据此决定显示明文还是掩码。
function sharingKeyRowHtml(entry, isZh, disabled) {
  const label = (zh, en) => isZh ? zh : en;
  const shown = visibleSharingKeys.has(entry.id);
  const attrs = ' data-key-id="' + escapeHtml(entry.id) + '" data-name="' + escapeHtml(entry.name) + '"' + disabled;
  const action = (name, title, extraClass = '') => '<button class="settings-btn settings-btn-secondary' + (extraClass ? ' ' + extraClass : '') + '" type="button" data-action="modelSettings.' + name + '"' + attrs + '>' + title + '</button>';
  return '<div class="settings-preset-card sharing-key-row">'
    + '<div class="settings-preset-info">'
    + '<div class="settings-preset-name">' + escapeHtml(entry.name) + '</div>'
    + '<div class="settings-preset-detail sharing-key-value" id="sharing-key-value-' + escapeHtml(entry.id) + '">' + escapeHtml(shown ? entry.key : SHARING_KEY_MASK) + '</div>'
    + '</div>'
    + '<div class="settings-preset-actions">'
    + action('toggleSharingKeyVisibility', shown ? label('隐藏', 'Hide') : label('显示', 'Show'))
    + action('copySharingKey', label('复制', 'Copy'))
    + action('renameSharingKey', label('重命名', 'Rename'))
    + action('deleteSharingKey', label('删除', 'Delete'), 'settings-btn-quiet')
    + '</div></div>';
}

function sharingKeyOf(el) {
  return relaySettings?.sharing?.keys?.find((entry) => entry.id === el?.dataset?.keyId);
}

async function relayRequest(suffix, method = 'GET', payload) {
  const response = await fetch(RELAY_SETTINGS + suffix, { method,
    ...(payload ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : {}) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || 'HTTP ' + response.status);
  return data;
}

async function loadRelaySettings() {
  const owner = settingsData;
  try {
    const loaded = await relayRequest('');
    if (settingsData !== owner || relayBusy) return;
    relaySettings = loaded;
    relayError = '';
    renderSettingsOverlay();
    if (relaySettings.remote?.hasApiKey) await refreshModelCatalog(REMOTE_TAB);
  } catch (error) {
    if (settingsData !== owner) return;
    relayError = error.message;
    renderSettingsOverlay();
  }
}

// 共享 Key 的增（POST）/ 改名（PUT）/ 删（DELETE）都回整份设置，和总开关走同一条更新路径。
async function updateRelay(suffix, payload, method = 'PUT') {
  if (relayBusy) return;
  const owner = settingsData;
  relayBusy = true;
  try {
    const result = await relayRequest(suffix, method, payload);
    if (settingsData !== owner) return;
    relayError = '';
    if (suffix === '/remote') {
      relaySettings = { ...relaySettings, remote: result.remote };
      (modelCatalogs ||= {})[REMOTE_TAB] = { models: result.models, loaded: true, loading: false, error: '',
        mediaHosting: result.mediaHosting || null };
      modelCatalogSelection = {};
      for (const id of ['claw-relay-origin', 'claw-relay-remote-key']) {
        const input = document.getElementById(id);
        if (input) delete input.dataset.dirty;
      }
    } else {
      relaySettings = result;
    }
  } catch (error) {
    if (settingsData === owner) relayError = error.message;
  } finally {
    relayBusy = false;
    if (settingsData === owner) renderSettingsOverlay();
  }
}

// 子路径部署时地址带前缀（如 http://host/advclaw/）：与已保存地址比较前把结尾斜杠
// 一并规整，否则输入框里的一个斜杠就会把同一台主机判成「更换主机」。
function relayOriginKey(value) {
  try {
    const url = new URL(value);
    return url.origin + url.pathname.replace(/\/+$/, '');
  } catch { return ''; }
}

// 输入即连接：地址或 Key 还在输入中时不发请求，等防抖窗口结束后再提交。
// 已保存过 Key 时，只改地址也可以直接连接（服务端保留原 Key）。
function connectRelay() {
  const origin = document.getElementById('claw-relay-origin')?.value.trim() || '';
  const apiKey = document.getElementById('claw-relay-remote-key')?.value.trim() || '';
  if (!origin) return;
  if (!apiKey && !relaySettings?.remote?.hasApiKey) return;
  let changedHost = false;
  try {
    changedHost = !!relaySettings?.remote?.origin
      && relayOriginKey(origin) !== relayOriginKey(relaySettings.remote.origin);
  } catch {}
  const isZh = getCurrentLanguage() === 'zh';
  if (changedHost && !confirm(isZh ? '更换主机后，原主机的模型将不可用，不会自动改连新主机。继续？' : 'Models from the previous host will become unavailable and will not be redirected. Continue?')) return;
  return updateRelay('/remote', { origin, apiKey });
}

const RELAY_COMMIT_DELAY = 800;
function relayFieldChanged(input) {
  input.dataset.dirty = 'true';
  if (relayCommitTimer) clearTimeout(relayCommitTimer);
  relayCommitTimer = setTimeout(() => { relayCommitTimer = null; connectRelay(); }, RELAY_COMMIT_DELAY);
}

function toggleRelayKeyVisibility() {
  const input = document.getElementById('claw-relay-remote-key');
  if (!input) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  relayKeyVisible = show;
  const eyeOn = document.getElementById('relay-eye-icon');
  const eyeOff = document.getElementById('relay-eye-off-icon');
  if (eyeOn) eyeOn.style.display = show ? 'none' : 'block';
  if (eyeOff) eyeOff.style.display = show ? 'block' : 'none';
}

function openRelaySharing() {
  relaySharingView = true;
  renderSettingsOverlay();
}

function closeRelaySharing() {
  relaySharingView = false;
  renderSettingsOverlay();
}

async function copyRelayValue(value) {
  if (!value) return;
  try { await navigator.clipboard.writeText(value); }
  catch { window.prompt(getCurrentLanguage() === 'zh' ? '请复制以下内容' : 'Copy the value below', value); }
}

// 显示／隐藏就地改行内的 Key 文本与按钮文案，不整体重渲染。
function toggleSharingKeyVisibility(el) {
  const entry = sharingKeyOf(el);
  if (!entry) return;
  const show = !visibleSharingKeys.has(entry.id);
  if (show) visibleSharingKeys.add(entry.id);
  else visibleSharingKeys.delete(entry.id);
  const value = document.getElementById('sharing-key-value-' + entry.id);
  if (value) value.textContent = show ? entry.key : SHARING_KEY_MASK;
  el.textContent = getCurrentLanguage() === 'zh' ? (show ? '隐藏' : '显示') : (show ? 'Hide' : 'Show');
}

function renameSharingKey(el) {
  if (!sharingKeyOf(el)) return;
  const name = prompt(getCurrentLanguage() === 'zh' ? 'Key 显示名' : 'Key display name', el?.dataset?.name || '')?.trim();
  // 取消或留空都不改名
  if (!name) return;
  return updateRelay('/keys/' + encodeURIComponent(el.dataset.keyId), { name });
}

function deleteSharingKey(el) {
  const entry = sharingKeyOf(el);
  if (!entry) return;
  const isZh = getCurrentLanguage() === 'zh';
  if (confirm(isZh ? '删除后「' + entry.name + '」的 Key 立即失效，正在使用它的设备将无法再发起请求。继续？'
    : 'The key "' + entry.name + '" stops working immediately; devices using it must switch to another key. Continue?')) {
    visibleSharingKeys.delete(entry.id);
    return updateRelay('/keys/' + encodeURIComponent(entry.id), undefined, 'DELETE');
  }
}

async function refreshModelCatalog(provider) {
  const catalogs = modelCatalogs || (modelCatalogs = {});
  const current = catalogs[provider] || { models: [], loaded: false, loading: false, error: '' };
  if (current.loading) return;
  const pending = { ...current, loading: true, error: '' };
  catalogs[provider] = pending;
  renderSettingsOverlay();
  try {
    let data;
    if (provider === REMOTE_TAB) {
      data = await relayRequest('/catalog', 'POST');
      if (catalogs[provider] !== pending) return;
    } else {
      const response = await fetch('/protoclaw/model_catalog/' + encodeURIComponent(provider), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status));
    }
    catalogs[provider] = { models: Array.isArray(data.models) ? data.models : [], loaded: true, loading: false, error: '',
      ...(provider === REMOTE_TAB ? { mediaHosting: data.mediaHosting || null } : {}) };
  } catch (error) {
    if (catalogs[provider] !== pending) return;
    catalogs[provider] = { ...(provider === REMOTE_TAB ? { models: [], loaded: false } : current), loading: false, error: error.message || String(error) };
  }
  renderSettingsOverlay();
}

function setCatalogModelSelection(input) {
  const selected = modelCatalogSelection || (modelCatalogSelection = {});
  if (input.checked) selected[input.value] = true;
  else delete selected[input.value];
  // 就地更新按钮计数，不整体重渲染（避免勾选时列表跳动）
  const addBtn = document.getElementById('settings-catalog-add-selected');
  if (addBtn) {
    const count = document.querySelectorAll('.settings-catalog-list input[type="checkbox"]:checked').length;
    const isZh = getCurrentLanguage() === 'zh';
    addBtn.textContent = isZh ? '添加所选' + (count ? '（' + count + '）' : '') : 'Add selected' + (count ? ' (' + count + ')' : '');
  }
}

function toggleOpenCodeKeyVisibility() {
  const input = document.getElementById('settings-opencode-key');
  if (!input) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  const eyeOn = document.getElementById('opencode-eye-icon');
  const eyeOff = document.getElementById('opencode-eye-off-icon');
  if (eyeOn) eyeOn.style.display = show ? 'none' : 'block';
  if (eyeOff) eyeOff.style.display = show ? 'block' : 'none';
}

function toggleCatalogMultiSelect() {
  modelCatalogMulti = modelCatalogMulti !== true;
  modelCatalogSelection = {};
  renderSettingsOverlay();
}

async function onOpenCodeServiceChange() {
  // 切换 Zen/Go 即保存连接（空 Key 时服务端保留现有值）并按新服务刷新目录
  await saveModelConnection();
}

async function addCatalogModels(provider, ids) {
  const data = settingsData;
  const catalog = modelCatalogs?.[provider];
  if (!data || !catalog || !ids.length) return;
  const chosen = new Set(ids);
  for (const model of catalog.models) {
    if (!chosen.has(model.id)) continue;
    if (provider === REMOTE_TAB) {
      const origin = relaySettings?.remote?.origin;
      if (!origin || data.presets.some((p) => p.catalogProvider === REMOTE_TAB && p.remoteOrigin === origin
        && (p.remoteModelId || p.model) === model.id)) continue;
      // 显示名继承共享端的 displayName，模型名继承共享端预设的模型名；
      // 目录 ID 只用于寻址，不进展示面。
      const displayName = model.displayName || model.id;
      const modelName = model.modelName || displayName;
      let name = displayName;
      for (let n = 2; data.presets.some((p) => p.name === name); n++) name = displayName + ' (' + n + ')';
      data.presets.push({ ...newPresetGenerationDefaults(), name, providerName: '远程Claw',
        catalogProvider: REMOTE_TAB, remoteOrigin: origin, remoteModelId: model.id, provider: model.protocol,
        model: modelName, apiSurface: model.apiSurface, responsesProfile: model.responsesProfile,
        remoteMedia: false,
        vision: model.vision, contextLength: model.contextLength, compressRatio: model.compressRatio,
        thinkingEffort: model.thinkingEffort, thinkingBudgetTokens: model.thinkingBudgetTokens, maxTokens: model.maxTokens });
      continue;
    }
    const isCodex = provider === 'codex';
    const protocolInfo = isCodex ? { protocol: 'openai', apiSurface: 'responses' } : resolveOpenCodeProtocolClient(model.id);
    const name = (isCodex ? 'Codex ' : 'OpenCode ') + model.id;
    if (data.presets.some((preset) => preset.catalogProvider === provider && preset.model === model.id)) continue;
    const serviceTiers = Array.isArray(model.serviceTiers)
      ? model.serviceTiers.filter((tier) => tier && tier.id)
      : [];
    if (isCodex && !serviceTiers.some((tier) => tier.id === 'priority')
      && (model.additionalSpeedTiers || []).includes('fast')) {
      serviceTiers.push({ id: 'priority', name: 'Fast', description: '' });
    }
    const defaultServiceTier = serviceTiers.some((tier) => tier.id === model.defaultServiceTier)
      ? model.defaultServiceTier
      : '';
    const providerOptions = { ...(model.providerOptions || {}) };
    if (defaultServiceTier) providerOptions.service_tier = defaultServiceTier;
    else if (isCodex) delete providerOptions.service_tier;
    // 目录来源预设的生成参数分两类取值：
    //   Codex —— 上游 /models 回报真实能力，输出预算 0（不限）、温度 0、
    //            思考预算留空（用厂商默认）、窗口取 context_window。
    //   OpenCode —— 目录只回报 id（无窗口/能力字段），与「添加自定义模型」
    //            共用同一份通用默认值，两处不再各写一套。
    const generation = isCodex ? {
      thinkingEffort: model.thinkingEffort || null,
      thinkingBudgetTokens: null,
      maxTokens: 0,
      temperature: 0,
      vision: true,
      contextLength: model.contextLength || null,
      compressRatio: DEFAULT_COMPRESS_RATIO,
      customHeaders: [],
    } : newPresetGenerationDefaults();
    data.presets.push({
      name, providerName: isCodex ? 'OpenAI OAuth' : 'OpenCode ' + ((data.connections?.opencode?.tier === 'go') ? 'Go' : 'Zen'),
      catalogProvider: provider, provider: protocolInfo.protocol, apiSurface: protocolInfo.apiSurface,
      authType: isCodex ? 'oauth-codex' : '', clientId: isCodex ? 'app_EMoamEEZ73f0CkXaXp7hrann' : '',
      model: model.id, baseUrl: isCodex ? 'https://chatgpt.com/backend-api/codex' : (data.connections?.opencode?.tier === 'go' ? OPENCODE_GO_BASE_URL : OPENCODE_ZEN_BASE_URL),
      apiKey: '',
      ...generation,
      providerOptions,
      ...(isCodex ? { serviceTiers, additionalSpeedTiers: model.additionalSpeedTiers || [] } : {}),
      starred: false,
    });
  }
  modelCatalogSelection = {};
  await saveSettingsConfig();
}

async function addCatalogModel(provider, rowIdx) {
  const modelId = modelCatalogAvailable[rowIdx];
  if (!modelId) return;
  await addCatalogModels(provider, [modelId]);
}

async function addSelectedCatalogModels(provider) {
  const checks = document.querySelectorAll('.settings-catalog-list input[type="checkbox"]:checked');
  await addCatalogModels(provider, Array.from(checks, (input) => input.value));
}

let _opencodeKeySaveTimer = null;

function onOpenCodeKeyInput() {
  if (_opencodeKeySaveTimer) clearTimeout(_opencodeKeySaveTimer);
  _opencodeKeySaveTimer = setTimeout(() => {
    _opencodeKeySaveTimer = null;
    saveModelConnection({ quiet: true });
  }, 700);
}

async function flushOpenCodeKeySave() {
  if (!_opencodeKeySaveTimer) return;
  clearTimeout(_opencodeKeySaveTimer);
  _opencodeKeySaveTimer = null;
  await saveModelConnection({ quiet: true });
}

function updateOpenCodeSaveFeedback(failed, message) {
  // 状态徽章已取消：自动保存失败就地写入目录状态区（成功不打扰，下次目录刷新自然覆盖）
  if (!failed) return;
  const status = document.querySelector('.settings-catalog-status');
  if (status) { status.classList.add('error'); status.textContent = message; }
}

async function saveModelConnection(opts) {
  const quiet = opts?.quiet === true;
  const key = document.getElementById('settings-opencode-key')?.value || '';
  const tier = document.getElementById('settings-opencode-tier')?.value === 'go' ? 'go' : 'zen';
  const prev = settingsData?.connections?.opencode;
  const response = await fetch('/protoclaw/model_connections', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ opencode: { apiKey: key, tier } }),
  }).catch(() => null);
  const result = response ? await response.json().catch(() => ({})) : {};
  if (!response || !response.ok) {
    if (!quiet) alert(result.error || 'Failed to save connection');
    updateOpenCodeSaveFeedback(true, getCurrentLanguage() === 'zh' ? 'API Key 自动保存失败' : 'Auto-save failed');
    return;
  }
  // 面板可能已在请求飞行中关闭（settingsData 置空），此时无需再更新本地状态
  if (!window.ClawFW.settingsOpen) return;
  settingsData.connections = { opencode: result.opencode };
  // 自动保存成功不打扰（不重渲染，避免打断输入焦点）；显式保存走整体重渲染
  if (!quiet) renderSettingsOverlay();
  // 凭证或服务发生变化才刷新目录；输入过程中的重复保存不重复拉取
  const changed = (result.opencode?.apiKey || '') !== (prev?.apiKey || '')
    || (result.opencode?.tier === 'go') !== (prev?.tier === 'go');
  if (result.opencode?.hasApiKey && changed) refreshModelCatalog('opencode');
}

function openCodexConnectionView() {
  codexConnectionView = true;
  codexLoginTarget = null;
  // 进入账号页：先按已有快照渲染（不闪），再标记过期，由列表渲染静默重拉
  invalidateCodexAccounts();
  // 账号列表回填由 renderSettingsOverlay 统一负责（见其尾部），无需再经
  // refreshOAuthStatus 转发一次（避免双 fetch）
  renderSettingsOverlay();
}

function closeCodexConnectionView() {
  // 返回列表页时终止未完成的登录轮询（服务端流程继续，状态以再次进入时的刷新为准）
  stopOAuthPolling();
  codexConnectionView = false;
  codexLoginTarget = null;
  renderSettingsOverlay();
  refreshOAuthStatus();
}

// 进入登录子页：providerName 空 = 添加新账号；非空 = 该槽位重新登录
// （token 覆盖写入原槽位，displayName 与 active 指针不变）
function openCodexLoginPage(providerName, displayName) {
  codexLoginTarget = { providerName: providerName || '', displayName: displayName || '' };
  renderSettingsOverlay();
  // 登录子页进入时检查代理环境（未配置代理时 OpenAI 登录请求可能被地区限制拦截）；
  // 警告写入登录状态面板
  checkOAuthProxy(getCurrentLanguage() === 'zh');
}

// 登录子页返回账号列表页：终止未完成的登录轮询（服务端流程继续）
function backFromCodexLoginPage() {
  stopOAuthPolling();
  codexLoginTarget = null;
  renderSettingsOverlay();
}

// 登录成功后由 oauth-flow 回调：回到账号列表页。面板可能已关闭（定时器
// 滞后触发），此时只重置状态不重渲染；不在登录子页时是 no-op（编辑表单
// 路径的登录不走本函数）
function exitCodexLoginPage() {
  if (!codexLoginTarget) return;
  codexLoginTarget = null;
  if (window.ClawFW.settingsOpen) renderSettingsOverlay();
}

// 登录子页「开始登录」：读取方式选择（浏览器授权 / 设备码）发起 OAuth 流程
function startCodexLoginFromPage() {
  const select = document.getElementById('codex-login-mode');
  startOAuthLogin(select?.value === 'device' ? 'device' : 'browser');
}

function modelCatalogPresetCard(preset, idx, isZh, missing, isActive) {
  const providerLabel = preset.catalogProvider === REMOTE_TAB ? '远程Claw · ' + remoteFormat(preset) : presetSourceLabel(preset);
  const detailLabel = providerLabel + ' · ' + (preset.model || '—');
  // 与总览/语音预设卡同构：圆点 + 名称/详情 + 编辑/删除图标按钮，整卡点击应用
  const tier = isCodexPreset(preset) ? selectedCodexTier(preset) : '';
  const tierMeta = Array.isArray(preset.serviceTiers) ? preset.serviceTiers.find((item) => item.id === tier) : null;
  const tierLabel = tier === 'priority' ? (tierMeta?.name || 'Fast') : tierMeta?.name || tier;
  return '<div class="settings-preset-card' + (isActive ? ' active' : '') + '" data-action="modelSettings.applyPreset" data-args="[' + idx + ']">'
    + '<div class="settings-preset-dot"></div>'
    + '<div class="settings-preset-info">'
    + '<div class="settings-preset-name">' + escapeHtml(preset.name || preset.model) + '</div>'
    + '<div class="settings-preset-detail">' + escapeHtml(detailLabel) + (tier ? ' · ' + escapeHtml(tierLabel) : '') + (missing ? ' <span class="preset-tag">' + (isZh ? '目录中不存在' : 'Not in catalog') + '</span>' : '') + '</div>'
    + '</div>'
    + '<div class="settings-preset-actions">'
    + '<button class="settings-icon-btn" type="button" title="' + (isZh ? '编辑' : 'Edit') + '" data-action="modelSettings.editPreset" data-args="[' + idx + ']"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg></button>'
    + '<button class="settings-icon-btn danger" type="button" title="' + (isZh ? '删除' : 'Delete') + '" data-action="modelSettings.deletePreset" data-args="[' + idx + ']"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg></button>'
    + '</div></div>';
}

function renderSettingsOverlay() {
  const host = ensureSettingsHost();
  if (!window.ClawFW.settingsOpen) {
    host.innerHTML = '';
    return;
  }
  const data = settingsData;
  if (data) {
    renderModelCatalogSettingsOverlay(host, data);
    return;
  }
  const isZh = getCurrentLanguage() === 'zh';
  host.innerHTML = '<div class="feature-detail-overlay"><div class="feature-detail-window ph-settings-window">'
    + '<div class="feature-detail-head"><div><div class="feature-detail-title">' + (isZh ? '模型设置' : 'Model settings') + '</div><div class="feature-detail-subtitle">' + (isZh ? '管理模型连接与模型' : 'Manage model connections and models') + '</div></div><button class="feature-detail-close" type="button" data-action="modelSettings.close">×</button></div>'
    + '<div class="ph-settings-empty">' + (isZh ? '正在加载…' : 'Loading…') + '</div>'
    + '</div></div>';
}

const OPENAI_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const ANTHROPIC_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

function renderThinkingEffortSelect(preset, isZh) {
  const current = preset.thinkingEffort || '';
  return '<select class="settings-input" data-claw-select id="settings-preset-thinking-effort" '
    + 'data-provider="' + (preset.provider || 'anthropic') + '" '
    + 'data-current="' + current + '">'
    + '</select>';
}

const onThinkingToggleChange = function() {
  let cb = document.getElementById('settings-preset-thinking-enabled');
  let config = document.getElementById('settings-thinking-config');
  if (!cb || !config) return;
  config.style.display = cb.checked ? '' : 'none';
  let errEl = document.getElementById('settings-thinking-budget-error');
  if (errEl) errEl.style.display = 'none';
};

const onThinkingBudgetInput = function() {
  let input = document.getElementById('settings-preset-thinking-budget');
  let errEl = document.getElementById('settings-thinking-budget-error');
  if (!input || !errEl) return;
  let isZh = getCurrentLanguage() === 'zh';
  let raw = input.value.trim();
  if (raw !== '') {
    let val = parseInt(raw, 10);
    if (isNaN(val) || val < 512) {
      errEl.textContent = isZh ? '思考预算至少为 512 tokens' : 'Thinking budget must be at least 512 tokens';
      errEl.style.display = '';
      input.classList.add('invalid');
    } else {
      errEl.style.display = 'none';
      input.classList.remove('invalid');
    }
  } else {
    errEl.style.display = 'none';
    input.classList.remove('invalid');
  }
};

const populateThinkingEffortOptions = function() {
  const select = document.getElementById('settings-preset-thinking-effort');
  if (!select) return;
  const provider = select.dataset.provider || 'anthropic';
  const selectedValue = select.dataset.current || select.value || '';
  const isZh = getCurrentLanguage() === 'zh';
  const efforts = provider === 'openai' ? OPENAI_EFFORTS : ANTHROPIC_EFFORTS;
  let html = '<option value="" ' + (selectedValue === '' ? 'selected' : '') + '>'
    + (isZh ? '默认（厂商决定）' : 'Default (vendor decides)') + '</option>';
  for (const effort of efforts) {
    html += '<option value="' + effort + '" ' + (selectedValue === effort ? 'selected' : '') + '>' + effort + '</option>';
  }
  select.innerHTML = html;
  select.dataset.current = '';
};

// oauth-flow 的协议切换路径在程序化改动协议下拉后调用（无 input 事件可依赖）
function onProviderChangeUpdateThinking() {
  const select = document.getElementById('settings-preset-thinking-effort');
  if (!select) return;
  const providerEl = document.getElementById('settings-preset-provider');
  const raw = providerEl?.value || 'anthropic';
  select.dataset.provider = raw.startsWith('openai') ? 'openai' : 'anthropic';
  const selectedValue = select.value || '';
  select.dataset.current = selectedValue;
  populateThinkingEffortOptions();
}

function syncBaseEndpointBadge() {
  const protocolSelect = document.getElementById('settings-preset-provider');
  const baseUrlInput = document.getElementById('settings-preset-baseurl');
  const modelInput = document.getElementById('settings-preset-model');
  const suffixBadge = document.querySelector('.base-url-combo .base-url-suffix');
  const combo = document.querySelector('.base-url-combo');
  if (!protocolSelect || !baseUrlInput || !suffixBadge || !combo) return;
  const isZh = getCurrentLanguage() === 'zh';
  const raw = baseUrlInput.value.trim();
  const normalized = normalizeModelBaseUrl(raw);
  const duplicate = !!raw && normalized !== raw.replace(/\/+$/, '');
  const suffix = getModelEndpointSuffix(protocolSelect.value, modelInput?.value || '', normalized);
  combo.classList.toggle('base-url-duplicate', duplicate);
  suffixBadge.classList.toggle('base-url-suffix-duplicate', duplicate);
  suffixBadge.title = duplicate
    ? (isZh ? '该路径由服务自动拼接，保存时会移除重复部分' : 'This path is appended automatically and duplicated input is removed when saved')
    : (isZh ? '服务自动追加' : 'Added automatically');
  suffixBadge.innerHTML = '<span class="base-url-plus">+</span>' + escapeHtml(suffix);
}
// 导出给 oauth-flow.js：其协议/服务/模型处理器会程序化改 Base URL 与 Model 字段，
// 不产生 input 事件，需要显式刷新后缀徽章。

const MODEL_ENDPOINT_SUFFIXES = ['/chat/completions', '/responses', '/messages'];

function stripModelEndpointSuffix(rawUrl) {
  const url = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!url) return '';
  const lower = url.toLowerCase();
  const suffix = MODEL_ENDPOINT_SUFFIXES.find(item => lower.endsWith(item));
  if (!suffix) return url;
  return url.slice(0, url.length - suffix.length).replace(/\/+$/, '');
}

function normalizeModelBaseUrl(rawUrl) {
  return stripModelEndpointSuffix(rawUrl);
}

const OPENCODE_ZEN_BASE_URL = 'https://opencode.ai/zen/v1';
const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1';

function getModelEndpointSuffix(protocolValue, modelId, baseUrl) {
  if (protocolValue === 'anthropic') {
    return /\/v\d+$/i.test(String(baseUrl || '').replace(/\/+$/, '')) ? '/messages' : '/v1/messages';
  }
  if (protocolValue === 'openai-responses' || protocolValue === 'openai-oauth') {
    return '/responses';
  }
  if (protocolValue === 'opencode') {
    const model = String(modelId || '').trim().toLowerCase();
    if (model.startsWith('claude-')) return '/v1/messages';
    if (model.startsWith('gpt-') || model.startsWith('grok-')) return '/responses';
    return '/chat/completions';
  }
  return '/chat/completions';
}

function renderBaseEndpointField(preset, protocolValue, baseUrl, isZh) {
  const raw = String(baseUrl || '').trim();
  const normalized = normalizeModelBaseUrl(raw);
  const duplicate = !!raw && normalized !== raw.replace(/\/+$/, '');
  const inputClass = 'settings-input base-url-input';
  const suffixClass = duplicate ? 'base-url-suffix base-url-suffix-duplicate' : 'base-url-suffix';
  const comboClass = duplicate ? 'base-url-combo base-url-duplicate' : 'base-url-combo';
  const suffixTitle = duplicate
    ? (isZh ? '该路径由服务自动拼接，保存时会移除重复部分' : 'This path is appended automatically and duplicated input is removed when saved')
    : (isZh ? '服务自动追加' : 'Added automatically');
  const suffix = getModelEndpointSuffix(protocolValue, preset.model || '', normalized);
  const inputValue = escapeHtml(raw);
  return [
    '<div class="settings-field">',
    '<label>Base URL</label>',
    '<div class="' + comboClass + '" role="group" aria-label="Base URL">',
    '<input class="' + inputClass + '" id="settings-preset-baseurl" type="text" value="' + inputValue + '" placeholder="' + escapeHtml(protocolValue === 'anthropic' ? 'https://open.bigmodel.cn/api/anthropic' : 'https://api.example.com/v1') + '"' + (protocolValue === 'opencode' ? ' readonly' : '') + '>',
    '<span class="' + suffixClass + '" title="' + escapeHtml(suffixTitle) + '"><span class="base-url-plus">+</span>' + escapeHtml(suffix) + '</span>',
    '</div>',
    '</div>',
  ].join('');
}

function validateProviderOptionsDraft(raw, protocolValue, apiSurfaceValue = 'chat') {
  let value;
  try {
    value = raw.trim() ? JSON.parse(raw) : {};
  } catch {
    return { valid: false, error: getCurrentLanguage() === 'zh' ? '额外请求体参数必须是有效 JSON。' : 'Additional request body parameters must be valid JSON.' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { valid: false, error: getCurrentLanguage() === 'zh' ? '额外请求体参数必须是 JSON 对象。' : 'Additional request body parameters must be a JSON object.' };
  }
  if (Object.keys(value).length && !['anthropic', 'openai', 'openai-responses', 'openai-oauth', 'opencode'].includes(protocolValue)) {
    return { valid: false, error: getCurrentLanguage() === 'zh' ? '当前协议不支持额外请求体参数。' : 'Additional parameters are not supported for this protocol.' };
  }
  const dangerous = new Set(['__proto__', 'prototype', 'constructor']);
  const isResponses = protocolValue === 'openai-responses' || protocolValue === 'openai-oauth'
    || protocolValue === 'openai' && apiSurfaceValue === 'responses';
  const reserved = protocolValue === 'anthropic'
    ? ['model', 'messages', 'tools', 'stream', 'max_tokens', 'system', 'thinking']
    : isResponses
      ? ['model', 'input', 'tools', 'tool_choice', 'stream', 'instructions', 'store', 'previous_response_id', 'max_output_tokens', 'reasoning', 'parallel_tool_calls']
      : ['model', 'messages', 'tools', 'tool_choice', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens', 'reasoning_effort', 'parallel_tool_calls'];
  const inspect = (node, depth = 0, visited = new Set()) => {
    if (!node || typeof node !== 'object') return null;
    if (depth >= 32) return getCurrentLanguage() === 'zh' ? '参数嵌套过深。' : 'Parameter nesting is too deep.';
    if (visited.has(node)) return null;
    visited.add(node);
    for (const key of Object.getOwnPropertyNames(node)) {
      const child = node[key];
      if (dangerous.has(key)) return getCurrentLanguage() === 'zh' ? '参数中包含不安全的键：' + key : 'Unsafe parameter key: ' + key;
      const nested = inspect(child, depth + 1, visited);
      if (nested) return nested;
    }
    return null;
  };
  const unsafe = inspect(value);
  if (unsafe) return { valid: false, error: unsafe };
  const conflict = Object.keys(value).find((key) => reserved.includes(key));
  if (conflict) {
    return { valid: false, error: getCurrentLanguage() === 'zh'
      ? '字段“' + conflict + '”由运行时管理，不能放入额外请求体参数。'
      : 'The runtime manages “' + conflict + '”; it cannot be overridden here.' };
  }
  return { valid: true, value };
}

function renderSettingsEditForm(editIdx, presets, isZh) {
  const preset = presets[editIdx] || {};
  let openCodeTier = preset.providerName === 'OpenCode Go' || preset.baseUrl === OPENCODE_GO_BASE_URL ? 'go' : 'zen';
  const isCodex = isCodexPreset(preset);
  const modelCatalog = isCodex
    ? (modelCatalogs?.codex?.models || []).find((model) => model.id === preset.model)
    : null;
  const availableServiceTiers = isCodex ? getCodexServiceTiers(preset, modelCatalog) : [];
  const selectedServiceTier = isCodex ? selectedCodexTier(preset) : '';
  const unsupportedServiceTier = selectedServiceTier && !availableServiceTiers.some((tier) => tier.id === selectedServiceTier);
  let isOpenCodePreset = preset.providerName === 'OpenCode Zen' || preset.providerName === 'OpenCode Go'
    || preset.baseUrl === OPENCODE_ZEN_BASE_URL || preset.baseUrl === OPENCODE_GO_BASE_URL;
  let dropdownVal = preset.authType === 'oauth-codex' ? 'openai-oauth'
    : (isOpenCodePreset ? 'opencode'
    : (preset.provider === 'openai' && (preset.apiSurface || 'chat') === 'responses' ? 'openai-responses'
    : (preset.provider || 'anthropic')));
  let isOAuthMode = dropdownVal === 'openai-oauth';
  let isOpenCodeMode = dropdownVal === 'opencode';
  const providerOptions = preset.providerOptions && typeof preset.providerOptions === 'object' && !Array.isArray(preset.providerOptions)
    ? { ...preset.providerOptions }
    : {};
  if (isCodex) delete providerOptions.service_tier;
  const resolvedBaseUrl = preset.baseUrl || (isOAuthMode ? 'https://chatgpt.com/backend-api/codex' : (isOpenCodeMode ? (openCodeTier === 'go' ? OPENCODE_GO_BASE_URL : OPENCODE_ZEN_BASE_URL) : ''));
  // 目录来源（Codex / OpenCode）预设：连接身份只读展示，不提供 API 类型切换
  const isRemote = preset.catalogProvider === REMOTE_TAB;
  const isCatalogPreset = isRemote || preset.catalogProvider === 'codex' || preset.catalogProvider === 'opencode' || isOAuthMode || isOpenCodePreset;
  const connectionHtml = isCatalogPreset ? [
    '<div class="settings-field">',
    '<label>' + (isZh ? '名称' : 'Name') + '</label>',
    '<input class="settings-input" id="settings-preset-name" type="text" value="' + escapeHtml(preset.name || '') + '" placeholder="' + (isZh ? '例如：智谱 GLM-5' : 'e.g. ZhiPu GLM-5') + '">',
    '</div>',
    '<div class="settings-row">',
    '<div class="settings-field">',
    '<label>' + (isZh ? '来源' : 'Source') + '</label>',
    '<div class="settings-static-value">' + escapeHtml(isRemote ? '远程Claw · ' + remoteFormat(preset) : preset.catalogProvider === 'codex' || preset.authType === 'oauth-codex' ? 'Codex · OpenAI OAuth' : 'OpenCode · ' + (openCodeTier === 'go' ? 'Go' : 'Zen')) + '</div>',
    '</div>',
    '<div class="settings-field">',
    '<label>Model</label>',
    '<div class="settings-static-value">' + escapeHtml(isRemote && /^claw-[a-f0-9]{64}$/.test(preset.model || '') ? '—' : (preset.model || '—')) + '</div>',
    '</div>',
    ...(isCodex ? [
      '<div class="settings-field settings-service-tier-field">',
      '<label for="settings-preset-service-tier">' + (isZh ? '倍率模式' : 'Speed mode') + '</label>',
      '<select class="settings-input" data-claw-select id="settings-preset-service-tier">',
      '<option value=""' + (!selectedServiceTier ? ' selected' : '') + '>' + (isZh ? '标准' : 'Standard') + '</option>',
      availableServiceTiers.map((tier) => '<option value="' + escapeHtml(tier.id) + '"' + (selectedServiceTier === tier.id ? ' selected' : '') + '>'
        + escapeHtml(tier.id === 'priority' ? 'Fast' : tier.name || tier.id) + '</option>').join(''),
      ...(unsupportedServiceTier ? ['<option value="' + escapeHtml(selectedServiceTier) + '" selected>'
        + escapeHtml(selectedServiceTier) + (isZh ? '（目录未提供，请选择支持的档位）' : ' (not in catalog; choose a supported tier)') + '</option>'] : []),
      '</select>',
      !availableServiceTiers.length ? '<div class="settings-static-value">' + escapeHtml(modelCatalogs?.codex?.error || (isZh
        ? '尚无可用的加速档位信息。请在 Codex 页面刷新模型目录后重试。'
        : 'No speed tiers available. Refresh the Codex model catalog and try again.')) + '</div>' : '',
      unsupportedServiceTier ? '<div class="settings-service-tier-warning" role="alert">'
        + (isZh ? '这个模型不支持当前模式，请重新选择。' : 'This tier is not listed for the loaded model. Choose a listed tier or Standard.')
        + '</div>' : '',
      '</div>',
    ] : []),
    '</div>',
  ].join('') : [
    '<div class="settings-field">',
    '<label>' + (isZh ? '名称' : 'Name') + '</label>',
    '<input class="settings-input" id="settings-preset-name" type="text" value="' + escapeHtml(preset.name || '') + '" placeholder="' + (isZh ? '例如：智谱 GLM-5' : 'e.g. ZhiPu GLM-5') + '">',
    '</div>',
    '<div class="settings-row">',
    '<div class="settings-field">',
    '<label>' + (isZh ? '接口协议' : 'Protocol') + '</label>',
    // 自定义模型仅提供 OpenAI / Anthropic 两族协议；OpenCode 与 OpenAI OAuth
    // 各有专门配置页，不在此提供（目录类预设编辑走静态"来源"分支）
    '<select class="settings-input" data-claw-select id="settings-preset-provider" data-action="modelSettings.onProtocolChange">',
    '<option value="anthropic"' + (dropdownVal === 'anthropic' ? ' selected' : '') + '>Anthropic</option>',
    '<option value="openai"' + (dropdownVal === 'openai' ? ' selected' : '') + '>OpenAI Chat</option>',
    '<option value="openai-responses"' + (dropdownVal === 'openai-responses' ? ' selected' : '') + '>OpenAI Responses</option>',
    '</select>',
    '</div>',
    '<div class="settings-field">',
    '<label>Model</label>',
    '<input class="settings-input" id="settings-preset-model" type="text" value="' + escapeHtml(preset.model || '') + '" placeholder="glm-5-turbo">',
    '</div>',
    '</div>',
    renderBaseEndpointField(preset, dropdownVal, resolvedBaseUrl, isZh),
    /* API Key section (hidden in OAuth mode) */
    '<div id="api-key-section"' + (isOAuthMode ? ' style="display:none;"' : '') + '>',
    '<div class="settings-field">',
    '<label>API Key</label>',
    '<div style="position:relative;display:flex;align-items:stretch;">',
    '<input class="settings-input" id="settings-preset-apikey" type="password" value="' + escapeHtml(preset.apiKey || '') + '" placeholder="sk-..." style="padding-right:40px;">',
    '<button type="button" class="settings-key-toggle" data-action="modelSettings.toggleApiKeyVisibility" title="' + (isZh ? '显示/隐藏' : 'Show/Hide') + '">',
    '<svg id="apikey-eye-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">',
    '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>',
    '<circle cx="12" cy="12" r="3"></circle>',
    '</svg>',
    '<svg id="apikey-eye-off-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="display:none;">',
    '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>',
    '<line x1="1" y1="1" x2="23" y2="23"></line>',
    '</svg>',
    '</button>',
    '</div>',
    '</div>',
    '</div>',
    /* OAuth section (hidden in API Key mode) */
    '<div id="oauth-section"' + (isOAuthMode ? '' : ' style="display:none;"') + '>',
    '<div class="settings-field">',
    '<label>Client ID</label>',
    '<input class="settings-input" id="settings-preset-clientid" type="text" value="' + escapeHtml(preset.clientId || 'app_EMoamEEZ73f0CkXaXp7hrann') + '" placeholder="app_EMoamEEZ73f0CkXaXp7hrann">',
    '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">' + (isZh ? 'OpenAI 应用注册的 client_id' : 'OpenAI application client_id') + '</div>',
    '</div>',
    '<div class="settings-field" id="oauth-login-area">',
    renderOAuthLoginArea(preset, isZh),
    '</div>',
    '</div>',
    /* OpenCode section (visible only in OpenCode mode) */
    '<div id="opencode-section"' + (isOpenCodeMode ? '' : ' style="display:none;"') + '>',
    '<div class="settings-field">',
    '<label>' + (isZh ? 'OpenCode 服务' : 'OpenCode service') + '</label>',
    '<select class="settings-input" data-claw-select id="settings-preset-opencode-tier" data-action="modelSettings.onOpenCodeTierChange">',
    '<option value="zen"' + (openCodeTier === 'zen' ? ' selected' : '') + '>Zen</option>',
    '<option value="go"' + (openCodeTier === 'go' ? ' selected' : '') + '>Go</option>',
    '</select>',
    '</div>',
    '<div class="settings-field">',
    '<label>' + (isZh ? 'OpenCode 模型' : 'OpenCode model') + '</label>',
    '<div style="display:flex;gap:6px;align-items:flex-start;">',
    '<select class="settings-input" data-claw-select id="settings-preset-opencode-model" style="flex:1;min-width:0;" data-action="modelSettings.onOpenCodeModelSelect">',
    '<option value="">' + (isZh ? '— 点击加载模型列表 —' : '— Click Load Models —') + '</option>',
    (preset.model ? '<option value="' + escapeHtml(preset.model) + '" selected>' + escapeHtml(preset.model) + '</option>' : ''),
    '</select>',
    '<button class="settings-btn settings-btn-secondary" type="button" style="flex-shrink:0;" data-action="modelSettings.fetchOpenCodeModels">' + (isZh ? '加载' : 'Load') + '</button>',
    '</div>',
    '<div style="font-size:11px;color:var(--text-secondary);margin-top:4px;">' + (isZh
      ? '在 OpenCode Console 创建 API Key；Go 订阅及其额度由 OpenCode 官方管理。'
      : 'Create an API key in the OpenCode Console. OpenCode manages Go subscriptions and limits.') + '</div>',
    '</div>',
    '</div>',
  ].join('');

  return [
    '<div class="settings-section">',

    connectionHtml,

    // ── 模型能力 ──
    '<div class="settings-divider"></div>',
    '<div class="settings-subsection-label">' + (isZh ? '模型能力' : 'Capabilities') + '</div>',
    '<div class="settings-row">',
    '<div class="settings-field">',
    '<div class="settings-checkbox">',
    '<input type="checkbox" id="settings-preset-thinking-enabled" ' + (preset.thinkingEffort && preset.thinkingEffort !== 'none' && preset.thinkingEffort !== '' ? 'checked' : '') + ' data-action="modelSettings.onThinkingToggleChange">',
    '<label for="settings-preset-thinking-enabled">' + (isZh ? '启用思考' : 'Enable Thinking') + '</label>',
    '</div>',
    '</div>',
    '<div class="settings-field">',
    '<div class="settings-checkbox">',
    '<input type="checkbox" id="settings-preset-vision" ' + (preset.vision ? 'checked' : '') + '>',
    '<label for="settings-preset-vision">' + (isZh ? '启用视觉输入' : 'Enable Vision Input') + '</label>',
    '</div>',
    '</div>',
    ...(isRemote ? [
      '<div class="settings-field">',
      '<div class="settings-checkbox">',
      '<input type="checkbox" id="settings-preset-remote-media" ' + (preset.remoteMedia === true ? 'checked' : '') + '>',
      '<label for="settings-preset-remote-media">' + (isZh ? '启用图片托管' : 'Enable image hosting') + '</label>',
      '</div>',
      '<div style="font-size:11px;color:var(--text-secondary);margin-top:2px;">' + (isZh
        ? '图片经共享端中转，图片较多的对话也能稳定发送；需共享端已开启图片托管'
        : 'Routes images through the shared Claw so conversations with many images keep working; requires image hosting on that Claw') + '</div>',
      '</div>',
    ] : []),
    '</div>',
    '<div id="settings-thinking-config"' + (preset.thinkingEffort && preset.thinkingEffort !== 'none' && preset.thinkingEffort !== '' ? '' : ' style="display:none;"') + ' class="settings-sub-config">',
    '<div class="settings-row">',
    '<div class="settings-field">',
    '<label>' + (isZh ? '思考强度' : 'Thinking Effort') + '</label>',
    renderThinkingEffortSelect(preset, isZh),
    '</div>',
    '<div class="settings-field">',
    '<label>' + (isZh ? '思考预算 (tokens)' : 'Thinking Budget (tokens)') + '</label>',
    '<input class="settings-input" id="settings-preset-thinking-budget" type="number" min="512" value="' + (preset.thinkingBudgetTokens || '') + '" placeholder="' + (isZh ? '留空自动分配' : 'Leave empty for auto') + '" data-action="modelSettings.onThinkingBudgetInput">',
    '<div id="settings-thinking-budget-error" style="font-size:11px;color:#e57373;margin-top:2px;display:none;"></div>',
    '</div>',
    '</div>',
    '</div>',

    // ── 生成参数 ──
    '<div class="settings-divider"></div>',
    '<div class="settings-subsection-label">' + (isZh ? '生成参数' : 'Generation') + '</div>',
    '<div class="settings-row">',
    '<div class="settings-field">',
    '<label>' + (isZh ? '上下文长度' : 'Context Length') + '</label>',
    '<input class="settings-input" id="settings-preset-context-length" type="number" value="' + (preset.contextLength ?? '') + '" placeholder="' + DEFAULT_CONTEXT_LENGTH + '">',
    '</div>',
    '<div class="settings-field">',
    '<label>' + (isZh ? '压缩阈值' : 'Compress Threshold') + '</label>',
    '<input class="settings-input" id="settings-preset-compress-ratio" type="number" min="1" max="100" value="' + (preset.compressRatio ?? DEFAULT_COMPRESS_RATIO) + '" placeholder="' + DEFAULT_COMPRESS_RATIO + '">',
    '</div>',
    '</div>',
    '<div class="settings-row">',
    '<div class="settings-field">',
    '<label>Max Output Tokens</label>',
    '<input class="settings-input" id="settings-preset-max-tokens" type="number" value="' + (preset.maxTokens ?? '') + '" placeholder="' + (isZh ? '留空自动计算' : 'Leave empty for auto') + '">',
    '</div>',
    '<div class="settings-field">',
    '<label>Temperature</label>',
    '<input class="settings-input" id="settings-preset-temperature" type="number" step="0.1" min="0" max="2" value="' + (preset.temperature ?? '') + '" placeholder="' + (isZh ? '留空使用默认值' : 'Leave empty for default') + '">',
    '</div>',
    '</div>',

    // ── 高级 ──
    '<div class="settings-divider"></div>',
    '<div class="settings-subsection-label">' + (isZh ? '高级' : 'Advanced') + '</div>',
    '<div class="settings-field">',
    '<label for="settings-preset-provider-options">' + (isZh ? '额外请求体参数 (JSON 对象)' : 'Additional request body parameters (JSON object)') + '</label>',
    '<textarea class="settings-input settings-provider-options" id="settings-preset-provider-options" rows="6" spellcheck="false">' + escapeHtml(JSON.stringify(providerOptions, null, 2)) + '</textarea>',

    '<div id="settings-provider-options-error" class="settings-field-warning" role="alert" style="display:none"></div>',
    '</div>',
     /* Custom Headers Section */
    '<div class="settings-field">',
    '<label>' + (isZh ? '自定义请求头' : 'Custom Headers') + '</label>',
    '<div id="settings-headers-container">',
    (Array.isArray(preset.customHeaders) ? preset.customHeaders : []).map(function(h, i) {
      return createSettingsHeaderRowHTML(i, h.key || '', h.value || '', h.valueMode || 'static', isZh);
    }).join(''),
    '</div>',
    '<button class="settings-btn settings-btn-secondary" type="button" style="align-self:flex-start;margin-top:4px;" data-action="modelSettings.addHeaderRow">+ ' + (isZh ? '添加 Header' : 'Add Header') + '</button>',
    '<div style="font-size:11px;color:var(--text-secondary);margin-top:4px;">' + (isZh ?
      'UUID v4 / 随机数模式会在每次 API 请求时自动生成新值' :
      'UUID v4 / random mode generates a new value on each API request') + '</div>',
    '</div>',
    '</div>',
  ].join('');
}

function createSettingsHeaderRowHTML(idx, key, value, mode, isZh) {
  let isDynamic = mode === 'uuid' || mode === 'random';
  let modeOptions = [
    '<option value="static"' + (mode === 'static' ? ' selected' : '') + '>' + (isZh ? '固定值' : 'Static') + '</option>',
    '<option value="uuid"' + (mode === 'uuid' ? ' selected' : '') + '>UUID v4</option>',
    '<option value="random"' + (mode === 'random' ? ' selected' : '') + '>' + (isZh ? '随机数' : 'Random') + '</option>',
  ].join('');
  return [
    '<div data-header-row style="display:flex;gap:6px;align-items:center;margin-bottom:6px;">',
    '<input class="settings-input" data-header-key type="text" value="' + escapeHtml(key) + '" placeholder="' + (isZh ? 'Header 名' : 'Header name') + '" style="flex:1;min-width:0;">',
    '<select class="settings-input" data-claw-select data-claw-compact="true" data-header-mode style="width:90px;flex-shrink:0;" data-action="modelSettings.onHeaderModeChange">' + modeOptions + '</select>',
    '<input class="settings-input" data-header-value type="text" value="' + escapeHtml(value) + '" placeholder="' + (isDynamic ? '(auto)' : (isZh ? 'Header 值' : 'Header value')) + '" style="flex:1;min-width:0;' + (isDynamic ? 'opacity:0.4;' : '') + '"' + (isDynamic ? ' disabled' : '') + '>',
    '<button type="button" data-action="modelSettings.removeHeaderRow" style="background:none;border:none;cursor:pointer;padding:6px;color:var(--text-secondary);flex-shrink:0;" title="' + (isZh ? '删除' : 'Delete') + '">',
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>',
    '</button>',
    '</div>',
  ].join('');
}

const addSettingsHeaderRow = function() {
  let container = document.getElementById('settings-headers-container');
  if (!container) return;
  let isZh = getCurrentLanguage() === 'zh';
  container.insertAdjacentHTML('beforeend', createSettingsHeaderRowHTML(container.children.length, '', '', 'static', isZh));
  // Enhance newly added select
  enhanceAll(container);
};

const onSettingsHeaderModeChange = function(select) {
  let row = select.closest('[data-header-row]');
  let valueInput = row ? row.querySelector('[data-header-value]') : null;
  if (!valueInput) return;
  let isDynamic = select.value === 'uuid' || select.value === 'random';
  let isZh = getCurrentLanguage() === 'zh';
  valueInput.disabled = isDynamic;
  valueInput.placeholder = isDynamic ? '(auto)' : (isZh ? 'Header 值' : 'Header value');
  valueInput.style.opacity = isDynamic ? '0.4' : '';
};

/**
 * 新建模型预设的通用生成参数默认值：自定义模型与 OpenCode 目录模型共用这一份。
 * 思考/视觉默认开启，预算与上下文给常用经验值，保存后用户可在编辑表单里改。
 * Codex 目录模型不使用本函数——它的取值来自上游 /models 回报的真实能力。
 */
function newPresetGenerationDefaults() {
  return {
    thinkingEffort: 'medium',
    thinkingBudgetTokens: 32000,
    maxTokens: 96000,
    temperature: null,
    vision: true,
    contextLength: 1000000,
    compressRatio: DEFAULT_COMPRESS_RATIO,
    customHeaders: [],
  };
}

function addSettingsPreset() {
  const presets = settingsData?.presets || [];
  presets.push({
    _isNew: true,
    name: '',
    provider: 'anthropic',
    apiSurface: 'chat',
    authType: '',
    clientId: '',
    model: '',
    baseUrl: '',
    apiKey: '',
    ...newPresetGenerationDefaults(),
    starred: false,
  });
  settingsData = settingsData || {};
  settingsData.presets = presets;
  settingsEditing = presets.length - 1;
  renderSettingsOverlay();
}

async function editSettingsPreset(idx) {
  const preset = settingsData?.presets?.[idx];
  // Load capabilities before opening the form: an async catalog refresh must not erase edits.
  if (isCodexPreset(preset) && !modelCatalogs?.codex?.loaded) {
    await refreshModelCatalog('codex');
    if (settingsData?.presets?.[idx] !== preset) return;
  }
  settingsEditing = idx;
  renderSettingsOverlay();
}

function cancelSettingsEdit() {
  stopOAuthPolling();
  const presets = settingsData?.presets || [];
  const editing = settingsEditing;
  if (editing !== null && presets[editing]?._isNew) {
    presets.splice(editing, 1);
  }
  settingsEditing = null;
  renderSettingsOverlay();
}

async function deleteSettingsPreset(idx) {
  const presets = settingsData?.presets || [];
  presets.splice(idx, 1);
  settingsData.presets = presets;
  settingsEditing = null;
  await saveSettingsConfig();
}

async function toggleSettingsPresetStar(idx) {
  const presets = settingsData?.presets || [];
  const preset = presets[idx];
  if (!preset) return;
  preset.starred = preset.starred !== true;
  settingsData.presets = presets;
  await saveSettingsConfig();
}

function toggleApiKeyVisibility() {
  const input = document.getElementById('settings-preset-apikey');
  const eyeIcon = document.getElementById('apikey-eye-icon');
  const eyeOffIcon = document.getElementById('apikey-eye-off-icon');

  if (!input) return;

  if (input.type === 'password') {
    input.type = 'text';
    if (eyeIcon) eyeIcon.style.display = 'none';
    if (eyeOffIcon) eyeOffIcon.style.display = 'block';
  } else {
    input.type = 'password';
    if (eyeIcon) eyeIcon.style.display = 'block';
    if (eyeOffIcon) eyeOffIcon.style.display = 'none';
  }
}

async function saveSettingsPreset(idx, opts) {
  const keepEditing = opts?.keepEditing === true;
  stopOAuthPolling();
  const presets = settingsData?.presets || [];
  const el = (id) => document.getElementById(id);
  const isZh = getCurrentLanguage() === 'zh';

  // ── Thinking config ──
  const thinkingEnabled = el('settings-preset-thinking-enabled')?.checked === true;
  let thinkingEffort = null;
  let thinkingBudgetTokens = 0;
  if (thinkingEnabled) {
    thinkingEffort = el('settings-preset-thinking-effort')?.value || null;
    if (!thinkingEffort || thinkingEffort === 'none') {
      thinkingEffort = el('settings-preset-thinking-effort')?.querySelectorAll('option[value]:not([value=""]):not([value="none"])')?.[0]?.value || null;
    }
    const budgetRaw = el('settings-preset-thinking-budget')?.value?.trim();
    if (budgetRaw !== '') {
      const budgetVal = parseInt(budgetRaw, 10);
      if (isNaN(budgetVal) || budgetVal < 512) {
        let errEl = document.getElementById('settings-thinking-budget-error');
        let budgetInput = document.getElementById('settings-preset-thinking-budget');
        if (errEl) {
          errEl.textContent = isZh ? '思考预算至少为 512 tokens' : 'Thinking budget must be at least 512 tokens';
          errEl.style.display = '';
        }
        if (budgetInput) budgetInput.classList.add('invalid');
        return '';
      }
      thinkingBudgetTokens = budgetVal;
    } else {
      thinkingBudgetTokens = null;
    }
  }

  const maxTokensRaw = el('settings-preset-max-tokens')?.value?.trim();
  const tempRaw = el('settings-preset-temperature')?.value?.trim();
  const contextLengthRaw = el('settings-preset-context-length')?.value?.trim();
  const compressRatioRaw = el('settings-preset-compress-ratio')?.value?.trim();
  // 收集自定义请求头
  const customHeaders = [];
  const headerContainer = document.getElementById('settings-headers-container');
  if (headerContainer) {
    headerContainer.querySelectorAll('[data-header-row]').forEach(function(row) {
      const key = row.querySelector('[data-header-key]')?.value?.trim();
      const value = row.querySelector('[data-header-value]')?.value?.trim();
      const mode = row.querySelector('[data-header-mode]')?.value || 'static';
      if (key) customHeaders.push({ key, value: value || '', valueMode: mode });
    });
  }
  const existing = presets[idx] || {};
  const isCatalogPreset = existing.catalogProvider === REMOTE_TAB || existing.catalogProvider === 'codex' || existing.catalogProvider === 'opencode'
    || existing.authType === 'oauth-codex' || existing.providerName === 'OpenCode Zen' || existing.providerName === 'OpenCode Go';
  const rawProviderOptions = el('settings-preset-provider-options')?.value;
  const protocolForOptions = isCatalogPreset
    ? (existing.authType === 'oauth-codex' ? 'openai-oauth' : existing.provider || 'anthropic')
    : (el('settings-preset-provider')?.value || existing.provider || 'anthropic');
  const apiSurfaceForOptions = existing.catalogProvider === 'codex' || protocolForOptions === 'openai-oauth'
    ? 'responses'
    : existing.apiSurface || (el('settings-preset-provider')?.value === 'openai-responses' ? 'responses' : 'chat');
  const optionsValidation = validateProviderOptionsDraft(rawProviderOptions === undefined ? JSON.stringify(existing.providerOptions || {}) : rawProviderOptions, protocolForOptions, apiSurfaceForOptions);
  const optionsError = document.getElementById('settings-provider-options-error');
  if (!optionsValidation.valid) {
    if (optionsError) {
      optionsError.textContent = optionsValidation.error;
      optionsError.style.display = '';
    }
    el('settings-preset-provider-options')?.classList.add('invalid');
    return;
  }
  if (optionsError) optionsError.style.display = 'none';
  el('settings-preset-provider-options')?.classList.remove('invalid');
  const providerOptions = { ...optionsValidation.value };
  const modelCatalog = (modelCatalogs?.codex?.models || []).find((model) => model.id === existing.model);
  if (isCodexPreset(existing)) {
     const newTier = el('settings-preset-service-tier')?.value ?? selectedCodexTier(existing);
     const availableServiceTiers = getCodexServiceTiers(existing, modelCatalog);
     if (newTier && !availableServiceTiers.some((tier) => tier.id === newTier)) {
       if (optionsError) {
         optionsError.textContent = isZh ? '这个模型不支持当前模式，请重新选择。' : 'The selected model does not support this service tier. Choose a listed tier or Standard.';
         optionsError.style.display = '';
       }
       return;
     }
     if (rawProviderOptions !== undefined && Object.hasOwn(providerOptions, 'service_tier')) {
       if (optionsError) {
         optionsError.textContent = isZh ? '请使用上方“倍率模式”选择标准或 Fast，并从高级参数中移除 service_tier。' : 'Use Speed mode above and remove service_tier from advanced parameters.';
         optionsError.style.display = '';
       }
       return;
     }
     if (newTier) providerOptions.service_tier = newTier;
     else delete providerOptions.service_tier;

  }
  const common = {
    name: (el('settings-preset-name')?.value || '').trim(),
    thinkingEffort: thinkingEffort,
    thinkingBudgetTokens: thinkingBudgetTokens,
    maxTokens: maxTokensRaw !== '' ? (Number.isFinite(parseInt(maxTokensRaw, 10)) ? parseInt(maxTokensRaw, 10) : null) : null,
    temperature: tempRaw !== '' ? (Number.isFinite(parseFloat(tempRaw)) ? parseFloat(tempRaw) : null) : null,
    vision: el('settings-preset-vision')?.checked === true,
    starred: existing.starred === true,
    contextLength: contextLengthRaw !== '' ? parseInt(contextLengthRaw, 10) || null : null,
    compressRatio: compressRatioRaw !== '' ? Math.max(1, Math.min(100, parseInt(compressRatioRaw, 10) || DEFAULT_COMPRESS_RATIO)) : DEFAULT_COMPRESS_RATIO,
    countTokenPath: existing.countTokenPath ?? null,
    customHeaders,
  };
  let preset;
  if (isCatalogPreset) {
    // 目录来源预设：连接身份（协议 / 模型 / 端点 / 凭证）不可编辑，原样保留
    preset = {
      ...common,
      providerName: existing.providerName || '',
      provider: existing.provider || 'anthropic',
      apiSurface: existing.apiSurface || 'chat',
      authType: existing.authType || '',
      clientId: existing.clientId || '',
      model: existing.model || '',
      baseUrl: existing.baseUrl || '',
      apiKey: existing.apiKey || '',
      catalogProvider: existing.catalogProvider || '',
      ...(existing.catalogProvider === REMOTE_TAB ? { remoteOrigin: existing.remoteOrigin, remoteModelId: existing.remoteModelId, responsesProfile: existing.responsesProfile,
        remoteMedia: el('settings-preset-remote-media')?.checked === true } : {}),
      providerOptions,
      ...(isCodexPreset(existing) ? {
        serviceTiers: modelCatalog?.serviceTiers || existing.serviceTiers || [],
        additionalSpeedTiers: modelCatalog?.additionalSpeedTiers || existing.additionalSpeedTiers || [],
      } : {}),
    };
  } else {
    const protocolRaw = (el('settings-preset-provider')?.value || 'anthropic').trim();
    const isOAuth = protocolRaw === 'openai-oauth';
    const isOpenCode = protocolRaw === 'opencode';
    const clientIdRaw = el('settings-preset-clientid')?.value?.trim() || '';
    const openCodeTier = el('settings-preset-opencode-tier')?.value === 'go' ? 'go' : 'zen';
    // In OpenCode mode, the model may come from its catalogue or the text input.
    const openCodeModelVal = (el('settings-preset-opencode-model')?.value || '').trim();
    const textModelVal = (el('settings-preset-model')?.value || '').trim();
    const modelVal = isOpenCode ? (openCodeModelVal || textModelVal) : textModelVal;
    const openCodeResolved = isOpenCode ? resolveOpenCodeProtocolClient(modelVal) : null;
    preset = {
      ...common,
      providerName: isOpenCode ? (openCodeTier === 'go' ? 'OpenCode Go' : 'OpenCode Zen') : (existing.providerName || ''),
      provider: isOAuth ? 'openai' : (isOpenCode ? openCodeResolved.protocol : protocolRaw.replace(/^openai-(responses|zen)$/, 'openai')),
      apiSurface: isOAuth ? 'responses' : (isOpenCode ? openCodeResolved.apiSurface : (protocolRaw === 'openai-responses' ? 'responses' : 'chat')),
      authType: isOAuth ? 'oauth-codex' : '',
      clientId: isOAuth ? clientIdRaw : '',
      model: modelVal,
      baseUrl: isOpenCode
        ? (openCodeTier === 'go' ? OPENCODE_GO_BASE_URL : OPENCODE_ZEN_BASE_URL)
        : normalizeModelBaseUrl(el('settings-preset-baseurl')?.value || ''),
      apiKey: isOAuth ? '' : (el('settings-preset-apikey')?.value || '').trim(),
      providerOptions,
    };
  }
  presets[idx] = preset;
  settingsData.presets = presets;
  if (!keepEditing) settingsEditing = null;
  // Check if no model is currently active — auto-select the first/newly saved preset
  let config = settingsData?.config || {};
  let dm = config.defaultModel || {};
  let hasActive = presets.some(function(p) {
    return modelConfigMatchesPreset(dm, p);
  });
  const saved = await saveSettingsConfig();
  if (!saved) return;
  if (!hasActive) {
    await applySettingsPreset(idx);
  }
  if (keepEditing) {
    // Server round-trip refreshed settingsData; surface the assigned provider name
    return settingsData?.presets?.[idx]?.providerName || '';
  }
}

async function applySettingsPreset(idx) {
  const presets = settingsData?.presets || [];
  const preset = presets[idx];
  if (!preset) return;
  const config = settingsData?.config || { defaultModel: {}, agent: {} };
  const defaultModel = {
    provider: preset.provider || 'anthropic',
    apiSurface: preset.apiSurface || 'chat',
    model: preset.model || '',
    presetName: preset.name || '',
    baseUrl: preset.baseUrl || '',
    apiKey: preset.apiKey || '',
     authType: preset.authType || '',
     ...(preset.catalogProvider === REMOTE_TAB ? { catalogProvider: REMOTE_TAB } : {}),
     providerOptions: { ...(preset.providerOptions || {}) },
  };
  if (preset.thinkingEffort) {
    defaultModel.thinkingEffort = preset.thinkingEffort;
  }
  if (preset.thinkingBudgetTokens != null) {
    defaultModel.thinkingBudgetTokens = preset.thinkingBudgetTokens;
  }
  if (preset.maxTokens != null) {
    defaultModel.maxTokens = preset.maxTokens;
  }
  defaultModel.vision = preset.vision === true;
  config.defaultModel = defaultModel;
  if (preset.temperature != null) {
    config.agent = config.agent || {};
    config.agent.temperature = preset.temperature;
  }
  try {
    const resp = await fetch('/protoclaw/model_config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config, presets }),
    });
    if (!resp.ok) {
      const errResult = await resp.json().catch(() => ({}));
      const msg = errResult.details?.length ? errResult.details.join('\n') : (errResult.error || '保存失败');
      alert(msg);
      return;
    }
    const result = await resp.json();
    settingsData.config = result.config;
    settingsData.presets = result.presets;
    setClawModelPresets(Array.isArray(result?.presets) ? result.presets : []);
    renderSettingsOverlay();
    // Refresh session data to reflect updated model config
    // 桥接期：getCurrentAgentRecord / getLogicalAgentId 定义于 app-main / app-core（编排域收敛时改 import）
    let _agent = typeof window.getCurrentAgentRecord === 'function' ? window.getCurrentAgentRecord() : null;
    const logicalAgentId = typeof getLogicalAgentId === 'function' ? getLogicalAgentId(_agent) : _agent?.id;
    if (logicalAgentId) {
      try {
        // 元数据刷新不改变列表归属：按当前浏览目标取切片并合并，避免用
        // 目录切片整体覆盖项目列表（并把已加载的深层分页段一并保住）。
        const fresh = await phFetchSessionsWithOwnership(_agent || { id: logicalAgentId });
        if (fresh && fresh.unchanged !== true && _agent) {
          _agent.workspace_sessions = mergeWorkspaceSessionSnapshots(_agent.workspace_sessions || {}, fresh, logicalAgentId);
        }
      } catch {}
    }
    // 桥接期：updateChatContextBar 定义于 chat-context-bar（聊天栏域收敛时改 import）
    if (typeof window.updateChatContextBar === 'function') { window.updateChatContextBar(); }
  } catch (error) {
    console.error('Failed to save model config:', error);
  }
}

async function saveSettingsConfig() {
  const config = settingsData?.config || { defaultModel: {}, agent: {} };
  const presets = settingsData?.presets || [];
  try {
    const resp = await fetch('/protoclaw/model_config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config, presets }),
    });
    if (!resp.ok) {
      const errResult = await resp.json().catch(() => ({}));
      const msg = errResult.details?.length ? errResult.details.join('\n') : (errResult.error || '保存失败');
      alert(msg);
      return;
    }
    const result = await resp.json();
    settingsData.config = result.config;
    settingsData.presets = result.presets;
    setClawModelPresets(Array.isArray(result?.presets) ? result.presets : []);
    renderSettingsOverlay();
    // Refresh session data to reflect updated model config
    // 桥接期：getCurrentAgentRecord / getLogicalAgentId 定义于 app-main / app-core（编排域收敛时改 import）
    let _agent = typeof window.getCurrentAgentRecord === 'function' ? window.getCurrentAgentRecord() : null;
    const logicalAgentId = typeof getLogicalAgentId === 'function' ? getLogicalAgentId(_agent) : _agent?.id;
    if (logicalAgentId) {
      try {
        // 元数据刷新不改变列表归属：按当前浏览目标取切片并合并，避免用
        // 目录切片整体覆盖项目列表（并把已加载的深层分页段一并保住）。
        const fresh = await phFetchSessionsWithOwnership(_agent || { id: logicalAgentId });
        if (fresh && fresh.unchanged !== true && _agent) {
          _agent.workspace_sessions = mergeWorkspaceSessionSnapshots(_agent.workspace_sessions || {}, fresh, logicalAgentId);
        }
      } catch {}
    }
    // 桥接期：updateChatContextBar 定义于 chat-context-bar（聊天栏域收敛时改 import）
    if (typeof window.updateChatContextBar === 'function') { window.updateChatContextBar(); }
    return true;
  } catch (error) {
    console.error('Failed to save config:', error);
    return false;
  }
}

// ── 导出面 ──────────────────────────────────────────────────
// 本模块是设置覆盖层的 owner：子面板不 import 本模块（保持单向静态依赖
// 本模块 → 子面板），而是从下方注入的宿主面取用下列函数，故导出即宿主面契约：
//   oauth-flow      ← saveSettingsPreset / refreshModelCatalog /
//                     syncBaseEndpointBadge / onProviderChangeUpdateThinking
//   speech-settings ← renderSettingsOverlay
// openSettings / closeSettings / renderSettingsOverlay 另经文件末尾的
// KernelState 受控桥服务 classic 消费方（app-ui / chat-renderer / 首页桌面壳经 window 取用）。
// OpenCode 基址常量不可变，作为宿主面取值传入，不再作为跨模块导出。
// 面板内交互已全部走 data-action="modelSettings.*" 分发，不再经 window。
const switchSettingsTab = function(tab) {
  // 重渲染前先落盘输入中的 OpenCode API Key（同步捕获 DOM 值后再替换）
  flushOpenCodeKeySave();
  window.ClawFW.settingsTab = MODEL_TABS.includes(tab) ? tab : 'overview';
  settingsEditing = null;
  codexConnectionView = false;
  codexLoginTarget = null;
  relaySharingView = false;
  if (relayCommitTimer) { clearTimeout(relayCommitTimer); relayCommitTimer = null; }
  if (tab === 'speech') setSpeechEditing(null);
  renderSettingsOverlay();
  if (tab === 'codex') {
    refreshOAuthStatus();
    refreshModelCatalog('codex');
  } else if (tab === 'opencode') {
    refreshModelCatalog('opencode');
  } else if (tab === REMOTE_TAB) {
    loadRelaySettings();
  }
};

window.ClawFW.actions.registerMany({
  'modelSettings.applyPreset': (el, event, idx) => applySettingsPreset(idx),
  'modelSettings.toggleStar': (el, event, idx) => toggleSettingsPresetStar(idx),
  'modelSettings.editPreset': (el, event, idx) => editSettingsPreset(idx),
  'modelSettings.deletePreset': (el, event, idx) => deleteSettingsPreset(idx),
  'modelSettings.switchTab': (el) => switchSettingsTab(el.dataset.tab),
  'modelSettings.openCodexAddAccount': () => openCodexLoginPage('', ''),
  'modelSettings.backFromCodexLoginPage': () => backFromCodexLoginPage(),
  'modelSettings.startCodexLogin': () => startCodexLoginFromPage(),
  'modelSettings.openCodexConnections': (el, event) => {
    // 原 click + keydown 双挂：键盘路径限 Enter 且目标为卡片本身（内部按钮的 Enter 不触发）
    if (event.type === 'keydown') {
      if (event.key !== 'Enter' || event.target !== el) return;
    }
    openCodexConnectionView();
  },
  'modelSettings.openCodeKeyField': () => onOpenCodeKeyInput(),
  'modelSettings.toggleOpenCodeKeyVisibility': () => toggleOpenCodeKeyVisibility(),
  'modelSettings.catalogModelSelection': (el) => setCatalogModelSelection(el),
  'modelSettings.addCatalogModel': (el) => addCatalogModel(el.dataset.provider, Number(el.dataset.row)),
  'modelSettings.onOpenCodeServiceChange': () => onOpenCodeServiceChange(),
  'modelSettings.toggleCatalogMultiSelect': () => toggleCatalogMultiSelect(),
  'modelSettings.addSelectedCatalogModels': (el) => addSelectedCatalogModels(el.dataset.provider),
  'modelSettings.refreshCatalog': (el) => refreshModelCatalog(el.dataset.provider),
  'modelSettings.relayFieldChanged': (el) => relayFieldChanged(el),
  'modelSettings.toggleRelayKeyVisibility': () => toggleRelayKeyVisibility(),
  'modelSettings.openRelaySharing': () => openRelaySharing(),
  'modelSettings.closeRelaySharing': () => closeRelaySharing(),
  'modelSettings.toggleRelaySharing': () => updateRelay('/sharing', { enabled: !relaySettings?.sharing?.enabled }),
  'modelSettings.toggleRelayMediaHosting': (el) => updateRelay('/sharing', { mediaHosting: el.checked === true }),
  'modelSettings.addSharingKey': () => updateRelay('/keys', undefined, 'POST'),
  'modelSettings.copySharingKey': (el) => copyRelayValue(sharingKeyOf(el)?.key),
  // 子路径部署时工作台地址 = 域名 + 挂载前缀；只复制 origin 会让使用端拿到错误地址。
  'modelSettings.copyRelayAddress': () => copyRelayValue(window.location.origin + (window.__PROTOCLAW_BASE_PATH__ || '')),
  'modelSettings.toggleSharingKeyVisibility': (el) => toggleSharingKeyVisibility(el),
  'modelSettings.renameSharingKey': (el) => renameSharingKey(el),
  'modelSettings.deleteSharingKey': (el) => deleteSharingKey(el),
  'modelSettings.cancelEdit': () => cancelSettingsEdit(),
  'modelSettings.savePreset': (el, event, idx) => saveSettingsPreset(idx),
  'modelSettings.cancelSpeechEdit': () => cancelSpeechPresetEdit(),
  'modelSettings.saveSpeechPreset': (el) => saveSpeechPreset(el.dataset.edit),
  'modelSettings.addPreset': () => addSettingsPreset(),
  'modelSettings.addSpeechPreset': () => addSpeechPreset(),
  'modelSettings.closeCodexConnections': () => closeCodexConnectionView(),
  'modelSettings.refreshCodexAccounts': () => refreshCodexAccounts(),
  'modelSettings.close': () => closeSettings(),
  'modelSettings.onProtocolChange': () => onProtocolChange(),
  'modelSettings.toggleApiKeyVisibility': () => toggleApiKeyVisibility(),
  'modelSettings.onOpenCodeTierChange': () => onOpenCodeTierChange(),
  'modelSettings.onOpenCodeModelSelect': () => onOpenCodeModelSelect(),
  'modelSettings.fetchOpenCodeModels': () => fetchOpenCodeModels(),
  'modelSettings.onThinkingToggleChange': () => onThinkingToggleChange(),
  'modelSettings.onThinkingBudgetInput': () => onThinkingBudgetInput(),
  'modelSettings.addHeaderRow': () => addSettingsHeaderRow(),
  'modelSettings.onHeaderModeChange': (el) => onSettingsHeaderModeChange(el),
  'modelSettings.removeHeaderRow': (el) => el.closest('[data-header-row]')?.remove(),
});

// —— 子面板宿主面装配 ——
// oauth-flow / speech-settings 与设置面板互为 UI 依赖，静态依赖方向固定为
// 本模块 → 子面板；子面板需要的面板 owner 入口（重渲染 / 保存 / 目录刷新 /
// 表单同步 / OpenCode 基址常量 / 设置态读取）在求值末尾注入一次。
// getSettingsEditing / getSettingsData / isCodexConnectionView 是本模块设置态
// （settingsEditing / settingsData / codexConnectionView）的读取面：OAuth 子面板
// 不能静态 import 本模块（会成环），故经宿主面取活值，不复制状态。
configureOAuthFlowHost({
  saveSettingsPreset,
  refreshModelCatalog,
  syncBaseEndpointBadge,
  onProviderChangeUpdateThinking,
  getSettingsEditing: () => settingsEditing,
  getSettingsData: () => settingsData,
  isCodexConnectionView: () => codexConnectionView,
  // 登录子页：oauth-flow 读目标（区分添加新账号与指定槽位重登）、成功后
  // 回列表页，账号行的「重新登录」入口经 openCodexLoginPage 进子页
  getCodexLoginTarget: () => codexLoginTarget,
  openCodexLoginPage,
  exitCodexLoginPage,
  openCodeZenBaseUrl: OPENCODE_ZEN_BASE_URL,
  openCodeGoBaseUrl: OPENCODE_GO_BASE_URL,
});
configureSpeechSettingsHost({ renderSettingsOverlay });

export {
  openSettings,
  closeSettings,
  renderSettingsOverlay,
  refreshModelCatalog,
  saveSettingsPreset,
  syncBaseEndpointBadge,
  onProviderChangeUpdateThinking,
};

// —— 桥接期兼容面（kernel-state 访问器桥）——
// 两个键仍有 classic 消费方（均为事件回调内调用，classic 相无触达点）：
//   openSettings   app-ui.js 设置入口
//   closeSettings  app-ui.js 设置/工作空间入口的关闭路径
// renderSettingsOverlay 的位置只经 app-ui 与 speech-settings 宿主面的具名 import
// 消费，不上桥。
const bridgeApi = { openSettings, closeSettings };
window.KernelState.defineKey('model-settings', 'openSettings', openSettings);
window.KernelState.defineKey('model-settings', 'closeSettings', closeSettings);
window.KernelState.claim('model-settings', {
  get: (key) => bridgeApi[key],
  set: (key, value) => { bridgeApi[key] = value; },
});
