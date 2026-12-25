/**
 * oauth-flow.js — OAuth 登录流程模块（从 model-settings.js 拆分）
 *
 * 包含：OAuth 登录区渲染、设备码轮询、provider 解析、登录状态刷新、OpenCode 模型列表辅助。
 *
 * ESM 化（P2 消费方批次 7）：命名导出 + 显式 import（转义、语言）。
 * 与 model-settings 互为 UI 依赖（本模块取设置面板的保存 / 目录刷新 / 表单同步
 * 入口与 OpenCode 基址常量，设置面板取本模块的登录状态、登录区渲染与协议归类）：
 * 静态依赖方向固定为 model-settings → 本模块，反向经 configureOAuthFlowHost
 * 注入的宿主面（依赖方向是职责约定，不是「互 import 必然出错」的断言，见该处注释）。
 *
 * 事件接线：本模块模板经 data-action="oauthFlow.*" 声明，处理器集中在文件尾部注册。
 */
import { escapeHtml } from './markdown-utils.js';
import { getCurrentLanguage } from './i18n-environment-state.js';

// —— 设置覆盖层宿主面（由 model-settings.js 求值末尾装配）——
// 本模块是设置覆盖层的 OAuth 子面板：需要面板 owner 的保存 / 目录刷新 / 表单同步
// 入口、设置态读取（getSettingsEditing / getSettingsData / isCodexConnectionView）
// 与 OpenCode 基址常量。两者同属一个覆盖层、互相调用，依赖方向仍固定为单向：
// 覆盖层由面板 owner（model-settings）装配，子面板不反向 import 面板，需要的面板
// 能力只经本宿主面注入——这样依赖方向可读，也不靠模块环内的延迟求值维持可用性。
// 注意：真实 ESM 图里同一文件只有一个 URL，环不会复制模块实例；早期「环会产生两份
// 实例」的说法来自旧 unique-query 装载器（环内换 URL 求值），不是模块语义。
let overlayHost = null;

export function configureOAuthFlowHost(host) {
  overlayHost = host;
}

function oauthFlowHost() {
  if (!overlayHost) {
    throw new Error('[oauth-flow] 设置覆盖层宿主未装配（应由 model-settings 装载时注入）');
  }
  return overlayHost;
}

function checkOAuthProxy(isZh) {
  // 登录轮询进行中由 pollOAuthLogin 独占状态区（慢返回的代理检查不覆盖设备码/授权链接）
  if (_oauthPollTimer) return;
  fetch('/protoclaw/oauth/codex/defaults')
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.proxyConfigured) {
        let display = document.getElementById('oauth-status-display');
        if (display) {
          display.innerHTML = '<div style="color:#e8a847;font-size:12px;padding:4px 0;">'
            + (isZh
              ? '⚠ 未检测到代理 (HTTPS_PROXY)。OpenAI 登录请求可能被地区限制拦截，请确保已设置环境变量并重启服务'
              : '⚠ No proxy (HTTPS_PROXY) detected. OpenAI login requests may be blocked by region restrictions. Ensure the env var is set and restart the server')
            + '</div>';
        }
      }
    })
    .catch(e => console.warn(e));
}

function renderOAuthLoginArea(preset, isZh) {
  let providerName = preset.providerName || '';
  return [
    '<div id="oauth-status-display" class="oauth-status-text" style="padding:2px 0;"></div>',
    '<div class="oauth-action-row">',
    '<button class="settings-btn settings-btn-primary" type="button" data-action="oauthFlow.startLogin" data-mode="browser">'
      + (isZh ? '浏览器授权登录' : 'Login in Browser') + '</button>',
    '<button class="settings-btn settings-btn-secondary" type="button" data-action="oauthFlow.startLogin" data-mode="device">'
      + (isZh ? '设备码登录' : 'Device Code Login') + '</button>',
    providerName
      ? '<button class="settings-btn settings-btn-secondary" type="button" data-action="oauthFlow.logout">'
        + (isZh ? '登出' : 'Logout') + '</button>'
      : '<div style="font-size:11px;color:var(--text-secondary);">' + (isZh ? '预设尚未保存，点击登录时会自动保存' : 'Preset not saved yet — it will be saved automatically on login') + '</div>',
    '</div>',
  ].join('');
}

export function onProtocolChange() {
  let select = document.getElementById('settings-preset-provider');
  if (!select) return;
  let val = select.value;
  let apiKeySection = document.getElementById('api-key-section');
  let oauthSection = document.getElementById('oauth-section');
  let openCodeSection = document.getElementById('opencode-section');
  let baseUrlInput = document.getElementById('settings-preset-baseurl');
  let isZh = getCurrentLanguage() === 'zh';

  oauthFlowHost().onProviderChangeUpdateThinking();

  if (val === 'openai-oauth') {
    if (apiKeySection) apiKeySection.style.display = 'none';
    if (oauthSection) oauthSection.style.display = '';
    if (openCodeSection) openCodeSection.style.display = 'none';
    // Auto-fill Codex base URL if empty or still default anthropic placeholder
    if (baseUrlInput && (!baseUrlInput.value || baseUrlInput.value.indexOf('bigmodel') >= 0)) {
      baseUrlInput.value = 'https://chatgpt.com/backend-api/codex';
    }
    // Auto-fill client_id default
    let cidInput = document.getElementById('settings-preset-clientid');
    if (cidInput && !cidInput.value) cidInput.value = 'app_EMoamEEZ73f0CkXaXp7hrann';
    // Suggest a preset name so auto-save on login doesn't fall back to "Preset N"
    let nameInput = document.getElementById('settings-preset-name');
    if (nameInput && !nameInput.value.trim()) nameInput.value = 'OpenAI Codex';
    // Check proxy status and warn if not configured
    checkOAuthProxy(isZh);
    // Load OAuth status
    refreshOAuthStatus();
  } else if (val === 'opencode') {
    if (apiKeySection) apiKeySection.style.display = '';
    if (oauthSection) oauthSection.style.display = 'none';
    if (openCodeSection) openCodeSection.style.display = '';
    if (baseUrlInput) {
      const tier = document.getElementById('settings-preset-opencode-tier')?.value;
      baseUrlInput.value = tier === 'go' ? oauthFlowHost().openCodeGoBaseUrl : oauthFlowHost().openCodeZenBaseUrl;
    }
  } else {
    if (apiKeySection) apiKeySection.style.display = '';
    if (oauthSection) oauthSection.style.display = 'none';
    if (openCodeSection) openCodeSection.style.display = 'none';
    // Clear Codex base URL if it was auto-filled
    if (baseUrlInput && baseUrlInput.value === 'https://chatgpt.com/backend-api/codex') {
      baseUrlInput.value = '';
    }
    // Clear an OpenCode gateway URL if it was auto-filled.
    if (baseUrlInput && (baseUrlInput.value === oauthFlowHost().openCodeZenBaseUrl || baseUrlInput.value === oauthFlowHost().openCodeGoBaseUrl)) {
      baseUrlInput.value = '';
    }
  }
  oauthFlowHost().syncBaseEndpointBadge();
};

function getEditingProviderName() {
  let editing = oauthFlowHost().getSettingsEditing();
  let presets = oauthFlowHost().getSettingsData()?.presets || [];
  if (editing === null) {
    // 连接视图兜底：找第一个带 providerName 的 codex OAuth 预设；都没有时
    // 落到归类名 'OpenAI OAuth'（编辑表单路径正常都会先保存预设再登录）
    return presets.find((preset) => preset.authType === 'oauth-codex' && preset.providerName)?.providerName || 'OpenAI OAuth';
  }
  return presets[editing]?.providerName || '';
}

// ── OpenCode model helpers ─────────────────────────────────────

/**
 * Client-side mirror of server/zen-helpers.js resolveZenModelProtocol.
 * Zen and Go expose the same protocol surfaces.
 */
function resolveOpenCodeProtocolClient(modelId) {
  var id = (typeof modelId === 'string' ? modelId : '').trim().toLowerCase();
  if (!id) return { protocol: 'openai', apiSurface: 'chat' };
  if (id.startsWith('gpt-') || id.startsWith('grok-')) return { protocol: 'openai', apiSurface: 'responses' };
  if (id.startsWith('claude-')) return { protocol: 'anthropic', apiSurface: 'chat' };
  return { protocol: 'openai', apiSurface: 'chat' };
}

// OpenCode 模型列表的最近一次拉取结果（本模块自用，无外部读方）
let openCodeModelsCache = null;

export function onOpenCodeTierChange() {
  var tier = document.getElementById('settings-preset-opencode-tier')?.value;
  var baseUrlInput = document.getElementById('settings-preset-baseurl');
  if (baseUrlInput) baseUrlInput.value = tier === 'go' ? oauthFlowHost().openCodeGoBaseUrl : oauthFlowHost().openCodeZenBaseUrl;
  oauthFlowHost().syncBaseEndpointBadge();
  var select = document.getElementById('settings-preset-opencode-model');
  if (select) select.innerHTML = '<option value="">' + (getCurrentLanguage() === 'zh' ? '— 点击加载模型列表 —' : '— Click Load Models —') + '</option>';
};

export function fetchOpenCodeModels() {
  var apiKeyInput = document.getElementById('settings-preset-apikey');
  var apiKey = apiKeyInput ? apiKeyInput.value.trim() : '';
  var tier = document.getElementById('settings-preset-opencode-tier')?.value === 'go' ? 'go' : 'zen';
  var isZh = getCurrentLanguage() === 'zh';
  var select = document.getElementById('settings-preset-opencode-model');
  if (!select) return;
  if (!apiKey) {
    select.innerHTML = '<option value="">' + (isZh ? '请先输入 API Key' : 'Enter API Key first') + '</option>';
    return;
  }
  select.innerHTML = '<option value="">' + (isZh ? '加载中...' : 'Loading...') + '</option>';
  select.disabled = true;
  fetch('/protoclaw/opencode/models', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey: apiKey, tier: tier }),
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      select.disabled = false;
      if (data.error) {
        select.innerHTML = '<option value="">' + escapeHtml(isZh ? '加载失败: ' + data.error : 'Failed: ' + data.error) + '</option>';
        return;
      }
      var models = Array.isArray(data.models) ? data.models : [];
      if (!models.length) {
        select.innerHTML = '<option value="">' + (isZh ? '无可用模型' : 'No models available') + '</option>';
        return;
      }
      var currentModel = document.getElementById('settings-preset-model');
      var currentVal = currentModel ? currentModel.value.trim() : '';
      var html = '<option value="">' + (isZh ? '— 选择模型 —' : '— Select model —') + '</option>';
      for (var i = 0; i < models.length; i++) {
        var m = models[i];
        var sel = (m.id === currentVal) ? ' selected' : '';
        html += '<option value="' + escapeHtml(m.id) + '"' + sel + '>'
          + escapeHtml(m.id)
          + ' (' + m.protocol + (m.apiSurface ? '/' + m.apiSurface : '') + ')'
          + '</option>';
      }
      select.innerHTML = html;
      openCodeModelsCache = models;
    })
    .catch(function() {
      select.disabled = false;
      select.innerHTML = '<option value="">' + escapeHtml(isZh ? '网络错误' : 'Network error') + '</option>';
    });
};

export function onOpenCodeModelSelect() {
  var select = document.getElementById('settings-preset-opencode-model');
  if (!select) return;
  var modelId = select.value;
  if (!modelId) return;
  var modelInput = document.getElementById('settings-preset-model');
  if (modelInput) modelInput.value = modelId;
  oauthFlowHost().syncBaseEndpointBadge();
  var nameInput = document.getElementById('settings-preset-name');
  if (nameInput && !nameInput.value.trim()) {
    var tier = document.getElementById('settings-preset-opencode-tier')?.value === 'go' ? 'Go' : 'Zen';
    nameInput.value = 'OpenCode ' + tier + ' ' + modelId;
  }
};

// The OAuth token is stored server-side under the provider name assigned when
// the preset is saved. Login is only consistent if the saved provider matches
// the current form (auth mode, baseUrl, clientId), so detect mismatches.
function oauthProviderNeedsSave() {
  let idx = oauthFlowHost().getSettingsEditing();
  if (idx === null) return false;
  let saved = (oauthFlowHost().getSettingsData()?.presets || [])[idx];
  if (!saved) return false;
  if (!saved.providerName || saved.authType !== 'oauth-codex') return true;
  let baseUrlInput = document.getElementById('settings-preset-baseurl');
  let cidInput = document.getElementById('settings-preset-clientid');
  if (baseUrlInput && (baseUrlInput.value || '').trim() !== (saved.baseUrl || '')) return true;
  if (cidInput && (cidInput.value || '').trim() !== (saved.clientId || '')) return true;
  return false;
}

export async function startOAuthLogin(mode) {
  let isZh = getCurrentLanguage() === 'zh';
  let loginMode = mode === 'device' ? 'device' : 'browser';
  let idx = oauthFlowHost().getSettingsEditing();

  if (idx === null) {
    // 登录子页（账号配置页）：添加新账号让服务端生成槽位（'__new__'），不再
    // 复用既有 preset 的 providerName —— 那会把新账号 token 写进旧槽位；
    // 重新登录显式传既有槽位名，token 覆盖写入原槽位，displayName 与
    // active 指针不变（服务端 registerCodexAccount 幂等跳过）。
    const target = oauthFlowHost().getCodexLoginTarget?.() || {};
    const providerName = target.providerName || '__new__';
    fetch('/protoclaw/oauth/codex/defaults').then((response) => response.json()).then((defaults) => {
      const launchLogin = () => fetch('/protoclaw/oauth/codex/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerName: providerName, clientId: defaults.defaultClientId, mode: loginMode }),
      }).then((response) => response.json()).then((data) => {
        // Browser mode: the server opens the system default browser itself
        // (the desktop webview cannot pop one); just poll for completion.
        pollOAuthLogin(data.sessionId);
      }).catch((error) => {
        const display = document.getElementById('oauth-status-display');
        if (display) display.textContent = error.message || String(error);
      });
      launchLogin();
    }).catch((error) => {
      const display = document.getElementById('oauth-status-display');
      if (display) display.textContent = error.message || String(error);
    });
    return;
  }

  // 编辑表单路径（存量单 preset 语义）：登录写进该 preset 声明的 providerName
  let providerName = getEditingProviderName();

  if (oauthProviderNeedsSave()) {
    let display = document.getElementById('oauth-status-display');
    if (display) display.innerHTML = '<span class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '正在保存预设...' : 'Saving preset...') + '</span>';
    // Auto-save (keeping the edit form open) so the server assigns the
    // providerName the login token will be stored under.
    providerName = await oauthFlowHost().saveSettingsPreset(idx, { keepEditing: true });
    if (!providerName) return;
  }

  let cidInput = document.getElementById('settings-preset-clientid');
  let clientId = cidInput ? cidInput.value.trim() : '';

  let display = document.getElementById('oauth-status-display');

  // Browser mode is opened by the server in the system default browser —
  // no client-side window.open (blocked inside the desktop webview, and
  // popup blockers complicate the plain browser case).
  if (loginMode === 'browser') {
    if (display) display.innerHTML = '<span class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '正在打开系统默认浏览器...' : 'Opening the system default browser...') + '</span>';
  } else {
    if (display) display.innerHTML = '<span class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '正在请求设备码...' : 'Requesting device code...') + '</span>';
  }

  fetch('/protoclaw/oauth/codex/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ providerName: providerName, clientId: clientId, mode: loginMode }),
  })
    .then(async function(r) {
      let data = await r.json().catch(function() { return {}; });
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
      return data;
    })
    .then(function(data) {
      if (data.error) throw new Error(data.error);
      pollOAuthLogin(data.sessionId);
    })
    .catch(function(err) {
      if (display) display.innerHTML = '<span class="oauth-status-text" style="color:#e57373;">' + escapeHtml(err.message) + '</span>';
    });
};

let _oauthPollTimer = null;

/**
 * 停止进行中的登录轮询。model-settings 在关闭面板 / 取消编辑 / 保存预设 /
 * 退出账号配置页时调用：只清本地定时器，服务端流程继续，状态以再次进入时
 * 的刷新为准（原 `_oauthPollTimer` 跨模块直写收敛为本模块唯一 owner + 该入口）。
 */
export function stopOAuthPolling() {
  if (_oauthPollTimer) { clearInterval(_oauthPollTimer); _oauthPollTimer = null; }
}

function pollOAuthLogin(sessionId) {
  if (_oauthPollTimer) clearInterval(_oauthPollTimer);
  let isZh = getCurrentLanguage() === 'zh';
  // 状态区每次渲染时重新查找：期间的整体重渲染（目录刷新等）不会让轮询写入失联节点
  let display = function() { return document.getElementById('oauth-status-display'); };

  let renderPending = function(sess) {
    let el = display();
    if (!el) return;
    let html;
    if (sess.mode === 'browser') {
      html = sess.authUrl
        ? '<div class="oauth-status-text" style="color:var(--text-secondary);">'
          + (isZh ? '等待浏览器完成授权…若未自动打开，' : 'Waiting for browser authorization… if it did not open, ')
          + '<a href="' + escapeHtml(sess.authUrl) + '" target="_blank">' + (isZh ? '点击此处打开' : 'open it here') + '</a>'
          + (isZh ? '（需在运行本服务的电脑上打开）' : ' (must be opened on the machine running this server)')
          + '</div>'
        : '<span class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '正在打开系统默认浏览器...' : 'Opening the system default browser...') + '</span>';
    } else {
      html = sess.userCode
        ? '<div class="oauth-code-row">'
          + '<div class="oauth-user-code">' + escapeHtml(sess.userCode) + '</div>'
          + '<button class="settings-btn settings-btn-secondary oauth-copy-btn" type="button" data-copy-code="' + escapeHtml(sess.userCode) + '" data-action="oauthFlow.copyUserCode" title="' + (isZh ? '复制设备码' : 'Copy device code') + '">' + (isZh ? '复制' : 'Copy') + '</button>'
          + '</div>'
          + '<div class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '在任意设备的浏览器打开 ' : 'Open ') + '<a href="' + escapeHtml(sess.verificationUrl) + '" target="_blank">' + escapeHtml(sess.verificationUrl) + '</a>' + (isZh ? ' 并输入上方代码，完成授权后自动继续（本机无需打开浏览器）' : ' on any device and enter the code; login continues automatically after approval') + '</div>'
        : '<span class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '正在请求设备码...' : 'Requesting device code...') + '</span>';
    }
    // Skip unchanged renders so the copy button keeps its "copied" feedback
    if (el && el.innerHTML !== html) el.innerHTML = html;
  };

  let poll = function() {
    fetch('/protoclaw/oauth/codex/status/' + sessionId)
      .then(function(r) {
        if (!r.ok) throw new Error('Session not found');
        return r.json();
      })
      .then(function(sess) {
        if (sess.status === 'pending' || sess.status === 'initiating') {
          renderPending(sess);
        } else if (sess.status === 'approved') {
          if (_oauthPollTimer) { clearInterval(_oauthPollTimer); _oauthPollTimer = null; }
          // 新凭证落盘：账号列表与 / 该账号用量快照过期，回到列表页时静默重拉
          invalidateCodexAccounts(sess.providerName || '');
          let el = display();
          if (el) el.innerHTML = '<span class="oauth-status-text" style="color:#81c784;">✓ ' + (isZh ? '登录成功！令牌已保存，即将返回账号列表…' : 'Login successful! Token saved. Returning to the account list…') + '</span>';
          // 短暂展示成功反馈后回到账号列表页；目录刷新放在返回之后 —— 它触发
          // 的整体重渲染会重建状态面板，先刷会清掉成功文案。编辑表单路径
          // （无登录子页）exitCodexLoginPage 是 no-op，行为与原先一致
          setTimeout(function() {
            const host = oauthFlowHost();
            if (host.exitCodexLoginPage) host.exitCodexLoginPage();
            host.refreshModelCatalog('codex');
          }, 900);
        } else if (sess.status === 'expired') {
          if (_oauthPollTimer) { clearInterval(_oauthPollTimer); _oauthPollTimer = null; }
          let el = display();
          if (el) el.innerHTML = '<span class="oauth-status-text" style="color:#e57373;">' + (isZh ? '登录已过期，请重试' : 'Login expired. Please try again.') + '</span>';
        } else if (sess.status === 'error') {
          if (_oauthPollTimer) { clearInterval(_oauthPollTimer); _oauthPollTimer = null; }
          let el = display();
          if (el) el.innerHTML = '<span class="oauth-status-text" style="color:#e57373;">' + escapeHtml(sess.errorMessage || 'Login failed') + '</span>';
        }
      })
      .catch(function(err) {
        // A status read can fail transiently while the background OAuth flow is
        // still healthy. Keep polling instead of abandoning an approved login.
        let el = display();
        if (el) {
          el.innerHTML = '<span class="oauth-status-text" style="color:#ffb74d;">'
            + escapeHtml(isZh ? '状态读取失败，正在重试…' : 'Status check failed, retrying…')
            + '<br><small>' + escapeHtml(err && err.message ? err.message : String(err)) + '</small></span>';
        }
      });
  };

  poll();
  _oauthPollTimer = setInterval(poll, 3000);
}

async function copyOAuthUserCode(btn) {
  let code = btn?.dataset?.copyCode || '';
  if (!code) return;
  let isZh = getCurrentLanguage() === 'zh';
  let ok = false;
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(code); ok = true; } catch (e) { ok = false; }
  }
  if (!ok) {
    // Fallback for non-secure contexts (e.g. accessing the UI via a LAN IP)
    try {
      let ta = document.createElement('textarea');
      ta.value = code;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand('copy');
      document.body.removeChild(ta);
    } catch (e) { ok = false; }
  }
  let label = btn.textContent;
  btn.textContent = ok ? (isZh ? '已复制' : 'Copied') : (isZh ? '复制失败' : 'Copy failed');
  if (btn._copyTimer) clearTimeout(btn._copyTimer);
  btn._copyTimer = setTimeout(function() { btn.textContent = label; }, 1500);
}

function logoutOAuth() {
  let providerName = getEditingProviderName();
  if (!providerName) return;
  fetch('/protoclaw/oauth/codex/tokens/' + encodeURIComponent(providerName), { method: 'DELETE' })
    .then(function() { invalidateCodexAccounts(providerName); refreshOAuthStatus(); });
}

function refreshOAuthStatus() {
  // While a device-code login poll is running, it owns the status display
  if (_oauthPollTimer) return;
  // Codex 连接视图（账号列表页）：状态呈现完全由账号列表承载；编辑表单路径
  // （settingsEditing 非 null）保持单 preset 的状态查询语义
  if (oauthFlowHost().isCodexConnectionView()) {
    renderCodexAccountsList();
    return;
  }
  let providerName = getEditingProviderName();
  if (!providerName) return;
  let isZh = getCurrentLanguage() === 'zh';

  fetch('/protoclaw/oauth/codex/tokens/' + encodeURIComponent(providerName))
    .then(function(r) { return r.json(); })
    .then(function(status) {
      let display = document.getElementById('oauth-status-display');
      if (!display) return;
      if (status.loggedIn) {
        let expiryStr = status.expiresAt ? new Date(status.expiresAt).toLocaleString() : '';
        let color = status.isExpiring ? '#ffb74d' : '#81c784';
        let icon = status.isExpiring ? '⚠' : '✓';
        let label = status.isExpiring ? (isZh ? '即将过期' : 'Expiring soon') : (isZh ? '已登录' : 'Logged in');
        display.innerHTML = '<span class="oauth-status-text" style="color:' + color + ';">' + icon + ' ' + label
          + (expiryStr ? ' · ' + (isZh ? '过期: ' : 'Expires: ') + escapeHtml(expiryStr) : '') + '</span>';
      } else {
        display.innerHTML = '<span class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '未登录' : 'Not logged in') + '</span>';
      }
    })
    .catch(function() {
      let display = document.getElementById('oauth-status-display');
      if (display) display.innerHTML = '<span class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '未登录' : 'Not logged in') + '</span>';
    });
}

// ── Codex multi-account list (connection view) ─────────────────────
//
// 账号行复用 settings-preset-card 配方，整卡即主操作：有凭证且非当前 →
// 点击设为当前；无凭证 → 点击进重新登录子页；当前账号无整卡动作。行内
// 操作（重新登录/重命名/登出）经 data-provider 寻址，悬停才显现（与会话
// 列表项同一节奏，见 components.css 的 .oauth-accounts-list 注释）；全局
// 切换由服务端 activate 端点 + refresh-credentials 广播完成（无客户端
// 热重载逻辑）。

// 渲染状态：账号列表与各账号用量都保存在模块内快照里。设置弹窗的重绘（目录
// 刷新前后各一次 renderSettingsOverlay、激活/改名后的刷新）会重建 DOM，但直接按
// 快照渲染即可，不会把列表清空成「正在加载」再重拉；只有快照的数据签名变化才重写
// 列表 HTML，用量到达/变化时只就地替换该账号的用量块与套餐文字。

const CODEX_ACCOUNTS_STALE_MS = 5000;
const CODEX_USAGE_TTL_MS = 60 * 1000;
const CODEX_USAGE_RETRY_COOLDOWN_MS = 15 * 1000;

const codexAccountsState = {
  loaded: false,
  loading: false,
  error: '',
  accounts: [],
  activeProvider: '',
  at: 0,
};
let codexAccountsInFlight = null;

// providerName -> { status: 'loading' | 'ok' | 'error', data, at }
const codexUsageState = new Map();
const codexUsageInFlight = new Map();

function ensureCodexAccountsLoaded() {
  if (codexAccountsInFlight) return codexAccountsInFlight;
  codexAccountsState.loading = true;
  codexAccountsState.error = '';
  let promise = fetch('/protoclaw/oauth/codex/accounts')
    .then(async function(r) {
      let data = await r.json().catch(function() { return {}; });
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
      return data;
    })
    .then(function(data) {
      let accounts = Array.isArray(data.accounts) ? data.accounts : [];
      codexAccountsState.loaded = true;
      codexAccountsState.error = '';
      codexAccountsState.accounts = accounts;
      codexAccountsState.activeProvider = data.activeProvider || '';
      codexAccountsState.at = Date.now();
      // 账号被移除或失去 token 后，其用量缓存不再有意义
      let valid = new Set(accounts.filter(function(a) { return a.hasToken; }).map(function(a) { return a.providerName; }));
      codexUsageState.forEach(function(_value, key) {
        if (!valid.has(key)) codexUsageState.delete(key);
      });
    })
    .catch(function(error) {
      codexAccountsState.error = error?.message || 'load failed';
      codexAccountsState.at = Date.now();
    })
    .finally(function() {
      codexAccountsState.loading = false;
      codexAccountsInFlight = null;
      renderCodexAccountsList();
    });
  codexAccountsInFlight = promise;
  return promise;
}

/** 凭证发生变化（登录完成 / 单预设登出）时标记账号快照过期；重新渲染会静默重拉。 */
function invalidateCodexAccounts(providerName) {
  codexAccountsState.at = 0;
  if (providerName) codexUsageState.delete(providerName);
}

/** 手动刷新：立即重拉账号列表，并强制刷新所有有 token 账号的用量。 */
function refreshCodexAccounts() {
  return ensureCodexAccountsLoaded().then(function() {
    codexAccountsState.accounts.forEach(function(a) {
      if (a.hasToken) ensureCodexUsage(a.providerName, { force: true });
    });
    return codexAccountsState;
  });
}

function codexAccountsSignature(accounts, isZh) {
  return JSON.stringify({
    isZh: isZh,
    accounts: accounts.map(function(a) {
      return [
        a.providerName,
        a.displayName || '',
        a.hasToken === true,
        a.active === true,
        a.status && a.status.loggedIn === true,
        a.status && a.status.isExpiring === true,
        a.status && a.status.expiresAt ? a.status.expiresAt : '',
      ];
    }),
  });
}

function renderCodexAccountsList() {
  let container = document.getElementById('codex-accounts-list');
  if (!container) return;
  let isZh = getCurrentLanguage() === 'zh';
  if (!codexAccountsState.loaded) {
    let loading = codexAccountsState.loading;
    let retryDue = !loading && (!codexAccountsState.at || Date.now() - codexAccountsState.at >= CODEX_ACCOUNTS_STALE_MS);
    container.innerHTML = loading || !codexAccountsState.error
      ? '<div class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '正在加载账号…' : 'Loading accounts…') + '</div>'
      : '<div class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '账号列表加载失败' : 'Failed to load accounts') + '</div>';
    container.dataset.codexSig = '';
    if (retryDue) ensureCodexAccountsLoaded();
    return;
  }
  let accounts = codexAccountsState.accounts;
  let sig = codexAccountsSignature(accounts, isZh);
  if (container.dataset.codexSig !== sig) {
    container.innerHTML = accounts.length
      ? accounts.map(function(a) { return codexAccountRowHtml(a, isZh); }).join('')
      : '<div class="oauth-status-text" style="color:var(--text-secondary);">' + (isZh ? '尚无账号，点击上方按钮添加' : 'No accounts yet; use the buttons above to add one') + '</div>';
    container.dataset.codexSig = sig;
  }
  // 用量单独按账号查询、逐个填充：上游额度接口较慢或不可用时不影响账号行本身。
  accounts.forEach(function(a) {
    if (a.hasToken) ensureCodexUsage(a.providerName);
  });
  if (Date.now() - codexAccountsState.at > CODEX_ACCOUNTS_STALE_MS) {
    ensureCodexAccountsLoaded();
  }
}

function codexAccountStatusText(a, isZh) {
  if (!a.hasToken) return isZh ? '未登录' : 'Not logged in';
  if (a.status && a.status.loggedIn) {
    return a.status.isExpiring ? (isZh ? '即将过期' : 'Expiring soon') : (isZh ? '已登录' : 'Logged in');
  }
  return isZh ? '已过期' : 'Expired';
}

function codexAccountRowHtml(a, isZh) {
  let providerName = a.providerName;
  let providerAttr = escapeHtml(providerName);
  let nameAttr = escapeHtml(a.displayName || '');
  let statusLabel = codexAccountStatusText(a, isZh);
  let expiry = a.status && a.status.expiresAt ? new Date(a.status.expiresAt).toLocaleString() : '';
  let meta = statusLabel;
  if (a.hasToken && expiry) {
    meta += ' · ' + (a.status && a.status.loggedIn ? (isZh ? '有效期至 ' : 'Valid until ') : '') + expiry;
  }
  // 整卡主操作：非当前账号可点——有凭证 = 设为当前，无凭证 = 进重新登录
  // 子页；当前账号无整卡动作（操作走行内按钮）。data-key-activate 让聚焦
  // 卡片的 Enter/Space 走同一动作；行内按钮的按键由分发器按 target 归属
  // 判定，不会被卡片 keydown 吞掉。
  let cardAction = a.active ? '' : (a.hasToken ? 'oauthFlow.activateAccount' : 'oauthFlow.reloginAccount');
  let cardAttrs = cardAction
    ? ' role="button" tabindex="0" data-event="click keydown" data-key-activate'
      + ' data-provider="' + providerAttr + '" data-name="' + nameAttr + '" data-action="' + cardAction + '"'
    : '';
  let actions = ''
    + '<button class="settings-btn settings-btn-secondary" type="button" data-provider="' + providerAttr + '" data-name="' + nameAttr + '" data-action="oauthFlow.reloginAccount">' + (isZh ? '重新登录' : 'Re-login') + '</button>'
    + '<button class="settings-btn settings-btn-secondary" type="button" data-provider="' + providerAttr + '" data-name="' + nameAttr + '" data-action="oauthFlow.renameAccount">' + (isZh ? '重命名' : 'Rename') + '</button>'
    + '<button class="settings-btn settings-btn-secondary settings-btn-quiet" type="button" data-provider="' + providerAttr + '" data-action="oauthFlow.logoutAccount">' + (isZh ? '登出' : 'Logout') + '</button>';
  let usageState = a.hasToken ? codexUsageState.get(providerName) : null;
  let usageData = usageState && usageState.status === 'ok' ? usageState.data : null;
  return '<div class="settings-preset-card oauth-account-row codex-account-card' + (a.active ? ' active' : '') + '"' + cardAttrs + '>'
    + '<div class="settings-preset-dot"></div>'
    + '<div class="settings-preset-info">'
    + '<div class="codex-account-head">'
    + '<div class="codex-account-name">' + escapeHtml(a.displayName || providerName)
    + (a.active ? '<span class="codex-current-tag">' + (isZh ? '当前' : 'Active') + '</span>' : '') + '</div>'
    + (a.hasToken ? '<span class="codex-account-plan" data-usage-plan="' + providerAttr + '">' + escapeHtml(codexUsagePlanText(usageData, isZh)) + '</span>' : '')
    + '</div>'
    + '<div class="codex-account-meta">' + escapeHtml(meta) + '</div>'
    + (a.hasToken ? '<div class="codex-usage" data-usage-provider="' + providerAttr + '">' + codexUsageSlotHtml(usageState, isZh, providerName) + '</div>' : '')
    + '</div>'
    + '<div class="settings-preset-actions">' + actions + '</div>'
    + '</div>';
}

// ── Codex account usage (rate limits) ─────────────────────────────
//
// 额度数据经 /protoclaw/oauth/codex/accounts/:providerName/usage 从 ChatGPT
// 后端 /wham/usage 取得（字段与窗口口径见 server/codex-usage.js）。每个账号的
// 状态存在 codexUsageState 里：到期静默刷新，DOM 只更新该账号的套餐文字与用量块，
// 不重建整张列表。

function codexPlanLabel(planType) {
  return String(planType || '')
    .split('_')
    .filter(Boolean)
    .map(function(part) { return part.charAt(0).toUpperCase() + part.slice(1); })
    .join(' ');
}

function codexUsagePlanText(usage, isZh) {
  if (!usage || typeof usage !== 'object') return '';
  let parts = [];
  if (usage.planType) parts.push(codexPlanLabel(usage.planType) + (isZh ? ' 方案' : ' plan'));
  if (usage.resetCredits && usage.resetCredits.availableCount > 0) {
    let count = usage.resetCredits.availableCount;
    parts.push(isZh ? '重置券 ' + count + ' 张' : count + ' reset credit' + (count === 1 ? '' : 's'));
  }
  if (usage.credits && usage.credits.unlimited) {
    parts.push(isZh ? '额度无限' : 'Unlimited credits');
  } else if (usage.credits && usage.credits.hasCredits && usage.credits.balance) {
    parts.push(isZh ? '余额 ' + usage.credits.balance : 'Balance ' + usage.credits.balance);
  }
  return parts.join(' · ');
}

// 窗口标签对齐 codex TUI 的 get_limits_duration：按近似时长归类（5h / daily /
// weekly / monthly / annual），不认识的时长按整小时 / 分钟显示。
function codexWindowLabel(seconds, isZh) {
  let s = Number(seconds);
  if (!Number.isFinite(s) || s <= 0) return isZh ? '窗口' : 'Window';
  let hour = 3600, day = 86400;
  let approx = function(target) { return Math.abs(s - target) <= Math.max(300, target * 0.05); };
  if (approx(5 * hour)) return isZh ? '5 小时' : '5h';
  if (approx(day)) return isZh ? '每日' : 'Daily';
  if (approx(7 * day)) return isZh ? '每周' : 'Weekly';
  if (approx(30 * day)) return isZh ? '每月' : 'Monthly';
  if (approx(365 * day)) return isZh ? '每年' : 'Annual';
  if (s % hour === 0) return Math.round(s / hour) + (isZh ? ' 小时' : 'h');
  if (s % 60 === 0) return Math.round(s / 60) + (isZh ? ' 分钟' : 'm');
  return isZh ? '窗口' : 'Window';
}

function formatCodexResetAt(resetAt, isZh) {
  let n = Number(resetAt);
  if (!Number.isFinite(n) || n <= 0) return '';
  let date = new Date(n * 1000);
  let now = new Date();
  let dayStart = function(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
  let dayDiff = Math.round((dayStart(date) - dayStart(now)) / 86400000);
  let pad = function(v) { return String(v).padStart(2, '0'); };
  let time = pad(date.getHours()) + ':' + pad(date.getMinutes());
  let text = dayDiff === 0
    ? (isZh ? '今天 ' : 'today ') + time
    : dayDiff === 1
      ? (isZh ? '明天 ' : 'tomorrow ') + time
      : (date.getMonth() + 1) + '/' + date.getDate() + ' ' + time;
  return isZh ? text + ' 重置' : 'resets ' + text;
}

function codexUsageRowHtml(win, isZh) {
  let pct = Math.max(0, Math.min(100, Number(win.usedPercent) || 0));
  return '<div class="codex-usage-row">'
    + '<span class="codex-usage-label">' + escapeHtml(codexWindowLabel(win.windowSeconds, isZh)) + '</span>'
    + '<span class="codex-usage-track"><i style="width:' + pct.toFixed(1) + '%;"></i></span>'
    + '<span class="codex-usage-val">' + escapeHtml(String(Math.round(pct))) + '%</span>'
    + '<span class="codex-usage-reset">' + escapeHtml(formatCodexResetAt(win.resetAt, isZh)) + '</span>'
    + '</div>';
}

function codexUsageSlotHtml(entry, isZh, providerName) {
  if (!entry || entry.status === 'loading') {
    return '<div class="codex-usage-skeleton"><span></span><span></span></div>';
  }
  if (entry.status === 'error') {
    return '<div class="codex-usage-error"><span>' + (isZh ? '暂时无法获取用量' : 'Usage unavailable') + '</span>'
      + '<button class="codex-usage-link" type="button" data-provider="' + escapeHtml(providerName || '')
      + '" data-action="oauthFlow.retryUsage">' + (isZh ? '重试' : 'Retry') + '</button></div>';
  }
  let usage = entry.data;
  let rl = usage && usage.rateLimit && typeof usage.rateLimit === 'object' ? usage.rateLimit : null;
  let windows = [];
  if (rl) {
    if (rl.primary) windows.push(rl.primary);
    if (rl.secondary) windows.push(rl.secondary);
  }
  if (!windows.length) {
    return '<div class="codex-usage-note">' + (isZh ? '暂无用量数据' : 'No usage data') + '</div>';
  }
  return '<div class="codex-usage-bars">' + windows.map(function(win) { return codexUsageRowHtml(win, isZh); }).join('') + '</div>';
}

function patchCodexUsageDom(providerName) {
  let list = document.getElementById('codex-accounts-list');
  if (!list || typeof list.querySelectorAll !== 'function') return;
  let isZh = getCurrentLanguage() === 'zh';
  let entry = codexUsageState.get(providerName);
  let usageData = entry && entry.status === 'ok' ? entry.data : null;
  let planNodes = list.querySelectorAll('[data-usage-plan]');
  for (let i = 0; i < planNodes.length; i++) {
    if (planNodes[i].getAttribute('data-usage-plan') === providerName) {
      planNodes[i].textContent = codexUsagePlanText(usageData, isZh);
    }
  }
  let slots = list.querySelectorAll('[data-usage-provider]');
  for (let i = 0; i < slots.length; i++) {
    if (slots[i].getAttribute('data-usage-provider') === providerName) {
      slots[i].innerHTML = codexUsageSlotHtml(entry, isZh, providerName);
    }
  }
}

function ensureCodexUsage(providerName, options) {
  let force = options && options.force === true;
  let entry = codexUsageState.get(providerName);
  let now = Date.now();
  if (codexUsageInFlight.has(providerName)) return codexUsageInFlight.get(providerName);
  if (!force) {
    if (entry && entry.status === 'ok' && now - entry.at < CODEX_USAGE_TTL_MS) return null;
    if (entry && entry.status === 'error' && now - entry.at < CODEX_USAGE_RETRY_COOLDOWN_MS) return null;
  }
  if (!entry || entry.status !== 'ok') {
    // 首次加载显示骨架；已有数据时静默刷新，不覆盖当前可见内容
    codexUsageState.set(providerName, { status: 'loading', data: null, at: 0 });
    patchCodexUsageDom(providerName);
  }
  let promise = fetch('/protoclaw/oauth/codex/accounts/' + encodeURIComponent(providerName) + '/usage')
    .then(async function(r) {
      let data = await r.json().catch(function() { return {}; });
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
      return data;
    })
    .then(function(data) {
      if (!codexAccountsState.accounts.some(function(a) { return a.hasToken && a.providerName === providerName; })) return;
      codexUsageState.set(providerName, { status: 'ok', data: data, at: Date.now() });
    })
    .catch(function() {
      if (!codexAccountsState.accounts.some(function(a) { return a.hasToken && a.providerName === providerName; })) return;
      let prev = codexUsageState.get(providerName);
      if (prev && prev.status === 'ok' && prev.data) {
        // 已有数据时刷新失败：保留旧数据，冷却后再试
        codexUsageState.set(providerName, { status: 'ok', data: prev.data, at: Date.now() });
      } else {
        codexUsageState.set(providerName, { status: 'error', data: null, at: Date.now() });
      }
    })
    .finally(function() {
      codexUsageInFlight.delete(providerName);
      patchCodexUsageDom(providerName);
    });
  codexUsageInFlight.set(providerName, promise);
  return promise;
}

function retryCodexUsage(providerName) {
  if (providerName) ensureCodexUsage(providerName, { force: true });
}

function activateCodexAccountBtn(btn) {
  let providerName = btn?.dataset?.provider;
  if (!providerName) return;
  let isZh = getCurrentLanguage() === 'zh';
  fetch('/protoclaw/oauth/codex/accounts/' + encodeURIComponent(providerName) + '/activate', { method: 'POST' })
    .then(async function(r) {
      let data = await r.json().catch(function() { return {}; });
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
      return data;
    })
    .then(function() {
      // 本地快照先切到新当前账号（列表签名变化只触发一次重渲染，用量缓存保留）；
      // 目录按既有路径重拉；运行中会话由服务端广播 refresh-credentials 自然重 resolve
      codexAccountsState.accounts = codexAccountsState.accounts.map(function(a) {
        return { ...a, active: a.providerName === providerName };
      });
      codexAccountsState.activeProvider = providerName;
      codexAccountsState.at = Date.now();
      renderCodexAccountsList();
      oauthFlowHost().refreshModelCatalog('codex');
    })
    .catch(function(err) {
      alert((isZh ? '切换失败: ' : 'Switch failed: ') + (err?.message || err));
    });
}

function renameCodexAccountBtn(btn) {
  let providerName = btn?.dataset?.provider;
  if (!providerName) return;
  let isZh = getCurrentLanguage() === 'zh';
  let next = prompt(isZh ? '账号显示名' : 'Account display name', btn?.dataset?.name || '');
  if (next === null) return;
  let trimmed = next.trim();
  if (!trimmed) return;
  fetch('/protoclaw/oauth/codex/accounts/' + encodeURIComponent(providerName), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ displayName: trimmed }),
  })
    .then(async function(r) {
      if (!r.ok) {
        let data = await r.json().catch(function() { return {}; });
        throw new Error(data.error || ('HTTP ' + r.status));
      }
      codexAccountsState.accounts = codexAccountsState.accounts.map(function(a) {
        return a.providerName === providerName ? { ...a, displayName: trimmed } : a;
      });
      renderCodexAccountsList();
    })
    .catch(function(err) {
      alert((isZh ? '重命名失败: ' : 'Rename failed: ') + (err?.message || err));
      renderCodexAccountsList();
    });
}

function logoutCodexAccountBtn(btn) {
  let providerName = btn?.dataset?.provider;
  if (!providerName) return;
  let isZh = getCurrentLanguage() === 'zh';
  fetch('/protoclaw/oauth/codex/accounts/' + encodeURIComponent(providerName), { method: 'DELETE' })
    .then(async function(r) {
      let data = await r.json().catch(function() { return {}; });
      if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
      return data;
    })
    .then(function(data) {
      // 登出后 active 自动回退（服务端响应给出）：本地快照同步移除该账号并更新
      // active 标记；其余账号与用量缓存保持，不重建整张列表
      let activeProvider = typeof data.activeProvider === 'string' ? data.activeProvider : '';
      codexAccountsState.accounts = codexAccountsState.accounts
        .filter(function(a) { return a.providerName !== providerName; })
        .map(function(a) { return { ...a, active: activeProvider !== '' && a.providerName === activeProvider }; });
      codexAccountsState.activeProvider = activeProvider;
      codexUsageState.delete(providerName);
      codexUsageInFlight.delete(providerName);
      codexAccountsState.at = Date.now();
      renderCodexAccountsList();
      oauthFlowHost().refreshModelCatalog('codex');
    })
    .catch(function(err) {
      alert((isZh ? '登出失败: ' : 'Logout failed: ') + (err?.message || err));
    });
}

// ── 导出面（model-settings 消费）─────────────────────────────────
export {
  checkOAuthProxy,
  renderOAuthLoginArea,
  resolveOpenCodeProtocolClient,
  refreshOAuthStatus,
  renderCodexAccountsList,
  invalidateCodexAccounts,
  refreshCodexAccounts,
};

// ── 事件接线（data-action="oauthFlow.*"）─────────────────────────

window.ClawFW.actions.registerMany({
  'oauthFlow.startLogin': (el) => startOAuthLogin(el.dataset.mode),
  'oauthFlow.logout': () => logoutOAuth(),
  'oauthFlow.copyUserCode': (el) => copyOAuthUserCode(el),
  'oauthFlow.activateAccount': (el) => activateCodexAccountBtn(el),
  'oauthFlow.reloginAccount': (el) => oauthFlowHost().openCodexLoginPage(el.dataset.provider, el.dataset.name),
  'oauthFlow.renameAccount': (el) => renameCodexAccountBtn(el),
  'oauthFlow.logoutAccount': (el) => logoutCodexAccountBtn(el),
  'oauthFlow.retryUsage': (el) => retryCodexUsage(el?.dataset?.provider || ''),
});
