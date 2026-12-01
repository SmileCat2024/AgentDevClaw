import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { resolveModelCallPolicy, withIdleDeadline } from '@agentdevjs/core';
import { pipeline } from 'node:stream/promises';
import { buildCodexRoutingHint, normalizeApiBaseUrl, resolveAnthropicMessagesUrl, resolveCustomHeaders } from '@agentdevjs/llm';
import { isAuthEnabled, requestHasSameOrigin, resolveRequestAuth } from '../auth.js';
import { readModelPresetData, resolveModelPresetConfig } from '../model-preset-resolver.js';
import { preflightRefreshTokens, readTokensSync } from '../oauth-codex.js';
import { broadcastFeatureCommsRequest } from '../shared/ipc.js';
import { MODEL_API_PATH, REMOTE_MODEL_PROVIDER, createModelRelayKey, isValidModelRelayKey, normalizeRemoteModelOrigin, normalizeSharing, readModelRelayConfig, readRemoteModelConnection, saveRemoteModelConnection, updateModelRelayConfig } from '../shared/model-relay-config.js';

const MANAGEMENT = '/protoclaw/model_relay';
const paths = { chat: '/chat/completions', responses: '/responses', messages: '/messages' };
const surfaceOf = ({ provider, apiSurface }) => provider === 'anthropic' ? 'messages'
  : provider === 'openai' ? (apiSurface === 'responses' ? 'responses' : 'chat') : null;
const KEY_NAME_MAX = 64;

function error(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

const MODEL_ID_PATTERN = /^claw-[a-f0-9]{64}$/;

function modelId(name) {
  // Existing presets are identified by name; opaque aliases avoid collisions between
  // providers carrying the same upstream model ID (and work with SDKs that expect an ID).
  return 'claw-' + createHash('sha256').update(name).digest('hex');
}

// 目录 ID 是寻址键，显示名可以重复或改名。使用端把 ID 放在 X-Claw-Model-Id 头里，
// model 字段只承载显示名；没有该头时（第三方按目录 ID 直接调用）沿用 model 字段。
function modelLookup(req) {
  return {
    headerId: String(req.get('x-claw-model-id') || '').trim(),
    bodyModel: typeof req.body?.model === 'string' ? req.body.model.trim() : '',
  };
}

function sharedPresets(presetData) {
  return (Array.isArray(presetData?.presets) ? presetData.presets : []).filter((p) =>
    typeof p?.name === 'string' && p.name && p.catalogProvider !== REMOTE_MODEL_PROVIDER);
}

function resolveShared(name, presetData, resolveAccessToken) {
  const target = resolveModelPresetConfig(name, undefined, { presetData, resolveAccessToken });
  if (!target || !surfaceOf(target.config)) return null;
  try {
    const url = new URL(target.config.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || url.pathname.toLowerCase().includes(MODEL_API_PATH)) return null;
  } catch { return null; }
  return target;
}

function toPublicModel(target) {
  const { config, meta, preset } = target;
  return { id: modelId(meta.presetName), object: 'model', displayName: meta.presetName,
    modelName: config.model,
    protocol: config.provider, apiSurface: config.apiSurface,
    ...(config.responsesProfile === 'codex' ? { responsesProfile: 'codex' } : {}),
    vision: config.vision === true, contextLength: meta.contextLength, compressRatio: meta.compressRatio,
    thinkingEffort: meta.thinkingEffort, thinkingBudgetTokens: config.thinkingBudgetTokens ?? null,
    maxTokens: preset.maxTokens ?? null };
}

function filterRemoteCatalog(data) {
  if (data?.object !== 'list' || !Array.isArray(data.data)) throw new Error('Invalid Claw model catalog');
  return data.data.filter((m) => typeof m?.id === 'string' && MODEL_ID_PATTERN.test(m.id)
    && (m.protocol === 'anthropic' || (m.protocol === 'openai' && ['chat', 'responses'].includes(m.apiSurface)))).map((m) => ({
    id: m.id, displayName: typeof m.displayName === 'string' ? m.displayName : m.id,
    modelName: typeof m.modelName === 'string' ? m.modelName : '',
    protocol: m.protocol, apiSurface: m.protocol === 'openai' ? m.apiSurface : undefined,
    ...(m.protocol === 'openai' && m.apiSurface === 'responses' && m.responsesProfile === 'codex' ? { responsesProfile: 'codex' } : {}),
    vision: m.vision === true, contextLength: m.contextLength, compressRatio: m.compressRatio,
    thinkingEffort: m.thinkingEffort, thinkingBudgetTokens: m.thinkingBudgetTokens, maxTokens: m.maxTokens,
  }));
}

// 访问保护关闭时 Key 不回显（列表置空），与开关状态一起供页面回填。
function publicSettings(config, authEnabled, remote = {}) {
  const { enabled, keys } = normalizeSharing(config.sharing);
  return { authEnabled, sharing: { enabled: authEnabled && enabled, keys: authEnabled ? keys : [] },
  remote: { origin: remote.origin || '', apiKey: remote.apiKey || '', hasApiKey: !!remote.apiKey } };
}

// The path selects a wire format, not an upstream URL. Only server-selected
// credentials/headers are sent upstream; the incoming key is never forwarded.
async function pipeModel(req, res, target, surface, fetchImpl) {
  const { config } = target;
  const url = surface === 'messages' ? resolveAnthropicMessagesUrl(config.baseUrl)
    : normalizeApiBaseUrl(config.baseUrl) + paths[surface];
  const headers = new Headers({ 'Content-Type': 'application/json',
    ...(surface === 'messages' ? { 'x-api-key': config.apiKey,
      'anthropic-version': req.get('anthropic-version') || '2023-06-01' }
      : { Authorization: `Bearer ${config.apiKey}` }), ...resolveCustomHeaders(config.customHeaders) });
  if (surface === 'messages' && req.get('anthropic-beta') && !headers.has('anthropic-beta')) {
    headers.set('anthropic-beta', req.get('anthropic-beta'));
  }
  // Native payload remains native. Preset defaults fill only omitted provider options.
  const body = { ...config.providerOptions, ...req.body, model: config.model };
  if (config.responsesProfile === 'codex') {
    headers.set('x-codex-routing-hint', buildCodexRoutingHint(config.model, body.service_tier));
  }
  headers.delete('content-length');
  const controller = new AbortController();
  const { timeoutMs, firstTokenTimeoutMs } = resolveModelCallPolicy(config);
  const deadline = withIdleDeadline(controller.signal, timeoutMs, firstTokenTimeoutMs);
  const cancel = () => { if (!res.writableFinished) controller.abort(); };
  res.once('close', cancel);
  try {
    const upstream = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body),
      redirect: 'manual', signal: deadline.signal });
    if ((upstream.status >= 300 && upstream.status < 400) || upstream.status === 401 || upstream.status === 403) {
      await upstream.body?.cancel().catch(() => {});
      return error(res, 502, 'upstream_rejected', 'Upstream rejected the request; check model credentials on the sharing host');
    }
    res.status(upstream.status);
    for (const name of ['content-type', 'retry-after']) {
      const value = upstream.headers.get(name);
      if (value) res.set(name, value);
    }
    res.set('X-Accel-Buffering', 'no');
    if (!upstream.body) return res.end();
    res.flushHeaders();
    await pipeline(Readable.fromWeb(upstream.body), async function* (chunks) {
      for await (const chunk of chunks) {
        deadline.touchData();
        yield chunk;
      }
    }, res, { signal: deadline.signal });
  } catch {
    if (controller.signal.aborted || res.destroyed) return;
    if (res.headersSent) res.destroy();
    else if (deadline.signal?.reason?.name === 'TimeoutError') error(res, 504, 'upstream_timeout', 'The model provider did not respond in time');
    else error(res, 502, 'upstream_unavailable', 'Could not reach the model provider');
  } finally {
    res.off('close', cancel);
    controller.abort(); // Clear the shared idle deadline on every terminal path.
  }
}

export function setupModelRelayRoutes(app, express, { readConfig = readModelRelayConfig,
  updateConfig = updateModelRelayConfig, readRemote = readRemoteModelConnection, saveRemote = saveRemoteModelConnection,
  readPresets = readModelPresetData, fetchImpl = globalThis.fetch,
  refreshToken = preflightRefreshTokens, getTokens = readTokensSync,
  refreshClients = () => broadcastFeatureCommsRequest('model-selection', 'selection', 'refresh-credentials') } = {}) {
  const json = express.json({ limit: '16kb' });
  const requestJson = express.json({ limit: '32mb' });
  const noStore = (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
  const session = (req, res, next) => {
    if (!isAuthEnabled() || resolveRequestAuth(req)?.kind !== 'session') {
      return error(res, 403, 'login_required', 'Enable workbench login protection and sign in to manage model relay');
    }
    if (!requestHasSameOrigin(req)) return error(res, 403, 'origin_required', 'Same-origin request required');
    next();
  };
  // 远端连接只配置本机的出站调用，不对外提供服务，因此不要求预置工作台访问保护
  // （与本地单机下的其它模型配置接口一致）。写操作仍要求同源，避免跨站页面改写连接。
  const connectionSession = (req, res, next) => {
    if (isAuthEnabled()) return session(req, res, next);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !requestHasSameOrigin(req)) {
      return error(res, 403, 'origin_required', 'Same-origin request required');
    }
    next();
  };
  // 任一已登记的 Key 都可通过；存储侧与请求侧都先过格式校验，保证 timingSafeEqual 等长。
  const sharedKey = (req, res, next) => {
    const { enabled, keys } = normalizeSharing(readConfig().sharing);
    if (!isAuthEnabled() || !enabled || !keys.length) {
      return error(res, 403, 'sharing_disabled', 'Model sharing is disabled on this Claw');
    }
    const key = /^Bearer (.+)$/i.exec(req.get('authorization') || '')?.[1] || req.get('x-api-key');
    if (!isValidModelRelayKey(key) || !keys.some(({ key: stored }) => timingSafeEqual(Buffer.from(key), Buffer.from(stored)))) {
      return error(res, 401, 'invalid_api_key', 'Invalid Claw model API Key');
    }
    next();
  };
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  app.get(MANAGEMENT, noStore, (req, res) => {
    const authEnabled = isAuthEnabled();
    if (authEnabled && resolveRequestAuth(req)?.kind !== 'session') {
      return error(res, 403, 'login_required', 'Sign in to manage model relay');
    }
    // 访问保护关闭时共享信息由 publicSettings 置空，只回显远端连接，供页面回填地址。
    res.json(publicSettings(readConfig(), authEnabled, readRemote()));
  });
  const respond = (res, saved) => res.json(publicSettings(saved, isAuthEnabled(), isAuthEnabled() ? readRemote() : {}));
  // 总开关只决定已登记的 Key 是否生效，不再隐式生成 Key（Key 由 POST /keys 显式添加）。
  app.put(MANAGEMENT + '/sharing', noStore, session, json, run(async (req, res) => {
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') return error(res, 400, 'invalid_action', 'Specify whether to enable model sharing');
    const saved = await updateConfig((config) => ({ ...config, sharing: { ...normalizeSharing(config.sharing), enabled } }));
    respond(res, saved);
  }));
  // Key 列表：添加 / 改名 / 删除。没有「重置」——泄露或换设备时删除旧 Key 再添加新 Key。
  app.post(MANAGEMENT + '/keys', noStore, session, run(async (_req, res) => {
    const saved = await updateConfig((config) => {
      const sharing = normalizeSharing(config.sharing);
      return { ...config, sharing: { ...sharing, keys: [...sharing.keys, createModelRelayKey(sharing.keys)] } };
    });
    respond(res, saved);
  }));
  // 更新在串行写链里只执行一次，用闭包标记带回「是否命中」，不另做一次可能过期的读检查。
  const mutateKey = (req, change) => updateConfig((config) => {
    const sharing = normalizeSharing(config.sharing);
    if (!sharing.keys.some(({ id }) => id === req.params.id)) return config;
    return { ...config, sharing: { ...sharing, keys: change(sharing.keys) } };
  });
  app.put(MANAGEMENT + '/keys/:id', noStore, session, json, run(async (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!name || name.length > KEY_NAME_MAX) return error(res, 400, 'invalid_name', `Give the key a name of 1–${KEY_NAME_MAX} characters`);
    let found = false;
    const saved = await mutateKey(req, (keys) => { found = true; return keys.map((entry) => entry.id === req.params.id ? { ...entry, name } : entry); });
    if (!found) return error(res, 404, 'key_not_found', 'This API key no longer exists');
    respond(res, saved);
  }));
  app.delete(MANAGEMENT + '/keys/:id', noStore, session, run(async (req, res) => {
    let found = false;
    const saved = await mutateKey(req, (keys) => { found = true; return keys.filter((entry) => entry.id !== req.params.id); });
    if (!found) return error(res, 404, 'key_not_found', 'This API key no longer exists');
    respond(res, saved);
  }));

  async function fetchCatalog({ origin, apiKey }) {
    const response = await fetchImpl(origin + MODEL_API_PATH + '/models', {
      headers: { Authorization: `Bearer ${apiKey}` }, redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return { status: response.status };
    }
    return { models: filterRemoteCatalog(await response.json()) };
  }
  async function connect(res, connection, commit) {
    let catalog;
    try { catalog = await fetchCatalog(connection); } catch {
      return error(res, 502, 'remote_unreachable', 'Could not load models from the remote Claw');
    }
    if (!catalog.models) {
      const message = catalog.status === 401 ? 'The remote Claw did not accept this API Key'
        : catalog.status === 403 ? 'The remote Claw has not enabled model sharing' : 'The remote Claw did not return a model list';
      return error(res, 502, 'remote_rejected', message);
    }
    if (commit) {
      await saveRemote(connection);
      refreshClients();
    }
    res.json({ models: catalog.models, remote: { origin: connection.origin, apiKey: connection.apiKey, hasApiKey: true } });
  }
  app.put(MANAGEMENT + '/remote', noStore, connectionSession, json, run(async (req, res) => {
    const origin = normalizeRemoteModelOrigin(req.body?.origin);
    const existing = readRemote();
    const apiKey = req.body?.apiKey || (origin === existing?.origin ? existing?.apiKey : '');
    if (!origin || !isValidModelRelayKey(apiKey)) return error(res, 400, 'invalid_connection', 'Enter the remote workbench address and its model API Key');
    return connect(res, { origin, apiKey }, true);
  }));
  app.post(MANAGEMENT + '/catalog', noStore, connectionSession, run(async (_req, res) => {
    const remote = readRemote();
    if (!remote?.origin || !remote?.apiKey) return res.json({ models: [] });
    return connect(res, remote, false);
  }));

  app.get(MODEL_API_PATH + '/models', noStore, sharedKey, (_req, res) => {
    const presetData = readPresets();
    const data = [...new Set(sharedPresets(presetData).map((preset) => preset.name))]
      .map((name) => resolveShared(name, presetData, (provider) => getTokens(provider)?.access_token))
      .filter(Boolean).map(toPublicModel);
    res.json({ object: 'list', data });
  });
  for (const [surface, path] of Object.entries(paths)) {
    app.post(MODEL_API_PATH + path, noStore, sharedKey, requestJson, run(async (req, res) => {
      const { headerId, bodyModel } = modelLookup(req);
      if (headerId && !MODEL_ID_PATTERN.test(headerId)) {
        return error(res, 400, 'invalid_model_id', 'The X-Claw-Model-Id header must be a model ID returned by the catalog');
      }
      if (!headerId && !bodyModel) return error(res, 400, 'model_required', 'A shared model ID is required');
      const presetData = readPresets();
      const shared = sharedPresets(presetData);
      const lookup = headerId || bodyModel;
      let preset = shared.find(({ name }) => modelId(name) === lookup);
      // 头存在时以 ID 为准，不按显示名回退；无头时兼容 model 字段直接传预设名。
      if (!preset && !headerId) preset = shared.find(({ name }) => name === lookup);
      let target = preset && resolveShared(preset.name, presetData, (provider) => getTokens(provider)?.access_token);
      if (!target) return error(res, 404, 'model_unavailable', 'This model is not available for sharing');
      if (surfaceOf(target.config) !== surface) return error(res, 400, 'wrong_model_format', 'Use the request format listed for this model');
      if (target.oauth) {
        await refreshToken(target.oauth.providerName, target.oauth.clientId);
        target = resolveShared(preset.name, presetData, (provider) => getTokens(provider)?.access_token);
        if (!target) return error(res, 502, 'upstream_auth_required', 'Log in to Codex on the sharing host');
      }
      if (res.destroyed) return;
      await pipeModel(req, res, target, surface, fetchImpl);
    }));
  }
}
