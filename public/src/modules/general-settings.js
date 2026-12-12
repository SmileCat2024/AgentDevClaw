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
    zh: '代码强调色', en: 'Code accent color',
    description: (isZh) => isZh
      ? '用于反引号包裹的文字，如 <code class="inline-code-accent">`npm test`</code>。'
      : 'For text enclosed in backticks, such as <code class="inline-code-accent">`npm test`</code>.',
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
const FONT_MIN = 12;
const FONT_MAX = 20;
const FONT_BASE = 16;

function clampFont(px) {
  return Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(px)));
}

function readFontPx(data) {
  if (Number.isFinite(data.chatFontPx)) return clampFont(data.chatFontPx);
  // 兼容旧版的相对档位和更早的 15px 基准字号。
  const step = Number(data.chatFontScale);
  if (Number.isInteger(step) && Math.abs(step) <= 2) return FONT_BASE + step * 2;
  const legacy = Number(data.chatFontSize);
  return Number.isInteger(legacy) && legacy >= 13 && legacy <= 18
    ? clampFont(FONT_BASE + (legacy - 15) * 2) : FONT_BASE;
}

let activeTab = 'appearance';

function readAppearance() {
  let data;
  try {
    data = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || '{}') ?? {};
  } catch {
    data = {};
  }
  const config = { chatFontPx: readFontPx(data) };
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
  const scale = appearance.chatFontPx / FONT_BASE;
  root.style.setProperty('--chat-font-scale', String(scale));
  for (const [key, { property }] of Object.entries(COLOR_SETTINGS)) {
    if (appearance[key]) root.style.setProperty(property, appearance[key]);
    else root.style.removeProperty(property);
  }
}

window.addEventListener('claw:theme-changed', () => syncColorInputs(readAppearance()));

function renderColorRow(key, setting, isZh) {
  const label = escapeHtml(isZh ? setting.zh : setting.en);
  const description = setting.description?.(isZh);
  return `<div class="general-setting-row">
    <div>
      <label class="general-setting-label" for="general-${key}">${label}</label>
      ${description ? `<div class="general-setting-description" id="general-${key}-hint">${description}</div>` : ''}
    </div>
    <div class="general-color-controls">
      <input id="general-${key}" name="${key}" class="general-color-input" type="color"${description ? ` aria-describedby="general-${key}-hint"` : ''} data-action="generalSettings.color" data-event="input">
      <button type="button" class="settings-btn settings-btn-secondary general-color-reset" data-action="generalSettings.resetColor" data-event="click" data-key="${key}" aria-label="${isZh ? `恢复默认${label}` : `Reset ${label} to default`}">${isZh ? '恢复默认' : 'Reset'}</button>
    </div>
  </div>`;
}

function renderAppearance(container) {
  const isZh = getCurrentLanguage() === 'zh';
  const config = readAppearance();
  container.innerHTML = [
    '<div class="settings-section">',
    `<div class="settings-section-title">${isZh ? '主题' : 'Theme'}</div>`,
    '<div class="general-setting-row">',
    '<div>',
    `<label class="general-setting-label" for="general-theme">${isZh ? '颜色模式' : 'Color mode'}</label>`,
    `<div class="general-setting-description">${isZh ? '深浅模式共用自定义颜色。' : 'Custom colors apply to both light and dark modes.'}</div>`,
    '</div>',
    `<select id="general-theme" class="settings-input" data-claw-select data-action="generalSettings.theme" data-event="change"><option value="dark"${getCurrentTheme() === 'dark' ? ' selected' : ''}>${isZh ? '深色' : 'Dark'}</option><option value="light"${getCurrentTheme() === 'light' ? ' selected' : ''}>${isZh ? '浅色' : 'Light'}</option></select>`,
    '</div>',
    '</div>',
    '<div class="settings-section">',
    `<div class="settings-section-title">${isZh ? '聊天' : 'Chat'}</div>`,
    '<div class="general-setting-row general-font-row">',
    '<div>',
    `<label class="general-setting-label" for="general-font-px">${isZh ? '聊天字号' : 'Chat font size'}</label>`,
    `<div class="general-setting-description" id="general-font-limits">${FONT_MIN}–${FONT_MAX} px</div>`,
    '</div>',
    '<div class="general-font-px">',
    `<input id="general-font-px" class="settings-input" type="number" inputmode="numeric" min="${FONT_MIN}" max="${FONT_MAX}" step="1" value="${config.chatFontPx}" aria-describedby="general-font-limits" data-action="generalSettings.fontPx" data-event="input focusout keydown">`,
    '<span aria-hidden="true">px</span>',
    '</div>',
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
  // 其余页签由嵌入模块自行增强，enhanceAll 只接管 data-claw-select 且幂等。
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
  'generalSettings.fontPx': (el, event) => {
    if (event.type === 'keydown') {
      if (event.key === 'Enter' && !event.isComposing) el.blur();
      return;
    }
    const px = el.valueAsNumber;
    // 输入首位、删除和暂时越界时保留草稿，失焦时再归一化。
    if (event.type === 'input' && (!Number.isFinite(px) || !el.validity.valid)) return;
    const previous = readAppearance().chatFontPx;
    const next = Number.isFinite(px) ? clampFont(px) : previous;
    if (event.type === 'focusout') el.value = next;
    if (next !== previous) saveAppearance({ chatFontPx: next });
  },
  'generalSettings.color': (el) => saveAppearance({ [el.name]: el.value }),
  'generalSettings.resetColor': (el) => syncColorInputs(saveAppearance({ [el.dataset.key]: null })),
});

applyAppearance();
