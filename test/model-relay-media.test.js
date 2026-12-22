import { listenHttp } from '../local-features/http-test-listener.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import express from 'express';

const dir = await mkdtemp(join(tmpdir(), 'claw-model-relay-media-'));
process.env.AGENTDEV_DATA_DIR = dir;
const { registerAuthRoutes, authMiddleware, stopAuthPersistenceForTest } = await import('../server/auth.js');
const { setupModelRelayRoutes } = await import('../server/routes/model-relay.js');
const { MODEL_API_PATH } = await import('../server/shared/model-relay-config.js');
const { MEDIA_MAX_QUERY_HASHES, MEDIA_PROTOCOL_VERSION, MEDIA_VERSION_HEADER, buildMediaReference } = await import('../server/shared/model-relay-media.js');
const { MediaStore } = await import('../server/model-relay-media-store.js');
const { createRemoteMediaLLM, RemoteMediaError } = await import('../server/model-relay-media-adapter.js');

const management = '/protoclaw/model_relay';
let server, upstream, base, cookie;
let captured = null;
let clock = Date.now();
const mediaStore = new MediaStore({
  root: join(dir, 'media'),
  now: () => clock,
  objectTtlMs: 60_000,
  uploadTtlMs: 60_000,
  maxObjectBytes: 4 * 1024 * 1024,
  storageLimitBytes: 16 * 1024 * 1024,
});

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function pngBytes(seed, size = 64) {
  const body = Buffer.alloc(Math.max(size, 16), seed);
  PNG_HEADER.copy(body, 0);
  return body;
}
const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex');

before(async () => {
  const app = express();
  app.use(authMiddleware);
  registerAuthRoutes(app, express);
  const fake = express();
  fake.post(/.*/, express.json({ limit: '32mb' }), (req, res) => {
    captured = { path: req.path, headers: req.headers, body: req.body };
    res.json({ ok: true });
  });
  upstream = await listenHttp(fake);
  const target = 'http://127.0.0.1:' + upstream.address().port;
  setupModelRelayRoutes(app, express, {
    readPresets: () => ({ providers: [
      { name: 'provider', apiKey: 'upstream-secret', endpoints: { openai: target + '/v1', anthropic: target + '/v1' } },
    ], presets: [
      { name: 'Chat', protocol: 'openai', providerName: 'provider', model: 'chat-model', vision: true },
      { name: 'Anth', protocol: 'anthropic', providerName: 'provider', model: 'anth-model', vision: true },
      { name: 'Resp', protocol: 'openai', apiSurface: 'responses', providerName: 'provider', model: 'resp-model', vision: true },
    ] }),
    mediaStore,
    getTokens: () => ({ access_token: 'fake-token' }),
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
function admin(body, url = '/sharing', method = 'PUT') {
  return fetch(base + management + url, { method, headers: { Origin: base, Cookie: cookie,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
function auth(key) { return { Authorization: 'Bearer ' + key }; }
const readSharing = () => fetch(base + management, { headers: { Cookie: cookie } }).then((r) => r.json()).then((d) => d.sharing);
async function signIn() {
  const login = await json('/protoclaw/auth/config', { enabled: true, password: 'fixture-pass' }, { Origin: base, ...(cookie ? { Cookie: cookie } : {}) }, 'PUT');
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie').split(';')[0];
}
async function shareKey() {
  const response = await admin(undefined, '/keys', 'POST');
  assert.equal(response.status, 200);
  const keys = (await response.json()).sharing.keys;
  return keys.at(-1).key;
}
function mediaHeaders(key, extra = {}) {
  return { ...auth(key), [MEDIA_VERSION_HEADER]: String(MEDIA_PROTOCOL_VERSION), ...extra };
}
async function queryMedia(key, hashes) {
  const res = await json(MODEL_API_PATH + '/media/query', { hashes }, mediaHeaders(key));
  return { status: res.status, body: await res.json() };
}
async function uploadMedia(key, bytes, mediaType = 'image/png') {
  const hash = hashOf(bytes);
  const begin = await json(MODEL_API_PATH + '/media/uploads', { hash, size: bytes.length, mediaType }, mediaHeaders(key));
  assert.equal(begin.status, 200);
  const plan = await begin.json();
  if (plan.complete) return { hash, plan };
  let offset = 0;
  for (let index = 0; index < plan.chunks; index++) {
    const chunk = bytes.subarray(offset, offset + plan.chunkSize);
    offset += plan.chunkSize;
    const put = await fetch(`${base}${MODEL_API_PATH}/media/uploads/${plan.uploadId}/chunks/${index}`, {
      method: 'PUT', headers: mediaHeaders(key, { 'Content-Type': 'application/octet-stream' }), body: chunk,
    });
    assert.equal(put.status, 200);
  }
  const finish = await json(MODEL_API_PATH + `/media/uploads/${plan.uploadId}/finish`, { hash }, mediaHeaders(key));
  return { hash, plan, finishStatus: finish.status, finishBody: await finish.json() };
}
async function catalog(key) {
  const res = await fetch(base + MODEL_API_PATH + '/models', { headers: auth(key) });
  return res.json();
}

test('media hosting is opt-in: disabled by default, hidden from the catalog and refuses media calls', async () => {
  await signIn();
  assert.equal((await admin({ enabled: true })).status, 200);
  assert.equal((await readSharing()).mediaHosting, false);
  const key = await shareKey();
  // 关闭时目录不声明能力，对端据此知道「不支持」
  assert.equal((await catalog(key)).mediaHosting, undefined);
  assert.equal((await queryMedia(key, [hashOf(pngBytes(1))])).status, 403);
  const refused = await queryMedia(key, [hashOf(pngBytes(1))]);
  assert.equal((await refused.body).error.code, 'media_hosting_disabled');

  const toggled = await admin({ mediaHosting: true });
  assert.equal(toggled.status, 200);
  assert.equal((await readSharing()).mediaHosting, true);
  assert.deepEqual((await catalog(key)).mediaHosting, { version: MEDIA_PROTOCOL_VERSION });
  // 版本请求头必须匹配
  const wrongVersion = await json(MODEL_API_PATH + '/media/query', { hashes: [] },
    { ...auth(key), [MEDIA_VERSION_HEADER]: '999' });
  assert.equal(wrongVersion.status, 400);
  assert.equal((await wrongVersion.json()).error.code, 'media_version_unsupported');
});

test('an enabled preset with no images makes no media calls; a disabled preset keeps the native chain', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  let mediaCalls = 0;
  let innerMessages = null;
  const fetchSpy = (url, init) => {
    if (String(url).includes('/media')) mediaCalls += 1;
    return fetch(url, init);
  };
  const inner = { modelName: 'chat-model', chat: async (messages) => { innerMessages = messages; return { content: 'ok' }; } };
  const adapter = createRemoteMediaLLM(inner, { baseUrl: remoteBase, apiKey: key, vision: true, fetchImpl: fetchSpy });
  await adapter.chat([{ role: 'user', content: 'hello' }], [], {});
  assert.equal(mediaCalls, 0);
  assert.deepEqual(innerMessages, [{ role: 'user', content: 'hello' }]);
  // 非视觉模式与只有普通外部 URL 的请求同样不产生媒体调用
  const noVision = createRemoteMediaLLM(inner, { baseUrl: remoteBase, apiKey: key, vision: false, fetchImpl: fetchSpy });
  await noVision.chat([{ role: 'user', content: 'x', images: [{ base64: pngBytes(30).toString('base64'), mediaType: 'image/png' }] }], [], {});
  await adapter.chat([{ role: 'user', content: 'x', images: [{ url: 'https://cdn.example.com/a.png', source: 'a.png' }] }], [], {});
  assert.equal(mediaCalls, 0);

  // 连接远端（保存连接后 resolver 才能解析远程预设）
  const connected = await json(management + '/remote', { origin: base, apiKey: key }, { Origin: base, Cookie: cookie }, 'PUT');
  assert.equal(connected.status, 200);
  assert.equal((await connected.json()).mediaHosting.version, MEDIA_PROTOCOL_VERSION);
  // 未启用托管的远程预设不经过适配器；启用后包装原生客户端（modelName 由包装器持有）
  const { resolveModelPresetConfig, resolveModelPresetLLM } = await import('../server/model-preset-resolver.js');
  const preset = { name: 'R', providerName: 'claw-remote', catalogProvider: 'claw-remote', protocol: 'openai',
    model: 'chat-model', remoteModelId: 'claw-' + 'a'.repeat(64), remoteOrigin: base, remoteMedia: false };
  assert.equal(resolveModelPresetConfig('R', undefined, { presetData: { presets: [preset] } }).config.baseUrl, base + MODEL_API_PATH);
  const plain = resolveModelPresetLLM('R', undefined, { presetData: { presets: [preset] } });
  assert.equal(Object.prototype.hasOwnProperty.call(plain.llm, 'modelName'), false);
  const wrapped = resolveModelPresetLLM('R', undefined, { presetData: { presets: [{ ...preset, remoteMedia: true }] } });
  assert.equal(Object.prototype.hasOwnProperty.call(wrapped.llm, 'modelName'), true);
  assert.equal(wrapped.llm.modelName, 'chat-model');
});

test('the adapter uploads only missing images and swaps them for hosted references in the request copy only', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  const fileBytes = pngBytes(2, 80);
  const filePath = join(dir, 'local-image.png');
  await writeFile(filePath, fileBytes);
  const inlineBytes = pngBytes(3, 48);
  const externalUrl = 'https://cdn.example.com/picture.png';
  const messages = [
    { role: 'user', content: 'look', images: [
      { path: filePath, mediaType: 'image/png', source: 'local.png' },
      { base64: inlineBytes.toString('base64'), mediaType: 'image/png', source: 'inline.png' },
      { url: externalUrl, source: 'external.png' },
    ] },
    { role: 'assistant', content: 'tool', toolCalls: [{ id: 'c1', name: 'read_image', arguments: {} }] },
    { role: 'tool', content: '{"success":true}', toolCallId: 'c1', images: [
      { path: filePath, mediaType: 'image/png', source: 'tool.png' },
    ] },
  ];
  const snapshot = JSON.stringify(messages);
  let prepared = null;
  let mediaCalls = [];
  const inner = { modelName: 'chat-model', chat: async (msgs) => { prepared = msgs; return { content: 'ok' }; } };
  const adapter = createRemoteMediaLLM(inner, {
    baseUrl: remoteBase, apiKey: key, vision: true,
    fetchImpl: (url, init) => { mediaCalls.push(String(url)); return fetch(url, init); },
  });
  await adapter.chat(messages, [], {});
  // 会话消息未被修改（原图路径原样保留）
  assert.equal(JSON.stringify(messages), snapshot);
  // 本地图片换成托管引用，外部 URL 保持不变
  const userImages = prepared[0].images;
  // 引用必须符合协议字面格式：<origin>/model-api/v1/media/<hash>，不能重复 /model-api/v1
  assert.equal(userImages[0].url, base + MODEL_API_PATH + '/media/' + hashOf(fileBytes));
  assert.equal(userImages[0].url, buildMediaReference(remoteBase, hashOf(fileBytes)));
  assert.equal(userImages[0].path, undefined);
  assert.equal(userImages[1].url, base + MODEL_API_PATH + '/media/' + hashOf(inlineBytes));
  assert.deepEqual(userImages[2], messages[0].images[2]);
  assert.equal(prepared[2].images[0].url, base + MODEL_API_PATH + '/media/' + hashOf(fileBytes));
  // 第二次调用只做批量确认，不再补传
  mediaCalls = [];
  await adapter.chat(messages, [], {});
  assert.equal(mediaCalls.length, 1);
  assert.match(mediaCalls[0], /\/media\/query$/);
  // 查询确认依据的是共享端存储：确实存在
  assert.deepEqual((await queryMedia(key, [hashOf(fileBytes), hashOf(inlineBytes)])).body.present.sort(),
    [hashOf(inlineBytes), hashOf(fileBytes)].sort());
});

test('the shared host restores hosted references back to native inline images for all three protocols', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const bytes = pngBytes(4, 96);
  const uploaded = await uploadMedia(key, bytes);
  assert.equal(uploaded.finishStatus, 200);
  const ref = base + MODEL_API_PATH + '/media/' + uploaded.hash;
  assert.equal(ref, buildMediaReference(base + MODEL_API_PATH, uploaded.hash));
  const dataUri = `data:image/png;base64,${bytes.toString('base64')}`;
  const cat = await catalog(key);
  const byName = Object.fromEntries(cat.data.map((m) => [m.displayName, m]));
  const header = (id) => ({ 'X-Claw-Model-Id': id });

  // Anthropic Messages：用户图片与 tool_result 内图片
  const anth = await json(MODEL_API_PATH + '/messages', { model: 'm', messages: [
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image', source: { type: 'url', url: ref } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [
      { type: 'text', text: 'out' }, { type: 'image', source: { type: 'url', url: ref } }] }] },
  ] }, { ...auth(key), ...header(byName.Anth.id) });
  assert.equal(anth.status, 200);
  assert.deepEqual(captured.body.messages[0].content[1].source, { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') });
  assert.deepEqual(captured.body.messages[1].content[0].content[1].source, { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') });

  // OpenAI Chat Completions
  const chat = await json(MODEL_API_PATH + '/chat/completions', { model: 'm', messages: [
    { role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: ref, detail: 'auto' } }] },
  ] }, { ...auth(key), ...header(byName.Chat.id) });
  assert.equal(chat.status, 200);
  assert.deepEqual(captured.body.messages[0].content[1].image_url, { url: dataUri, detail: 'auto' });

  // OpenAI Responses
  const resp = await json(MODEL_API_PATH + '/responses', { model: 'm', input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }, { type: 'input_image', image_url: ref, detail: 'auto' }] },
  ] }, { ...auth(key), ...header(byName.Resp.id) });
  assert.equal(resp.status, 200);
  assert.deepEqual(captured.body.input[0].content[1], { type: 'input_image', image_url: dataUri, detail: 'auto' });

  // 普通外部 URL 原样透传
  const external = 'https://cdn.example.com/pic.png';
  const passthru = await json(MODEL_API_PATH + '/chat/completions', { model: 'm', messages: [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: external } }] },
  ] }, { ...auth(key), ...header(byName.Chat.id) });
  assert.equal(passthru.status, 200);
  assert.equal(captured.body.messages[0].content[0].image_url.url, external);
});

test('key partitions are isolated: another key cannot see or restore a copy with the same hash', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const ownerKey = await shareKey();
  const otherKey = await shareKey();
  const bytes = pngBytes(5, 72);
  const uploaded = await uploadMedia(ownerKey, bytes);
  assert.equal(uploaded.finishStatus, 200);
  assert.deepEqual((await queryMedia(ownerKey, [uploaded.hash])).body.present, [uploaded.hash]);
  assert.deepEqual((await queryMedia(otherKey, [uploaded.hash])).body.present, []);
  // 改名不改变分区：分区由 Key id 决定
  const ownerEntry = (await readSharing()).keys.find((entry) => entry.key === ownerKey);
  assert.equal((await admin({ name: '改名后的 Key' }, '/keys/' + ownerEntry.id)).status, 200);
  assert.deepEqual((await queryMedia(ownerKey, [uploaded.hash])).body.present, [uploaded.hash]);

  const cat = await catalog(ownerKey);
  const chatModel = cat.data.find((m) => m.displayName === 'Chat');
  const ref = buildMediaReference(base + MODEL_API_PATH, uploaded.hash);
  captured = null;
  const denied = await json(MODEL_API_PATH + '/chat/completions', { model: 'm', messages: [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: ref } }] },
  ] }, { ...auth(otherKey), 'X-Claw-Model-Id': chatModel.id });
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).error.code, 'media_unavailable');
  assert.equal(captured, null);
});

test('corrupt chunks, mismatched hashes or media types, and malformed references never reach upstream', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const good = pngBytes(6, 40);
  const hash = hashOf(good);
  const begin = async (body) => json(MODEL_API_PATH + '/media/uploads', body, mediaHeaders(key));
  const finish = async (uploadId, declaredHash) => json(MODEL_API_PATH + `/media/uploads/${uploadId}/finish`,
    { hash: declaredHash }, mediaHeaders(key));

  // 错误分片长度
  let plan = await (await begin({ hash, size: good.length, mediaType: 'image/png' })).json();
  let put = await fetch(`${base}${MODEL_API_PATH}/media/uploads/${plan.uploadId}/chunks/0`, {
    method: 'PUT', headers: mediaHeaders(key, { 'Content-Type': 'application/octet-stream' }), body: good.subarray(0, 8),
  });
  assert.equal(put.status, 400);
  assert.equal((await put.json()).error.code, 'invalid_chunk_size');

  // 内容与声明哈希不符
  await fetch(`${base}${MODEL_API_PATH}/media/uploads/${plan.uploadId}/chunks/0`, {
    method: 'PUT', headers: mediaHeaders(key, { 'Content-Type': 'application/octet-stream' }), body: Buffer.alloc(good.length, 7),
  });
  let bad = await finish(plan.uploadId, hash);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, 'content_mismatch');

  // 媒体类型与内容不符
  plan = await (await begin({ hash, size: good.length, mediaType: 'image/jpeg' })).json();
  await fetch(`${base}${MODEL_API_PATH}/media/uploads/${plan.uploadId}/chunks/0`, {
    method: 'PUT', headers: mediaHeaders(key, { 'Content-Type': 'application/octet-stream' }), body: good,
  });
  bad = await finish(plan.uploadId, hash);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error.code, 'media_type_mismatch');

  // 不完整上传
  plan = await (await begin({ hash, size: good.length, mediaType: 'image/png' })).json();
  bad = await finish(plan.uploadId, hash);
  assert.equal(bad.status, 409);
  assert.equal((await bad.json()).error.code, 'incomplete_upload');

  // 上游从未收到请求
  assert.equal(captured, null);

  // 发布后再发带缺失引用 / 畸形引用的正式请求：转发前拒绝
  const uploaded = await uploadMedia(key, good);
  assert.equal(uploaded.finishStatus, 200);
  const cat = await catalog(key);
  const chatModel = cat.data.find((m) => m.displayName === 'Chat');
  const missing = buildMediaReference(base + MODEL_API_PATH, hashOf(pngBytes(99)));
  let res = await json(MODEL_API_PATH + '/chat/completions', { model: 'm', messages: [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: missing } }] },
  ] }, { ...auth(key), 'X-Claw-Model-Id': chatModel.id });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error.code, 'media_unavailable');
  res = await json(MODEL_API_PATH + '/chat/completions', { model: 'm', messages: [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: refWithUpperHash(missing) } }] },
  ] }, { ...auth(key), 'X-Claw-Model-Id': chatModel.id });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, 'invalid_media_reference');
  assert.equal(captured, null);
});

function refWithUpperHash(ref) {
  return ref.slice(0, -64) + ref.slice(-64).toUpperCase();
}

test('concurrent uploads of the same content converge into one object and chunks can be resent idempotently', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const bytes = pngBytes(12, 50);
  const hash = hashOf(bytes);
  const begin = async () => {
    const res = await json(MODEL_API_PATH + '/media/uploads', { hash, size: bytes.length, mediaType: 'image/png' }, mediaHeaders(key));
    assert.equal(res.status, 200);
    return res.json();
  };
  const [first, second] = await Promise.all([begin(), begin()]);
  assert.notEqual(first.uploadId, second.uploadId);
  for (const plan of [first, second]) {
    for (let resend = 0; resend < 2; resend++) {
      const put = await fetch(`${base}${MODEL_API_PATH}/media/uploads/${plan.uploadId}/chunks/0`, {
        method: 'PUT', headers: mediaHeaders(key, { 'Content-Type': 'application/octet-stream' }), body: bytes,
      });
      assert.equal(put.status, 200);
    }
  }
  const finish = (plan) => json(MODEL_API_PATH + `/media/uploads/${plan.uploadId}/finish`, { hash }, mediaHeaders(key));
  const [finishedA, finishedB] = await Promise.all([finish(first), finish(second)]);
  assert.equal(finishedA.status, 200);
  assert.equal(finishedB.status, 200);
  assert.deepEqual((await finishedA.json()).object, { hash, size: bytes.length, mediaType: 'image/png' });
  assert.deepEqual((await finishedB.json()).object, { hash, size: bytes.length, mediaType: 'image/png' });
  assert.deepEqual((await queryMedia(key, [hash])).body.present, [hash]);
  // 已存在时再次发起补传直接返回完成态
  const again = await begin();
  assert.equal(again.complete, true);
  assert.equal(again.object.hash, hash);
});

test('expired copies are reclaimed and re-uploaded on demand; revocation reclaims the partition', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  const bytes = pngBytes(7, 56);
  const filePath = join(dir, 'expiring.png');
  await writeFile(filePath, bytes);
  const messages = [{ role: 'user', content: 'see', images: [{ path: filePath, mediaType: 'image/png', source: 'expiring.png' }] }];
  let mediaCalls = [];
  const inner = { chat: async () => ({ content: 'ok' }) };
  const adapter = createRemoteMediaLLM(inner, {
    baseUrl: remoteBase, apiKey: key, vision: true,
    fetchImpl: (url, init) => { mediaCalls.push(String(url)); return fetch(url, init); },
  });
  await adapter.chat(messages, [], {});
  assert.equal(mediaCalls.filter((url) => url.endsWith('/uploads')).length, 1);
  // 超过保留期后对象被回收：查询返回缺失，适配器重新补传
  clock += 120_000;
  assert.deepEqual((await queryMedia(key, [hashOf(bytes)])).body.present, []);
  mediaCalls = [];
  await adapter.chat(messages, [], {});
  assert.equal(mediaCalls.filter((url) => url.endsWith('/uploads')).length, 1);
  assert.equal(mediaCalls.filter((url) => url.endsWith('/finish')).length, 1);
  assert.deepEqual((await queryMedia(key, [hashOf(bytes)])).body.present, [hashOf(bytes)]);

  // 查询后对象被清理：共享端在转发前拒绝（不发正式请求给上游）
  const cat = await catalog(key);
  const chatModel = cat.data.find((m) => m.displayName === 'Chat');
  const ref = buildMediaReference(remoteBase, hashOf(bytes));
  clock += 120_000;
  captured = null;
  const late = await json(MODEL_API_PATH + '/chat/completions', { model: 'm', messages: [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: ref } }] },
  ] }, { ...auth(key), 'X-Claw-Model-Id': chatModel.id });
  assert.equal(late.status, 409);
  assert.equal((await late.json()).error.code, 'media_unavailable');
  assert.equal(captured, null);

  // 撤销 Key：分区目录被回收，旧 Key 立刻失效
  await uploadMedia(key, bytes);
  const partition = (await readSharing()).keys.find((entry) => entry.key === key).id;
  await access(join(dir, 'media', partition));
  const entry = (await readSharing()).keys.find((item) => item.key === key);
  const removed = await admin(undefined, '/keys/' + entry.id, 'DELETE');
  assert.equal(removed.status, 200);
  await assert.rejects(access(join(dir, 'media', partition)));
  assert.equal((await queryMedia(key, [hashOf(bytes)])).status, 401);
});

test('a query-confirmed image cleaned up before the request is rejected by the shared host without retrying', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  const bytes = pngBytes(8, 44);
  const filePath = join(dir, 'race.png');
  await writeFile(filePath, bytes);
  const uploaded = await uploadMedia(key, bytes);
  assert.equal(uploaded.finishStatus, 200);
  const cat = await catalog(key);
  const chatModel = cat.data.find((m) => m.displayName === 'Chat');
  let innerStatus = null;
  const inner = { chat: async (prepared) => {
    const res = await json(MODEL_API_PATH + '/chat/completions', { model: 'm', messages: [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: prepared[0].images[0].url } }] },
    ] }, { ...auth(key), 'X-Claw-Model-Id': chatModel.id });
    innerStatus = res.status;
    return { content: 'ok' };
  } };
  const adapter = createRemoteMediaLLM(inner, { baseUrl: remoteBase, apiKey: key, vision: true, fetchImpl: async (url, init) => {
    // 适配器查询确认后、正式请求发出前让对象过期
    const response = await fetch(url, init);
    if (String(url).endsWith('/query')) clock += 120_000;
    return response;
  } });
  captured = null;
  await adapter.chat([{ role: 'user', content: 'see', images: [{ path: filePath, mediaType: 'image/png', source: 'race.png' }] }], [], {});
  assert.equal(innerStatus, 409);
  assert.equal(captured, null);
});

test('preparation failures are explicit and never fall back to inline base64 or send the model request', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  let innerCalled = 0;
  const inner = { chat: async () => { innerCalled += 1; return { content: 'ok' }; } };
  const imageMessage = (path) => [{ role: 'user', content: 'see', images: [{ path, mediaType: 'image/png', source: 'x.png' }] }];

  // 原件缺失
  const missingFile = join(dir, 'does-not-exist.png');
  let adapter = createRemoteMediaLLM(inner, { baseUrl: remoteBase, apiKey: key, vision: true, retryDelayMs: 0 });
  await assert.rejects(adapter.chat(imageMessage(missingFile), [], {}),
    (error) => error instanceof RemoteMediaError && error.code === 'media_source_missing');
  assert.equal(innerCalled, 0);

  // 共享端关闭托管
  const goodPath = join(dir, 'bad-config.png');
  await writeFile(goodPath, pngBytes(9, 40));
  await admin({ mediaHosting: false });
  await assert.rejects(adapter.chat(imageMessage(goodPath), [], {}),
    (error) => error instanceof RemoteMediaError && error.code === 'media_hosting_disabled');
  assert.equal(innerCalled, 0);
  await admin({ mediaHosting: true });

  // Key 被共享端拒绝（用不存在的 Key 调媒体接口）
  const rejected = createRemoteMediaLLM(inner, { baseUrl: remoteBase, apiKey: 'claw_' + 'f'.repeat(64), vision: true, retryDelayMs: 0 });
  await assert.rejects(rejected.chat(imageMessage(goodPath), [], {}),
    (error) => error instanceof RemoteMediaError && error.code === 'media_key_rejected');
  assert.equal(innerCalled, 0);

  // 对端不支持 / 版本不兼容：模拟旧共享端与不兼容目录
  const fakeOrigin = 'http://127.0.0.1:1';
  const unsupported = createRemoteMediaLLM(inner, { baseUrl: fakeOrigin + MODEL_API_PATH, apiKey: key, vision: true,
    retryDelayMs: 0, fetchImpl: async (url) => {
      if (String(url).endsWith('/media/query')) return new Response('Not Found', { status: 404 });
      return new Response('unexpected', { status: 500 });
    } });
  await assert.rejects(unsupported.chat(imageMessage(goodPath), [], {}),
    (error) => error instanceof RemoteMediaError && error.code === 'media_hosting_unsupported');
  assert.equal(innerCalled, 0);

  const versionMismatch = createRemoteMediaLLM(inner, { baseUrl: fakeOrigin + MODEL_API_PATH, apiKey: key, vision: true,
    retryDelayMs: 0, fetchImpl: async () => Response.json({ version: MEDIA_PROTOCOL_VERSION + 1, present: [] }) });
  await assert.rejects(versionMismatch.chat(imageMessage(goodPath), [], {}),
    (error) => error instanceof RemoteMediaError && error.code === 'media_version_unsupported');
  assert.equal(innerCalled, 0);

  // 取消调用同时停止准备，不发正式请求
  const controller = new AbortController();
  controller.abort();
  adapter = createRemoteMediaLLM(inner, { baseUrl: remoteBase, apiKey: key, vision: true, retryDelayMs: 0 });
  await assert.rejects(adapter.chat(imageMessage(goodPath), [], { signal: controller.signal }));
  assert.equal(innerCalled, 0);
});

test('transient media failures are retried a bounded number of times; exhausted retries fail clearly', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  const bytes = pngBytes(10, 40);
  let attempts = 0;
  let sawQuery = false;
  const adapter = createRemoteMediaLLM({ chat: async () => ({ content: 'ok' }) }, {
    baseUrl: remoteBase, apiKey: key, vision: true, retries: 2, retryDelayMs: 1,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/media/query')) {
        sawQuery = true;
        attempts += 1;
        if (attempts < 3) return new Response('busy', { status: 503 });
      }
      return fetch(url, init);
    },
  });
  await adapter.chat([{ role: 'user', content: 'x', images: [{ base64: bytes.toString('base64'), mediaType: 'image/png' }] }], [], {});
  assert.equal(sawQuery, true);
  assert.equal(attempts, 3);

  let deadAttempts = 0;
  const exhausted = createRemoteMediaLLM({ chat: async () => ({ content: 'ok' }) }, {
    baseUrl: remoteBase, apiKey: key, vision: true, retries: 1, retryDelayMs: 1,
    fetchImpl: async () => { deadAttempts += 1; return new Response('down', { status: 502 }); },
  });
  await assert.rejects(exhausted.chat([{ role: 'user', content: 'x', images: [{ base64: bytes.toString('base64'), mediaType: 'image/png' }] }], [], {}),
    (error) => error instanceof RemoteMediaError && error.code === 'media_retries_exhausted');
  assert.equal(deadAttempts, 2);
});

test('restore enforces the per-request expansion limit by reference occurrences', async () => {
  const { restoreHostedMedia, MediaReferenceError } = await import('../server/model-relay-media-restore.js');
  const partition = 'a'.repeat(16);
  const store = new MediaStore({ root: join(dir, 'expansion-media') });
  const bytes = pngBytes(11, 64);
  const hash = hashOf(bytes);
  const meta = { size: bytes.length, mediaType: 'image/png', createdAt: Date.now() };
  const { mkdir, writeFile: write } = await import('node:fs/promises');
  await mkdir(join(dir, 'expansion-media', partition, 'objects'), { recursive: true });
  await write(join(dir, 'expansion-media', partition, 'objects', hash), bytes);
  await write(join(dir, 'expansion-media', partition, 'objects', hash + '.json'), JSON.stringify(meta));
  const ref = buildMediaReference('https://host/model-api/v1', hash);
  const makeBody = (count) => ({ messages: [{ role: 'user', content: Array.from({ length: count }, () => ({ type: 'image_url', image_url: { url: ref } })) }] });
  // 两次引用两倍展开量：限值只够一次
  await assert.rejects(
    restoreHostedMedia(makeBody(2), 'chat', { partition, store, maxTotalBytes: bytes.length }),
    (error) => error instanceof MediaReferenceError && error.code === 'media_expansion_limit',
  );
  const ok = await restoreHostedMedia(makeBody(1), 'chat', { partition, store, maxTotalBytes: bytes.length });
  assert.equal(ok.restored, 1);
  assert.equal(ok.expandedBytes, bytes.length);
});


test('literal reference parsing handles encoded sub-paths and rejects malformed references', async () => {
  const { parseMediaReference } = await import('../server/shared/model-relay-media.js');
  const hash = 'a'.repeat(64);
  assert.deepEqual(parseMediaReference(`https://host/advclaw/model-api/v1/media/${hash}`), { kind: 'reference', hash });
  assert.deepEqual(parseMediaReference(`https://host/adv%20claw/model-api/v1/media/${hash}`), { kind: 'reference', hash });
  assert.deepEqual(parseMediaReference('https://cdn.example.com/pic.png'), { kind: 'external' });
  for (const bad of [
    `https://host/model-api/v1/media/${hash}?x=1`,
    `https://user:pass@host/model-api/v1/media/${hash}`,
    `https://host/model-api/v1/media/${hash}#frag`,
    `https://host/model-api/v1/media/${hash}/extra`,
    `https://host/model-api/v1/media/${'g'.repeat(64)}`,
  ]) {
    assert.equal(parseMediaReference(bad).kind, 'invalid', bad);
  }
});

test('temporary uploads count against the per-key storage quota', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  // 测试用 mediaStore 限额 16 MiB、单对象 4 MiB：四次未完成上传即占满配额
  const begin = (seed) => json(MODEL_API_PATH + '/media/uploads',
    { hash: hashOf(pngBytes(seed)), size: 4 * 1024 * 1024, mediaType: 'image/png' }, mediaHeaders(key));
  for (const seed of [21, 22, 23, 24]) assert.equal((await begin(seed)).status, 200);
  const rejected = await begin(25);
  assert.equal(rejected.status, 413);
  assert.equal((await rejected.json()).error.code, 'storage_quota_exceeded');
});

test('finish response loss recovers by querying the published object instead of reporting an unsupported host', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  const bytes = pngBytes(13, 40);
  const hash = hashOf(bytes);
  let finishAttempts = 0;
  const adapter = createRemoteMediaLLM({ chat: async () => ({ content: 'ok' }) }, {
    baseUrl: remoteBase, apiKey: key, vision: true, retries: 1, retryDelayMs: 1,
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.endsWith('/finish')) {
        finishAttempts += 1;
        if (finishAttempts === 1) {
          // 共享端已发布对象，但响应在回程丢失
          await fetch(url, init);
          throw new TypeError('socket hang up');
        }
        return fetch(url, init); // 重试时上传目录已回收，得到 404 upload_not_found
      }
      return fetch(url, init);
    },
  });
  await adapter.chat([{ role: 'user', content: 'x', images: [{ base64: bytes.toString('base64'), mediaType: 'image/png' }] }], [], {});
  assert.equal(finishAttempts, 2);
  assert.deepEqual((await queryMedia(key, [hash])).body.present, [hash]);
});

test('adapter batches media queries when a request carries more than 512 unique images', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  const images = Array.from({ length: MEDIA_MAX_QUERY_HASHES + 1 }, (_, i) => {
    const bytes = Buffer.alloc(16, 1);
    PNG_HEADER.copy(bytes);
    bytes.writeUInt32BE(i, 12);
    return { base64: bytes.toString('base64'), mediaType: 'image/png' };
  });
  const querySizes = [];
  let prepared = null;
  const adapter = createRemoteMediaLLM({ chat: async (messages) => { prepared = messages; return { content: 'ok' }; } }, {
    baseUrl: remoteBase, apiKey: key, vision: true, retryDelayMs: 0,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/media/query')) {
        const body = JSON.parse(init.body);
        querySizes.push(body.hashes.length);
        return Response.json({ version: MEDIA_PROTOCOL_VERSION, present: body.hashes });
      }
      throw new Error('unexpected request ' + url);
    },
  });
  await adapter.chat([{ role: 'user', content: 'x', images }], [], {});
  assert.deepEqual(querySizes, [MEDIA_MAX_QUERY_HASHES, 1]);
  assert.equal(prepared[0].images.length, MEDIA_MAX_QUERY_HASHES + 1);
});

test('multi-chunk uploads reassemble correctly across the adapter and shared host', async () => {
  await admin({ enabled: true, mediaHosting: true });
  const key = await shareKey();
  const remoteBase = base + MODEL_API_PATH;
  const bytes = Buffer.concat([PNG_HEADER, Buffer.alloc(2_300_000, 5)]);
  const filePath = join(dir, 'large.png');
  await writeFile(filePath, bytes);
  let chunkPuts = 0;
  const adapter = createRemoteMediaLLM({ chat: async () => ({ content: 'ok' }) }, {
    baseUrl: remoteBase, apiKey: key, vision: true, retryDelayMs: 0,
    fetchImpl: (url, init) => {
      if (String(url).includes('/chunks/')) chunkPuts += 1;
      return fetch(url, init);
    },
  });
  await adapter.chat([{ role: 'user', content: 'x', images: [{ path: filePath, mediaType: 'image/png', source: 'large.png' }] }], [], {});
  assert.equal(chunkPuts, 3);
  assert.deepEqual((await queryMedia(key, [hashOf(bytes)])).body.present, [hashOf(bytes)]);
});
