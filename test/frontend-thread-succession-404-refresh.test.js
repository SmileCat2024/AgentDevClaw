// T013a：404 接续豁免不得依赖可能过期的线程缓存。
//
// 真实事故（2026-10-10 21:16 接续#1）：SSE handoff-started 丢失 / 刷新竞态
// 导致客户端 threads 缓存无挡板事实，旧 head 退役引发的 /responses 404
// 直接走踢出路径（视图退回工作空间）。豁免判定必须建立在决策时刻的
// 权威数据上：会话映射到线程但挡板不新鲜时，先强制刷新线程事实再重判。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { createRuntimeNotFound } from '../public/src/modules/runtime-not-found.js';

const mainSource = fs.readFileSync(new URL('../public/src/app-main.js', import.meta.url), 'utf8');

function extractNotFoundHandler() {
  const start = mainSource.indexOf('function createRuntimeNotFoundHost()');
  const end = mainSource.indexOf('function createCommittedViewRendererHost', start);
  assert.notEqual(start, -1, 'handleCoreResponsesNotFound should exist');
  assert.notEqual(end, -1, 'runMessagesProbeCycle marker should exist');
  return mainSource.slice(start, end);
}

function createSandbox({ threadForSession, refreshImpl } = {}) {
  const calls = { refresh: [], commit: 0, selectSurface: 0, renderMainView: 0, schedulePoll: [] };
  const sandbox = {
    console,
    Date,
    Number,
    String,
    Promise,
    window: {},
    partialCompactInFlight: false,
    partialCompactRuntimeId: null,
    clearPartialCompactState() {},
    normalizeAgentIdentity: (x) => x,
    // 编排域迁 ESM 后这些 classic 词法态改为模块级适配面（同一份绑定的转发），
    // 切片求值时按新形态给替身：侧栏交互态 / 会话切换标志 / 轮询节奏 / call 容器。
    sessionSwitch: { prebuiltSessionSwitchInFlight: false },
    sidebarUi: { suppressSidebarRerender: false },
    pollHost: { POLL_FAST_INTERVAL_MS: 1000, POLL_INTERVAL_MS: 5000 },
    schedulePoll(delay) { calls.schedulePoll.push(delay); },
    getRuntimeWorkspaceSessionId: () => 'sess-old-head',
    getCurrentHostAgentRecord: () => ({ id: 'programming-helper' }),
    getRuntimeRecord: () => null,
    resolveWorkspaceFallbackAgentId: () => 'fallback-ws',
    commitSessionViewPatch: () => { calls.commit += 1; return true; },
    // ADR-0026 迁移后 handleCoreResponsesNotFound 以会话视图令牌守卫入口；
    // 令牌新鲜度语义由 frontend-poll-session-consistency.test.js 覆盖，
    // 本文件只考察 404 豁免的线程刷新决策，守卫恒放行。
    isSessionViewTokenCurrent: () => true,
    selectWorkspaceSurface() { calls.selectSurface += 1; },
    renderCurrentMainView() { calls.renderMainView += 1; },
    loadAgents: async () => {},
    callActivity: { _agentCallActive: new Set() },
    clearInterruptSuppression() {},
    focusedAgentId: 'some-agent',
    currentWorkspaceTab: null,
    currentRuntimeAgentId: 'rt-old',
    // 状态写入经 setter（owner 是 orchestration / agent-store 状态域）。
    setCurrentRuntimeAgentId(value) { sandbox.currentRuntimeAgentId = value; },
    setFocusedAgentId(value) { sandbox.focusedAgentId = value; },
    setCurrentWorkspaceTab(value) { sandbox.currentWorkspaceTab = value; },
  };
  // 编排域迁 ESM 后宿主工厂经 `window.<桥键>` 晚绑定取对端能力（原 bare 标识符
  // 直接命中沙箱全局）。沙箱全局对象即 window，两者同一份。
  sandbox.window = sandbox;
  // 编排域迁 ESM 后宿主工厂经 `window.<桥键>` 晚绑定取对端能力（原 bare 标识符
  // 直接命中沙箱全局）。沙箱全局对象即 window，两者同一份。
  sandbox.window = sandbox;
  sandbox.window.getThreadForSession = threadForSession || (() => null);
  sandbox.window.refreshThreads = async (force = false) => {
    calls.refresh.push(force);
    if (refreshImpl) await refreshImpl();
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  return { sandbox, calls };
}

test('T013a-1: 404 时线程缓存过期 → 强制刷新线程事实后豁免，不踢出', async () => {
  // 挡板事实以 status 表达（服务端 isHandoffBarrierActive 同口径）：
  // 刷新前缓存里的线程还是 open，刷新后拉到 rotating。
  const store = { 'sess-old-head': { id: 'wt-1', status: 'open', handoffStartedAt: 0 } };
  const { sandbox, calls } = createSandbox({
    threadForSession: (_agentId, sid) => store[sid] || null,
    // 强制刷新拉到服务端挡板事实（刷新前缓存过期，刷新后挡板立起）
    refreshImpl: () => {
      store['sess-old-head'].status = 'rotating';
      store['sess-old-head'].handoffStartedAt = Date.now();
    },
  });
  vm.runInContext(extractNotFoundHandler(), sandbox);
  Object.assign(sandbox, createRuntimeNotFound(vm.runInContext('createRuntimeNotFoundHost()', sandbox)));
  const handled = await vm.runInContext('handleCoreResponsesNotFound({ runtimeId: "rt-old" })', sandbox);
  assert.equal(handled, true);
  assert.ok(calls.refresh.includes(true), '应对过期缓存发起强制线程刷新');
  assert.equal(calls.commit, 0, '挡板确认为新鲜后不得走踢出提交');
});

test('T013a-2: 刷新后仍无挡板 → 正常踢出（真实会话死亡语义不变）', async () => {
  const store = { 'sess-old-head': { id: 'wt-1', status: 'open', handoffStartedAt: 0 } };
  const { sandbox, calls } = createSandbox({
    threadForSession: (_agentId, sid) => store[sid] || null,
    refreshImpl: () => { store['sess-old-head'].status = 'open'; store['sess-old-head'].handoffStartedAt = 0; },
  });
  vm.runInContext(extractNotFoundHandler(), sandbox);
  Object.assign(sandbox, createRuntimeNotFound(vm.runInContext('createRuntimeNotFoundHost()', sandbox)));
  await vm.runInContext('handleCoreResponsesNotFound({ runtimeId: "rt-old" })', sandbox);
  assert.equal(calls.commit, 1, '刷新后仍无新鲜挡板 → 踢出语义保持');
});

test('T013a-3: 会话不隶属任何线程 → 不发起刷新，直接正常处理', async () => {
  const { sandbox, calls } = createSandbox({
    threadForSession: () => null,
  });
  vm.runInContext(extractNotFoundHandler(), sandbox);
  Object.assign(sandbox, createRuntimeNotFound(vm.runInContext('createRuntimeNotFoundHost()', sandbox)));
  await vm.runInContext('handleCoreResponsesNotFound({ runtimeId: "rt-old" })', sandbox);
  assert.equal(calls.refresh.length, 0, '非线程会话不应触发线程强制刷新');
  assert.equal(calls.commit, 1);
});
