import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import express from 'express';

const dir = await mkdtemp(join(tmpdir(), 'claw-model-relay-'));
process.env.AGENTDEV_DATA_DIR = dir;
const { registerAuthRoutes, authMiddleware } = await import('../server/auth.js');
const { createSseCompressionFilter } = await import('../server/routes/sse-events.js');
const { setupModelRelayRoutes } = await import('../server/routes/model-relay.js');
const { readModelRelayConfig, MODEL_API_PATH } = await import('../server/shared/model-relay-config.js');
const compression = (await import('compression')).default;
const management = '/protoclaw/model_relay';
let server, upstream, base, cookie, target, captured;
let release, signal;

before(async () => {
  const app = express();
  app.use(compression({ filter: createSseCompressionFilter(compression.filter) }));
  app.use(authMiddleware);
  registerAuthRoutes(app, express);
  const fake = express();
  fake.post(/.*/, express.json(), (req, res) => {
    captured = { path: req.path, headers: req.headers, body: req.body };
    if (!req.body.stream) return res.json({ ok: true });
    res.type('text/event-stream').write('event: custom\ndata: first\n\n');
    release = () => res.end('event: custom\ndata: last\n\n');
  });
  upstream = fake.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  target = 'http://127.0.0.1:' + upstream.address().port;
  setupModelRelayRoutes(app, express, {
    readPresets: () => ({ providers: [
      { name: 'provider', apiKey: 'upstream-secret', endpoints: { openai: target + '/v1', anthropic: target + '/v1' } },
      { name: 'codex-fixture', authType: 'oauth-codex', endpoints: { openai: target + '/v1' } },
    ], presets: [
      { name: 'A', protocol: 'openai', providerName: 'provider', model: 'same-upstream-name' },
      { name: 'B', protocol: 'openai', providerName: 'codex-fixture', model: 'same-upstream-name' },
      { name: 'C', protocol: 'anthropic', providerName: 'provider', model: 'same-upstream-name' },
      { name: 'D', protocol: 'openai', providerName: 'provider', model: 'imported', catalogProvider: 'claw-remote' },
    ] }),
    fetchImpl: (url, options) => { signal = options.signal; return fetch(url, options); },
    getTokens: () => ({ access_token: 'fake-oauth-token' }),
    refreshToken: async () => {},
    refreshClients: () => {},
  });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  for (const item of [server, upstream]) {
    if (!item) continue;
    const closed = once(item, 'close');
    item.close();
    item.closeAllConnections();
    await closed;
  }
  await rm(dir, { recursive: true, force: true });
});

function json(url, body, headers = {}, method = 'POST') {
  return fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
function admin(body, url = '/sharing') {
  return json(management + url, body, { Origin: base, Cookie: cookie }, 'PUT');
}
function auth(key) { return { Authorization: 'Bearer ' + key }; }

test('shares native formats on the workbench port and rotates only the model API key', async () => {
  assert.equal((await fetch(base + MODEL_API_PATH + '/models')).status, 403);
  assert.equal((await admin({ enabled: true })).status, 403);
  const login = await json('/protoclaw/auth/config', { enabled: true, password: 'fixture-pass' }, { Origin: base }, 'PUT');
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
  const enabled = await admin({ enabled: true });
  assert.equal(enabled.status, 200);
  const key = (await enabled.json()).sharing.apiKey;
  assert.equal(readModelRelayConfig().sharing.apiKey, key);
  assert.equal((await fetch(base + management, { headers: auth(key) })).status, 401);
  assert.equal((await fetch(base + MODEL_API_PATH + '/models', { headers: { Cookie: cookie } })).status, 401);
  const catalog = await fetch(base + MODEL_API_PATH + '/models', { headers: auth(key) });
  const text = await catalog.text();
  assert.doesNotMatch(text, /upstream-secret|fake-oauth-token|127\.0\.0\.1|imported/);
  const [a, b, c] = JSON.parse(text).data;
  assert.deepEqual([a.displayName, b.displayName, c.displayName], ['A', 'B', 'C']);
  assert.deepEqual([a.modelName, b.modelName, c.modelName], ['same-upstream-name', 'same-upstream-name', 'same-upstream-name']);
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  assert.equal(b.responsesProfile, 'codex');
  assert.equal((await json(MODEL_API_PATH + '/messages', { model: a.id }, auth(key))).status, 400);
  for (const [model, path, extra, apiKeyHeader, apiKeyValue] of [
    [a, '/chat/completions', {}, 'authorization', 'Bearer upstream-secret'],
    [b, '/responses', { service_tier: 'priority', store: false }, 'authorization', 'Bearer fake-oauth-token'],
    [c, '/messages', {}, 'x-api-key', 'upstream-secret'],
  ]) {
    const res = await json(MODEL_API_PATH + path, { model: model.id, ...extra }, { ...auth(key), 'X-Untrusted': 'no' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(captured.path, '/v1' + path);
    assert.deepEqual(captured.body, { model: 'same-upstream-name', ...extra });
    assert.equal(captured.headers[apiKeyHeader], apiKeyValue);
    assert.equal(captured.headers['x-untrusted'], undefined);
    if (model === b) assert.equal(captured.headers['x-codex-routing-hint'], 'model=same-upstream-name;tier=priority');
  }
  // 显示名放在 model 字段，目录 ID 走请求头：共享端按 ID 寻址并替换上游模型名，
  // 请求头本身不转发给上游。
  const byHeader = await json(MODEL_API_PATH + '/chat/completions', { model: a.displayName }, { ...auth(key), 'X-Claw-Model-Id': a.id });
  assert.equal(byHeader.status, 200);
  assert.deepEqual(await byHeader.json(), { ok: true });
  assert.equal(captured.body.model, 'same-upstream-name');
  assert.equal(captured.headers['x-claw-model-id'], undefined);
  const badHeader = await json(MODEL_API_PATH + '/chat/completions', { model: a.displayName }, { ...auth(key), 'X-Claw-Model-Id': 'not-a-catalog-id' });
  assert.equal(badHeader.status, 400);
  assert.equal((await badHeader.json()).error.code, 'invalid_model_id');
  const res = await json(MODEL_API_PATH + '/responses', { model: b.id, stream: true }, auth(key));
  const reader = res.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'event: custom\ndata: first\n\n');
  const reset = await admin({ reset: true });
  const next = (await reset.json()).sharing.apiKey;
  assert.notEqual(key, next);
  assert.equal((await fetch(base + MODEL_API_PATH + '/models', { headers: auth(key) })).status, 401);
  release();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'event: custom\ndata: last\n\n');
  assert.equal((await reader.read()).done, true);
  const controller = new AbortController();
  const streaming = await fetch(base + MODEL_API_PATH + '/responses', { method: 'POST', headers: {
    ...auth(next), 'Content-Type': 'application/json',
  }, body: JSON.stringify({ model: b.id, stream: true }), signal: controller.signal });
  await streaming.body.getReader().read();
  const aborted = once(signal, 'abort', { signal: AbortSignal.timeout(1000) });
  controller.abort();
  await aborted;
  const disabled = await json('/protoclaw/auth/config', { enabled: false }, { Origin: base, Cookie: cookie }, 'PUT');
  assert.equal(disabled.status, 200);
  assert.equal((await fetch(base + MODEL_API_PATH + '/models', { headers: auth(next) })).status, 403);
  const settings = await fetch(base + management);
  assert.equal((await settings.json()).sharing.apiKey, '');
});

test('connecting a remote Claw works without access protection; sharing still requires it', async () => {
  // 访问保护关闭：上一用例末尾已关闭；这里显式确保，单独运行该用例也成立。
  assert.equal((await json('/protoclaw/auth/config', { enabled: false }, { Origin: base }, 'PUT')).status, 200);
  const initial = await fetch(base + management);
  assert.equal(initial.status, 200);
  assert.equal((await initial.json()).authEnabled, false);
  const remote = express();
  remote.get(MODEL_API_PATH + '/models', (_req, res) => res.json({ object: 'list', data: [
    { id: 'claw-' + 'a'.repeat(64), object: 'model', displayName: 'Remote A', protocol: 'openai', apiSurface: 'chat' }] }));
  const listener = remote.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const origin = 'http://127.0.0.1:' + listener.address().port;
  try {
    const key = 'claw_' + 'b'.repeat(64);
    const crossSite = await json(management + '/remote', { origin, apiKey: key }, {}, 'PUT');
    assert.equal(crossSite.status, 403);
    assert.equal((await crossSite.json()).error.code, 'origin_required');
    const connected = await json(management + '/remote', { origin, apiKey: key }, { Origin: base }, 'PUT');
    assert.equal(connected.status, 200);
    const body = await connected.json();
    assert.equal(body.models[0].displayName, 'Remote A');
    assert.deepEqual(body.remote, { origin, apiKey: key, hasApiKey: true });
    const after = await (await fetch(base + management)).json();
    assert.deepEqual(after.remote, { origin, apiKey: key, hasApiKey: true });
    assert.equal(after.sharing.apiKey, '');
    const sharing = await json(management + '/sharing', { enabled: true }, { Origin: base }, 'PUT');
    assert.equal(sharing.status, 403);
    assert.equal((await fetch(base + MODEL_API_PATH + '/models', { headers: auth(key) })).status, 403);
  } finally {
    const closed = once(listener, 'close');
    listener.close();
    listener.closeAllConnections();
    await closed;
  }
});
