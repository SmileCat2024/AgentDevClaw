/**
 * ui-prefs-client（首屏共享读取）单元测试。
 *
 * 钉什么：同 agentId 的在飞请求合并成一次（rail-customize 与 panel-layout-store
 * 首屏各拉一次同一 URL）；短 TTL 内复用已取回结果；写入后 invalidateUiPrefs
 * 作废缓存且失效之前发出的旧请求不得回写；失败不入缓存。
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const realFetch = globalThis.fetch;
const realWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = realFetch;
  if (realWindow === undefined) delete globalThis.window; else globalThis.window = realWindow;
});

async function loadClient(tag) {
  const mod = await import(`../public/src/modules/ui-prefs-client.js?case=${tag}`);
  mod.__resetUiPrefsClientForTest();
  return mod;
}

test('同 agentId 并发读取合并为一个请求，两个读者拿到同一份 prefs', async () => {
  const client = await loadClient('coalesce');
  const calls = [];
  let release;
  globalThis.fetch = (url) => {
    calls.push(String(url));
    return new Promise((resolve) => {
      release = () => resolve({ ok: true, json: async () => ({ prefs: { presentation: { a: { visible: false } } } }) });
    });
  };
  const first = client.fetchUiPrefs('home');
  const second = client.fetchUiPrefs('home');
  assert.equal(calls.length, 1, '第二个读者必须复用同一条在飞请求');
  assert.deepEqual(calls, ['/api/feature-ui/ui-prefs?agentId=home']);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, { presentation: { a: { visible: false } } });
  assert.equal(a, b, '两个读者共享同一个 prefs 对象');
});

test('TTL 内复用已取回结果；不同 agentId 各拉各的', async () => {
  const client = await loadClient('ttl');
  const calls = [];
  globalThis.fetch = (url) => {
    calls.push(String(url));
    return Promise.resolve({ ok: true, json: async () => ({ prefs: { layout: null } }) });
  };
  await client.fetchUiPrefs('home');
  await client.fetchUiPrefs('home');
  assert.deepEqual(calls, ['/api/feature-ui/ui-prefs?agentId=home'], 'TTL 内命中缓存，不再发请求');
  await client.fetchUiPrefs('programming-helper');
  assert.deepEqual(calls, [
    '/api/feature-ui/ui-prefs?agentId=home',
    '/api/feature-ui/ui-prefs?agentId=programming-helper',
  ]);
});

test('写入后失效：下一次读取重新请求；失效前发出的旧请求不得回写缓存', async () => {
  const client = await loadClient('invalidate');
  const calls = [];
  globalThis.fetch = (url) => {
    calls.push(String(url));
    return Promise.resolve({ ok: true, json: async () => ({ prefs: { layout: { n: calls.length } } }) });
  };
  await client.fetchUiPrefs('home');
  client.invalidateUiPrefs('home');
  await client.fetchUiPrefs('home');
  assert.equal(calls.length, 2, '失效后重新落网');

  // 在飞请求跨越一次失效：响应到达时不写回缓存
  let releaseStale;
  globalThis.fetch = (url) => {
    calls.push(String(url));
    return new Promise((resolve) => {
      releaseStale = () => resolve({ ok: true, json: async () => ({ prefs: { layout: { stale: true } } }) });
    });
  };
  client.invalidateUiPrefs('home');
  const stale = client.fetchUiPrefs('home');
  client.invalidateUiPrefs('home'); // 读取之后、响应之前发生的一次写
  releaseStale();
  assert.deepEqual(await stale, { layout: { stale: true } }, '在飞读者仍拿到自己的结果');
  const callsBefore = calls.length;
  globalThis.fetch = (url) => {
    calls.push(String(url));
    return Promise.resolve({ ok: true, json: async () => ({ prefs: { layout: { fresh: true } } }) });
  };
  const fresh = await client.fetchUiPrefs('home');
  assert.deepEqual(fresh, { layout: { fresh: true } }, '旧响应没进缓存：下次读取拿到新值');
  assert.equal(calls.length, callsBefore + 1);
});

test('请求失败不入缓存，下一次读取重试', async () => {
  const client = await loadClient('failure');
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ prefs: { presentation: {} } }) };
  };
  await assert.rejects(client.fetchUiPrefs('home'), /HTTP 503/);
  assert.deepEqual(await client.fetchUiPrefs('home'), { presentation: {} });
  assert.equal(calls, 2);
});
