/**
 * P2 bootstrap 消费接口（classic host 工厂 + ESM 适配模块）契约测试。
 *
 * 钉住的语义（ESM 迁移配方：状态 owner 留在 classic 首屏边界，只加显式读写面）：
 * 1. classic 时点可用：app-core / sidebar-render 解析完成后即可调用工厂，
 *    初值与引用身份与 classic 声明一致；
 * 2. const 只读：DOM 引用与 Map/Set 容器无 setter，ESM strict 写入抛 TypeError；
 * 3. classic ↔ ESM 双向一致：同一份状态、同一容器引用，不产生副本；
 * 4. 初始写不丢失：适配模块装载前的 classic 写入在装载后仍可见（无重复初始化）；
 * 5. 无新增启动等待：适配器装载即同步可用，不引入 ready/promise。
 *
 * 装载路线（P4 T2 收尾批次后）：每个用例一份 window + 一张真实 ESM 图
 * （withP2EsmCase）。classic 相按真实加载序执行 app-core；侧栏渲染域
 * （runtime-status / sidebar-render / call 状态引擎）已迁 ESM，在 classic 链之后
 * 按模块相装载并各自 claim；适配模块与本域共享同一张图与同一 KernelState，
 * 两侧读写的就是同一份 classic 状态。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { withP2EsmCase } from './helpers/p2-esm-case.js';
import { APP_CORE_DOMAIN, prepareEsmModules, prepareSidebarDomain } from './p2-classic-hosts.js';

const FACTORY_NAMES = [
  'createP2BootstrapChatSurfaceHost',
  'createP2BootstrapCallActivityHost',
  'createP2BootstrapPhSessionHost',
  'createP2BootstrapDebugPanelHost',
  'createP2BootstrapAssemblyHost',
  'createP2BootstrapSidebarHost',
  'createP2BootstrapSidebarRenderHost',
  'createP2BootstrapSessionSwitchHost',
];

const ADAPTER_FILES = {
  dom: 'public/src/modules/p2-bootstrap-dom.js',
  chatSurface: 'public/src/modules/p2-bootstrap-chat-surface.js',
  callActivity: 'public/src/modules/p2-bootstrap-call-activity.js',
  phSessionUi: 'public/src/modules/p2-bootstrap-ph-session.js',
  debugPanel: 'public/src/modules/p2-bootstrap-debug-panel.js',
  assemblyUi: 'public/src/modules/p2-bootstrap-assembly.js',
  sidebar: 'public/src/modules/p2-bootstrap-sidebar.js',
  sessionSwitch: 'public/src/modules/p2-bootstrap-session-switch.js',
};

/** app-core（P4 T5 起 ESM）：侧栏渲染域在它之后按模块相装载。 */
/**
 * 用例基座：`fn(c, ctx)`，`ctx` 就是本用例的 window（`ctx.run` 读 classic 词法绑定）。
 * `beforeDomain(sandbox)` 用来模拟「classic 在模块求值之前写入」的时序（动态 import
 * 是异步的，classic 回调里在 prepareSidebarDomain 之后的同步写入仍早于模块求值）。
 */
function withHostsCase(fn, { beforeDomain } = {}) {
  return withP2EsmCase({
    classic: (sandbox) => {
      // action-dispatcher 先于一切 classic：markdown-utils（侧栏域的 escapeHtml 依赖）
      // 在求值期注册 window.ClawFW.actions 处理器。
      sandbox.loadSource('public/src/modules/action-dispatcher.js');
      prepareEsmModules(sandbox, APP_CORE_DOMAIN);
      prepareSidebarDomain(sandbox);
    },
  }, async (c) => {
    // 适配模块装载前的写入在**模块图求值之后**执行（app-core 自 P4 T5 起是 ESM，
    // 它在图首注册桥键与状态 owner；迁移前这条写入落在 classic 相的同名词法/窗口面上，
    // 位置等价）。写入经桥键落到 owner，适配器装载后读到的仍是同一份状态。
    if (beforeDomain) beforeDomain(c.window);
    return fn(c, c.window);
  });
}

/** 逐个真实 import 适配模块（同一张图，不建第二份状态、不需要再清理全局）。 */
async function importAdapters(c, names = Object.keys(ADAPTER_FILES)) {
  const adapters = {};
  for (const name of names) Object.assign(adapters, await c.load(ADAPTER_FILES[name]));
  return adapters;
}

test('classic 时点可用：工厂在 classic 解析后即可调用，初值与引用与声明一致', async () => withHostsCase(async (c, ctx) => {

  assert.equal(typeof ctx.createP2BootstrapChatSurfaceHost, 'function');

  // DOM 引用已迁 dom-refs.js（P4 T1）：owner 在模块相，classic 侧只剩两个桥键。
  const { domRefs: dom } = await importAdapters(c, ['dom']);
  assert.equal(Object.isFrozen(dom), true);
  assert.equal(dom.container, ctx.run('window.container'));
  assert.equal(dom.currentAgentTitle, ctx.run('window.currentAgentTitle'));
  for (const key of ['featurePanelBody', 'followLatestButton', 'projectDocsetSheet', 'ctxMenu']) {
    assert.equal(typeof dom[key].querySelector, 'function', `domRefs.${key} 缺失`);
  }

  const chat = ctx.run('createP2BootstrapChatSurfaceHost()');
  assert.equal(chat.showChatProcess, false);
  assert.equal(chat.CHAT_PROCESS_VISIBILITY_KEY, 'agentdev-chat-show-process');
  assert.equal(chat.followLatestEnabled, true);
  assert.equal(chat.chatViewportFollowTransition, 'locked');
  assert.equal(chat.chatViewportSettlementTimer, null);
  assert.equal(chat.chatViewportObserverSuppressDepth, 0);

  const appCore = ctx.__esmDomain.appCore;
  const calls = ctx.run('createP2BootstrapCallActivityHost()');
  assert.equal(calls._agentCallActive, appCore._agentCallActive);
  assert.equal(calls._recentlyFinishedRuntimes, appCore._recentlyFinishedRuntimes);
  assert.equal(calls._seenChoiceAlertIds, appCore._seenChoiceAlertIds);
  assert.equal(calls._autoTitleTriggered, appCore._autoTitleTriggered);
  assert.equal(calls._lastInterruptUserActionAt, 0);

  const ph = ctx.run('createP2BootstrapPhSessionHost()');
  assert.equal(ph.phSessionSortMode, 'updatedAt');
  assert.equal(ph.phSearchQuery, '');
  assert.equal(ph._phSearchTimer, null);
  // 每个工厂实例都按引用交出同一份页签回放状态（整替不发生在任何一侧）。
  assert.strictEqual(ph.savedPhTabState, ctx.run('createP2BootstrapPhSessionHost()').savedPhTabState);

  const debug = ctx.run('createP2BootstrapDebugPanelHost()');
  assert.equal(JSON.stringify(debug.currentLogs), '[]');
  assert.equal(debug.currentLogsSignature, '');
  assert.equal(debug.currentLogsTruncation, null);
  assert.strictEqual(debug.logFilters, appCore.logFilters);
  assert.equal(debug.currentMcpInfo, null);
  assert.equal(debug.selectedOverviewLifecycle, 'StepFinish');
  assert.equal(debug.selectedFeatureName, null);
  assert.equal(debug.selectedRepositoryPackageId, null);
  assert.equal(debug.repoSearchQuery, '');
  assert.equal(debug.repoSourceFilter, 'all');

  const assembly = ctx.run('createP2BootstrapAssemblyHost()');
  assert.equal(assembly.assemblyControlPanelOpen, false);
  assert.equal(assembly.assemblyDraftRenderTimer, null);
  assert.equal(assembly.assemblyLaunchInProgress, false);
  assert.equal(assembly.assemblySideRailRevealTimer, null);

  const sidebar = ctx.run('createP2BootstrapSidebarHost()');
  assert.equal(sidebar.restartingRuntimeIds, appCore.restartingRuntimeIds);
  assert.equal(sidebar.suppressSidebarRerender, false);
  // 渲染签名工厂随 sidebar-render 迁 ESM：经域的命名导出取（不再挂在 window 上）。
  const sidebarRender = ctx.__esmDomain.sidebarRender.createP2BootstrapSidebarRenderHost();
  assert.equal(sidebarRender.lastAgentListRenderSignature, '');

  const sessionSwitch = ctx.run('createP2BootstrapSessionSwitchHost()');
  assert.equal(sessionSwitch.templateWarmupToken, 0);
  assert.equal(sessionSwitch.prebuiltSessionSwitchInFlight, false);

  // 选择卡交互草稿已是 choice-input 的模块私有状态（classic 零读取），
  // 不再有 bootstrap 宿主工厂；确认 classic 侧没有该声明或工厂残留。
  assert.equal(ctx.run('typeof createP2BootstrapChoiceInputHost'), 'undefined');
  assert.equal(ctx.run('typeof choiceInputState'), 'undefined');
}));

test('适配模块导出面就是后续工单的导入契约', async () => withHostsCase(async (c) => {
  {
    const expected = {
      dom: ['domRefs'],
      chatSurface: ['chatSurface'],
      callActivity: ['callActivity'],
      phSessionUi: ['phSessionUi'],
      debugPanel: ['debugPanel'],
      assemblyUi: ['assemblyUi'],
      sidebar: ['sidebarRender', 'sidebarUi'],
      sessionSwitch: ['sessionSwitch'],
    };
    for (const [name, file] of Object.entries(ADAPTER_FILES)) {
      const module = await c.load(file);
      assert.deepEqual(Object.keys(module).sort(), expected[name], `${name} 导出面漂移`);
    }
  }
}));

test('const 只读语义：无可写入口的键在 ESM strict 下写入抛 TypeError', async () => withHostsCase(async (c, ctx) => {
  const adapters = await importAdapters(c);
  {
    // DOM 引用（dom-refs 模块的冻结常量）
    assert.throws(() => { adapters.domRefs.container = null; }, TypeError);
    // const Map / Set 容器：只交出引用，不允许整体替换
    assert.throws(() => { adapters.callActivity._agentCallActive = new Map(); }, TypeError);
    assert.throws(() => { adapters.sidebarUi.restartingRuntimeIds = new Set(); }, TypeError);
    // 就地可变对象同样只给引用
    assert.throws(() => { adapters.debugPanel.logFilters = {}; }, TypeError);
    assert.throws(() => { adapters.phSessionUi.savedPhTabState = {}; }, TypeError);
    // 常量字符串
    assert.throws(() => { adapters.chatSurface.CHAT_PROCESS_VISIBILITY_KEY = 'x'; }, TypeError);
    // 引用未被破坏
    assert.equal(adapters.domRefs.container, ctx.run('window.container'));
    assert.equal(adapters.callActivity._agentCallActive, ctx.__esmDomain.appCore._agentCallActive);
  }
}));

test('适配面与 owner 双向一致：同一状态、同一容器引用', async () => withHostsCase(async (c, ctx) => {
  const adapters = await importAdapters(c);
  {
    // 每次调用工厂都另建一个转发面，但读写落在 app-core 的同一组模块绑定上：
    // 经适配面写入的状态，另一个工厂实例读回同一值，证明没有副本。
    const otherChat = ctx.run('createP2BootstrapChatSurfaceHost()');
    const appCore = ctx.__esmDomain.appCore;

    adapters.chatSurface.showChatProcess = true;
    assert.equal(otherChat.showChatProcess, true);
    adapters.chatSurface.followLatestEnabled = false;
    assert.equal(otherChat.followLatestEnabled, false);

    // 视口句柄：定时器/观察器引用原样往返
    const fakeTimer = { id: 1 };
    adapters.chatSurface.chatViewportSettlementTimer = fakeTimer;
    assert.equal(otherChat.chatViewportSettlementTimer, fakeTimer);
    adapters.chatSurface.chatViewportSettlementTimer = null;
    assert.equal(otherChat.chatViewportSettlementTimer, null);

    // const Map：两个方向都改同一容器（引用身份不变）
    adapters.callActivity._agentCallActive.set('rt-esm', true);
    assert.equal(appCore._agentCallActive.get('rt-esm'), true);
    appCore._agentCallActive.delete('rt-esm');
    assert.equal(adapters.callActivity._agentCallActive.has('rt-esm'), false);

    // const Set
    appCore.restartingRuntimeIds.add('rt-classic');
    assert.equal(adapters.sidebarUi.restartingRuntimeIds.has('rt-classic'), true);
    adapters.sidebarUi.restartingRuntimeIds.delete('rt-classic');
    assert.equal(appCore.restartingRuntimeIds.has('rt-classic'), false);

    // 时间戳 / 标量
    adapters.callActivity._lastInterruptUserActionAt = 12345;
    assert.equal(ctx.run('createP2BootstrapCallActivityHost()')._lastInterruptUserActionAt, 12345);
    adapters.phSessionUi.phSearchQuery = 'needle';
    assert.equal(ctx.run('createP2BootstrapPhSessionHost()').phSearchQuery, 'needle');
    adapters.phSessionUi.phSessionSortMode = 'createdAt';
    assert.equal(ctx.run('createP2BootstrapPhSessionHost()').phSessionSortMode, 'createdAt');

    // 模板预热代次的 read-modify-write 形态
    adapters.sessionSwitch.templateWarmupToken = adapters.sessionSwitch.templateWarmupToken + 1;
    assert.equal(ctx.run('createP2BootstrapSessionSwitchHost()').templateWarmupToken, 1);

    // 就地可变对象：同一引用，键级读写双方互见
    adapters.phSessionUi.savedPhTabState.sessions = 'history';
    assert.equal(ctx.run('createP2BootstrapPhSessionHost()').savedPhTabState.sessions, 'history');
    appCore.logFilters.level = 'warn';
    assert.equal(adapters.debugPanel.logFilters.level, 'warn');
    adapters.debugPanel.logFilters.level = 'all';
    assert.equal(appCore.logFilters.level, 'all');

    // 侧栏渲染签名：清空即强制下次重建。P4 T2 起它是 sidebar-render 的模块私有
    // let（classic 侧已无同名词法绑定），双向一致改由适配面自身往返印证——
    // 适配面就是消费方（sidebar-pin-color / session-mutation / sidebar-operations）
    // 唯一写入口，渲染去重仍读同一绑定。
    adapters.sidebarRender.lastAgentListRenderSignature = 'sig-classic';
    assert.equal(adapters.sidebarRender.lastAgentListRenderSignature, 'sig-classic');
    adapters.sidebarRender.lastAgentListRenderSignature = '';
    assert.equal(adapters.sidebarRender.lastAgentListRenderSignature, '');

    // 其余域的标量/句柄写入口（另一个工厂实例读回同一状态）
    adapters.sidebarUi.suppressSidebarRerender = true;
    assert.equal(ctx.run('createP2BootstrapSidebarHost()').suppressSidebarRerender, true);
    adapters.debugPanel.currentLogs = [{ message: 'esm' }];
    assert.equal(JSON.stringify(ctx.run('createP2BootstrapDebugPanelHost()').currentLogs), JSON.stringify([{ message: 'esm' }]));
    adapters.assemblyUi.assemblyControlPanelOpen = true;
    assert.equal(ctx.run('createP2BootstrapAssemblyHost()').assemblyControlPanelOpen, true);
    const debounce = { id: 2 };
    adapters.phSessionUi._phSearchTimer = debounce;
    assert.equal(ctx.run('createP2BootstrapPhSessionHost()')._phSearchTimer, debounce);
  }
}));

test('初始写不丢失：适配模块装载前的写入装载后仍可见', async () => withHostsCase(async (c, ctx) => {
  const adapters = await importAdapters(c);
  {
    assert.equal(JSON.stringify(adapters.debugPanel.currentLogs), JSON.stringify([{ message: 'boot' }]));
    assert.equal(adapters.debugPanel.repoSearchQuery, 'needle');
    assert.equal(adapters.sessionSwitch.prebuiltSessionSwitchInFlight, true);
    assert.equal(adapters.callActivity._recentlyFinishedRuntimes.has('rt-done'), true);
    assert.equal(adapters.assemblyUi.assemblyLaunchInProgress, true);
    // 装载适配模块不得重跑初始化：localStorage 初值优先的 showChatProcess
    // 仍是装载前写下的 true
    assert.equal(adapters.chatSurface.showChatProcess, true);
  }
}, {
  // 模拟 boot / 事件回调在适配模块装载之前的写入（含定时器句柄与容器变异）：
  // 动态 import 是异步的，这些同步写入仍早于适配模块求值。
  beforeDomain: (sandbox) => {
    sandbox.createP2BootstrapDebugPanelHost().currentLogs = [{ message: 'boot' }];
    sandbox.createP2BootstrapDebugPanelHost().repoSearchQuery = 'needle';
    sandbox.createP2BootstrapSessionSwitchHost().prebuiltSessionSwitchInFlight = true;
    sandbox.__esmDomain.appCore._recentlyFinishedRuntimes.add('rt-done');
    sandbox.createP2BootstrapAssemblyHost().assemblyLaunchInProgress = true;
    sandbox.createP2BootstrapChatSurfaceHost().showChatProcess = true;
  },
}));

test('无新增启动等待：适配器装载后同步可用，不导出 ready/promise', async () => withHostsCase(async (c) => {
  const adapters = await importAdapters(c);
  {
    for (const [name, value] of Object.entries(adapters)) {
      assert.equal(/ready|wait/i.test(name), false, `不应导出等待面：${name}`);
      assert.equal(value instanceof Promise, false, `导出不得是 promise：${name}`);
      assert.equal(typeof value, 'object');
      assert.ok(value !== null);
    }
    assert.equal(typeof adapters.chatSurface.followLatestEnabled, 'boolean');
    assert.equal(typeof adapters.domRefs.container.querySelector, 'function');
  }
}));

test('适配模块不含状态副本：源码不出现 Object.assign/window 赋值式快照', () => {
  for (const [name, file] of Object.entries(ADAPTER_FILES)) {
    const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.equal(/window\.[A-Za-z_]+\s*=/.test(source), false, `${name} 不得发布/写入 window`);
    assert.equal(/new Map\(|new Set\(/.test(source), false, `${name} 不得自建状态容器`);
    assert.equal(/^let |^const state/m.test(source), false, `${name} 不得持有模块级状态`);
  }
});
