/**
 * 真实浏览器回归：贴底且「跟随最新」开启时，收起工具块不得打断跟随。
 *
 * 用户报告的现象：跟随开启、视口钉在底部 → 点行级「收起」→ 跟随被关；展开无感。
 * 机制：收起使内容收缩，浏览器把 scrollTop 钳制到新底部，并异步派发一次位移
 * 方向为「向上」的 scroll 事件；点击按钮的 pointerdown 已登记手动滚动意图，
 * 跟随判定（chat-scroll.js）把这次钳制当成用户上滚。展开只增高、不产生向上
 * 位移，所以同一判定不触发。
 *
 * 装置（隔离纪律同 test/p2-production-boot-browser-check.mjs）：真实
 * public/index.html + 真实模块图 + 真实 CSS + 真实 vendor 资产；HTTP 契约全部
 * mock，不启动 Claw、不连 ViewerWorker、不读真实用户数据目录、不写仓库。
 * 会话里带一条长工具结果（默认折叠），用真实鼠标点击行级展开 / 收起按钮。
 *
 * 用法：node test/chat-follow-collapse-browser-check.mjs
 *       浏览器默认 msedge；PLAYWRIGHT_CHANNEL=chrome 可换通道，
 *       PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH 可指定可执行文件。
 * 退出码 0 = 全部通过。
 */
/* global document, requestAnimationFrame */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright';
import { createHomeDesktopResponses } from './claw-home-desktop-mocks.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const INDEX_HTML = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');

/** 与 server.js 的 vendorMounts 同口径：vendor 资产来自 node_modules。 */
const VENDOR_MOUNTS = {
  '/vendor/marked/lib': 'marked/lib',
  '/vendor/hljs': '@highlightjs/cdn-assets',
  '/vendor/github-markdown-css': 'github-markdown-css',
  '/vendor/katex/dist': 'katex/dist',
  '/vendor/diff2html/bundles': 'diff2html/bundles',
};

const MIME = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

/** 工作区快照：字段对齐 server/routes/agent-connected.js 的 prebuilt 投影。 */
const WORKSPACE = {
  id: 'programming-helper',
  name: '编程小助手',
  source: 'prebuilt',
  status: 'running',
  connected: true,
  parent_id: null,
  runtime_session_id: 'rt-a',
  defaultAgentId: 'main',
  agents: [{ id: 'main', displayName: '编程小助手' }],
  workspace_sessions: {
    activeSessionId: 's1',
    sessions: [{
      id: 's1', workspaceAgentId: 'main', title: '跟随回归会话', message_count: 4,
      updated_at: '2026-11-29T01:00:00.000Z',
    }],
  },
  workspace_state: { forms: {}, openDirectory: '', updatedAt: null },
  workspace_data: {},
  active_workspace_session_id: 's1',
  active_workspace_session_title: '跟随回归会话',
  active_workspace_agent_name: '编程小助手',
  active_workspace_display_name: '编程小助手',
  active_workspace_session_dir: '',
  modelPresets: [],
  sidebar_threads: [],
  sidebarSessionsPolicy: 'visible',
  sessionOps: true,
  message_count: 4,
  pending_input_count: 0,
  connection_info: null,
  pid: 4321,
  created_at: null,
};

/** Viewer `/api/agents` 的 runtime 视图（对象形状：{agents:[...]}）。 */
const VIEWER = {
  agents: [{ id: 'rt-a', name: '编程小助手', connected: true, messageCount: 4, pid: 4321 }],
};

/**
 * 一条长工具结果：行高远超 160px 折叠阈值，宿主默认把它折叠并在行级挂
 * 「展开」按钮；其后留一条短 assistant 消息，让工具行停在视口内偏上的位置。
 */
const TOOL_OUTPUT = Array.from({ length: 120 }, (_, index) =>
  `line ${String(index + 1).padStart(3, '0')}  lorem ipsum dolor sit amet, consectetur adipiscing elit`).join('\n');

const MESSAGES = {
  messages: [
    { role: 'user', content: 'run the probe' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-1', name: 'Bash', arguments: { command: 'seq 120' } }] },
    { role: 'tool', toolCallId: 'call-1', content: TOOL_OUTPUT },
    { role: 'assistant', content: 'probe finished' },
  ],
  // 不再显式给 timestamps：契约要求它与 messages 等长（元素 null 或有限
  // 数字，message-sync.js:110-113 校验），手工维护会和行数耦合。下方同步路由
  // 按 messages 行数派生（`timestamps = messages.map(() => null)`）。
};

const unhandled = [];
const sseConnections = new Set();

function sendJson(res, body, status = 200) {
  if (res.writableEnded) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function sendSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  sseConnections.add(res);
  res.on('close', () => sseConnections.delete(res));
}

function serveFile(res, file) {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(fs.readFileSync(file));
  return true;
}

/** 固定 JSON 响应的契约路由（形状按真实路由）。 */
const JSON_ROUTES = {
  '/protoclaw/auth/status': { enabled: false, configured: false, authenticated: true },
  '/protoclaw/get_connected_agents': () => [WORKSPACE],
  '/api/agents': () => VIEWER,
  '/protoclaw/agent_detail': { ok: true, agent: WORKSPACE },
  '/api/templates/feature': {},
  '/protoclaw/workspace_settings/sidebar_layout': { ok: true },
  '/protoclaw/threads': { ok: true, threads: [] },
  '/protoclaw/remote_catalog': { ok: true, sections: [] },
  '/protoclaw/ph_project/projects': { projects: [] },
  '/api/mcp-info': { ok: true, servers: [] },
  '/api/logs': { scope: 'current', selectedAgentId: 'rt-a', total: 0, logs: [], truncation: null },
  '/api/feature-ui/declarations': { ok: true, declarations: [] },
  '/api/feature-ui/ui-prefs': { ok: true, prefs: {} },
  '/protoclaw/model_config': { presets: [] },
  '/protoclaw/model_connections': {},
  '/protoclaw/speech_model_config': {},
  '/protoclaw/choice_alerts': { ok: true, alerts: [] },
  '/protoclaw/feature-comms/channels': { ok: true, channels: [] },
  '/protoclaw/feature-comms/request': { ok: true, requestType: 'unknown', payload: {} },
};

const homeDesktop = createHomeDesktopResponses();

function createMockServer() {
  return http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1');

    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' });
      res.end(INDEX_HTML);
      return;
    }
    if (pathname === '/protoclaw/events' || pathname === '/protoclaw/feature-comms/stream') {
      sendSse(res);
      return;
    }
    // 首页小组件由启动链预载（sidebar-render 的 preloadHome），任何加载真实
    // index.html 的脚本都会请求这些接口；缺 mock 会打 console.error 并进
    // unhandled，污染本脚本与首页无关的断言。
    if (homeDesktop({
      pathname, method: req.method, url: new URL(req.url, 'http://127.0.0.1'),
      sendJson: (body) => sendJson(res, body),
    })) return;
    if (/^\/protoclaw\/agents\/[^/]+\/ui-surfaces$/.test(pathname)) {
      sendJson(res, { ok: true, agentId: 'rt-a', revision: 1, surfaces: [] });
      return;
    }
    // 右栏布局落盘 / 侧栏工坊项目镜像 / 首访上报：已提交的其他功能在首屏会发这些
    // 请求；本脚本不测它们，缺替身会进 unhandled 并打 console error。
    if (pathname === '/api/feature-ui/layout' && req.method === 'PUT') {
      req.resume();
      sendJson(res, { ok: true, layout: {} });
      return;
    }
    if (pathname === '/protoclaw/creative_workshop/projects') {
      sendJson(res, { ok: true, projects: [] });
      return;
    }
    if (pathname === '/protoclaw/startup-report') {
      req.resume();
      res.writeHead(204);
      res.end();
      return;
    }
    if (pathname in JSON_ROUTES) {
      const body = JSON_ROUTES[pathname];
      sendJson(res, typeof body === 'function' ? body() : body);
      return;
    }

    // ── 运行时数据面（/api/agents/<runtimeId>/<endpoint>）──
    const runtimeMatch = pathname.match(/^\/api\/agents\/([^/]+)\/([^/]+)$/);
    if (runtimeMatch) {
      const [, runtimeId, endpoint] = runtimeMatch;
      if (runtimeId !== 'rt-a') {
        sendJson(res, { error: 'unknown runtime' }, 404);
        return;
      }
      if (endpoint === 'message-sync') {
        const { messages, timestamps = messages.map(() => null) } = MESSAGES;
        const version = 'fixture.1';
        return sendJson(res, new URL(req.url, 'http://local').searchParams.get('from') === version
          ? { messageSync: { kind: 'unchanged', version } }
          : { messageSync: { kind: 'snapshot', version }, messages, timestamps });
      }
      if (endpoint === 'tools') return sendJson(res, []);
      if (endpoint === 'hooks' || endpoint === 'overview') return sendJson(res, {});
      if (endpoint === 'todo') return sendJson(res, {});
      if (endpoint === 'input-requests') return sendJson(res, []);
      if (endpoint === 'queued-inputs') return sendJson(res, []);
      if (endpoint === 'notification') return sendJson(res, { ok: true });
      if (endpoint === 'connection') return sendJson(res, { ok: true, connected: true });
    }

    // ── 静态资产（real public/ + vendor mounts）──
    for (const [prefix, packagePath] of Object.entries(VENDOR_MOUNTS)) {
      if (!pathname.startsWith(`${prefix}/`)) continue;
      if (serveFile(res, path.join(ROOT, 'node_modules', packagePath, pathname.slice(prefix.length + 1)))) return;
    }
    if (serveFile(res, path.join(PUBLIC, pathname))) return;

    unhandled.push(`${req.method} ${req.url}`);
    sendJson(res, { error: 'not mocked', path: pathname }, 404);
  });
}

function collectBrowserFailures(page) {
  const failures = { pageErrors: [], consoleErrors: [] };
  page.on('pageerror', (error) => failures.pageErrors.push(String(error?.message || error)));
  page.on('console', (message) => {
    if (message.type() === 'error') failures.consoleErrors.push(message.text());
  });
  return failures;
}

/** 等若干帧：scroll 事件在下一帧的渲染步骤里派发，晚于触发它的点击处理。 */
function settleFrames(page, frames = 3) {
  return page.evaluate((remaining) => new Promise((resolve) => {
    const step = () => {
      if (remaining <= 1) { resolve(); return; }
      remaining -= 1;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }), frames);
}

/**
 * 读取跟随状态与视口几何。跟随开关（followLatestEnabled）自 app-core 转 ESM 后是
 * 模块私有，页面内读不到；用户可观察的同一事实是跟随按钮的 active 态
 * （chat-viewport.js 用开关直接 toggle 该类）与视口是否钉在底部。
 */
function readState(page) {
  return page.evaluate(() => {
    const container = document.getElementById('chat-container');
    const button = document.getElementById('follow-latest-btn');
    const buttonActive = button?.classList.contains('active') === true;
    return {
      follow: buttonActive,
      buttonActive,
      buttonText: (button?.textContent || '').trim(),
      distanceToBottom: container.scrollHeight - container.scrollTop - container.clientHeight,
      scrollTop: container.scrollTop,
      scrollHeight: container.scrollHeight,
      clientHeight: container.clientHeight,
    };
  });
}

const PINNED_TOLERANCE = 1;

function describe(state) {
  return `follow=${state.follow} buttonActive=${state.buttonActive} buttonText="${state.buttonText}" `
    + `distanceToBottom=${state.distanceToBottom} scrollTop=${state.scrollTop} `
    + `scrollHeight=${state.scrollHeight} clientHeight=${state.clientHeight}`;
}

/** 行级折叠按钮的当前状态与它是否在视口内（避免点击前的自动滚动干扰判定）。 */
function readToggle(page) {
  return page.evaluate(() => {
    const container = document.getElementById('chat-container');
    const button = container.querySelector('.message-row.tool .expand-toggle-btn');
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    const bounds = container.getBoundingClientRect();
    return {
      collapsed: button.classList.contains('is-collapsed'),
      label: (button.textContent || '').trim(),
      inViewport: rect.top >= bounds.top && rect.bottom <= bounds.bottom,
    };
  });
}

/** 各消息行的结构摘要：仅在断言失败时用于定位（行类型 / 内容高度 / 折叠控件）。 */
function describeRows(page) {
  return page.evaluate(() => [...document.querySelectorAll('#chat-container .message-row')].map((row) => {
    const content = row.querySelector('.message-content');
    return `${row.className}#${content?.id || '-'}`
      + ` contentHeight=${content ? Math.round(content.getBoundingClientRect().height) : '-'}`
      + ` scrollHeight=${content?.scrollHeight ?? '-'}`
      + ` collapsed=${content?.classList.contains('collapsed') ?? '-'}`
      + ` toggleBar=${Boolean(row.querySelector('.expand-toggle-bar'))}`
      + ` children=${content ? [...content.children].map((child) => child.className).join(',') : '-'}`;
  }).join('\n    '));
}

async function clickToggle(page, expectCollapsed) {
  const before = await readToggle(page);
  assert.ok(before, `工具行必须带行级展开 / 收起按钮（长结果默认折叠）；实际行结构：\n    ${await describeRows(page)}`);
  assert.equal(before.inViewport, true, `折叠按钮应已在视口内（实际 label=${before.label}），点击不应触发自动滚动`);
  await page.click('#chat-container .message-row.tool .expand-toggle-btn');
  await page.waitForFunction((collapsed) => {
    const button = document.querySelector('#chat-container .message-row.tool .expand-toggle-btn');
    return Boolean(button) && button.classList.contains('is-collapsed') === collapsed;
  }, expectCollapsed, { timeout: 5000 });
  await settleFrames(page);
  return before;
}

async function waitForPinnedFollow(page) {
  await page.waitForFunction((tolerance) => {
    const container = document.getElementById('chat-container');
    const button = document.getElementById('follow-latest-btn');
    return Boolean(button) && button.classList.contains('active')
      && container.scrollHeight - container.scrollTop - container.clientHeight <= tolerance;
  }, PINNED_TOLERANCE, { timeout: 15000 });
  await settleFrames(page);
}

async function runScenario(browser, port) {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  const failures = collectBrowserFailures(page);
  try {
    // 工具行默认属于「过程」而被隐藏（app-core 的 CHAT_PROCESS_VISIBILITY_KEY
    // 偏好）。用户能看到并收起工具块，前提是开着「显示过程」，这里预置同一偏好。
    await page.addInitScript(() => {
      try { localStorage.setItem('agentdev-chat-show-process', 'true'); } catch { /* 存储不可用时沿用默认偏好 */ }
    });
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'commit', timeout: 15000 });
    await page.waitForFunction(
      () => document.querySelectorAll('#chat-container .message-row').length >= 4,
      null,
      { timeout: 20000 },
    );
    await page.waitForFunction(
      () => Boolean(document.querySelector('#chat-container .message-row.tool .expand-toggle-btn')),
      null,
      { timeout: 20000 },
    );
    await waitForPinnedFollow(page);
    const baseline = await readState(page);
    assert.equal(baseline.follow, true, `首屏落定后跟随应开启：${describe(baseline)}`);
    assert.equal(baseline.buttonActive, true, `跟随按钮应处于激活态：${describe(baseline)}`);

    // ── 展开工具块（对照：只增高，不产生向上位移）────────────────────────
    const collapsedToggle = await clickToggle(page, false);
    assert.equal(collapsedToggle.collapsed, true, '长工具结果应默认折叠');
    const afterExpand = await readState(page);
    assert.equal(afterExpand.follow, true, `展开后跟随应保持开启：${describe(afterExpand)}`);
    assert.ok(afterExpand.scrollHeight > baseline.scrollHeight, '展开应使内容增高');

    // ── 收起工具块（被测契约：跟随不得被打断）────────────────────────────
    await clickToggle(page, true);
    const afterCollapse = await readState(page);
    assert.equal(afterCollapse.follow, true, `收起工具块后跟随应保持开启：${describe(afterCollapse)}`);
    assert.equal(afterCollapse.buttonActive, true, `收起后跟随按钮应仍激活：${describe(afterCollapse)}`);
    assert.ok(afterCollapse.distanceToBottom <= PINNED_TOLERANCE,
      `收起后视口应仍钉在底部：${describe(afterCollapse)}`);

    // ── 对照：真实向上滚动仍必须退出跟随 ────────────────────────────────
    // 滚轮上移走输入事件的直接打断路径；只经 scroll 判定方向分支的滚动条拖动
    // 路径由 test/frontend-chat-helpers.test.js 覆盖（headless 下滚动条为
    // 覆盖式，拖不到滑块，这里不测）。
    const center = await page.evaluate(() => {
      const rect = document.getElementById('chat-container').getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    await page.mouse.move(center.x, center.y);
    await page.mouse.wheel(0, -240);
    await settleFrames(page);
    const afterWheelUp = await readState(page);
    assert.equal(afterWheelUp.follow, false, `向上滚动应退出跟随：${describe(afterWheelUp)}`);
    assert.equal(afterWheelUp.buttonActive, false, `向上滚动后跟随按钮应退出激活态：${describe(afterWheelUp)}`);

    // ── 点「回到底部」恢复跟随后再收起一次（恢复路径同样不得被打断）──────
    await page.click('#follow-latest-btn');
    await waitForPinnedFollow(page);
    await clickToggle(page, false);
    await clickToggle(page, true);
    const afterReentryCollapse = await readState(page);
    assert.equal(afterReentryCollapse.follow, true, `恢复跟随后收起工具块，跟随应保持开启：${describe(afterReentryCollapse)}`);

    assert.deepEqual(failures.pageErrors, [], `出现 pageerror：${failures.pageErrors.join(' | ')}`);
    assert.deepEqual(failures.consoleErrors, [], `出现 console error：${failures.consoleErrors.join(' | ')}`);
    assert.deepEqual(unhandled, [], `出现未 mock 的请求：${unhandled.join(' | ')}`);

    console.log('chat follow collapse browser check: PASS');
    console.log(`  baseline:  ${describe(baseline)}`);
    console.log(`  expanded:  ${describe(afterExpand)}`);
    console.log(`  collapsed: ${describe(afterCollapse)}`);
    console.log(`  wheel up:  ${describe(afterWheelUp)}`);
    console.log(`  re-entry collapse: ${describe(afterReentryCollapse)}`);
  } finally {
    await page.close();
  }
}

async function run() {
  const server = createMockServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  let browser = null;
  try {
    browser = await chromium.launch({
      channel: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? undefined
        : (process.env.PLAYWRIGHT_CHANNEL || 'msedge'),
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    });
    await runScenario(browser, server.address().port);
  } finally {
    for (const res of sseConnections) res.destroy();
    if (browser) await browser.close().catch(() => {});
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

await run();
