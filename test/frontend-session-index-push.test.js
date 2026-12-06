/**
 * 会话列表从轮询改为推送：前端侧（工单 w2-5 §6）。
 *
 * 覆盖：
 * 1. `refreshWorkspaceNow(agentId)`：聚焦的工作空间收到事件立即刷新（不受
 *    节流限制）；别的 agent 的事件不触发刷新；
 * 2. 刷新进行中又来事件：结束后只补跑一次（多个事件合并成一次补跑）；
 * 3. 会话列表轮询间隔：SSE 健康 **且** 服务端声明支持时 30s，否则 3s
 *    （含「SSE 健康但服务端未声明」＝滚动升级期必须维持 3s）；
 * 4. sse-client：`subscribeSessionIndexEvents` 分发、`sessionIndexPushSupported`
 *    由 hello features 驱动、session-index 帧计入看门狗活性；
 * 5. 接线：session-index / thread.* 帧经 poll-maintenance-host 落到聚焦工作
 *    空间的会话列表刷新；全量对账回调补刷一次会话列表。
 *
 * 两条路线（与既有测试一致）：
 *   - poll-maintenance 语义：真实 ESM import + 手写宿主 seam
 *     （同 test/frontend-poll-maintenance.test.js）；
 *   - 装载与接线：`withP2EsmCase` 真实模块图（同
 *     test/frontend-poll-session-consistency.test.js）。
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { createPollMaintenance } from '../public/src/modules/poll-maintenance.js';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import {
  APP_CORE_DOMAIN, APP_MAIN_DOMAIN, prepareClassicSandbox, prepareEsmModules, prepareSidebarDomain,
} from './p2-classic-hosts.js';

// ── poll-maintenance 宿主 seam ──────────────────────────────────────

function fixture(overrides = {}) {
  let now = 10000;
  let lastWorkspace = 0;
  let fresh = {
    revision: 7,
    sessions: [{ id: 'a', archived: false }],
    contextLength: null, compressRatio: null,
  };
  const record = {
    id: 'host',
    workspace_sessions: { sessions: [{ id: 'a', archived: true }], contextLength: 1000, compressRatio: 50 },
  };
  const requests = [];
  const effects = [];
  // 可控挂起的 fetch：在途刷新期间的并发/补跑语义要能在用例里显式结束
  const pending = [];
  const host = {
    agents: () => [record],
    focused: () => 'host',
    now: () => now,
    isPh: () => true,
    browsingTarget: () => ({ type: 'project', id: 'project' }),
    workspaceState: () => ({ openDirectory: 'wrong-dir' }),
    fetch: async (url) => {
      requests.push(url);
      if (host.holdFetch) await new Promise((resolve) => pending.push(resolve));
      return { ok: true, json: async () => fresh };
    },
    holdFetch: false,
    isWorkspace: () => true,
    detailLoaded: () => true,
    lastWorkspaceRefresh: () => lastWorkspace,
    setWorkspaceRefresh: (v) => { lastWorkspace = v; },
    lastAgentRefresh: () => now,
    setAgentRefresh: () => {},
    sseActive: () => true,
    loadAgents: async () => effects.push('agents'),
    refreshCalls: async () => {},
    isCurrent: () => true,
    apply: () => {}, notify: () => {}, merge: (_old, value) => value,
    renderWorkspace: (value) => effects.push({ sessions: value.workspace_sessions }),
    updateComposer: () => {}, panel: () => null, loadLogs: async () => {},
    normalizeHooks: (value) => value, hookSignature: JSON.stringify, currentHookSignature: () => '',
    patch: (_token, _patch, effect) => { effect(); return true; },
    commit: (_token, effect) => { effect(); return true; },
    saveCache: (id) => effects.push(['cache', id]), trackRecap: () => effects.push('recap'),
    ...overrides,
  };
  const maintenance = createPollMaintenance(host);
  return {
    ...maintenance,
    host, record, requests, effects,
    advance: (ms = 4000) => { now += ms; },
    setNow: (v) => { now = v; },
    fresh: (value) => { fresh = value; },
    /** 结束当前所有挂起的 fetch（模拟在途刷新完成）。 */
    releaseFetch: () => { const list = pending.splice(0); for (const r of list) r(); },
    pendingFetchCount: () => pending.length,
  };
}

const renders = (f) => f.effects.filter((e) => typeof e === 'object' && !Array.isArray(e)).length;
const sessionRequests = (f) => f.requests.filter((u) => u.startsWith('/protoclaw/prebuilt_sessions'));
const tick = () => new Promise((resolve) => setImmediate(resolve));

// ── 1. 立即刷新 ─────────────────────────────────────────────────────

test('a session-index event refreshes the focused workspace immediately, bypassing the 3s throttle', async () => {
  const f = fixture();
  // 刚刷新过：周期刷新会被节流挡住
  f.host.setWorkspaceRefresh(f.host.now());
  await f.refreshWorkspaceNow('host');
  assert.equal(sessionRequests(f).length, 1, '推送触发绕过节流');
  assert.equal(renders(f), 1, '新数据渲染一次');
  // 同一时刻的周期刷新仍被挡：证明确实是「绕过」而不是「关掉节流」
  f.advance(1000);
  await f.refreshUnfocusedPoll();
  assert.equal(sessionRequests(f).length, 1, '周期路径仍受节流约束');
});

test('an event for another workspace does not trigger a refresh', async () => {
  const f = fixture();
  await f.refreshWorkspaceNow('other-agent');
  assert.deepEqual(f.requests, [], '别的 agent 的事件不取数');
  assert.equal(renders(f), 0);
});

test('blank agentIds and non-workspace / unloaded focus are ignored', async () => {
  const blank = fixture();
  await blank.refreshWorkspaceNow('');
  await blank.refreshWorkspaceNow(undefined);
  assert.deepEqual(blank.requests, []);

  const notWorkspace = fixture({ isWorkspace: () => false });
  await notWorkspace.refreshWorkspaceNow('host');
  assert.deepEqual(notWorkspace.requests, []);

  const notLoaded = fixture({ detailLoaded: () => false });
  await notLoaded.refreshWorkspaceNow('host');
  assert.deepEqual(notLoaded.requests, []);
});

// ── 2. 串行与补跑 ───────────────────────────────────────────────────

test('events arriving mid-refresh collapse into exactly one follow-up run', async () => {
  const f = fixture();
  f.host.holdFetch = true;

  const first = f.refreshWorkspaceNow('host');
  await tick();
  assert.equal(f.pendingFetchCount(), 1, '第一轮已进入请求');

  // 在途期间三个事件：只记一次补跑，不并发取数
  await f.refreshWorkspaceNow('host');
  await f.refreshWorkspaceNow('host');
  await f.refreshWorkspaceNow('host');
  assert.equal(sessionRequests(f).length, 1, '在途期间不并发取数');

  // 补跑与首轮同属一个 promise 链：第一轮结束后它立刻发起第二轮
  f.releaseFetch();
  await tick();
  assert.equal(sessionRequests(f).length, 2, '结束后补跑一次');
  assert.equal(f.pendingFetchCount(), 1, '补跑已进入请求');

  f.releaseFetch();
  await first;
  await tick();
  assert.equal(sessionRequests(f).length, 2, '补跑结束后不再追加');
  // 内容未变时合并短路不重绘（既有语义）：两轮请求、最多一次渲染
  assert.equal(renders(f), 1, '未变化的数据不重复渲染');
});

test('a follow-up is skipped when focus moved away during the in-flight run', async () => {
  const f = fixture();
  f.host.holdFetch = true;
  let focused = 'host';
  f.host.focused = () => focused;

  const first = f.refreshWorkspaceNow('host');
  await tick();
  await f.refreshWorkspaceNow('host'); // 置待跑标记
  focused = 'elsewhere';              // 刷新期间切走
  f.releaseFetch();
  await first;
  await tick();
  assert.equal(sessionRequests(f).length, 1, '焦点已移走：剩余信号作废，不做无主刷新');
});

// ── 3. 轮询间隔降频条件 ─────────────────────────────────────────────

/**
 * 用「3s 节流窗口是否放行」反推实际间隔。
 * 返回 true = 当前生效的是 3s 间隔。
 */
async function pollIntervalIsThreeSeconds(f) {
  const base = 1_000_000;
  f.setNow(base);
  f.host.setWorkspaceRefresh(base - 3001);
  const before = sessionRequests(f).length;
  await f.refreshUnfocusedPoll();
  return sessionRequests(f).length > before;
}

test('the session list polls every 30s only when the server declares session-index push', async () => {
  const supported = fixture({ sessionIndexPushSupported: () => true });
  assert.equal(await pollIntervalIsThreeSeconds(supported), false, '支持时 3s 窗口不放行');
  supported.setNow(supported.host.now() + 30_001);
  const before = sessionRequests(supported).length;
  await supported.refreshUnfocusedPoll();
  assert.equal(sessionRequests(supported).length, before + 1, '30s 兜底照常放行');

  const unsupported = fixture({ sessionIndexPushSupported: () => false });
  assert.equal(await pollIntervalIsThreeSeconds(unsupported), true, '不支持时维持 3s');
});

test('a healthy SSE connection without the server declaration keeps the 3s poll', async () => {
  // 滚动升级期：连接健康（sseActive true）但服务端未声明支持
  const f = fixture({ sseActive: () => true, sessionIndexPushSupported: () => false });
  assert.equal(await pollIntervalIsThreeSeconds(f), true,
    'SSE 健康不足以降频：服务端必须声明 session-index 支持');
});

test('a host without the capability predicate keeps the 3s poll', async () => {
  const f = fixture();
  delete f.host.sessionIndexPushSupported;
  const rebuilt = createPollMaintenance(f.host);
  const base = 1_000_000;
  f.setNow(base);
  f.host.setWorkspaceRefresh(base - 3001);
  const before = sessionRequests(f).length;
  await rebuilt.refreshUnfocusedPoll();
  assert.equal(sessionRequests(f).length, before + 1, '缺谓词按不支持处理（保守方向）');
});

// ── 4. sse-client 订阅面与能力谓词 ─────────────────────────────────

/**
 * 建立一用例的完整模块图（照 test/frontend-poll-session-consistency.test.js）：
 * classic 相跑真实脚本章序，ESM 侧装载 SSE / 轮询 / 侧栏发现链。
 */
async function withPushCase(fetches, fn, overrides = {}) {
  class MockEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.readyState = 1;
      MockEventSource.inst = this;
    }
    addEventListener(kind, handler) {
      if (!this.listeners.has(kind)) this.listeners.set(kind, []);
      this.listeners.get(kind).push(handler);
    }
    close() { this.readyState = 2; }
    emit(kind, data) {
      for (const handler of this.listeners.get(kind) || []) handler({ data: JSON.stringify(data) });
    }
  }
  const jsonResponse = (body) => ({ ok: true, status: 200, json: async () => body });
  const calls = { forceFullPoll: 0 };

  return withP2EsmCase({
    classic: (sandbox) => {
      prepareClassicSandbox(sandbox);
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      prepareEsmModules(sandbox, APP_MAIN_DOMAIN);
      prepareSidebarDomain(sandbox);
      sandbox.run('window.__clawAuthReady = new Promise(() => {});');
    },
    globals: {
      EventSource: MockEventSource,
      ClawToast: { show() {} },
      marked: { Renderer: class {}, setOptions() {}, parse: () => '' },
      hljs: { getLanguage: () => null, highlight: () => ({ value: '' }) },
      // 侧栏投影判定远程条目时读取；本文件的用例只断言会话列表请求，不涉及远程
      isRemoteNamespaceAgentId: (id) => String(id).startsWith('remote:'),
      performance: { now: () => Date.now() },
      fetch: async (url) => {
        const target = String(url);
        fetches.push(target);
        if (target.includes('/protoclaw/get_connected_agents')) return jsonResponse([]);
        if (target === '/api/agents') return jsonResponse({ agents: [], connected: [] });
        if (target.includes('/protoclaw/prebuilt_sessions')) return jsonResponse({ revision: 3, sessions: [] });
        if (target.includes('/protoclaw/threads')) return jsonResponse({ threads: [] });
        return jsonResponse({});
      },
      // 本批不驱动的 classic 落点（会话视图渲染 / 输入面同步）
      _syncPersistentActionButton: () => {},
      _syncPersistentInputUi: () => {},
      updateChatContextBar: () => {},
      refreshAgentCallStates: async () => {},
      renderFeaturePanel: () => {},
      __sinkForceFullPoll: () => { calls.forceFullPoll += 1; },
      ...overrides,
    },
  }, async (c) => {
    await c.load('public/src/modules/thread-store.js');
    const sse = await c.load('public/src/modules/sse-client.js');
    const agentStore = await c.load('public/src/modules/agent-store-state.js');
    const hostMod = await c.load('public/src/modules/poll-maintenance-host.js');
    // 全量对账宿主：生产由 app-main 的 poll 循环承担，本文件只关心它是被
    // 调用了一次，用记录器覆盖（编排域求值期挂载在模块相之后，此处晚绑定生效）。
    c.window.ClawFW.forceFullPollOnce = () => c.window.__sinkForceFullPoll();
    return fn({ c, sse, agentStore, hostMod, MockEventSource, calls });
  });
}

/** 把聚焦目标设成已加载详情的工作空间宿主。 */
function focusWorkspace(c, agentStore, id = 'programming-helper') {
  agentStore.setAllAgents([{
    id, source: 'prebuilt', kind: 'workspace',
    workspace_sessions: { sessions: [] },
  }]);
  agentStore.setFocusedAgentId(id);
  c.window.AgentLoaderHost.loadedAgentDetailIds.add(id);
}

const sessionListFetches = (fetches, id = 'programming-helper') => fetches
  .filter((u) => u.startsWith('/protoclaw/prebuilt_sessions') && u.includes(`agentId=${id}`));

test('sessionIndexPushSupported needs both a live connection and the server declaration', async () => {
  await withPushCase([], async ({ sse, MockEventSource }) => {
    assert.equal(sse.sessionIndexPushSupported(), false, '未连接为假');
    sse.bootSseClient();
    MockEventSource.inst.emit('hello', { hello: true });
    assert.equal(sse.isSseActive(), true);
    assert.equal(sse.sessionIndexPushSupported(), false, '服务端未声明为假（滚动升级期）');
    MockEventSource.inst.emit('hello', { hello: true, features: ['session-index'] });
    assert.equal(sse.sessionIndexPushSupported(), true);
    MockEventSource.inst.emit('shutdown', {});
    assert.equal(sse.sessionIndexPushSupported(), false, '断连后回落');
  });
});

test('subscribeSessionIndexEvents delivers frames, drops malformed ones and unsubscribes', async () => {
  await withPushCase([], async ({ sse, MockEventSource }) => {
    sse.bootSseClient();
    MockEventSource.inst.emit('hello', { hello: true, features: ['session-index'] });

    const seen = [];
    const unsubscribe = sse.subscribeSessionIndexEvents((event) => seen.push(event));
    MockEventSource.inst.emit('session-index', { kind: 'session-index', agentId: 'ph', revision: 12 });
    assert.deepEqual(seen, [{ agentId: 'ph', revision: 12 }]);

    // 缺 agentId：丢弃（说明层过滤位，不是兜底分支——帧没有归属就没有刷新对象）
    MockEventSource.inst.emit('session-index', { kind: 'session-index' });
    assert.equal(seen.length, 1);

    unsubscribe();
    MockEventSource.inst.emit('session-index', { kind: 'session-index', agentId: 'ph', revision: 13 });
    assert.equal(seen.length, 1, '取消订阅后不再分发');
  });
});

test('session-index frames reach the focused workspace through the poll-maintenance wiring', async () => {
  const fetches = [];
  await withPushCase(fetches, async ({ c, sse, agentStore, hostMod, MockEventSource }) => {
    focusWorkspace(c, agentStore);
    sse.bootSseClient();
    MockEventSource.inst.emit('hello', { hello: true, features: ['session-index'] });
    // 首轮轮询建立订阅（生产里发生在首屏之后）
    await hostMod.refreshUnfocusedPoll();
    const before = sessionListFetches(fetches).length;
    assert.ok(before >= 1, '首轮轮询取过会话列表');

    MockEventSource.inst.emit('session-index', { kind: 'session-index', agentId: 'programming-helper', revision: 4 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sessionListFetches(fetches).length, before + 1, '推送触发了一次会话列表刷新');

    // 别的 agent 的帧不刷新
    MockEventSource.inst.emit('session-index', { kind: 'session-index', agentId: 'coder', revision: 5 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sessionListFetches(fetches).length, before + 1, '别的 agent 的帧不取数');
  });
});

test('thread.* frames also refresh the focused workspace session list', async () => {
  const fetches = [];
  await withPushCase(fetches, async ({ c, sse, agentStore, hostMod, MockEventSource }) => {
    focusWorkspace(c, agentStore);
    sse.bootSseClient();
    MockEventSource.inst.emit('hello', { hello: true, features: ['session-index'] });
    await hostMod.refreshUnfocusedPoll();
    const before = sessionListFetches(fetches).length;

    // 线程标题 / 状态变化来自线程清单，不经过会话索引提交
    MockEventSource.inst.emit('thread.head-advanced', {
      threadId: 'wt-1', kind: 'thread.head-advanced',
      agentId: 'programming-helper', fromSessionId: 'a', toSessionId: 'b',
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(sessionListFetches(fetches).length, before + 1, 'thread 帧触发会话列表刷新');
  });
});

test('the full-reconcile callback refreshes the focused session list once', async () => {
  const fetches = [];
  await withPushCase(fetches, async ({ c, sse, agentStore, MockEventSource }) => {
    focusWorkspace(c, agentStore);
    sse.bootSseClient();
    MockEventSource.inst.emit('hello', { hello: true, features: ['session-index'] });
    // 首轮轮询建立订阅 + 记录 revision，之后的重连走条件请求
    await c.window.refreshUnfocusedPoll();
    const before = sessionListFetches(fetches).length;

    // resync（服务端重启 / 缓冲超界）：全量对账 + 会话列表立即补刷
    MockEventSource.inst.emit('resync', { reason: 'ring-overflow' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(sessionListFetches(fetches).length, before + 1,
      'resync 后不依赖 30s 兜底，立即补刷一次会话列表');
    assert.equal(typeof c.window.ClawFW.SseClient.subscribeFullReconcile, 'function');
  });
});
