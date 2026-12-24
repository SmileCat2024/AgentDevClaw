/**
 * 手机扫码中继（旧 Remote Claw embedded connector）停用后的契约面。
 *
 * 三条独立约束，任何一条回退都是「悄悄恢复旧链路」：
 * 1. 产品宿主不再装配连接器——server.js 不导入、不启动、不持有连接器实例；
 * 2. 历史控制面端点一律只回停用答复，且调用它们不产生任何副作用（不读不写
 *    remote-claw.json、不向中继出站、不注册 body parser）；
 * 3. 连接器核心代码保留原地（保留是为了将来复用，不是还能启动）。
 *
 * 端到端「历史 enabled 配置 + REMOTE_CLAW_* 环境变量都唤不醒连接器」的证据要
 * 真起服务才能看见，放在 test/remote-claw-retired-isolation-check.mjs（opt-in，
 * 显式运行）。本文件只覆盖能在毫秒级判定的部分，进默认 test:core。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  mountRetiredRemoteClawRoutes,
  RETIRED_ENDPOINTS,
  REMOTE_CLAW_RETIRED_CODE,
} from '../server/remote-claw/retired-routes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(path.join(ROOT, relative), 'utf8').replace(/\r\n/g, '\n');
/**
 * 源码断言只针对可执行文本：注释里解释「为什么不再装配连接器」不该被判成装配。
 * 先去掉块注释与整行行注释，再匹配标识符。
 */
const readCode = (relative) => read(relative)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !/^\s*\/\//.test(line))
  .join('\n');

function createMockApp() {
  const routes = [];
  const app = {};
  for (const method of ['get', 'post', 'put', 'delete', 'all', 'patch']) {
    app[method] = (pathname, ...handlers) => routes.push({ method, pathname, handlers });
  }
  return { app, routes };
}

/** 记录答复的最小 res 桩；handler 必须是同步或已 await 完成的纯响应者。 */
function createResponseRecorder() {
  const recorded = { statusCode: null, body: null };
  return {
    recorded,
    res: {
      status(code) { recorded.statusCode = code; return this; },
      json(body) { recorded.body = body; return this; },
    },
  };
}

test('历史控制面六条路径全部只回 410 停用答复，且不挂 body parser', async () => {
  const { app, routes } = createMockApp();
  mountRetiredRemoteClawRoutes(app);

  assert.deepEqual(
    routes.map((route) => `${route.method} ${route.pathname}`).sort(),
    RETIRED_ENDPOINTS.map(([method, pathname]) => `${method} ${pathname}`).sort(),
    '停用答复必须与原控制面路径逐一对应，不多不少',
  );
  // 单 handler = 没有 express.json() 之类的中间件：请求体根本不会被解析。
  assert.deepEqual(routes.map((route) => route.handlers.length), RETIRED_ENDPOINTS.map(() => 1));

  for (const route of routes) {
    const { res, recorded } = createResponseRecorder();
    await route.handlers[0]({ method: route.method.toUpperCase(), path: route.pathname }, res);
    assert.equal(recorded.statusCode, 410, `${route.pathname} 应以 410 表示已停用`);
    assert.equal(recorded.body.ok, false);
    assert.equal(recorded.body.code, REMOTE_CLAW_RETIRED_CODE);
  }
});

test('停用答复不读配置、不出站、不落盘', async () => {
  // 全局 fetch 与 fs 写入都在调用期间成为绊线：旧实现正是在这里读 remote-claw.json、
  // 向中继 POST /api/devices/register、写回 enabled=false。
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async () => { fetchCalls += 1; throw new Error('fetched'); };
  try {
    const { app, routes } = createMockApp();
    mountRetiredRemoteClawRoutes(app);
    for (const route of routes) {
      const { res } = createResponseRecorder();
      await route.handlers[0]({ body: { relayUrl: 'http://127.0.0.1:1' } }, res);
    }
    assert.equal(fetchCalls, 0, '停用答复不得向中继出站');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 模块级静态保证：源码里没有任何配置读写或网络调用面。
  const source = readCode('server/remote-claw/retired-routes.js');
  for (const forbidden of ['readJsonSafe', 'writeFile', 'fetch(', 'REMOTE_CLAW_CONFIG_PATH', 'embedded-connector']) {
    assert.equal(source.includes(forbidden), false, `停用答复模块不得出现 ${forbidden}`);
  }
});

test('产品宿主不再装配连接器；连接器核心代码保留原地', () => {
  const server = readCode('server.js');
  assert.equal(server.includes("server/remote-claw/embedded-connector.js"), false,
    'server.js 不得再导入连接器');
  assert.equal(server.includes('startEmbeddedRemoteClawConnector'), false,
    'server.js 不得再启动连接器');
  assert.equal(server.includes('remoteClawConnector'), false,
    'server.js 不得再持有连接器实例或重启它');
  assert.equal(server.includes('restartRemoteClawConnector'), false,
    '不得保留重启连接器的旁路');
  assert.equal(server.includes('mountRetiredRemoteClawRoutes(app)'), true,
    '停用答复必须在产品宿主上挂载');

  // 核心保留：类与装配入口仍在，供将来复用；这不等于它能被宿主启动。
  const core = read('server/remote-claw/embedded-connector.js');
  assert.match(core, /class EmbeddedRemoteClawConnector/);
  assert.match(core, /export function startEmbeddedRemoteClawConnector/);
});

test('前端不保留可绕过停用的手机配对入口', () => {
  const html = read('public/index.html');
  assert.equal(html.includes('settings-flyout-remote"'), false,
    'index.html 不得再渲染手机配对设置项');

  const kernelEntry = readCode('public/src/modules/kernel-entry.js');
  assert.equal(kernelEntry.includes('remote-claw-settings'), false,
    '装载入口不得再求值该设置模块');

  const appUi = readCode('public/src/app-ui.js');
  assert.equal(appUi.includes('openRemoteClawSettings'), false,
    '设置菜单不得再保留打开该面板的入口');
  assert.equal(existsSync(path.join(ROOT, 'public/src/modules/remote-claw-settings.js')), false,
    '设置模块文件应已删除，不留可被重新引用的残留');
});
