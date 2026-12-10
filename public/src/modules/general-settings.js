import { getCurrentLanguage, getCurrentTheme, applyTheme } from './i18n-environment-state.js';
import { escapeHtml } from './markdown-utils.js';
import { openAuthSettings } from './auth-client.js';
import { openWorkspaceSettings } from './workspace-settings.js';
import { openProxySettings } from './proxy-overlay.js';
import { enhanceAll } from './claw-select.js';

const TABS = [
  { id: 'appearance', zh: '外观', en: 'Appearance' },
  { id: 'auth', zh: '访问保护', en: 'Access protection' },
  { id: 'workspace', zh: '工作空间', en: 'Workspaces' },
  { id: 'proxy', zh: '网络代理', en: 'Network proxy' },
];
const APPEARANCE_KEY = 'agentdev-appearance';
const DEFAULT_APPEARANCE = {
  chatFontScale: 0,
  inlineCodeColor: null,
  annotationColor: null,
};
const FONT_SCALE_STEPS = [-2, -1, 0, 1, 2];
const FONT_SCALE_LABELS = { '-2': ['最小', 'Smallest'], '-1': ['较小', 'Small'], '0': ['中', 'Medium'], '1': ['较大', 'Large'], '2': ['最大', 'Largest'] };
const FONT_SCALE_BASE_PX = 15;
const DEFAULT_INLINE_CODE_COLOR = '#a6a8e7';
const DEFAULT_ANNOTATION_COLOR = '#ffc107';

function defaultInlineCodeColor() {
  return getCurrentTheme() === 'light' ? '#69648d' : DEFAULT_INLINE_CODE_COLOR;
}
let activeTab = 'appearance';

function readAppearance() {
  try {
    const saved = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || '{}');
    const data = saved && typeof saved === 'object' ? saved : {};
    const fontScale = Number(data.chatFontScale);
    const legacyFont = Number(data.chatFontSize);
    return {
      chatFontScale: FONT_SCALE_STEPS.includes(fontScale) ? fontScale : ([13, 14, 15, 16, 17, 18].includes(legacyFont) ? Math.max(-2, Math.min(2, legacyFont - FONT_SCALE_BASE_PX)) : DEFAULT_APPEARANCE.chatFontScale),
      inlineCodeColor: /^#[0-9a-f]{6}$/i.test(data.inlineCodeColor || '') ? data.inlineCodeColor : null,
      annotationColor: /^#[0-9a-f]{6}$/i.test(data.annotationColor || '') ? data.annotationColor : null,
    };
  } catch {
    return { ...DEFAULT_APPEARANCE };
  }
}

function saveAppearance(patch) {
  const next = { ...readAppearance(), ...patch };
  localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next));
  applyAppearance(next);
  return next;
}

function resetColor(key) {
  saveAppearance({ [key]: null });
  render();
}

function applyAppearance(appearance = readAppearance()) {
  const root = document.documentElement;
  const scale = 1 + appearance.chatFontScale * 0.1;
  root.style.setProperty('--chat-font-scale', String(scale));
  if (appearance.inlineCodeColor) root.style.setProperty('--inline-code-accent', appearance.inlineCodeColor);
  else root.style.removeProperty('--inline-code-accent');
  if (appearance.annotationColor) root.style.setProperty('--annotation-underline-color', appearance.annotationColor);
  else root.style.removeProperty('--annotation-underline-color');
}

window.addEventListener('claw:theme-changed', () => applyAppearance());

function renderAppearance(container) {
  const isZh = getCurrentLanguage() === 'zh';
  const config = readAppearance();
  const fontOptions = FONT_SCALE_STEPS.map((step) =>
    `<option value="${step}"${config.chatFontScale === step ? ' selected' : ''}>${FONT_SCALE_LABELS[String(step)][isZh ? 0 : 1]}</option>`).join('');
  container.innerHTML = [
    '<div class="settings-section">',
    `<div class="settings-section-title">${isZh ? '主题' : 'Theme'}</div>`,
    '<div class="general-setting-row">',
    `<div><div class="general-setting-label">${isZh ? '颜色模式' : 'Color mode'}</div><div class="general-setting-description">${isZh ? '切换白天与黑夜模式' : 'Switch between light and dark mode'}</div></div>`,
    `<select class="settings-input" data-claw-select data-action="generalSettings.theme" aria-label="${isZh ? '颜色模式' : 'Color mode'}"><option value="dark"${getCurrentTheme() === 'dark' ? ' selected' : ''}>${isZh ? '黑夜' : 'Dark'}</option><option value="light"${getCurrentTheme() === 'light' ? ' selected' : ''}>${isZh ? '白天' : 'Light'}</option></select>`,
    '</div>',
    '</div>',
    '<div class="settings-section">',
    `<div class="settings-section-title">${isZh ? '聊天' : 'Chat'}</div>`,
    '<div class="general-setting-row">',
    `<div><div class="general-setting-label">${isZh ? '聊天区字体大小' : 'Chat font size'}</div><div class="general-setting-description">${isZh ? '以“中”为默认，可按档位缩小或放大所有聊天内容' : 'Medium is the default; scale all chat content by steps'}</div></div>`,
    `<select class="settings-input" data-claw-select data-action="generalSettings.fontSize" aria-label="${isZh ? '聊天区字体大小' : 'Chat font size'}">${fontOptions}</select>`,
    '</div>',
    '<div class="general-setting-row">',
    `<div><div class="general-setting-label">${isZh ? '行内代码颜色' : 'Inline code color'}</div><div class="general-setting-description">${isZh ? '用于反引号包裹的代码文本' : 'Color for text wrapped in backticks'}</div></div>`,
    '<div class="general-color-controls">',
    `<input class="general-color-input" type="color" value="${escapeHtml(config.inlineCodeColor || defaultInlineCodeColor())}" data-action="generalSettings.inlineCodeColor" aria-label="${isZh ? '行内代码颜色' : 'Inline code color'}">`,
    `<button type="button" class="settings-btn settings-btn-secondary general-color-reset" data-action="generalSettings.resetInlineCodeColor">${isZh ? '恢复默认' : 'Reset to default'}</button>`,
    '</div>',
    '</div>',
    '<div class="general-setting-row">',
    `<div><div class="general-setting-label">${isZh ? '对话标注线颜色' : 'Annotation line color'}</div><div class="general-setting-description">${isZh ? '标注文本下方的强调线颜色' : 'Color of the underline below annotated text'}</div></div>`,
    '<div class="general-color-controls">',
    `<input class="general-color-input" type="color" value="${escapeHtml(config.annotationColor || DEFAULT_ANNOTATION_COLOR)}" data-action="generalSettings.annotationColor" aria-label="${isZh ? '对话标注线颜色' : 'Annotation line color'}">`,
    `<button type="button" class="settings-btn settings-btn-secondary general-color-reset" data-action="generalSettings.resetAnnotationColor">${isZh ? '恢复默认' : 'Reset to default'}</button>`,
    '</div>',
    '</div>',
    '</div>',
  ].join('');
}

function render() {
  const host = document.getElementById('general-settings-host');
  if (!host) return;
  const isZh = getCurrentLanguage() === 'zh';
  host.innerHTML = [
    '<div class="feature-detail-overlay">',
    '<section class="feature-detail-window general-settings-window" role="dialog" aria-modal="true" aria-label="' + (isZh ? '通用设置' : 'General settings') + '">',
    '<div class="feature-detail-head"><div><div class="feature-detail-title">' + (isZh ? '通用设置' : 'General settings') + '</div><div class="feature-detail-subtitle">' + (isZh ? '管理应用外观与全局设置' : 'Appearance and application-wide settings') + '</div></div>',
    '<button class="feature-detail-close" type="button" data-action="generalSettings.close" aria-label="' + (isZh ? '关闭' : 'Close') + '"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="m18 6-12 12M6 6l12 12"/></svg></button></div>',
    '<div class="general-settings-layout">',
    '<nav class="general-settings-nav" aria-label="' + (isZh ? '设置分类' : 'Settings categories') + '">',
    TABS.map((tab) => `<button type="button" class="general-settings-tab${activeTab === tab.id ? ' active' : ''}" data-action="generalSettings.tab" data-tab="${tab.id}" aria-current="${activeTab === tab.id ? 'page' : 'false'}">${isZh ? tab.zh : tab.en}</button>`).join(''),
    '</nav>',
    '<main class="general-settings-content settings-tab-content" id="general-settings-content"></main>',
    '</div>',
    '</section>',
    '</div>',
  ].join('');
  const content = host.querySelector('#general-settings-content');
  if (activeTab === 'appearance') renderAppearance(content);
  if (activeTab === 'auth') {
    content.innerHTML = '<div id="general-auth-container"></div>';
    openAuthSettings();
  }
  if (activeTab === 'workspace') {
    content.innerHTML = '<div id="general-workspace-container"></div>';
    openWorkspaceSettings();
  }
  if (activeTab === 'proxy') {
    content.innerHTML = '<div id="general-proxy-container"></div>';
    openProxySettings();
  }
  if (activeTab === 'appearance') applyAppearance();
  // 外观页两个下拉接入 claw-select 自绘增强（与模型设置等工作区设置页同款）；
  // 其余页签由嵌入模块自行增强，enhanceAll 只接管 data-claw-select 且幂等
  enhanceAll(host);
}

export function openGeneralSettings(tab = activeTab) {
  activeTab = TABS.some((item) => item.id === tab) ? tab : 'appearance';
  let host = document.getElementById('general-settings-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'general-settings-host';
    document.body.appendChild(host);
  }
  applyAppearance();
  render();
}

export function closeGeneralSettings() {
  const host = document.getElementById('general-settings-host');
  if (host) host.innerHTML = '';
  window.ClawFW.proxyOverlayOpen = false;
  const legacyAuth = document.getElementById('auth-settings-overlay-host');
  if (legacyAuth) legacyAuth.innerHTML = '';
  const legacyWorkspace = document.getElementById('workspace-settings-overlay-host');
  if (legacyWorkspace) legacyWorkspace.innerHTML = '';
  const legacyProxy = document.getElementById('proxy-overlay-host');
  if (legacyProxy) legacyProxy.innerHTML = '';
}

const generalSettingsBridge = { openGeneralSettings, closeGeneralSettings };
window.KernelState.defineKey('general-settings', 'openGeneralSettings', generalSettingsBridge.openGeneralSettings);
window.KernelState.defineKey('general-settings', 'closeGeneralSettings', generalSettingsBridge.closeGeneralSettings);
window.KernelState.claim('general-settings', {
  get: (key) => generalSettingsBridge[key],
  set: (key, value) => { generalSettingsBridge[key] = value; },
});

window.ClawFW.actions.registerMany({
  'generalSettings.close': () => closeGeneralSettings(),
  'generalSettings.tab': (el) => {
    activeTab = el.dataset.tab;
    render();
  },
  'generalSettings.theme': (el) => {
    applyTheme(el.value);
    applyAppearance();
  },
  'generalSettings.fontSize': (el) => saveAppearance({ chatFontScale: Number(el.value) }),
  'generalSettings.inlineCodeColor': (el) => saveAppearance({ inlineCodeColor: el.value }),
  'generalSettings.annotationColor': (el) => saveAppearance({ annotationColor: el.value }),
  'generalSettings.resetInlineCodeColor': () => resetColor('inlineCodeColor'),
  'generalSettings.resetAnnotationColor': () => resetColor('annotationColor'),
});

applyAppearance();
