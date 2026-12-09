/**
 * session-view-storage（ESM owner）与 classic 写方之间的所有权转移（P2 真实 ESM 图路线）。
 *
 * 装载路线：classic 相跑真实生产源（app-core 注册全部桥键初值、session-view-state
 * 提供会话视图提交器），session-view-storage / todo-plan 经 `withP2EsmCase` +
 * `c.load` 真实 import，每个用例一张独立模块图（claim 不可撤销，跨用例复用会让
 * 第二个用例失去"认领前"这一相位）。todo-plan 已迁 ESM（P4 L1），它 import
 * session-view-storage——认领前不可能经它写入，故 pre-claim 的 plan 成对值直接写
 * 真实桥访问器（等价于「尚无 owner 时的窗口写入」）。
 *
 * 覆盖：认领前的 classic 写入被原样吸收（引用/值都不复制）、认领后 classic 写方与
 * ESM 命名绑定双向一致、真实 setter 维护「快照 + 签名」成对语义、以及认领后过期
 * 提交被 token 拒绝。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, hasBridgeAccessor, prepareEsmModules, SESSION_VIEW_DOMAIN } from './p2-classic-hosts.js';

const SESSION_VIEW_STORAGE = 'public/src/modules/session-view-storage.js';
const OVERVIEW_DATA = 'public/src/modules/overview-data.js';

/** app-core 在本域注册的全部桥键（认领对象）。 */
const STORAGE_KEYS = [
  'currentMessages',
  'currentInputRequests',
  'toolRenderConfigs',
  'TOOL_NAMES',
  'currentHookInspector',
  'currentHookInspectorSignature',
  'currentOverviewSnapshot',
  'currentOverviewSignature',
  'currentTodoPlan',
  'currentTodoPlanSignature',
];

/** 纯模块状态的 6 键：初值在 owner 声明里，窗口上没有产品桥访问器。 */
const REMOVED_KEYS = [
  'currentMessages',
  'currentInputRequests',
  'toolRenderConfigs',
  'TOOL_NAMES',
  'currentOverviewSnapshot',
  'currentTodoPlan',
];


/** vendor markdown 解析器 / 高亮库最小等价桩（markdown-utils 求值期取用）。 */
const VENDOR_STUBS = {
  marked: { Renderer: class { constructor() {} }, setOptions() {}, parse: () => '' },
  hljs: { getLanguage: () => null, highlight: () => ({ value: '' }) },
};

/** classic 相：app-core（桥键注册 + 宿主工厂）→ session-view-state。 */
function loadClassicBootstrap(sandbox) {
  sandbox.loadSource('public/src/modules/action-dispatcher.js');
  // i18n 已迁 ESM（P4）：t 桥键由 createFrontendSandbox 自动装载，见 test/helpers/install-i18n.js
  prepareEsmModules(sandbox, APP_CORE_DOMAIN);
  prepareEsmModules(sandbox, SESSION_VIEW_DOMAIN);
  // todo-plan 已迁 ESM（P4 L1）：它 import session-view-storage，必须在 case 体内
  // 经 c.load 装载（否则会先替本用例认领本域，失去认领前相位）。
}

test('real session patch preserves early data through claim and rejects stale commits afterward', async () => {
  await withP2EsmCase({ classic: loadClassicBootstrap, globals: VENDOR_STUBS }, async (c) => {
    c.read("currentRuntimeAgentId = 'runtime-a'; focusedAgentId = 'agent-a'; currentRuntimeConnected = true;");
    // 提交边界不再上桥：把真实模块导出注入沙箱供 classic 驱动串调用。
    const commitHost = await c.load('public/src/modules/session-view-commit-host.js');
    c.expose('commitSessionViewPatch', commitHost.commitSessionViewPatch);
    const storage = await c.load(SESSION_VIEW_STORAGE);
    const messages = [{ role: 'user', content: 'before claim' }];
    c.window.earlyMessages = messages;
    // 真实 classic 提交器写入：applySessionViewPatch 走 session-view-state 的
    // setCurrentMessages（具名 import 的活绑定），落到本域 owner。
    c.read('applySessionViewPatch({ messages: earlyMessages });');
    assert.strictEqual(storage.currentMessages, messages, 'patch 按引用写入 owner');

    const token = c.read('captureSessionViewToken()');
    c.window.oldToken = token;
    const nextMessages = [{ role: 'assistant', content: 'after claim' }];
    c.window.nextMessages = nextMessages;
    assert.equal(c.read('commitSessionViewPatch(oldToken, { messages: nextMessages })'), true);
    assert.strictEqual(storage.currentMessages, nextMessages);

    c.read("currentRuntimeAgentId = 'runtime-b'; _switchEpoch += 1;");
    assert.equal(c.read("commitSessionViewPatch(oldToken, { messages: [{ content: 'stale' }] })"), false);
    assert.strictEqual(storage.currentMessages, nextMessages, 'a stale response cannot overwrite the new transcript');
  });
});

test('session-view-storage 纯模块状态键的初值写在 owner 声明里，且登记为导出名', async () => {
  // 这 6 个键不在桥上，没有认领相位。要钉的事实有两条：
  //   1. 初值来自 owner 声明，类型与生产约定一致；
  //   2. 它们仍是活绑定导出，模块内的 setter 与外部读的是同一个槽。
  await withP2EsmCase({ classic: loadClassicBootstrap, globals: VENDOR_STUBS }, async (c) => {
    const storage = await c.load(SESSION_VIEW_STORAGE);

    for (const key of REMOVED_KEYS) {
      assert.ok(Object.prototype.hasOwnProperty.call(storage, key), `${key} 仍是导出名`);
      assert.equal(hasBridgeAccessor(c.window, key), false, `${key} 不再经 defineKey 注册`);
    }
    assert.deepEqual(storage.currentMessages, []);
    assert.deepEqual(storage.currentInputRequests, []);
    assert.deepEqual(storage.toolRenderConfigs, {});
    assert.deepEqual(storage.TOOL_NAMES, {});
    assert.equal(storage.currentOverviewSnapshot.updatedAt, 0);
    assert.equal(storage.currentOverviewSnapshot.context.messageCount, 0);
    assert.equal(storage.currentOverviewSnapshot.usageStats.totalUsage.totalTokens, 0);
    assert.equal(storage.currentTodoPlan.feature, 'todo');
    assert.deepEqual(Array.from(storage.currentTodoPlan.tasks), []);
    assert.equal(storage.currentTodoPlan.summary.total, 0);

    // setter 与导出读同一槽；不做复制（引用原样保存，与原「吸收不复制」语义一致）。
    const messages = [{ role: 'user', content: 'written after bridge removal' }];
    storage.setCurrentMessages(messages);
    assert.strictEqual(storage.currentMessages, messages);
    messages.push({ role: 'assistant', content: 'in-place mutation' });
    assert.equal(storage.currentMessages[1].content, 'in-place mutation', '没有在写入时复制');
  });
});

test('session-view-storage 纯模块状态键只经模块读写，不产生 window 镜像', async () => {
  // 要钉的事实：真实 classic 提交器（经具名 import）与 ESM setter 写的是同一槽，
  // 且都不在 window 上造镜像。
  await withP2EsmCase({ classic: loadClassicBootstrap, globals: VENDOR_STUBS }, async (c) => {
    const storage = await c.load(SESSION_VIEW_STORAGE);

    const classicMessages = [{ role: 'user', content: 'classic replacement' }];
    c.window.classicMessages = classicMessages;
    c.read('applySessionViewPatch({ messages: classicMessages });');
    assert.strictEqual(storage.currentMessages, classicMessages, 'classic 提交器写到 owner');

    const esmInputRequests = [{ id: 'esm replacement' }];
    storage.setCurrentInputRequests(esmInputRequests);
    assert.strictEqual(storage.currentInputRequests, esmInputRequests);

    for (const key of STORAGE_KEYS) {
      assert.ok(Object.prototype.hasOwnProperty.call(storage, key), `${key} is a named export`);
    }
    for (const key of REMOVED_KEYS) {
      assert.equal(hasBridgeAccessor(c.window, key), false, `${key} 没有 window 镜像`);
    }
  });
});

test('storage bridge and real setters keep overview/todo snapshot-signature pairs across claim', async () => {
  await withP2EsmCase({ classic: loadClassicBootstrap, globals: VENDOR_STUBS }, async (c) => {
    // ── 初始相：hook 与两个签名仍在桥上，初始值来自 app-core 注册行；overview /
    //    todo 两个快照的初值来自 owner 声明（空快照）。
    const seed = {};
    c.window.__seed = seed;
    c.read(`
      __seed.hook = { lifecycleOrder: ['CallStart'], features: [{ name: 'initial-hook', tools: [] }], hooks: [] };
      __seed.hookSignature = 'hook-initial';
      __seed.overviewSignature = 'overview-initial';
      currentHookInspector = __seed.hook;
      currentHookInspectorSignature = __seed.hookSignature;
      currentOverviewSignature = __seed.overviewSignature;
    `);

    const initial = {
      hook: seed.hook,
      hookSignature: seed.hookSignature,
      overviewSignature: seed.overviewSignature,
    };
    assert.strictEqual(c.window.currentHookInspector, initial.hook);
    assert.equal(c.window.currentHookInspectorSignature, 'hook-initial');
    assert.equal(c.window.currentOverviewSignature, 'overview-initial');
    assert.equal(initial.hook.features[0].name, 'initial-hook');

    const storage = await c.load(SESSION_VIEW_STORAGE);
    const overviewData = await c.load(OVERVIEW_DATA);
    // todo-plan（P4 L1 已迁 ESM）：真实 plan setter，import 本域 owner 之外的
    // markdown-utils / domRefs 宿主已由 classic 相提供。
    await c.load('public/src/modules/todo-plan.js');

    // 仍上桥的 hook 与签名：认领吸收 classic 相早写的引用/值。
    assert.strictEqual(storage.currentHookInspector, initial.hook);
    assert.equal(storage.currentHookInspectorSignature, initial.hookSignature);
    assert.equal(storage.currentOverviewSignature, initial.overviewSignature);
    // 两个快照的初值在 owner 声明里（空快照），窗口上没有产品桥访问器。
    assert.equal(storage.currentOverviewSnapshot.updatedAt, 0);
    assert.equal(storage.currentTodoPlan.feature, 'todo');
    assert.equal(hasBridgeAccessor(c.window, 'currentOverviewSnapshot'), false);
    assert.equal(hasBridgeAccessor(c.window, 'currentTodoPlan'), false);
    const beforeClaim = initial;

    // ── 写入后：真实 classic setter（todo-plan）与真实 ESM setter（overview-data）
    //    都必须更新成对的两半；仍上桥的签名经 window 访问器读到同一份 ──
    c.read("setCurrentTodoPlan({ tasks: [{ id: 'after-claim-todo', status: 'completed' }] });");
    overviewData.setCurrentHookInspector({ features: [{ name: 'after-claim-hook' }] });
    overviewData.setCurrentOverviewSnapshot({ updatedAt: 22, context: { messageCount: 9 } });

    assert.equal(storage.currentTodoPlan.tasks[0].id, 'after-claim-todo');
    assert.ok(storage.currentTodoPlanSignature);
    assert.notEqual(storage.currentTodoPlanSignature, beforeClaim.overviewSignature);
    assert.equal(c.window.currentTodoPlanSignature, storage.currentTodoPlanSignature);

    assert.equal(storage.currentHookInspector.features[0].name, 'after-claim-hook');
    assert.ok(storage.currentHookInspectorSignature);
    assert.notEqual(storage.currentHookInspectorSignature, beforeClaim.hookSignature);
    assert.equal(c.window.currentHookInspectorSignature, storage.currentHookInspectorSignature);

    assert.equal(storage.currentOverviewSnapshot.updatedAt, 22);
    assert.equal(storage.currentOverviewSnapshot.context.messageCount, 9);
    assert.ok(storage.currentOverviewSignature);
    assert.notEqual(storage.currentOverviewSignature, beforeClaim.overviewSignature);
    assert.equal(c.window.currentOverviewSignature, storage.currentOverviewSignature);

    // classic 消费方经桥键调 setter 也被认领后的 owner 转发生效（session-view-state
    // 的 applySessionViewPatch 走的就是这条路径）。
    assert.equal(typeof c.window.setCurrentHookInspector, 'function');
    c.window.setCurrentHookInspector({ features: [{ name: 'bridged-hook' }] });
    assert.equal(storage.currentHookInspector.features[0].name, 'bridged-hook');
  });
});
