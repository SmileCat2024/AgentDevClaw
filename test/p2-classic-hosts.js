/**
 * p2-classic-hosts.js — P2 用例的 classic 相装载链（测试支撑，不是产品代码）。
 *
 * 为什么需要：ESM 化后，一个域模块的静态依赖链可能触达 agent-loader-host /
 * sidebar-render，这些模块在**装载期**就调用 classic 相提供的宿主工厂：
 *   - createAgentCallStatesHost        ← sidebar-render.js（读 runtime-status 的词法容器）
 *   - agent-loader-host 起的数据装载链在求值期取 poll-coordinator / runtime-switch
 *     等宿主工厂 ← app-main.js（P4 T3 收尾迁 ESM 后由 APP_MAIN_DOMAIN 在模块相
 *     最先装载，等价于生产侧 index.html 的标签序）
 * （app-ui 在 P4 T2 末件迁 ESM 后不再属于这条 classic 链：它的宿主工厂
 * createWorkspaceSurfaceHost 由 workspace-surface-host 具名 import，见
 * APP_UI_DOMAIN。）
 * （session-view-state 在 P4 T2 批次迁 ESM 后不再取 classic 工厂：提交策略宿主
 * 由 session-view-commit-host 具名 import，见 SESSION_VIEW_DOMAIN 的注释。）
 * 手写同形桩会把「宿主工厂契约」复制到测试里，生产改动无法被用例发现；
 * 这里改为**执行真实的 classic 脚本**（顺序同 public/index.html 的先行脚本），
 * 宿主工厂因此就是生产实现本身。
 *
 * 唯一路线：`prepareClassicSandbox(sandbox)` 把整条链装进给定沙箱，
 * `withP2EsmCase` 的 `classic` 回调用它——沙箱就是用例 window，ESM 图与 classic
 * 相共享同一全局对象（不存在第二个 KernelState，也不存在把工厂引用搬到另一个
 * 全局对象的用法）。
 *
 * 首屏 boot 体（app-main 的 async IIFE）与模块相的 app-ui 求值挂在 `window.__clawAuthReady` 之后：
 * 这里给它一个永不 resolve 的 promise，用例不驱动首屏 DOM 渲染。周期排程
 * （通知时钟 / 轮询 / rAF）一并关掉——用例不测它们，开着会让进程留下句柄。
 */

import { readFileSync } from 'node:fs';
import { createAgentSnapshotLoader } from '../public/src/modules/agent-snapshot-loader.js';

/**
 * index.html 的先行脚本序（classic 相在 deferred ESM 之前执行）。
 *
 * P4 T2 收尾批次起 runtime-status / sidebar-render 已迁 ESM，不再出现在这条
 * classic 链里；它们按真实加载序在 classic 链之后由 `SIDEBAR_DOMAIN` 装载
 * （模块相，与浏览器的「classic 先、module 后」一致）。
 */
export const CLASSIC_BOOTSTRAP = [
  'public/src/modules/action-dispatcher.js',
  'public/src/modules/claw-host.js',
  'public/src/modules/right-panel-registry.js',
  // session-view-state 在 P4 T2 批次进模块相（原 classic 标签已从 index.html 删除）：
  // 它在 SESSION_VIEW_DOMAIN 里、排在 SIDEBAR_DOMAIN 之前装载——classic 消费方
  // （app-ui / app-core）按桥键晚绑定取用，不需要 classic 相实现。
  // app-core 在 P4 T5 收尾批迁 ESM（原 classic 标签改为 module 入口）：本体由
  // APP_CORE_DOMAIN 在模块相装载，且**必须最先**（它给其它域注册桥键，注册相位
  // 必须早于那些域的 claim——见该常量与 consumePendingClassicPrep）。
  // app-main 在 P4 T3 收尾迁 ESM（原 classic 标签已删除）：本体由 APP_MAIN_DOMAIN
  // 在模块相装载，紧随 app-core（它求值期即取 app-core 的宿主工厂）。
];

/**
 * 首屏核心域（P4 T5 收尾：app-core 迁 ESM）。
 *
 * 为什么必须先于一切其它域：app-core 的 42 条 defineKey 是 agent-loader /
 * agent-store / orchestration / session-view-storage / render-entry /
 * panel-layout-state / i18n-environment 这些**别的域**的注册行；kernel-state 契约里
 * 「域已认领时 defineKey 把初值写进域状态」，顺序颠倒就把注册初值变成运行期覆写。
 * 生产侧由 index.html 的 module 标签序保证（该入口仍在 kernel-state 之后、其余
 * module 标签之前），夹具里的等价物是「本域排在 ESM 装载清单最前」。
 */
export const APP_CORE_DOMAIN = ['public/src/app-core.js'];

/**
 * 编排域（P4 T3 收尾：app-main 迁 ESM）。
 *
 * 为什么必须先装载：本域提供 12 个 createXHost 宿主工厂，kernel-entry 图的宿主
 * 模块在**求值期**取用它们（生产侧由 index.html 的 module 标签序保证：app-main
 * 入口早于 kernel-entry）。夹具里的等价物就是「本域排在 ESM 装载清单最前」——
 * 见 `consumePendingClassicPrep`（登记了本域时总是先装载它）。
 *
 * 后续域（runAgentList / 输入面 / 数据装载等）会经静态 import 触达那些宿主模块，
 * 因此顺序颠倒会让它们在窗口上取到 undefined 的宿主工厂并整图求值失败。
 */
export const APP_MAIN_DOMAIN = ['public/src/app-main.js'];

/**
 * 首屏 DOM 引用域（P4 T1：从 app-core 抽出）。owner 是模块相，classic 相只有
 * 两个桥键（container / currentAgentTitle）。凡静态依赖链触达 p2-bootstrap-dom
 * 的域模块，装载期就要取到 domRefs——因此排在 P4_DOMAINS 的最前面；app-core
 * 的 createRuntimeViewCacheHost 也按桥键读 container。
 */
export const DOM_REFS_DOMAIN = ['public/src/modules/dom-refs.js'];

/**
 * 身份解析域（P4 T1：从 app-core 抽出）。会话 / 运行身份函数与 viewer 会话绑定
 * 的 owner 在模块相；桥键（domain identity）服务 app-core / app-main /
 * desktop-notify 的 classic 调用。夹具里凡跑真实侧栏 / 会话链的都要它。
 */
export const IDENTITY_DOMAIN = ['public/src/modules/identity.js'];

/**
 * 传输域（P4 T1：从 app-core 抽出）：fetch 分流补丁 + invoke + Viewer 就绪宿主。
 * invoke 的桥键吸收 classic 相已写入的实现（夹具替换 IPC 缝后仍生效）。
 */
export const TRANSPORT_DOMAIN = ['public/src/modules/transport.js'];

/**
 * 会话视图提交边界（P4 T2 批次）。必须先于 SIDEBAR_DOMAIN：sidebar-render /
 * runtime-status 的桥接期调用点在函数体内晚绑定，但它们的用例常在同一 case 里
 * 同步读 `readCurrentSessionViewState()` 的结果，桥键注册要在此之前完成。
 *
 * commit-host 一并登记：迁移前夹具装载 classic `session-view-state.js` 时，
 * frontend-vm 的 installSessionViewCommit 钩子会把真实 `commitSessionViewPatch` /
 * `isSessionViewTokenCurrent` 装进沙箱；该钩子随 classic 装载路线一并退役，等价面
 * 改由 session-view-commit-host 在模块相注册的桥键提供（同一份 ESM 策略实例）。
 */
export const SESSION_VIEW_DOMAIN = [
  'public/src/modules/session-view-state.js',
  'public/src/modules/session-view-commit-host.js',
];

/**
 * 侧栏渲染 / 运行时状态 / call 状态引擎（P4 T2 收尾批次迁入 ESM 的域）。
 * 顺序即 import 边：runtime-status ← sidebar-render ← agent-call-states-engine。
 */
export const SIDEBAR_DOMAIN = [
  'public/src/modules/runtime-status.js',
  'public/src/modules/sidebar-render.js',
  'public/src/modules/agent-call-states-engine.js',
];

/**
 * 工作空间主视图渲染域（P4 T2 末件）。装载期消费方 workspace-surface-host 是本
 * 模块具名 import 的依赖（求值期取 createWorkspaceSurfaceHost），随本域一起进图。
 */
export const APP_UI_DOMAIN = ['public/src/app-ui.js'];

/**
 * 全部 P4 域模块（装载序：会话视图边界 → 侧栏 / 运行时状态 / call 引擎）。
 *
 * app-ui 有意**不**进默认清单：它的静态依赖覆盖 workspace-blocks / assembly-* /
 * fw-config-panel / debug-* 等整片域，逐 case 实例化约 50ms，默认装载会把每个
 * P2 用例的墙钟推高一个量级。需要它的用例显式
 * `prepareEsmModules(sandbox, [...P4_DOMAINS, ...APP_UI_DOMAIN])`。
 */
export const P4_DOMAINS = [...APP_CORE_DOMAIN, ...APP_MAIN_DOMAIN, ...DOM_REFS_DOMAIN, ...IDENTITY_DOMAIN, ...TRANSPORT_DOMAIN, ...SESSION_VIEW_DOMAIN, ...SIDEBAR_DOMAIN];

/**
 * classic 链夹具「顺手」发起的 ESM 域装载（pending prep）。
 *
 * 为什么需要这一层：夹具在 `withP2EsmCase({ classic })` 的回调里以**语句**形态
 * 调用（历史写法返回 void），ESM 装载无法在回调内同步完成。于是夹具只在这里
 * **登记待装载项**；withP2EsmCase 在 classic 回调返回、主 realm 注入面就绪之后
 * 调 `consumePendingClassicPrep()` 启动并 await 它（真实 import 必须晚于
 * globalThis.window 注入，否则模块求值期读 `window` 直接 ReferenceError）。
 *
 * 约束：同一时刻只有一个 case 激活（p2-esm-case 的互斥闸），因此单槽安全；
 * 同沙箱重复登记是幂等的（prepareClassicSandbox 与 installForegroundSyncOwner
 * 常先后调用）。
 */
const APP_MAIN_PATH = 'public/src/app-main.js';
const APP_CORE_PATH = 'public/src/app-core.js';
/**
 * 提供方域的装载优先级：它们的求值期导出（宿主工厂 / 桥键注册）是后续域静态 import
 * 触达的宿主模块在求值期取用的对象，必须最先求值。生产侧由 index.html 的 module
 * 标签序表达（app-core → app-main → kernel-entry）。
 */
const PROVIDER_ORDER = [APP_CORE_PATH, APP_MAIN_PATH];
let pendingClassicPrep = null;   // { sandbox, modules }
const domainBySandbox = new WeakMap(); // sandbox → 已启动的装载 promise

export function consumePendingClassicPrep(classicBaseline = null) {
  const entry = pendingClassicPrep;
  pendingClassicPrep = null;
  if (!entry) return null;
  // 夹具覆盖快照（见 replayAppMainOverrides）：在 classic 链与夹具赋值都已落定、
  // 模块图尚未求值之前拍下沙箱自有数据属性。
  const overrides = snapshotOwnDataProps(entry.sandbox);
  const promise = (async () => {
    const loaded = new Map();
    // 编排域（app-main）总是最先求值：它的 createXHost 工厂是其余域静态 import
    // 触达的宿主模块在求值期取用的对象（生产侧由 index.html 标签序表达）。
    const priority = (p) => {
      const index = PROVIDER_ORDER.indexOf(p);
      return index === -1 ? PROVIDER_ORDER.length : index;
    };
    const ordered = [...entry.modules].sort((a, b) => priority(a) - priority(b));
    for (const modulePath of ordered) {
      loaded.set(modulePath, await entry.sandbox.loadEsm(modulePath));
      // 提供方域（app-core / app-main）求值完、其余域尚未装载时回放夹具覆盖：
      // 迁移前它们是 classic 顶层 function，夹具在 classic 链之后的
      // `sandbox.X = 替身` 会被随后装载的消费方读到；迁 ESM 后这些名字成了桥键，
      // 注册时以模块实现为初值，classic 相的同名普通属性会被覆盖。
      if (PROVIDER_ORDER.includes(modulePath)) {
        replayProviderOverrides(entry.sandbox, loaded.get(modulePath), modulePath, overrides, classicBaseline);
      }
    }
    return applyEsmDomain(entry.sandbox, loaded);
  })().catch((error) => {
    domainBySandbox.delete(entry.sandbox);
    throw error;
  });
  domainBySandbox.set(entry.sandbox, promise);
  return promise;
}

/** 沙箱自有数据属性快照（夹具覆盖面；访问器与 harness 方法不在内）。 */
function snapshotOwnDataProps(sandbox) {
  const snapshot = new Map();
  for (const name of Object.getOwnPropertyNames(sandbox)) {
    const descriptor = Object.getOwnPropertyDescriptor(sandbox, name);
    if (!descriptor || descriptor.get || descriptor.set) continue;
    if (!('value' in descriptor)) continue;
    if (typeof descriptor.value === 'function' && ['run', 'loadSource', 'loadEsm', 'expose'].includes(name)) continue;
    if (name === 'window' || name === 'globalThis') continue;
    snapshot.set(name, descriptor.value);
  }
  return snapshot;
}

/**
 * 回放夹具对提供方域（app-core / app-main）对外符号的覆盖。
 *
 * 为什么需要：迁移前这两个域是 classic script，顶层 function 直接是 window 上的
 * 同名属性；夹具在 classic 链之后 `sandbox.X = 替身` 就是**覆盖生产实现**，随后
 * 装载的消费者（求值期取宿主工厂的宿主模块、按窗口面取谓词 / 导航 helper 的域）
 * 看到的就是替身。迁 ESM 后这些名字成了桥键：注册时以模块实现为初值，classic 相
 * 写入的普通属性会在模块求值期被覆盖掉——覆盖失效。
 *
 * 因此本支撑面在「提供方域求值完、其余域尚未装载」的那一刻把夹具写过的同名值经
 * 桥 setter 写回，恢复迁移前的可观察语义（窗口面 = 夹具替身，消费方读到的同一份）。
 * 判据是「该名字由提供方域的注册行登记」——用 provider 的 `bridgeApi`（app-main）
 * 或静态扫描其源码里的 `KernelState.defineKey('domain', 'key'…` 字面键（app-core，
 * 与桥债门禁同口径）求交；其余名字保持原样（它们的 owner 是别的域）。
 *
 * 状态键同样回放：迁移前夹具在 classic 相写同名状态（`sandbox.allAgents = [...]`）
 * 会落到 `defineKey` 的哑存储里、被后续 claim 吸收——迁 ESM 后注册行晚于这次写入，
 * 普通属性会被注册行覆盖。整替回放走 setter，正是同一语义。沙箱自带默认值（classic
 * 相开始前就有、之后未被夹具改写）不回放——迁移前它们同样被注册行覆盖。
 *
 * 边界（如实记录）：模块**内部**对自身函数的调用走模块实现，不读桥键——迁移前
 * 那种"覆盖连内部调用一起改"的效果不再成立。依赖该效果的用例须改为自带替身宿主
 * （`APP_CORE_DOMAIN` / `APP_MAIN_DOMAIN` 之外的显式 stub），不要反过来放宽断言。
 */
function replayProviderOverrides(sandbox, providerModule, providerModulePath, overrides, baseline = null) {
  if (!providerModule || !overrides) return;
  const constKeys = providerModule?.CONST_BRIDGE_KEYS;
  // 只回放「provider 自己注册的键」：其它名字的 owner 是别的域（例如 sidebar-render
  // 的 renderAgentList），provider 的注册行碰不到它们，夹具的替身在迁移前后都生效
  // （或都被注册行覆盖），不需要也不该在这里回放。
  const owned = providerModule?.bridgeApi
    ? new Set(Object.keys(providerModule.bridgeApi))
    : providerRegisteredKeys(providerModulePath);
  if (!owned || owned.size === 0) return;
  for (const [name, value] of overrides) {
    if (!owned.has(name)) continue;
    if (constKeys instanceof Set && constKeys.has(name)) continue;
    // 沙箱自带默认值（classic 相开始前就有、之后未被夹具改写）不回放：迁移前它们
    // 同样被 provider 的注册行覆盖（例：i18n 的 localStorage 初值 vs 沙箱 'zh' 默认），
    // 回放会颠倒这个优先级。
    if (baseline && baseline.get(name) === value) continue;
    const descriptor = Object.getOwnPropertyDescriptor(sandbox, name);
    if (!descriptor || typeof descriptor.set !== 'function') continue;
    if (descriptor.get && descriptor.get() === value) continue;
    sandbox[name] = value;
  }
}

/**
 * 提供方模块静态注册的桥键名（`KernelState.defineKey('domain', 'key', …)` 的字面键）。
 *
 * 为什么不要求模块导出清单：桥债门禁按文本统计 `KernelState.defineKey(`，清单若靠
 * 生产侧维护会同时产生两份真相；这里与门禁同口径做静态扫描——注册行是唯一事实，
 * 不改生产代码的注册形态（也不引入门禁看不见的注册入口）。
 */
const registeredKeysCache = new Map();
function providerRegisteredKeys(modulePath) {
  if (registeredKeysCache.has(modulePath)) return registeredKeysCache.get(modulePath);
  const keys = new Set();
  try {
    const source = readFileSync(new URL(`../${modulePath}`, import.meta.url), 'utf8');
    for (const match of source.matchAll(/KernelState\.defineKey\('([^']+)',\s*'([^']+)'/g)) keys.add(match[2]);
  } catch (error) {
    keys.clear();
  }
  registeredKeysCache.set(modulePath, keys);
  return keys;
}

/** classic 相开始前的沙箱自有数据属性快照（供 consumePendingClassicPrep 区分夹具写入与默认值）。 */
export function captureSandboxDataProps(sandbox) {
  return snapshotOwnDataProps(sandbox);
}

/**
 * 域状态注入表：把「测试想写的状态键」映射到 owner 模块的导出名。
 *
 * 为什么有这张表：状态键不在桥上时，测试的 `window.键 = 值` 不会到达模块（也不报错）。
 * 逐用例自己 `import` owner 模块、自己判断「装了没有」，会让装载顺序散落在每个用例里，
 * 而且读一个拼错的名字只会得到 `undefined`。这里把域 → 模块 → 键 → 读写导出名集中成
 * 一张表，注入 / 读取都经 {@link writeDomainState} / {@link readDomainState}：
 * 域或键不在表里、owner 模块没有对应导出，一律抛错，不静默跳过。
 *
 * 新增条目时以 owner 模块的导出为准（`export let` + 导出的 setter 是既有写法）；
 * 表只是名字映射，不持有任何状态。
 */
export const ESM_STATE_DOMAINS = {
  'agent-store': {
    module: 'public/src/modules/agent-store-state.js',
    keys: {
      expandedProjectIds: { read: 'expandedProjectIds', write: 'setExpandedProjectIds' },
      lastAgentListRefreshAt: { read: 'lastAgentListRefreshAt', write: 'setLastAgentListRefreshAt' },
      lastCallStateRefreshAt: { read: 'lastCallStateRefreshAt', write: 'setLastCallStateRefreshAt' },
      loadAgentsInFlight: { read: 'loadAgentsInFlight', write: 'setLoadAgentsInFlight' },
    },
  },
  'i18n-environment': {
    module: 'public/src/modules/i18n-environment-state.js',
    keys: {
      // owner 模块用 state 对象 + get/set 函数（不是 export let），读走 getter。
      currentTheme: { read: 'getCurrentTheme', write: 'setCurrentTheme', readKind: 'getter' },
    },
  },
  'panel-layout-state': {
    module: 'public/src/modules/panel-layout-state.js',
    keys: {
      featurePanelWidth: { read: 'getFeaturePanelWidth', write: 'setFeaturePanelWidth', readKind: 'getter' },
    },
  },
  orchestration: {
    module: 'public/src/modules/orchestration-state.js',
    keys: {
      _chatLoadingSession: { read: '_chatLoadingSession', write: 'setChatLoadingSession' },
      _navigationGuardEpoch: { read: '_navigationGuardEpoch', write: 'setNavigationGuardEpoch' },
      _pendingSessionNavigation: { read: '_pendingSessionNavigation', write: 'setPendingSessionNavigation' },
      pendingSwitchSerial: { read: 'pendingSwitchSerial', write: 'setPendingSwitchSerial' },
      pendingSwitchTarget: { read: 'pendingSwitchTarget', write: 'setPendingSwitchTarget' },
    },
  },
  'session-view-storage': {
    module: 'public/src/modules/session-view-storage.js',
    keys: {
      currentMessages: { read: 'currentMessages', write: 'setCurrentMessages' },
      currentInputRequests: { read: 'currentInputRequests', write: 'setCurrentInputRequests' },
      toolRenderConfigs: { read: 'toolRenderConfigs', write: 'setToolRenderConfigs' },
      TOOL_NAMES: { read: 'TOOL_NAMES', write: 'setToolNames' },
      currentOverviewSnapshot: { read: 'currentOverviewSnapshot', write: 'setCurrentOverviewSnapshot' },
      currentTodoPlan: { read: 'currentTodoPlan', write: 'setCurrentTodoPlan' },
    },
  },
  'rollback-dialog': {
    module: 'public/src/modules/p2-w2-3b-rollback-domain.js',
    keys: {
      _rollbackDialogOpen: { read: 'rollbackDialogOpen', write: 'setRollbackDialogOpen' },
      _partialCompactInFlight: { read: 'partialCompactInFlight', write: 'setPartialCompactInFlight' },
      _partialCompactRuntimeId: { read: 'partialCompactRuntimeId', write: 'setPartialCompactRuntimeId' },
      _partialCompactContextKey: { read: 'partialCompactContextKey', write: 'setPartialCompactContextKey' },
      _compactTimerInterval: { read: 'compactTimerInterval', write: 'setCompactTimerInterval' },
    },
  },
  'render-entry': {
    module: 'public/src/modules/render-entry-state.js',
    keys: {
      _lastRenderedChatSig: { read: '_lastRenderedChatSig', write: 'setLastRenderedChatSig' },
      currentProjectDocsetOpen: { read: 'currentProjectDocsetOpen', write: 'setCurrentProjectDocsetOpen' },
      currentProjectDocsetPage: { read: 'currentProjectDocsetPage', write: 'setCurrentProjectDocsetPage' },
      currentProjectRequirementEdit: { read: 'currentProjectRequirementEdit', write: 'setCurrentProjectRequirementEdit' },
      currentWorkspaceArtifactDetail: { read: 'currentWorkspaceArtifactDetail', write: 'setCurrentWorkspaceArtifactDetail' },
      currentWorkspaceDocsetDetail: { read: 'currentWorkspaceDocsetDetail', write: 'setCurrentWorkspaceDocsetDetail' },
      currentWorkspaceTab: { read: 'currentWorkspaceTab', write: 'setCurrentWorkspaceTab' },
      lastRenderedWorkspaceHtml: { read: 'lastRenderedWorkspaceHtml', write: 'setLastRenderedWorkspaceHtml' },
      lastRenderedWorkspaceScrollKey: { read: 'lastRenderedWorkspaceScrollKey', write: 'setLastRenderedWorkspaceScrollKey' },
      shouldAnimateWorkspaceSurface: { read: 'shouldAnimateWorkspaceSurface', write: 'setShouldAnimateWorkspaceSurface' },
      unitModePreferences: { read: 'unitModePreferences', write: 'setUnitModePreferences' },
      workspaceSurfaceScrollSaveRaf: { read: 'workspaceSurfaceScrollSaveRaf', write: 'setWorkspaceSurfaceScrollSaveRaf' },
    },
  },
};

/** 域状态键的模块信息；域或键缺席直接抛错（拼错的名字不会退化成 undefined）。 */
export function resolveStateDomain(domain, key) {
  const spec = ESM_STATE_DOMAINS[domain];
  if (!spec) {
    throw new Error(
      `p2-classic-hosts: 未知状态域 ${JSON.stringify(domain)}（已登记：${Object.keys(ESM_STATE_DOMAINS).join(', ')}）`,
    );
  }
  const slot = spec.keys[key];
  if (!slot) {
    throw new Error(
      `p2-classic-hosts: 域 ${domain} 没有状态键 ${JSON.stringify(key)}（已登记：${Object.keys(spec.keys).join(', ')}）`,
    );
  }
  return { module: spec.module, slot };
}

/**
 * 经 owner 模块写入一个状态键（模块命名空间由调用方给出，通常是 `c.load(...)` 的结果）。
 *
 * 写走模块导出的 setter：setter 缺席（模块改了导出名）直接抛错，而不是写进一个
 * 刚好存在的同名窗口属性。
 */
export function writeDomainState(moduleNamespace, domain, key, value) {
  const { slot } = resolveStateDomain(domain, key);
  const setter = moduleNamespace?.[slot.write];
  if (typeof setter !== 'function') {
    throw new Error(
      `p2-classic-hosts: 域 ${domain} 的模块没有导出 setter ${slot.write}（键 ${key}）`,
    );
  }
  setter(value);
  return value;
}

/**
 * 经 owner 模块读取一个状态键。
 *
 * 两种读形态，由表里的 `readKind` 显式声明（不靠猜导出类型）：
 *   - `'binding'`（缺省）：`export let x`，读出的是可变绑定的当前值；
 *   - `'getter'`：`export function getX()`，读出的是调用结果（i18n-environment 的
 *     owner 用 state 对象 + get/set 函数，没有可变绑定可读）。
 *
 * 读按导出名是否存在判定：名字不在模块导出面上就抛错——`export let x` 的当前值本身
 * 可能是 `undefined`，不能拿值判断「导出丢了」。
 */
export function readDomainState(moduleNamespace, domain, key) {
  const { slot } = resolveStateDomain(domain, key);
  if (!moduleNamespace || !(slot.read in moduleNamespace)) {
    throw new Error(
      `p2-classic-hosts: 域 ${domain} 的模块没有导出 ${slot.read}（键 ${key}）`,
    );
  }
  if (slot.readKind === 'getter') {
    const getter = moduleNamespace[slot.read];
    if (typeof getter !== 'function') {
      throw new Error(
        `p2-classic-hosts: 域 ${domain} 的读导出 ${slot.read} 应为 getter 函数（键 ${key}）`,
      );
    }
    return getter();
  }
  return moduleNamespace[slot.read];
}

/**
 * 把已装载的域模块挂到沙箱上（投影 + `__esmDomain` 出口）。两条装载路线共用：
 *   - withP2EsmCase 用例 → `consumePendingClassicPrep()`（模块经 `sandbox.loadEsm` 装；
 *     对已在装载时机的 classic 回调用「登记 → 消费」两步）；
 *   - 手动注入 globalThis.window 的夹具（`prepareClassicSandbox(ctx, {deferEsmDomain:false})`
 *     + `loadEsmDomain`）→ 自己 `await`，因为它本来就在 async 体里。
 */
function applyEsmDomain(sandbox, loaded) {
  const sidebarRender = loaded.get('public/src/modules/sidebar-render.js');
  // 侧栏装载器：原 frontend-vm 的 loadSource('sidebar-render.js') 钩子在这里
  // 等价重建（宿主工厂现为 sidebar-render 的命名导出，装载器实现不变）。只在
  // 夹具自己没有 loadAgents 时补，免得把用例装的替身顶掉。
  if (sidebarRender && typeof sandbox.loadAgents !== 'function') {
    Object.assign(sandbox, createAgentSnapshotLoader(sidebarRender.createAgentSnapshotLoaderHost()));
  }
  // 域命名空间出口（测试支撑）：迁出 classic 词法面的状态（如 runtime-status 的
  // `_agentSuspended`、引擎实例）在 classic 沙箱里没有 window 形态，用例经
  // `__esmDomain.<域>` 取真实模块实例——与 `c.load(...)` 同一实例，不建第二份状态。
  const appUi = loaded.get('public/src/app-ui.js');
  // 表面判定与单元模式解析已下沉到 workspace-surface-mode（app-ui 只做内部使用）。
  const surfaceMode = loaded.get('public/src/modules/workspace-surface-mode.js');
  sandbox.__esmDomain = Object.freeze({
    appCore: loaded.get('public/src/app-core.js'),
    appMain: loaded.get('public/src/app-main.js'),
    domRefs: loaded.get('public/src/modules/dom-refs.js'),
    identity: loaded.get('public/src/modules/identity.js'),
    transport: loaded.get('public/src/modules/transport.js'),
    sessionViewState: loaded.get('public/src/modules/session-view-state.js'),
    runtimeStatus: loaded.get('public/src/modules/runtime-status.js'),
    sidebarRender,
    agentCallStatesEngine: loaded.get('public/src/modules/agent-call-states-engine.js'),
    appUi,
  });
  // 夹具投影（**测试支撑面，生产没有这些全局**）：迁移前这些名字是 classic 顶层
  // 函数，夹具有大量 `sandbox.run('renderSidebarChildItems(...)')` 式的经典字符串
  // 直接按裸名调用真实实现。投影的是同一份模块导出（不是副本、不是另一套实现）。
  // 只投影本次登记清单里实际装载的域：裁剪链夹具（只登记 SESSION_VIEW_DOMAIN）不
  // 装侧栏 / 运行时状态，不必为它们补这一层。
  const projection = {
    renderSidebarChildItems: sidebarRender?.renderSidebarChildItems,
    resolveFocusedAgentAfterRefresh: sidebarRender?.resolveFocusedAgentAfterRefresh,
    createAgentCallStatesHost: sidebarRender?.createAgentCallStatesHost,
    createAgentSnapshotLoaderHost: sidebarRender?.createAgentSnapshotLoaderHost,
    createP2BootstrapSidebarRenderHost: sidebarRender?.createP2BootstrapSidebarRenderHost,
    collectRuntimeEntriesForPrebuilt: sandbox.__esmDomain.runtimeStatus?.collectRuntimeEntriesForPrebuilt,
    isRuntimeCalling: sandbox.__esmDomain.runtimeStatus?.isRuntimeCalling,
    isRuntimeSuspended: sandbox.__esmDomain.runtimeStatus?.isRuntimeSuspended,
    isSidebarRuntimeDisconnected: sandbox.__esmDomain.runtimeStatus?.isSidebarRuntimeDisconnected,
    isSuspendedNotificationPayload: sandbox.__esmDomain.runtimeStatus?.isSuspendedNotificationPayload,
    resolveNotificationCallingState: sandbox.__esmDomain.runtimeStatus?.resolveNotificationCallingState,
    // app-ui（P4 T2 末件）：桥面之外的测试支撑面——单元模式判定与布局适配的
    // 纯函数 / 常量投影（生产里只有桥键那几个，这些名字的消费方全在测试）。
    // 桥键（renderCurrentMainView / setPreferredUnitMode / …）由模块自身注册到
    // 沙箱 window，不经本投影；单元模式判定已下沉到 workspace-surface-mode，
    // 投影取的是那份实现。
    createWorkspaceSurfaceHost: appUi?.createWorkspaceSurfaceHost,
    getUnitPreferenceKey: surfaceMode?.getUnitPreferenceKey,
    getDefaultUnitMode: surfaceMode?.getDefaultUnitMode,
    getPassiveWorkspaceSurfaceMode: surfaceMode?.getPassiveWorkspaceSurfaceMode,
    getUnitTabs: surfaceMode?.getUnitTabs,
    getWorkspaceSurfaceScrollKey: appUi?.getWorkspaceSurfaceScrollKey,
    _isNarrowScreen: appUi?._isNarrowScreen,
    _getSidebarOccupiedWidth: appUi?._getSidebarOccupiedWidth,
    _getPanelOccupiedWidth: appUi?._getPanelOccupiedWidth,
    _sidebarDragCeiling: appUi?._sidebarDragCeiling,
    _panelDragCeiling: appUi?._panelDragCeiling,
    renderWorkspaceBlock: appUi?.renderWorkspaceBlock,
  };
  for (const [name, value] of Object.entries(projection)) {
    if (typeof value === 'function' && typeof sandbox[name] !== 'function') sandbox[name] = value;
  }
  // 状态容器同款投影：`_agentSuspended`（B4 具名导出的同一 Map 引用）。
  if (sandbox.__esmDomain.runtimeStatus && sandbox._agentSuspended === undefined) {
    sandbox._agentSuspended = sandbox.__esmDomain.runtimeStatus._agentSuspended;
  }
  // 布局适配常量（app-ui 的模块级 const，非桥）：测试按原顶层 const 的读法取值。
  for (const key of ['CENTRAL_MIN_WIDTH', 'SIDEBAR_MAX_WIDTH']) {
    if (appUi?.[key] !== undefined && sandbox[key] === undefined) sandbox[key] = appUi[key];
  }
  ensureSidebarRenderHostSeam(sandbox);
  return sandbox.__esmDomain;
}

/**
 * 侧栏渲染的 classic 协作面（app-ui / app-main 的实现；本批 sidebar-render 进
 * 模块相后它改经 `window.X` 晚绑定）。裁剪链没装这两个 classic 文件时，真实
 * `renderAgentList` 一旦被触发（操作失效 / calling 边沿 / 远程目录刷新）就会
 * TypeError；按生产宿主面给最小实现——这些夹具的断言都不落在侧栏 DOM 上。
 *
 * 只补缺失项：夹具自己装了的（含真实 app-ui / app-main）原样保留。
 */
export function ensureSidebarRenderHostSeam(sandbox) {
  if (typeof sandbox.groupConnectedAgents !== 'function') {
    sandbox.groupConnectedAgents = (agents) => ({ external: Array.isArray(agents) ? agents : [], groups: [] });
  }
  if (typeof sandbox.updateCurrentAgentChrome !== 'function') sandbox.updateCurrentAgentChrome = () => {};
  if (!sandbox.ClawSidebarLayout) {
    sandbox.ClawSidebarLayout = {
      load: async () => {}, signature: () => '', isInteracting: () => false, render() {},
    };
  }
  // 条目高亮谓词（app-main 的 classic 函数）：真实 `renderAgentList` 逐条目调用。
  // 裁剪链缺它们时按「无 runtime 选中」的分支给最小实现——落在这条路径上的夹具
  // 断言都不看高亮态，装了真实 app-main 的夹具不会被覆盖。
  if (typeof sandbox.isAgentActive !== 'function') sandbox.isAgentActive = () => false;
  if (typeof sandbox.isRuntimeItemActive !== 'function') sandbox.isRuntimeItemActive = () => false;
  return sandbox;
}

/**
 * 手动注入 `globalThis.window` 的夹具（不需要 withP2EsmCase 的「登记 → 消费」两步）
 * 直接 await 这条：按给定 loader 装载域模块并投影到沙箱。
 *
 * 为什么需要第二条装载路线：这类夹具的 window 注入发生在自己的 async 体里（
 * `globalThis.window = ctx`），classic 链之后马上就能 `await`，没有「classic 回调
 * 必须同步返回」的约束。模块实例由 loader 决定（这类夹具用无 query 的图，与它们
 * 自己的 `import()` 共用实例，不另开一份）。
 *
 * @param {object} sandbox 已注入为 globalThis.window 的 classic 沙箱
 * @param {(modulePath: string) => Promise<object>} loadModule 相对仓库根的模块装载器
 * @param {string[]} [modules] 默认 P4_DOMAINS（会话视图边界 + 侧栏域）
 */
export async function loadEsmDomain(sandbox, loadModule, modules = P4_DOMAINS) {
  const loaded = new Map();
  for (const modulePath of modules) loaded.set(modulePath, await loadModule(modulePath));
  return applyEsmDomain(sandbox, loaded);
}

/**
 * 登记「classic 相之后装载 SIDEBAR_DOMAIN」。返回 null（真正启动由
 * withP2EsmCase 在注入面就绪后调用 consumePendingClassicPrep）。
 */
export function prepareSidebarDomain(sandbox) {
  return scheduleEsmDomain(sandbox, SIDEBAR_DOMAIN);
}

/**
 * 登记「classic 相之后装载 P4_DOMAINS」。裁剪链夹具只缺会话视图边界时用它，
 * 比 prepareClassicSandbox 少装首屏链；与同沙箱的其它登记合并，不互相顶掉。
 */
export function prepareEsmModules(sandbox, modules) {
  return scheduleEsmDomain(sandbox, modules);
}

function scheduleEsmDomain(sandbox, modules) {
  if (domainBySandbox.has(sandbox)) return domainBySandbox.get(sandbox);
  if (typeof sandbox?.loadEsm !== 'function') {
    throw new Error('p2-classic-hosts: 该沙箱不在 withP2EsmCase 用例内（缺少 sandbox.loadEsm）');
  }
  if (pendingClassicPrep && pendingClassicPrep.sandbox !== sandbox) {
    throw new Error('p2-classic-hosts: 上一个 classic 链的 ESM 域装载尚未被消费（用例串行契约被破坏）');
  }
  // 同一沙箱的多处登记（典型：夹具自己 prepareEsmModules + 随后 prepareClassicSandbox）
  // 合并成一个待装载清单，保持「先登记的模块先装载」。
  if (!pendingClassicPrep) {
    pendingClassicPrep = { sandbox, modules: [...modules] };
  } else {
    for (const modulePath of modules) {
      if (!pendingClassicPrep.modules.includes(modulePath)) pendingClassicPrep.modules.push(modulePath);
    }
  }
  return null;
}

/** boot 体不运行 + 周期排程不启动（用例只取 classic 相的宿主工厂）。 */
const BOOT_NEUTRALIZER = [
  'window.__clawAuthReady = new Promise(() => {});',
  'applyTheme = () => {};',
  'applyLanguage = () => {};',
  'ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };',
  'setInterval = () => 0;',
  'clearInterval = () => {};',
  'requestAnimationFrame = () => 0;',
].join(' ');

/**
 * 在给定沙箱里按真实顺序装载整条 classic 链。
 *
 * `deferEsmDomain: false` 给手动注入 window 的夹具用：它自己 `await loadEsmDomain(...)`，
 * 因此这里只装 classic 链（模块相求值必须晚于 `globalThis.window` 注入）。
 *
 * @param {{ run: Function, loadSource: Function }} sandbox
 * @param {{ deferEsmDomain?: boolean }} [options]
 */
export function prepareClassicSandbox(sandbox, { deferEsmDomain = true } = {}) {
  sandbox.run(BOOT_NEUTRALIZER);
  for (const file of CLASSIC_BOOTSTRAP) sandbox.loadSource(file);
  // 侧栏渲染的协作面在 classic 相就补齐：既有「classic 链之后直接跑夹具」的路径
  // （不消费 pending prep 的用例）也需要它，否则真实 renderAgentList 触发时
  // `window.ClawSidebarLayout` 缺席。
  ensureSidebarRenderHostSeam(sandbox);
  return deferEsmDomain ? prepareEsmModules(sandbox, P4_DOMAINS) : null;
}

/**
 * 只装 app-main（classic 前台同步引擎的唯一 owner）——用于已有裁剪链（典型是
 * 只装 app-core / runtime-status / sidebar-render 的侧栏夹具）需要
 * `refreshAgentCallStates` / `collectActiveCallRuntimeIds` 两个桥键，但不需要
 * 整条首屏链的情况。
 *
 * 调用前置：app-core、runtime-status、sidebar-render 已按先行脚本序装载
 * （引擎在装载期组合 `createAgentCallStatesHost()`，缺 `_agentSuspended` 会
 * 直接 ReferenceError）。boot 体挂在永不 resolve 的 `__clawAuthReady` 上；
 * app-main 末尾的主题/语言应用在缺 theme-lang 时由本地空实现兜住（不改语义，
 * 只避免装载期 ReferenceError）。
 */
export function installForegroundSyncOwner(sandbox) {
  if (typeof sandbox.applyTheme !== 'function') sandbox.applyTheme = () => {};
  if (typeof sandbox.applyLanguage !== 'function') sandbox.applyLanguage = () => {};
  sandbox.run('window.__clawAuthReady = window.__clawAuthReady || new Promise(() => {});');
  // app-main 迁 ESM（P4 T3 收尾）后本体在模块相：可见性监听器、call 状态宿主的
  // 协作面（allAgents / _agentCallActive 等）都由它装载时建立。登记到 ESM 清单
  // 最前（consumePendingClassicPrep 保证），侧栏域随之装载。
  prepareEsmModules(sandbox, APP_MAIN_DOMAIN);
  return prepareSidebarDomain(sandbox);
}

/** 已接入通道的对象 → 已接的键名（供「这是不是产品桥访问器」的判定）。 */
const stateAccessorKeys = new WeakMap();

/**
 * 已接入通道的对象 → 接入**之前**就是 get/set 访问器的键名。
 *
 * 通道会覆盖同名属性的描述符；若不记账，产品 `defineKey` 装出来的访问器会被测试侧
 * 访问器顶掉、从这个对象上消失得无影无踪，`hasBridgeAccessor` 便再也看不到它。
 * 这里记的是「通道盖掉了什么」，让产品事实仍然可查。
 */
const preexistingAccessorKeys = new WeakMap();

/**
 * 沙箱 → classic 相开始前的自有数据属性快照。
 *
 * 用途：区分「沙箱自带的默认面」与「夹具在 classic 相写下的值」。前者在桥接期
 * 会被注册行覆盖，因此接通道时不应吸收；后者才需要推进模块。
 */
const sandboxBaselines = new WeakMap();

/** 登记沙箱的 classic 相基线（由 p2-esm-case 在 classic 回调前调用）。 */
export function setSandboxBaseline(sandbox, baseline) {
  if (baseline) sandboxBaselines.set(sandbox, baseline);
}

/**
 * 把某个域的状态键接成 owner 模块的读写代理（沙箱上按裸名读写的用例需要它）。
 *
 * 适用场景：classic 风格的用例把生产代码切片后当普通脚本跑，切片里按裸名读写
 * 状态键（`currentMessages = …`、`renderInputRequests(currentInputRequests)`）。
 * 这些调用点没有可以改成显式注入的位置，因此在沙箱上给同名属性装 getter /
 * setter，读写都转发到 owner 模块。
 *
 * 单一来源：键、读名、写名全部取自 {@link ESM_STATE_DOMAINS}，读写各走
 * {@link readDomainState} / {@link writeDomainState}——导出或 setter 缺席时抛错，
 * 不会退化成「静默写进一个恰好同名的普通属性」。
 *
 * 装载前写入：沙箱上若已有同名普通属性，先把它的值经 setter 写进模块再换装访问器；
 * 这与桥接期 claim 吸收早写的效果一致（后者赢）。
 *
 * @param {{ load: (path: string) => Promise<object> }} c 用例对象（withP2EsmCase）
 * @param {string} domain `ESM_STATE_DOMAINS` 的域名
 * @param {object} [target] 承接访问器的对象，默认 `c.window`
 * @returns {Promise<object>} owner 模块命名空间
 */
export async function bindStateDomain(c, domain, target) {
  const spec = ESM_STATE_DOMAINS[domain];
  if (!spec) {
    throw new Error(
      `p2-classic-hosts: 未知状态域 ${JSON.stringify(domain)}（已登记：${Object.keys(ESM_STATE_DOMAINS).join(', ')}）`,
    );
  }
  const owner = await c.load(spec.module);
  return applyStateDomainAccessors(owner, domain, target || c.window);
}

/**
 * {@link bindStateDomain} 的装载后形态：命名空间已由调用方取到。
 *
 * 供用例基座在「模块刚进图」时自动接入——那里手里已经有命名空间，再经 `c.load`
 * 走一次会撞上「case 方法只能在用例体内调用」的时序约束。
 *
 * @param {object} owner owner 模块命名空间
 * @param {string} domain 域名
 * @param {object} [target] 承接访问器的对象
 * @returns {object} owner 模块命名空间
 */
export function applyStateDomainAccessors(owner, domain, target) {
  const spec = ESM_STATE_DOMAINS[domain];
  if (!spec) {
    throw new Error(
      `p2-classic-hosts: 未知状态域 ${JSON.stringify(domain)}（已登记：${Object.keys(ESM_STATE_DOMAINS).join(', ')}）`,
    );
  }
  const namespace = target;
  const baseline = sandboxBaselines.get(namespace);
  let bound = stateAccessorKeys.get(namespace);
  if (!bound) {
    bound = new Set();
    stateAccessorKeys.set(namespace, bound);
  }
  let preexistingAccessors = preexistingAccessorKeys.get(namespace);
  if (!preexistingAccessors) {
    preexistingAccessors = new Set();
    preexistingAccessorKeys.set(namespace, preexistingAccessors);
  }
  for (const key of Object.keys(spec.keys)) {
    const existing = Object.getOwnPropertyDescriptor(namespace, key);
    const hasData = Boolean(existing) && !existing.get && !existing.set && 'value' in existing;
    // 接入前该键已是 get/set 访问器（典型是产品的 defineKey 注册面）：记下来，
    // 通道覆盖之后它仍是「产品事实已登记过」的证据。重复接同一域时描述符是本通道
    // 上一次装的，不算产品面。
    const preexisting = existing && !bound.has(key)
      && typeof existing.get === 'function' && typeof existing.set === 'function';
    if (preexisting) preexistingAccessors.add(key);
    // 沙箱自带默认值不算夹具写入：桥接期它同样被注册行覆盖，模块声明才是初值来源。
    const written = hasData && !(baseline && baseline.get(key) === existing.value);
    const priorValue = hasData ? existing.value : undefined;
    Object.defineProperty(namespace, key, {
      get: () => readDomainState(owner, domain, key),
      set: (value) => { writeDomainState(owner, domain, key, value); },
      configurable: true,
      enumerable: true,
    });
    if (written) writeDomainState(owner, domain, key, priorValue);
    bound.add(key);
  }
  return owner;
}

/**
 * 该属性是不是 {@link applyStateDomainAccessors} 装的访问器。
 *
 * 「键不在窗口上」的断言看的是产品事实（有没有 KernelState 访问器），而本通道是
 * 测试侧产物；两者都是 get/set 描述符，只能靠登记区分。
 */
export function isStateAccessorBound(target, key) {
  return Boolean(stateAccessorKeys.get(target)?.has(key));
}

/**
 * 窗口上还有没有**产品**桥访问器：`defineKey` 造的 get/set 描述符。
 *
 * 「窗口上没有产品桥访问器」这类断言用这个而不是 `key in window`：状态域接入测试通道后，沙箱上会出现
 * 同名属性（测试侧访问器），那不代表产品还注册着这个键。
 *
 * 判据分两种：没接入通道的对象直接看描述符；接入过通道的对象还要看接入前那个描述符是不是
 * get/set 访问器——通道会覆盖它，翻描述符只能看到测试侧的访问器。
 */
export function hasBridgeAccessor(target, key) {
  if (isStateAccessorBound(target, key)) {
    return Boolean(preexistingAccessorKeys.get(target)?.has(key));
  }
  const descriptor = Object.getOwnPropertyDescriptor(target, key);
  return Boolean(descriptor) && typeof descriptor.get === 'function'
    && typeof descriptor.set === 'function';
}
