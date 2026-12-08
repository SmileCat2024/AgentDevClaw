import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBrowserStubs, loadModuleOnce } from './helpers/esm-module-loader.js';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules } from './p2-classic-hosts.js';

const DOMAIN = 'orchestration';
const MODULE = 'public/src/modules/orchestration-state.js';
// 仍在桥上的两键：初值来自 app-core 的注册行，claim 吸收 classic 相的早写。
const BRIDGED = {
  currentRuntimeAgentId: null,
  _switchEpoch: 0,
};
// 已撤桥（ESM 收敛步骤 2）：初值写在 owner 模块声明里，窗口上不再有访问器。
const MODULE_OWNED = {
  pendingSwitchTarget: null,
  pendingSwitchSerial: 0,
  _navigationGuardEpoch: 0,
  _pendingSessionNavigation: null,
  _chatLoadingSession: false,
  _restoredScrollTop: null,
  // _chatLoadingTimeout 不在此列：它更早即由 ESM 域模块唯一持有，从未上桥。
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

test('real pending navigation survives claim and is invalidated by subsequent user navigation', async () => {
  // app-core 自 P4 T5 起是 ESM：桥键在模块相注册，故整条用例走 withP2EsmCase 的
  // 真实图（同一 case 内 app-core 与 orchestration-state 共享一代实例）。
  await withP2EsmCase({ classic: (sandbox) => prepareEsmModules(sandbox, APP_CORE_DOMAIN) }, async (c) => {
    // 生产不再注册该桥键（_chatLoadingTimeout 归 ESM 域模块唯一持有）。
    assert.equal(c.read("'_chatLoadingTimeout' in window"), false);
    const pending = c.read("beginPendingSessionNavigation('agent-a', 'session-a')");
    const module = await c.load(MODULE);
    assert.strictEqual(module._pendingSessionNavigation, pending);
    assert.equal(c.read("hasPendingSessionNavigation({ id: 'agent-a' })"), true);
    c.read("updatePendingSessionNavigation('session-b', 'starting-runtime')");
    assert.equal(module._pendingSessionNavigation.sessionId, 'session-b');
    c.read('bumpNavigationGuard()');
    assert.equal(module._navigationGuardEpoch, 1);
    assert.equal(module._pendingSessionNavigation, null);
    assert.equal(c.read('hasPendingSessionNavigation()'), false);
  });
});

test('集中入口把非初值写进 orchestration owner（注入通道本身有效）', async () => {
  // 上面那条用例走的是真实图里的生产写路径（beginPendingSessionNavigation 等）。
  // 这一条专门钉注入通道：经 test/p2-classic-hosts 的 writeDomainState 调到 owner
  // 的导出 setter。注入值刻意都不是初值，去掉 setter(value) 这一行必须变红
  // （说明文档第 7 条）。
  await withP2EsmCase({ classic: (sandbox) => prepareEsmModules(sandbox, APP_CORE_DOMAIN) }, async (c) => {
    const target = { runtimeId: 'rt-injected', serial: 12, source: 'test', navEpoch: 3 };
    await c.injectState(DOMAIN, 'pendingSwitchTarget', target);
    await c.injectState(DOMAIN, 'pendingSwitchSerial', 12);
    await c.injectState(DOMAIN, '_navigationGuardEpoch', 3);
    await c.injectState(DOMAIN, '_chatLoadingSession', true);
    await c.injectState(DOMAIN, '_restoredScrollTop', 240);

    assert.strictEqual(await c.readState(DOMAIN, 'pendingSwitchTarget'), target, '对象按引用原样写入');
    assert.strictEqual(await c.readState(DOMAIN, 'pendingSwitchSerial'), 12);
    assert.strictEqual(await c.readState(DOMAIN, '_navigationGuardEpoch'), 3);
    assert.strictEqual(await c.readState(DOMAIN, '_chatLoadingSession'), true);
    assert.strictEqual(await c.readState(DOMAIN, '_restoredScrollTop'), 240);
  });
});

test('orchestration claim absorbs runtime and epoch values without rewriting them', async () => {
  const { cleanup } = await setup();
  try {
    window.currentRuntimeAgentId = 'runtime-early';
    window._switchEpoch = 4;

    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    assert.equal(module.currentRuntimeAgentId, 'runtime-early');
    assert.equal(module._switchEpoch, 4);
  } finally {
    cleanupKeys();
    cleanup();
  }
});

test('orchestration module-owning keys keep declared initials and never appear on the bridge', async () => {
  const { cleanup } = await setup();
  try {
    for (const key of Object.keys(MODULE_OWNED)) {
      assert.equal(key in window, false, `${key} 不应再经 defineKey 注册`);
    }
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    assert.strictEqual(module.pendingSwitchTarget, null);
    assert.strictEqual(module.pendingSwitchSerial, 0);
    assert.strictEqual(module._navigationGuardEpoch, 0);
    assert.strictEqual(module._pendingSessionNavigation, null);
    assert.strictEqual(module._chatLoadingSession, false);
    assert.strictEqual(module._restoredScrollTop, null);
    // 撤桥键写入只走 owner：模块 setter 不建窗口镜像。
    const navigation = { agentId: 'agent-x', sessionId: 'session-x' };
    module.setPendingSessionNavigation(navigation);
    assert.strictEqual(module._pendingSessionNavigation, navigation);
    assert.equal('_pendingSessionNavigation' in window, false);
  } finally {
    cleanupKeys();
    cleanup();
  }
});

test('chat loading timeout is owned by the ESM module only, with null initial value and live handle identity', async () => {
  const { cleanup } = await setup();
  try {
    assert.equal('_chatLoadingTimeout' in window, false, 'classic 相不再注册该桥键');
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    assert.equal('_chatLoadingTimeout' in window, false, 'claim 不重建已注销的桥');
    assert.strictEqual(module._chatLoadingTimeout, null, '初值与撤桥前一致');

    const timer = setTimeout(() => {}, 10000);
    try {
      module.setChatLoadingTimeout(timer);
      assert.strictEqual(module._chatLoadingTimeout, timer, '计时句柄按引用原样保存');
      assert.equal('_chatLoadingTimeout' in window, false, 'owner 写入不经 window 暴露');
      module.setChatLoadingTimeout(null);
      assert.strictEqual(module._chatLoadingTimeout, null, '清理后回 null');
    } finally {
      clearTimeout(timer);
    }
  } finally {
    cleanupKeys();
    cleanup();
  }
});

test('orchestration bridge preserves classic writes for bridged keys and module setters for the rest', async () => {
  const { cleanup } = await setup();
  try {
    const { module } = await loadModuleOnce(MODULE, { installGlobals: false });
    // 仍在桥上的两键：classic 裸写 / 自增经访问器转发进模块可变绑定，反向亦然。
    window._switchEpoch++;
    assert.equal(module._switchEpoch, 1);
    module.setSwitchEpoch(module._switchEpoch + 1);
    assert.equal(window._switchEpoch, 2);

    // 已撤桥的键：只经 owner 模块的导出读写，窗口上不再有同名属性。
    module.setNavigationGuardEpoch(module._navigationGuardEpoch + 1);
    assert.equal(module._navigationGuardEpoch, 1);
    assert.equal('_navigationGuardEpoch' in window, false);

    const target = { runtimeId: 'runtime-a', serial: 3 };
    module.setPendingSwitchTarget(target);
    assert.strictEqual(module.pendingSwitchTarget, target);

    const nextNavigation = { agentId: 'agent-b', phase: 'awaiting' };
    module.setPendingSessionNavigation(nextNavigation);
    assert.strictEqual(module._pendingSessionNavigation, nextNavigation);
    assert.equal('_pendingSessionNavigation' in window, false);

    const timer = setTimeout(() => {}, 10000);
    const promise = Promise.resolve('switch');
    try {
      // 该槽无桥：写入走真实 owner 接口，读回仍是同一句柄引用。
      module.setChatLoadingTimeout(timer);
      assert.strictEqual(module._chatLoadingTimeout, timer);
      assert.equal('_chatLoadingTimeout' in window, false, '桥已注销：window 上无该访问器');
      module.setPendingSwitchTarget(promise);
      assert.strictEqual(module.pendingSwitchTarget, promise, '句柄按引用原样保存');
      module.setRestoredScrollTop(37);
      assert.equal(module._restoredScrollTop, 37);
      assert.equal('_restoredScrollTop' in window, false);
      module.setChatLoadingSession(true);
      assert.strictEqual(module._chatLoadingSession, true);
      module.setPendingSwitchSerial(5);
      assert.strictEqual(module.pendingSwitchSerial, 5);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    cleanupKeys();
    cleanup();
  }
});
