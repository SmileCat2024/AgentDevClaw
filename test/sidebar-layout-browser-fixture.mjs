// Isolated UI harness: real sidebar modules and settings routes, temporary data only.
//
// 装载对齐生产的侧栏切片（public/index.html）：先 classic 相的 kernel-state 桥与
// 宿主面替身，再按生产顺序求值真实模块——sidebar-render（生产由 kernel-entry
// 早期装载，连同它的状态 owner / runtime-status 依赖图）在前，sidebar-layout
// （P4 入口）在后。生产里由 app-core 模块提供的宿主工厂与桥键初值，在这里用
// 同形状的最小替身补齐；行内事件协议与导航入口是桩，只记录不跳转。
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupWorkspaceSettingsRoutes } from '../server/routes/workspace-settings.js';

/** 侧栏初始数据（对齐 get_connected_agents 的 wire 形状）：四个工作空间 + 一个运行中会话。 */
const INITIAL_AGENTS = [
  { id: 'qqbot', name: 'IM 渠道', source: 'prebuilt' },
  { id: 'memo', name: '智能备忘录', source: 'prebuilt' },
  {
    id: 'programming-helper', name: '智能编码空间', source: 'prebuilt',
    workspace_sessions: { revision: 1, sessions: [{ id: 'demo', title: '运行中会话（拖动引用保持原样）' }] },
  },
  { id: 'coder', name: 'Coder', source: 'prebuilt' },
  {
    id: 'session-demo', source: 'child', parent_id: 'programming-helper',
    runtime_session_id: 'session-demo', active_workspace_session_id: 'demo',
    name: '运行中会话（拖动引用保持原样）', connected: true,
  },
];

const FIXTURE_PAGE = (sidebar, initialAgents) => `<!doctype html><html><head>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <link rel="stylesheet" href="/styles/base.css"><link rel="stylesheet" href="/styles/layout.css">
    <link rel="stylesheet" href="/styles/components.css"><link rel="stylesheet" href="/styles/sidebar-layout.css">
    <style>body{display:flex;height:100vh}.sidebar{height:100vh}.fixture-main{padding:24px}</style>
    </head><body>${sidebar}<main class="fixture-main"><h1>左栏整理验证</h1><button id="refresh">后台更新</button><button id="theme">切换主题</button><p id="navigation"></p></main>
    <script src="/vendor/marked/lib/marked.umd.js"></script>
    <script src="/src/modules/claw-host.js"></script>
    <script src="/src/modules/action-dispatcher.js"></script>
    <script src="/src/modules/kernel-state.js"></script>
    <script>
    // —— 生产里 app-core（模块，先于 kernel-entry 求值）提供的侧栏宿主面，同形状替身 ——
    const pendingPrebuiltAgentIds = new Set(), restartingRuntimeIds = new Set();
    const _agentCallActive = new Map(), _recentlyFinishedRuntimes = new Set(), _interruptSuppression = new Map();
    let suppressSidebarRerender = false;
    window.createP2BootstrapSidebarHost = () => Object.freeze({
      restartingRuntimeIds, pendingPrebuiltAgentIds,
      get suppressSidebarRerender() { return suppressSidebarRerender; },
      set suppressSidebarRerender(value) { suppressSidebarRerender = value; },
    });
    window.createP2BootstrapCallActivityHost = () => Object.freeze({
      _agentCallActive, _recentlyFinishedRuntimes, _interruptSuppression,
    });
    // 状态 owner 域的桥键初值（与 app-core 的注册初值一致；模块 claim 时吸收）。
    KernelState.defineKey('agent-store', 'allAgents', []);
    KernelState.defineKey('agent-store', 'focusedAgentId', null);
    KernelState.defineKey('agent-store', 'loadAgentsInFlight', null);
    KernelState.defineKey('agent-store', 'lastAgentListRefreshAt', 0);
    KernelState.defineKey('agent-store', 'lastCallStateRefreshAt', 0);
    KernelState.defineKey('orchestration', 'currentRuntimeAgentId', null);
    KernelState.defineKey('render-entry', 'activeFeaturePanel', null);
    KernelState.defineKey('i18n-environment', 'currentLanguage', 'zh');

    // —— 未随夹具装载的 classic 宿主：按真实接口面补最小替身 ——
    const TOOL_APP_IDS = ['coder', 'programming-helper'];
    window.normalizeAgentIdentity = value => String(value || '');
    window.getAgentRuntimeId = agent => String(agent?.runtime_session_id || agent?.runtimeSessionId || agent?.runtimeId || '');
    window.getParentAgentId = agent => String(agent?.parent_id || '');
    window.getActiveSessionId = agent => String(agent?.active_workspace_session_id || '');
    window.isAgentActive = agent => !!agent && agent.id === focusedAgentId;
    window.isRuntimeItemActive = runtimeId => runtimeId === currentRuntimeAgentId;
    window.groupConnectedAgents = list => ({
      prebuilt: list.filter(agent => agent.source === 'prebuilt' && !TOOL_APP_IDS.includes(agent.id)),
      workGroup: [],
      tool: list.filter(agent => agent.source === 'prebuilt' && TOOL_APP_IDS.includes(agent.id)),
      external: [],
    });
    window.getCtxMenuItems = () => [];
    window.updateCurrentAgentChrome = () => {};
    // app-main 的桥键 toEpochMs（权威：public/src/app-main.js），runtime-status 排序用；
    // 内联复刻，权威实现变更时同步。
    window.toEpochMs = value => {
      if (!value) return 0;
      if (typeof value === 'number') return value;
      const parsed = Date.parse(value);
      return isNaN(parsed) ? 0 : parsed;
    };
    window.onSidebarPinPointerDown = () => {};
    window.handlePrebuiltAgentClick = async id => {
      focusedAgentId = id;
      document.getElementById('navigation').textContent = id;
      window.renderAgentList();
    };
    window.switchAgent = async id => { document.getElementById('navigation').textContent = id; };
    window.__fixtureCalling = runtimeId => _agentCallActive.get(runtimeId) === true;
    window.__fixtureSetCalling = (runtimeId, calling) => {
      if (calling) _agentCallActive.set(runtimeId, true); else _agentCallActive.delete(runtimeId);
      window.renderAgentList();
    };
    </script>
    <script type="module">
    import '/src/modules/sidebar-render.js';
    import '/src/modules/sidebar-layout.js';
    import { createP2BootstrapSidebarRenderHost } from '/src/modules/sidebar-render.js';
    const renderHost = createP2BootstrapSidebarRenderHost();
    document.getElementById('refresh').onclick = () => {
      renderHost.lastAgentListRenderSignature = '';
      window.renderAgentList();
    };
    document.getElementById('theme').onclick = () => {
      document.body.dataset.theme = document.body.dataset.theme === 'light' ? 'dark' : 'light';
    };
    window.fixtureSetAgents = list => { allAgents = list; window.renderAgentList(); };
    window.fixtureSelectRuntime = id => { currentRuntimeAgentId = id; focusedAgentId = id; window.renderAgentList(); };
    // 在初始数据上做一处改动后重渲：renameSession 改会话标题，addSession 在会话列表
    // 最前加一个运行中会话，removeSessions 按 runtimeId 移除会话。
    window.fixtureEditAgents = (edit) => {
      const list = JSON.parse(JSON.stringify(allAgents));
      if (edit.renameSession) {
        list.find(agent => agent.id === 'programming-helper').workspace_sessions.sessions[0].title = edit.renameSession;
      }
      if (edit.addSession) {
        list.unshift({
          id: edit.addSession, source: 'child', parent_id: 'programming-helper', runtime_session_id: edit.addSession,
          active_workspace_session_id: edit.addSession, name: edit.addSession, connected: true,
        });
      }
      for (const id of edit.removeSessions || []) list.splice(list.findIndex(agent => agent.id === id), 1);
      window.fixtureSetAgents(list);
    };
    allAgents = ${JSON.stringify(initialAgents)};
    await window.ClawSidebarLayout.load();
    document.body.dataset.ready = 'true';
    </script></body></html>`;

export async function startSidebarFixture(port = 0) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'claw-sidebar-browser-'));
  const app = express();
  let failSave = false;
  app.put('/protoclaw/workspace_settings/sidebar_layout', (req, res, next) => {
    if (failSave) return res.status(503).json({ error: 'fixture failure' });
    next();
  });
  app.post('/fixture/fail-save/:value', (req, res) => { failSave = req.params.value === 'true'; res.json({ ok: true }); });
  setupWorkspaceSettingsRoutes(app, express, { settingsPath: path.join(dataDir, 'workspace-settings.json') });
  // sidebar-render 的依赖图在求值期就要 marked（markdown-utils），与生产同一份 vendor 资产。
  app.use('/vendor/marked/lib', express.static(path.join(process.cwd(), 'node_modules/marked/lib')));
  app.use(express.static('public'));
  const index = await fs.readFile('public/index.html', 'utf8');
  const sidebar = index.slice(index.indexOf('  <div class="sidebar"'), index.indexOf('  <div class="sidebar-resizer"'));
  app.get('/fixture', (_req, res) => res.type('html').send(FIXTURE_PAGE(sidebar, INITIAL_AGENTS)));
  const server = app.listen(port, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/fixture`, dataDir, initialAgents: INITIAL_AGENTS,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await fs.rm(dataDir, { recursive: true, force: true });
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const fixture = await startSidebarFixture(Number(process.env.PORT) || 1435);
  console.log(`ready ${fixture.url}`);
  process.stdin.resume();
  process.stdin.on('data', async () => { await fixture.close(); process.exit(0); });
}
