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
const COLOR_SETTINGS = {
  inlineCodeColor: {
    property: '--inline-code-accent', defaultColor: () => getCurrentTheme() === 'light' ? '#69648d' : '#a6a8e7',
    zh: '行内代码颜色', en: 'Inline code color',
  },
  linkColor: {
    property: '--chat-link-color', defaultColor: (style) => style.getPropertyValue('--text-primary').trim(),
    zh: '链接颜色', en: 'Link color',
  },
  linkHoverColor: {
    property: '--chat-link-hover-color', defaultColor: (style) => style.getPropertyValue('--code-accent').trim(),
    zh: '链接悬停颜色', en: 'Link hover color',
  },
  annotationColor: {
    property: '--annotation-underline-color', defaultColor: (style) => style.getPropertyValue('--warning-color').trim(),
    zh: '标注线颜色', en: 'Annotation line color',
  },
};
const FONT_SCALE_STEPS = [-2, -1, 0, 1, 2];
const FONT_SCALE_LABELS = { '-2': ['最小', 'Smallest'], '-1': ['较小', 'Small'], '0': ['中', 'Medium'], '1': ['较大', 'Large'], '2': ['最大', 'Largest'] };
const FONT_SCALE_BASE_PX = 15;

let activeTab = 'appearance';

function readAppearance() {
  let data;
  try {
    data = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || '{}') ?? {};
  } catch {
    data = {};
  }
  const fontScale = Number(data.chatFontScale);
  const legacyFont = Number(data.chatFontSize);
  const config = {
    chatFontScale: FONT_SCALE_STEPS.includes(fontScale) ? fontScale : ([13, 14, 15, 16, 17, 18].includes(legacyFont) ? Math.max(-2, Math.min(2, legacyFont - FONT_SCALE_BASE_PX)) : 0),
  };
  for (const key of Object.keys(COLOR_SETTINGS)) {
    config[key] = typeof data[key] === 'string' && /^#[0-9a-f]{6}$/i.test(data[key]) ? data[key] : null;
  }
  return config;
}

function saveAppearance(patch) {
  const next = { ...readAppearance(), ...patch };
  localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next));
  applyAppearance(next);
  return next;
}

function syncColorInputs(config) {
  const inputs = document.querySelectorAll('#general-settings-content .general-color-input');
  if (!inputs.length) return;
  const style = getComputedStyle(document.body);
  for (const input of inputs) {
    input.value = config[input.name] || COLOR_SETTINGS[input.name].defaultColor(style);
  }
}

function applyAppearance(appearance = readAppearance()) {
  const root = document.documentElement;
  const scale = 1 + appearance.chatFontScale * 0.1;
  root.style.setProperty('--chat-font-scale', String(scale));
  for (const [key, { property }] of Object.entries(COLOR_SETTINGS)) {
    if (appearance[key]) root.style.setProperty(property, appearance[key]);
    else root.style.removeProperty(property);
  }
}

window.addEventListener('claw:theme-changed', () => syncColorInputs(readAppearance()));

function renderColorRow(key, setting, isZh) {
  const label = escapeHtml(isZh ? setting.zh : setting.en);
  return `<div class="general-setting-row">
    <label class="general-setting-label" for="general-${key}">${label}</label>
    <div class="general-color-controls">
      <input id="general-${key}" name="${key}" class="general-color-input" type="color" data-action="generalSettings.color" data-event="input">
      <button type="button" class="settings-btn settings-btn-secondary general-color-reset" data-action="generalSettings.resetColor" data-event="click" data-key="${key}" aria-label="${isZh ? `恢复默认${label}` : `Reset ${label} to default`}">${isZh ? '恢复默认' : 'Reset'}</button>
    </div>
  </div>`;
}

function renderAppearance(container) {
  const isZh = getCurrentLanguage() === 'zh';
  const config = readAppearance();
  const fontOptions = FONT_SCALE_STEPS.map((step) =>
    `<option value="${step}"${config.chatFontScale === step ? ' selected' : ''}>${FONT_SCALE_LABELS[String(step)][isZh ? 0 : 1]}</option>`).join('');
  container.innerHTML = [
    '<div class="settings-section">',
    `<div class="settings-section-title">${isZh ? '主题' : 'Theme'}</div>`,
    '<div class="general-setting-row">',
    `<label class="general-setting-label" for="general-theme">${isZh ? '颜色模式' : 'Color mode'}</label>`,
    `<select id="general-theme" class="settings-input" data-claw-select data-action="generalSettings.theme" data-event="change"><option value="dark"${getCurrentTheme() === 'dark' ? ' selected' : ''}>${isZh ? '深色' : 'Dark'}</option><option value="light"${getCurrentTheme() === 'light' ? ' selected' : ''}>${isZh ? '浅色' : 'Light'}</option></select>`,
    '</div>',
    '</div>',
    '<div class="settings-section">',
    `<div class="settings-section-title">${isZh ? '聊天' : 'Chat'}</div>`,
    '<div class="general-setting-row">',
    `<label class="general-setting-label" for="general-font-size">${isZh ? '聊天字号' : 'Chat font size'}</label>`,
    `<select id="general-font-size" class="settings-input" data-claw-select data-action="generalSettings.fontSize" data-event="change">${fontOptions}</select>`,
    '</div>',
    ...Object.entries(COLOR_SETTINGS).map(([key, setting]) => renderColorRow(key, setting, isZh)),
    '</div>',
  ].join('');
  syncColorInputs(config);
}

function render() {
  const host = document.getElementById('general-settings-host');
  if (!host) return;
  const isZh = getCurrentLanguage() === 'zh';
  host.innerHTML = [
    '<div class="feature-detail-overlay">',
    '<section class="feature-detail-window general-settings-window" role="dialog" aria-modal="true" aria-label="' + (isZh ? '通用设置' : 'General settings') + '">',
    '<div class="feature-detail-head"><div class="feature-detail-title">' + (isZh ? '通用设置' : 'General settings') + '</div>',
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
  'generalSettings.theme': (el) => applyTheme(el.value),
  'generalSettings.fontSize': (el) => saveAppearance({ chatFontScale: Number(el.value) }),
  'generalSettings.color': (el) => saveAppearance({ [el.name]: el.value }),
  'generalSettings.resetColor': (el) => syncColorInputs(saveAppearance({ [el.dataset.key]: null })),
});

applyAppearance();
