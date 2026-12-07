/**
 * proxy-overlay.js — 网络代理设置面板模块（从 model-settings.js 拆分）
 *
 * 包含：独立 overlay host、代理面板渲染、自动保存、连接测试。
 *
 * 面板没有保存按钮：开关拨动即保存；地址在离开输入框或按回车时保存（逐字
 * 保存会把半截地址广播给所有本地 Agent 进程）。保存的判定、串行与结果归类
 * 在 proxy-panel-model.js，这里只采集草稿和绘制。
 *
 * 依赖：escapeHtml（markdown-utils ESM）、getCurrentLanguage（i18n 状态模块）。
 */

import { escapeHtml } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';
import {
  createProxyAutoSave,
  deriveProxyStrip,
  normalizeProxyConfig,
} from './proxy-panel-model.js';

// 面板数据快照：服务端最近一次给出的 { config, detected, active }。
let _proxyData = null;
// 控件草稿 { enabled, url }：事件到达时从控件读入。保存以它为准而不是回读
// DOM——面板关闭后控件已不在，在途的保存仍要拿到正确的内容。
let _draft = normalizeProxyConfig(null);
// 最近一次保存的结果，决定状态条的瞬时内容；null 表示回到服务端快照的投影。
let _outcome = null;
// 最近一次连接测试的呈现 { kind, text, detail }。
let _test = null;
// 在途的保存轮次：重新打开面板时先等它落地，避免迟到的旧快照盖掉刚保存的配置。
let _pendingSave = null;
// 每次打开面板的加载代次：丢弃上一次打开迟到的响应。
let _loadSeq = 0;

const _autosave = createProxyAutoSave({
  send: _putProxyConfig,
  onSaving: () => { _outcome = { kind: 'saving' }; renderState(); },
});

function t(zh, en) {
  return getCurrentLanguage() === 'zh' ? zh : en;
}

// 图标沿用项目的内联 SVG 配方（16px / stroke 2，同 mcp-gateway-ui.js 的 SVG_SERVER）。
function _svg(paths) {
  return '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"'
    + ' stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
}
const ICONS = {
  on: _svg('<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>'),
  off: _svg('<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>'),
  saving: _svg('<path d="M21 12a9 9 0 1 1-6.219-8.56"/>'),
  warning: _svg('<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>'),
  error: _svg('<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>'),
  system: _svg('<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>'),
};

function ensureProxyHost() {
  let host = document.getElementById('proxy-overlay-host');
  if (!host) {
    host = document.createElement('div');
    host.id = 'proxy-overlay-host';
    document.body.appendChild(host);
  }
  return host;
}

export function openProxySettings() {
  window.ClawFW.proxyOverlayOpen = true;
  renderProxyOverlay();
  _loadProxyPanel();
}

function closeProxySettings() {
  window.ClawFW.proxyOverlayOpen = false;
  let host = document.getElementById('proxy-overlay-host');
  if (host) host.innerHTML = '';
}

function renderProxyOverlay() {
  let host = ensureProxyHost();
  if (!window.ClawFW.proxyOverlayOpen) {
    host.innerHTML = '';
    return;
  }
  host.innerHTML = [
    '<div class="feature-detail-overlay">',
    // proxy-window：本面板没有底部按钮栏，也不靠滚动呈现内容，关掉外壳默认的
    // 底部渐变遮罩（规则在 layout.css 的 proxy 区段）。
    '<div class="feature-detail-window proxy-window" style="width:min(100%,520px);max-height:min(100%,640px);">',
    '<div class="feature-detail-head">',
    '<div>',
    '<div class="feature-detail-title">' + t('网络代理', 'Network Proxy') + '</div>',
    '<div class="proxy-info-text">' + t(
      '改动自动生效：Claw 服务与本地 Agent 的后续请求使用新设置。',
      'Changes apply at once to Claw and locally managed agents.',
    ) + '</div>',
    '</div>',
    '<button class="feature-detail-close" type="button" title="' + t('关闭', 'Close') + '" data-action="proxy.close" data-event="click">×</button>',
    '</div>',
    '<div id="settings-proxy-container"></div>',
    '</div>',
    '</div>',
  ].join('');
}

async function _loadProxyPanel() {
  const seq = ++_loadSeq;
  const container = document.getElementById('settings-proxy-container');
  if (!container) return;
  container.innerHTML = '<div class="proxy-info-text">' + t('加载中...', 'Loading...') + '</div>';
  if (_pendingSave) await _pendingSave.catch(() => {});
  let data;
  try {
    const res = await fetch('/protoclaw/proxy_config');
    data = await res.json();
  } catch {
    data = null;
  }
  // 面板已被关闭或重新打开：这次加载作废
  if (seq !== _loadSeq || !document.getElementById('settings-proxy-container')) return;
  _proxyData = {
    config: normalizeProxyConfig(data?.config),
    detected: data?.detected || { url: null, source: 'none' },
    active: data?.active || { url: null, applied: false },
  };
  _draft = { ..._proxyData.config };
  _outcome = null;
  _test = null;
  _autosave.setConfirmed(_draft);
  _renderPanel(container);
  renderState();
}

function _renderPanel(container) {
  const detectedUrl = _proxyData.detected.url;
  container.innerHTML = [
    '<div class="proxy-state" id="settings-proxy-state" role="status" aria-live="polite"></div>',
    '<div class="proxy-controls">',
      '<div class="proxy-toggle-row">',
        '<label class="proxy-toggle-label" for="settings-proxy-enabled">' + t('启用代理', 'Enable Proxy') + '</label>',
        '<label class="proxy-switch">',
          '<input type="checkbox" id="settings-proxy-enabled" data-action="proxy.toggle" data-event="change"' + (_draft.enabled ? ' checked' : '') + ' />',
          '<span class="proxy-switch-slider"></span>',
        '</label>',
      '</div>',
      '<div class="settings-field">',
        '<label for="settings-proxy-url">' + t('代理地址', 'Proxy URL') + '</label>',
        '<div class="proxy-url-row">',
          '<input type="text" id="settings-proxy-url" class="settings-input" placeholder="http://127.0.0.1:7890"'
            + ' autocomplete="off" spellcheck="false" data-action="proxy.url" data-event="change input"'
            + ' value="' + escapeHtml(_draft.url) + '" />',
          '<button class="settings-btn settings-btn-secondary" type="button" id="settings-proxy-test" data-action="proxy.test" data-event="click">'
            + t('测试连通性', 'Test') + '</button>',
        '</div>',
        '<div class="proxy-hint" id="settings-proxy-hint"></div>',
      '</div>',
      // 系统代理建议行：只在检测到系统代理时渲染，草稿已经用它时隐藏
      detectedUrl
        ? '<button class="proxy-detected" type="button" id="settings-proxy-detected" data-action="proxy.useDetected" data-event="click">'
            + '<span class="proxy-detected-icon">' + ICONS.system + '</span>'
            + '<span class="proxy-detected-text">'
              + '<span class="proxy-detected-label">' + t('检测到系统代理', 'System proxy detected') + '</span>'
              + '<span class="proxy-detected-url">' + escapeHtml(detectedUrl) + '</span>'
            + '</span>'
            + '<span class="proxy-detected-action">' + t('使用', 'Use') + '</span>'
          + '</button>'
        : '',
    '</div>',
  ].join('');
}

/** 状态条的内容：色调与可重试性来自状态模型，这里补上文案与动作。 */
function _stripView() {
  const strip = deriveProxyStrip(_proxyData, _outcome);
  const view = { tone: strip.tone, text: '', url: '', action: '' };
  switch (strip.tone) {
    case 'loading': view.text = t('加载中...', 'Loading...'); break;
    case 'saving': view.text = t('正在应用新设置...', 'Applying...'); break;
    case 'on':
      view.text = t('代理已生效', 'Proxy active');
      view.url = _proxyData.active.url;
      break;
    case 'off': view.text = t('当前直连，未使用代理', 'Direct connection, no proxy in use'); break;
    case 'warning':
      if (_outcome?.kind === 'unconfirmed') {
        view.text = t('设置已保存，但有本地 Agent 进程未确认更新', 'Saved, but some local Agent processes did not confirm the update');
        view.action = t('重试', 'Retry');
      } else {
        view.text = t('已启用，但代理尚未生效', 'Enabled, but the proxy is not applied');
        view.action = t('重新应用', 'Reapply');
      }
      break;
    case 'error':
      view.text = _outcome.kind === 'rejected' && _outcome.status === 400
        ? t('代理地址无效，未能应用', 'Invalid proxy address, not applied')
        : t('未能应用新设置：', 'Could not apply: ')
          + (_outcome.error?.message || _outcome.error || t('服务端拒绝了这次保存', 'The server rejected the save'));
      view.action = strip.retryable ? t('重试', 'Retry') : '';
      break;
  }
  return view;
}

/** 地址框下方一行：校验提示 > 测试结果 > 固定的提交时机说明。 */
function _hintView() {
  if (_draft.enabled && !_draft.url) {
    return { tone: 'error', icon: ICONS.error, text: t('启用代理需要先填写地址', 'Enter a proxy address to enable the proxy') };
  }
  if (_test) {
    if (_test.kind === 'loading') return { tone: 'loading', icon: ICONS.saving, text: t('正在测试...', 'Testing...') };
    if (_test.kind === 'ok') return { tone: 'ok', icon: ICONS.on, text: _test.text, detail: _test.detail };
    return { tone: 'error', icon: ICONS.error, text: _test.text, detail: _test.detail };
  }
  return { tone: 'muted', text: t('按回车或移出输入框后生效', 'Press Enter or leave the field to apply') };
}

/** 把当前快照、草稿与保存结果画到已渲染的面板上；面板不在时什么也不做。 */
function renderState() {
  if (!_proxyData) return;
  const strip = _stripView();
  const stripEl = document.getElementById('settings-proxy-state');
  if (stripEl) {
    const hadFocus = stripEl.contains(document.activeElement);
    stripEl.className = 'proxy-state proxy-state-' + strip.tone;
    stripEl.innerHTML =
      '<span class="proxy-state-icon">' + (ICONS[strip.tone] || ICONS.off) + '</span>'
      + '<span class="proxy-state-text">' + escapeHtml(strip.text)
        + (strip.url ? '<span class="proxy-state-url">' + escapeHtml(strip.url) + '</span>' : '')
      + '</span>'
      + (strip.action
        ? '<button class="settings-btn settings-btn-secondary" type="button" data-action="proxy.retry" data-event="click">'
          + escapeHtml(strip.action) + '</button>'
        : '');
    // 键盘触发重试后状态条会重绘，焦点留在动作按钮上
    if (hadFocus) stripEl.querySelector('button')?.focus();
  }

  const hint = _hintView();
  const hintEl = document.getElementById('settings-proxy-hint');
  if (hintEl) {
    hintEl.className = 'proxy-hint proxy-hint-' + hint.tone;
    hintEl.innerHTML = (hint.icon ? '<span class="proxy-hint-icon">' + hint.icon + '</span>' : '')
      + '<span class="proxy-hint-text">' + escapeHtml(hint.text) + '</span>'
      + (hint.detail ? '<span class="proxy-hint-detail">' + escapeHtml(hint.detail) + '</span>' : '');
  }

  const urlInput = document.getElementById('settings-proxy-url');
  if (urlInput) {
    urlInput.classList.toggle('invalid',
      !!((_draft.enabled && !_draft.url) || (_outcome?.kind === 'rejected' && _outcome.status === 400)));
  }
  const detectedRow = document.getElementById('settings-proxy-detected');
  if (detectedRow) {
    detectedRow.classList.toggle('hidden', _draft.url === _proxyData.detected.url);
  }
  const testBtn = document.getElementById('settings-proxy-test');
  if (testBtn) testBtn.disabled = _test?.kind === 'loading';
}

/** 保存当前草稿。force 为 true 时即使与服务端一致也重发（重试用）。 */
async function _commit({ force = false } = {}) {
  const pending = _autosave.request(_draft, { force });
  _pendingSave = pending;
  try {
    const outcome = await pending;
    if (outcome.kind === 'saved') {
      _proxyData = { ..._proxyData, config: outcome.config, active: outcome.active || { url: null, applied: false } };
      _outcome = null;
    } else if (outcome.kind === 'unconfirmed') {
      _proxyData = { ..._proxyData, config: outcome.config };
      _outcome = outcome;
    } else if (outcome.kind === 'rejected' || outcome.kind === 'failed') {
      _outcome = outcome;
    } else {
      _outcome = null;
    }
  } catch (error) {
    _outcome = { kind: 'failed', error };
  } finally {
    if (_pendingSave === pending) _pendingSave = null;
  }
  renderState();
}

function _onToggle(el) {
  _draft = { ..._draft, enabled: el.checked };
  // 打开开关却没有地址：保存不了，把焦点送到地址框
  if (_draft.enabled && !_draft.url) document.getElementById('settings-proxy-url')?.focus();
  _commit();
}

function _onUrlEvent(el, event) {
  _draft = { ..._draft, url: el.value.trim() };
  // 逐字输入只更新草稿与提示；提交（change：离开输入框 / 回车）才保存。
  if (event?.type === 'input') {
    _test = null;
    if (_outcome?.kind === 'rejected' || _outcome?.kind === 'failed') _outcome = null;
    renderState();
    return;
  }
  _commit();
}

function _useDetected() {
  const url = _proxyData?.detected?.url;
  if (!url) return;
  _draft = { enabled: true, url };
  const urlInput = document.getElementById('settings-proxy-url');
  if (urlInput) urlInput.value = url;
  const toggle = document.getElementById('settings-proxy-enabled');
  if (toggle) toggle.checked = true;
  _test = null;
  _commit();
}

async function _putProxyConfig(config) {
  const res = await fetch('/protoclaw/proxy_config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

async function _testProxy() {
  const urlInput = document.getElementById('settings-proxy-url');
  // 测的是输入框里当前的地址，不管它是否已保存
  const proxyUrl = urlInput ? urlInput.value.trim() : _draft.url;
  _test = { kind: 'loading' };
  renderState();
  let data;
  try {
    const res = await fetch('/protoclaw/proxy_test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(proxyUrl ? { url: proxyUrl } : {}),
    });
    data = await res.json();
  } catch (err) {
    data = { ok: false, error: err.message };
  }
  // 测试期间地址被改动或面板被重新打开：结果作废
  if (!_test || _test.kind !== 'loading') return;
  _test = data.ok
    ? { kind: 'ok', text: t('连接成功', 'Connected') + ' (HTTP ' + data.statusCode + ')', detail: data.durationMs + 'ms' }
    : { kind: 'error', text: t('连接失败', 'Connection failed'), detail: [data.phase, data.errorCode, data.error].filter(Boolean).join(' · ') };
  renderState();
}

// ── 兼容桥（KernelState defineKey + claim）────────────────────────────
// openProxySettings 仍是 classic app-ui.js 设置菜单按钮的裸标识符调用目标；
// 桥键让该调用点语义不变。收敛条件：app-ui.js 迁入 ESM 并 import 本函数后
// 删除 defineKey/claim（桥债审计见 .kernel-bridge-baseline.json）。
const bridgeState = {
  openProxySettings,
};
window.KernelState.defineKey('proxy-overlay', 'openProxySettings', openProxySettings);
window.KernelState.claim('proxy-overlay', {
  get: (key) => bridgeState[key],
  set: (key, value) => { bridgeState[key] = value; },
});

// ── 分发器动作（原模板内联事件收编，命名空间 proxy.*）─────────────
window.ClawFW.actions.registerMany({
  'proxy.close': () => closeProxySettings(),
  'proxy.toggle': el => _onToggle(el),
  'proxy.url': (el, event) => _onUrlEvent(el, event),
  'proxy.test': () => _testProxy(),
  'proxy.useDetected': () => _useDetected(),
  'proxy.retry': () => _commit({ force: true }),
});
