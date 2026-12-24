import { listenHttp } from '../local-features/http-test-listener.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import express from 'express';

const dir = await mkdtemp(join(tmpdir(), 'claw-model-relay-'));
process.env.AGENTDEV_DATA_DIR = dir;
const { registerAuthRoutes, authMiddleware, stopAuthPersistenceForTest } = await import('../server/auth.js');
const { createSseCompressionFilter } = await import('../server/routes/sse-events.js');
const { setupModelRelayRoutes } = await import('../server/routes/model-relay.js');
const { MODEL_API_PATH, normalizeRemoteModelOrigin } = await import('../server/shared/model-relay-config.js');
const { resolveModelPresetConfig } = await import('../server/model-preset-resolver.js');
const { APP_CONFIG_ROOT } = await import('../server/shared/constants.js');
const compression = (await import('compression')).default;
const management = '/protoclaw/model_relay';
const relayConfigFile = join(APP_CONFIG_ROOT, 'model-relay.json');
// 使用端只接受这一形态的 Key，所以共享端签发的 Key 必须符合它
const KEY_PATTERN = /^claw_[a-f0-9]{64}$/;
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
  upstream = await listenHttp(fake);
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
  server = await listenHttp(app);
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
  await stopAuthPersistenceForTest();
  await rm(dir, { recursive: true, force: true });
});

function json(url, body, headers = {}, method = 'POST') {
  return fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
// 管理请求：带登录态与同源头；body 省略时即无请求体的 POST / DELETE
function admin(body, url = '/sharing', method = 'PUT') {
  return fetch(base + management + url, { method, headers: { Origin: base, Cookie: cookie,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
function auth(key) { return { Authorization: 'Bearer ' + key }; }
function models(key) { return fetch(base + MODEL_API_PATH + '/models', { headers: auth(key) }); }
const sharingOf = async (response) => (await response.json()).sharing;
const readSharing = () => fetch(base + management, { headers: { Cookie: cookie } }).then(sharingOf);
// 开启访问保护并登录，拿到管理请求用的会话 cookie。访问保护已开启时该接口本身
// 要求会话，所以带上已有 cookie 重登（密码重设会换发新 cookie）。
async function signIn() {
  const login = await json('/protoclaw/auth/config', { enabled: true, password: 'fixture-pass' }, { Origin: base, ...(cookie ? { Cookie: cookie } : {}) }, 'PUT');
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
}

test('managing shared keys needs a signed-in workbench session; each key is created, renamed and deleted on its own', async () => {
  // 未开启访问保护：共享接口与管理写入都不可用
  assert.equal((await models('claw_' + 'a'.repeat(64))).status, 403);
  assert.equal((await admin({ enabled: true })).status, 403);
  await signIn();
  // 跨站页面即使带着登录态也不能增删 Key（被访问保护的来源检查拦下），且不留下任何改动
  const crossSite = await fetch(base + management + '/keys', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(crossSite.status, 403);
  assert.deepEqual(await readSharing(), { enabled: false, keys: [], mediaHosting: false });

  // 开启共享不会生成 Key；没有 Key 时共享接口仍不可用（使用端据此提示「未开启共享」）
  const enabled = await admin({ enabled: true });
  assert.equal(enabled.status, 200);
  assert.deepEqual(await sharingOf(enabled), { enabled: true, keys: [], mediaHosting: false });
  assert.equal((await models('claw_' + 'a'.repeat(64))).status, 403);
  // 「重置」已取消：旧的 reset 动作被拒绝，且不改动任何 Key
  assert.equal((await admin({ reset: true })).status, 400);
  assert.deepEqual(await readSharing(), { enabled: true, keys: [], mediaHosting: false });

  const first = (await sharingOf(await admin(undefined, '/keys', 'POST'))).keys[0];
  assert.equal(typeof first.id, 'string');
  assert.ok(first.id.length > 0);
  assert.equal(typeof first.name, 'string');
  assert.ok(first.name.length > 0);
  assert.match(first.key, KEY_PATTERN);
  // 共享 Key 只能调用模型 API，不能读管理接口；登录态也不能冒充共享 Key
  assert.equal((await fetch(base + management, { headers: auth(first.key) })).status, 401);
  assert.equal((await fetch(base + MODEL_API_PATH + '/models', { headers: { Cookie: cookie } })).status, 401);
  assert.equal((await models('claw_' + 'a'.repeat(64))).status, 401);

  const second = (await sharingOf(await admin(undefined, '/keys', 'POST'))).keys[1];
  // 两把 Key 各自独立：值、id、默认显示名互不重复，使用者能区分开
  assert.match(second.key, KEY_PATTERN);
  assert.notEqual(second.key, first.key);
  assert.notEqual(second.id, first.id);
  assert.notEqual(second.name, first.name);
  // id 跨读取稳定：改名与删除都靠它寻址，不能每次读出一个新的
  assert.deepEqual((await readSharing()).keys.map(({ id }) => id), [first.id, second.id]);

  // 改名：去首尾空白后落盘；空名与超长名拒绝；不存在的 id 报 404（改名与删除都是）
  const renamed = await admin({ name: '  笔记本  ' }, '/keys/' + second.id);
  assert.equal(renamed.status, 200);
  assert.deepEqual((await sharingOf(renamed)).keys.map(({ name }) => name), [first.name, '笔记本']);
  assert.equal((await admin({ name: '   ' }, '/keys/' + second.id)).status, 400);
  assert.equal((await admin({ name: 'x'.repeat(65) }, '/keys/' + second.id)).status, 400);
  assert.equal((await admin({ name: 'x'.repeat(64) }, '/keys/' + second.id)).status, 200);
  assert.equal((await admin({ name: 'x' }, '/keys/no-such-key')).status, 404);
  assert.equal((await admin(undefined, '/keys/no-such-key', 'DELETE')).status, 404);
  // 已有 Key 改过名之后再添加，新 Key 的默认名仍不与任何现有 Key 重名
  const third = (await sharingOf(await admin(undefined, '/keys', 'POST'))).keys[2];
  const namesNow = (await readSharing()).keys.map(({ name }) => name);
  assert.equal(namesNow.length, 3);
  assert.equal(new Set(namesNow).size, 3);
  await admin(undefined, '/keys/' + third.id, 'DELETE');

  // 总开关决定 Key 是否生效：关闭后所有 Key 都不能调用，重新开启后恢复，Key 本身保留
  const stopped = await admin({ enabled: false });
  assert.deepEqual(await sharingOf(stopped), { enabled: false, mediaHosting: false, keys: [
    { id: first.id, name: first.name, key: first.key },
    { id: second.id, name: 'x'.repeat(64), key: second.key }] });
  assert.equal((await models(first.key)).status, 403);
  assert.equal((await models(second.key)).status, 403);
  await admin({ enabled: true });
  assert.equal((await models(first.key)).status, 200);
  assert.equal((await models(second.key)).status, 200);
});

test('every key reaches the native formats; deleting one key leaves the others working', async () => {
  // 本用例自己登录、开启共享并签发两把 Key，不依赖上一个用例留下的 Key
  await signIn();
  await admin({ enabled: true });
  const aKey = (await sharingOf(await admin(undefined, '/keys', 'POST'))).keys.at(-1).key;
  const bEntry = (await sharingOf(await admin(undefined, '/keys', 'POST'))).keys.at(-1);
  const bKey = bEntry.key;
  const catalog = await models(aKey);
  const text = await catalog.text();
  assert.doesNotMatch(text, /upstream-secret|fake-oauth-token|127\.0\.0\.1|imported/);
  const [a, b, c] = JSON.parse(text).data;
  assert.deepEqual([a.displayName, b.displayName, c.displayName], ['A', 'B', 'C']);
  assert.deepEqual([a.modelName, b.modelName, c.modelName], ['same-upstream-name', 'same-upstream-name', 'same-upstream-name']);
  assert.equal(new Set([a.id, b.id, c.id]).size, 3);
  assert.equal(b.responsesProfile, 'codex');
  assert.equal((await json(MODEL_API_PATH + '/messages', { model: a.id }, auth(aKey))).status, 400);
  for (const [model, path, extra, apiKeyHeader, apiKeyValue] of [
    [a, '/chat/completions', {}, 'authorization', 'Bearer upstream-secret'],
    [b, '/responses', { service_tier: 'priority', store: false }, 'authorization', 'Bearer fake-oauth-token'],
    [c, '/messages', {}, 'x-api-key', 'upstream-secret'],
  ]) {
    const res = await json(MODEL_API_PATH + path, { model: model.id, ...extra }, { ...auth(bKey), 'X-Untrusted': 'no' });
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
  const byHeader = await json(MODEL_API_PATH + '/chat/completions', { model: a.displayName }, { ...auth(aKey), 'X-Claw-Model-Id': a.id });
  assert.equal(byHeader.status, 200);
  assert.deepEqual(await byHeader.json(), { ok: true });
  assert.equal(captured.body.model, 'same-upstream-name');
  assert.equal(captured.headers['x-claw-model-id'], undefined);
  const badHeader = await json(MODEL_API_PATH + '/chat/completions', { model: a.displayName }, { ...auth(aKey), 'X-Claw-Model-Id': 'not-a-catalog-id' });
  assert.equal(badHeader.status, 400);
  assert.equal((await badHeader.json()).error.code, 'invalid_model_id');
  // Anthropic 风格的 x-api-key 头同样可以承载共享 Key
  const viaHeader = await json(MODEL_API_PATH + '/chat/completions', { model: a.id }, { 'x-api-key': bKey });
  assert.equal(viaHeader.status, 200);

  // 删除 Key：已开始的流正常结束，新请求立即被拒，另一把 Key 不受影响
  const res = await json(MODEL_API_PATH + '/responses', { model: b.id, stream: true }, auth(aKey));
  const reader = res.body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'event: custom\ndata: first\n\n');
  const removed = await sharingOf(await admin(undefined, '/keys/' + (await readSharing()).keys.find(({ key }) => key === aKey).id, 'DELETE'));
  assert.equal(removed.keys.some(({ key }) => key === bKey), true);
  assert.equal(removed.keys.some(({ key }) => key === aKey), false);
  assert.equal((await models(aKey)).status, 401);
  release();
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'event: custom\ndata: last\n\n');
  assert.equal((await reader.read()).done, true);
  assert.equal((await models(bKey)).status, 200);
  const controller = new AbortController();
  const streaming = await fetch(base + MODEL_API_PATH + '/responses', { method: 'POST', headers: {
    ...auth(bKey), 'Content-Type': 'application/json',
  }, body: JSON.stringify({ model: b.id, stream: true }), signal: controller.signal });
  await streaming.body.getReader().read();
  const aborted = once(signal, 'abort', { signal: AbortSignal.timeout(1000) });
  controller.abort();
  await aborted;
});

test('gzip-encoded model request bodies are decompressed and forwarded unchanged', async () => {
  await signIn();
  await admin({ enabled: true });
  const key = (await sharingOf(await admin(undefined, '/keys', 'POST'))).keys.at(-1).key;
  const model = JSON.parse(await (await models(key)).text()).data.find((item) => item.displayName === 'C');
  const payload = { model: model.modelName, messages: [{ role: 'user', content: 'x'.repeat(80_000) }] };
  const compressed = gzipSync(Buffer.from(JSON.stringify(payload)));
  const res = await fetch(base + MODEL_API_PATH + '/messages', {
    method: 'POST',
    headers: { ...auth(key), 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'X-Claw-Model-Id': model.id },
    body: compressed,
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(captured.path, '/v1/messages');
  assert.deepEqual(captured.body, { model: 'same-upstream-name', messages: payload.messages });
  assert.equal(captured.headers['content-encoding'], undefined);
});

test('a key saved by the single-key version keeps working and survives the switch to the list', async () => {
  await signIn();
  const legacy = 'claw_' + 'c'.repeat(64);
  // 旧版落盘形态：sharing.apiKey 单 Key，从未被新代码写过
  await writeFile(relayConfigFile, JSON.stringify({ sharing: { enabled: true, apiKey: legacy } }));
  const read = readSharing;
  const [entry] = (await read()).keys;
  assert.equal(entry.key, legacy);
  assert.equal(typeof entry.name, 'string');
  assert.ok(entry.name.length > 0);
  assert.equal((await models(legacy)).status, 200);
  // 换算出的 id 在落盘之前就保持稳定，否则页面拿着旧 id 去改名 / 删除会落空
  assert.equal((await read()).keys[0].id, entry.id);
  assert.equal((await admin({ name: '旧 Key' }, '/keys/' + entry.id)).status, 200);
  const added = await sharingOf(await admin(undefined, '/keys', 'POST'));
  assert.deepEqual(added.keys.map(({ key }) => key), [legacy, added.keys[1].key]);
  assert.equal(added.keys[0].name, '旧 Key');
  // 新写入只落列表形态：旧字段消失，旧 Key 的值原样保留
  const persisted = JSON.parse(await readFile(relayConfigFile, 'utf8'));
  assert.equal(persisted.sharing.apiKey, undefined);
  assert.deepEqual(persisted.sharing.keys.map(({ key }) => key), added.keys.map(({ key }) => key));
  assert.equal((await models(legacy)).status, 200);
  // 手改坏的数据：格式不合法的 Key 与重复项在读取时被丢弃，不会让鉴权崩溃
  await writeFile(relayConfigFile, JSON.stringify({ sharing: { enabled: true, apiKey: 'not-a-key',
    keys: [{ name: 'ok', key: legacy }, { name: 'dup', key: legacy }, { name: 'bad', key: 'nope' }] } }));
  assert.deepEqual((await read()).keys.map(({ key }) => key), [legacy]);
  assert.equal((await json(MODEL_API_PATH + '/chat/completions', { model: 'A' }, auth('claw_' + 'a'.repeat(64)))).status, 401);
});

test('connecting a remote Claw works without access protection; sharing still requires it', async () => {
  // 访问保护关闭：已登记的 Key 不回显、共享接口不可用；这里显式关闭，单独运行该用例也成立。
  assert.equal((await json('/protoclaw/auth/config', { enabled: false }, { Origin: base, Cookie: cookie }, 'PUT')).status, 200);
  const initial = await fetch(base + management);
  assert.equal(initial.status, 200);
  const initialBody = await initial.json();
  assert.equal(initialBody.authEnabled, false);
  assert.deepEqual(initialBody.sharing, { enabled: false, keys: [], mediaHosting: false });
  const remote = express();
  remote.get(MODEL_API_PATH + '/models', (_req, res) => res.json({ object: 'list', data: [
    { id: 'claw-' + 'a'.repeat(64), object: 'model', displayName: 'Remote A', protocol: 'openai', apiSurface: 'chat' }] }));
  const listener = await listenHttp(remote);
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
    assert.deepEqual(after.sharing, { enabled: false, keys: [], mediaHosting: false });
    assert.equal((await json(management + '/sharing', { enabled: true }, { Origin: base }, 'PUT')).status, 403);
    assert.equal((await json(management + '/keys', {}, { Origin: base }, 'POST')).status, 403);
    assert.equal((await models(key)).status, 403);
  } finally {
    const closed = once(listener, 'close');
    listener.close();
    listener.closeAllConnections();
    await closed;
  }
});

test('a remote Claw under a reverse-proxy sub-path connects and keeps its prefix for calls', async () => {
  assert.equal((await json('/protoclaw/auth/config', { enabled: false }, { Origin: base, Cookie: cookie }, 'PUT')).status, 200);
  const remote = express();
  remote.get('/advclaw' + MODEL_API_PATH + '/models', (_req, res) => res.json({ object: 'list', data: [
    { id: 'claw-' + 'd'.repeat(64), object: 'model', displayName: 'Remote Sub', protocol: 'anthropic' }] }));
  const listener = await listenHttp(remote);
  const host = 'http://127.0.0.1:' + listener.address().port;
  try {
    const key = 'claw_' + 'e'.repeat(64);
    // 从页面上复制或手输的地址可能带结尾斜杠：能连上，保存的是规整后的地址
    const connected = await json(management + '/remote', { origin: host + '/advclaw/', apiKey: key }, { Origin: base }, 'PUT');
    assert.equal(connected.status, 200);
    const body = await connected.json();
    assert.deepEqual(body.remote, { origin: host + '/advclaw', apiKey: key, hasApiKey: true });
    assert.equal(body.models[0].displayName, 'Remote Sub');
    // 导入的模型以保存的前缀为上游基址，调用才能落到 /advclaw/model-api/v1
    const target = resolveModelPresetConfig('Sub', undefined, { presetData: { presets: [{
      name: 'Sub', providerName: 'claw-remote', catalogProvider: 'claw-remote', protocol: 'anthropic',
      model: 'Remote Sub', remoteModelId: body.models[0].id, remoteOrigin: host + '/advclaw' }] } });
    assert.equal(target.config.baseUrl, host + '/advclaw' + MODEL_API_PATH);
  } finally {
    const closed = once(listener, 'close');
    listener.close();
    listener.closeAllConnections();
    await closed;
  }
});

test('remote address keeps a sub-path prefix and still rejects unusable values', () => {
  assert.equal(normalizeRemoteModelOrigin('http://10.0.0.1'), 'http://10.0.0.1');
  assert.equal(normalizeRemoteModelOrigin('http://10.0.0.1/'), 'http://10.0.0.1');
  // 反向代理子路径：保留前缀，去掉结尾斜杠（否则拼出 //model-api/v1）
  assert.equal(normalizeRemoteModelOrigin('http://10.0.0.1/advclaw/'), 'http://10.0.0.1/advclaw');
  assert.equal(normalizeRemoteModelOrigin('http://10.0.0.1/advclaw'), 'http://10.0.0.1/advclaw');
  // 粘贴接口地址会重复拼接，仍拒绝；带查询、凭证或非 http(s) 的地址同样拒绝
  assert.equal(normalizeRemoteModelOrigin('http://10.0.0.1/advclaw' + MODEL_API_PATH), '');
  assert.equal(normalizeRemoteModelOrigin('http://10.0.0.1/advclaw?x=1'), '');
  assert.equal(normalizeRemoteModelOrigin('http://user:pass@10.0.0.1/advclaw'), '');
  assert.equal(normalizeRemoteModelOrigin('ftp://10.0.0.1/advclaw'), '');
  assert.equal(normalizeRemoteModelOrigin('not a url'), '');
});
