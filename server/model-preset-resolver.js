/**
 * Shared model preset resolver for prebuilt agent runtimes.
 *
 * Reads the Claw user data presets.json and agent metadata.json to resolve a preset name
 * into an LLM instance via AgentDev's createLLM().
 */

import { join } from 'path';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { createLLM } from '@agentdevjs/llm';
import { buildCodexOAuthHeaders, DEFAULT_CLIENT_ID, DEFAULT_CODEX_BASE_URL, preflightRefreshTokens, readTokensSync, resolveAccessTokenSync } from './oauth-codex.js';
import { resolveOpenCodeBaseUrl } from './zen-helpers.js';
import { createRemoteMediaLLM } from './model-relay-media-adapter.js';
import { readRemoteModelConnection, REMOTE_MODEL_PROVIDER, MODEL_API_PATH } from './shared/model-relay-config.js';
import { resolveActiveCodexProviderName } from './codex-accounts.js';
import { MODEL_CONFIG_PATH, MODEL_PRESETS_PATH, MODEL_CONNECTIONS_PATH, AGENT_USER_CONFIG_PATH, DEFAULT_COMPRESS_RATIO } from './shared/constants.js';
import { normalizeProviderOptions, normalizeCodexProviderOptions } from './shared/provider-options.js';

/**
 * 目录功能引入 catalogProvider 标记之前创建的 OpenCode 存量 preset：providerName
 * 为官方模板名（'OpenCode Zen' / 'OpenCode Go'），凭证内联在 providers 数组且
 * 不随登录更新。前端 model-settings.js 的归类口径已将这类 preset 视为 OpenCode
 * 连接（凭证=登录凭证），resolver 与之对齐，避免 UI 显示已登录而运行时读旧 key。
 */
const OPENCODE_LEGACY_PROVIDER_NAMES = ['OpenCode Zen', 'OpenCode Go'];

/**
 * go tier 端点强制要求 x-opencode-session（缺失即 400 MissingSessionID），而
 * catalog preset 创建时 customHeaders 为空。运行时注入确定性 session id（per-preset
 * hash 派生，幂等、无写盘），保证路由亲和稳定；用户手工配置的同名 header 优先。
 */
export function ensureOpenCodeSessionHeader(customHeaders, presetName) {
  const list = Array.isArray(customHeaders)
    ? customHeaders.filter((h) => h && typeof h === 'object')
    : [];
  if (list.some((h) => String(h.key || '').toLowerCase() === 'x-opencode-session')) return list;
  const hex = createHash('sha256').update(`claw:opencode-session:${presetName}`).digest('hex');
  const value = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  return [...list, { key: 'x-opencode-session', value, valueMode: 'static' }];
}

/**
 * 全局默认模型的合成 preset 名。Claw user data default.json 的内联 defaultModel 没有
 * preset 身份；赋此名后，显示、切换、档位调整与普通 preset 走同一条链路，
 * 下游无需为"匿名模型"做任何特判。
 */
export const GLOBAL_DEFAULT_PRESET_NAME = '__default__';

function normalizeContextLength(value) {
  const length = Number(value);
  return Number.isFinite(length) && length > 0 ? length : null;
}

function normalizeCompressRatio(value) {
  const ratio = Number(value ?? NaN);
  return Number.isFinite(ratio) ? Math.max(1, Math.min(100, ratio)) : DEFAULT_COMPRESS_RATIO;
}

/** 仅将合法的预设级空闲超时和重试上限透传给框架。 */
function pickPresetCallPolicy(preset) {
  const fields = {};
  const timeoutMs = Number(preset?.timeoutMs);
  if (Number.isFinite(timeoutMs) && timeoutMs > 0) fields.timeoutMs = timeoutMs;
  const maxRetries = Number(preset?.maxRetries);
  if (Number.isFinite(maxRetries) && maxRetries >= 0) fields.maxRetries = Math.floor(maxRetries);
  return fields;
}

/**
 * Resolve a preset name to { llm, modelName }.
 * @param {string} presetName
 * @param {{ thinkingEffort?: string | null }} [overrides] - Runtime overrides for this resolution only; does not mutate Claw user data presets.json.
 * @param {{   configPath?: string, connectionsPath?: string, resolveAccessToken?: (providerName: string, clientId?: string) => string | null, resolveActiveProvider?: () => string | null }} [options]
 *   Test seam — production callers omit. configPath overrides Claw user data presets.json;
 *   resolveAccessToken replaces the OAuth token-store lookup; resolveActiveProvider
 *   replaces the codex account-book active-account lookup.
 * @returns {{ llm: import('@agentdevjs/llm').LLMClient, modelName: string, presetName: string, providerName: string, provider: string, protocol: string, apiSurface?: string, baseUrl: string } | null}
 */
export function resolveModelPresetLLM(presetName, overrides, options = {}) {
  return createResolvedLLM(resolveModelPresetConfig(presetName, overrides, options));
}

function createResolvedLLM(target) {
  if (!target) return null;
  const { config, meta, preset } = target;
  try {
    const native = createLLM(config);
    // 远程 Claw 预设显式启用媒体托管时，包装原生适配器在 chat() 内按需补传图片；
    // 未启用（默认）与其它预设沿用原调用链。
    const llm = preset?.catalogProvider === REMOTE_MODEL_PROVIDER && preset?.remoteMedia === true
      ? createRemoteMediaLLM(native, { baseUrl: config.baseUrl, apiKey: config.apiKey, vision: config.vision === true })
      : native;
    console.log(`[ModelPreset] Resolved preset "${meta.presetName}" => ${meta.modelName} (${meta.protocol}${meta.authType ? ' / OAuth' : ''})`);
    return { llm, ...meta };
  } catch (error) {
    console.warn(`[ModelPreset] Failed to create model for "${meta.presetName}":`, error.message);
    return null;
  }
}

export function readModelPresetData(configPath = MODEL_PRESETS_PATH) {
  if (!existsSync(configPath)) return {};
  return JSON.parse(readFileSync(configPath, 'utf8'));
}

// Private connection material for trusted host callers; never serialize this to a client.
export function resolveModelPresetConfig(presetName, overrides, options = {}) {
  if (!presetName) return null;
  try {
    const raw = options.presetData ?? readModelPresetData(options.configPath);
    const presets = Array.isArray(raw?.presets) ? raw.presets : [];
    const providers = Array.isArray(raw?.providers) ? raw.providers : [];
    const preset = presets.find((p) => p?.name === presetName);
    if (!preset) {
      console.warn(`[ModelPreset] Preset "${presetName}" not found in Claw user data presets.json`);
      return null;
    }
    const provider = providers.find((p) => p.name === preset.providerName);
    // 归一存量形态：无标记但 providerName 命中 OpenCode 官方模板名的 preset
    // 视为 opencode catalog 连接（凭证读 connections，tier 决定 baseUrl）。
    const catalogProvider = preset.catalogProvider === 'codex' || preset.catalogProvider === 'opencode'
      ? preset.catalogProvider
      : (preset.providerName && OPENCODE_LEGACY_PROVIDER_NAMES.includes(preset.providerName) ? 'opencode' : '');
    if (preset.catalogProvider === REMOTE_MODEL_PROVIDER) {
      const remote = readRemoteModelConnection(options.relayConfigPath);
      if (!remote.apiKey || !remote.origin || preset.remoteOrigin !== remote.origin || !preset.model) return null;
      const baseUrl = remote.origin + MODEL_API_PATH;
      const protocol = preset.protocol;
      // model 字段保存共享端的预设名（显示名），目录 ID 只用于寻址：
      // 通过 X-Claw-Model-Id 头带给共享端，避免界面出现不可读的哈希。
      // 存量预设没有 remoteModelId，此时 model 字段本身就是目录 ID。
      const remoteModelId = typeof preset.remoteModelId === 'string' && preset.remoteModelId
        ? preset.remoteModelId : preset.model;
      const customHeaders = [
        ...(Array.isArray(preset.customHeaders)
          ? preset.customHeaders.filter((header) => header && typeof header === 'object'
            && String(header.key || '').trim().toLowerCase() !== 'x-claw-model-id')
          : []),
        { key: 'X-Claw-Model-Id', value: remoteModelId, valueMode: 'static' },
      ];
      const config = { provider: protocol, model: preset.model, apiKey: remote.apiKey, baseUrl,
        apiSurface: preset.apiSurface, responsesProfile: preset.responsesProfile,
        thinkingEffort: overrides && 'thinkingEffort' in overrides ? overrides.thinkingEffort : preset.thinkingEffort,
        thinkingBudgetTokens: preset.thinkingBudgetTokens ?? undefined, maxTokens: preset.maxTokens ?? undefined,
        providerOptions: normalizeProviderOptions(preset.providerOptions, protocol, preset.apiSurface),
        customHeaders,
        // 共享端可能部署在请求体上限较小的反向代理后（如 nginx 默认 1 MiB）；
        // 传输层 gzip 让纯文本请求的可用字节成倍增加，共享端 express.json 默认透明解压。
        requestCompression: 'gzip',
        vision: preset.vision === true, ...pickPresetCallPolicy(preset) };
      const meta = { modelName: preset.model, presetName, providerName: 'ADV Claw', provider: protocol, protocol,
        apiSurface: preset.apiSurface, baseUrl, vision: config.vision, thinkingEffort: config.thinkingEffort ?? null,
        contextLength: normalizeContextLength(preset.contextLength), compressRatio: normalizeCompressRatio(preset.compressRatio) };
      return { config, meta, preset };
    }
    const isCatalogProvider = !!catalogProvider;
    const connectionsPath = options.connectionsPath || MODEL_CONNECTIONS_PATH;
    let connection = {};
    if (isCatalogProvider && existsSync(connectionsPath)) {
      try { connection = JSON.parse(readFileSync(connectionsPath, 'utf8'))?.[catalogProvider] || {}; } catch {}
    }
    if (!provider && !isCatalogProvider) {
      console.warn(`[ModelPreset] Provider "${preset.providerName}" not found for preset "${presetName}"`);
      return null;
    }
    const protocol = preset.protocol || 'anthropic';
    const baseUrl = isCatalogProvider
      ? (catalogProvider === 'codex' ? DEFAULT_CODEX_BASE_URL : resolveOpenCodeBaseUrl(connection.tier))
      : (provider.endpoints?.[protocol] || '');

    // thinkingEffort: runtime override takes priority, then preset default.
    const effectiveThinkingEffort = (overrides && typeof overrides === 'object' && 'thinkingEffort' in overrides)
      ? (overrides.thinkingEffort || undefined)
      : (preset.thinkingEffort || undefined);

    // OAuth provider: resolve access_token from token store
    const isOAuth = isCatalogProvider ? catalogProvider === 'codex' : provider.authType === 'oauth-codex';
    // 存量 Codex OAuth preset 没有 catalogProvider 标记，但仍应使用账号簿当前账号，
    // 否则它会一直绑定 providerName 对应的旧 token 槽位，与 Codex 目录预设行为分叉。
    const usesCodexAccountBook = catalogProvider === 'codex' || (!isCatalogProvider && isOAuth);
    let apiKey;
    let tokenProviderName = '';
    const clientId = isOAuth ? (isCatalogProvider ? DEFAULT_CLIENT_ID : provider.clientId) : undefined;
    if (isOAuth) {
      const resolveToken = options.resolveAccessToken || resolveAccessTokenSync;
      // 多账号（codex-accounts.js 账号簿）：当前账号（activeProvider，读路径懒
      // 回退到第一个有 token 的槽位）优先于一切静态引用；无账号簿数据时返回
      // null，查找链退回存量顺序（preset.providerName → 任意 oauth provider），
      // 未启用多账号的环境行为不变。
      const activeProvider = usesCodexAccountBook
        ? (options.resolveActiveProvider ? options.resolveActiveProvider() : resolveActiveCodexProviderName(connectionsPath))
        : null;
      const tokenProviderNames = usesCodexAccountBook
        ? [...new Set([
          activeProvider,
          preset.providerName,
          ...providers.filter((item) => item.authType === 'oauth-codex').map((item) => item.name),
        ].filter(Boolean))]
        : [provider.name];
      for (const providerName of tokenProviderNames) {
        apiKey = resolveToken(providerName, clientId);
        if (apiKey) { tokenProviderName = providerName; break; }
      }
      apiKey = apiKey || '';
      if (!apiKey) {
        console.warn(`[ModelPreset] OAuth provider "${isCatalogProvider ? (activeProvider || '(no active account)') : provider.name}" has no stored token — login required`);
        return null;
      }
    } else {
      apiKey = isCatalogProvider ? (connection.apiKey || '') : (provider.apiKey || '');
    }

    if (!baseUrl || !apiKey || !preset.model) {
      console.warn(`[ModelPreset] Incomplete config for preset "${presetName}": baseUrl=${!!baseUrl} apiKey=${!!apiKey} model=${!!preset.model}`);
      return null;
    }
    // ChatGPT-managed Codex authentication is a Responses API transport.
    // Force the runtime invariant even for presets saved by older clients.
    const apiSurface = protocol === 'openai'
      ? (isOAuth ? 'responses' : (preset.apiSurface || 'chat'))
      : undefined;
    const providerOptions = normalizeProviderOptions(isOAuth ? normalizeCodexProviderOptions(preset.providerOptions) : preset.providerOptions, protocol, apiSurface || 'chat');
    const customHeaders = isOAuth
      ? buildCodexOAuthHeaders(apiKey, preset.customHeaders)
      : (catalogProvider === 'opencode'
        ? ensureOpenCodeSessionHeader(preset.customHeaders, preset.name || presetName)
        : preset.customHeaders);
    const config = {
      provider: protocol,
      model: preset.model,
      apiKey,
      baseUrl,
      thinkingEffort: effectiveThinkingEffort,
      thinkingBudgetTokens: preset.thinkingBudgetTokens ?? undefined,
      ...(apiSurface ? { apiSurface } : {}),
      ...(isOAuth ? { responsesProfile: 'codex' } : {}),
      providerOptions,
      ...(preset.maxTokens ? { maxTokens: preset.maxTokens } : {}),
      ...(preset.vision === true ? { vision: true } : {}),
      ...(Array.isArray(customHeaders) && customHeaders.length > 0
        ? { customHeaders }
        : {}),
      ...pickPresetCallPolicy(preset),
    };
    const meta = {
      modelName: preset.model,
      presetName: preset.name || presetName,
      thinkingEffort: effectiveThinkingEffort || null,
      // 显示与上游对账用的 providerName：codex 透传实际命中的 token 槽位名
      //（多账号下即当前账号），OpenCode 维持目录归类名，非 catalog 用 provider.name。
      providerName: (usesCodexAccountBook
        ? (tokenProviderName || preset.providerName || '')
        : (isCatalogProvider ? 'OpenCode' : provider.name)) || preset.providerName || '',
      provider: protocol,
      protocol,
      authType: isOAuth ? 'oauth-codex' : '',
      vision: preset.vision === true,
      contextLength: normalizeContextLength(preset.contextLength),
      compressRatio: normalizeCompressRatio(preset.compressRatio),
      ...(apiSurface ? { apiSurface } : {}),
      baseUrl,
    };
    return { config, meta, preset, oauth: isOAuth ? { providerName: tokenProviderName, clientId } : null };
  } catch (error) {
    console.warn(`[ModelPreset] Failed to resolve preset "${presetName}":`, error.message);
    return null;
  }
}

/**
 * Read agent metadata.json and user config to resolve the model preset for a given role.
 *
 * 解析链（三级回退收敛在此，与 prebuilt 启动链同源）：
 *   1. 该角色的预设（用户配置 agent-configs/<id>.json 覆盖 metadata.json）
 *   2. default 角色的预设
 *   3. Claw 默认模型（default.json，见 resolveGlobalDefaultLLM）
 * 第 3 级原先只有启动链具备：工作空间没配预设时，对话模型（default 角色）解析
 * 得出，摘要 / 标题 / 接力用的 system 角色却为空——同一个工作空间「能对话、不能
 * 接续」。回退收敛在此，调用方不必再各自 `|| resolveGlobalDefaultLLM()`。
 *
 * @param {string} agentDir - Absolute path to the agent directory
 * @param {'default'|'system'} role
 * @param {{ configPath?: string, userConfigPath?: string, resolveAccessToken?: (providerName: string, clientId?: string) => string | null }} [options]
 *   Test seam — production callers omit. Threaded through to resolveModelPresetLLM;
 *   userConfigPath overrides the per-agent user config location. configPath 同时
 *   作为第 3 级回退的 presets.json 测试缝；default.json 没有测试缝。
 * @returns {{ llm: import('@agentdevjs/llm').LLMClient, modelName: string, presetName: string, providerName: string, provider: string, protocol: string, apiSurface?: string, baseUrl: string, presetRole: string } | null}
 *   三级都解析不出模型时为 null。
 */
export function resolveAgentModelLLM(agentDir, role = 'default', options = {}) {
  const selection = readAgentModelSelection(agentDir, role, options);
  const resolved = resolveWorkspaceOrDefaultModel(
    resolveAgentPresetTarget(selection, options),
    createResolvedLLM,
    globalDefaultSeam(options),
  );
  return resolved ? { ...resolved, presetRole: role } : null;
}

/**
 * 全局默认链的测试缝与 agent 级不同名：agent 级 options.configPath 覆盖的是
 * presets.json，在全局默认链里对应 presetsPath（它的 configPath 指 default.json，
 * 没有测试缝，始终读数据目录）。
 */
function globalDefaultSeam(options) {
  const { configPath, ...rest } = options;
  return { ...rest, presetsPath: configPath };
}

function readAgentModelSelection(agentDir, role, options) {
  if (!agentDir) return null;
  const metaPath = join(agentDir, 'metadata.json');
  if (!existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    
    // 预制宿主按注册 ID 寻址；未传 ID 的旧调用方沿用目录名。
    const agentId = options.agentId ?? agentDir.split(/[\\/]/).pop();
    
    // 读取用户配置文件（如果存在）
    const userConfigPath = options.userConfigPath
      || AGENT_USER_CONFIG_PATH(agentId);
    let userConfig = {};
    if (existsSync(userConfigPath)) {
      try {
        userConfig = JSON.parse(readFileSync(userConfigPath, 'utf8')) || {};
      } catch {}
    }
    
    // 合并配置：用户配置优先，metadata.json 中的 modelPresets 作为后备
    const presets = {
      ...(meta?.modelPresets || {}),
      ...(userConfig?.modelPresets || {})
    };
    
    if (!presets || typeof presets !== 'object') return null;
    
    const roleConfig = presets[role];
    let presetName = null;
    let thinkingEffort;
    
    // 支持双槽位格式及旧格式字符串；启动使用 primary 槽位配置。
    if (typeof roleConfig === 'string') {
      presetName = roleConfig;
    } else if (roleConfig && typeof roleConfig === 'object') {
      presetName = roleConfig.primary || null;
      thinkingEffort = roleConfig.thinkingEffort?.primary;
    }
    
    // 回退到 default
    if (!presetName && role !== 'default') {
      const defaultConfig = presets['default'];
      if (typeof defaultConfig === 'string') {
        presetName = defaultConfig;
      } else if (defaultConfig && typeof defaultConfig === 'object') {
        presetName = defaultConfig.primary || null;
      }
    }
    
    if (!presetName) return null;
    return { presetName, overrides: thinkingEffort ? { thinkingEffort } : undefined };
  } catch (error) {
    console.warn(`[ModelPreset] Failed to read agent metadata from ${metaPath}:`, error.message);
    return null;
  }
}

function resolveAgentPresetTarget(selection, options) {
  if (!selection) return null;
  return resolveModelPresetConfig(selection.presetName, selection.overrides, options);
}

// Read-only credential lookup for consumers that do not own the LLM lifecycle.
function readAccessToken(providerName) {
  return readTokensSync(providerName)?.access_token ?? null;
}

/** 工作空间预设优先，缺失时回退 Claw 默认模型（启动链与按角色解析共用同一回退）。 */
function resolveWorkspaceOrDefaultModel(workspaceTarget, consume, options) {
  return consume(workspaceTarget) || consume(resolveGlobalDefaultTarget(undefined, options));
}

/** Resolve the same startup target without creating a client or refreshing OAuth. Host only: contains credentials. */
export function resolveStartupModelConfig(agentDir, { agentId } = {}) {
  const options = { agentId, resolveAccessToken: readAccessToken };
  const selection = readAgentModelSelection(agentDir, 'default', options);
  return resolveWorkspaceOrDefaultModel(resolveAgentPresetTarget(selection, options), (target) => target, options);
}

/** Prebuilt startup: refresh the selected workspace preset before taking the LLM snapshot. */
export async function resolveStartupModelLLM(agentDir, { agentId } = {}) {
  const selection = readAgentModelSelection(agentDir, 'default', { agentId });
  const readOnly = { resolveAccessToken: readAccessToken };
  let target = resolveAgentPresetTarget(selection, readOnly);
  if (target?.oauth) {
    const { providerName, clientId } = target.oauth;
    try {
      if (await preflightRefreshTokens(providerName, clientId)) {
        target = resolveAgentPresetTarget(selection, readOnly);
      }
    } catch (error) {
      console.warn('[ModelPreset] Startup OAuth refresh skipped:', error.message);
    }
  }
  return resolveWorkspaceOrDefaultModel(target, createResolvedLLM, {});
}

/**
 * Fallback chain when an agent has no model preset configured:
 *   1. Claw user data default.json 的 defaultModel（内联完整配置）
 *   2. Claw user data default.json 的 defaultModel.model 在 Claw user data presets.json 中匹配同名 preset
 *
 * 新框架 BasicAgent 的 llm 为必传（票 009 纯基类化），无 preset 的 agent
 * （如 qqbot / agent-studio）依赖此兜底完成构造。
 *
 * 返回携带合成 preset 名 GLOBAL_DEFAULT_PRESET_NAME：全局默认是"具名"模型，
 * 档位重造（setThinkingEffort）与普通 preset 走同一链路。
 *
 * @param {{ thinkingEffort?: string | null }} [overrides] - 运行时档位覆盖；null 清除为厂商默认。
 * @param {{ configPath?: string, presetsPath?: string }} [options] - Test seam — production callers omit.
 *   configPath overrides Claw user data default.json（inline 分支生效）；
 *   presetsPath overrides Claw user data presets.json（窗口元数据补齐）。
 * @returns {{ llm: import('@agentdevjs/llm').LLMClient, modelName: string, presetName: string, thinkingEffort: string | null, provider: string, protocol: string } | null}
 */
export function resolveGlobalDefaultLLM(overrides, options = {}) {
  return createResolvedLLM(resolveGlobalDefaultTarget(overrides, options));
}

function resolveGlobalDefaultTarget(overrides, options) {
  const configPath = options.configPath || MODEL_CONFIG_PATH;
  const presetOptions = { ...options, configPath: options.presetsPath };
  try {
    if (!existsSync(configPath)) return null;
    const dm = JSON.parse(readFileSync(configPath, 'utf8'))?.defaultModel;
    if (dm?.catalogProvider === REMOTE_MODEL_PROVIDER) {
      const target = resolveModelPresetConfig(dm.presetName, overrides, presetOptions);
      return target && { ...target, meta: { ...target.meta, presetName: GLOBAL_DEFAULT_PRESET_NAME } };
    }
    if (dm?.model && dm?.baseUrl && dm?.apiKey) {
      // dm 本身是完整 ModelConfig；摊平传入以支持 thinkingEffort 运行时覆盖。
      const effectiveThinkingEffort = (overrides && 'thinkingEffort' in overrides)
        ? (overrides.thinkingEffort || undefined)
        : (dm.thinkingEffort || undefined);
      const config = { ...dm, thinkingEffort: effectiveThinkingEffort,
        providerOptions: normalizeProviderOptions(dm.providerOptions, dm.provider, dm.apiSurface || 'chat'),
      };
      // 只用同模型的预设补窗口，不用预设连接替换内联连接。
      let preset;
      try {
        preset = findDefaultModelPreset(dm, readModelPresetData(options.presetsPath));
      } catch { /* 预设表不可读不影响内联默认模型 */ }
      const contextLength = normalizeContextLength(dm.contextLength);
      const meta = {
        modelName: dm.model,
        presetName: GLOBAL_DEFAULT_PRESET_NAME,
        thinkingEffort: effectiveThinkingEffort || null,
        providerName: '',
        provider: dm.provider || '',
        protocol: dm.provider || '',
        authType: '',
        vision: dm.vision === true,
        contextLength: contextLength ?? normalizeContextLength(preset?.contextLength),
        compressRatio: normalizeCompressRatio(dm.compressRatio ?? (contextLength === null ? preset?.compressRatio : undefined)),
        baseUrl: dm.baseUrl,
      };
      return { config, meta, preset };
    }
    if (!dm?.model) return null;
    const presetData = readModelPresetData(options.presetsPath);
    const preset = findDefaultModelPreset(dm, presetData);
    return preset ? resolveModelPresetConfig(preset.name, overrides, { ...presetOptions, presetData }) : null;
  } catch (error) {
    console.warn(`[ModelPreset] global default model resolution skipped:`, error?.message || error);
    return null;
  }
}

function findDefaultModelPreset(defaultModel, data) {
  const candidates = (Array.isArray(data?.presets) ? data.presets : []).filter((p) => p?.model === defaultModel.model);
  return candidates.find((p) => p.name === defaultModel.presetName)
    || candidates.find((p) => (p.protocol || 'anthropic') === (defaultModel.protocol || defaultModel.provider || 'anthropic'))
    || candidates[0];
}

/**
 * 符合框架 ModelPresetResolver 契约的适配对象（宿主装配时注入 Agent 构造参数）。
 * '__default__' 别名在此层处理，resolveModelPresetLLM / resolveGlobalDefaultLLM
 * 的公共签名保持不变。
 */
function toResolvedPreset(r) {
  if (!r?.llm) return null;
  return {
    llm: r.llm,
    meta: {
      modelName: r.modelName,
      contextLength: r.contextLength ?? null,
      compressRatio: r.compressRatio,
      presetName: r.presetName,
      thinkingEffort: r.thinkingEffort ?? null,
      provider: r.protocol || r.provider || '',
    },
  };
}

export const modelPresetResolver = {
  /**
   * @param {string} presetName
   * @param {{ thinkingEffort?: string | null }} [overrides]
   * @param {{ configPath?: string, presetsPath?: string }} [options] - Test seam — production callers omit.
   */
  resolve(presetName, overrides, options) {
    const resolved = presetName === GLOBAL_DEFAULT_PRESET_NAME
      ? resolveGlobalDefaultLLM(overrides, options)
      : resolveModelPresetLLM(presetName, overrides, options);
    return toResolvedPreset(resolved);
  },
};
