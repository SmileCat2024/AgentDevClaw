/**
 * agent-snapshot-loader-host 真实求值（P2 真实 ESM 图路线）。
 *
 * 装载路线：classic 相只跑仍 classic 的唯一实现（app-core 的桥键与身份函数、
 * session-view-state 的 token/patch 机制、sidebar-render 的
 * createAgentSnapshotLoaderHost 宿主工厂）；agent-snapshot-loader-host 及其
 * 依赖（快照合并策略、调用状态对账、数据加载）经 withP2EsmCase + c.load 走
 * 真实 import 整图，每个用例一份独立模块图。
 *
 * 侧栏快照 token 与诊断队列现在都来自真实 owner 模块（agent-loader-host 已
 * 具名 import sidebar-operations）：过期帧由 `markSidebarAuthoritativeMutation()`
 * （公开 owner 入口，权威变更代次 +1）驱动，诊断事件记录器经该域的桥键注入
 * ——生产里 classic sidebar-render 的宿主闭包正是按裸标识符读同一个键。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { prepareClassicSandbox } from './p2-classic-hosts.js';

const AGENT_SNAPSHOT_LOADER_HOST = 'public/src/modules/agent-snapshot-loader-host.js';

test('snapshot ESM host coalesces reads, preserves source identity, rejects stale frames and unlocks after failure', async () => {
  let release;
  let fail = false;
  let calls = 0;
  const scheduled = [];
  const diagnostics = [];
  const errors = [];

  await withP2EsmCase({
    globals: {
      // markdown-utils（真实 ESM 依赖链）装载期注册 data-action 处理器
      ClawFW: { actions: { handlers: {}, registerMany(map) { Object.assign(this.handlers, map); } } },
      performance,
      isRemoteNamespaceAgentId: (id) => String(id).startsWith('remote:'),
      console: { ...console, log() {}, warn() {}, error: (...args) => errors.push(args) },
      fetch: async () => ({ ok: true, json: async () => ({ agents: [{ id: 'rt', name: 'Viewer name', connected: true, messageCount: 4 }] }) }),
    },
    classic: (sandbox) => {
      // 真实先行脚本序（test/p2-classic-hosts.js）：宿主工厂（runtime-switch /
      // poll / workspace-surface / 侧栏 call 状态）都是生产实现，首屏 boot 与周期
      // 排程由基座关掉。时序观察面（本用例钉住 25ms 过期重排程）在其后覆盖：
      // setTimeout 记账、setInterval 关闭。
      prepareClassicSandbox(sandbox);
      sandbox.setInterval = () => 0;
      sandbox.setTimeout = (callback, delay) => { scheduled.push({ callback, delay }); return 0; };
      // 快照 loader 会调用的 classic 能力（生产 owner：IPC 客户端 / 渲染入口 /
      // 面板渲染）：同形桩并记录调用。
      sandbox.invoke = async () => {
        calls++;
        if (fail) throw new Error('offline');
        return new Promise((resolve) => { release = resolve; });
      };
      sandbox.renderAgentList = () => {};
      sandbox.renderFeaturePanel = () => {};
      sandbox.isSseActive = () => true;

    },
  }, async (c) => {
    const host = { id: 'host', source: 'prebuilt', runtime_session_id: 'rt', sidebar_entry_id: 'host', name: 'Authoritative name' };
    c.read("focusedAgentId = 'host';");
    c.window.allAgents = [host];

    const { loadAgents } = await c.load(AGENT_SNAPSHOT_LOADER_HOST);
    const sidebarOperations = await c.load('public/src/modules/sidebar-operations.js');
    // 诊断事件记录器：注入该域桥键（classic sidebar-render 的宿主席位读它）
    const realDiagnostic = c.window.queueSidebarDiagnosticEvent;
    c.window.queueSidebarDiagnosticEvent = (event) => diagnostics.push(event);
    const first = loadAgents();
    const second = loadAgents();
    assert.equal(calls, 1);
    release([host]);
    await Promise.all([first, second]);
    assert.equal(c.window.allAgents[0].name, 'Authoritative name', 'Viewer data must not overwrite identity');
    assert.equal(c.window.allAgents[0].message_count, 4);
    assert.equal(await c.readState('agent-store', 'loadAgentsInFlight'), null);
    assert.deepEqual(errors, [], 'a successful refresh must finish its downstream call-state reconciliation');
    const confirmed = c.window.allAgents;
    const stale = loadAgents();
    // 读取在飞期间发生权威变更（真实 owner 的公开代次入口）→ 已捕获的快照
    // token 过期，落地结果被丢弃。
    sidebarOperations.markSidebarAuthoritativeMutation();
    release([{ id: 'obsolete', source: 'prebuilt' }]);
    assert.deepEqual(await stale, { stale: true });
    assert.strictEqual(c.window.allAgents, confirmed);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 25);
    fail = true;
    await loadAgents();
    assert.equal(errors.length, 1, 'a rejected request keeps the original failure observable');
    assert.strictEqual(c.window.allAgents, confirmed);
    assert.equal(await c.readState('agent-store', 'loadAgentsInFlight'), null);
    fail = false;
    const empty = loadAgents();
    release([]);
    await empty;
    assert.equal(c.window.allAgents[0].source, 'prebuilt');
    assert.equal(c.window.allAgents[0].sidebar_entry_id, 'host');
    assert.equal(diagnostics[0].phase, 'empty-connected-preserved-identity');
    assert.equal(calls, 4, 'failure must leave a later read eligible to run');
    assert.equal(c.timerCount(), 0, '用例结束不应残留计时器');
    c.window.queueSidebarDiagnosticEvent = realDiagnostic;
  });
});

test('default landing onto a Programming Helper conversation opens it through navigation, never by loading its data directly', async () => {
  // 承诺（ADR-0064 决策 1：启动链不提供绕过导航打开对话的第二条路径）：页面没有
  // 打开过对话、目录里也没有 home 可落时，默认落到一个编程小助手会话，必须经与
  // 侧栏点击相同的导航入口 switchAgent(runtimeId)——对话访问在那里创建；直接
  // loadData 会显示一个没有访问的会话，附件 / 草稿 / 引用的归属退回运行时组合键。
  // 观察点是导航入口与数据加载两个边界（loader 对二者都是晚绑定调用）。
  let release;
  const switched = [];
  const loaded = [];
  const errors = [];
  const scheduled = [];

  await withP2EsmCase({
    globals: {
      ClawFW: { actions: { handlers: {}, registerMany(map) { Object.assign(this.handlers, map); } } },
      performance,
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      isRemoteNamespaceAgentId: (id) => String(id).startsWith('remote:'),
      console: { ...console, log() {}, warn() {}, error: (...args) => errors.push(args) },
      fetch: async () => ({ ok: true, json: async () => ({ agents: [] }) }),
    },
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
      sandbox.setInterval = () => 0;
      sandbox.setTimeout = (callback, delay) => { scheduled.push({ callback, delay }); return 0; };
      sandbox.invoke = async () => new Promise((resolve) => { release = resolve; });
      sandbox.renderAgentList = () => {};
      sandbox.renderFeaturePanel = () => {};
      sandbox.isSseActive = () => true;
    },
  }, async (c) => {
    const session = {
      id: 'rt-session', source: 'child', parent_id: 'programming-helper',
      active_workspace_session_id: 'session-A', name: 'Programming Helper session',
      connected: true, messageCount: 2,
    };
    c.read('focusedAgentId = null;');
    c.window.allAgents = [];

    const { loadAgents } = await c.load(AGENT_SNAPSHOT_LOADER_HOST);
    c.window.switchAgent = (id) => { switched.push(id); return Promise.resolve({ switched: true }); };
    c.window.loadAgentData = (id) => { loaded.push(id); return Promise.resolve(); };

    const pending = loadAgents();
    release([session]);
    await pending;

    assert.deepEqual(switched, ['rt-session'],
      'the landing must go through the navigation entry with the runtime id, exactly as clicking the entry does');
    assert.deepEqual(loaded, [],
      'the loader must not load the conversation data directly: that would open a conversation no visit owns');
    assert.deepEqual(errors, [], 'the landing must complete without console errors');
    assert.equal(c.timerCount(), 0, '用例结束不应残留计时器');
    assert.equal(scheduled.length, 0, 'an uncontested landing must not reschedule itself');
  });
});

/**
 * 首屏链路契约（工单 F 目标 2）用的最小宿主：connected 由用例控制何时返回，
 * 其余能力给空实现。state.suppressRender 让渲染面不参与（本文件不测渲染）。
 */
function createLoaderHost(overrides = {}) {
  const calls = { loadProjects: 0, preloadHome: 0, connected: 0 };
  const errors = [];
  let releaseConnected = null;
  const host = {
    state: { agents: [], inFlight: null, focused: null, suppressRender: true, activePanel: 'none' },
    detailIds: new Set(),
    now: () => 0,
    captureToken: () => null,
    isTokenCurrent: () => true,
    ownership: () => ({}),
    connected: () => {
      calls.connected += 1;
      return new Promise((resolve) => { releaseConnected = resolve; });
    },
    viewer: async () => ({ ok: false, status: 500, json: async () => ({ agents: [] }) }),
    loadLayout: async () => {},
    loadProjects: () => { calls.loadProjects += 1; return Promise.resolve(); },
    preloadHome: () => { calls.preloadHome += 1; return Promise.resolve(); },
    schedule: () => 0,
    diagnostic: () => {},
    runtimeId: (agent) => agent.runtimeId || agent.id,
    agentRuntimeId: (agent) => agent.runtimeId || agent.id,
    logicalId: (agent) => (agent ? agent.id : null),
    mergeSessions: (previous) => previous,
    reconcileStops: () => {},
    pruneCallStates: () => {},
    renderList: () => {},
    renderPanel: () => {},
    refreshCalls: async () => {},
    isRemote: () => false,
    fallback: () => null,
    loadDetail: async () => {},
    selectSurface: () => {},
    preferHome: () => {},
    resolveFocus: () => null,
    clickPrebuilt: () => {},
    conversationKey: () => null,
    switchRuntime: async () => {},
    loadData: async () => {},
    restoreConversation: async () => false,
    warn: (...args) => errors.push(['warn', ...args]),
    error: (...args) => errors.push(['error', ...args]),
    log: () => {},
    ...overrides,
  };
  return { host, calls, errors, releaseConnected: (agents) => releaseConnected(agents) };
}

test('loadProjects 与已连接列表并行发出，不再等 connected 返回', async () => {
  await withP2EsmCase({}, async (c) => {
    const { createAgentSnapshotLoader: create } = await c.load('public/src/modules/agent-snapshot-loader.js');
    const { host, calls, releaseConnected } = createLoaderHost();
    const { loadAgents } = create(host);

    const pending = loadAgents();
    assert.equal(calls.connected, 1);
    // 让出一次微任务：并行分支（含项目列表）此时应已发出，connected 仍挂起。
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls.loadProjects, 1,
      '项目列表必须与已连接列表同批发出：串行等待正是首屏的空转');

    releaseConnected([]);
    await pending;
    assert.equal(calls.loadProjects, 1);
  });
});

test('首页预载只在首次 loadAgents 触发一次，且不等它', async () => {
  await withP2EsmCase({}, async (c) => {
    const { createAgentSnapshotLoader: create } = await c.load('public/src/modules/agent-snapshot-loader.js');
    let releasePreload;
    const { host, calls, releaseConnected } = createLoaderHost({
      preloadHome: () => {
        calls.preloadHome += 1;
        return new Promise((resolve) => { releasePreload = resolve; });
      },
    });
    const { loadAgents } = create(host);

    const first = loadAgents();
    releaseConnected([]);
    // 预载仍在飞：loadAgents 不得等它（否则页面首屏被首页请求拖住）。
    await first;
    assert.equal(calls.preloadHome, 1, '首次加载触发一次预载');

    releasePreload();
    const again = loadAgents();
    releaseConnected([]);
    await again;
    assert.equal(calls.preloadHome, 1, '每个 loader 实例只预载一次');
  });
});

test('loadProjects / preloadHome 抛错不影响 loadAgents 完成', async () => {
  await withP2EsmCase({}, async (c) => {
    const { createAgentSnapshotLoader: create } = await c.load('public/src/modules/agent-snapshot-loader.js');

    const preloadThrows = createLoaderHost({ preloadHome: () => { throw new Error('preload boom'); } });
    const first = create(preloadThrows.host).loadAgents();
    preloadThrows.releaseConnected([]);
    await first;
    assert.ok(preloadThrows.errors.some((entry) => entry[0] === 'warn'),
      '预载的同步异常只记警告，不打断快照');

    // 项目列表同步抛错：并行分支由适配器收敛为警告，快照照常完成。
    const projectsThrow = createLoaderHost({ loadProjects: () => { throw new Error('projects boom'); } });
    const second = create(projectsThrow.host).loadAgents();
    projectsThrow.releaseConnected([]);
    await second;
    assert.ok(projectsThrow.errors.some((entry) => entry[0] === 'warn'),
      '项目列表失败必须留下可观察的记录');
    assert.equal(projectsThrow.host.state.inFlight, null, '失败后 inFlight 必须解锁');
  });
});
