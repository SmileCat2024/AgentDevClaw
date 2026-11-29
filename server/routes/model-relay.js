import { createHash, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { resolveModelCallPolicy, withIdleDeadline } from '@agentdevjs/core';
import { pipeline } from 'node:stream/promises';
import { buildCodexRoutingHint, normalizeApiBaseUrl, resolveAnthropicMessagesUrl, resolveCustomHeaders } from '@agentdevjs/llm';
import { isAuthEnabled, requestHasSameOrigin, resolveRequestAuth } from '../auth.js';
import { readModelPresetData, resolveModelPresetConfig } from '../model-preset-resolver.js';
import { preflightRefreshTokens, readTokensSync } from '../oauth-codex.js';
import { broadcastFeatureCommsRequest } from '../shared/ipc.js';
import { MODEL_API_PATH, REMOTE_MODEL_PROVIDER, newModelRelayKey, normalizeRemoteModelOrigin, readModelRelayConfig, readRemoteModelConnection, saveRemoteModelConnection, updateModelRelayConfig } from '../shared/model-relay-config.js';

const MANAGEMENT = '/protoclaw/model_relay';
const paths = { chat: '/chat/completions', responses: '/responses', messages: '/messages' };
const surfaceOf = ({ provider, apiSurface }) => provider === 'anthropic' ? 'messages'
  : provider === 'openai' ? (apiSurface === 'responses' ? 'responses' : 'chat') : null;

function error(res, status, code, message) {
  return res.status(status).json({ error: { code, message } });
}

function validKey(value) {
  return typeof value === 'string' && /^claw_[a-f0-9]{64}$/.test(value);
}

function modelId(name) {
  // Existing presets are identified by name; opaque aliases avoid collisions between
  // providers carrying the same upstream model ID (and work with SDKs that expect an ID).
  return 'claw-' + createHash('sha256').update(name).digest('hex');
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
    protocol: config.provider, apiSurface: config.apiSurface,
    ...(config.responsesProfile === 'codex' ? { responsesProfile: 'codex' } : {}),
    vision: config.vision === true, contextLength: meta.contextLength, compressRatio: meta.compressRatio,
    thinkingEffort: meta.thinkingEffort, thinkingBudgetTokens: config.thinkingBudgetTokens ?? null,
    maxTokens: preset.maxTokens ?? null };
}

function filterRemoteCatalog(data) {
  if (data?.object !== 'list' || !Array.isArray(data.data)) throw new Error('Invalid Claw model catalog');
  return data.data.filter((m) => typeof m?.id === 'string' && /^claw-[a-f0-9]{64}$/.test(m.id)
    && (m.protocol === 'anthropic' || (m.protocol === 'openai' && ['chat', 'responses'].includes(m.apiSurface)))).map((m) => ({
    id: m.id, displayName: typeof m.displayName === 'string' ? m.displayName : m.id,
    protocol: m.protocol, apiSurface: m.protocol === 'openai' ? m.apiSurface : undefined,
    ...(m.protocol === 'openai' && m.apiSurface === 'responses' && m.responsesProfile === 'codex' ? { responsesProfile: 'codex' } : {}),
    vision: m.vision === true, contextLength: m.contextLength, compressRatio: m.compressRatio,
    thinkingEffort: m.thinkingEffort, thinkingBudgetTokens: m.thinkingBudgetTokens, maxTokens: m.maxTokens,
  }));
}

function publicSettings(config, authEnabled, remote = {}) {
  return { authEnabled, sharing: { enabled: authEnabled && config.sharing?.enabled === true,
    apiKey: authEnabled ? config.sharing?.apiKey || '' : '' },
  remote: { origin: remote.origin || '', hasApiKey: !!remote.apiKey } };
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
  const sharedKey = (req, res, next) => {
    const sharing = readConfig().sharing;
    if (!isAuthEnabled() || !sharing?.enabled || !validKey(sharing.apiKey)) {
      return error(res, 403, 'sharing_disabled', 'Model sharing is disabled on this Claw');
    }
    const key = /^Bearer (.+)$/i.exec(req.get('authorization') || '')?.[1] || req.get('x-api-key');
    if (!validKey(key) || !timingSafeEqual(Buffer.from(key), Buffer.from(sharing.apiKey))) {
      return error(res, 401, 'invalid_api_key', 'Invalid Claw model API Key');
    }
    next();
  };
  const run = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  app.get(MANAGEMENT, noStore, (req, res) => {
    if (!isAuthEnabled()) return res.json(publicSettings({}, false));
    if (resolveRequestAuth(req)?.kind !== 'session') return error(res, 403, 'login_required', 'Sign in to manage model relay');
    res.json(publicSettings(readConfig(), true, readRemote()));
  });
  app.put(MANAGEMENT + '/sharing', noStore, session, json, run(async (req, res) => {
    const { enabled, reset } = req.body || {};
    if (typeof enabled !== 'boolean' && reset !== true) return error(res, 400, 'invalid_action', 'Specify whether to share or reset the key');
    const saved = await updateConfig((config) => ({ ...config, sharing: {
      enabled: typeof enabled === 'boolean' ? enabled : config.sharing?.enabled === true,
      apiKey: reset || !validKey(config.sharing?.apiKey) ? newModelRelayKey() : config.sharing.apiKey,
    } }));
    res.json(publicSettings(saved, isAuthEnabled(), isAuthEnabled() ? readRemote() : {}));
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
    res.json({ models: catalog.models, remote: { origin: connection.origin, hasApiKey: true } });
  }
  app.put(MANAGEMENT + '/remote', noStore, session, json, run(async (req, res) => {
    const origin = normalizeRemoteModelOrigin(req.body?.origin);
    const existing = readRemote();
    const apiKey = req.body?.apiKey || (origin === existing?.origin ? existing?.apiKey : '');
    if (!origin || !validKey(apiKey)) return error(res, 400, 'invalid_connection', 'Enter the remote workbench address and its model API Key');
    return connect(res, { origin, apiKey }, true);
  }));
  app.post(MANAGEMENT + '/catalog', noStore, session, run(async (_req, res) => {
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
      const id = req.body?.model;
      if (typeof id !== 'string' || !id) return error(res, 400, 'model_required', 'A shared model ID is required');
      const presetData = readPresets();
      const preset = sharedPresets(presetData).find(({ name }) => modelId(name) === id);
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
