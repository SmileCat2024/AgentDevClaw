/**
 * 布局记录存储与恢复编排（panel-layout-store，ADR-0060 决策 4/5/6）单元测试。
 *
 * 装载路线：真实 ESM import（globalThis.window 预置为普通对象，store 的模块相
 * 只做订阅挂载与命名空间初始化）。每个用例用唯一 query 绕开模块缓存；fetch /
 * localStorage 经 globalThis 替换，after 恢复。全流程（登记表 ↔ 记录、恢复浮
 * 动实例）走真实面板宿主沙箱，见 frontend-panel-lifecycle.test.js 的追加用例；
 * 本文件只测 store 自身：串行写队列、过期响应保护、openPage 镜像幂等、
 * 一次性迁移、restore 给不出节点清记录、未声明面板的浮动不恢复。
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const realFetch = globalThis.fetch;
const realWindow = globalThis.window;

/** 排空微任务队列（store 的持久化与恢复都经 queueMicrotask / Promise 链）。 */
const drain = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => {
  globalThis.fetch = realFetch;
  globalThis.window = realWindow;
});

/** 建立一个可编程 fetch 与 window 桩，装载一份独立的 store 实例。 */
async function loadStore(tag, { prefsLayout = null, autoload = true } = {}) {
  const puts = [];
  globalThis.window = {
    focusedAgentId: 'ws-a',
    ClawFW: {},
    // render-entry-state 模块相向 KernelState 认领存储（node 测试给最小桩）
    KernelState: { claim() {} },
    localStorage: {
      _kv: new Map(),
      getItem(k) { return this._kv.has(k) ? this._kv.get(k) : null; },
      setItem(k, v) { this._kv.set(k, String(v)); },
      removeItem(k) { this._kv.delete(k); },
    },
  };
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') {
      puts.push({ url, body: JSON.parse(opts.body) });
      return { ok: true };
    }
    return { ok: true, status: 200, json: async () => ({ prefs: { layout: prefsLayout } }) };
  };
  const store = await import(`../public/src/modules/panel-layout-store.js?case=${tag}`);
  store.setRegistryProvider({
    listAliveInstances: () => [],
    findEntryByHostNode: () => null,
    findEntryByInstanceKey: () => null,
    createInstanceFromRecord: () => null,
  });
  // 触发布局加载（GET 一次取回），后续 setLayoutOpenPage / notify 才会落盘。
  // 需要在加载前布置桩（如迁移用例的旧键与面板清单）时传 autoload:false。
  if (autoload) {
    globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
    await drain();
  }
  return { store, puts, window: globalThis.window };
}

const WS_SCOPE = { level: 'workspace', agentId: 'ws-a' };

test('布局写按序串行：在途请求未完成时后续变化排队，各自携带发出时刻的快照', async () => {
  let gate = null;
  const puts = [];
  globalThis.window = { focusedAgentId: 'ws-a', ClawFW: {}, KernelState: { claim() {} }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') {
      puts.push(JSON.parse(opts.body));
      if (puts.length === 1) await new Promise((resolve) => { gate = resolve; }); // 第一笔挂起在途
      return { ok: true };
    }
    return { ok: true, status: 200, json: async () => ({ prefs: { layout: null } }) };
  };
  const store = await import('../public/src/modules/panel-layout-store.js?case=queue');
  store.setRegistryProvider({ listAliveInstances: () => [], findEntryByHostNode: () => null, findEntryByInstanceKey: () => null, createInstanceFromRecord: () => null });
  globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  assert.equal(puts.length, 0, '布局加载是 GET，不产生写');

  store.setLayoutOpenPage({ page: 'ws:ws-a', panel: 'files' });
  await drain();
  assert.equal(puts.length, 1, '第一笔已发出');
  assert.deepEqual(puts[0].layout.openPage, { page: 'ws:ws-a', panel: 'files' });

  // 第一笔在途时再次变化：第二笔排队，且携带的是发出时刻的最新快照。
  store.setLayoutOpenPage({ page: 'session:ws-a:s1', panel: 'logs' });
  await drain();
  assert.equal(puts.length, 1, '在途未完成前第二笔不并发');
  gate();
  await drain();
  assert.equal(puts.length, 2, '前一笔落定后队列接续');
  assert.deepEqual(puts[1].layout.openPage, { page: 'session:ws-a:s1', panel: 'logs' });
});

test('openPage 同值幂等不写；布局未加载时不写；远程身份不写', async () => {
  const { store, puts } = await loadStore('idempotent');
  store.setLayoutOpenPage({ page: 'ws:ws-a', panel: 'files' });
  store.setLayoutOpenPage({ page: 'ws:ws-a', panel: 'files' });
  await drain();
  assert.equal(puts.length, 1, '同值合并只发一笔');

  // 关闭（panel: null）与「没有种子」（null）是不同的值，各自落盘一次
  store.setLayoutOpenPage({ page: 'ws:ws-a', panel: null });
  await drain();
  assert.equal(puts.length, 2, 'panel 转 null 是一次真实变化');
  assert.deepEqual(puts[1].body.layout.openPage, { page: 'ws:ws-a', panel: null });

  // 远程身份：不产生写入
  globalThis.window.isRemoteNamespaceAgentId = () => true;
  store.setLayoutOpenPage({ page: 'ws:ws-a', panel: 'other' });
  await drain();
  assert.equal(puts.length, 2, '远程身份不产生写入');
});

test('布局未加载时不写 openPage（加载后由状态模块重申）', async () => {
  const { store, puts } = await loadStore('not-loaded', { autoload: false });
  store.setLayoutOpenPage({ page: 'ws:ws-a', panel: 'files' });
  await drain();
  assert.equal(puts.length, 0, '未加载布局：写被忽略（整节覆写会冲掉服务端记录）');
});

test('过期响应保护：GET 返回时身份已切换，布局不落到新空间', async () => {
  let releaseGet = null;
  const puts = [];
  globalThis.window = { focusedAgentId: 'ws-a', ClawFW: {}, KernelState: { claim() {} }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  let staleLayoutCalls = 0;
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') { puts.push(JSON.parse(opts.body)); return { ok: true }; }
    return new Promise((resolve) => { releaseGet = () => resolve({ ok: true, status: 200, json: async () => ({ prefs: { layout: { openPage: { page: 'ws:ws-a', panel: 'files' }, instances: {} } } }) }); });
  };
  const store = await import('../public/src/modules/panel-layout-store.js?case=stale');
  store.setRegistryProvider({ listAliveInstances: () => [], findEntryByHostNode: () => null, findEntryByInstanceKey: () => null, createInstanceFromRecord: () => null });
  // 刷新种子监听：过期响应不得把旧空间的种子送进状态模块
  store.setOpenPageListener(() => { staleLayoutCalls += 1; });

  globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  // GET 还挂着时用户切走
  globalThis.window.focusedAgentId = 'ws-b';
  releaseGet();
  await drain();
  assert.equal(staleLayoutCalls, 0, '过期布局不得触发种子监听（旧空间的种子不落到新空间）');
  store.setLayoutOpenPage({ page: 'ws:ws-b', panel: 'probe' });
  await drain();
  assert.equal(puts.length, 0, '未加载成功的 store 不落盘');
});

test('一次性迁移：旧键读出即删，工作空间级声明面板并入 layout，只发生一次', async () => {
  const legacy = JSON.stringify({ 'cat-float': { owner: 'cat-plugin', left: 30, top: 40 }, 'stray-float': { owner: 'nobody', left: 1, top: 1 } });
  const { puts, window: win } = await loadStore('migrate', { autoload: false });
  win.localStorage._kv.set('claw-plugin-floating:v2', legacy);
  let removeCalls = 0;
  const rawRemove = win.localStorage.removeItem.bind(win.localStorage);
  win.localStorage.removeItem = (k) => { if (k === 'claw-plugin-floating:v2') removeCalls += 1; rawRemove(k); };
  // cat-plugin 提供的面板：已声明且工作空间级；stray 的提供者没有任何面板 → 丢弃
  win.ClawPanels = {
    get: () => null,
    getAll: () => [{ id: 'cat', owner: 'cat-plugin', binding: { level: 'workspace' } }],
    getAvailable: () => [],
  };
  win.getCurrentHostAgentRecord = () => ({ id: 'ws-a' });

  globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  assert.equal(removeCalls, 1, '旧键读出后立即删除');  await drain();
  const record = puts.at(-1)?.body?.layout?.instances;
  assert.deepEqual(record, {
    'cat@ws:ws-a': { panelId: 'cat', scope: WS_SCOPE, float: { component: 'cat-float', left: 30, top: 40 } },
  });

  // 再次加载（幂等路径）不再迁移：removeItem 仍只有一次
  globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  assert.equal(removeCalls, 1, '键已删除，第二次加载无迁移');
});

test('restore 给不出节点：float 记录清掉且不重试，条目随实例缺席一并移除', async () => {
  const { store, puts, window: win } = await loadStore('restore-null', {
    prefsLayout: {
      openPage: null,
      instances: {
        'cat@ws:ws-a': { panelId: 'cat', scope: WS_SCOPE, float: { component: 'cat-float', left: 1, top: 2 } },
      },
    },
  });
  let restoreArgs = null;
  win.ClawPanels = { get: () => ({ id: 'cat', binding: { level: 'workspace' } }), getAll: () => [], getAvailable: () => [] };
  win.ClawHost = {
    getFloatLayoutState: () => [], // 浮出中的实例：恢复时刻为空（restore 成功后才浮出）
    getFloatOwners: () => [{ id: 'cat-float', owner: 'cat-plugin' }],
    getPluginLoadState: () => 'loaded',
    getPanelStubInfo: () => null,
    restoreFloatComponent: (componentId, bodyEl, context) => {
      restoreArgs = { componentId, bodyEl, context };
      return Promise.resolve(null);
    },
    floats: { open: () => { throw new Error('不应浮出'); } },
  };  let created = 0;
  store.setRegistryProvider({
    listAliveInstances: () => [],
    findEntryByHostNode: () => null,
    findEntryByInstanceKey: () => null,
    createInstanceFromRecord: (panelId, scope) => { created += 1; assert.equal(panelId, 'cat'); assert.deepEqual(scope, WS_SCOPE); return { bodyEl: {}, context: { visible: false } }; },
  });

  globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  assert.equal(created, 1, '实例按记录创建');
  assert.equal(restoreArgs.componentId, 'cat-float');
  assert.deepEqual(restoreArgs.context, { visible: false }, 'restore 拿到实例下发过的上下文');
  await drain();
  const layout = puts.at(-1)?.body?.layout;
  assert.deepEqual(layout.instances, {}, '给不出节点 → float 清掉、条目移除');
});

test('未声明面板的浮动不恢复：记录原样保留等待', async () => {
  const { store, puts, window: win } = await loadStore('undeclared', {
    prefsLayout: {
      openPage: null,
      instances: {
        'legacy@ws:ws-a': { panelId: 'legacy', scope: WS_SCOPE, float: { component: 'legacy-float', left: 1, top: 2 } },
      },
    },
  });
  win.ClawPanels = { get: () => ({ id: 'legacy', render() {} }), getAll: () => [], getAvailable: () => [] }; // 无 binding 声明
  win.ClawHost = {
    getFloatLayoutState: () => [{ id: 'legacy-float', component: 'legacy-float', home: null, left: 0, top: 0 }],
    getFloatOwners: () => [{ id: 'legacy-float', owner: 'legacy' }],
    getPluginLoadState: () => 'loaded',
    getPanelStubInfo: () => null,
    restoreFloatComponent: () => { throw new Error('未声明面板不应走到 restore'); },
    floats: { open: () => { throw new Error('不应浮出'); } },
  };
  store.setRegistryProvider({
    // 一个无关实例触发记录重建（notifyRegistryChanged 路径）：未恢复条目经
    // pendingRestore 保护原样保留在写回的集合里
    listAliveInstances: () => [{ panelId: 'cat', scope: WS_SCOPE, instanceKey: 'cat@ws:ws-a' }],
    findEntryByHostNode: () => null,
    findEntryByInstanceKey: () => null,
    createInstanceFromRecord: () => { throw new Error('未声明面板不应创建实例'); },
  });

  globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  await store.notifyRegistryChanged();
  await drain();
  const layout = puts.at(-1)?.body?.layout;
  assert.deepEqual(layout.instances['legacy@ws:ws-a'], {
    panelId: 'legacy', scope: WS_SCOPE, float: { component: 'legacy-float', left: 1, top: 2 },
  }, '记录原样保留（rebuild 对账不误删未恢复条目）');
});

test('懒声明面板的浮动恢复：先提前装载插件，落定后再走完整恢复', async () => {
  const puts = [];
  const loadCallbacks = [];
  let loadState = 'loading';
  let ensureCalls = 0;
  let restoreCalls = 0;
  let openedWith = null;
  globalThis.window = {
    focusedAgentId: 'ws-a',
    ClawFW: {},
    KernelState: { claim() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    ClawHost: {
      onPluginLoadSettled(fn) { loadCallbacks.push(fn); },
      getPluginLoadState: () => loadState,
      getFloatLayoutState: () => [],
      getFloatOwners: () => [{ id: 'stub-float', owner: 'stub-plugin' }],
      getPanelStubInfo: (panelId) => (panelId === 'stubbed' ? { pluginId: 'stub-plugin', url: '/plugins/stub/index.js' } : null),
      ensurePlugin: () => { ensureCalls += 1; },
      restoreFloatComponent: () => { restoreCalls += 1; return Promise.resolve({ node: true }); },
      floats: { open: (componentId, node, pos) => { openedWith = { componentId, pos }; } },
    },
  };
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') { puts.push(JSON.parse(opts.body)); return { ok: true }; }
    return { ok: true, status: 200, json: async () => ({ prefs: { layout: { openPage: null, instances: {
      'stubbed@ws:ws-a': { panelId: 'stubbed', scope: WS_SCOPE, float: { component: 'stub-float', left: 11, top: 22 } },
    } } } }) };
  };
  const store = await import('../public/src/modules/panel-layout-store.js?case=stub-prefetch');
  store.setRegistryProvider({ listAliveInstances: () => [], findEntryByHostNode: () => null, findEntryByInstanceKey: () => null, createInstanceFromRecord: () => ({ bodyEl: {}, context: { visible: false } }) });
  // 声明此刻是懒占位（stub）
  globalThis.window.ClawPanels = { get: () => ({ id: 'stubbed', stub: { pluginId: 'stub-plugin' }, binding: { level: 'workspace' } }), getAll: () => [], getAvailable: () => [] };

  globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  assert.equal(ensureCalls, 1, '没等面板打开就提前装载提供它的插件');
  assert.equal(restoreCalls, 0, '装载未落定时不尝试恢复');
  assert.equal(puts.length, 0, '等待落定期间记录无变化、无写入');

  // 插件落定：面板换成已激活的真实注册，恢复流程完整走通
  loadState = 'loaded';
  globalThis.window.ClawPanels.get = () => ({ id: 'stubbed', owner: 'stub-plugin', binding: { level: 'workspace' } });
  for (const fn of loadCallbacks) fn('stub-plugin');
  await drain();
  assert.equal(ensureCalls, 1, '落定后的 recheck 不重复提前装载');
  assert.equal(restoreCalls, 1, '落定后恢复流程发起');
  assert.deepEqual(openedWith, { componentId: 'stub-float', pos: { left: 11, top: 22 } }, '按记录坐标浮出');
});

test('插件激活落定后的 prune：失登记组件的 float 清掉、未落定时不清理', async () => {
  const puts = [];
  const loadCallbacks = [];
  let loadState = 'loading';
  globalThis.window = {
    focusedAgentId: 'ws-a',
    ClawFW: {},
    KernelState: { claim() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    ClawHost: {
      onPluginLoadSettled(fn) { loadCallbacks.push(fn); },
      getPluginLoadState: () => loadState,
      getFloatLayoutState: () => [],
      getFloatOwners: () => [{ id: 'cat-float', owner: 'cat-plugin' }], // gone-float 已不在登记
      getPanelStubInfo: () => null,
      restoreFloatComponent: () => Promise.resolve(null),
      floats: { open() {} },
    },
  };
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') { puts.push(JSON.parse(opts.body)); return { ok: true }; }
    return { ok: true, status: 200, json: async () => ({ prefs: { layout: { openPage: null, instances: {
      'cat@ws:ws-a': { panelId: 'cat', scope: WS_SCOPE, float: { component: 'cat-float', left: 1, top: 2 } },
      'cat2@ws:ws-a': { panelId: 'cat', scope: WS_SCOPE, float: { component: 'gone-float', left: 3, top: 4 } },
    } } } }) };
  };
  const store = await import('../public/src/modules/panel-layout-store.js?case=prune');
  store.setRegistryProvider({ listAliveInstances: () => [], findEntryByHostNode: () => null, findEntryByInstanceKey: () => null, createInstanceFromRecord: () => null });
  // 两块都还停在懒占位阶段：恢复只做提前装载，不动记录
  globalThis.window.ClawPanels = { get: () => ({ id: 'cat', stub: { pluginId: 'cat-plugin' }, binding: { level: 'workspace' } }), getAll: () => [], getAvailable: () => [] };

  globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();

  // 装载未落定（loadState 仍 loading）：prune 直接返回，不清
  for (const fn of loadCallbacks) fn('cat-plugin');
  await drain();
  assert.equal(puts.filter((p) => 'instances' in (p.layout || {})).length, 0, '激活未落定：无任何清理写入');

  // 激活成功：gone-float 已不在登记表，它的 float 记录清掉（条目本身暂留，
  // 等登记表对账决定去留）；仍在登记的 cat-float 原样保留
  loadState = 'loaded';
  globalThis.window.ClawPanels.get = () => ({ id: 'cat', owner: 'cat-plugin', binding: { level: 'workspace' } });
  for (const fn of loadCallbacks) fn('cat-plugin');
  await drain();
  const pruned = puts.at(-1)?.layout?.instances;
  assert.ok(pruned['cat@ws:ws-a']?.float, '仍在登记的组件记录保留');
  assert.equal(pruned['cat2@ws:ws-a']?.float, undefined, '失登记组件的 float 记录清掉');
});

test('组件尚未登记：恢复保留记录等下次，登记后恢复成功（R2）', async () => {
  const { store, puts, window: win } = await loadStore('rework-r2', {
    autoload: false,
    prefsLayout: {
      openPage: null,
      instances: {
        'cat@ws:ws-a': { panelId: 'cat', scope: WS_SCOPE, float: { component: 'cat-float', left: 1, top: 2 } },
      },
    },
  });
  let owners = []; // 插件 mount 内 await 之后才登记：初始为空
  let restoreCalls = 0;
  let opened = null;
  let created = 0;
  win.ClawPanels = { get: () => ({ id: 'cat', stub: false, binding: { level: 'workspace' } }), getAll: () => [], getAvailable: () => [] };
  win.ClawHost = {
    getFloatLayoutState: () => [],
    getFloatOwners: () => owners,
    getPluginLoadState: () => 'loaded',
    getPanelStubInfo: () => null,
    restoreFloatComponent: () => { restoreCalls += 1; return Promise.resolve({ setAttribute() {}, style: {} }); },
    floats: { open: (id, node) => { opened = { id, node }; } },
  };
  const realDoc = globalThis.document;
  globalThis.document = { createElement: () => ({ setAttribute() {}, style: {} }) };
  store.setRegistryProvider({
    listAliveInstances: () => [],
    findEntryByHostNode: () => null,
    findEntryByInstanceKey: () => null,
    createInstanceFromRecord: (panelId) => { created += 1; assert.equal(panelId, 'cat'); return { bodyEl: {}, context: { visible: false } }; },
  });
  try {
    globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
    await drain();
    await drain();
    assert.equal(created, 0, '组件未登记：不发起恢复');
    assert.equal(restoreCalls, 0);

    owners = [{ id: 'cat-float', owner: 'cat-plugin' }]; // 插件完成登记
    globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
    await drain();
    await drain();
    assert.equal(created, 1, '登记后实例按记录创建（若第一次清了记录这里不会发生）');
    assert.equal(restoreCalls, 1, 'restore 被调用');
    assert.equal(opened?.id, 'cat-float', '恢复浮出到记录坐标路径');
    const kept = puts.at(-1)?.body?.layout?.instances?.['cat@ws:ws-a'];
    assert.deepEqual(kept?.float, { component: 'cat-float', left: 1, top: 2 }, '对账后 float 记录仍在');
  } finally {
    globalThis.document = realDoc;
  }
});

test('store 不恢复当前面板（ADR-0067）：加载只把种子交给监听器，不做打开动作', async () => {
  const { store, window: win } = await loadStore('rework-r3', {
    autoload: false,
    prefsLayout: {
      openPage: { page: 'ws:ws-a', panel: 'chat-only' },
      instances: {},
    },
  });
  const seeds = [];
  win.ClawPanels = {
    get: () => ({ id: 'chat-only', binding: { level: 'workspace' } }),
    getAll: () => [],
    getAvailable: () => [{ id: 'chat-only' }],
  };
  win.ClawHost = { getFloatLayoutState: () => [], getFloatOwners: () => [], getPluginLoadState: () => 'loaded', getPanelStubInfo: () => null };
  store.setRegistryProvider({
    listAliveInstances: () => [],
    findEntryByHostNode: () => null,
    findEntryByInstanceKey: () => null,
    createInstanceFromRecord: () => null,
  });
  store.setOpenPageListener((openPage, agentId) => seeds.push({ openPage, agentId }));
  win.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  assert.deepEqual(seeds, [{ openPage: { page: 'ws:ws-a', panel: 'chat-only' }, agentId: 'ws-a' }],
    '种子经单槽监听交给状态模块，store 自己不打开面板');
});

// ── 内容地址通道（ADR-0060 决策 5）──────────────────────────────

test('惰性恢复条目：无实例时对账保留，deleteRecordEntry 删条目，getRecordedAddress 读地址', async () => {
  const address = { type: 'files-scene', target: { panes: [['tree', 'a.js']] }, params: { selected: ['a.js'], activePane: 0, splitRatio: 0.5, splitDirection: 'horizontal' } };
  const { store, puts, window: win } = await loadStore('lazy-keys', {
    autoload: false,
    prefsLayout: {
      openPage: null,
      instances: {
        'files@thread:ph:t1': { panelId: 'files', scope: { level: 'conversation', agentId: 'ph', threadId: 't1', sessionId: 's1' }, address },
      },
    },
  });
  win.ClawPanels = { get: () => null, getAll: () => [], getAvailable: () => [] };
  let protectedKeys = ['files@thread:ph:t1'];
  store.setLazyRecordKeys(() => protectedKeys);
  win.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
  await drain();
  assert.equal(store.getRecordedAddress('files@thread:ph:t1'), address, '记录地址可读（实例创建时的恢复输入）');
  assert.equal(store.getRecordedAddress('missing@ws:x'), null, '无记录条目返回 null');

  // 无实例的对账：受保护条目保留（含地址）
  await store.notifyRegistryChanged();
  await drain();
  let layout = puts.at(-1)?.body?.layout;
  assert.deepEqual(layout.instances['files@thread:ph:t1']?.address, address, '惰性条目保留');

  // 保护解除（页签关闭路径）：条目从记录删掉
  protectedKeys = [];
  assert.equal(store.deleteRecordEntry('files@thread:ph:t1'), true);
  assert.equal(store.deleteRecordEntry('files@thread:ph:t1'), false, '重复删除幂等');
  await drain();
  layout = puts.at(-1)?.body?.layout;
  assert.equal(layout.instances['files@thread:ph:t1'], undefined, '删掉后不再出现在写回集合');
});

test('连续对账落到同一快照：只发一笔（内容未变不写）', async () => {
  const { store, puts } = await loadStore('dedupe');
  await store.notifyRegistryChanged();
  await drain();
  await store.notifyRegistryChanged();
  await drain();
  assert.equal(puts.length, 1, '相同快照合并为一笔 PUT');
});

test('PUT 响应回写缺了地址：warn 提示实例键（服务端超限丢弃的观察点）', async () => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  const puts = [];
  globalThis.window = { focusedAgentId: 'ws-a', ClawFW: {}, KernelState: { claim() {} }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') {
      puts.push(JSON.parse(opts.body));
      // 复刻服务端行为：超限地址被丢弃后，保存结果随响应回写
      const saved = JSON.parse(JSON.stringify(JSON.parse(opts.body)));
      delete saved.layout.instances['probe@ws:ws-a'].address;
      return { ok: true, status: 200, json: async () => saved };
    }
    return { ok: true, status: 200, json: async () => ({ prefs: { layout: null } }) };
  };
  try {
    const store = await import('../public/src/modules/panel-layout-store.js?case=drop-warn');
    store.setRegistryProvider({
      listAliveInstances: () => [{ panelId: 'probe', scope: WS_SCOPE, instanceKey: 'probe@ws:ws-a', address: { type: 'probe' } }],
      findEntryByHostNode: () => null,
      findEntryByInstanceKey: () => null,
      createInstanceFromRecord: () => null,
    });
    globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
    await drain();
    await store.notifyRegistryChanged();
    await drain();
    assert.deepEqual(puts.at(-1)?.layout?.instances?.['probe@ws:ws-a']?.address, { type: 'probe' }, '地址随快照发出');
    assert.ok(warnings.some((w) => w.includes('probe@ws:ws-a') && w.includes('丢弃')), '响应缺地址 → warn 含实例键');
  } finally {
    console.warn = origWarn;
  }
});

test('PUT 响应原样带回地址：不 warn（JSON 往返一致，对象比较恒不等不能误报）', async () => {
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.map(String).join(' '));
  globalThis.window = { focusedAgentId: 'ws-a', ClawFW: {}, KernelState: { claim() {} }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  globalThis.fetch = async (url, opts) => {
    if (opts?.method === 'PUT') {
      // 复刻服务端行为：地址合法时随保存结果原样回写（JSON 往返副本）
      const saved = JSON.parse(JSON.stringify(JSON.parse(opts.body)));
      return { ok: true, status: 200, json: async () => saved };
    }
    return { ok: true, status: 200, json: async () => ({ prefs: { layout: null } }) };
  };
  try {
    const store = await import('../public/src/modules/panel-layout-store.js?case=keep-quiet');
    store.setRegistryProvider({
      listAliveInstances: () => [{ panelId: 'probe', scope: WS_SCOPE, instanceKey: 'probe@ws:ws-a', address: { type: 'probe' } }],
      findEntryByHostNode: () => null,
      findEntryByInstanceKey: () => null,
      createInstanceFromRecord: () => null,
    });
    globalThis.window.ClawFW.panelLayoutRecheck({ agentId: 'ws-a' });
    await drain();
    await store.notifyRegistryChanged();
    await drain();
    assert.ok(!warnings.some((w) => w.includes('丢弃')), '地址往返一致 → 不 warn');
  } finally {
    console.warn = origWarn;
  }
});
