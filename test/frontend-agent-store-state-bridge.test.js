import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs, loadModuleOnce } from './helpers/esm-module-loader.js';
import { createFrontendSandbox } from './helpers/frontend-vm.js';

const DOMAIN = 'agent-store';
const MODULE = 'public/src/modules/agent-store-state.js';
// 仍在桥上的三个键：初值来自 app-core 的注册行，claim 吸收 classic 相的早写。
const BRIDGED = {
  allAgents: [],
  focusedAgentId: null,
  readOnlyMode: false,
};
// 纯模块状态的四个键：初值写在 owner 模块的声明里，
// 不经 defineKey 注册，也不能从 window 读写。
const MODULE_OWNED = {
  loadAgentsInFlight: null,
  lastAgentListRefreshAt: 0,
  lastCallStateRefreshAt: 0,
  expandedProjectIds: new Set(),
};

async function setup() {
  const cleanup = installBrowserStubs();
  await loadModuleOnce('public/src/modules/kernel-state.js', { installGlobals: false });
  for (const [key, value] of Object.entries(BRIDGED)) window.KernelState.defineKey(DOMAIN, key, value);
  return { cleanup };
}

function cleanupKeys() {
  for (const key of Object.keys(BRIDGED)) delete window[key];
  delete window.KernelState;
}

test('agent-store claim absorbs early bridge values without copying list references', async () => {
  const { cleanup } = await setup();
  try {
    const agents = [{ id: 'early-agent' }];
    window.allAgents = agents;
    window.focusedAgentId = 'early-agent';

    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    assert.strictEqual(module.allAgents, agents);
    assert.equal(module.focusedAgentId, 'early-agent');
  } finally {
    cleanupKeys();
    cleanup();
  }
});

test('agent-store module-owning keys keep declared initials and never appear on the bridge', async () => {
  const { cleanup } = await setup();
  try {
    // 撤桥后这四个键没有 window 访问器：写 window 同名属性只是造一个普通属性，
    // 模块状态不受影响（原先「夹具写 window 经 setter 进入模块」的通道已失效）。
    for (const key of Object.keys(MODULE_OWNED)) {
      assert.equal(key in window, false, `${key} 不应再经 defineKey 注册`);
    }
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    assert.equal(module.loadAgentsInFlight, null);
    assert.equal(module.lastAgentListRefreshAt, 0);
    assert.equal(module.lastCallStateRefreshAt, 0);
    assert.ok(module.expandedProjectIds instanceof Set);
    assert.equal(module.expandedProjectIds.size, 0);
  } finally {
    cleanupKeys();
    cleanup();
  }
});

test('agent-store bridge preserves classic writes for bridged keys and module setters for the rest', async () => {
  const { cleanup } = await setup();
  try {
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    // 仍在桥上的键：classic 写 → 模块可变绑定。
    const replacement = [{ id: 'classic-agent' }];
    window.allAgents = replacement;
    assert.strictEqual(module.allAgents, replacement);
    window.readOnlyMode = true;
    assert.equal(module.readOnlyMode, true);
    window.focusedAgentId = 'focus-2';
    assert.equal(module.focusedAgentId, 'focus-2');

    // 纯模块状态：只经 owner 模块的导出读写。
    const promise = Promise.resolve('in-flight');
    module.setLoadAgentsInFlight(promise);
    assert.strictEqual(module.loadAgentsInFlight, promise);

    const expanded = new Set(['p1']);
    module.setExpandedProjectIds(expanded);
    assert.strictEqual(module.expandedProjectIds, expanded);

    module.setLastAgentListRefreshAt(123);
    assert.equal(module.lastAgentListRefreshAt, 123);
    module.setLastCallStateRefreshAt(456);
    assert.equal(module.lastCallStateRefreshAt, 456);
    // 模块写不会在窗口上造出同名属性（撤桥后没有镜像面）。
    assert.equal('loadAgentsInFlight' in window, false);
  } finally {
    cleanupKeys();
    cleanup();
  }
});

// 放在最后：本用例按生产路径 import 真实装载器宿主（无 query，与图内其它模块同一实例），
// 因此会把 agent-store owner 绑到本用例的 window 上；前面的状态/桥用例各自用隔离
// 实例，顺序调换会让它们的「早期桥值被 claim 吸收」断言读到前一个世界。
test('real loadAgents reuses an in-flight request across owner claim and releases it after failure', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const ctx = createFrontendSandbox({
    performance,
    console: { ...console, error() {}, warn() {} },
  });
  ctx.loadSource('public/src/modules/action-dispatcher.js');
  // session-view-state 自 P4 T2 起是 ESM，且 session-view-commit-host 改具名 import
  // （不再在求值期经 `window.createSessionViewCommitHost()` 取 classic 实现）——
  // 装载链不再需要它的 classic 前置，本用例也不触达会话视图 API。
  // runtime-status 的 200ms 通知时钟在模块求值时启动（与 classic 加载期同义）：
  // 本用例不验它，关掉周期排程免得进程留句柄。
  ctx.setInterval = () => 0;
  ctx.clearInterval = () => {};
  ctx.createPollCoordinatorHost = () => ({
    run: async () => {}, fastInterval: () => 1000, setTimeout: () => 0, clearTimeout: () => {},
  });
  ctx.createWorkspaceSurfaceHost = () => ({ state: {} });
  ctx.createRuntimeSwitchHost = () => ({ state: {} });
  ctx.createCompactResumeHost = () => ({ state: {}, now: () => Date.now() });
  ctx.createAgentCallStatesHost = () => ({ state: {} });
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousFetch = globalThis.fetch;
  const previousLocalStorage = globalThis.localStorage;
  globalThis.window = ctx;
  // app-core 求值期读 localStorage（主题 / 语言持久值）：ESM 裸引用走宿主 realm。
  globalThis.localStorage = ctx.localStorage;
  // dom-refs（随 sidebar-render → p2-bootstrap-dom 进图）在模块相解析 DOM 引用。
  globalThis.document = ctx.document;
  // 装载器宿主的 viewer 快照走裸 fetch（模块在宿主 realm 求值）：给确定性响应，
  // 不让真实网络参与本用例。
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ agents: [] }) });
  try {
    // 侧栏装载链自 P4 T2 起是 ESM（sidebar-render → 装载器宿主）：真实 import
    // 路线。宿主面一律在调用时点晚绑定 `window.X`，因此 `ctx.invoke` 替身可以在
    // 装载之后写入同一 window。
    // 只从装载器宿主入口进图：它静态 import sidebar-render，后者的桥键在整图里
    // 只注册一次（两次独立 import 会得到两个入口实例 → 桥键重复注册）。
    // 无 query 的真实图入口：本文件只在这一处装载它，且图内其它模块（session-ui）
    // 也按无 query 路径 import 同一文件——加 query 会让它求出第二份实例并撞桥键。
    // app-core（P4 T5 起 ESM）必须与整图共享同一实例：本文件只有本用例装载它，
    // 且导入发生在 globalThis.window 指向本沙箱之后（模块求值期读 window.KernelState）。
    await import(new URL('../public/src/app-core.js', import.meta.url).href);
    await import(new URL('../public/src/modules/agent-snapshot-loader-host.js', import.meta.url).href);
    // 同一份 owner 实例：图内 agent-snapshot-loader-host 静态 import 的正是它。
    const store = await import(new URL('../public/src/modules/agent-store-state.js', import.meta.url).href);
    ctx.invoke = async () => { calls += 1; await pending; throw new Error('controlled read failure'); };
    const first = ctx.run('loadAgents()');
    const second = ctx.run('loadAgents()');
    assert.equal(calls, 1, 'concurrent reads must share the existing request');
    // 在读的是同一个 owner（agent-store 模块的可变绑定），不是第二份模块实例
    assert.ok(store.loadAgentsInFlight, '在飞请求登记在 agent-store owner 上');
    release();
    await Promise.all([first, second]);
    assert.equal(store.loadAgentsInFlight, null, 'a failed read must release the mutex');
    await ctx.run('loadAgents()');
    assert.equal(calls, 2, 'a later request must not remain stuck behind the settled promise');
  } finally {
    release();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = previousFetch;
    if (previousLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousLocalStorage;
  }
});
